import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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
  await runTest('Password reset UI & logic are completely removed from LoginScreen, sqliteService, licenseToken, license-studio, and license-admin', () => {
    const loginSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'LoginScreen.jsx'), 'utf8');
    assert.equal(loginSrc.includes('نسيت كلمة المرور'), false, 'LoginScreen must not have Forgot Password button');
    assert.equal(loginSrc.includes('resetPasswordWithDeveloperToken'), false, 'LoginScreen must not call resetPasswordWithDeveloperToken');

    const dbSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'db', 'sqliteService.js'), 'utf8');
    assert.equal(dbSrc.includes('resetPasswordWithDeveloperToken'), false, 'sqliteService must not define resetPasswordWithDeveloperToken');

    const tokenSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'licenseToken.js'), 'utf8');
    assert.equal(tokenSrc.includes('RESET_PIN'), false, 'licenseToken must not allow RESET_PIN');

    const studioHtml = fs.readFileSync(path.join(process.cwd(), 'license-studio', 'index.html'), 'utf8');
    assert.equal(studioHtml.includes('reset-pass'), false, 'license-studio/index.html must not have reset-pass tab');

    const studioCore = fs.readFileSync(path.join(process.cwd(), 'license-studio', 'core.cjs'), 'utf8');
    assert.equal(studioCore.includes('issuePasswordResetToken'), false, 'license-studio/core.cjs must not have issuePasswordResetToken');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'license-admin.mjs'), 'utf8');
    assert.equal(adminSrc.includes('/api/reset-password'), false, 'license-admin.mjs must not expose /api/reset-password');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
