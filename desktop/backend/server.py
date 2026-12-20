# -*- coding: utf-8 -*-
"""Backend local de YTDownloader4K (nueva arquitectura desktop/).

FastAPI en 127.0.0.1 que expone la lógica real de descarga (yt-dlp + ffmpeg)
al frontend Electron:

  GET  /api/health    -> estado (versión, ffmpeg listo o no, descarga activa)
  POST /api/load      -> info del vídeo + formatos procesados (formatos.py)
  POST /api/download  -> inicia descarga (vídeo->MKV o audio->MP3) en ~/Downloads
  POST /api/cancel    -> cancela la descarga en curso (borra los .part)
  WS   /ws            -> progreso en tiempo real; al conectar manda un 'sync'
                         con el último evento para resincronizar al cliente

Si se arranca con --token, todas las rutas /api/* (menos health) exigen la
cabecera X-YTD4K-Token y el WS el query ?token=. Así ninguna web abierta en
el navegador ni otro proceso local puede lanzar descargas.

Reutiliza src/formatos.py (la lógica testeada de deduplicado/orden) y replica
los puntos duros de src/descargador.py: opciones ydl con ffmpeg_location,
detección del muro anti-bot, format string con fallbacks [protocol^=http],
timeout duro de extracción y ffmpeg auto-descargado a %LOCALAPPDATA%.
"""
import argparse
import asyncio
import concurrent.futures
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path

LOG_PATH = Path(tempfile.gettempdir()) / "ytd4k-backend.log"
LOG_MAX_BYTES = 2 * 1024 * 1024

# Congelado con console=False, PyInstaller deja sys.stdout/stderr en None y
# cualquier print/log de uvicorn revienta. Los redirigimos a un log en %TEMP%,
# rotándolo si ha crecido demasiado (se abre en append entre arranques).
if getattr(sys, "frozen", False):
    try:
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > LOG_MAX_BYTES:
            LOG_PATH.replace(LOG_PATH.with_suffix(".log.1"))
    except OSError:
        pass
    _log = open(LOG_PATH, "a", buffering=1, encoding="utf-8", errors="replace")
    sys.stdout = sys.stderr = _log

# lógica compartida con la app clásica. Congelado (PyInstaller) el módulo va
# empaquetado vía pathex del .spec; desde fuente se resuelve contra ../../src.
if not getattr(sys, "frozen", False):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "src"))
from formatos import procesar_formatos_video  # noqa: E402

import urllib.request  # noqa: E402

import yt_dlp  # noqa: E402
from yt_dlp.utils import DownloadCancelled  # noqa: E402
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from pydantic import BaseModel  # noqa: E402
import uvicorn  # noqa: E402

__version__ = "2.1.0"

APP_DATA_DIR = Path(os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))) / "YTDownloader4k"
FFMPEG_DIR = APP_DATA_DIR / "ffmpeg"
# yt-dlp/FFmpeg-Builds solo mantiene de forma permanente el asset 'latest'
# (los autobuild-* fechados se purgan), así que no hay URL fija que pinear.
# La integridad se garantiza comprobando el tamaño contra Content-Length.
FFMPEG_URL = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
CARPETA_DESCARGAS = Path.home() / "Downloads"
TIMEOUT_EXTRACCION = 90
INTERVALO_PROGRESO = 0.1   # s entre eventos de progreso hacia el WS

TOKEN = None               # se fija desde --token

ffmpeg_location = None
ffmpeg_listo = False
ffmpeg_error = None
_ffmpeg_lock = threading.Lock()
_ffmpeg_instalando = False


# ─── ffmpeg (misma estrategia que descargador.py, sin GUI) ───────────
def _ffmpeg_disponible():
    global ffmpeg_location
    if (FFMPEG_DIR / "ffmpeg.exe").exists() and (FFMPEG_DIR / "ffprobe.exe").exists():
        ffmpeg_location = str(FFMPEG_DIR)
        return True
    try:
        subprocess.run(["ffmpeg", "-version"], capture_output=True, timeout=5,
                       creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)
        ffmpeg_location = None
        return True
    except Exception:
        return False


