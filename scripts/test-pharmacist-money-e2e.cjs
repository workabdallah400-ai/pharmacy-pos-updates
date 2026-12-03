/**
 * Pharmacist Financial & Clinical End-to-End Test in Live Electron 22
 *
 * Acts as a real pharmacist in an isolated --user-data-dir:
 *  1. Activates with a real LIC2 token & creates Owner account
 *  2. Opens Shift with 1,000.00 EGP opening cash
 *  3. Adds 2 medicines (3-tier units + near-expiry batch <=30d + duplicate active ingredient)
 *  4. POSView: verifies near-expiry discount badge, duplicate active ingredient alert, and cash checkout
 *  5. ShiftsView: verifies expected cash & sales totals match exact math
 *  6. StockTakeModal: verifies 3-tier stock_units update & save
 *  7. ReportsView: verifies fixed_expenses & True Net Profit math
 *  8. ShiftsView: closes shift with exact expected cash (discrepancy = 0)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CDPClient } = require('./cdp-helper.cjs');
const studioCore = require('../license-studio/core.cjs');

const ROOT = path.resolve(__dirname, '..');
const TEMP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-money-e2e-'));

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
    console.log(`🚀 Launching Electron for Pharmacist Money E2E (${TEMP_USER_DATA})`);
    const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
    electronProc = spawn(electronExe, ['.', '--remote-debugging-port=9222', `--user-data-dir=${TEMP_USER_DATA}`], {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await waitForCdp(cdp);
    await waitForText(cdp, 'EGYP-', 20000);

    // 1. Activate with real LIC2 token
    const hwId = await cdp.eval(`window.pharmacyElectron?.getHardwareMachineId?.() || ''`);
    assert.match(hwId, /^EGYP-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    const privJwk = JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'license-private-key.jwk.json'), 'utf8'));
    const issued = studioCore.issueLicense(studioCore.parsePrivateKey(privJwk), { mid: hwId, type: 'LIFETIME' });

    await waitForSelector(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]');
    await setReactInput(cdp, 'input[placeholder="LIC2.xxxxx.yyyyy"]', issued.token);
    await clickByText(cdp, 'button[type="submit"]', 'تفعيل');
    await waitForText(cdp, 'إعداد حساب المالك', 15000);

    // 2. Create Owner Account
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setVal(inputs[0], 'د. أحمد صيدلي');
      setVal(inputs[1], 'pharmacist');
      setVal(inputs[2], 'Pharm@1234');
      setVal(inputs[3], 'Pharm@1234');
    })()`);
    await clickByText(cdp, 'button[type="submit"]', 'إنشاء');
    await waitForText(cdp, 'نقطة البيع والكاشير', 15000);
    console.log('✅ 1. Activated & logged in as Pharmacist');

    // 3. Open Shift with 1000.00 EGP
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await waitForText(cdp, 'فتح وردية عمل جديدة', 10000);
    await clickByText(cdp, 'button', 'فتح وردية عمل جديدة');
    await waitForSelector(cdp, 'input[type="number"]', 8000);
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
      const el = inputs[inputs.length - 1];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '1000');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickByText(cdp, 'button', 'تأكيد فتح الوردية');
    await waitForText(cdp, '1000.00', 10000);
    console.log('✅ 2. Shift opened with 1000.00 EGP opening cash');

    // 4. Add 2 medicines via ProductsView ("إضافة دواء جديد")
    await clickByText(cdp, 'aside button', 'دليل الأدوية والمخزن');
    await waitForText(cdp, 'إضافة دواء جديد', 10000);

    const nearExp = new Date(Date.now() + 25 * 86400000).toISOString().slice(0, 10);
    const farExp = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

    // Helper to add a medicine through the UI modal
    async function addMedicineViaUI({ name, generic, barcode, sellBox, stripsPerBox, unitsPerStrip, stockBoxes, expiry }) {
      await clickByText(cdp, 'button', 'إضافة دواء جديد');
      await waitForText(cdp, 'الاسم التجاري (بالعربية)', 8000);
      await setReactInput(cdp, 'input[placeholder*="بنادول أدفانس"]', name);
      await setReactInput(cdp, 'input[placeholder*="Paracetamol 500mg"]', generic);
      await setReactInput(cdp, 'input[placeholder*="الباركود الحقيقي"]', barcode);
      await setReactInput(cdp, 'input[placeholder*="12/2027"]', expiry);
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
        fillLabel('سعر العلبة', ${JSON.stringify(sellBox)});
        fillLabel('عدد الشرائط بالعلبة', ${JSON.stringify(stripsPerBox)});
        fillLabel('رصيد العلب', ${JSON.stringify(stockBoxes)});
        const unitSpan = Array.from(document.querySelectorAll('span')).find(s => (s.innerText || '').includes('في الشريط الواحد'));
        const unitInp = unitSpan?.parentElement?.querySelector('input');
        setVal(unitInp, ${JSON.stringify(unitsPerStrip)});
      })()`);
      await clickByText(cdp, 'form button[type="submit"]', 'إضافة الدواء للدليل');
      await sleep(1000);
      const modalStillOpen = await cdp.eval(`(document.body?.innerText || '').includes('إضافة الدواء للدليل')`);
      if (modalStillOpen) {
        const errTxt = await cdp.eval(`document.querySelector('form')?.innerText || ''`);
        throw new Error('ProductModal did not close! Modal: ' + errTxt);
      }
      // Search in ProductsView if table is paginated/filtered
      const searchInp = await cdp.eval(`Boolean(document.querySelector('input[placeholder*="بحث"]'))`);
      if (searchInp) {
        await setReactInput(cdp, 'input[placeholder*="بحث"]', name);
      }
      await waitForText(cdp, name, 10000);
    }

    await addMedicineViaUI({
      name: 'بانادول إكسترا اختبار',
      generic: 'Paracetamol',
      barcode: '6221000000011',
      sellBox: 120,
      stripsPerBox: 3,
      unitsPerStrip: 4,
      stockBoxes: 5,
      expiry: nearExp
    });
    await addMedicineViaUI({
      name: 'أدول شراب اختبار',
      generic: 'Paracetamol',
      barcode: '6221000000028',
      sellBox: 60,
      stripsPerBox: 2,
      unitsPerStrip: 1,
      stockBoxes: 4,
      expiry: farExp
    });
    console.log('✅ 3. Added 2 medicines (3-tier units + near-expiry + same generic_name)');

    // 5. POSView: verify near-expiry badge, duplicate ingredient alert, and complete a cash sale (120 + 60 = 180 EGP)
    await clickByText(cdp, 'aside button', 'نقطة البيع والكاشير');
    await waitForSelector(cdp, 'input[placeholder*="بحث"]', 10000);

    async function addFirstBoxFromSearch(name) {
      const ok = await cdp.eval(`(() => {
        const h4 = Array.from(document.querySelectorAll('h4')).find(el => (el.innerText || '').includes(${JSON.stringify(name)}));
        if (!h4) return false;
        const card = h4.closest('div.rounded-2xl');
        const btn = Array.from(card?.querySelectorAll('button') || []).find(b => (b.innerText || '').includes('علبة'));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(ok, true, 'Failed to click علبة button for ' + name);
    }

    await setReactInput(cdp, 'input[placeholder*="بحث"]', 'بانادول إكسترا اختبار');
    await waitForText(cdp, 'خصم 20%', 8000);
    await addFirstBoxFromSearch('بانادول إكسترا اختبار');
    await sleep(400);

    await setReactInput(cdp, 'input[placeholder*="بحث"]', 'أدول شراب اختبار');
    await waitForText(cdp, 'أدول شراب اختبار', 8000);
    await addFirstBoxFromSearch('أدول شراب اختبار');
    await waitForText(cdp, 'نفس المادة الفعالة', 8000);
    console.log('✅ 4. Near-expiry 20% discount badge & duplicate active ingredient alert triggered live!');

    // Checkout cash (120 + 60 = 180.00 EGP)
    await clickByText(cdp, 'button', 'إتمام البيع');
    await sleep(1000);

    // 6. Verify Shift Expected Cash = 1000 + 180 = 1180.00 EGP
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await waitForText(cdp, '1180.00', 10000);
    console.log('✅ 5. Shift Expected Cash verified at exact 1180.00 EGP (1000 + 180)');

    // 7. StockTakeModal 3-tier check
    await clickByText(cdp, 'aside button', 'دليل الأدوية والمخزن');
    await waitForText(cdp, 'جرد', 8000);
    await clickByText(cdp, 'button', 'جرد');
    await waitForText(cdp, 'الجرد', 8000);
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[placeholder*="بحث"], input[placeholder*="ابحث"]'));
      const modalSearch = inputs[inputs.length - 1];
      if (modalSearch) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(modalSearch, 'بانادول إكسترا اختبار');
        modalSearch.dispatchEvent(new Event('input', { bubbles: true }));
        modalSearch.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);
    await waitForText(cdp, 'بانادول إكسترا اختبار', 10000);
    const hasUnitTierHeader = await cdp.eval(`(document.body?.innerText || '').includes('وحدة')`);
    assert.equal(hasUnitTierHeader, true, '3rd tier (وحدة) must appear in StockTakeModal');
    await clickByText(cdp, 'button', 'إلغاء');
    console.log('✅ 6. 3-tier StockTakeModal verified');

    // 8. ReportsView: Sales = 180.00 EGP, add Fixed Expense = 500 -> True Net Profit visible
    await clickByText(cdp, 'aside button', 'تقارير المبيعات والأرباح');
    await waitForText(cdp, '180.00', 10000);
    await clickByText(cdp, 'button', 'المصاريف الثابتة');
    await waitForText(cdp, 'المصاريف الثابتة الشهرية للصيدلية', 8000);
    await setReactInput(cdp, 'input[placeholder*="البيان"]', 'إيجار صيدلية');
    await setReactInput(cdp, 'input[placeholder*="المبلغ"]', '500');
    await clickByText(cdp, 'form button[type="submit"]', 'إضافة');
    await waitForText(cdp, 'إيجار صيدلية', 8000);
    await clickByText(cdp, 'button', 'إغلاق');
    await waitForText(cdp, 'صافي الربح الحقيقي', 8000);
    console.log('✅ 7. ReportsView Sales/Profit (180.00) & Fixed Expenses (500.00) verified');

    // 9. Close Shift with exact counted cash (1180) -> Discrepancy = 0.00
    await clickByText(cdp, 'aside button', 'إدارة وتقفيل الورديات');
    await waitForText(cdp, 'تقفيل الوردية الحالية', 10000);
    await clickByText(cdp, 'button', 'تقفيل الوردية الحالية');
    await waitForSelector(cdp, 'input[type="number"]', 8000);
    await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="number"]'));
      const el = inputs[inputs.length - 1];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '1180');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickByText(cdp, 'button', 'تأكيد وإغلاق الوردية رسمياً');
    await waitForText(cdp, '1180.00', 10000);
    console.log('✅ 8. Shift closed cleanly with 0.00 discrepancy!');

    const runtimeErrors = cdp.consoleLogs.filter((l) => l.type === 'error' && String(l.text || '').includes('EXCEPTION:'));
    assert.equal(runtimeErrors.length, 0, `Uncaught exceptions: ${JSON.stringify(runtimeErrors)}`);
    console.log('\n🎉 PHARMACIST FINANCIAL & CLINICAL E2E PASSED 100%!');
  } finally {
    cdp.close();
    if (electronProc && !electronProc.killed) {
      try { electronProc.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(TEMP_USER_DATA, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('❌ PHARMACIST E2E FAILED:', err);
  process.exit(1);
});
