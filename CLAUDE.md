# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

YTDownloader4K downloads YouTube videos up to 4K (MKV) or extracts 192 kbps MP3, using **yt-dlp**. The repo holds **two generations of the app**:

- **`desktop/` — v2, the product.** A local **Python FastAPI backend** (`desktop/backend/server.py`, yt-dlp + ffmpeg, bound to `127.0.0.1:8765`) plus an **Electron frontend** (`desktop/frontend/`, frameless neumorphic UI, light/dark). Shipped as a one-click NSIS installer (`YTDownloader4K-Setup-X.Y.Z.exe`) that auto-updates via electron-updater. Current line: 2.0.x.
- **`src/` — v1, frozen at 1.7.5 (EOL).** Single-file Tkinter GUI (`src/descargador.py`) shipped as a portable PyInstaller exe. **Do not develop on it.** It stays as reference, and its hard-won yt-dlp logic was ported into `server.py`.
- **Shared:** `src/formatos.py` — pure, unit-tested format-selection logic imported by *both* apps. `tests/test_formatos.py` is the only test suite.
- `prototipos/` is a gitignored local design lab (Tkinter/Electron mockups with fake data). Not part of the product.

## Commands

```bash
# v2 — run from source (Electron spawns the backend itself and kills it on exit)
pip install -r desktop/backend/requirements.txt   # fastapi, uvicorn[standard], yt-dlp — pinned (ffmpeg is auto-downloaded at runtime)
cd desktop/frontend && npm install && npm start

# backend alone (Electron reuses a backend already listening on 8765 instead of spawning one)
python desktop/backend/server.py                  # Swagger at http://127.0.0.1:8765/docs

# tests (stdlib only, no deps needed)
python -m unittest discover -s tests -v
python -m unittest tests.test_formatos.TestProcesarFormatosVideo.test_descarta_hls_y_prefiere_dash -v   # single test

# local packaging (mirrors CI)
cd desktop/backend && pyinstaller ytd4k-backend.spec     # -> backend/dist/ytd4k-backend.exe (must exist before npm run dist)
cd desktop/frontend && npm run dist                      # -> frontend/dist/YTDownloader4K-Setup-<version>.exe
```

Dev/verification harness in `main.js` (env vars, dev only): `PROTO_SHOT=1` takes 3 screenshots (start, loaded light, loaded dark) into `PROTO_SHOT_DIR`; add `PROTO_GIF=1` for frames every 160 ms (used to build `docs/demo.gif`); `PROTO_UPDTEST=1` runs the update banner through available → downloading → ready with no network. Demo modes load real videos and `demo=2` performs a real ~70 MB download.

There is no linter. `.sonar/` is not part of the local workflow.

## Release process (v2) — the critical workflow

CI does the build: pushing a tag `v2.x.y` triggers `.github/workflows/release-desktop.yml` (tests → PyInstaller backend → `npm version` synced to the tag → pre-create the GitHub release with `gh` → `electron-builder --publish always`). Tags `v1.*` go to the legacy `release.yml` and must not be used anymore.

Steps, following the v2.0.1/v2.0.2 commits:
1. Code change + bump `"version"` in `desktop/frontend/package.json` **and** `__version__` in `server.py` in the same `feat:/fix:` commit ("...; bump to 2.x.y"). Builds are pinned: bump `yt-dlp==` in `desktop/backend/requirements.txt` (that is what users get) and `npm update` so `package-lock.json` moves too.
2. `docs:` commit: `CHANGELOG.md` entry, and in `README.md` the version badge, the installer download link and the release-notes link (all hardcode the version).
3. Push `main`, push the tag `v2.x.y`. Then write the release notes on GitHub (the workflow creates the release with placeholder notes).

