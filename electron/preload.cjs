/**
 * Secure Electron Preload Bridge (`contextIsolation: true`, `nodeIntegration: false`).
 *
 * Only strictly allowlisted IPC channels and read-only hardware identity helpers
 * are exposed to the React renderer via `window.pharmacyElectron`.
 */
const { contextBridge, ipcRenderer, webFrame } = require('electron');

const ALLOWED_INVOKE_CHANNELS = new Set([
  'app:version',
  'app:update-check',
  'app:update-download',
  'app:update-install',
  'report:info',
  'report:restart',
  'report:rotate-token',
  'report:tunnelUrl',
  'report:startTunnel',
  'report:stopTunnel',
  'report:downloadCloudflared',
  'print:silent',
  'db:getPath',
  'db:read',
  'db:write',
  'db:backup',
  'catalog:read',
  'backup:list-local',
  'backup:pick-sqlite',
  'backup:inspect-sqlite',
  'backup:read-estock-catalog',
  'backup:restore-sqlite',
  'backup:open-folder',
  'backup:save-json'
]);

const ALLOWED_SEND_CHANNELS = new Set([
  'window:minimize',
  'window:maximize',
  'window:close',
  'window:set-zoom-factor'
]);

const ALLOWED_SYNC_CHANNELS = new Set([
  'db:write-sync'
]);

const ALLOWED_ON_CHANNELS = new Set([
  'app:update-status',
  'report:tunnel-url',
  'report:tunnel-download',
  'backup:restore-progress',
  'power:resume'
]);

const channelListenerMaps = new Map();

function getWrappedListener(channel, listener, create = false) {
  let map = channelListenerMaps.get(channel);
  if (!map && create) {
    map = new WeakMap();
    channelListenerMaps.set(channel, map);
  }
  if (!map) return null;
  let wrapped = map.get(listener);
  if (!wrapped && create) {
    wrapped = (_event, ...args) => listener(_event, ...args);
    map.set(listener, wrapped);
  }
  return wrapped || null;
}

let cachedHwId = '';
try {
  cachedHwId = ipcRenderer.sendSync('security:get-hardware-id') || '';
} catch (_) {
  cachedHwId = '';
}

contextBridge.exposeInMainWorld('pharmacyElectron', {
  isElectron: true,
  invoke(channel, ...args) {
    if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`Blocked disallowed IPC invoke channel: ${channel}`));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  send(channel, ...args) {
    if (!ALLOWED_SEND_CHANNELS.has(channel)) return;
    ipcRenderer.send(channel, ...args);
  },
  sendSync(channel, ...args) {
    if (!ALLOWED_SYNC_CHANNELS.has(channel)) return { success: false, error: 'Blocked IPC channel' };
    return ipcRenderer.sendSync(channel, ...args);
  },
  on(channel, listener) {
    if (!ALLOWED_ON_CHANNELS.has(channel) || typeof listener !== 'function') return () => {};
    const wrapped = getWrappedListener(channel, listener, true);
    ipcRenderer.on(channel, wrapped);
    return () => {
      try { ipcRenderer.removeListener(channel, wrapped); } catch (_) {}
    };
  },
  removeListener(channel, listener) {
    if (!ALLOWED_ON_CHANNELS.has(channel) || typeof listener !== 'function') return;
    const wrapped = getWrappedListener(channel, listener, false);
    if (wrapped) {
      try { ipcRenderer.removeListener(channel, wrapped); } catch (_) {}
    }
  },
  setZoomFactor(factor) {
    try {
      webFrame.setZoomFactor(Number(factor) || 1.0);
    } catch (_) {}
  },
  getHardwareMachineId() {
    if (!cachedHwId) {
      try {
        cachedHwId = ipcRenderer.sendSync('security:get-hardware-id') || '';
      } catch (_) {}
    }
    return cachedHwId;
  },
  verifyEd25519(jwkPublicKey, signatureBytes, messageBytes) {
    try {
      if (!jwkPublicKey || jwkPublicKey.kty !== 'OKP' || jwkPublicKey.crv !== 'Ed25519' || !jwkPublicKey.x) {
        return false;
      }
      return Boolean(
        ipcRenderer.sendSync('security:verify-ed25519', {
          jwkPublicKey,
          signatureBytes: Array.from(signatureBytes || []),
          messageBytes: Array.from(messageBytes || [])
        })
      );
    } catch (_) {
      return false;
    }
  }
});
