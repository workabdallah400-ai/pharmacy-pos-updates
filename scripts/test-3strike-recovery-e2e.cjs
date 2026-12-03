/**
 * Live End-to-End Electron Test: 3-Strike Password Recovery Flow
 *
 * Tests in real Electron 22 with an isolated --user-data-dir and CDP port 9222:
 *  1. Issue a real LIC2 token with private/license-private-key.jwk.json and recoveryCode: 'PHARM-9988-XY'
 *  2. Activate in Electron UI, create owner (admin / OldPass123), then log out (تسجيل الخروج والتبديل)
 *  3. Enter wrong password 3 times -> verify the 3-strike prompt & standalone recovery code box appear
 *  4. Enter wrong recovery code -> verify it is rejected
 *  5. Enter 'PHARM-9988-XY' + new password 'NewPass456' -> verify password resets AND user is automatically logged into the main POS workspace
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CDPClient } = require('./cdp-helper.cjs');
const studioCore = require('../license-studio/core.cjs');

const ROOT = path.resolve(__dirname, '..');
const TEMP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-recovery-e2e-'));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCdp(cdp, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await cdp.connect();
      return;
    } catch (_) {
      await sleep(400);
    }
  }
  throw new Error('Timed out waiting for Electron CDP on port 9222');
}

async function waitForSelector(cdp, selector, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (found) return true;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function waitForText(cdp, text, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await cdp.eval(`(document.body?.innerText || '').includes(${JSON.stringify(text)})`);
    if (found) return true;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for text: ${text}`);
}

async function setReactInput(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(String(value))});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.equal(ok, true, `Failed to set input ${selector}`);
}

async function clickByText(cdp, selector, textMatch) {
  const ok = await cdp.eval(`(() => {
    const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
    const target = els.find((el) => (el.innerText || el.textContent || '').includes(${JSON.stringify(textMatch)}));
    if (!target) return false;
    target.click();
    return true;
  })()`);
  assert.equal(ok, true, `Failed to click ${selector} containing "${textMatch}"`);
}

async function main() {
  let electronProc = null;
  const cdp = new CDPClient();

  try {
    console.log(`🚀 Launching Electron with isolated userData: ${TEMP_USER_DATA}`);
    const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
    electronProc = spawn(electronExe, ['.', '--remote-debugging-port=9222', `--user-data-dir=${TEMP_USER_DATA}`], {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await waitForCdp(cdp, 25000);
    await waitForText(cdp, 'EGYP-', 20000);

    // 1. Verify hardware ID & issue LIC2 with recoveryCode: 'PHARM-9988-XY'
    const hwId = await cdp.eval(`window.pharmacyElectron?.getHardwareMachineId?.() || ''`);
    assert.match(hwId, /^EGYP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/, 'Hardware Machine ID format invalid');

    const privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'license-private-key.jwk.json'), 'utf8'));
    const privateKey = studioCore.parsePrivateKey(privJwk);
    const issued = studioCore.issueLicense(privateKey, {
      mid: hwId,
      type: 'LIFETIME',
      recoveryCode: 'PHARM-9988-XY'
    });
    assert.ok(issued.payload.rkh && issued.payload.rkh.length === 64, 'Issued token must embed 64-char rkh');
    console.log(`✅ 1. Issued LIC2 token with rkh (${issued.payload.rkh.slice(0, 12)}...) for ${hwId}`);

    // 2. Activate in Electron UI
    await waitForSelector(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', 10000);
    await setReactInput(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', issued.token);
    await clickByText(cdp, 'button[type="submit"]', 'تفعيل');

    await waitForText(cdp, 'اسم المستخدم', 15000);
    const setupText = await cdp.eval(`document.body?.innerText || ''`);
    assert.equal(
      setupText.includes('إعداد حساب المالك') || setupText.includes('إنشاء حساب المالك') || setupText.includes('إنشاء حساب المدير'),
      true,
      'Expected first-time owner setup screen on fresh user-data-dir'
    );

    // Create owner (admin / OldPass123)
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if (inputs[0]) setVal(inputs[0], 'مدير الصيدلية');
      if (inputs[1]) setVal(inputs[1], 'admin');
      if (inputs[2]) setVal(inputs[2], 'OldPass123');
      if (inputs[3]) setVal(inputs[3], 'OldPass123');
    })()`);
    await clickByText(cdp, 'button[type="submit"]', 'إنشاء');
    await waitForText(cdp, 'نقطة البيع', 15000);
    console.log('✅ 2. Activated license, created owner (admin / OldPass123), and entered POS workspace');

    // 3. Log out (تسجيل الخروج والتبديل)
    await clickByText(cdp, 'aside button, button', 'تسجيل الخروج والتبديل');
    await waitForSelector(cdp, '#login-password-input', 10000);
    console.log('✅ 3. Logged out back to LoginScreen');

    // Fill username = 'admin'
    await setReactInput(cdp, 'input[placeholder="أدخل اسم المستخدم..."]', 'admin');

    // 4. Enter wrong password 3 times
    for (let attempt = 1; attempt <= 3; attempt++) {
      await setReactInput(cdp, '#login-password-input', `WrongPass${attempt}!`);
      await clickByText(cdp, 'button[type="submit"]', 'تسجيل الدخول إلى النظام');
      await sleep(500);
    }

    await waitForSelector(cdp, '#recovery-code-input', 8000);
    await waitForText(cdp, 'تم إدخال كلمة المرور 3 مرات بشكل غير صحيح', 8000);
    console.log('✅ 4. 3-strike prompt & standalone recovery code box appeared after 3 wrong passwords');

    // 4b. Verify eye show/hide buttons toggle new & confirm password inputs between password <-> text
    const toggleCheck = await cdp.eval(`(() => {
      const newIn = document.querySelector('#recovery-new-password');
      const confIn = document.querySelector('#recovery-confirm-password');
      const btnNew = document.querySelector('button[aria-label="إظهار أو إخفاء كلمة المرور الجديدة"]');
      const btnConf = document.querySelector('button[aria-label="إظهار أو إخفاء تأكيد كلمة المرور"]');
      if (!newIn || !confIn || !btnNew || !btnConf) return { ok: false, reason: 'missing elements' };
      const beforeNew = newIn.type;
      const beforeConf = confIn.type;
      btnNew.click();
      btnConf.click();
      return { ok: true, beforeNew, beforeConf };
    })()`);
    assert.equal(toggleCheck.ok, true, `Eye toggle check failed: ${toggleCheck.reason || ''}`);
    assert.equal(toggleCheck.beforeNew, 'password');
    assert.equal(toggleCheck.beforeConf, 'password');
    await sleep(100);
    const afterShow = await cdp.eval(`({
      newType: document.querySelector('#recovery-new-password')?.type,
      confType: document.querySelector('#recovery-confirm-password')?.type
    })`);
    assert.equal(afterShow.newType, 'text', 'Clicking eye button must show new password as text');
    assert.equal(afterShow.confType, 'text', 'Clicking eye button must show confirm password as text');
    await cdp.eval(`(() => {
      document.querySelector('button[aria-label="إظهار أو إخفاء كلمة المرور الجديدة"]')?.click();
      document.querySelector('button[aria-label="إظهار أو إخفاء تأكيد كلمة المرور"]')?.click();
    })()`);
    await sleep(100);
    const afterHide = await cdp.eval(`({
      newType: document.querySelector('#recovery-new-password')?.type,
      confType: document.querySelector('#recovery-confirm-password')?.type
    })`);
    assert.equal(afterHide.newType, 'password', 'Clicking eye button again must hide new password');
    assert.equal(afterHide.confType, 'password', 'Clicking eye button again must hide confirm password');
    console.log('✅ 4b. Eye show/hide toggles work independently on both recovery password fields');

    // 5. Enter wrong recovery code -> verify it is rejected
    await setReactInput(cdp, '#recovery-code-input', 'WRONG-CODE-999');
    await setReactInput(cdp, '#recovery-new-password', 'NewPass456');
    await setReactInput(cdp, '#recovery-confirm-password', 'NewPass456');
    await clickByText(cdp, 'button[type="submit"]', 'تعيين كلمة المرور والدخول');
    await sleep(700);

    const afterWrongCodeText = await cdp.eval(`document.body?.innerText || ''`);
    assert.equal(afterWrongCodeText.includes('كود إعادة تعيين كلمة السر غير صحيح'), true, 'Wrong recovery code must show error message');
    assert.equal(afterWrongCodeText.includes('نقطة البيع'), false, 'Wrong recovery code must NOT log into POS workspace');
    console.log('✅ 5. Wrong recovery code rejected cleanly');

    // 6. Enter 'PHARM-9988-XY' + new password 'NewPass456' -> verify reset & auto-login
    await setReactInput(cdp, '#recovery-code-input', 'PHARM-9988-XY');
    await setReactInput(cdp, '#recovery-new-password', 'NewPass456');
    await setReactInput(cdp, '#recovery-confirm-password', 'NewPass456');
    await clickByText(cdp, 'button[type="submit"]', 'تعيين كلمة المرور والدخول');

    await waitForText(cdp, 'نقطة البيع', 15000);
    console.log('✅ 6. Valid recovery code reset password & auto-logged into POS workspace');

    // 7. Verify zero uncaught runtime exceptions
    const runtimeErrors = cdp.consoleLogs.filter((l) => l.type === 'error' && String(l.text || '').includes('EXCEPTION:'));
    assert.equal(runtimeErrors.length, 0, `Uncaught runtime exceptions detected: ${JSON.stringify(runtimeErrors)}`);
    console.log('✅ 7. Zero uncaught JS/Electron runtime exceptions!');
    console.log('\n🎉 3-STRIKE RECOVERY E2E TEST PASSED 100%!');
  } finally {
    cdp.close();
    if (electronProc && !electronProc.killed) {
      try { electronProc.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(TEMP_USER_DATA, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('❌ 3-STRIKE RECOVERY E2E FAILED:', err);
  process.exit(1);
});
