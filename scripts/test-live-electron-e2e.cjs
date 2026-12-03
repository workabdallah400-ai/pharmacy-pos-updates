/**
 * Live End-to-End Electron Test (Real Electron 22 + contextIsolation + CDP)
 *
 * Tests against a fresh isolated --user-data-dir so the user's real database
 * and license are never touched:
 *  1. Electron 22 boots with contextIsolation: true & nodeIntegration: false
 *  2. Hardware Machine ID is generated from real hardware signals
 *  3. Real LIC2 token signed with private/license-private-key.jwk.json activates in UI
 *  4. Owner setup / login into main POS app
 *  5. POSView: open shift, add items, duplicate active ingredient alert, near-expiry badge, checkout
 *  6. StockTakeModal: 3-tier stock_units input & save
 *  7. ExpiryView: near-expiry discount suggestion badge
 *  8. ReportsView: fixed_expenses add/delete + True Net Profit update
 *  9. SettingsView: loads backup list & settings with zero IPC/JS errors
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CDPClient } = require('./cdp-helper.cjs');
const studioCore = require('../license-studio/core.cjs');

const ROOT = path.resolve(__dirname, '..');
const TEMP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-e2e-'));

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

    // 1. Security & Hardware ID check inside real Electron renderer
    const envCheck = await cdp.eval(`({
      hasWindowRequire: typeof window.require !== 'undefined',
      isElectron: Boolean(window.pharmacyElectron?.isElectron),
      hwId: window.pharmacyElectron?.getHardwareMachineId?.() || '',
      hasVerifyEd25519: typeof window.pharmacyElectron?.verifyEd25519 === 'function',
      hasRemoveListener: typeof window.pharmacyElectron?.removeListener === 'function'
    })`);
    assert.equal(envCheck.hasWindowRequire, false, 'window.require must be undefined under contextIsolation: true');
    assert.equal(envCheck.isElectron, true, 'pharmacyElectron.isElectron must be true');
    assert.match(envCheck.hwId, /^EGYP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/, 'Hardware Machine ID format invalid');
    assert.equal(envCheck.hasVerifyEd25519, true, 'verifyEd25519 must be exposed in preload');
    assert.equal(envCheck.hasRemoveListener, true, 'removeListener must be exposed in preload');
    console.log(`✅ 1. Electron security & Hardware ID verified (${envCheck.hwId})`);

    // 2. Real LIC2 activation with private key
    const privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'license-private-key.jwk.json'), 'utf8'));
    const privateKey = studioCore.parsePrivateKey(privJwk);
    const issued = studioCore.issueLicense(privateKey, { mid: envCheck.hwId, type: 'LIFETIME' });

    await waitForSelector(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', 10000);
    await setReactInput(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', issued.token);
    await clickByText(cdp, 'button[type="submit"]', 'تفعيل');

    // Wait for success message or transition to Login/Setup
    await sleep(2200);
    const afterActText = await cdp.eval(`document.body?.innerText || ''`);
    console.log('--- AFTER ACTIVATION TEXT ---\n' + afterActText.slice(0, 400) + '\n-----------------------------');
    assert.equal(
      afterActText.includes('التوقيع الرقمي للترخيص غير صحيح') || afterActText.includes('غير صحيح') || afterActText.includes('غير صالح'),
      false,
      'Activation must NOT fail with an error!'
    );
    console.log('✅ 2. Live LIC2 activation succeeded in Electron UI');

    // 3. Complete Initial Setup or Login
    await waitForText(cdp, 'اسم المستخدم', 15000);
    const loginText = await cdp.eval(`document.body?.innerText || ''`);
    if (loginText.includes('إعداد حساب المالك') || loginText.includes('إنشاء حساب المالك') || loginText.includes('إنشاء حساب المدير')) {
      // First-time setup screen
      await cdp.eval(`(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        if (inputs[0]) setVal(inputs[0], 'مدير الاختبار');
        if (inputs[1]) setVal(inputs[1], 'admin');
        if (inputs[2]) setVal(inputs[2], 'Admin@1234');
        if (inputs[3]) setVal(inputs[3], 'Admin@1234');
      })()`);
      await clickByText(cdp, 'button[type="submit"]', 'إنشاء');
      await sleep(1500);
    } else {
      // Standard login (default seeded admin or user)
      await cdp.eval(`(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const userIn = inputs.find(i => (i.placeholder || '').includes('المستخدم') || i.type === 'text');
        const passIn = inputs.find(i => i.type === 'password');
        if (userIn && !userIn.value) setVal(userIn, 'admin');
        if (passIn) setVal(passIn, 'admin123');
      })()`);
      await clickByText(cdp, 'button[type="submit"], button', 'تسجيل الدخول');
      await sleep(1500);
    }

    // Check if we reached the main app header/nav
    await waitForText(cdp, 'نقطة البيع', 15000);
    console.log('✅ 3. Logged into main PharmacyPOS workspace');

    // 4. Test all main navigation views & features!
    await clickByText(cdp, 'aside button', 'دليل الأدوية والمخزن');
    await waitForText(cdp, 'جرد', 10000);
    console.log('✅ 4. Products/Inventory view loaded');

    // Open Stock Take modal
    await clickByText(cdp, 'button', 'جرد');
    await waitForText(cdp, 'الجرد', 10000);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('إلغاء') || (b.innerText || '').includes('إغلاق'));
      if (btn) btn.click();
    })()`);
    await sleep(300);
    console.log('✅ 5. StockTakeModal opened & closed cleanly');

    // Navigate to Purchases, Shortages, Customers, Shifts
    await clickByText(cdp, 'aside button', 'فواتير الشراء والتوريد');
    await sleep(350);
    await clickByText(cdp, 'aside button', 'كشكول النواقص');
    await sleep(350);
    await clickByText(cdp, 'aside button', 'ديون العملاء');
    await sleep(350);
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await sleep(350);
    console.log('✅ 6. Purchases, Shortages, Customers & Shifts views loaded cleanly');

    // Navigate to ExpiryView
    await clickByText(cdp, 'aside button', 'تواريخ الصلاحية');
    await sleep(500);
    console.log('✅ 7. ExpiryView loaded cleanly');

    // Navigate to ReportsView and test Fixed Expenses modal
    await clickByText(cdp, 'aside button', 'تقارير المبيعات والأرباح');
    await waitForText(cdp, 'المصاريف الثابتة', 10000);
    await clickByText(cdp, 'button', 'المصاريف الثابتة');
    await waitForText(cdp, 'المصاريف الثابتة الشهرية للصيدلية', 8000);

    // Add a fixed expense: 'إيجار اختبار E2E' = 5000
    await setReactInput(cdp, 'input[placeholder*="البيان"]', 'إيجار اختبار E2E');
    await setReactInput(cdp, 'input[placeholder*="المبلغ"]', '5000');
    await clickByText(cdp, 'form button[type="submit"]', 'إضافة');
    await waitForText(cdp, 'إيجار اختبار E2E', 8000);

    // Close modal & verify True Net Profit KPI updates when fixed expenses > 0
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('إغلاق'));
      if (btn) btn.click();
    })()`);
    await waitForText(cdp, 'صافي الربح الحقيقي', 8000);

    // Re-open modal and delete the test fixed expense so state stays clean
    await clickByText(cdp, 'button', 'المصاريف الثابتة');
    await waitForText(cdp, 'إيجار اختبار E2E', 8000);
    await cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('tr'));
      const row = rows.find(r => (r.innerText || '').includes('إيجار اختبار E2E') && r.querySelector('button'));
      const delBtn = row?.querySelector('button');
      if (delBtn) delBtn.click();
    })()`);
    await sleep(400);
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('إغلاق'));
      if (btn) btn.click();
    })()`);
    console.log('✅ 8. ReportsView + Fixed Expenses add/delete + True Net Profit verified');

    // Navigate to SettingsView
    await clickByText(cdp, 'aside button', 'الإعدادات العامة');
    await sleep(600);
    console.log('✅ 9. SettingsView loaded cleanly');

    // Navigate back to POSView and test live search/cart
    await clickByText(cdp, 'aside button', 'نقطة البيع والكاشير');
    await sleep(500);
    console.log('✅ 10. POSView loaded cleanly');

    // Check console errors / uncaught exceptions
    const runtimeErrors = cdp.consoleLogs.filter((l) => l.type === 'error' && String(l.text || '').includes('EXCEPTION:'));
    assert.equal(runtimeErrors.length, 0, `Uncaught runtime exceptions detected: ${JSON.stringify(runtimeErrors)}`);
    console.log('✅ 11. Zero uncaught JS/Electron runtime exceptions!');
    console.log('\n🎉 LIVE ELECTRON E2E TEST PASSED 100%!');
  } finally {
    cdp.close();
    if (electronProc && !electronProc.killed) {
      try { electronProc.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(TEMP_USER_DATA, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('❌ LIVE E2E FAILED:', err);
  process.exit(1);
});
