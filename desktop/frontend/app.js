// Frontend real: habla con el backend Python local (FastAPI) por HTTP y
// recibe el progreso de descarga por WebSocket. Puerto y token los decide el
// proceso main y llegan por la query de index.html.
const QUERY = new URLSearchParams(location.search);
let PORT = QUERY.get("port") || "8765";
let TOKEN = QUERY.get("token") || "";
const api = () => `http://127.0.0.1:${PORT}`;
const $ = (id) => document.getElementById(id);

async function llamar(ruta, cuerpo) {
  const r = await fetch(api() + ruta, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-YTD4K-Token": TOKEN },
    body: JSON.stringify(cuerpo || {}),
  });
  return r.json();
}

// barra de título custom
$("tb-min").addEventListener("click", () => window.wctl.minimizar());
$("tb-close").addEventListener("click", () => window.wctl.cerrar());
$("tb-theme").addEventListener("click", () =>
  document.documentElement.classList.toggle("oscuro"));

let seleccion = null;      // {format_id, height, label} o {format_id:"mp3"}
let urlActual = "";
let descargando = false;

function estado(msg, tipo) {
  const e = $("estado");
  e.textContent = msg || "";
  e.className = "estado" + (tipo ? " " + tipo : "");
}

function etiquetaAltura(h) {
  return h >= 4320 ? "8K" : h >= 2160 ? "4K" : h + "p";
}

function finDescarga() {
  descargando = false;
  $("dl").classList.remove("quieto");
  $("cancel").classList.add("oculto");
}

