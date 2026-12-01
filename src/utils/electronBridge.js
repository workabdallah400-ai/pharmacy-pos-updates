/**
 * Safe renderer-side Electron bridge.
 *
 * Uses `window.pharmacyElectron` (exposed by `electron/preload.cjs` under
 * `contextIsolation: true`) and falls back gracefully in plain browsers/tests.
 */

export function getElectronBridge() {
  try {
    if (typeof window !== 'undefined' && window.pharmacyElectron && window.pharmacyElectron.isElectron) {
      return window.pharmacyElectron;
    }
    if (typeof window !== 'undefined' && window.require) {
      const electron = window.require('electron');
      if (electron && electron.ipcRenderer) {
        return {
          isElectron: true,
          invoke: (ch, ...args) => electron.ipcRenderer.invoke(ch, ...args),
          send: (ch, ...args) => electron.ipcRenderer.send(ch, ...args),
          sendSync: (ch, ...args) => electron.ipcRenderer.sendSync(ch, ...args),
          on: (ch, fn) => {
            electron.ipcRenderer.on(ch, fn);
            return () => {
              try { electron.ipcRenderer.removeListener(ch, fn); } catch (_) {}
            };
          },
          setZoomFactor: (factor) => {
            try {
              if (electron.webFrame && typeof electron.webFrame.setZoomFactor === 'function') {
                electron.webFrame.setZoomFactor(Number(factor) || 1.0);
              } else {
                electron.ipcRenderer.send('window:set-zoom-factor', factor);
              }
            } catch (_) {}
          },
          getHardwareMachineId: () => ''
        };
      }
    }
  } catch (_) {}
  return null;
}

export function isElectronApp() {
  return !!getElectronBridge();
}

export function getHardwareMachineId() {
  try {
    const bridge = getElectronBridge();
    if (bridge && typeof bridge.getHardwareMachineId === 'function') {
      return String(bridge.getHardwareMachineId() || '').trim();
    }
  } catch (_) {}
  return '';
}

/**
 * Verify an Ed25519 signature via the Electron preload bridge (needed on
 * Electron 22 / Chromium 108 where WebCrypto Ed25519 is unsupported and
 * `contextIsolation: true` disables `window.require`).
 * Returns `true`/`false` when handled by Electron preload, or `null` otherwise.
 */
export function verifyEd25519ViaBridge(jwkPublicKey, signatureBytes, messageBytes) {
  try {
    const bridge = getElectronBridge();
    if (bridge && typeof bridge.verifyEd25519 === 'function') {
      return Boolean(bridge.verifyEd25519(jwkPublicKey, signatureBytes, messageBytes));
    }
  } catch (_) {}
  return null;
}
