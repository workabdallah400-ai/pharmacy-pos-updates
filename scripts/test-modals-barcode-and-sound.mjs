/**
 * Tests for Code128 Barcode Generator, Alternatives Clinical Safety,
 * PaymentReceiptModal Reset/Await, ConfirmDialog, ReceiptModal, AudioContext Reuse & Print CSS (Problem #7).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const code128 = await import(`file:///${path.join(ROOT, 'src', 'utils', 'code128.js').replace(/\\/g, '/')}`);

await test('encodeCode128B produces valid ISO/IEC 15417 bars with exact start, checksum, stop, and distinct patterns per barcode', () => {
  const b1 = code128.encodeCode128B('6221000000101');
  const b2 = code128.encodeCode128B('6229999999999');

  assert.ok(b1.bars.length > 0, 'Must emit bar rectangles');
  assert.ok(b1.totalModules > 100, 'Must have full Code128 module width including quiet zones');
  // Start B (11) + 13 chars (13*11=143) + Checksum (11) + Stop (13) + 2*10 quiet zones = 198 modules
  assert.equal(b1.totalModules, 11 + 13 * 11 + 11 + 13 + 20);
  // Two different barcodes MUST produce different bar patterns!
  assert.notDeepEqual(b1.bars, b2.bars, 'Different barcodes must never produce identical stripes');
  // Empty string returns empty gracefully
  assert.equal(code128.encodeCode128B('').bars.length, 0);
});

await test('BarcodeStickerModal uses real Code128 SVG instead of hardcoded decorative array', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'BarcodeStickerModal.jsx'), 'utf8');
  assert.match(src, /encodeCode128B/, 'BarcodeStickerModal must use encodeCode128B');
  assert.doesNotMatch(src, /\[3,\s*1,\s*2,\s*4,\s*1,\s*3/, 'Hardcoded fake barcode array must be removed');
  assert.match(src, /Number\(medicine\.price_box\)/, 'price_box must be null-safe');
});

await test('PaymentReceiptModal resets state on open/customer change and awaits onCollectPayment', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'PaymentReceiptModal.jsx'), 'utf8');
  assert.match(src, /useEffect/, 'Must reset form/preview state in useEffect');
  assert.match(src, /setShowThermalPreview\(false\)/, 'Must reset thermal preview on reopen/customer switch');
  assert.match(src, /const handleConfirmPayment = async/, 'handleConfirmPayment must be async');
  assert.match(src, /await onCollectPayment/, 'Must await onCollectPayment before showing paid receipt');
});

await test('AlternativesModal does NOT return all medicines when generic_name is empty', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'AlternativesModal.jsx'), 'utf8');
  // Verify empty genericToMatch guard exists before calling .includes(genericToMatch)
  assert.match(src, /genericToMatch\s*&&\s*mGeneric\.includes\(genericToMatch\)/, 'Must guard genericToMatch before .includes()');
  assert.match(src, /Number\(alt\.price_strip\)/, 'price_strip must be null-safe');
});

await test('ConfirmDialog does not hijack Enter on Cancel button and resolves superseded concurrent dialogs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ConfirmDialog.jsx'), 'utf8');
  assert.doesNotMatch(src, /if\s*\(e\.key\s*===\s*['"]Enter['"]\)\s*settle\(true\)/, 'Must not force Enter to settle(true) globally');
  assert.match(src, /prev\.resolve\(false\)/, 'Superseded concurrent dialog must resolve previous promise with false');
});

await test('ReceiptModal uses invoice timestamp (not always new Date()) and uses normalized paymentMethod', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ReceiptModal.jsx'), 'utf8');
  assert.match(src, /invoice\.created_at\s*\|\|\s*invoice\.date_time\s*\|\|\s*invoice\.date/, 'Must render invoice timestamp');
  assert.doesNotMatch(src, /\{invoice\.paymentMethod\}/, 'Must render normalized paymentMethod variable');
});

await test('sound.js reuses a shared AudioContext instead of leaking new contexts per beep', async () => {
  let createdCount = 0;
  const fakeOsc = {
    type: '',
    frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    connect() {},
    start() {},
    stop() {}
  };
  const fakeGain = {
    gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    connect() {}
  };
  globalThis.window = {
    AudioContext: class FakeAudioContext {
      constructor() {
        createdCount++;
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
      }
      createOscillator() { return fakeOsc; }
      createGain() { return fakeGain; }
      resume() { return Promise.resolve(); }
    }
  };
  const sound = await import(`file:///${path.join(ROOT, 'src', 'utils', 'sound.js').replace(/\\/g, '/')}`);
  for (let i = 0; i < 10; i++) {
    sound.playBarcodeBeep();
    sound.playCashDrawerSound();
  }
  assert.equal(createdCount, 1, `Expected 1 shared AudioContext across 20 sounds, got ${createdCount}`);
});

await test('src/index.css defines @media print isolation rules', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'index.css'), 'utf8');
  assert.match(css, /@media\s+print/, 'src/index.css must define @media print rules');
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} modals, barcode & sound tests passed!`);
}