def _instalar_ffmpeg():
    """Descarga ffmpeg/ffprobe a LOCALAPPDATA (bloqueante; corre en hilo).
    Verifica el tamaño del zip contra Content-Length (un zip truncado no se
    instala a medias) y deja el motivo del fallo en ffmpeg_error."""
    global ffmpeg_location, ffmpeg_listo, ffmpeg_error, _ffmpeg_instalando
    zip_path = None
    try:
        APP_DATA_DIR.mkdir(parents=True, exist_ok=True)
        zip_path = APP_DATA_DIR / "ffmpeg.zip.part"
        req = urllib.request.Request(FFMPEG_URL, headers={"User-Agent": "YTDownloader4K"})
        with urllib.request.urlopen(req, timeout=300) as r, open(zip_path, "wb") as f:
            esperado = int(r.headers.get("Content-Length") or 0)
            while True:
                bloque = r.read(1024 * 512)
                if not bloque:
                    break
                f.write(bloque)
        real = zip_path.stat().st_size
        if esperado and real != esperado:
            raise OSError(f"truncated download ({real}/{esperado} bytes)")
        FFMPEG_DIR.mkdir(parents=True, exist_ok=True)
        encontrados = 0
        with zipfile.ZipFile(zip_path) as zf:
            for nombre in zf.namelist():
                base = os.path.basename(nombre)
                if base in ("ffmpeg.exe", "ffprobe.exe"):
                    (FFMPEG_DIR / base).write_bytes(zf.read(nombre))
                    encontrados += 1
        if encontrados < 2:
            raise OSError("ffmpeg.exe/ffprobe.exe not found in the archive")
        ffmpeg_location = str(FFMPEG_DIR)
        ffmpeg_listo = True
        ffmpeg_error = None
        print("ffmpeg instalado en", FFMPEG_DIR)
    except Exception as e:
        ffmpeg_error = f"{type(e).__name__}: {e}"[:200]
        print("ffmpeg: instalación fallida:", ffmpeg_error)
    finally:
        if zip_path:
            try:
                zip_path.unlink()
            except OSError:
                pass
        _ffmpeg_instalando = False


def preparar_ffmpeg():
    """True si ffmpeg está listo. Si no, lanza (una sola) instalación en
    segundo plano y devuelve False; se puede llamar las veces que haga falta
    (p. ej. desde /api/download para reintentar tras un fallo)."""
    global ffmpeg_listo, _ffmpeg_instalando
    if ffmpeg_listo or _ffmpeg_disponible():
        ffmpeg_listo = True
        return True
    with _ffmpeg_lock:
        if not _ffmpeg_instalando:
            _ffmpeg_instalando = True
            threading.Thread(target=_instalar_ffmpeg, daemon=True).start()
    return False


def opciones_ydl(extras=None):
    # noprogress: yt-dlp pintaría su barra en stdout (= el log en %TEMP%) en
    # cada chunk; el progreso ya nos llega por los hooks.
    opts = {"noprogress": True}
    if ffmpeg_location:
        opts["ffmpeg_location"] = ffmpeg_location
    if extras:
        opts.update(extras)
    return opts


# ─── errores: muro anti-bot (igual que la app clásica) + mensajes amigables ──
MENSAJE_BLOQUEO = (
    "YouTube is currently blocking this specific video with a bot check. "
    "Wait a few minutes and try again, or try a different video."
)


def _es_error_bot(err):
    t = str(err).lower()
    return ("sign in to confirm" in t and "age" not in t) or "not a bot" in t \
        or ("cookies" in t and "authentication" in t)


