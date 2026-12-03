/**
 * Tests for License Hardening, Revocation Removal, Admin DNS Rebinding & Docker Security (Problem #10).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyLicenseToken } from '../src/utils/licenseToken.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ PASS: ${name}`);
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

await test('verifyLicenseToken rejects missing/non-numeric iat instead of crashing or bypassing clock check', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });

  // Craft a signed token with missing/NaN iat
  const payload = { v: 2, kid: 'K1', typ: 'LIFETIME', mid: 'EGYP-1111-2222-3333', lid: 'L-BAD-IAT' };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const msg = Buffer.from(`LIC2.${payloadB64}`, 'utf8');
  const sig = crypto.sign(null, msg, crypto.createPrivateKey({ key: privJwk, format: 'jwk' }));
  const token = `LIC2.${payloadB64}.${sig.toString('base64url')}`;

  await assert.rejects(
    () => verifyLicenseToken(token, { machineId: 'EGYP-1111-2222-3333', publicKeys: { K1: pubJwk } }),
    /تاريخ إصدار|iat/i
  );
});

await test('licenseManager uses Math.max high-water mark for clock check, enforces REVOKED precedence, checks typ, and passes revokedLids on activate', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'licenseManager.js'), 'utf8');

  // 1. High-water mark Math.max so 14-min rollbacks cannot walk the clock backwards
  assert.match(src, /Math\.max\(/, 'Clock anti-tamper must store Math.max(lastMs, nowMs)');

  // 2. REVOKED precedence across dbLicense and localLicense
  assert.match(
    src,
    /dbLicense\?\.license_status === ['"]REVOKED['"] \|\| localLicense\?\.license_status === ['"]REVOKED['"]/,
    'REVOKED status in either DB or localStorage must take precedence'
  );

  // 3. isLicenseKeyValidForMachine must verify LIFETIME/TIMED type (reject REVOKE tokens)
  const validFnStart = src.indexOf('export async function isLicenseKeyValidForMachine');
  const validFnEnd = src.indexOf('export async function checkLicenseStatus', validFnStart);
  const validFn = src.slice(validFnStart, validFnEnd);
  assert.match(validFn, /verified\.type === ['"]LIFETIME['"] \|\| verified\.type === ['"]TIMED['"]/, 'isLicenseKeyValidForMachine must reject REVOKE/RESET_PIN tokens');

  // 4. activateLicenseKey must pass revokedLids to verifyLicenseToken
  const actStart = src.indexOf('export async function activateLicenseKey');
  const actBody = src.slice(actStart);
  assert.match(actBody, /revokedLids/, 'activateLicenseKey must pass revokedLids to verifyLicenseToken');
});

await test('license-core.mjs renderRevocationsModule uses JSON.stringify(mid) and removeRevocation handles issued-log entries', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'license-core.mjs'), 'utf8');
  assert.doesNotMatch(src, /'\$\{mid\}'/, 'renderRevocationsModule must use JSON.stringify(mid) instead of single-quote interpolation');
  assert.match(src, /cleared/, 'removeRevocation must record cleared tombstone so revoked entries do not resurrect from issued-licenses.log');
});

await test('license-admin.mjs validates Host header against DNS rebinding and uses timingSafeEqual', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'license-admin.mjs'), 'utf8');
  assert.match(src, /timingSafeEqual/, 'requireSession must use crypto.timingSafeEqual');
  assert.match(src, /req\.headers\.host/i, 'Server must validate Host header to block DNS rebinding');
});

await test('Dockerfile runs as non-root USER node and copies only index.cjs/report-core.cjs; .dockerignore excludes private/ and installers', () => {
  const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(docker, /^\s*USER\s+node\s*$/m, 'Dockerfile must drop root privileges with USER node');
  assert.doesNotMatch(docker, /^\s*COPY\s+server\s+\.\/server\s*$/m, 'Dockerfile must not blindly COPY entire server/ dir with updates-v* installers');

  const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  assert.match(ignore, /^private\/?$/m, '.dockerignore must exclude private/ signing keys');
  assert.match(ignore, /^\*\.exe$/m, '.dockerignore must exclude *.exe installers');
  assert.match(ignore, /^server\/updates\*/m, '.dockerignore must exclude server/updates* directories');
});

