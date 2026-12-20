// Proceso main: lanza el backend Python local, espera a que responda y abre
// la ventana. Al cerrar la app, mata el backend. Si ya hay un backend en el
// puerto por defecto (p. ej. lanzado a mano en desarrollo), lo reutiliza.
//
// Seguridad local: el backend se arranca con un token aleatorio que solo
// conocen este proceso y el renderer (vía query de index.html); cualquier
// otra web/proceso que hable con 127.0.0.1 recibe 401. El puerto se elige
// libre (8765 si está disponible) y se pasa igualmente al renderer.
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');

const PUERTO_PREFERIDO = 8765;
const BACKEND_PY = path.join(__dirname, '..', 'backend', 'server.py');
// empaquetado: el backend va como exe dentro de resources/ (ver extraResources)
const BACKEND_EXE = path.join(process.resourcesPath || '', 'backend', 'ytd4k-backend.exe');

let puerto = PUERTO_PREFERIDO;
let token = '';                 // vacío si reutilizamos un backend ajeno (dev)
let procesoBackend = null;
let reinicios = 0;              // relanzados automáticos tras un crash
let saliendo = false;
let win = null;

// auto-update interactivo (solo empaquetado; los Releases v2 van como
// prerelease para no pisar el canal de la app clásica). Flujo: detectar ->
// avisar en la UI -> el usuario pulsa Install -> barra de progreso ->
// Restart aplica la update y reabre la app.
let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.allowPrerelease = true;
  autoUpdater.autoDownload = false; // descarga solo cuando el usuario acepta
} catch {}