# (fragmentos en minúsculas del error de yt-dlp) -> mensaje para el usuario.
# El orden importa: el primero que encaja gana.
_ERRORES_AMIGABLES = [
    (("is not a valid url", "unsupported url", "invalid url"),
     "That doesn't look like a valid video URL."),
    (("private video",), "This video is private."),
    (("sign in to confirm your age", "age-restricted", "age restricted",
      "inappropriate for some users"),
     "This video is age-restricted and can't be downloaded without signing in."),
    (("members-only", "join this channel"), "This video is for channel members only."),
    (("not available in your country", "geo restricted", "geo-restricted",
      "blocked it in your country", "not made this video available in your country"),
     "This video isn't available in your region."),
    (("premieres in", "is a live event", "live stream", "livestream"),
     "Live streams and premieres aren't supported."),
    (("video unavailable", "video is unavailable", "has been removed", "no longer available", "does not exist",
      "this video is not available"),
     "Video unavailable: it may have been deleted or the link is wrong."),
    (("http error 429", "too many requests"),
     "YouTube is rate-limiting this connection. Wait a few minutes and try again."),
    (("getaddrinfo failed", "unable to download webpage", "timed out", "connection reset",
      "network is unreachable", "name resolution", "unable to download api page"),
     "Network error: check your internet connection and try again."),
    (("ffmpeg", "ffprobe", "postprocessing"),
     "The media tools (ffmpeg) failed or aren't ready yet. Please try again in a moment."),
]


def mensaje_error(err):
    """Convierte el error crudo de yt-dlp en una frase para la UI."""
    if _es_error_bot(err):
        return MENSAJE_BLOQUEO
    texto = str(err)
    bajo = texto.lower()
    for claves, msg in _ERRORES_AMIGABLES:
        if any(c in bajo for c in claves):
            return msg
    limpio = re.sub(r"^ERROR:\s*", "", texto.strip())
    limpio = re.sub(r"^\[[\w:-]+\]\s*[\w-]+:\s*", "", limpio)  # "[youtube] id: ..."
    return limpio[:200] or "Unexpected error."


# ─── API ─────────────────────────────────────────────────────────────
EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="extract")

clientes_ws = set()
cola_eventos: asyncio.Queue = None
loop_principal: asyncio.AbstractEventLoop = None
descarga_activa = threading.Event()
cancelar_descarga = threading.Event()
fase_descarga = None       # None | "downloading" | "processing"
ultimo_evento = None       # último mensaje emitido por el WS (para 'sync')


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global cola_eventos, loop_principal
    cola_eventos = asyncio.Queue()
    loop_principal = asyncio.get_running_loop()
    preparar_ffmpeg()
    difusor = asyncio.create_task(_difusor())
    yield
    difusor.cancel()
    # un extract_info colgado no se puede matar; que no bloquee el cierre
    EXECUTOR.shutdown(wait=False, cancel_futures=True)


app = FastAPI(title="YTDownloader4K backend", version=__version__, lifespan=lifespan)


@app.middleware("http")
async def _auth(request: Request, call_next):
    ruta = request.url.path
    if (TOKEN and ruta.startswith("/api/") and ruta != "/api/health"
            and request.method != "OPTIONS"
            and request.headers.get("x-ytd4k-token") != TOKEN):
        return JSONResponse({"error": "Unauthorized"}, status_code=401)
    return await call_next(request)


# El renderer de Electron carga index.html por file://, cuyo Origin es "null".
# Se añade DESPUÉS de _auth para quedar más externo y resolver el preflight
# OPTIONS antes de llegar a la comprobación del token.
app.add_middleware(CORSMiddleware, allow_origins=["null"], allow_methods=["*"],
                   allow_headers=["*"])


class LoadReq(BaseModel):
    url: str


class DownloadReq(BaseModel):
    url: str
    format_id: str | None = None   # None o "mp3" => audio MP3
    height: int | None = None
    ratelimit: int | None = None   # bytes/s; para pruebas y demos


async def _difusor():
    """Reparte los eventos de progreso a todos los websockets conectados.
    Itera sobre una copia (los clientes entran/salen mientras hay awaits) y
    nunca muere por un fallo de envío."""
    while True:
        msg = await cola_eventos.get()
        for ws in list(clientes_ws):
            try:
                await ws.send_json(msg)
            except Exception:
                clientes_ws.discard(ws)


def emitir(msg: dict):
    """Desde los hilos de descarga: encola un evento hacia los websockets."""
    global ultimo_evento
    ultimo_evento = msg
    if loop_principal and cola_eventos is not None:
        loop_principal.call_soon_threadsafe(cola_eventos.put_nowait, msg)


@app.get("/api/health")
async def health():
    return {"ok": True, "version": __version__, "ffmpeg": ffmpeg_listo,
            "ffmpeg_error": ffmpeg_error, "downloading": descarga_activa.is_set(),
            "phase": fase_descarga}