// ── WebSocket de progreso (reconecta solo) ──
let ws = null;
function conectarWS() {
  try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(TOKEN)}`);
  ws.onmessage = (ev) => manejarProgreso(JSON.parse(ev.data));
  ws.onclose = () => setTimeout(conectarWS, 1500);
}
conectarWS();

// pintado de la barra coalescido a un frame: el backend ya limita los eventos
// a ~10/s, pero así nunca forzamos más de un layout por frame
let progresoPendiente = null;
function pintarProgreso() {
  const m = progresoPendiente;
  progresoPendiente = null;
  if (!m) return;
  const frac = Math.max(0, Math.min(100, m.pct)) / 100;
  $("fill").style.width = `calc((100% - 6px) * ${frac})`;
  $("knob").style.left = `calc(3px + (100% - 6px) * ${frac})`;
  $("pct").textContent = m.pct.toFixed(0) + "%";
  let det = `${seleccion ? seleccion.label : ""} · ${m.speed} MB/s`;
  if (m.eta) det += ` · ETA ${m.eta}s`;
  $("detalle").textContent = det;
}

function manejarProgreso(m) {
  if (m.status === "sync") {
    // al (re)conectar el WS: si creíamos estar descargando y el backend ya no
    // lo está, recuperamos el evento final que nos perdimos (o lo damos por
    // interrumpido si el backend se reinició)
    if (descargando && !m.downloading) {
      const final = ["done", "error", "blocked", "cancelled"];
      if (m.last && final.includes(m.last.status)) manejarProgreso(m.last);
      else { finDescarga(); $("pct").textContent = "✗ Interrupted"; $("detalle").textContent = ""; }
    }
    return;
  }
  if (m.status === "downloading") {
    $("progreso").classList.remove("oculto");
    $("cancel").classList.remove("oculto");
    const primero = !progresoPendiente;
    progresoPendiente = m;
    if (primero) requestAnimationFrame(pintarProgreso);
  } else if (m.status === "processing") {
    $("cancel").classList.add("oculto"); // ffmpeg no se puede interrumpir limpio
    $("pct").textContent = "Processing…";
    $("detalle").textContent = "merging / converting with ffmpeg";
  } else if (m.status === "done") {
    finDescarga();
    $("fill").style.width = "calc(100% - 6px)";
    $("knob").style.left = "calc(100% - 3px)";
    $("pct").textContent = "✓ Complete";
    $("pct").classList.add("fin");
    $("detalle").textContent = "saved to " + m.folder;
  } else if (m.status === "cancelled") {
    finDescarga();
    $("pct").textContent = "Cancelled";
    $("detalle").textContent = "";
  } else if (m.status === "blocked" || m.status === "error") {
    finDescarga();
    $("pct").textContent = "✗ Failed";
    $("detalle").textContent = "";
    estado(m.message, "error");
  }
}

// ── cargar vídeo (extracción real) ──
$("url").addEventListener("keydown", (e) => { if (e.key === "Enter") $("load").click(); });
$("thumb-img").addEventListener("error", () => $("thumb-img").classList.add("sin"));

$("load").addEventListener("click", async () => {
  const url = $("url").value.trim();
  if (!url) { estado("Please enter a YouTube URL.", "error"); return; }

  const btn = $("load");
  if (btn.disabled) return;
  btn.disabled = true;
  estado("");
  let segundos = 0;
  btn.textContent = "Loading…";
  const contador = setInterval(() => {
    segundos++;
    btn.textContent = `Loading… ${segundos}s`;
  }, 1000);

  try {
    const datos = await llamar("/api/load", { url });
    if (datos.error) { estado(datos.error, "error"); return; }

    urlActual = url;
    // tarjeta de vídeo
    $("thumb-img").classList.remove("sin");
    $("thumb-img").src = datos.thumbnail;
    $("dur").textContent = datos.duration;
    $("titulo").textContent = datos.title;
    $("canal").textContent = datos.channel;
    $("video").classList.remove("oculto");
    requestAnimationFrame(() => $("video").classList.add("visible"));

    // chips: 2 mejores calidades reales + MP3
    const chips = $("chips");
    chips.innerHTML = "";
    const opciones = [
      ...datos.top.map((f) => ({ ...f, texto: etiquetaAltura(f.height) })),
      { format_id: "mp3", height: 0, label: "MP3", texto: "MP3" },
    ];
    opciones.forEach((op, i) => {
      const c = document.createElement("button");
      c.className = "chip";
      c.textContent = op.texto;
      c.title = op.label;
      c.addEventListener("click", () => {
        chips.querySelectorAll(".chip").forEach((x) => x.classList.remove("sel"));
        c.classList.add("sel");
        seleccion = op;
      });
      chips.appendChild(c);
      setTimeout(() => {
        c.classList.add("visible");
        if (i === 0) { c.classList.add("sel"); seleccion = op; }
      }, 120 * i + 150);
    });

    setTimeout(() => $("dl").classList.remove("oculto"), 120 * opciones.length + 300);
  } catch (e) {
    estado("Backend not reachable. Is the Python server running?", "error");
  } finally {
    clearInterval(contador);
    btn.disabled = false;
    btn.textContent = "Load Video";
  }
});

// ── descargar (real) ──
$("dl").addEventListener("click", async () => {
  if (descargando || !seleccion || !urlActual) return;
  descargando = true;
  $("dl").classList.add("quieto");
  $("progreso").classList.remove("oculto");
  $("pct").classList.remove("fin");
  $("pct").textContent = "0%";
  $("detalle").textContent = "starting…";
  $("fill").style.width = "0";
  $("knob").style.left = "3px";
  $("cancel").disabled = false;
  $("cancel").textContent = "Cancel";
  estado("");

  try {
    const datos = await llamar("/api/download", {
      url: urlActual,
      format_id: seleccion.format_id,
      height: seleccion.height || null,
      ratelimit: null,
    });
    if (datos.error) {
      finDescarga();
      $("progreso").classList.add("oculto");
      estado(datos.error, "error");
    }
  } catch (e) {
    finDescarga();
    $("progreso").classList.add("oculto");
    estado("Backend not reachable.", "error");
  }
});

// ── cancelar descarga ──
$("cancel").addEventListener("click", async () => {
  if (!descargando) return;
  $("cancel").disabled = true;
  $("cancel").textContent = "Cancelling…";
  try {
    const r = await llamar("/api/cancel");
    if (r.error) { estado(r.error, "error"); $("cancel").disabled = false; $("cancel").textContent = "Cancel"; }
  } catch {
    $("cancel").disabled = false;
    $("cancel").textContent = "Cancel";
  }
});

// ── estado del backend (crash / relanzado) ──
if (window.backend) {
  window.backend.onEstado((d) => {
    if (d.estado === "caido") {
      estado("The download engine stopped unexpectedly, restarting…", "error");
    } else if (d.estado === "listo") {
      PORT = String(d.port); TOKEN = d.token || "";
      conectarWS(); // el 'sync' del WS resincroniza la descarga en curso
      estado("");
    } else if (d.estado === "muerto") {
      estado("The download engine could not be restarted. Please reopen the app.", "error");
    }
  });
}

// ── banner de actualización interactivo ──
let updEstado = "idle"; // idle -> disponible -> descargando -> listo
function updRender(datos) {
  const caja = $("upd"), txt = $("upd-txt"), btn = $("upd-btn"),
        bar = $("upd-bar"), fill = $("upd-fill");
  if (datos.tipo === "disponible") {
    updEstado = "disponible";
    txt.textContent = `Version ${datos.version} available`;
    btn.textContent = "Install";
    btn.disabled = false;
    caja.classList.remove("oculto");
  } else if (datos.tipo === "progreso") {
    updEstado = "descargando";
    bar.classList.remove("oculto");
    fill.style.width = Math.round(datos.pct) + "%";
    txt.textContent = `Downloading update… ${Math.round(datos.pct)}%`;
    btn.textContent = "Install";
    btn.disabled = true;
  } else if (datos.tipo === "listo") {
    updEstado = "listo";
    bar.classList.add("oculto");
    txt.textContent = "Update ready ✓";
    btn.textContent = "Restart";
    btn.disabled = false;
  } else if (datos.tipo === "ocupado") {
    txt.textContent = "Finish the current download first";
    setTimeout(() => { if (updEstado === "listo") txt.textContent = "Update ready ✓"; }, 4000);
  } else if (datos.tipo === "error") {
    updEstado = "idle";
    txt.textContent = "Update failed — will retry on next launch";
    btn.disabled = true;
    setTimeout(() => caja.classList.add("oculto"), 6000);
  }
}
if (window.updater) window.updater.onEvento(updRender);
$("upd-btn").addEventListener("click", () => {
  if (updEstado === "disponible") {
    window.SIM_UPD ? window.SIM_UPD() : window.updater.descargar();
  } else if (updEstado === "listo") {
    if (!window.SIM_UPD) window.updater.instalar();
  }
});

// ── modos demo (capturas automatizadas) ──
// demo=1: carga un vídeo real y cambia a oscuro (screenshots claro+oscuro)
// demo=2: flujo completo para el GIF — carga, selecciona y descarga de verdad
// simulación del banner de update para verificación visual en dev:
// PROTO_UPDTEST=1 (query updtest=1) recorre disponible→descarga→listo sin red
if (QUERY.get("updtest") === "1") {
  window.SIM_UPD = () => {
    let p = 0;
    const t = setInterval(() => {
      p += 7;
      updRender({ tipo: "progreso", pct: Math.min(100, p) });
      if (p >= 100) { clearInterval(t); updRender({ tipo: "listo" }); }
    }, 180);
  };
  setTimeout(() => updRender({ tipo: "disponible", version: "9.9.9" }), 800);
  setTimeout(() => $("upd-btn").click(), 2200); // pulsa Install solo
}

const DEMO = QUERY.get("demo");
if (DEMO === "1" || DEMO === "2") {
  // demo 1 (screenshots): vídeo corto. demo 2 (GIF): vídeo grande para que
  // la barra de progreso se aprecie varios segundos con velocidad y ETA.
  $("url").value = DEMO === "1"
    ? "https://www.youtube.com/watch?v=jNQXAC9IVRw"
    : "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  setTimeout(() => $("load").click(), 1200);
  if (DEMO === "1") {
    setTimeout(() => $("tb-theme").click(), 10000);
  } else {
    // al aparecer el botón: elegir el 2º chip (1440p) y descargar
    const espera = setInterval(() => {
      if (!$("dl").classList.contains("oculto")) {
        clearInterval(espera);
        const chips = document.querySelectorAll(".chip");
        if (chips[1]) chips[1].click();
        setTimeout(() => $("dl").click(), 1200);
      }
    }, 200);
  }
}
