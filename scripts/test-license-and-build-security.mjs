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

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} license & build security tests passed!`);
}
