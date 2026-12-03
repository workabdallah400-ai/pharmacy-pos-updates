const { app, BrowserWindow, Menu, ipcMain, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { getHardwareMachineId } = require('./hardwareId.cjs');
const backupRestore = require('./backupRestore.cjs');
const estockBackup = require('./estockBackup.cjs');
const dbStorage = require('./dbStorage.cjs');

let mainWindow;
let restoreInProgress = false;
let reportServer = null;
let reportServerPromise = null;
let reportServerModule = null;

function getOrCreateReportToken() {
  const envToken = String(process.env.REPORT_TOKEN || '').trim();
  if (envToken) return envToken;
  const tokenFile = path.join(app.getPath('userData'), 'report-token.txt');
  try {
    if (fs.existsSync(tokenFile)) {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) return existing;
    }
  } catch (e) {}
  const generated = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {}
  return generated;
}

// --- Embedded report / sync server (LAN + optional cloud) --------------
// Runs inside Electron so the shift QR code can open a styled Arabic report
// on any phone connected to the same Wi-Fi, with zero internet required.
async function startEmbeddedReportServer() {
  if (reportServer) return reportServer;
  if (reportServerPromise) return reportServerPromise;

  reportServerPromise = (async () => {
    try {
      reportServerModule = require(path.join(__dirname, '../server/index.cjs'));
      const { startReportServer } = reportServerModule;
      const dataDir = path.join(app.getPath('userData'), 'report-data');
      const token = getOrCreateReportToken();
      const basePort = Number(process.env.PHARMACY_REPORT_PORT || 4100);
      let lastError = null;
      for (let offset = 0; offset < 10; offset += 1) {
        try {
          reportServer = await startReportServer({ port: basePort + offset, dataDir, token });
          return reportServer;
        } catch (err) {
          lastError = err;
          if (err && err.code !== 'EADDRINUSE') break;
        }
      }
      console.warn('Embedded report server could not start:', lastError && lastError.message);
    } catch (err) {
      console.warn('Embedded report server failed to load:', err && err.message);
    }
    return null;
  })();

  try {
    return await reportServerPromise;
  } finally {
    reportServerPromise = null;
  }
}

function reportServerInfo() {
  if (!reportServer) {
    return { running: false, port: null, lanUrl: '', localUrl: '', token: '' };
  }
  // Recompute the LAN address on every call so the QR stays valid even if the
  // router handed the machine a new IP while the app was running.
  let lanUrl = reportServer.lanUrl;
  try {
    if (reportServerModule && reportServerModule.getLanIp) {
      const ip = reportServerModule.getLanIp();
      if (ip) lanUrl = `http://${ip}:${reportServer.port}`;
    }
  } catch (e) {}
  return {
    running: true,
    port: reportServer.port,
    lanUrl,
    localUrl: reportServer.localUrl,
    token: reportServer.token || ''
  };
}

ipcMain.handle('report:info', async () => {
  await startEmbeddedReportServer();
  return reportServerInfo();
});

ipcMain.handle('report:restart', async () => {
  try {
    if (reportServer && reportServer.close) await reportServer.close();
  } catch (e) {}
  reportServer = null;
  await startEmbeddedReportServer();
  return reportServerInfo();
});

ipcMain.handle('report:rotate-token', async () => {
  try {
    const nextToken = crypto.randomBytes(16).toString('hex');
    const tokenFile = path.join(app.getPath('userData'), 'report-token.txt');
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, `${nextToken}\n`, { encoding: 'utf8', mode: 0o600 });
    if (reportServer && typeof reportServer.rotateToken === 'function') {
      reportServer.rotateToken(nextToken);
    } else {
      await startEmbeddedReportServer();
    }
    const info = reportServerInfo();
    return { ok: true, ...info, token: nextToken };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'تعذر تدوير رمز الأمان.' };
  }
});

ipcMain.on('security:get-hardware-id', (event) => {
  try {
    event.returnValue = getHardwareMachineId();
  } catch (_) {
    event.returnValue = '';
  }
});

