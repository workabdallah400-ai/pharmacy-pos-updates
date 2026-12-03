/**
 * Integration tests for Financial Integrity & SQL Injection Safety (Problem #3):
 * 1. Mixed payment ('مختلط') records paid_card into shifts.visa_sales so payment methods sum to total_sales.
 * 2. Cross-shift cash refund deducts expected_cash accurately (does not clamp cash_sales at 0).
 * 3. Refund ignores foreign/closed shift_id and blocks duplicate-item double-restocking in one request.
 * 4. getShiftFullAudit() does not double-subtract refunds when expected_cash is 0.
 * 5. closeShift() uses authoritative DB shift totals (cannot be spoofed by caller) and rejects SQL injection in shiftId.
 * 6. updateUser() / deleteUser() reject SQL injection payloads in `id`.
 * 7. savePurchase() uses parameterized SQL, links newly created medicines to purchase_items, and handles 2+ new medicines without PK collision.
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

function insertShift(svc, id, { openingCash = 500, status = 'OPEN', cashSales = 0, totalSales = 0 } = {}) {
  svc.db.run(
    `INSERT INTO shifts (id, shift_number, cashier_name, opened_at, opening_cash, cash_sales, visa_sales, instapay_sales, credit_sales, total_sales, debt_collections, petty_expenses, expected_cash, status)
     VALUES (?, 1, 'Cashier', ?, ?, ?, 0, 0, 0, ?, 0, 0, ?, ?)`,
    [id, new Date().toISOString(), openingCash, cashSales, totalSales, openingCash + cashSales, status]
  );
}

function insertMed(svc, id, { priceBox = 100, stockBoxes = 10 } = {}) {
  svc.db.run(
    `INSERT INTO medicines (id, barcode, trade_name, trade_name_ar, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, expiry)
     VALUES (?, ?, ?, ?, ?, ?, ?, 2, 10, ?, 0, 0, '2028-12-31')`,
    [id, `62200000${id}`, `Med${id}`, `دواء ${id}`, priceBox, priceBox / 2, priceBox / 20, stockBoxes]
  );
}

await test('Mixed payment records paid_card into shifts.visa_sales so shift totals balance', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-MIX-1', { openingCash: 500 });
  insertMed(svc, 101, { priceBox: 150, stockBoxes: 5 });

  // Customer pays 50 cash + 60 card + 40 credit = 150 EGP
  svc.db.run(
    `INSERT INTO customers (id, name, phone, balance, credit_limit) VALUES (1, 'أحمد', '01012345678', 0, 1000)`
  );

  await svc.saveInvoice({
    id: 'INV-MIX-1',
    payment_method: 'مختلط',
    customer_name: 'أحمد',
    customer_phone: '01012345678',
    total_retail: 150,
    subtotal: 150,
    discount: 0,
    paid_cash: 50,
    paid_card: 60,
    paid_credit: 40,
    items: [
      { medicine_id: 101, trade_name: 'Med101', unitType: 'box', quantity: 1, unit_price: 150, total_price: 150 }
    ]
  });

  const shift = svc._formatRows(svc.db.exec("SELECT * FROM shifts WHERE id = 'SH-MIX-1'"))[0];
  assert.equal(shift.cash_sales, 50);
  assert.equal(shift.visa_sales, 60, 'paid_card must be added to shifts.visa_sales');
  assert.equal(shift.credit_sales, 40);
  assert.equal(shift.total_sales, 150);
  assert.equal(shift.cash_sales + shift.visa_sales + shift.instapay_sales + shift.credit_sales, shift.total_sales);
  assert.equal(shift.expected_cash, 550);
});

await test('Cross-shift cash refund deducts expected_cash accurately instead of clamping cash_sales to 0', async () => {
  const svc = await createFreshSqliteService();

  // Yesterday's closed shift had a 100 EGP cash invoice
  insertShift(svc, 'SH-OLD', { openingCash: 500, status: 'CLOSED', cashSales: 100, totalSales: 100 });
  insertMed(svc, 201, { priceBox: 100, stockBoxes: 5 });
  svc.db.run(
    `INSERT INTO invoices (id, shift_id, cashier_name, date_time, payment_method, total_retail, total_cost, total_profit, items_count, status, paid_cash)
     VALUES ('INV-OLD-1', 'SH-OLD', 'Cashier', ?, 'كاش', 100, 75, 25, 1, 'COMPLETED', 100)`,
    [new Date(Date.now() - 3600_000).toISOString()]
  );
  svc.db.run(
    `INSERT INTO invoice_items (invoice_id, medicine_id, trade_name, trade_name_ar, is_strip, unit_type, quantity, unit_price, total_price, unit_cost, profit)
     VALUES ('INV-OLD-1', 201, 'Med201', 'دواء 201', 0, 'box', 1, 100, 100, 75, 25)`
  );

  // Today's new open shift: opening cash = 500, 0 cash sales so far
  insertShift(svc, 'SH-NEW', { openingCash: 500, status: 'OPEN', cashSales: 0, totalSales: 0 });

  // Refund yesterday's 100 EGP cash invoice out of today's drawer (caller also tries passing SH-OLD!)
  await svc.refundInvoice({
    invoice_id: 'INV-OLD-1',
    shift_id: 'SH-OLD', // must be ignored in favor of active OPEN shift SH-NEW
    refund_amount: 100,
    reason: 'مرتجع وردية سابقة',
    items: [{ medicine_id: 201, unit_type: 'box', quantity: 1 }]
  });

  const oldShift = svc._formatRows(svc.db.exec("SELECT cash_sales, expected_cash FROM shifts WHERE id = 'SH-OLD'"))[0];
  const newShift = svc._formatRows(svc.db.exec("SELECT cash_sales, expected_cash FROM shifts WHERE id = 'SH-NEW'"))[0];

  assert.equal(oldShift.cash_sales, 100, 'Closed shift SH-OLD must NEVER be mutated by a refund');
  assert.equal(newShift.cash_sales, -100, 'Net cash_sales on SH-NEW must reflect -100 payout');
  assert.equal(newShift.expected_cash, 400, 'Drawer expected_cash must drop from 500 to 400 EGP');
});

await test('Refund prevents duplicate-item double restock in a single payload', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-DUP-1', { openingCash: 500 });
  insertMed(svc, 301, { priceBox: 50, stockBoxes: 10 });

  await svc.saveInvoice({
    id: 'INV-DUP-1',
    payment_method: 'كاش',
    total_retail: 50,
    subtotal: 50,
    discount: 0,
    items: [{ medicine_id: 301, trade_name: 'Med301', unitType: 'box', quantity: 1, unit_price: 50, total_price: 50 }]
  });
  // Stock is now 9 boxes. Try refunding the SAME 1 box twice in one items array!
  await assert.rejects(
    () => svc.refundInvoice({
      invoice_id: 'INV-DUP-1',
      refund_amount: 50,
      items: [
        { medicine_id: 301, unit_type: 'box', quantity: 1 },
        { medicine_id: 301, unit_type: 'box', quantity: 1 }
      ]
    }),
    /تتجاوز الكمية المتبقية/
  );

  // Stock must still be 9 (rolled back / rejected)
  const med = svc._formatRows(svc.db.exec('SELECT stock_boxes FROM medicines WHERE id = 301'))[0];
  assert.equal(med.stock_boxes, 9);
});

await test('getShiftFullAudit returns exact 0 expected_cash without double-subtracting refunds', async () => {
  const svc = await createFreshSqliteService();
  // Shift opens with 100 EGP, refunds 100 EGP cash => expected_cash is 0
  insertShift(svc, 'SH-ZERO', { openingCash: 100, status: 'OPEN', cashSales: 0, totalSales: 0 });
  svc.db.run("UPDATE shifts SET cash_sales = -100, expected_cash = 0 WHERE id = 'SH-ZERO'");
  svc.db.run(
    `INSERT INTO sale_refunds (id, invoice_id, shift_id, cashier_name, date_time, refund_amount, reason, items_json)
     VALUES ('REF-Z1', 'INV-Z1', 'SH-ZERO', 'Cashier', ?, 100, 'test', '[]')`,
    [new Date().toISOString()]
  );

  const audit = await svc.getShiftFullAudit('SH-ZERO');
  assert.equal(audit.summary.expected_cash, 0, 'expected_cash of 0 must not be replaced by double-deducted fallback (-100)');
});

await test('closeShift uses authoritative DB shift totals and resists SQL injection', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-CLOSE-1', { openingCash: 500, cashSales: 200, totalSales: 200, status: 'OPEN' });
  insertShift(svc, 'SH-OTHER-OPEN', { openingCash: 300, cashSales: 50, totalSales: 50, status: 'OPEN' });

  // Caller tries to spoof cash_sales = 0 to hide 200 EGP in pocket!
  const closed = await svc.closeShift({ id: 'SH-CLOSE-1', cash_sales: 0, opening_cash: 0, actual_cash: 700 });
  assert.equal(closed.expected_cash, 700, 'closeShift must compute expected_cash from DB (500 + 200 = 700), not spoofed caller values');
  assert.equal(closed.discrepancy, 0);

  // Other open shift must NOT be clobbered by `OR status = 'OPEN'`
  const other = svc._formatRows(svc.db.exec("SELECT status FROM shifts WHERE id = 'SH-OTHER-OPEN'"))[0];
  assert.equal(other.status, 'OPEN', 'Closing SH-CLOSE-1 must not close unrelated shifts');

  // SQL injection payload in shiftId must not touch other rows
  await assert.rejects(
    () => svc.closeShift("nonexistent' OR '1'='1", 0),
    /غير موجودة|مغلقة/
  );
  const otherAfter = svc._formatRows(svc.db.exec("SELECT status FROM shifts WHERE id = 'SH-OTHER-OPEN'"))[0];
  assert.equal(otherAfter.status, 'OPEN', 'SQL injection in closeShift must not alter shifts table');
});

await test('updateUser and deleteUser reject SQL injection payloads in id', async () => {
  const svc = await createFreshSqliteService();
  svc.db.run(
    `INSERT INTO app_users (id, username, full_name, password_hash, role, is_active, is_owner)
     VALUES (1, 'owner', 'Owner', 'hash', 'admin', 1, 1),
            (2, 'cashier1', 'Cashier One', 'hash', 'cashier', 1, 0)`
  );

  const upd = await svc.updateUser({ id: '2 OR 1=1', full_name: 'Hacked' });
  assert.equal(upd.success, false, 'updateUser must reject non-integer SQLi id');

  const del = await svc.deleteUser('2 OR 1=1');
  assert.equal(del.success, false, 'deleteUser must reject non-integer SQLi id');

  const users = svc._formatRows(svc.db.exec('SELECT id, full_name FROM app_users ORDER BY id'));
  assert.equal(users.length, 2, 'No users should be deleted by SQLi payload');
  assert.equal(users[0].full_name, 'Owner', 'Owner must not be modified by SQLi payload');
});

await test('savePurchase links newly created medicines to purchase_items and creates 2+ new medicines without PK collision', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-PUR-1', { openingCash: 500 });
  svc.db.run(`INSERT INTO suppliers (id, name, phone, balance) VALUES (5, 'المتحدة', '01000000000', 100)`);

  await svc.savePurchase({
    id: 'PUR-NEW-1',
    supplier_id: 5,
    supplier_name: 'المتحدة',
    supplier_invoice_no: 'SUP-99',
    payment_method: 'آجل',
    total_retail: 300,
    total_discount: 60,
    net_total: 240,
    items: [
      {
        medicine_id: null,
        trade_name: 'NewMedA',
        trade_name_ar: 'دواء جديد أ',
        barcode: '6229990000001',
        quantity: 2,
        bonus: 0,
        price_box: 100,
        discount_pct: 20,
        net_box_price: 80,
        total_net: 160,
        batch_no: 'BN-1',
        expiry: '2028-05-31'
      },
      {
        medicine_id: null,
        trade_name: 'NewMedB',
        trade_name_ar: 'دواء جديد ب',
        barcode: '6229990000002',
        quantity: 1,
        bonus: 0,
        price_box: 100,
        discount_pct: 20,
        net_box_price: 80,
        total_net: 80,
        batch_no: 'BN-2',
        expiry: '2028-06-30'
      }
    ]
  });

  const pItems = svc._formatRows(svc.db.exec("SELECT medicine_id, trade_name FROM purchase_items WHERE purchase_id = 'PUR-NEW-1' ORDER BY id"));
  assert.equal(pItems.length, 2);
  assert.ok(pItems[0].medicine_id > 0, 'purchase_items[0].medicine_id must link to created medicine');
  assert.ok(pItems[1].medicine_id > 0, 'purchase_items[1].medicine_id must link to created medicine');
  assert.notEqual(pItems[0].medicine_id, pItems[1].medicine_id, 'Two new medicines must have distinct IDs');

  const sup = svc._formatRows(svc.db.exec('SELECT balance FROM suppliers WHERE id = 5'))[0];
  assert.equal(sup.balance, 340, 'Supplier credit balance must increase from 100 to 340');
});

await test('saveInvoice recomputes total_retail, total_cost, total_profit even if tampered totals are passed', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-INV-RECOMP', { openingCash: 100 });
  insertMed(svc, 10, { priceBox: 100, stockBoxes: 10 });

  await svc.saveInvoice({
    id: 'INV-TAMPER-1',
    shift_id: 'SH-INV-RECOMP',
    payment_method: 'كاش',
    subtotal: 1,
    discount: 10,
    total_retail: 1,
    total_cost: 0,
    total_profit: 9999,
    items: [
      {
        medicine_id: 10,
        trade_name: 'Augmentin',
        trade_name_ar: 'أوجمنتين',
        quantity: 2,
        is_strip: false,
        unit_price: 100,
        cost_price: 70
      }
    ]
  });

  const inv = svc._formatRows(svc.db.exec("SELECT discount, total_retail, total_cost, total_profit FROM invoices WHERE id = 'INV-TAMPER-1'"))[0];
  assert.equal(inv.discount, 10);
  assert.equal(inv.total_retail, 190, 'total_retail must be recomputed as 200 - 10 = 190');
  assert.equal(inv.total_cost, 150, 'total_cost must be recomputed from DB medicine/batch cost (2 * 75 = 150)');
  assert.equal(inv.total_profit, 40, 'total_profit must be recomputed as 190 - 150 = 40');
});

await test('savePurchase recomputes net_total from line items even if tampered net_total is passed', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-PUR-RECOMP', { openingCash: 500 });
  svc.db.run(`INSERT INTO suppliers (id, name, phone, balance) VALUES (6, 'ابن سينا', '01000000001', 0)`);

  await svc.savePurchase({
    id: 'PUR-TAMPER-1',
    supplier_id: 6,
    supplier_name: 'ابن سينا',
    supplier_invoice_no: 'SUP-77',
    payment_method: 'آجل',
    total_retail: 9999,
    total_discount: 9999,
    net_total: 1,
    items: [
      {
        medicine_id: null,
        trade_name: 'TamperMed',
        trade_name_ar: 'دواء',
        barcode: '6229990000099',
        quantity: 3,
        bonus: 0,
        price_box: 100,
        discount_pct: 20,
        net_box_price: 80,
        total_net: 1,
        batch_no: 'BN-T1',
        expiry: '2028-08-31'
      }
    ]
  });

  const pur = svc._formatRows(svc.db.exec("SELECT net_total FROM purchases WHERE id = 'PUR-TAMPER-1'"))[0];
  assert.equal(pur.net_total, 240, 'net_total must be recomputed as 3 * 80 = 240');
  const sup = svc._formatRows(svc.db.exec('SELECT balance FROM suppliers WHERE id = 6'))[0];
  assert.equal(sup.balance, 240, 'supplier balance must reflect recomputed net_total (240)');
});

await test('refundInvoice rejects tampered refund_amount', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-REF-TAMPER', { openingCash: 100 });
  insertMed(svc, 11, { priceBox: 50, stockBoxes: 10 });

  await svc.saveInvoice({
    id: 'INV-REF-1',
    shift_id: 'SH-REF-TAMPER',
    payment_method: 'كاش',
    discount: 0,
    items: [
      {
        medicine_id: 11,
        trade_name: 'Panadol',
        trade_name_ar: 'بانادول',
        quantity: 2,
        is_strip: false,
        unit_price: 50,
        cost_price: 35
      }
    ]
  });

  await assert.rejects(
    () => svc.refundInvoice({
      invoice_id: 'INV-REF-1',
      shift_id: 'SH-REF-TAMPER',
      refund_amount: 999,
      reason: 'tamper test',
      items: [{ medicine_id: 11, quantity: 1, is_strip: false, unit_price: 50 }]
    }),
    /مبلغ المرتجع|refund/i
  );
});

await test('closeShift rejects null/empty/negative actual_cash and openShift rejects opening a second shift while one is OPEN', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-GUARD-1', { openingCash: 200, cashSales: 0, totalSales: 0, status: 'OPEN' });

  await assert.rejects(() => svc.closeShift({ id: 'SH-GUARD-1', actual_cash: null }), /النقدية|الفعلية|actual/i);
  await assert.rejects(() => svc.closeShift({ id: 'SH-GUARD-1', actual_cash: '' }), /النقدية|الفعلية|actual/i);
  await assert.rejects(() => svc.closeShift({ id: 'SH-GUARD-1', actual_cash: -10 }), /النقدية|الفعلية|actual/i);

  await assert.rejects(
    () => svc.openShift({ cashier_name: 'Second Cashier', opening_cash: 100 }),
    /مفتوحة|OPEN/i
  );
});

await test('JSON Backup Round-Trip: exportAllData -> importAllData preserves owner login & license while restoring business data', async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const svc1 = await createFreshSqliteService();
  insertMed(svc1, 501, { priceBox: 120, stockBoxes: 8 });
  const exported = await svc1.exportAllData();
  assert.equal(exported.app_users, undefined, 'exportAllData must exclude app_users');
  assert.equal(exported.system_license, undefined, 'exportAllData must exclude system_license');

  const svc2 = await createFreshSqliteService();
  const ownerHash = await hashPassword('Owner@1234');
  svc2.db.run(
    `INSERT INTO app_users (id, username, password_hash, full_name, role, is_active, is_owner, permissions)
     VALUES (1, 'owner_keep', ?, 'Owner Keep', 'admin', 1, 1, '{}')`,
    [ownerHash]
  );
  svc2.db.run(
    `INSERT INTO system_license (id, machine_id, license_status, license_key)
     VALUES (1, 'EGYP-KEEP-1111-2222', 'LIFETIME', 'LIC2.KEEP.TOKEN')`
  );

  await svc2.importAllData(exported);

  const loginRes = await svc2.loginUser('owner_keep', 'Owner@1234');
  assert.equal(loginRes.success, true, 'Owner login must still work after JSON restore');
  const licRows = svc2._formatRows(svc2.db.exec('SELECT machine_id, license_key FROM system_license'));
  assert.equal(licRows.length, 1);
  assert.equal(licRows[0].machine_id, 'EGYP-KEEP-1111-2222', 'License must remain intact after JSON restore');
  const medRows = svc2._formatRows(svc2.db.exec('SELECT trade_name, stock_boxes FROM medicines WHERE id = 501'));
  assert.equal(medRows.length, 1);
  assert.equal(medRows[0].stock_boxes, 8, 'Business data (medicines) must be restored');
});

await test('S5/S6: default cashier (canCloseShift=true, canManageCash=false) is blocked from recordExpense & collectCustomerPayment', async () => {
  const svc = await createFreshSqliteService();
  insertShift(svc, 'SH-CASH-RBAC', { openingCash: 300 });
  svc.db.run(`INSERT INTO customers (id, name, phone, balance, credit_limit) VALUES (9, 'عميل دين', '0109', 200, 500)`);
  svc.setCurrentUser({
    id: 12,
    username: 'cashier_def',
    full_name: 'Default Cashier',
    role: 'cashier',
    is_owner: 0,
    permissions: { canCloseShift: true, canManageCash: false }
  });

  await assert.rejects(
    () => svc.recordExpense(50, 'قهوة', 'SH-CASH-RBAC', 'Default Cashier'),
    /canManageCash|الصلاحية/i
  );
  await assert.rejects(
    () => svc.collectCustomerPayment(9, 100, { paymentMethod: 'كاش' }),
    /canManageCash|الصلاحية/i
  );
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} financial & SQL safety tests passed!`);
}