@app.post("/api/load")
async def load(req: LoadReq):
    url = req.url.strip()
    if not url:
        return {"error": "Please enter a YouTube URL."}
    opts = opciones_ydl({
        "quiet": True, "no_warnings": True, "geo_bypass": True,
        "socket_timeout": 30, "extractor_retries": 2, "retries": 2,
        "noplaylist": True,
    })

    def extraer():
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=False)

    # executor de módulo: un `with ThreadPoolExecutor` aquí haría shutdown(wait=True)
    # al saltar el timeout y bloquearía el event loop hasta que yt-dlp terminase
    try:
        info = await asyncio.wait_for(
            asyncio.get_running_loop().run_in_executor(EXECUTOR, extraer),
            timeout=TIMEOUT_EXTRACCION)
    except asyncio.TimeoutError:
        return {"error": f"Timeout: YouTube took longer than {TIMEOUT_EXTRACCION}s to answer. Try again."}
    except Exception as e:
        return {"error": mensaje_error(e), "blocked": _es_error_bot(e)}

    if not info:
        return {"error": "Could not retrieve video information."}
    if info.get("_type") == "playlist" or "entries" in info:
        return {"error": "Playlists aren't supported. Paste a link to a single video."}

    formatos = procesar_formatos_video(info.get("formats", []))
    if not formatos:
        return {"error": "No downloadable video formats found for this video."}

    # chips: la mejor variante de las 2 alturas más altas (la lista ya viene
    # ordenada desc y la primera aparición de cada altura es la mejor)
    top, vistas = [], set()
    for f in formatos:
        if f["height"] not in vistas:
            vistas.add(f["height"])
            top.append(f)
        if len(top) == 2:
            break

    dur = info.get("duration") or 0
    duracion = f"{int(dur) // 3600}:{int(dur) % 3600 // 60:02d}:{int(dur) % 60:02d}" \
        if dur >= 3600 else f"{int(dur) // 60}:{int(dur) % 60:02d}"

    return {
        "title": info.get("title"),
        "channel": info.get("uploader") or info.get("channel") or "",
        "duration": duracion if dur else "",
        "thumbnail": info.get("thumbnail") or "",
        "top": [{k: f[k] for k in ("format_id", "height", "label")} for f in top],
        "formats": [{k: f[k] for k in ("format_id", "height", "label")} for f in formatos],
    }


@app.post("/api/download")
async def download(req: DownloadReq):
    if descarga_activa.is_set():
        return {"error": "A download is already in progress."}
    if not preparar_ffmpeg():
        if ffmpeg_error:
            return {"error": f"ffmpeg setup failed ({ffmpeg_error}). Retrying in the background, "
                             "please try again in a moment.", "ffmpeg": False}
        return {"error": "Setting up ffmpeg (first run only)… please try again in a few seconds.",
                "ffmpeg": False}
    descarga_activa.set()
    cancelar_descarga.clear()
    threading.Thread(target=_descargar, args=(req,), daemon=True).start()
    return {"started": True}


@app.post("/api/cancel")
async def cancel():
    if not descarga_activa.is_set():
        return {"error": "No download in progress."}
    if fase_descarga == "processing":
        return {"error": "Can't cancel while ffmpeg is merging/converting, it's almost done."}
    cancelar_descarga.set()
    return {"cancelling": True}


def _limpiar_temporales(rutas):
    """Borra los .part/.ytdl de una descarga cancelada."""
    for ruta in rutas:
        for candidata in (ruta, ruta + ".part", ruta + ".ytdl"):
            try:
                os.remove(candidata)
            except OSError:
                pass


