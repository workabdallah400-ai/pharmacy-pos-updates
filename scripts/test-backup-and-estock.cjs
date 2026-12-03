/**
 * Unit & integration tests for Backup Restore & eStock Boundary Reading (Problem #4):
 * 1. inspectSqlite() blocks (not warns!) when a file has a valid SQLite header but corrupt B-tree pages.
 * 2. restoreSqlite() refuses to overwrite live DB with a corrupt backup.
 * 3. restoreSqlite() succeeds on a valid PharmacyPOS backup, creates safety snapshot, cleans temp/old files.
 * 4. restoreSqlite() rolls back cleanly if post-restore validation fails (never deletes oldPath prematurely).
 * 5. estockBackup.createReader() reads full 8192-byte pages seamlessly across 8 MB block boundaries.
 * 6. electron/main.cjs backup:read-estock-catalog enforces proper directory boundary (no sibling-prefix traversal).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const initSqlJs = require('sql.js');

const ROOT = path.resolve(__dirname, '..');
const backupRestore = require(path.join(ROOT, 'electron', 'backupRestore.cjs'));
const estockBackup = require(path.join(ROOT, 'electron', 'estockBackup.cjs'));

async function makeValidPharmacyDb(label = 'live', { withAdmin = true, machineId = '' } = {}) {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(ROOT, 'node_modules', 'sql.js', 'dist', file)
  });
  const db = new SQL.Database();
  db.run('CREATE TABLE medicines (id INTEGER PRIMARY KEY, trade_name TEXT);');
  db.run('INSERT INTO medicines (id, trade_name) VALUES (1, ?);', [label]);
  db.run('CREATE TABLE app_users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, is_owner INTEGER, is_active INTEGER);');
  if (withAdmin) {
    db.run("INSERT INTO app_users (id, username, role, is_owner, is_active) VALUES (1, 'owner', 'admin', 1, 1);");
  } else {
    db.run("INSERT INTO app_users (id, username, role, is_owner, is_active) VALUES (1, 'cashier', 'cashier', 0, 1);");
  }
  db.run('CREATE TABLE invoices (id TEXT PRIMARY KEY, total_retail REAL);');
  db.run('CREATE TABLE shifts (id TEXT PRIMARY KEY, status TEXT);');
  if (machineId) {
    db.run('CREATE TABLE system_license (id INTEGER PRIMARY KEY, machine_id TEXT, license_status TEXT);');
    db.run("INSERT INTO system_license (id, machine_id, license_status) VALUES (1, ?, 'LIFETIME');", [machineId]);
  }
  const bytes = Buffer.from(db.export());
  db.close();
  return bytes;
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-backup-test-'));
  let passed = 0;

  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`✅ PASS: ${name}`);
    } catch (err) {
      console.error(`❌ FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  };

  try {
    const liveDbBytes = await makeValidPharmacyDb('original-live-med');
    const goodBackupBytes = await makeValidPharmacyDb('restored-backup-med');

    // Create a file with a valid 100-byte SQLite header, but severely corrupted B-tree body
    // so checkSqliteStructure() passes, while SQLSync.Database / integrity_check fails or throws.
    const corruptBackupBytes = Buffer.from(goodBackupBytes);
    // Corrupt the B-tree page header / schema page bytes right after the 100-byte DB header
    corruptBackupBytes.fill(0xff, 100, corruptBackupBytes.length);

    await test('inspectSqlite adds a blocking error (not a warning) for corrupt SQLite content', async () => {
      const corruptPath = path.join(tmpRoot, 'corrupt.bak');
      fs.writeFileSync(corruptPath, corruptBackupBytes);

      const info = await backupRestore.inspectSqlite(corruptPath);
      assert.ok(
        info.blocking.length > 0,
        `Corrupt SQLite file must produce a blocking error; got blocking=${JSON.stringify(info.blocking)}, warnings=${JSON.stringify(info.warnings)}`
      );
    });

    await test('restoreSqlite refuses corrupt backup and leaves live DB untouched', async () => {
      const dir = path.join(tmpRoot, 'case-corrupt-restore');
      fs.mkdirSync(dir, { recursive: true });
      const livePath = path.join(dir, 'pharmacy_pos.db');
      const corruptPath = path.join(dir, 'corrupt.bak');
      fs.writeFileSync(livePath, liveDbBytes);
      fs.writeFileSync(corruptPath, corruptBackupBytes);

      await assert.rejects(
        () => backupRestore.restoreSqlite({ sourcePath: corruptPath, targetPath: livePath }),
        /فشل|تالف|تقرأ|تعذر|جداول|سلامة/
      );
      assert.deepEqual(fs.readFileSync(livePath), liveDbBytes, 'Live DB must remain intact');
    });

    await test('restoreSqlite restores valid backup, creates safety snapshot, and cleans up temp/old files', async () => {
      const dir = path.join(tmpRoot, 'case-good-restore');
      const backupDir = path.join(dir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const livePath = path.join(dir, 'pharmacy_pos.db');
      const sourcePath = path.join(dir, 'good.bak');
      fs.writeFileSync(livePath, liveDbBytes);
      fs.writeFileSync(livePath + '-wal', Buffer.from('stale-wal'));
      fs.writeFileSync(sourcePath, goodBackupBytes);

      const res = await backupRestore.restoreSqlite({ sourcePath, targetPath: livePath, backupDir });
      assert.equal(res.ok, true);
      assert.deepEqual(fs.readFileSync(livePath), goodBackupBytes);
      assert.equal(fs.existsSync(livePath + '-wal'), false, 'Stale WAL sidecar must be removed after successful restore');
      assert.ok(res.safetyBackup && fs.existsSync(res.safetyBackup), 'Safety backup must exist');
      assert.deepEqual(fs.readFileSync(res.safetyBackup), liveDbBytes);

      const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.restore-'));
      assert.equal(leftovers.length, 0, 'No .restore-* temp/old files should remain');
    });

    await test('restoreSqlite rejects DB without an active admin/owner account (S4)', async () => {
      const dir = path.join(tmpRoot, 'case-no-admin');
      fs.mkdirSync(dir, { recursive: true });
      const livePath = path.join(dir, 'pharmacy_pos.db');
      const noAdminPath = path.join(dir, 'no-admin.db');
      fs.writeFileSync(livePath, liveDbBytes);
      fs.writeFileSync(noAdminPath, await makeValidPharmacyDb('no-admin-med', { withAdmin: false }));

      await assert.rejects(
        () => backupRestore.restoreSqlite({ sourcePath: noAdminPath, targetPath: livePath }),
        /مدير|admin|مالك/i
      );
      assert.deepEqual(fs.readFileSync(livePath), liveDbBytes, 'Live DB must remain intact when backup lacks active admin/owner');
    });

    await test('restoreSqlite rejects foreign machine_id backup by default, allows with allowForeignMachine: true, and still rejects no-admin DB (5.1)', async () => {
      const dir = path.join(tmpRoot, 'case-foreign-mid');
      fs.mkdirSync(dir, { recursive: true });
      const livePath = path.join(dir, 'pharmacy_pos.db');
      const foreignPath = path.join(dir, 'foreign.db');
      const foreignNoAdminPath = path.join(dir, 'foreign-no-admin.db');
      const localBytes = await makeValidPharmacyDb('local-med', { machineId: 'EGYP-1111-2222-3333' });
      const foreignBytes = await makeValidPharmacyDb('foreign-med', { machineId: 'EGYP-9999-8888-7777' });
      const foreignNoAdminBytes = await makeValidPharmacyDb('foreign-no-admin', { withAdmin: false, machineId: 'EGYP-9999-8888-7777' });
      fs.writeFileSync(livePath, localBytes);
      fs.writeFileSync(foreignPath, foreignBytes);
      fs.writeFileSync(foreignNoAdminPath, foreignNoAdminBytes);

      // Blocked by default
      await assert.rejects(
        () => backupRestore.restoreSqlite({ sourcePath: foreignPath, targetPath: livePath }),
        /جهاز|صيدلية أخرى|هوية/i
      );
      assert.deepEqual(fs.readFileSync(livePath), localBytes, 'Live DB must remain intact when backup machine_id differs');

      // Still rejects DB without active admin even when allowForeignMachine: true
      await assert.rejects(
        () => backupRestore.restoreSqlite({ sourcePath: foreignNoAdminPath, targetPath: livePath, allowForeignMachine: true }),
        /مدير|admin|مالك/i
      );

      // Succeeds when allowForeignMachine: true on valid DB with active admin
      const backupDir = path.join(dir, 'backups');
      const res = await backupRestore.restoreSqlite({ sourcePath: foreignPath, targetPath: livePath, backupDir, allowForeignMachine: true });
      assert.equal(res.ok, true);
      assert.deepEqual(fs.readFileSync(livePath), foreignBytes, 'Live DB must be updated when allowForeignMachine: true');
    });

    await test('backupRestore.cjs keeps oldPath until AFTER post-restore checks and removes sidecars after swap', async () => {
      const src = fs.readFileSync(path.join(ROOT, 'electron', 'backupRestore.cjs'), 'utf8');
      const fnStart = src.indexOf('async function restoreSqlite');
      const fnBody = src.slice(fnStart);
      const sanityIdx = fnBody.indexOf('checkSqliteStructure(targetAbs)');
      const unlinkOldIdx = fnBody.indexOf('fs.unlinkSync(oldPath)');
      const sidecarIdx = fnBody.indexOf('removeSidecars(targetAbs)');

      assert.ok(sanityIdx !== -1 && unlinkOldIdx !== -1 && sidecarIdx !== -1);
      assert.ok(
        unlinkOldIdx > sanityIdx,
        'oldPath must only be deleted AFTER post-restore checkSqliteStructure(targetAbs) passes'
      );
      assert.ok(
        sidecarIdx > fnBody.indexOf('fs.renameSync(tempPath, targetAbs)'),
        'Sidecars must only be removed AFTER tempPath is renamed onto targetAbs'
      );
    });

    await test('estockBackup.createReader reads full 8192-byte page straddling an 8 MB block boundary', async () => {
      assert.equal(typeof estockBackup.createReader, 'function', 'estockBackup must export createReader');
      const filePath = path.join(tmpRoot, 'boundary-9mb.bak');
      const BLOCK = 8 * 1024 * 1024; // 8 MB
      const PAGE = 8192;
      const totalSize = BLOCK + PAGE * 2;
      const buf = Buffer.alloc(totalSize, 0);

      // Write a known 8192-byte pattern starting at BLOCK - 3072 (straddling 8 MB boundary!)
      const straddleOffset = BLOCK - 3072;
      const expected = Buffer.alloc(PAGE);
      for (let i = 0; i < PAGE; i++) expected[i] = (i * 31 + 7) & 0xff;
      expected.copy(buf, straddleOffset);
      fs.writeFileSync(filePath, buf);

      const fd = fs.openSync(filePath, 'r');
      try {
        const reader = estockBackup.createReader(fd, totalSize);
        const slice = reader.readAt(straddleOffset, PAGE);
        assert.equal(slice.length, PAGE, `Expected full ${PAGE} bytes across 8 MB boundary, got ${slice.length}`);
        assert.deepEqual(slice, expected, 'Cross-boundary page bytes must match exactly');
      } finally {
        fs.closeSync(fd);
      }
    });

    await test('electron/main.cjs backup:read-estock-catalog prevents sibling-prefix path traversal', async () => {
      const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
      const idx = mainSrc.indexOf("ipcMain.handle('backup:read-estock-catalog'");
      assert.ok(idx !== -1);
      const block = mainSrc.slice(idx, idx + 700);
      assert.doesNotMatch(
        block,
        /!file\.startsWith\(tempDir\)/,
        'Must not use raw file.startsWith(tempDir) without directory boundary check'
      );
    });

    if (!process.exitCode) {
      console.log(`\n🎉 All ${passed} backup & eStock safety tests passed!`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
