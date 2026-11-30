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
  await runTest('findDuplicateIngredientInCart detects overlapping active ingredients and ignores same medicine or empty generic_name', async () => {
    const { findDuplicateIngredientInCart } = await import('../src/utils/posClinicalAlerts.js');

    const cart = [
      { id: 1, trade_name: 'Panadol Extra', trade_name_ar: 'بنادول إكسترا', generic_name: 'Paracetamol + Caffeine' },
      { id: 2, trade_name: 'Cetal', trade_name_ar: 'سيتال', generic_name: '' }
    ];

    // Different drug, same Paracetamol ingredient -> MUST alert!
    const dup = findDuplicateIngredientInCart(cart, {
      id: 3,
      trade_name: 'Abimol',
      trade_name_ar: 'أبيمول',
      generic_name: 'Paracetamol'
    });
    assert.ok(dup, 'Must detect duplicate active ingredient Paracetamol');
    assert.equal(dup.existingItem.id, 1);
    assert.equal(dup.sharedIngredient, 'paracetamol');

    // Same medicine ID (increasing quantity) -> NOT a duplicate drug warning
    assert.equal(findDuplicateIngredientInCart(cart, cart[0]), null);

    // Empty generic_name -> NEVER falsely matches
    assert.equal(findDuplicateIngredientInCart(cart, { id: 4, generic_name: '' }), null);
  });

  await runTest('evaluateNearExpiryDiscount suggests tiered clearance discounts for <= 90 days expiry', async () => {
    const { evaluateNearExpiryDiscount } = await import('../src/utils/posClinicalAlerts.js');
    const now = new Date('2026-11-30T10:00:00Z');

    // 20 days left -> 20% discount
    const urgent = evaluateNearExpiryDiscount('2026-12-20', now);
    assert.equal(urgent.isNearExpiry, true);
    assert.equal(urgent.suggestedDiscountPct, 20);

    // 50 days left -> 15% discount
    const medium = evaluateNearExpiryDiscount('2027-01-19', now);
    assert.equal(medium.isNearExpiry, true);
    assert.equal(medium.suggestedDiscountPct, 15);

    // 80 days left -> 10% discount
    const mild = evaluateNearExpiryDiscount('2027-02-18', now);
    assert.equal(mild.isNearExpiry, true);
    assert.equal(mild.suggestedDiscountPct, 10);

    // 200 days left -> no near-expiry discount
    const fresh = evaluateNearExpiryDiscount('2027-06-20', now);
    assert.equal(fresh.isNearExpiry, false);
    assert.equal(fresh.suggestedDiscountPct, 0);
  });

  await runTest('POSView.jsx and ExpiryView.jsx integrate duplicate ingredient alert and near-expiry discount suggestion', () => {
    const posSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'POSView.jsx'), 'utf8');
    const expSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ExpiryView.jsx'), 'utf8');

    assert.match(posSrc, /findDuplicateIngredientInCart/, 'POSView must check duplicate active ingredients');
    assert.match(posSrc, /evaluateNearExpiryDiscount/, 'POSView must check near-expiry discount suggestion');
    assert.match(expSrc, /evaluateNearExpiryDiscount/, 'ExpiryView must show near-expiry discount suggestion');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