Hard rules:
- **v2 releases must stay `prerelease`.** `releases/latest` must keep pointing at v1.7.5: the legacy exes compare semver against `releases/latest` and would try to "update" to a v2 asset that does not exist for them. electron-updater has `allowPrerelease = true` to compensate. Encoded in `package.json` (`releaseType: prerelease`) and in the workflow.
- The workflow pre-creates the release shell before electron-builder because parallel asset uploads created duplicate releases in v2.0.0. Keep that step.
- `.gitignore` ignores `*.spec`; new spec files need `git add -f`. `package-lock.json` **is** tracked (reproducible Electron/electron-builder versions in CI).
- Never bulk-edit `README.md`/`CHANGELOG.md` with PowerShell `Get-Content | Set-Content`: it corrupted the UTF-8 emojis once. Use the Edit tool or Python.
- Pushes go to `ZabaHD4K/DescargadorYT` as `Zabalex`; `gh` has multiple accounts, switch to `ZabaHD4K` before pushing (see memory note).
- Root `YTDownloader4k.exe` and `version.txt` are v1 compat shims. **Do not touch them**; they stay at 1.7.5 forever.

## Architecture (v2)

**Process model.** `main.js` is the orchestrator: on `whenReady` it pings `/api/health` on 8765 (a dev backend started by hand is reused, no token); otherwise it picks a free port (8765 preferred), generates a per-session **token**, spawns the backend (`python server.py` in dev, `resources/backend/ytd4k-backend.exe` when packaged, bundled via `extraResources`) with `--port --parent-pid --token` and polls health for up to 20 s. Port and token reach the renderer as the query string of `index.html`. If the backend process exits unexpectedly it is relaunched **once** and the renderer is told via `backend:estado` (caido/listo/muerto). Anti-orphan is deliberately **double**: on `will-quit` Electron runs `taskkill /T /F` on the backend PID (a PyInstaller onefile is bootloader + child, a plain `kill()` left the real server alive), and the backend's `_vigilar_padre` watchdog waits on Electron's process handle and `os._exit`s if it dies. When frozen (`console=False`) PyInstaller leaves `sys.stdout = None` and uvicorn crashes on its first log line, so `server.py` redirects stdout/stderr to `%TEMP%\ytd4k-backend.log` at import time (rotated to `.log.1` above 2 MB; `noprogress` keeps yt-dlp's progress bar out of it). Don't simplify any of this.

**API contract** (`server.py` ↔ `app.js`): every `/api/*` call except health needs header `X-YTD4K-Token` (401 otherwise) and the websocket needs `?token=`; CORS only allows origin `null` (what Electron's `file://` page sends). `POST /api/load {url}` → `{title, channel, duration, thumbnail, top:[2 best heights], formats:[all]}` or `{error, blocked?}`; `POST /api/download {url, format_id|"mp3", height, ratelimit?}` → `{started}` or `{error}` (refused with a clear message while ffmpeg is still being installed); `POST /api/cancel` → `{cancelling}` or `{error}` (not possible once ffmpeg is merging); `GET /api/health` (`ok, version, ffmpeg, ffmpeg_error, downloading, phase`). `WS /ws` first sends `{status: "sync", downloading, last}` so a reconnecting client recovers a missed final event, then streams `{status: downloading|processing|done|cancelled|blocked|error, pct, speed (MB/s), eta, folder, message}`; progress is throttled to ~10 events/s in the hook. Only **one download at a time** (`descarga_activa` Event). yt-dlp `progress_hooks` run in a worker thread and reach the websocket via `emitir()` → `call_soon_threadsafe` → asyncio queue → `_difusor` (iterates a copy of the client set and never dies on a send error). Extraction runs in the module-level `EXECUTOR` with a 90 s `wait_for`; never wrap it in a `with ThreadPoolExecutor` (its `shutdown(wait=True)` blocked the event loop on timeout). Cancel works by raising `DownloadCancelled` from the progress hook and deleting the collected `tmpfilename`s. Raw yt-dlp errors go through `mensaje_error()` (table `_ERRORES_AMIGABLES`) before reaching the UI. Errors are returned as 200 + `{"error": ...}`, not HTTP errors; the renderer checks `datos.error`.

**Frontend.** `preload.js` exposes three bridges via `contextBridge`: `window.wctl` (minimize/close for the custom titlebar), `window.updater` (`onEvento`, `descargar`, `instalar`) and `window.backend` (`onEstado`). `app.js` is the whole renderer; `llamar()` adds the token header, the websocket reconnects on close and handles `sync`, progress painting is coalesced per `requestAnimationFrame` with widths in `calc(%)` (no layout reads). `index.html` carries a CSP (`connect-src` limited to `127.0.0.1:*`, images to YouTube thumbnail hosts), so new external resources need a CSP update. Theme is toggled with the `oscuro` class on `document.documentElement` (not `body`, the html element paints the background). `backgroundThrottling: false` keeps progress and demo timers running when the window is hidden.

**Update flow** (interactive since 2.0.2): `autoDownload = false`; main forwards `update-available / download-progress / update-downloaded / error` to the renderer as `update:evento`; the banner's single button sends `update:descargar` then `update:instalar` (`quitAndInstall(true, true)`). Both `update:instalar` and the titlebar close button first ask the backend whether a download is running: the update replies `{tipo: "ocupado"}`, the close shows a confirm dialog and cancels the download before quitting. Backend `__version__` is exposed in `/api/health` and is bumped together with `package.json`.

**yt-dlp rules that both apps follow (ported from v1, keep them):**
- **One** `extract_info` call with yt-dlp's default client selection. Never force `player_client` (web/android/tv): it needs PO tokens and drops resolutions. Extraction runs in an executor with a hard 90 s timeout.
- The format list goes through `procesar_formatos_video()` in `src/formatos.py`: dedup by `height_vcodec_fps_dynamicRange` (HDR kept apart from SDR) keeping the highest `tbr`, audio-only dropped, and **HLS (`m3u8`) formats discarded**: yt-dlp exposes them as inflated-`tbr` duplicates of the DASH formats and their mp4 has unset timestamps that break the MKV merge. Chips in the UI are the best variant of the two highest heights + MP3.
- Download format string is `format_id+bestaudio` with `[protocol^=http]` fallbacks (same HLS avoidance), `merge_output_format=mkv`, output `~/Downloads/%(title)s [<h>p].mkv`; audio is `bestaudio` → `FFmpegExtractAudio` mp3 192k.
- Every yt-dlp option dict must go through `opciones_ydl()` so `ffmpeg_location` and `noprogress` are set. ffmpeg/ffprobe live in `%LOCALAPPDATA%\YTDownloader4k\ffmpeg\` (shared with v1) and are downloaded in a thread on first run (size verified against Content-Length, failure reason kept in `ffmpeg_error`, `preparar_ffmpeg()` retries on demand); `/api/health` reports `ffmpeg: false` until then. The source is `ffmpeg-master-latest` from yt-dlp/FFmpeg-Builds on purpose: dated autobuild tags get purged, so there is no permanent URL to pin.
- YouTube's "sign in to confirm you're not a bot" wall is detected by `_es_error_bot()` and surfaced as `MENSAJE_BLOQUEO` with `blocked: true` instead of a raw traceback. Wrap any new yt-dlp call the same way.
- `server.py` imports `formatos` by inserting `../../src` into `sys.path` from source; when frozen it is bundled via `pathex` + `hiddenimports` in `ytd4k-backend.spec`. Keep the spec in sync if the backend grows new dynamic imports (uvicorn submodules are already listed).

## Legacy v1 notes (only if you must read `src/descargador.py`)

Tkinter, single-threaded UI with daemon threads updating widgets through `update_idletasks()`; `cerrar_app()` ends with `os._exit(0)`. At import time it self-updates when frozen (downloads the exe from `releases/latest`, verifies size against Content-Length, swaps via a `.bat` in `%TEMP%` with `.bak` rollback, relaunches through `explorer.exe`), ensures ffmpeg, and `pip install --upgrade`s yt-dlp when run from source. Single-instance PID lock via optional `psutil`. Its release flow (bump `__version__` + `version.txt`, recommit the root exe, tag `v1.x`) is retired.

## Conventions

- Code, comments and identifiers are in **Spanish**; user-facing UI strings (HTML, status messages, API error strings) are in **English**. Commit messages are in English with `feat:/fix:/docs:/ci:/chore:/release:` prefixes.
- Keep the backend in the single `server.py` and the renderer in the single `app.js` unless there is a strong reason to split; `formatos.py` is the place for pure, testable logic and anything added there needs a test in `tests/test_formatos.py`.
- End-to-end verification without the GUI: start `server.py --port 8766 --token x`, then exercise health → load → download/cancel over HTTP + websocket (the v2.1.0 work used a scratch script doing exactly that against both the source and the frozen exe). For the packaged app, `PROTO_SHOT=1` screenshots prove CORS/token/CSP work in the real renderer.
