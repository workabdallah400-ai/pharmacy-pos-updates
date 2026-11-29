/**
 * Integration tests for FEFO batch deduction on partial (strip/unit) sales (Problem #2).
 */
import assert from 'node:assert/strict';
import { createFreshSqliteService } from './test-helpers/load-sqlite-service.mjs';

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

async function setupShift(svc, id = 'SH-FEFO-1') {
  svc.db.run(
    `INSERT INTO shifts (id, shift_number, cashier_name, opened_at, opening_cash, expected_cash, status)
     VALUES (?, 1, 'Test Cashier', ?, 500, 500, 'OPEN')`,
    [id, new Date().toISOString()]
  );
  return id;
}

await test('Selling strips one-by-one progressively depletes a purchase batch until 0', async () => {
  const svc = await createFreshSqliteService();
  await setupShift(svc);

  // Medicine: 3 strips/box, 10 tablets/strip => 30 units/box; 2 boxes in stock (60 units)
  svc.db.run(
    `INSERT INTO medicines (id, barcode, trade_name, trade_name_ar, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, expiry)
     VALUES (101, '6220000000101', 'Panadol', 'بنادول', 90, 30, 3, 3, 10, 2, 0, 0, '2027-06-30')`
  );
  // Purchase batch: 2 boxes, cost 60/box (2 EGP/tablet)
  svc.db.run(
    `INSERT INTO purchase_items (id, purchase_id, medicine_id, trade_name, trade_name_ar, quantity, bonus, price_box, net_box_price, total_net, unit_net_cost, batch_no, expiry)
     VALUES (1, 'PUR-1', 101, 'Panadol', 'بنادول', 2, 0, 90, 60, 120, 60, 'B-01', '2027-06-30')`
  );

  // Sell 1 strip (10 units) 6 times => exactly 2 boxes total
  for (let i = 1; i <= 6; i++) {
    await svc.saveInvoice({
      id: `INV-STRIP-${i}`,
      payment_method: 'كاش',
      total_retail: 30,
      subtotal: 30,
      discount: 0,
      items: [
        {
          medicine_id: 101,
          trade_name: 'Panadol',
          trade_name_ar: 'بنادول',
          unitType: 'strip',
          is_strip: 1,
          quantity: 1,
          unit_price: 30,
          total_price: 30
        }
      ]
    });

    const med = svc._formatRows(svc.db.exec('SELECT stock_boxes, stock_strips, stock_units FROM medicines WHERE id = 101'))[0];
    const batch = svc._formatRows(svc.db.exec('SELECT quantity, bonus, remainder_units FROM purchase_items WHERE id = 1'))[0];

    const expectedUnitsLeft = 60 - i * 10;
    const expectedBoxes = Math.floor(expectedUnitsLeft / 30);
    const expectedRemUnits = expectedUnitsLeft % 30;
    const actualBatchUnits = (Number(batch.quantity) + Number(batch.bonus)) * 30 + (Number(batch.remainder_units) || 0);

    assert.equal(med.stock_boxes, expectedBoxes, `After sale #${i}: medicine boxes mismatch`);
    assert.equal(actualBatchUnits, expectedUnitsLeft, `After sale #${i}: batch units should be ${expectedUnitsLeft}, got ${actualBatchUnits}`);
    assert.equal(Number(batch.quantity), expectedBoxes, `After sale #${i}: batch whole boxes mismatch`);
    assert.equal(Number(batch.bonus), 0, `After sale #${i}: bonus must not be abused as fake remainder box`);
    assert.equal(Number(batch.remainder_units) || 0, expectedRemUnits, `After sale #${i}: remainder_units mismatch`);
  }

  // After all 6 strips are sold, batch must NOT appear in active expiry batches
  const expiryBatches = await svc.getExpiryBatches();
  const activeFor101 = expiryBatches.filter((b) => Number(b.medicine_id) === 101);
  assert.equal(activeFor101.length, 0, 'Depleted batch must not remain in getExpiryBatches()');
});