await test('v1.5.12 clearLicenseForEpoch + checkLicenseStatus wipes pre-existing license/machineId once, preserves app_users & medicines, and keeps subsequent activation active', async () => {
  const { createFreshSqliteService } = await import('./test-helpers/load-sqlite-service.mjs');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const studioCore = require('../license-studio/core.cjs');

  const HWID = 'EGYP-ABCD-1234-EF56';
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); }
  };
  globalThis.window = {
    pharmacyElectron: {
      isElectron: true,
      getHardwareMachineId: () => HWID
    }
  };

  const svc = await createFreshSqliteService();
  const { checkLicenseStatus, activateLicenseKey } = await import('../src/utils/licenseManager.js');

  // Seed pre-existing legacy license + legacy machine ID + user + medicine
  svc.db.run(
    `INSERT OR REPLACE INTO system_license (id, machine_id, license_status, license_key, first_install_date, trial_days, activated_at)
     VALUES (1, 'LEGACY-MID-0000', 'LIFETIME', 'LIC2.OLD.TOKEN', '2025-01-01T00:00:00Z', 0, '2025-01-01T00:00:00Z');`
  );
  svc.db.run(
    `INSERT INTO app_users (username, password_hash, full_name, role, is_owner, permissions)
     VALUES ('owner1', 'hash123', 'Owner One', 'admin', 1, '{}');`
  );
  svc.db.run(
    `INSERT INTO medicines (trade_name, trade_name_ar, barcode, price_box, price_strip, stock_boxes)
     VALUES ('Panadol Extra', 'بانادول إكسترا', '622100000001', 50, 25, 10);`
  );
  localStorage.setItem('PHARMACY_LICENSE_DATA', JSON.stringify({ license_status: 'LIFETIME', license_key: 'LIC2.OLD.TOKEN' }));
  localStorage.setItem('PHARMACY_MACHINE_ID', 'LEGACY-MID-0000');

  // 1. First boot on v1.5.12 must wipe license data once and return UNLICENSED with true HWID
  const firstStatus = await checkLicenseStatus();
  assert.equal(firstStatus.isLicensed, false);
  assert.equal(firstStatus.status, 'UNLICENSED');
  assert.equal(firstStatus.machineId, HWID);
  assert.equal(localStorage.getItem('PHARMACY_LICENSE_DATA'), null);
  assert.equal(localStorage.getItem('PHARMACY_MACHINE_ID'), HWID);
  assert.equal(localStorage.getItem('PHARMACY_LICENSE_EPOCH_V1512'), 'done');

  const licRowsAfterWipe = svc._formatRows(svc.db.exec('SELECT * FROM system_license;'));
  assert.equal(licRowsAfterWipe.length, 0, 'system_license must be cleared on first v1.5.12 boot');

  // 2. app_users and medicines must be preserved
  const usersAfterWipe = svc._formatRows(svc.db.exec("SELECT username FROM app_users WHERE username = 'owner1';"));
  const medsAfterWipe = svc._formatRows(svc.db.exec("SELECT trade_name FROM medicines WHERE barcode = '622100000001';"));
  assert.equal(usersAfterWipe.length, 1, 'app_users must be preserved');
  assert.equal(medsAfterWipe.length, 1, 'medicines must be preserved');

  // 3. Re-running clearLicenseForEpoch must be a no-op (returns false)
  const secondClear = await svc.clearLicenseForEpoch('license_reset_epoch_v1512');
  assert.equal(secondClear, false);

  // 4. Subsequent activation with a real LIC2 token stays active across future checkLicenseStatus() calls
  const privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'license-private-key.jwk.json'), 'utf8'));
  const privateKey = studioCore.parsePrivateKey(privJwk);
  const issued = studioCore.issueLicense(privateKey, { mid: HWID, type: 'LIFETIME' });

  const actRes = await activateLicenseKey(issued.token);
  assert.equal(actRes.success, true, `Activation failed: ${actRes.error}`);

  const afterActStatus = await checkLicenseStatus();
  assert.equal(afterActStatus.isLicensed, true);
  assert.equal(afterActStatus.status, 'LIFETIME');
  assert.equal(afterActStatus.machineId, HWID);
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} license & build security tests passed!`);
}
