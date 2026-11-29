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
  await runTest('sqliteService lightweight queries (getDistinctCategories, getAlternativeMedicines, getShortageMedicines) work without loading full catalog', async () => {
    const svc = await createFreshSqliteService();
    svc.db.run(`
      INSERT INTO medicines (id, trade_name, trade_name_ar, generic_name, category, price_box, price_strip, stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip, reorder_level)
      VALUES
        (1, 'Panadol Extra', 'بنادول إكسترا', 'Paracetamol', 'مسكنات', 60, 30, 10, 0, 0, 2, 1, 3),
        (2, 'Abimol', 'أبيمول', 'Paracetamol', 'مسكنات', 25, 12.5, 2, 0, 0, 2, 1, 5),
        (3, 'Cetal', 'سيتال', '', 'مسكنات', 30, 15, 8, 0, 0, 2, 1, 3),
        (4, 'Augmentin 1g', 'أوجمنتين', 'Amoxicillin + Clavulanic', 'مضادات حيوية', 120, 60, 0, 0, 0, 2, 1, 5)
    `);
    // Track medicine 4 via a purchase so trackedOnly shortages picks it up
    svc.db.run(`
      INSERT INTO purchase_items (purchase_id, medicine_id, trade_name, quantity, bonus, expiry)
      VALUES ('PUR-1', 4, 'أوجمنتين', 0, 0, '2027-01-01')
    `);

    const cats = await svc.getDistinctCategories();
    assert.ok(cats.includes('مسكنات'));
    assert.ok(cats.includes('مضادات حيوية'));

    // Alternatives for Panadol Extra -> must find Abimol (Paracetamol) and NOT Augmentin
    const alts = await svc.getAlternativeMedicines({ id: 1, generic_name: 'Paracetamol', category: 'مسكنات' }, 20);
    assert.ok(alts.some((m) => m.id === 2), 'Must find Paracetamol alternative Abimol');
    assert.equal(alts.some((m) => m.id === 4), false, 'Must NOT return unrelated Augmentin');

    // Empty generic_name must NOT match every medicine in the DB
    const emptyGenAlts = await svc.getAlternativeMedicines({ id: 3, generic_name: '', category: '' }, 20);
    assert.equal(emptyGenAlts.length, 0, 'Empty generic_name and empty category must return 0 alternatives');

    // Tracked shortages: Abimol (stock 2 <= reorder 5) + Augmentin (tracked via purchase, stock 0 <= 5), NOT Panadol (stock 10 > 3)
    const shortages = await svc.getShortageMedicines({ includeFullCatalog: false, limit: 100 });
    const ids = shortages.map((m) => Number(m.id));
    assert.ok(ids.includes(2), 'Must include low-stock Abimol');
    assert.ok(ids.includes(4), 'Must include tracked out-of-stock Augmentin');
    assert.equal(ids.includes(1), false, 'Must NOT include well-stocked Panadol');
  });

  await runTest('App.jsx does NOT load 100,000 medicines into root React state on startup (4GB RAM safety)', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'App.jsx'), 'utf8');
    assert.equal(src.includes('getAllMedicines(100000)'), false, 'App.jsx must NOT load 100k medicines into React state');
  });

  await runTest('ProductsView, ShortagesView, and AlternativesModal use direct SQLite lightweight queries', () => {
    const productsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ProductsView.jsx'), 'utf8');
    const shortagesSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ShortagesView.jsx'), 'utf8');
    const altsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'AlternativesModal.jsx'), 'utf8');

    assert.match(productsSrc, /getDistinctCategories/, 'ProductsView must fetch distinct categories from SQLite');
    assert.match(shortagesSrc, /getShortageMedicines/, 'ShortagesView must fetch shortages directly from SQLite');
    assert.match(altsSrc, /getAlternativeMedicines/, 'AlternativesModal must fetch alternatives directly from SQLite');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
