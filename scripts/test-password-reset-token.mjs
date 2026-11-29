import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyLicenseToken } from '../src/utils/licenseToken.js';
import { createFreshSqliteService } from './test-helpers/load-sqlite-service.mjs';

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
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const testKeys = { 'test-k1': pubJwk };
  const MID = 'EGYP-1111-2222-3333';

  await runTest('issuePasswordResetToken signs a valid 24h RESET_PIN token and rejects expired RESET_PIN tokens', async () => {
    const core = await import('./license-core.mjs');
    assert.equal(typeof core.issuePasswordResetToken, 'function', 'issuePasswordResetToken must be exported from license-core.mjs');

    const res = core.issuePasswordResetToken(privateKey, {
      mid: MID,
      hours: 24,
      kid: 'test-k1',
      log: false
    });
    assert.ok(res.token.startsWith('LIC2.'));
    assert.equal(res.payload.typ, 'RESET_PIN');
    assert.ok(res.payload.exp > res.payload.iat);

    // Valid now
    const ok = await verifyLicenseToken(res.token, {
      machineId: MID,
      publicKeys: testKeys,
      now: Date.now()
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.type, 'RESET_PIN');

    // Rejected after expiry (25 hours later)
    await assert.rejects(
      () => verifyLicenseToken(res.token, {
        machineId: MID,
        publicKeys: testKeys,
        now: Date.now() + 25 * 3600 * 1000
      }),
      /انتهت صلاحية/
    );

    // Rejected on another machine
    await assert.rejects(
      () => verifyLicenseToken(res.token, {
        machineId: 'EGYP-9999-8888-7777',
        publicKeys: testKeys,
        now: Date.now()
      }),
      /جهاز آخر/
    );
  });

  await runTest('sqliteService.resetPasswordWithDeveloperToken resets locked owner password, blocks LIFETIME tokens, and prevents replay', async () => {
    const core = await import('./license-core.mjs');
    const svc = await createFreshSqliteService();

    // Create owner account and lock it after 5 failed attempts
    const created = await svc.createOwner({
      username: 'owner_doc',
      full_name: 'د. عبدالله',
      password: 'OldPassword2026'
    });
    assert.equal(created.success, true, `createOwner failed: ${created.error}`);
    const futureLock = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    svc.db.run(`UPDATE app_users SET failed_attempts = 5, locked_until = ? WHERE username = 'owner_doc'`, [futureLock]);

    // 1. A regular LIFETIME license token MUST be rejected for password reset!
    const life = core.issueLicense(privateKey, { mid: MID, type: 'LIFETIME', kid: 'test-k1' });
    const badRes = await svc.resetPasswordWithDeveloperToken({
      username: 'owner_doc',
      token: life.token,
      newPassword: 'NewStrong2026',
      machineId: MID,
      publicKeysOverride: testKeys
    });
    assert.equal(badRes.success, false, 'Regular LIFETIME license token must NOT reset password');

    // 2. Valid RESET_PIN token succeeds, unlocks account, and allows login with new password
    const reset = core.issuePasswordResetToken(privateKey, {
      mid: MID,
      hours: 24,
      kid: 'test-k1',
      log: false
    });
    const okRes = await svc.resetPasswordWithDeveloperToken({
      username: 'owner_doc',
      token: reset.token,
      newPassword: 'NewStrong2026',
      machineId: MID,
      publicKeysOverride: testKeys
    });
    assert.equal(okRes.success, true, `Expected reset success, got: ${okRes.error}`);

    const loginOk = await svc.loginUser('owner_doc', 'NewStrong2026');
    assert.equal(loginOk.success, true, 'Owner must be able to log in immediately with new password');

    // 3. Replaying the exact same RESET_PIN token a second time MUST be blocked
    const replayRes = await svc.resetPasswordWithDeveloperToken({
      username: 'owner_doc',
      token: reset.token,
      newPassword: 'AnotherStrong2026',
      machineId: MID,
      publicKeysOverride: testKeys
    });
    assert.equal(replayRes.success, false, 'Replaying a used RESET_PIN token must be rejected');
  });

  await runTest('license-admin.mjs exposes /api/reset-password and LoginScreen.jsx provides Forgot Password flow', () => {
    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'license-admin.mjs'), 'utf8');
    const loginSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'LoginScreen.jsx'), 'utf8');

    assert.match(adminSrc, /\/api\/reset-password/, 'license-admin.mjs must expose /api/reset-password');
    assert.match(adminSrc, /issuePasswordResetToken/, 'license-admin.mjs must call issuePasswordResetToken');
    assert.match(loginSrc, /resetPasswordWithDeveloperToken/, 'LoginScreen.jsx must wire resetPasswordWithDeveloperToken');
    assert.match(loginSrc, /getMachineId/, 'LoginScreen.jsx must display machineId for WhatsApp support');
    assert.match(loginSrc, /نسيت كلمة المرور/, 'LoginScreen.jsx must have Forgot Password trigger');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
