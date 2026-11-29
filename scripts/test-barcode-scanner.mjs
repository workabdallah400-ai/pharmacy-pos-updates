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
  await runTest('normalizeBarcodeInput converts Arabic-Indic & Persian digits and Arabic keyboard chars to ASCII', async () => {
    const mod = await import('../src/utils/barcodeScanner.js');
    assert.equal(mod.normalizeBarcodeInput('٦٢٢١٠١١٠٠١٢٣٤'), '6221011001234');
    assert.equal(mod.normalizeBarcodeInput('۰۱۲۳۴۵۶۷۸۹'), '0123456789');
    // "AB-12" typed while Windows keyboard is in Arabic (ش=a, لا=b)
    assert.equal(mod.normalizeBarcodeInput('شلا-١٢'), 'ab-12');
    // Strips Symbology ID prefix ]C1 or ]d2
    assert.equal(mod.normalizeBarcodeInput(']C16221011001234'), '6221011001234');
  });

  await runTest('keyEventToAsciiChar reads physical layout-independent ASCII even on Arabic keyboard', async () => {
    const mod = await import('../src/utils/barcodeScanner.js');
    assert.equal(mod.keyEventToAsciiChar({ code: 'Digit6', key: '٦', shiftKey: false }), '6');
    assert.equal(mod.keyEventToAsciiChar({ code: 'Numpad2', key: '2', shiftKey: false }), '2');
    assert.equal(mod.keyEventToAsciiChar({ code: 'KeyA', key: 'ش', shiftKey: false }), 'a');
    assert.equal(mod.keyEventToAsciiChar({ code: 'KeyA', key: 'ِ', shiftKey: true }), 'A');
    assert.equal(mod.keyEventToAsciiChar({ code: 'Minus', key: '-', shiftKey: false }), '-');
    assert.equal(mod.keyEventToAsciiChar({ code: 'Digit9', key: ')', shiftKey: true }), '(');
    assert.equal(mod.keyEventToAsciiChar({ code: 'Digit0', key: '(', shiftKey: true }), ')');
  });

  await runTest('parseScannedBarcode parses Egyptian 2D GS1 DataMatrix (GTIN14, EAN13, Expiry, Batch, Serial)', async () => {
    const mod = await import('../src/utils/barcodeScanner.js');

    // Raw GS1 DataMatrix with ]d2 prefix + FNC1 (\u001D) separator + day=00 (end of month)
    const gs1 = mod.parseScannedBarcode(']d201062210110012341727120010AB99\u001D21SN12345');
    assert.equal(gs1.isGs1, true);
    assert.equal(gs1.gtin14, '06221011001234');
    assert.equal(gs1.ean13, '6221011001234');
    assert.equal(gs1.expiry, '2027-12-31');
    assert.equal(gs1.batchNo, 'AB99');
    assert.equal(gs1.serial, 'SN12345');
    assert.ok(gs1.lookupCandidates.includes('06221011001234'));
    assert.ok(gs1.lookupCandidates.includes('6221011001234'));

    // Human-readable GS1 with leap-year Feb day=00 -> 2028-02-29
    const gs1Human = mod.parseScannedBarcode('(01)06221011001234(17)280200(10)B2026(21)9988');
    assert.equal(gs1Human.isGs1, true);
    assert.equal(gs1Human.ean13, '6221011001234');
    assert.equal(gs1Human.expiry, '2028-02-29');
    assert.equal(gs1Human.batchNo, 'B2026');
    assert.equal(gs1Human.serial, '9988');

    // Standard 1D EAN-13 scanned while keyboard was on Arabic digits
    const ean = mod.parseScannedBarcode('٦٢٢١٠١١٠٠١٢٣٤');
    assert.equal(ean.isGs1, false);
    assert.equal(ean.normalized, '6221011001234');
    assert.ok(ean.lookupCandidates.includes('6221011001234'));
    assert.ok(ean.lookupCandidates.includes('06221011001234'));
  });

  await runTest('createBarcodeBurstDetector captures fast HID Arabic-layout scans and ignores slow human typing', async () => {
    const mod = await import('../src/utils/barcodeScanner.js');
    const scanned = [];
    let fakeNow = 1000;
    const detector = mod.createBarcodeBurstDetector({
      onScan: (code) => scanned.push(code),
      now: () => fakeNow,
      maxInterKeyMs: 55,
      minLength: 4
    });

    // Simulate fast USB scanner sending "6221" while Windows keyboard is Arabic
    const digits = [
      { code: 'Digit6', key: '٦' },
      { code: 'Digit2', key: '٢' },
      { code: 'Digit2', key: '٢' },
      { code: 'Digit1', key: '١' }
    ];
    for (const d of digits) {
      fakeNow += 12;
      detector.feed({ ...d, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
    }
    fakeNow += 12;
    const consumedEnter = detector.feed({ code: 'Enter', key: 'Enter', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
    assert.equal(consumedEnter, true);
    assert.deepEqual(scanned, ['6221']);

    // Simulate slow human typing ("6221" at 180ms per key) — must NOT trigger scanner
    for (const d of digits) {
      fakeNow += 180;
      detector.feed({ ...d, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
    }
    fakeNow += 180;
    const consumedSlow = detector.feed({ code: 'Enter', key: 'Enter', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
    assert.equal(consumedSlow, false);
    assert.deepEqual(scanned, ['6221']);
  });

  await runTest('POSView.jsx wires barcodeScanner (Arabic/English + GS1 2D + global HID burst)', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'POSView.jsx'), 'utf8');
    assert.match(src, /from ['"]\.\.\/utils\/barcodeScanner['"]/);
    assert.match(src, /parseScannedBarcode/);
    assert.match(src, /createBarcodeBurstDetector/);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
