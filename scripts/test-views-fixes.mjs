/**
 * Tests for ExpiryView Multi-Supplier Returns, ReportsView Visa/CSV/Refund Lock,
 * StockTakeModal Toast, ProductModal 2-Tier Pricing, and SettingsView Confirm/Tabs/Restore (Problem #8).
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

const csvUtil = await import(`file:///${path.join(ROOT, 'src', 'utils', 'csvExport.js').replace(/\\/g, '/')}`);

await test('csvExport preserves # invoice numbers, escapes quotes, and neutralizes Excel formula injection', () => {
  assert.equal(csvUtil.escapeCsvCell('#INV-1001'), '"#INV-1001"');
  assert.equal(csvUtil.escapeCsvCell('Say "Hi"'), '"Say ""Hi"""');
  assert.equal(csvUtil.escapeCsvCell('=CMD|"/c calc"!A0'), '"\'=CMD|""/c calc""!A0"');
  assert.equal(csvUtil.escapeCsvCell('+1+1'), '"\'+1+1"');
  assert.equal(csvUtil.escapeCsvCell('-2+3'), '"\'-2+3"');
  assert.equal(csvUtil.escapeCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');
  const csv = csvUtil.buildCsvContent(['رقم', 'عميل'], [['#INV-1', 'أحمد'], ['#INV-2', '=EVIL']]);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV must start with UTF-8 BOM for Arabic Excel support');
  assert.ok(csv.includes('"#INV-1"') && csv.includes('"#INV-2"'), 'All rows including # must be intact');
});

await test('ReportsView includes paid_card in grossVisa, fixes +-profit, uses Blob CSV export, and locks refund button', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ReportsView.jsx'), 'utf8');
  assert.match(src, /i\.payment_method === ['"]مختلط['"]\) return acc \+ \(Number\(i\.paid_card\) \|\| 0\)/, 'grossVisa must include mixed-payment paid_card');
  assert.doesNotMatch(src, /encodeURI\(csv\)/, 'Broken encodeURI data: URI CSV export must be replaced');
  assert.match(src, /downloadCsvFile/, 'ReportsView must use downloadCsvFile');
  assert.doesNotMatch(src, /\+\{netProfit\.toFixed\(2\)\}/, 'Must not hardcode + before negative netProfit');
  assert.match(src, /isRefunding/, 'Full invoice refund button must guard against double-submit');
});

await test('ExpiryView groups supplier returns per supplier and aborts on DB deletion error', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ExpiryView.jsx'), 'utf8');
  const fnStart = src.indexOf('const handleConvertToSupplierReturn = async');
  const fnEnd = src.indexOf('return (', fnStart);
  const body = src.slice(fnStart, fnEnd);

  assert.match(body, /bySupplier/, 'Must group returned batches by supplier');
  assert.doesNotMatch(body, /const supName = targetBatches\[0\]\?\.supplier_name/, 'Must not attribute all batches to supplier #0 only');

  const catchIdx = body.indexOf('catch (e)');
  const afterCatch = body.slice(catchIdx, catchIdx + 350);
  assert.match(afterCatch, /return;/, 'DB deletion catch block must return early instead of continuing to deduct balances');
});

await test('StockTakeModal actually renders toastMessage in JSX', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'StockTakeModal.jsx'), 'utf8');
  const renderIdx = src.indexOf('return (');
  const jsx = src.slice(renderIdx);
  assert.match(jsx, /\{toastMessage\s*&&/, 'toastMessage must be rendered in StockTakeModal JSX');
});

await test('ProductModal handleStripsChange respects 2-tier products (hasMidUnit === false)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ProductModal.jsx'), 'utf8');
  const fnStart = src.indexOf('const handleStripsChange =');
  const fnEnd = src.indexOf('const handleUnitsPerStripChange =', fnStart);
  const body = src.slice(fnStart, fnEnd);
  assert.match(body, /hasMidUnit/, 'handleStripsChange must check unitInfo.hasMidUnit so 2-tier ampoules/sachets are not underpriced 10x');
});

await test('SettingsView replaces window.confirm with confirmDialog, normalizes unknown initialTab, and imports SQLite before localStorage', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'SettingsView.jsx'), 'utf8');
  assert.doesNotMatch(src, /window\.confirm\(/, 'SettingsView must not call blocking window.confirm()');
  assert.match(src, /confirmDialog\(/, 'SettingsView must use non-blocking confirmDialog()');
  assert.match(src, /normalizeSettingsTab/, 'SettingsView must normalize invalid/removed tabs in both state init and useEffect');

  const restoreStart = src.indexOf('const handleRestoreBackup =');
  const restoreBody = src.slice(restoreStart, restoreStart + 1600);
  const sqlImportIdx = restoreBody.indexOf('await sqliteService.importAllData');
  const lsWriteIdx = restoreBody.indexOf("localStorage.setItem('PHARMACY_SETTINGS'");
  assert.ok(sqlImportIdx !== -1 && lsWriteIdx !== -1);
  assert.ok(sqlImportIdx < lsWriteIdx, 'SQLite importAllData must succeed BEFORE writing localStorage');
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} views & modals fixes tests passed!`);
}
