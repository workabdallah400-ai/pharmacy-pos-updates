import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFreshSqliteService } from './test-helpers/load-sqlite-service.mjs';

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
  await runTest('sqliteService.getMedicinesForStockTake & saveStockTake support 3rd tier (stock_units & units_per_strip)', async () => {
    const svc = await createFreshSqliteService();
    svc.db.run(`
      INSERT INTO medicines (id, trade_name, trade_name_ar, barcode, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units)
      VALUES (101, 'Amrizole 500', 'أمريزول', '6221000101', 40, 20, 2, 2, 10, 5, 1, 4)
    `);

    const page = await svc.getMedicinesForStockTake(1, 50);
    const med = page.items.find((m) => Number(m.id) === 101);
    assert.ok(med, 'Medicine 101 should be returned');
    assert.equal(Number(med.stock_units), 4, 'getMedicinesForStockTake must include stock_units');
    assert.equal(Number(med.units_per_strip), 10, 'getMedicinesForStockTake must include units_per_strip');

    // Counted: 5 boxes, 1 strip, 9 units (+5 units = +0.25 box = +10 EGP)
    const res = await svc.saveStockTake({
      title: 'جرد 3 مستويات',
      items: [
        {
          id: 101,
          actual_boxes: 5,
          actual_strips: 1,
          actual_units: 9
        }
      ]
    });

    assert.equal(res.success, true);
    assert.equal(res.discrepancyCount, 1);
    assert.equal(res.netDiffValue, 10);

    const updated = await svc.getMedicineById(101);
    assert.equal(Number(updated.stock_boxes), 5);
    assert.equal(Number(updated.stock_strips), 1);
    assert.equal(Number(updated.stock_units), 9);

    // Rollover test: 5 boxes, 1 strip, 15 units (ups=10) => 5 boxes + 2 strips (1 box) + 5 units => 6 boxes, 0 strips, 5 units
    await svc.saveStockTake({
      title: 'جرد تدوير الوحدات',
      items: [
        {
          id: 101,
          actual_boxes: 5,
          actual_strips: 1,
          actual_units: 15
        }
      ]
    });
    const rolled = await svc.getMedicineById(101);
    assert.equal(Number(rolled.stock_boxes), 6);
    assert.equal(Number(rolled.stock_strips), 0);
    assert.equal(Number(rolled.stock_units), 5);
  });

  await runTest('StockTakeModal.jsx supports 3rd tier (actual_units & stock_units UI)', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'StockTakeModal.jsx'), 'utf8');
    assert.match(src, /actual_units/, 'StockTakeModal must send actual_units');
    assert.match(src, /stock_units/, 'StockTakeModal must read stock_units');
    assert.match(src, /handleUnitChange/, 'StockTakeModal must have handleUnitChange');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