ipcMain.on('security:verify-ed25519', (event, { jwkPublicKey, signatureBytes, messageBytes } = {}) => {
  try {
    if (!jwkPublicKey || jwkPublicKey.kty !== 'OKP' || jwkPublicKey.crv !== 'Ed25519' || !jwkPublicKey.x) {
      event.returnValue = false;
      return;
    }
    const pubKey = crypto.createPublicKey({ key: jwkPublicKey, format: 'jwk' });
    const sigBuf = Buffer.from(signatureBytes || []);
    const msgBuf = Buffer.from(messageBytes || []);
    event.returnValue = Boolean(crypto.verify(null, msgBuf, pubKey, sigBuf));
  } catch (_) {
    event.returnValue = false;
  }
});

// --- CLOUDFLARE QUICK TUNNEL (free public URL, no account) ----------------
// The pharmacy PC stays the source of truth; the tunnel simply exposes the
// embedded report server on a temporary public HTTPS address so the manager
// can open a shift report from any phone, anywhere.
let tunnelModule = null;
let tunnelUrl = '';

function tunnelDataDir() {
  return path.join(app.getPath('userData'), 'report-data');
}

function loadTunnelModule() {
  if (tunnelModule) return tunnelModule;
  try {
    tunnelModule = require(path.join(__dirname, '../scripts/cloudflare-tunnel.cjs'));
  } catch (err) {
    console.warn('Could not load the tunnel helper:', err && err.message);
  }
  return tunnelModule;
}

function broadcastTunnelUrl(url) {
  tunnelUrl = url || '';
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('report:tunnel-url', { url: tunnelUrl });
  } catch (e) {}
}

ipcMain.handle('report:tunnelUrl', async () => {
  const mod = loadTunnelModule();
  if (!mod) return { url: '', running: false, available: false };
  const saved = mod.readTunnelUrl(tunnelDataDir());
  const running = mod.isTunnelRunning();
  tunnelUrl = running ? (saved || tunnelUrl) : '';
  return {
    url: tunnelUrl,
    running,
    available: !!mod.findCloudflared(tunnelDataDir())
  };
});

ipcMain.handle('report:startTunnel', async () => {
  const mod = loadTunnelModule();
  if (!mod) return { ok: false, error: 'مساعد النفق غير متاح' };
  const server = await startEmbeddedReportServer();
  const port = server ? server.port : 4100;
  const result = await mod.startTunnel({
    port,
    userDataDir: tunnelDataDir(),
    onUrl: (url) => broadcastTunnelUrl(url)
  });
  if (result.ok) broadcastTunnelUrl(result.url);
  return result;
});

ipcMain.handle('report:stopTunnel', async () => {
  const mod = loadTunnelModule();
  if (mod) mod.stopTunnel(tunnelDataDir());
  broadcastTunnelUrl('');
  return { ok: true };
});

