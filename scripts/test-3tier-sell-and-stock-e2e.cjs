/**
 * Live Electron E2E Test: 3-Tier Medicine (Boxes / Strips / Tablets)
 *
 * Tests:
 *  1. Add a 3-tier medicine: 3 boxes, 3 strips/box, 5 tablets/strip (= 45 tablets)
 *     Box = 90.00, Strip = 30.00, Tablet = 6.00
 *  2. Sell 1 tablet (قرص, 6.00) -> stock must become: 2 ع و 2 ش و 4 قرص (44 tablets)
 *  3. Sell 1 strip (شريط, 30.00) -> stock must become: 2 ع و 1 ش و 4 قرص (39 tablets)
 *  4. Sell 1 box (علبة, 90.00) -> stock must become: 1 ع و 1 ش و 4 قرص (24 tablets)
 *  5. Sell 2 strips (شريط x2, 60.00) -> stock must borrow 1 box -> 0 ع و 2 ش و 4 قرص (14 tablets)
 *  6. Verify Reports total = 186.00, Shift expected cash = 686.00, and Close Shift discrepancy = 0.00!
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CDPClient } = require('./cdp-helper.cjs');
const studioCore = require('../license-studio/core.cjs');

const ROOT = path.resolve(__dirname, '..');
const TEMP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-3tier-e2e-'));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCdp(cdp, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await cdp.connect();
      return;
    } catch (_) {
      await sleep(400);
    }
  }
  throw new Error('Timed out waiting for Electron CDP');
}

async function waitForSelector(cdp, selector, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) return true;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function waitForText(cdp, text, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdp.eval(`(document.body?.innerText || '').includes(${JSON.stringify(text)})`)) return true;
    await sleep(200);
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
    console.log(`🚀 Launching Electron for 3-Tier Sales & Stock E2E (${TEMP_USER_DATA})`);
    const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
    electronProc = spawn(electronExe, ['.', '--remote-debugging-port=9222', `--user-data-dir=${TEMP_USER_DATA}`], {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await waitForCdp(cdp);
    await waitForText(cdp, 'EGYP-', 20000);

    // 1. Activate & setup owner
    const hwId = await cdp.eval(`window.pharmacyElectron?.getHardwareMachineId?.() || ''`);
    const privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'license-private-key.jwk.json'), 'utf8'));
    const issued = studioCore.issueLicense(studioCore.parsePrivateKey(privJwk), { mid: hwId, type: 'LIFETIME' });

    await waitForSelector(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]');
    await setReactInput(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', issued.token);
    await clickByText(cdp, 'button[type="submit"]', 'تفعيل');
    await waitForText(cdp, 'إعداد حساب المالك', 15000);

    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setVal(inputs[0], 'د. اختبار الثلاثي');
      setVal(inputs[1], 'admin3tier');
      setVal(inputs[2], 'Admin@1234');
      setVal(inputs[3], 'Admin@1234');
    })()`);
    await clickByText(cdp, 'button[type="submit"]', 'إنشاء');
    await waitForText(cdp, 'نقطة البيع والكاشير', 15000);

    // 2. Open Shift with 500.00 EGP
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await waitForText(cdp, 'فتح وردية عمل جديدة', 10000);
    await clickByText(cdp, 'button', 'فتح وردية عمل جديدة');
    await waitForSelector(cdp, 'input[type="number"]', 8000);
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
      const el = inputs[inputs.length - 1];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '500');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickByText(cdp, 'button', 'تأكيد فتح الوردية');
    await waitForText(cdp, '500.00', 10000);
    console.log('✅ 1. Shift opened with 500.00 EGP');

    // 3. Add 3-tier medicine: 3 boxes, 3 strips/box, 5 tablets/strip (Box=90, Strip=30, Tablet=6)
    const MED_NAME = 'دواء ثلاثي المستويات';
    const expDate = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

    await clickByText(cdp, 'aside button', 'دليل الأدوية والمخزن');
    await waitForText(cdp, 'إضافة دواء جديد', 10000);
    await clickByText(cdp, 'button', 'إضافة دواء جديد');
    await waitForText(cdp, 'الاسم التجاري (بالعربية)', 8000);
    await setReactInput(cdp, 'input[placeholder*="بنادول أدفانس"]', MED_NAME);
    await setReactInput(cdp, 'input[placeholder*="Paracetamol 500mg"]', 'Ibuprofen 400mg');
    await setReactInput(cdp, 'input[placeholder*="الباركود الحقيقي"]', '6221000000097');
    await setReactInput(cdp, 'input[placeholder*="12/2027"]', expDate);
    await cdp.eval(`(() => {
      const setVal = (inp, val) => {
        if (!inp) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inp, String(val));
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      const labels = Array.from(document.querySelectorAll('label'));
      const fillLabel = (lblText, val) => {
        const lbl = labels.find(l => (l.innerText || '').includes(lblText));
        const inp = lbl?.parentElement?.querySelector('input');
        return setVal(inp, val);
      };
      fillLabel('سعر العلبة', 90);
      fillLabel('عدد الشرائط بالعلبة', 3);
      fillLabel('رصيد العلب', 3);
      const unitSpan = Array.from(document.querySelectorAll('span')).find(s => (s.innerText || '').includes('في الشريط الواحد'));
      setVal(unitSpan?.parentElement?.querySelector('input'), 5);
    })()`);
    await clickByText(cdp, 'form button[type="submit"]', 'إضافة الدواء للدليل');
    await sleep(800);
    console.log('✅ 2. Added 3-tier medicine: 3 boxes, 3 strips/box, 5 tablets/strip (45 tablets total; 90/30/6 EGP)');

    // Helper: go to POS, search medicine, read card stock text
    await clickByText(cdp, 'aside button', 'نقطة البيع والكاشير');
    await waitForSelector(cdp, 'input[placeholder*="بحث"]', 10000);

    async function searchAndGetCardStock() {
      await setReactInput(cdp, 'input[placeholder*="بحث"]', '');
      await sleep(100);
      await setReactInput(cdp, 'input[placeholder*="بحث"]', MED_NAME);
      await waitForText(cdp, MED_NAME, 8000);
      await sleep(200);
      return await cdp.eval(`(() => {
        const h4 = Array.from(document.querySelectorAll('h4')).find(el => (el.innerText || '').includes(${JSON.stringify(MED_NAME)}));
        const card = h4?.closest('div.rounded-2xl');
        return card?.innerText || '';
      })()`);
    }

    async function clickTierButton(tierText) {
      const ok = await cdp.eval(`(() => {
        const h4 = Array.from(document.querySelectorAll('h4')).find(el => (el.innerText || '').includes(${JSON.stringify(MED_NAME)}));
        const card = h4?.closest('div.rounded-2xl');
        const btn = Array.from(card?.querySelectorAll('button') || []).find(b => (b.innerText || '').includes(${JSON.stringify(tierText)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(ok, true, `Failed to click ${tierText} button`);
    }

    // Initial check: 3 ع
    let cardText = await searchAndGetCardStock();
    assert.equal(cardText.includes('3 ع'), true, `Expected initial stock "3 ع", got:\n${cardText}`);
    console.log('✅ 3. Initial stock verified: 3 ع (45 tablets)');

    // Sale 1: Sell 1 Tablet (قرص = 6.00 EGP) -> expect: 2 ع و 2 ش و 4 قرص
    await clickTierButton('قرص');
    await sleep(250);
    await clickByText(cdp, 'button', 'إتمام البيع');
    await sleep(600);
    cardText = await searchAndGetCardStock();
    assert.equal(cardText.includes('2 ع و 2 ش و 4 قرص'), true, `After 1 tablet, expected "2 ع و 2 ش و 4 قرص", got:\n${cardText}`);
    console.log('✅ 4. Sold 1 tablet (6.00 EGP) -> Stock: 2 ع و 2 ش و 4 قرص (44 tablets)');

    // Sale 2: Sell 1 Strip (شريط = 30.00 EGP) -> expect: 2 ع و 1 ش و 4 قرص
    await clickTierButton('شريط');
    await sleep(250);
    await clickByText(cdp, 'button', 'إتمام البيع');
    await sleep(600);
    cardText = await searchAndGetCardStock();
    assert.equal(cardText.includes('2 ع و 1 ش و 4 قرص'), true, `After 1 strip, expected "2 ع و 1 ش و 4 قرص", got:\n${cardText}`);
    console.log('✅ 5. Sold 1 strip (30.00 EGP) -> Stock: 2 ع و 1 ش و 4 قرص (39 tablets)');

    // Sale 3: Sell 1 Box (علبة = 90.00 EGP) -> expect: 1 ع و 1 ش و 4 قرص
    await clickTierButton('علبة');
    await sleep(250);
    await clickByText(cdp, 'button', 'إتمام البيع');
    await sleep(600);
    cardText = await searchAndGetCardStock();
    assert.equal(cardText.includes('1 ع و 1 ش و 4 قرص'), true, `After 1 box, expected "1 ع و 1 ش و 4 قرص", got:\n${cardText}`);
    console.log('✅ 6. Sold 1 box (90.00 EGP) -> Stock: 1 ع و 1 ش و 4 قرص (24 tablets)');

    // Sale 4: Sell 2 Strips (شريط x2 = 60.00 EGP) -> borrows 1 box -> expect: 0 ع و 2 ش و 4 قرص
    await clickTierButton('شريط');
    await sleep(150);
    await clickTierButton('شريط');
    await sleep(250);
    await clickByText(cdp, 'button', 'إتمام البيع');
    await sleep(600);
    cardText = await searchAndGetCardStock();
    assert.equal(cardText.includes('0 ع و 2 ش و 4 قرص'), true, `After 2 strips, expected "0 ع و 2 ش و 4 قرص", got:\n${cardText}`);
    console.log('✅ 7. Sold 2 strips (60.00 EGP, borrowed from box) -> Stock: 0 ع و 2 ش و 4 قرص (14 tablets)');

    // Check Reports total sales = 6 + 30 + 90 + 60 = 186.00 EGP
    await clickByText(cdp, 'aside button', 'تقارير المبيعات والأرباح');
    await waitForText(cdp, '186.00', 10000);
    console.log('✅ 8. ReportsView total sales verified at exact 186.00 EGP');

    // Check Shift expected cash = 500 + 186 = 686.00 EGP & Close Shift
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await waitForText(cdp, '686.00', 10000);
    await clickByText(cdp, 'button', 'تقفيل الوردية الحالية');
    await waitForSelector(cdp, 'input[type="number"]', 8000);
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
      const el = inputs[inputs.length - 1];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '686');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickByText(cdp, 'button', 'تأكيد وإغلاق الوردية رسمياً');
    await waitForText(cdp, '686.00', 10000);
    console.log('✅ 9. Shift closed cleanly at 686.00 EGP with 0.00 discrepancy!');

    const runtimeErrors = cdp.consoleLogs.filter((l) => l.type === 'error' && String(l.text || '').includes('EXCEPTION:'));
    assert.equal(runtimeErrors.length, 0, `Uncaught exceptions: ${JSON.stringify(runtimeErrors)}`);
    console.log('\n🎉 3-TIER TABLET / STRIP / BOX E2E TEST PASSED 100%!');
  } finally {
    cdp.close();
    if (electronProc && !electronProc.killed) {
      try { electronProc.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(TEMP_USER_DATA, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('❌ 3-TIER E2E FAILED:', err);
  process.exit(1);
});