await test('Multi-batch FEFO spills over to second batch with exact cost & updates medicines.expiry', async () => {
  const svc = await createFreshSqliteService();
  await setupShift(svc);

  // 3 strips/box, 10 units/strip => 30 units/box; total 3 boxes (1 in Batch A + 2 in Batch B)
  svc.db.run(
    `INSERT INTO medicines (id, barcode, trade_name, trade_name_ar, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, expiry)
     VALUES (202, '6220000000202', 'Augmentin', 'أوجمنتين', 120, 40, 4, 3, 10, 3, 0, 0, '2026-12-31')`
  );
  // Batch A (earlier expiry): 1 box @ 60 EGP (2 EGP/unit)
  svc.db.run(
    `INSERT INTO purchase_items (id, purchase_id, medicine_id, trade_name, trade_name_ar, quantity, bonus, price_box, net_box_price, total_net, unit_net_cost, batch_no, expiry)
     VALUES (10, 'PUR-A', 202, 'Augmentin', 'أوجمنتين', 1, 0, 120, 60, 60, 60, 'BA', '2026-12-31')`
  );
  // Batch B (later expiry): 2 boxes @ 90 EGP (3 EGP/unit)
  svc.db.run(
    `INSERT INTO purchase_items (id, purchase_id, medicine_id, trade_name, trade_name_ar, quantity, bonus, price_box, net_box_price, total_net, unit_net_cost, batch_no, expiry)
     VALUES (11, 'PUR-B', 202, 'Augmentin', 'أوجمنتين', 2, 0, 120, 90, 180, 90, 'BB', '2028-06-30')`
  );

  // Sale 1: 2 strips (20 units) => all from Batch A => cost = 20 * 2 = 40 EGP
  await svc.saveInvoice({
    id: 'INV-MULTI-1',
    payment_method: 'كاش',
    total_retail: 80,
    subtotal: 80,
    discount: 0,
    items: [
      { medicine_id: 202, trade_name: 'Augmentin', unitType: 'strip', is_strip: 1, quantity: 2, unit_price: 40, total_price: 80 }
    ]
  });

  const inv1 = svc._formatRows(svc.db.exec("SELECT total_cost FROM invoices WHERE id = 'INV-MULTI-1'"))[0];
  assert.equal(inv1.total_cost, 40, 'Sale 1 cost should be 40 EGP (from Batch A)');

  // Batch A should now have 0 boxes and 10 remainder units, and STILL appear in getExpiryBatches with 1 strip
  const expiryAfter1 = (await svc.getExpiryBatches()).filter((b) => Number(b.medicine_id) === 202);
  const batchAView = expiryAfter1.find((b) => b.batch_no === 'BA');
  assert.ok(batchAView, 'Partial Batch A (1 strip left) must still appear in getExpiryBatches');
  assert.equal(batchAView.quantity_boxes, 0);
  assert.equal(batchAView.quantity_strips, 1);

  // Sale 2: 2 strips (20 units) => last 10 units from Batch A (20 EGP) + 10 units from Batch B (30 EGP) = 50 EGP
  await svc.saveInvoice({
    id: 'INV-MULTI-2',
    payment_method: 'كاش',
    total_retail: 80,
    subtotal: 80,
    discount: 0,
    items: [
      { medicine_id: 202, trade_name: 'Augmentin', unitType: 'strip', is_strip: 1, quantity: 2, unit_price: 40, total_price: 80 }
    ]
  });

  const inv2 = svc._formatRows(svc.db.exec("SELECT total_cost FROM invoices WHERE id = 'INV-MULTI-2'"))[0];
  assert.equal(inv2.total_cost, 50, 'Sale 2 cost should be 50 EGP (10 units @2 from A + 10 units @3 from B)');

  const batchA = svc._formatRows(svc.db.exec('SELECT quantity, bonus, remainder_units FROM purchase_items WHERE id = 10'))[0];
  const batchB = svc._formatRows(svc.db.exec('SELECT quantity, bonus, remainder_units FROM purchase_items WHERE id = 11'))[0];
  const med = svc._formatRows(svc.db.exec('SELECT expiry FROM medicines WHERE id = 202'))[0];

  assert.deepEqual(batchA, { quantity: 0, bonus: 0, remainder_units: 0 }, 'Batch A must be fully depleted');
  assert.deepEqual(batchB, { quantity: 1, bonus: 0, remainder_units: 20 }, 'Batch B must have 1 box + 20 units remaining');
  assert.equal(med.expiry, '2028-06-30', 'medicines.expiry must advance to Batch B expiry');
});

await test('Consistent units_per_strip default (1) when NULL/0 in saveInvoice', async () => {
  const svc = await createFreshSqliteService();
  await setupShift(svc);

  // Ampoule box: 5 ampoules/box, units_per_strip is NULL
  svc.db.run(
    `INSERT INTO medicines (id, barcode, trade_name, trade_name_ar, unit_type, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, expiry)
     VALUES (303, '6220000000303', 'Voltaren Amp', 'فولتارين أمبول', 'ampoules', 50, 0, 10, 5, NULL, 2, 0, 0, '2028-01-01')`
  );
  svc.db.run(
    `INSERT INTO purchase_items (id, purchase_id, medicine_id, trade_name, trade_name_ar, quantity, bonus, price_box, net_box_price, total_net, unit_net_cost, batch_no, expiry)
     VALUES (20, 'PUR-V', 303, 'Voltaren Amp', 'فولتارين أمبول', 2, 0, 50, 35, 70, 35, 'BV', '2028-01-01')`
  );

  // Sell 2 single units (ampoules)
  await svc.saveInvoice({
    id: 'INV-AMP-1',
    payment_method: 'كاش',
    total_retail: 20,
    subtotal: 20,
    discount: 0,
    items: [
      { medicine_id: 303, trade_name: 'Voltaren Amp', unitType: 'unit', is_strip: 1, quantity: 2, unit_price: 10, total_price: 20 }
    ]
  });

  // With ups = 1 and spb = 5 => perBoxUnits = 5. Starting 10 units - 2 = 8 units => 1 box, 3 strips/units remaining
  const med = svc._formatRows(svc.db.exec('SELECT stock_boxes, stock_strips, stock_units FROM medicines WHERE id = 303'))[0];
  const batch = svc._formatRows(svc.db.exec('SELECT quantity, bonus, remainder_units FROM purchase_items WHERE id = 20'))[0];
  const inv = svc._formatRows(svc.db.exec("SELECT total_cost FROM invoices WHERE id = 'INV-AMP-1'"))[0];

  assert.equal(med.stock_boxes, 1);
  assert.equal(med.stock_strips, 3);
  assert.equal(med.stock_units, 0);
  assert.equal(batch.quantity, 1);
  assert.equal(batch.remainder_units, 3);
  assert.equal(inv.total_cost, 14, '2 of 5 ampoules at 35 EGP/box should cost 14 EGP');
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} FEFO deduction tests passed!`);
}
