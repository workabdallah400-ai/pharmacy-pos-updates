import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error('   ', err && err.stack ? err.stack : err);
    failed++;
  }
}

async function main() {
  await runTest('electron/main.cjs enables contextIsolation: true, disables nodeIntegration, and attaches preload.cjs', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.cjs'), 'utf8');
    assert.match(src, /nodeIntegration:\s*false/, 'main.cjs must set nodeIntegration: false');
    assert.match(src, /contextIsolation:\s*true/, 'main.cjs must set contextIsolation: true');
    assert.match(src, /sandbox:\s*true/, 'main.cjs must set sandbox: true');
    assert.match(src, /webSecurity:\s*true/, 'main.cjs must set webSecurity: true');
    assert.match(src, /preload:\s*path\.join\(__dirname,\s*['"]preload\.cjs['"]\)/, 'main.cjs must attach electron/preload.cjs');
  });

  await runTest('electron/preload.cjs exposes strict allowlisted pharmacyElectron bridge + hardware machineId', () => {
    const preloadPath = path.join(process.cwd(), 'electron', 'preload.cjs');
    assert.equal(fs.existsSync(preloadPath), true, 'electron/preload.cjs must exist');
    const src = fs.readFileSync(preloadPath, 'utf8');
    assert.match(src, /contextBridge\.exposeInMainWorld\(\s*['"]pharmacyElectron['"]/);
    assert.match(src, /ALLOWED_INVOKE_CHANNELS/);
    assert.match(src, /ALLOWED_SEND_CHANNELS/);
    assert.match(src, /ALLOWED_ON_CHANNELS/);
    assert.match(src, /backup:restore-progress/);
    assert.match(src, /removeListener\s*\(/);
    assert.match(src, /getHardwareMachineId/);
    assert.match(src, /verifyEd25519/);
  });

  await runTest('electron/hardwareId.cjs computes deterministic EGYP-XXXX-YYYY-ZZZZ from real hardware signals and ignores VPN/VM MACs', () => {
    const hwPath = path.join(process.cwd(), 'electron', 'hardwareId.cjs');
    assert.equal(fs.existsSync(hwPath), true, 'electron/hardwareId.cjs must exist');
    const hw = require('../electron/hardwareId.cjs');

    const id1 = hw.computeHardwareMachineId({
      machineGuid: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      boardUuid: '11223344-5566-7788-99AA-BBCCDDEEFF00',
      interfaces: {
        'Ethernet': [{ mac: 'aa:bb:cc:dd:ee:01', internal: false }],
        'VMware Virtual Ethernet Adapter': [{ mac: '00:50:56:c0:00:08', internal: false }]
      }
    });
    assert.match(id1, /^EGYP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

    // Same real hardware even if a VPN/VMware adapter is added/removed -> SAME ID!
    const id2 = hw.computeHardwareMachineId({
      machineGuid: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      boardUuid: '11223344-5566-7788-99AA-BBCCDDEEFF00',
      interfaces: {
        'Ethernet': [{ mac: 'AA:BB:CC:DD:EE:01', internal: false }],
        'Tailscale': [{ mac: '12:34:56:78:90:AB', internal: false }]
      }
    });
    assert.equal(id1, id2, 'Virtual/VPN adapters must not change hardware Machine ID');

    // Different motherboard/MachineGuid -> DIFFERENT ID!
    const id3 = hw.computeHardwareMachineId({
      machineGuid: 'ffffffff-e5f6-7890-abcd-ef1234567890',
      boardUuid: '99887766-5566-7788-99AA-BBCCDDEEFF00',
      interfaces: {
        'Ethernet': [{ mac: 'aa:bb:cc:dd:ee:02', internal: false }]
      }
    });
    assert.notEqual(id1, id3, 'Different hardware must produce a different Machine ID');
  });

  await runTest('Frontend uses electronBridge.js and licenseManager.js prefers hardware Machine ID', () => {
    const bridgePath = path.join(process.cwd(), 'src', 'utils', 'electronBridge.js');
    assert.equal(fs.existsSync(bridgePath), true, 'src/utils/electronBridge.js must exist');
    const lmSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'licenseManager.js'), 'utf8');
    assert.match(lmSrc, /getHardwareMachineId|pharmacyElectron/, 'licenseManager must read hardware Machine ID from preload bridge');
  });

  await runTest('verifyLicenseToken works in Electron 22 + contextIsolation (Chromium 108 without WebCrypto Ed25519) via preload verifyEd25519', async () => {
    const nodeCrypto = require('node:crypto');
    const studioCore = require('../license-studio/core.cjs');
    const { verifyLicenseToken } = await import('../src/utils/licenseToken.js');

    const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ed25519');
    const pubJwk = publicKey.export({ format: 'jwk' });
    const machineId = 'EGYP-1A2B-3C4D-5E6F';
    const issued = studioCore.issueLicense(privateKey, { mid: machineId, type: 'LIFETIME' });

    const prevWindow = globalThis.window;
    const prevCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    try {
      // Simulate Electron 22 (Chromium 108): subtle.importKey rejects Ed25519, window.require is undefined
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: {
          subtle: {
            async importKey() {
              throw new Error('NotSupportedError: Ed25519 is not supported in Chromium 108');
            },
            async verify() {
              throw new Error('NotSupportedError');
            }
          }
        }
      });
      globalThis.window = {
        crypto: globalThis.crypto,
        pharmacyElectron: {
          isElectron: true,
          verifyEd25519(jwk, sigBytes, msgBytes) {
            const pk = nodeCrypto.createPublicKey({ key: jwk, format: 'jwk' });
            return nodeCrypto.verify(null, Buffer.from(msgBytes), pk, Buffer.from(sigBytes));
          }
        }
      };

      const verified = await verifyLicenseToken(issued.token, {
        machineId,
        publicKeys: { [issued.payload.kid]: pubJwk }
      });
      assert.equal(verified.payload.mid, machineId);
      assert.equal(verified.payload.typ, 'LIFETIME');

      // Tampered token must still fail
      const parts = issued.token.split('.');
      const badSig = parts[2].slice(0, -2) + (parts[2].endsWith('AA') ? 'BB' : 'AA');
      await assert.rejects(
        verifyLicenseToken(`${parts[0]}.${parts[1]}.${badSig}`, {
          machineId,
          publicKeys: { [issued.payload.kid]: pubJwk }
        }),
        /التوقيع الرقمي/
      );
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevCryptoDesc) Object.defineProperty(globalThis, 'crypto', prevCryptoDesc);
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