ipcMain.handle('report:downloadCloudflared', async (event, options = {}) => {
  const mod = loadTunnelModule();
  if (!mod) return { ok: false, error: 'مساعد النفق غير متاح' };
  try {
    const destination = await mod.downloadCloudflared(
      tunnelDataDir(),
      (received, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          try {
            mainWindow.webContents.send('report:tunnel-download', {
              received,
              total,
              percent: total ? Math.round((received / total) * 100) : 0
            });
          } catch (e) {}
        }
      }
    );
    return { ok: true, path: destination };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// --- 4. AUTO UPDATER -----------------------------------------------------
// The app can update itself from any static host that exposes an
// `latest.yml` feed (the bundled report server serves `/updates`).
let autoUpdater = null;
let updateCheckInFlight = false;
const GITHUB_UPDATE_PROVIDER = {
  provider: 'github',
  owner: 'workabdallah400-ai',
  repo: 'pharmacy-pos-updates',
  private: false
};
let updateState = {
  status: 'idle', // idle | checking | available | not-available | downloading | downloaded | error
  version: null,
  currentVersion: '',
  progress: 0,
  mandatory: false,
  message: '',
  feedUrl: 'github:workabdallah400-ai/pharmacy-pos-updates'
};

function isMandatoryReleaseInfo(info) {
  if (!info) return false;
  if (info.mandatory === true) return true;
  const notes = info.releaseNotes;
  const hasMarker = (text) =>
    typeof text === 'string' &&
    (text.includes('MANDATORY_UPDATE') || text.includes('تحديث إجباري'));
  if (typeof notes === 'string') return hasMarker(notes);
  if (Array.isArray(notes)) {
    return notes.some((entry) =>
      typeof entry === 'string' ? hasMarker(entry) : hasMarker(entry && entry.note)
    );
  }
  return false;
}

function getAutoUpdater() {
  if (autoUpdater) return autoUpdater;
  try {
    const { autoUpdater: updater } = require('electron-updater');
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.logger = null;

    updater.on('checking-for-update', () => {
      updateState = { ...updateState, status: 'checking', mandatory: false, message: 'جاري البحث عن تحديث...' };
      broadcastUpdateState();
    });
    updater.on('update-available', (info) => {
      updateState = {
        ...updateState,
        status: 'available',
        version: info && info.version ? info.version : null,
        mandatory: isMandatoryReleaseInfo(info),
        message: `يتوفر إصدار ${info && info.version ? info.version : ''}`
      };
      broadcastUpdateState();
      // Draw the operator's attention even if the window is behind others.
      try {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(true);
      } catch (e) {}
    });
    updater.on('update-not-available', () => {
      updateState = { ...updateState, status: 'not-available', mandatory: false, message: 'أنت على آخر إصدار' };
      broadcastUpdateState();
    });
    updater.on('download-progress', (progress) => {
      updateState = {
        ...updateState,
        status: 'downloading',
        progress: Math.round((progress && progress.percent) || 0),
        message: `جاري تحميل التحديث ${Math.round((progress && progress.percent) || 0)}%`
      };
      broadcastUpdateState();
    });
    updater.on('update-downloaded', (info) => {
      updateState = {
        ...updateState,
        status: 'downloaded',
        version: info && info.version ? info.version : updateState.version,
        mandatory: isMandatoryReleaseInfo(info) || Boolean(updateState.mandatory),
        progress: 100,
        message: 'التحديث جاهز — جارٍ تثبيته وإعادة تشغيل البرنامج'
      };
      broadcastUpdateState();
      mirrorUpdatePackage(info);
    });
    updater.on('error', (err) => {
      updateState = {
        ...updateState,
        status: 'error',
        message: (err && err.message) || 'تعذر التحقق من التحديثات'
      };
      broadcastUpdateState();
    });

    autoUpdater = updater;
    return autoUpdater;
  } catch (err) {
    console.warn('electron-updater is not available:', err && err.message);
    return null;
  }
}

function broadcastUpdateState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('app:update-status', updateState);
  } catch (e) {}
}

function normalizeFeedUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

// Copy the downloaded package into the local report server so every other
// device on the pharmacy Wi-Fi can update from it as well.
function mirrorUpdatePackage(info) {
  try {
    if (!info || !info.downloadedFile) return;
    const updater = getAutoUpdater();
    const targetDir = path.join(app.getPath('userData'), 'report-data', 'updates');
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const targetName = `PharmacyPOS-Setup-v${info.version || app.getVersion()}.exe`;
    fs.copyFileSync(info.downloadedFile, path.join(targetDir, targetName));

    const buffer = fs.readFileSync(info.downloadedFile);
    const sha512 = require('crypto').createHash('sha512').update(buffer).digest('base64');
    const releaseDate = new Date().toISOString();
    const yml = [
      `version: ${info.version || app.getVersion()}`,
      `files:`,
      `  - url: ${targetName}`,
      `    sha512: ${sha512}`,
      `    size: ${buffer.length}`,
      `path: ${targetName}`,
      `sha512: ${sha512}`,
      `releaseDate: '${releaseDate}'`,
      ''
    ].join('\n');
    fs.writeFileSync(path.join(targetDir, 'latest.yml'), yml, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'latest.json'), JSON.stringify({
      version: info.version || app.getVersion(),
      url: targetName,
      sha512,
      size: buffer.length,
      releaseDate
    }, null, 2), 'utf8');
    console.log(`📦 Update mirrored to the local report server: ${targetDir}`);
  } catch (err) {
    console.warn('Could not mirror the update package:', err && err.message);
  }
}

ipcMain.handle('app:version', async () => {
  updateState.currentVersion = app.getVersion();
  return { version: app.getVersion(), packaged: app.isPackaged, state: updateState };
});

