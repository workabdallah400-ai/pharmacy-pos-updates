import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createFreshSqliteService } from './test-helpers/load-sqlite-service.mjs';

const require = createRequire(import.meta.url);
const dbStorage = require('../electron/dbStorage.cjs');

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

function makeValidSqliteBuffer(marker = 'test') {
  const buf = Buffer.alloc(4096, 0);
  Buffer.from('SQLite format 3\u0000', 'latin1').copy(buf, 0);
  buf.writeUInt16BE(4096, 16);
  Buffer.from(marker, 'utf8').copy(buf, 200);
  return buf;
}

async function main() {
  await runTest('writeDatabaseBufferAsync fsyncs temp file before atomic rename', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pharma-fsync-async-'));
    const targetPath = path.join(tmpDir, 'pharmacy_pos.db');
    const events = [];

    const origOpen = fs.promises.open;
    const origRename = fs.promises.rename;
    fs.promises.open = async (...args) => {
      events.push('open');
      const handle = await origOpen.apply(fs.promises, args);
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push('fsync');
        return origSync();
      };
      return handle;
    };
    fs.promises.rename = async (...args) => {
      events.push('rename');
      return origRename.apply(fs.promises, args);
    };

    try {
      const payload = makeValidSqliteBuffer('power-loss-safe-async');
      const ok = await dbStorage.writeDatabaseBufferAsync(targetPath, payload, 1);
      assert.equal(ok, true);
      assert.ok(events.includes('fsync'), `Expected handle.sync() to be called, got events: ${events.join(',')}`);
      assert.ok(events.indexOf('fsync') < events.indexOf('rename'), `Expected fsync before rename, got: ${events.join(',')}`);
      assert.equal(fs.readFileSync(targetPath).includes(Buffer.from('power-loss-safe-async')), true);
    } finally {
      fs.promises.open = origOpen;
      fs.promises.rename = origRename;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await runTest('writeDatabaseBufferSync calls fsyncSync before atomic rename', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pharma-fsync-sync-'));
    const targetPath = path.join(tmpDir, 'pharmacy_pos.db');
    const events = [];

    const origFsyncSync = fs.fsyncSync;
    const origRenameSync = fs.renameSync;
    fs.fsyncSync = (...args) => {
      events.push('fsyncSync');
      return origFsyncSync.apply(fs, args);
    };
    fs.renameSync = (...args) => {
      events.push('renameSync');
      return origRenameSync.apply(fs, args);
    };

    try {
      const payload = makeValidSqliteBuffer('power-loss-safe-sync');
      const ok = dbStorage.writeDatabaseBufferSync(targetPath, payload, 2);
      assert.equal(ok, true);
      assert.ok(events.includes('fsyncSync'), `Expected fs.fsyncSync() to be called, got events: ${events.join(',')}`);
      assert.ok(events.indexOf('fsyncSync') < events.indexOf('renameSync'), `Expected fsyncSync before renameSync, got: ${events.join(',')}`);
      assert.equal(fs.readFileSync(targetPath).includes(Buffer.from('power-loss-safe-sync')), true);
    } finally {
      fs.fsyncSync = origFsyncSync;
      fs.renameSync = origRenameSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await runTest('saveInvoice and openShift flush immediately to disk BEFORE resolving (zero debounce delay)', async () => {
    const svc = await createFreshSqliteService();
    svc._saveSuspended = false;
    let flushCalls = 0;
    const origFlush = svc.flushToDisk.bind(svc);
    svc.flushToDisk = async () => {
      flushCalls++;
      return origFlush();
    };

    // Open a shift — must flush immediately before returning
    const beforeShift = flushCalls;
    const shift = await svc.openShift({
      id: 'SH-POWER-1',
      cashier_name: 'أحمد',
      opening_cash: 500
    });
    assert.ok(shift && shift.id);
    assert.ok(flushCalls > beforeShift, 'openShift must flush immediately to disk before returning');

    // Add a medicine and save an invoice — must flush immediately before returning
    svc.db.run(
      `INSERT INTO medicines (id, trade_name, trade_name_ar, barcode, price_box, price_strip, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units)
       VALUES (9001, 'Panadol', 'بنادول', '6221000001', 60, 30, 2, 1, 10, 0, 0)`
    );

    const beforeInv = flushCalls;
    const inv = await svc.saveInvoice({
      shift_id: shift.id,
      cashier_name: 'أحمد',
      payment_method: 'كاش',
      paid_cash: 60,
      total_retail: 60,
      items: [
        {
          id: 9001,
          trade_name: 'Panadol',
          trade_name_ar: 'بنادول',
          unitType: 'box',
          quantity: 1,
          unitPrice: 60,
          strips_per_box: 2,
          units_per_strip: 1
        }
      ]
    });
    assert.ok(inv && inv.id);
    assert.ok(flushCalls > beforeInv, 'saveInvoice must flush immediately to disk before returning');
    assert.equal(svc._savePending, false, 'No unsaved dirty buffer should remain pending after saveInvoice resolves');

    const beforeClose = flushCalls;
    await svc.closeShift(shift.id, 560);
    assert.ok(flushCalls > beforeClose, 'closeShift must flush immediately to disk before returning');
  });

  await runTest('Cash drawer kick is completely removed from UI, settings, and Electron IPC', async () => {
    const filesToCheck = [
      'electron/main.cjs',
      'src/components/POSView.jsx',
      'src/components/ShiftsView.jsx',
      'src/components/SettingsView.jsx',
      'src/data/mockSettings.js'
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.equal(content.includes('hardware:kickDrawer'), false, `${rel} still contains hardware:kickDrawer`);
      assert.equal(content.includes('enableCashDrawerKick'), false, `${rel} still contains enableCashDrawerKick`);
      assert.equal(content.includes('handleKickCashDrawer'), false, `${rel} still contains handleKickCashDrawer`);
      assert.equal(content.includes('handleKickDrawer'), false, `${rel} still contains handleKickDrawer`);
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