// ── helpers HTTP contra el backend ──
function peticion(metodo, ruta, p = puerto) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p, path: ruta, method: metodo,
      headers: token ? { 'X-YTD4K-Token': token } : {},
    }, (res) => {
      let cuerpo = '';
      res.on('data', (c) => { cuerpo += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('status ' + res.statusCode));
        try { resolve(JSON.parse(cuerpo)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(1500, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// health válido = es NUESTRO backend (no cualquier cosa escuchando en el puerto)
async function ping(p = puerto) {
  const h = await peticion('GET', '/api/health', p);
  if (!h || h.ok !== true) throw new Error('not our backend');
  return h;
}

async function hayDescarga() {
  try { return (await ping()).downloading === true; } catch { return false; }
}

function puertoLibre(preferido) {
  const probar = (p) => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(p, '127.0.0.1', () => {
      const real = srv.address().port;
      srv.close(() => resolve(real));
    });
  });
  return probar(preferido).catch(() => probar(0));
}

function avisarUI(canal, datos) {
  try { if (win && !win.isDestroyed()) win.webContents.send(canal, datos); } catch {}
}

async function asegurarBackend() {
  // backend ya vivo en el puerto por defecto (dev): lo reutilizamos sin token
  try { await ping(PUERTO_PREFERIDO); puerto = PUERTO_PREFERIDO; token = ''; return 'reutilizado'; } catch {}

  puerto = await puertoLibre(PUERTO_PREFERIDO);
  token = crypto.randomBytes(16).toString('hex');
  // --parent-pid: el backend se autocierra si este proceso muere (anti-huérfanos)
  const args = ['--port', String(puerto), '--parent-pid', String(process.pid), '--token', token];
  const proc = app.isPackaged
    ? spawn(BACKEND_EXE, args, { stdio: 'ignore', windowsHide: true })
    : spawn('python', [BACKEND_PY, ...args], { stdio: 'ignore', windowsHide: true });
  procesoBackend = proc;

  let fallo = null;
  proc.on('error', (e) => { fallo = e; });   // p. ej. ENOENT si no hay python en dev
  proc.on('exit', (code) => {
    if (procesoBackend !== proc) return;      // ya reemplazado por un relanzado
    procesoBackend = null;
    if (saliendo) return;
    console.error('backend terminó inesperadamente, código', code);
    backendCaido();
  });

  // hasta ~20s de margen (la primera vez uvicorn tarda un poco en importar)
  for (let i = 0; i < 80; i++) {
    if (fallo) throw new Error('No se pudo lanzar el backend: ' + fallo.message);
    try { await ping(); return 'lanzado'; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('El backend no respondió en el puerto ' + puerto);
}

// Crash del backend en mitad de la sesión: se relanza UNA vez y se avisa a la
// UI (que reconecta el websocket y resincroniza el estado de descarga).
async function backendCaido() {
  avisarUI('backend:estado', { estado: 'caido' });
  if (reinicios >= 1) {
    avisarUI('backend:estado', { estado: 'muerto' });
    return;
  }
  reinicios++;
  try {
    await asegurarBackend();
    avisarUI('backend:estado', { estado: 'listo', port: puerto, token });
  } catch (e) {
    console.error(e.message);
    avisarUI('backend:estado', { estado: 'muerto' });
  }
}

function matarBackend() {
  if (procesoBackend && !procesoBackend.killed) {
    // taskkill /T: el onefile de PyInstaller son DOS procesos (bootloader +
    // hijo); matar solo al padre dejaba el backend real huérfano.
    try {
      spawnSync('taskkill', ['/pid', String(procesoBackend.pid), '/T', '/F'], { windowsHide: true });
    } catch {
      procesoBackend.kill();
    }
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 500,
    height: 600,
    resizable: false,
    autoHideMenuBar: true,
    backgroundColor: '#e3edf7',
    title: 'YTDownloader4K',
    icon: path.join(__dirname, 'icon.ico'), // taskbar/ventana también en dev
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false, // el progreso sigue fluido al minimizar
    },
  });

  ipcMain.on('win:min', () => win.minimize());
  // Cerrar con descarga en curso: confirmar, y si acepta cancelar la descarga
  // en el backend (borra el .part) antes de salir.
  ipcMain.on('win:close', async () => {
    if (await hayDescarga()) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Keep downloading', 'Quit anyway'],
        defaultId: 0, cancelId: 0,
        message: 'A download is in progress.',
        detail: 'Quitting now will cancel it and remove the partial file.',
      });
      if (response !== 1) return;
      try { await peticion('POST', '/api/cancel'); } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    win.close();
  });

  // ── updater -> UI (banner interactivo en el renderer) ──
  if (autoUpdater) {
    const avisar = (datos) => avisarUI('update:evento', datos);
    autoUpdater.on('update-available', (info) =>
      avisar({ tipo: 'disponible', version: info.version }));
    autoUpdater.on('download-progress', (p) =>
      avisar({ tipo: 'progreso', pct: p.percent }));
    autoUpdater.on('update-downloaded', () => avisar({ tipo: 'listo' }));
    autoUpdater.on('error', (e) =>
      avisar({ tipo: 'error', mensaje: String(e && e.message || e).slice(0, 120) }));
    ipcMain.on('update:descargar', () => autoUpdater.downloadUpdate().catch(() => {}));
    ipcMain.on('update:instalar', async () => {
      // promesa del README: una update nunca interrumpe una descarga
      if (await hayDescarga()) { avisar({ tipo: 'ocupado' }); return; }
      autoUpdater.quitAndInstall(true, true);
    });
  }

  // Arnés de capturas para verificación y material promocional:
  //   PROTO_SHOT=1            -> screenshots (inicio, cargado claro, cargado oscuro)
  //   PROTO_SHOT=1 PROTO_GIF=1 -> frames cada 160ms para componer un GIF del flujo
  const shotMode = !!process.env.PROTO_SHOT;
  const gifMode = !!process.env.PROTO_GIF;
  const updTest = !!process.env.PROTO_UPDTEST; // simular banner de update en dev
  const query = { port: String(puerto), token };
  if (updTest) query.updtest = '1';
  else if (shotMode) query.demo = gifMode ? '2' : '1';
  win.loadFile('index.html', { query });

  if (shotMode) {
    const dir = process.env.PROTO_SHOT_DIR || __dirname;
    const snap = (nombre, ms) =>
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(dir, nombre), img.toPNG());
          console.log('guardada', nombre);
        } catch (e) {
          console.error('error capturando', nombre, e.message);
        }
      }, ms);

    if (gifMode) {
      const framesDir = path.join(dir, 'frames');
      fs.mkdirSync(framesDir, { recursive: true });
      let i = 0;
      const timer = setInterval(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(framesDir, `f${String(i++).padStart(3, '0')}.png`),
                           img.toPNG());
        } catch {}
      }, 160);
      setTimeout(() => { clearInterval(timer); console.log('frames:', i); app.quit(); }, 26000);
    } else {
      snap('cap_1_inicio.png', 1500);
      snap('cap_2_claro.png', 8800);   // cargado, tema claro
      snap('cap_3_oscuro.png', 11500); // el demo cambia a oscuro a los ~10s
      setTimeout(() => app.quit(), 12500);
    }
  }
}

// Identidad de la app en Windows: agrupa bien en la barra de tareas y hace
// que notificaciones/jump-list usen nuestro icono (mismo id que appId del build)
app.setAppUserModelId('com.zabalex.ytdownloader4k');

app.whenReady().then(async () => {
  try {
    await asegurarBackend();
  } catch (e) {
    console.error(e.message);
  }
  createWindow();
  if (app.isPackaged && autoUpdater) {
    autoUpdater.checkForUpdates().catch(() => {});
  }
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { saliendo = true; });
app.on('will-quit', matarBackend);