// One shared implementation used by the IPC handler and by the automatic
// startup check, so opening the program is enough to learn about a new build.
async function performUpdateCheck() {
  updateState.currentVersion = app.getVersion();
  if (!app.isPackaged) {
    return { available: false, mandatory: false, reason: 'dev', version: app.getVersion() };
  }
  if (updateState.status === 'downloading' || updateState.status === 'downloaded') {
    return {
      available: true,
      mandatory: Boolean(updateState.mandatory),
      version: updateState.version,
      currentVersion: app.getVersion(),
      reason: 'busy'
    };
  }
  if (updateCheckInFlight) {
    return {
      available: updateState.status === 'available',
      mandatory: Boolean(updateState.mandatory),
      version: updateState.version,
      currentVersion: app.getVersion(),
      reason: 'already-checking'
    };
  }

  const updater = getAutoUpdater();
  if (!updater) {
    return { available: false, mandatory: false, reason: 'unavailable', version: app.getVersion() };
  }

  updateCheckInFlight = true;
  updateState = {
    ...updateState,
    currentVersion: app.getVersion(),
    feedUrl: 'github:workabdallah400-ai/pharmacy-pos-updates',
    status: 'checking',
    mandatory: false,
    message: 'جاري البحث عن آخر إصدار على GitHub...'
  };
  broadcastUpdateState();

  try {
    // GitHub Releases is the only update source. Ignore old local/LAN feed
    // settings so a stale bundled feed can never surface an old version.
    updater.setFeedURL(GITHUB_UPDATE_PROVIDER);
    const result = await updater.checkForUpdates();
    const info = result && result.updateInfo ? result.updateInfo : null;
    const available = !!(info && info.version && info.version !== app.getVersion());
    const mandatory = available ? isMandatoryReleaseInfo(info) : false;
    updateState = {
      ...updateState,
      status: available ? 'available' : 'not-available',
      version: info ? info.version : null,
      mandatory,
      message: available ? `يتوفر إصدار ${info.version}` : 'أنت على آخر إصدار من GitHub'
    };
    broadcastUpdateState();
    return { available, mandatory: updateState.mandatory, version: info ? info.version : null, currentVersion: app.getVersion() };
  } catch (err) {
    updateState = {
      ...updateState,
      status: 'error',
      message: (err && err.message) || 'فشل التحقق من تحديثات GitHub'
    };
    broadcastUpdateState();
    return { available: false, mandatory: updateState.mandatory, reason: 'error', error: err.message, version: app.getVersion() };
  } finally {
    updateCheckInFlight = false;
  }
}

ipcMain.handle('app:update-check', async () => performUpdateCheck());