def _descargar(req: DownloadReq):
    global fase_descarga
    ultimo_emit = 0.0
    temporales = set()

    def hook(d):
        nonlocal ultimo_emit
        if cancelar_descarga.is_set():
            raise DownloadCancelled("cancelled by user")
        try:
            for k in ("tmpfilename", "filename"):
                if d.get(k):
                    temporales.add(d[k])
            if d["status"] == "downloading":
                ahora = time.monotonic()
                if ahora - ultimo_emit < INTERVALO_PROGRESO:
                    return   # yt-dlp llama al hook por cada chunk: limitamos a ~10/s
                ultimo_emit = ahora
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                hecho = d.get("downloaded_bytes", 0)
                emitir({
                    "status": "downloading",
                    "pct": round(hecho / total * 100, 1) if total else 0,
                    "speed": round((d.get("speed") or 0) / (1024 * 1024), 2),
                    "eta": d.get("eta"),
                })
            elif d["status"] == "finished":
                emitir({"status": "downloading", "pct": 100.0, "speed": 0, "eta": 0})
        except Exception:
            pass

    def pp_hook(d):
        # al entrar ffmpeg ya no se puede cancelar: lo marcamos para /api/cancel y la UI
        global fase_descarga
        if d.get("status") == "started" and fase_descarga != "processing":
            fase_descarga = "processing"
            emitir({"status": "processing"})

    es_audio = not req.format_id or req.format_id == "mp3"
    if es_audio:
        extra = {
            "format": "bestaudio/best",
            "outtmpl": str(CARPETA_DESCARGAS / "%(title)s.%(ext)s"),
            "postprocessors": [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "192",
            }],
        }
    else:
        h = req.height
        extra = {
            "format": (f"{req.format_id}+bestaudio/"
                       f"bestvideo[height={h}][protocol^=http]+bestaudio/"
                       f"best[height={h}][protocol^=http]/best[height={h}]"),
            "merge_output_format": "mkv",
            "outtmpl": str(CARPETA_DESCARGAS / f"%(title)s [{h}p].mkv"),
        }
    extra.update({"noplaylist": True, "quiet": True, "no_warnings": True,
                  "geo_bypass": True, "progress_hooks": [hook],
                  "postprocessor_hooks": [pp_hook]})
    if req.ratelimit:
        extra["ratelimit"] = req.ratelimit

    fase_descarga = "downloading"
    try:
        with yt_dlp.YoutubeDL(opciones_ydl(extra)) as ydl:
            ydl.download([req.url])
        emitir({"status": "done", "folder": str(CARPETA_DESCARGAS)})
    except DownloadCancelled:
        _limpiar_temporales(temporales)
        emitir({"status": "cancelled"})
    except Exception as e:
        if _es_error_bot(e):
            emitir({"status": "blocked", "message": MENSAJE_BLOQUEO})
        else:
            emitir({"status": "error", "message": mensaje_error(e)})
    finally:
        fase_descarga = None
        cancelar_descarga.clear()
        descarga_activa.clear()


@app.websocket("/ws")
async def ws_progreso(ws: WebSocket, token: str | None = None):
    if TOKEN and token != TOKEN:
        await ws.close(code=1008)
        return
    await ws.accept()
    clientes_ws.add(ws)
    try:
        # resincronización: si el cliente reconecta en mitad (o justo después)
        # de una descarga, con esto recupera el estado que se haya perdido
        await ws.send_json({"status": "sync", "downloading": descarga_activa.is_set(),
                            "last": ultimo_evento})
        while True:
            await ws.receive_text()  # keepalive; el cliente no manda nada útil
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        clientes_ws.discard(ws)


def _vigilar_padre(pid: int):
    """Si el proceso padre (Electron) muere, el backend se cierra solo.
    Evita huérfanos incluso si Electron crashea o lo matan a la fuerza."""
    def _esperar():
        try:
            import ctypes
            SYNCHRONIZE = 0x00100000
            h = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, pid)
            if h:
                ctypes.windll.kernel32.WaitForSingleObject(h, 0xFFFFFFFF)
        except Exception:
            pass
        os._exit(0)
    threading.Thread(target=_esperar, daemon=True).start()


if __name__ == "__main__":
    try:
        parser = argparse.ArgumentParser()
        parser.add_argument("--port", type=int, default=8765)
        parser.add_argument("--parent-pid", type=int, default=0)
        parser.add_argument("--token", default="")
        args = parser.parse_args()
        TOKEN = args.token or None
        if args.parent_pid:
            _vigilar_padre(args.parent_pid)
        uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
    except Exception:
        # congelado no hay consola: deja el traceback en el log de %TEMP%
        traceback.print_exc()
        raise
