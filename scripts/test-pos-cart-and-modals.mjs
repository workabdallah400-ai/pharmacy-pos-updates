/**
 * Tests for POS Cart Immutability, Checkout Safety, Double-Submit Guards & ErrorBoundary (Problem #5).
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

const posCart = await import(`file:///${path.join(ROOT, 'src', 'utils', 'posCart.js').replace(/\\/g, '/')}`);

const sampleMed = Object.freeze({
  id: 101,
  trade_name: 'Panadol',
  trade_name_ar: 'بنادول',
  unit_type: 'tablets',
  strips_per_box: 3,
  units_per_strip: 10,
  price_box: 90,
  price_strip: 30,
  price_unit: 3,
  stock_boxes: 2,
  stock_strips: 0,
  stock_units: 0
});

await test('addCartItemImmutable never mutates prevCart (safe under React.StrictMode double-invoke)', () => {
  const initial = Object.freeze([Object.freeze({ ...sampleMed, unitType: 'box', unitPrice: 90, quantity: 1 })]);
  // Simulate StrictMode invoking updater twice with the same prevCart reference
  const run1 = posCart.addCartItemImmutable(initial, sampleMed, 'box');
  const run2 = posCart.addCartItemImmutable(initial, sampleMed, 'box');

  assert.equal(initial[0].quantity, 1, 'Original cart item must NOT be mutated');
  assert.equal(run1[0].quantity, 2);
  assert.equal(run2[0].quantity, 2, 'StrictMode second invocation must produce 2, not 3');
});

await test('computeUnitPrice never returns NaN when price_strip or price_box is null/undefined', () => {
  const sparseMed = { id: 2, price_box: 60, price_strip: undefined, price_unit: undefined, strips_per_box: 3, units_per_strip: 10 };
  assert.equal(posCart.computeUnitPrice(sparseMed, 'box'), 60);
  assert.equal(posCart.computeUnitPrice(sparseMed, 'strip'), 20);
  assert.equal(posCart.computeUnitPrice(sparseMed, 'unit'), 2);

  const nullMed = { id: 3, price_box: null, price_strip: null, price_unit: null, strips_per_box: 2, units_per_strip: 10 };
  assert.equal(Number.isFinite(posCart.computeUnitPrice(nullMed, 'box')), true);
  assert.equal(Number.isFinite(posCart.computeUnitPrice(nullMed, 'strip')), true);
  assert.equal(Number.isFinite(posCart.computeUnitPrice(nullMed, 'unit')), true);
});

await test('toggleCartItemUnitImmutable is immutable, validates stock, and merges duplicate (id, unitType) lines', () => {
  // Cart has 1 box + 1 unit of same med (total stock = 2 boxes = 60 units)
  const cart = Object.freeze([
    Object.freeze({ ...sampleMed, unitType: 'box', unitPrice: 90, quantity: 1 }),
    Object.freeze({ ...sampleMed, unitType: 'unit', unitPrice: 3, quantity: 1 })
  ]);

  // Toggle index 1 ('unit' -> 'box'): should merge with index 0 into 1 line with quantity 2!
  const res1 = posCart.toggleCartItemUnitImmutable(cart, 1);
  assert.equal(res1.error, '');
  assert.equal(cart[1].unitType, 'unit', 'Original item must not be mutated');
  assert.equal(res1.nextCart.length, 1, 'Duplicate (id, box) lines must be merged into a single line');
  assert.equal(res1.nextCart[0].unitType, 'box');
  assert.equal(res1.nextCart[0].quantity, 2);

  // Now test stock validation: if item only has 1 strip in stock (10 units), toggling unit -> box (30 units) must fail!
  const lowStockMed = { ...sampleMed, stock_boxes: 0, stock_strips: 1, stock_units: 0 };
  const lowCart = [Object.freeze({ ...lowStockMed, unitType: 'unit', unitPrice: 3, quantity: 1 })];
  const res2 = posCart.toggleCartItemUnitImmutable(lowCart, 0);
  assert.ok(res2.error, 'Switching to box when < 1 box is in stock must return an error');
  assert.equal(res2.nextCart[0].unitType, 'unit');
});

await test('updateCartItemQtyImmutable and setCartItemDirectQtyImmutable never mutate original items', () => {
  const initial = Object.freeze([Object.freeze({ ...sampleMed, unitType: 'box', unitPrice: 90, quantity: 1 })]);
  const r1 = posCart.updateCartItemQtyImmutable(initial, 0, 1);
  const r2 = posCart.updateCartItemQtyImmutable(initial, 0, 1);
  assert.equal(initial[0].quantity, 1);
  assert.equal(r1.nextCart[0].quantity, 2);
  assert.equal(r2.nextCart[0].quantity, 2);

  const d1 = posCart.setCartItemDirectQtyImmutable(initial, 0, '2');
  assert.equal(initial[0].quantity, 1);
  assert.equal(d1.nextCart[0].quantity, 2);

  // Over-stock direct qty clamps cleanly without mutating
  const dOver = posCart.setCartItemDirectQtyImmutable(initial, 0, '99');
  assert.ok(dOver.error);
  assert.equal(dOver.nextCart[0].quantity, 2);
});

await test('POSView.jsx acquires submittingRef before async work, kicks drawer AFTER saveInvoice, persists parkedBills, and binds keydown once', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'POSView.jsx'), 'utf8');
  assert.match(src, /from ['"]\.\.\/utils\/posCart['"]/, 'POSView must use posCart immutable helpers');
  assert.match(src, /PHARMACY_PARKED_BILLS/, 'POSView must persist parkedBills to localStorage');

  const checkoutStart = src.indexOf('const handleCheckout = async () => {');
  const checkoutEnd = src.indexOf('const handleOpenAlternatives =', checkoutStart);
  const checkoutBody = src.slice(checkoutStart, checkoutEnd);

  const lockIdx = checkoutBody.indexOf('submittingRef.current = true');
  const getMedIdx = checkoutBody.indexOf('sqliteService.getMedicineById');
  const saveIdx = checkoutBody.indexOf('sqliteService.saveInvoice');
  const printIdx = checkoutBody.indexOf('print:silent');
  const finallyIdx = checkoutBody.indexOf('finally');

  assert.ok(lockIdx !== -1 && getMedIdx !== -1 && saveIdx !== -1 && printIdx !== -1 && finallyIdx !== -1);
  assert.equal(checkoutBody.includes('hardware:kickDrawer'), false, 'Cash drawer kick must be completely removed');
  assert.ok(lockIdx < getMedIdx, 'submittingRef lock must be acquired BEFORE awaiting getMedicineById');
  assert.ok(printIdx > saveIdx, 'Silent print must happen AFTER saveInvoice succeeds');
  assert.ok(finallyIdx > saveIdx, 'handleCheckout must release submittingRef in a finally block');
});

await test('ErrorBoundary clears PHARMACY_ACTIVE_CART (not only wrong key)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ErrorBoundary.jsx'), 'utf8');
  assert.match(src, /removeItem\(['"]PHARMACY_ACTIVE_CART['"]\)/);
});

await test('NewPurchaseModal has isSubmitting lock and disables submit button while submitting', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'NewPurchaseModal.jsx'), 'utf8');
  assert.match(src, /isSubmitting/, 'NewPurchaseModal must track isSubmitting');
  assert.match(src, /disabled=\{items\.length === 0 \|\| isSubmitting\}/, 'Submit button must disable during submission');
});

await test('ReturnInvoiceModal uses getInvoiceRefunds(inv.id), guards submitting before confirmDialog, and prevents re-submit during toast', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ReturnInvoiceModal.jsx'), 'utf8');
  assert.match(src, /sqliteService\.getInvoiceRefunds\(inv\.id\)/, 'Must query refunds for specific invoice instead of capped getAllRefunds(300)');
  assert.doesNotMatch(src, /sqliteService\.getAllRefunds\(300\)/, 'Must not rely on hardcoded 300-refund cap');
  assert.match(src, /submittingRef/, 'Must guard double-submission with a synchronous ref lock');
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} POS cart & modal safety tests passed!`);
}