ipcMain.handle('app:update-download', async () => {
  const updater = getAutoUpdater();
  if (!updater) return { success: false, error: 'التحديث غير متاح' };
  try {
    await updater.downloadUpdate();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('app:update-install', async () => {
  const updater = getAutoUpdater();
  if (!updater) return { success: false, error: 'التحديث غير متاح' };
  try {
    // Silent install + relaunch: the operator clicks "تحديث" once and the
    // program comes back by itself on the new version.
    setTimeout(() => {
      try {
        updater.quitAndInstall(true, true);
      } catch (err) {
        console.warn('Silent update failed, falling back to installer UI:', err && err.message);
        updater.quitAndInstall(false, true);
      }
    }, 600);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// If the update feed is bundled with the app (development / manual builds),
// copy it into the local report server so LAN devices can update from it.
function stageBundledUpdateFeed() {
  try {
    const sourceDir = path.join(__dirname, '../server/updates');
    if (!fs.existsSync(sourceDir)) return;
    const targetDir = path.join(app.getPath('userData'), 'report-data', 'updates');
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const bundled = [];
    for (const name of fs.readdirSync(sourceDir)) {
      const from = path.join(sourceDir, name);
      const to = path.join(targetDir, name);
      try {
        const stat = fs.statSync(from);
        if (!stat.isFile()) continue;
        bundled.push(name);
        // Copy when the staged file is missing or older than the bundled one.
        let copy = true;
        if (fs.existsSync(to)) {
          const staged = fs.statSync(to);
          copy = stat.mtimeMs > staged.mtimeMs || stat.size !== staged.size;
        }
        if (copy) fs.copyFileSync(from, to);
      } catch (e) {}
    }
    // Drop installers of older versions (~135 MB each) that the feed no
    // longer points to.
    for (const name of fs.readdirSync(targetDir)) {
      if (!/^PharmacyPOS-Setup-v.*\.(exe|exe\.blockmap)$/i.test(name)) continue;
      if (bundled.includes(name)) continue;
      try { fs.unlinkSync(path.join(targetDir, name)); } catch (e) {}
    }
    console.log(`📦 Update feed staged at ${targetDir}`);
  } catch (err) {
    console.warn('Could not stage the bundled update feed:', err && err.message);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    minWidth: 1024,
    minHeight: 720,
    show: false,
    backgroundColor: '#0B1220',
    title: 'صيدليتي - إدارة نقاط البيع والكاشير الذكي (قاعدة بيانات 30,000 دواء)',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      webSecurity: true,
      backgroundThrottling: false
    }
  });

  Menu.setApplicationMenu(null);

  let windowShown = false;
  const revealWindow = () => {
    if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
    windowShown = true;
    mainWindow.maximize();
    mainWindow.show();
  };
  mainWindow.once('ready-to-show', revealWindow);
  setTimeout(revealWindow, 1800);

  const distPath = path.join(__dirname, '../dist/index.html');
  const loadAppContent = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (fs.existsSync(distPath)) {
      mainWindow.loadFile(distPath);
    } else {
      mainWindow.loadURL('http://localhost:3000');
    }
  };
  loadAppContent();

  // Recover automatically if the initial load fails or the renderer crashes
  // (prevents ever getting stuck on a blank screen on first launch).
  let loadRetries = 0;
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc) => {
    console.warn(`did-fail-load (${errorCode}): ${errorDesc}`);
    if (loadRetries < 3) {
      loadRetries += 1;
      setTimeout(loadAppContent, 400 * loadRetries);
    } else {
      revealWindow();
    }
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.warn('render-process-gone:', details && details.reason);
    if (mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(loadAppContent, 300);
    }
  });

  // Auto-update checks are strictly opt-in from the renderer (Settings -> autoCheckUpdates)
  // so offline pharmacies and first-run launches never stall or hit GitHub unexpectedly.

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 1. Silent ESC/POS Thermal Printing IPC Handler
ipcMain.handle('print:silent', async (event, options = {}) => {
  try {
    if (!mainWindow) return { success: false, error: 'No main window' };

    const printOptions = {
      silent: true,
      printBackground: true,
      deviceName: options.deviceName || '',
      margins: {
        marginType: 'none'
      }
    };

    return new Promise((resolve) => {
      mainWindow.webContents.print(printOptions, (success, failureReason) => {
        if (!success) {
          console.warn('Silent print failed:', failureReason);
          resolve({ success: false, reason: failureReason });
        } else {
          console.log('Silent print completed successfully.');
          resolve({ success: true });
        }
      });
    });
  } catch (err) {
    console.error('Silent print exception:', err);
    return { success: false, error: err.message };
  }
});

function getDatabasePath() {
  try {
    const userDataDir = app.getPath('userData');
    const seedCandidates = [
      path.join(process.resourcesPath || '', 'pharmacy_pos.db'),
      path.join(__dirname, '../dist/pharmacy_pos.db'),
      path.join(__dirname, '../pharmacy_pos.db'),
      path.join(process.cwd(), 'pharmacy_pos.db')
    ];
    return dbStorage.resolveDatabasePath({ userDataDir, seedCandidates });
  } catch (err) {
    console.error('getDatabasePath error:', err);
    return path.join(process.cwd(), 'pharmacy_pos.db');
  }
}

// 2b. Window controls (minimize / maximize / close)
ipcMain.on('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.on('window:close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.on('window:set-zoom-factor', (event, factor) => {
  if (mainWindow && mainWindow.webContents) {
    try {
      mainWindow.webContents.setZoomFactor(Number(factor) || 1.0);
    } catch (e) {
      console.warn('Failed to set zoom factor:', e);
    }
  }
});

// 3. Database Binary IPC Handlers (Reliable Cross-Process Persistence)
ipcMain.handle('db:getPath', () => {
  return getDatabasePath();
});

ipcMain.handle('db:read', async () => {
  try {
    const targetPath = getDatabasePath();
    if (fs.existsSync(targetPath)) {
      console.log(`Loaded SQLite DB buffer from: ${targetPath}`);
      const buffer = fs.readFileSync(targetPath);
      // A fresh read means the renderer is booting again: writes are safe.
      restoreInProgress = false;
      return buffer;
    }
  } catch (e) {
    console.error('db:read error:', e);
  }
  return null;
});

ipcMain.handle('catalog:read', async () => {
  const candidates = [
    path.join(process.resourcesPath || '', 'catalog-v1500.json'),
    path.join(process.resourcesPath || '', 'app.asar', 'dist', 'catalog-v1500.json'),
    path.join(__dirname, '../dist/catalog-v1500.json'),
    path.join(__dirname, '../public/catalog-v1500.json'),
    path.join(process.cwd(), 'catalog-v1500.json'),
    path.join(process.cwd(), 'public/catalog-v1500.json'),
    path.join(process.resourcesPath || '', 'catalog-v1423.json'),
    path.join(process.resourcesPath || '', 'app.asar', 'dist', 'catalog-v1423.json'),
    path.join(__dirname, '../dist/catalog-v1423.json'),
    path.join(__dirname, '../public/catalog-v1423.json'),
    path.join(process.cwd(), 'catalog-v1423.json'),
    path.join(process.cwd(), 'public/catalog-v1423.json')
  ];
  try {
    const hit = candidates.find((p) => fs.existsSync(p));
    if (!hit) return null;
    return JSON.parse(fs.readFileSync(hit, 'utf8'));
  } catch (e) {
    console.error('catalog:read error:', e);
    return null;
  }
});

// Serialize database writes so two exports can never interleave, and so a
// backup always sees the newest completed write. Writes go through a temp file
// and are renamed into place, so a close-time sync flush can never leave a
// half-written database behind.
let dbWriteChain = Promise.resolve();
let dbWriteSeq = 0;
let dbWrittenSeq = 0;

function queueDatabaseWrite(buffer) {
  if (!dbStorage.isValidSqliteBuffer(buffer)) {
    return Promise.reject(new Error('invalid-sqlite-buffer: refused to overwrite database with invalid or empty data'));
  }
  const targetPath = getDatabasePath();
  const payload = Buffer.from(buffer);
  const seq = ++dbWriteSeq;
  dbWriteChain = dbWriteChain
    .catch(() => {})
    .then(async () => {
      if (restoreInProgress) throw new Error('restore-in-progress');
      const wrote = await dbStorage.writeDatabaseBufferAsync(
        targetPath,
        payload,
        seq,
        () => restoreInProgress || seq < dbWrittenSeq
      );
      if (wrote) {
        dbWrittenSeq = seq;
      }
    });
  return dbWriteChain;
}

ipcMain.handle('db:write', async (event, buffer) => {
  try {
    if (restoreInProgress) {
      // Never let an in-flight save overwrite a database being restored.
      return { success: false, error: 'restore-in-progress' };
    }
    await queueDatabaseWrite(buffer);
    return { success: true };
  } catch (e) {
    console.error('db:write error:', e);
    return { success: false, error: e.message };
  }
});

// Last-resort synchronous flush when the window is closing. Kept separate so
// the normal path stays fully asynchronous.
ipcMain.on('db:write-sync', (event, buffer) => {
  try {
    if (restoreInProgress) {
      event.returnValue = { success: false, error: 'restore-in-progress' };
      return;
    }
    const targetPath = getDatabasePath();
    const seq = ++dbWriteSeq;
    dbStorage.writeDatabaseBufferSync(targetPath, buffer, seq);
    dbWrittenSeq = seq;
    event.returnValue = { success: true };
  } catch (e) {
    event.returnValue = { success: false, error: e.message };
  }
});

// Automatic Offline Snapshot Backup on Shift Close or Manual Trigger
ipcMain.handle('db:backup', async (event, label = 'shift-close') => {
  try {
    const targetPath = getDatabasePath();
    if (!fs.existsSync(targetPath)) return { success: false, error: 'Database file not found' };

    // Make sure the renderer's latest state reached disk before snapshotting.
    await dbWriteChain.catch(() => {});

    const backupDir = path.join(path.dirname(targetPath), 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
    const cleanLabel = String(label || 'shift').replace(/[^a-zA-Z0-9_\-]/g, '_');
    const backupFileName = `pharmacy_backup_${dateStr}_${timeStr}_${cleanLabel}.db`;
    const backupFilePath = path.join(backupDir, backupFileName);

    fs.copyFileSync(targetPath, backupFilePath);
    console.log(`🛡️ Automatic SQLite backup created: ${backupFilePath}`);

    // Keep the latest 60 backups, delete older ones to save disk space
    try {
      const files = fs.readdirSync(backupDir)
        .filter((f) => f.startsWith('pharmacy_backup_') && f.endsWith('.db'))
        .map((f) => ({
          name: f,
          path: path.join(backupDir, f),
          time: fs.statSync(path.join(backupDir, f)).mtimeMs
        }))
        .sort((a, b) => b.time - a.time);

      if (files.length > 60) {
        files.slice(60).forEach((oldFile) => {
          try { fs.unlinkSync(oldFile.path); } catch (e) {}
        });
      }
    } catch (cleanErr) {}

    return { success: true, path: backupFilePath, fileName: backupFileName };
  } catch (e) {
    console.error('db:backup error:', e);
    return { success: false, error: e.message };
  }
});

// ---------------------------------------------------------------------------
// Restore from a SQLite backup (.bak / .db) — works for large files because
// validation and copying happen here, natively, with progress events only.
// ---------------------------------------------------------------------------

ipcMain.handle('backup:list-local', async () => {
  try {
    const targetPath = getDatabasePath();
    return { ok: true, path: targetPath, files: backupRestore.listLocalBackups(targetPath) };
  } catch (e) {
    return { ok: false, error: e.message, files: [] };
  }
});

ipcMain.handle('backup:pick-sqlite', async (event) => {
  const win = mainWindow || BrowserWindow.getFocusedWindow();
  const result = await dialog.showOpenDialog(win, {
    title: 'اختر نسخة احتياطية (‎.bak أو .db)',
    properties: ['openFile'],
    filters: [
      { name: 'نسخ احتياطية (PharmacyPOS أو eStock)', extensions: ['bak', 'db', 'sqlite'] },
      { name: 'كل الملفات', extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };

  const filePath = result.filePaths[0];

  // Legacy e-Stock backups are Microsoft SQL Server archives ("TAPE" header),
  // not SQLite. They cannot replace the database, but their catalogue, stock,
  // expiry dates, vendors and customers can be imported directly.
  if (estockBackup.isEStockBackup(filePath)) {
    return analyzeEStockBackup(filePath, event.sender);
  }

  try {
    const info = await backupRestore.inspectSqlite(filePath);
    return { ok: true, info };
  } catch (e) {
    return { ok: false, error: e.message || 'تعذر قراءة الملف.' };
  }
});

ipcMain.handle('backup:inspect-sqlite', async (_event, filePath) => {
  const file = String(filePath || '');
  if (estockBackup.isEStockBackup(file)) {
    return analyzeEStockBackup(file, null);
  }
  try {
    let expectedMachineId = '';
    try { expectedMachineId = getHardwareMachineId(); } catch (_) {}
    const info = await backupRestore.inspectSqlite(file, { expectedMachineId });
    return { ok: true, info };
  } catch (e) {
    return { ok: false, error: e.message || 'تعذر قراءة الملف.' };
  }
});

// Turn an eStock .bak into a catalogue JSON once, then hand the renderer its
// path + counts so the normal import preview/confirm flow can run.
function analyzeEStockBackup(filePath, sender) {
  try {
    const size = fs.statSync(filePath).size;
    if (sender && !sender.isDestroyed()) {
      sender.send('backup:restore-progress', { phase: 'analyze', copied: 0, total: size });
    }
    const { catalog, counts } = estockBackup.extractEStock(filePath, {
      onProgress: (p) => {
        if (sender && !sender.isDestroyed()) {
          sender.send('backup:restore-progress', {
            phase: 'analyze',
            copied: Number(p.bytes) || 0,
            total: size
          });
        }
      }
    });

    const dir = app.getPath('temp');
    const catalogPath = path.join(dir, `estock-catalog-${Date.now()}.json`);
    fs.writeFileSync(catalogPath, JSON.stringify(catalog), 'utf8');

    if (sender && !sender.isDestroyed()) {
      sender.send('backup:restore-progress', { phase: 'analyze-done', copied: size, total: size });
    }

    return {
      ok: true,
      info: {
        kind: 'estock',
        path: filePath,
        name: path.basename(filePath),
        size,
        sizeText: backupRestore.formatBytes(size),
        modifiedAt: new Date(fs.statSync(filePath).mtimeMs).toISOString(),
        catalogPath,
        counts: {
          medicines: counts.products,
          productsInStock: counts.productsInStock,
          batches: counts.batches,
          suppliers: counts.vendors,
          customers: counts.customers
        },
        estockCounts: counts
      }
    };
  } catch (e) {
    console.error('eStock analysis error:', e);
    return { ok: false, error: e.message || 'تعذر قراءة نسخة eStock.' };
  }
}

ipcMain.handle('backup:read-estock-catalog', async (_event, catalogPath) => {
  try {
    const file = path.resolve(String(catalogPath || ''));
    const tempDir = path.resolve(app.getPath('temp'));
    const rel = path.relative(tempDir, file);
    const base = path.basename(file);
    const insideTempDir = Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep);
    if (!insideTempDir || !/^estock-catalog-[a-zA-Z0-9._-]+\.json$/.test(base)) {
      return { ok: false, error: 'مسار كتالوج eStock غير صالح.' };
    }
    if (!fs.existsSync(file)) {
      return { ok: false, error: 'ملف كتالوج eStock المؤقت غير موجود — أعد اختيار النسخة.' };
    }
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, payload };
  } catch (e) {
    return { ok: false, error: e.message || 'تعذر قراءة كتالوج eStock.' };
  }
});

ipcMain.handle('backup:restore-sqlite', async (event, sourcePath, options = {}) => {
  const sender = event.sender;
  try {
    const allowForeignMachine = Boolean(options && options.allowForeignMachine);
    const targetPath = getDatabasePath();
    if (!path.isAbsolute(String(sourcePath || ''))) {
      return { ok: false, error: 'مسار الملف غير صالح.' };
    }
    if (allowForeignMachine) {
      console.warn('[AUDIT] backup:restore-sqlite invoked with allowForeignMachine=true for:', String(sourcePath));
    }
    const backupDir = path.join(path.dirname(targetPath), 'backups');

    // Lock immediately so no new db:write/db:write-sync can sneak in while
    // any already-running write drains.
    restoreInProgress = true;
    await dbWriteChain.catch(() => {});
    if (sender && !sender.isDestroyed()) {
      sender.send('backup:restore-progress', { phase: 'start', copied: 0, total: 0 });
    }

    const res = await backupRestore.restoreSqlite({
      sourcePath: String(sourcePath),
      targetPath,
      backupDir,
      allowForeignMachine,
      onProgress: (copied, total) => {
        if (sender && !sender.isDestroyed()) {
          sender.send('backup:restore-progress', { phase: 'copy', copied, total });
        }
      }
    });

    if (sender && !sender.isDestroyed()) {
      sender.send('backup:restore-progress', { phase: 'done', copied: res.bytes, total: res.bytes });
    }
    // restoreInProgress stays true until the renderer reloads and reads the DB.
    return { ok: true, ...res };
  } catch (e) {
    restoreInProgress = false;
    if (sender && !sender.isDestroyed()) {
      sender.send('backup:restore-progress', { phase: 'error', error: e.message });
    }
    console.error('backup:restore-sqlite error:', e);
    return { ok: false, error: e.message || 'فشلت الاستعادة.' };
  }
});

ipcMain.handle('backup:open-folder', async () => {
  try {
    const targetPath = getDatabasePath();
    const dir = path.join(path.dirname(targetPath), 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const err = await require('electron').shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Save a large text payload (the JSON backup) through the native "Save As"
// dialog. Browser-style <a download> of a 17 MB Blob can silently produce a
// 0-byte file on some Windows machines, so the packaged app must not rely on it.
ipcMain.handle('backup:save-json', async (event, options = {}) => {
  try {
    const filename = String(options.filename || 'PharmacyBackup.json').replace(/[\\/:*?"<>|]/g, '_');
    const content = String(options.content || '');
    if (!content) return { success: false, error: 'empty-content' };

    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const defaultDir = app.getPath('documents');
    const result = await dialog.showSaveDialog(win, {
      title: 'حفظ النسخة الاحتياطية',
      defaultPath: path.join(defaultDir, filename),
      filters: [{ name: 'JSON Backup', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { success: false, canceled: true };

    fs.writeFileSync(result.filePath, content, 'utf8');
    return { success: true, path: result.filePath, fileName: path.basename(result.filePath) };
  } catch (e) {
    console.error('backup:save-json error:', e);
    return { success: false, error: e.message };
  }
});

app.whenReady().then(() => {
  createWindow();
  startEmbeddedReportServer();
  try {
    powerMonitor.on('resume', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('power:resume');
      }
    });
  } catch (_) {}
  // Defer 81MB installer staging so it never slows down initial window paint on HDDs
  setTimeout(() => {
    stageBundledUpdateFeed();
  }, 4000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Close the public tunnel together with the app.
  try {
    const mod = loadTunnelModule();
    if (mod) mod.stopTunnel(tunnelDataDir());
  } catch (e) {}
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
