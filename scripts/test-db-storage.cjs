/**
 * Unit & integration tests for Electron SQLite storage safety (Problem #1):
 * 1. Never overwrite a valid user SQLite DB <= 1 MB with the bundled seed DB.
 * 2. Copy seed DB on first run (or when user DB is missing/0-byte/corrupt, backing up corrupt files).
 * 3. Reject empty, truncated, or non-SQLite buffers in async/sync DB writes without touching the live DB.
 * 4. Atomic temp-file write + rename with zero leaked .tmp files on success or failure.
 * 5. Verify electron/main.cjs wires dbStorage and sets restoreInProgress BEFORE awaiting dbWriteChain.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const initSqlJs = require('sql.js');

const ROOT = path.resolve(__dirname, '..');

async function makeRealSqliteBuffer(label = 'user-data') {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(ROOT, 'node_modules', 'sql.js', 'dist', file)
  });
  const db = new SQL.Database();
  db.run('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);');
  db.run('INSERT INTO meta (k, v) VALUES (?, ?);', ['origin', label]);
  const bytes = Buffer.from(db.export());
  db.close();
  return bytes;
}

async function run() {
  const dbStorage = require(path.join(ROOT, 'electron', 'dbStorage.cjs'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmacy-db-storage-test-'));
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
    const smallValidDb = await makeRealSqliteBuffer('small-restored-db');
    assert.ok(smallValidDb.length < 1_000_000, 'Expected real small SQLite DB to be < 1 MB');

    const largeSeedDb = Buffer.concat([
      await makeRealSqliteBuffer('bundled-seed-db'),
      Buffer.alloc(1_200_000, 0)
    ]);
    assert.ok(largeSeedDb.length > 1_000_000, 'Expected seed DB to be > 1 MB');

    await test('isValidSqliteBuffer accepts real SQLite buffer and rejects empty/corrupt buffers', async () => {
      assert.equal(dbStorage.isValidSqliteBuffer(smallValidDb), true);
      assert.equal(dbStorage.isValidSqliteBuffer(null), false);
      assert.equal(dbStorage.isValidSqliteBuffer(undefined), false);
      assert.equal(dbStorage.isValidSqliteBuffer(Buffer.alloc(0)), false);
      assert.equal(dbStorage.isValidSqliteBuffer(Buffer.from('not a sqlite file')), false);
      assert.equal(dbStorage.isValidSqliteBuffer(Buffer.from('SQLite format 3\0short')), false);
      assert.equal(dbStorage.isValidSqliteBuffer(Buffer.alloc(8192, 0x41)), false);
    });

    await test('resolveDatabasePath preserves a valid user DB smaller than 1 MB (never overwrites with seed)', async () => {
      const userDataDir = path.join(tmpRoot, 'case-small-valid');
      const seedDir = path.join(tmpRoot, 'seed-1');
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.mkdirSync(seedDir, { recursive: true });

      const userDbPath = path.join(userDataDir, 'pharmacy_pos.db');
      const seedPath = path.join(seedDir, 'pharmacy_pos.db');
      fs.writeFileSync(userDbPath, smallValidDb);
      fs.writeFileSync(seedPath, largeSeedDb);

      const resolved = dbStorage.resolveDatabasePath({
        userDataDir,
        seedCandidates: [seedPath]
      });

      assert.equal(resolved, userDbPath);
      const after = fs.readFileSync(userDbPath);
      assert.equal(after.length, smallValidDb.length, 'Small valid DB must NOT be overwritten by seed DB');
      assert.deepEqual(after, smallValidDb);
    });

    await test('resolveDatabasePath seeds DB on first run when user DB does not exist', async () => {
      const userDataDir = path.join(tmpRoot, 'case-first-run');
      const seedDir = path.join(tmpRoot, 'seed-2');
      fs.mkdirSync(seedDir, { recursive: true });

      const seedPath = path.join(seedDir, 'pharmacy_pos.db');
      fs.writeFileSync(seedPath, largeSeedDb);

      const resolved = dbStorage.resolveDatabasePath({
        userDataDir,
        seedCandidates: [seedPath]
      });

      const expectedPath = path.join(userDataDir, 'pharmacy_pos.db');
      assert.equal(resolved, expectedPath);
      assert.equal(fs.existsSync(expectedPath), true);
      assert.equal(fs.statSync(expectedPath).size, largeSeedDb.length);
    });

    await test('resolveDatabasePath backs up corrupt non-SQLite user DB before seeding', async () => {
      const userDataDir = path.join(tmpRoot, 'case-corrupt');
      const seedDir = path.join(tmpRoot, 'seed-3');
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.mkdirSync(seedDir, { recursive: true });

      const userDbPath = path.join(userDataDir, 'pharmacy_pos.db');
      const seedPath = path.join(seedDir, 'pharmacy_pos.db');
      fs.writeFileSync(userDbPath, Buffer.from('corrupt-garbage-bytes'));
      fs.writeFileSync(seedPath, largeSeedDb);

      const resolved = dbStorage.resolveDatabasePath({
        userDataDir,
        seedCandidates: [seedPath]
      });

      assert.equal(resolved, userDbPath);
      assert.equal(fs.statSync(userDbPath).size, largeSeedDb.length);
      const corruptCopies = fs.readdirSync(userDataDir).filter((f) => f.startsWith('pharmacy_pos.db.corrupt-'));
      assert.equal(corruptCopies.length, 1, 'Corrupt existing file should be preserved as a backup copy');
    });

    await test('writeDatabaseBufferAsync rejects invalid buffers without touching existing live DB', async () => {
      const dir = path.join(tmpRoot, 'case-async-reject');
      fs.mkdirSync(dir, { recursive: true });
      const targetPath = path.join(dir, 'pharmacy_pos.db');
      fs.writeFileSync(targetPath, smallValidDb);

      await assert.rejects(
        () => dbStorage.writeDatabaseBufferAsync(targetPath, Buffer.from('broken'), 1),
        /invalid-sqlite-buffer/i
      );

      assert.deepEqual(fs.readFileSync(targetPath), smallValidDb);
      const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftoverTmp.length, 0);
    });

    await test('writeDatabaseBufferAsync writes valid SQLite buffer atomically with zero .tmp leftovers', async () => {
      const dir = path.join(tmpRoot, 'case-async-ok');
      fs.mkdirSync(dir, { recursive: true });
      const targetPath = path.join(dir, 'pharmacy_pos.db');
      fs.writeFileSync(targetPath, smallValidDb);

      const updatedDb = await makeRealSqliteBuffer('updated-async');
      await dbStorage.writeDatabaseBufferAsync(targetPath, updatedDb, 2);

      assert.deepEqual(fs.readFileSync(targetPath), updatedDb);
      const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftoverTmp.length, 0);
    });

    await test('writeDatabaseBufferSync rejects invalid buffers and writes valid buffers atomically', async () => {
      const dir = path.join(tmpRoot, 'case-sync');
      fs.mkdirSync(dir, { recursive: true });
      const targetPath = path.join(dir, 'pharmacy_pos.db');
      fs.writeFileSync(targetPath, smallValidDb);

      assert.throws(
        () => dbStorage.writeDatabaseBufferSync(targetPath, Buffer.alloc(100, 0), 3),
        /invalid-sqlite-buffer/i
      );
      assert.deepEqual(fs.readFileSync(targetPath), smallValidDb);

      const updatedDb = await makeRealSqliteBuffer('updated-sync');
      dbStorage.writeDatabaseBufferSync(targetPath, updatedDb, 4);
      assert.deepEqual(fs.readFileSync(targetPath), updatedDb);

      const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftoverTmp.length, 0);
    });

    await test('electron/main.cjs uses dbStorage and locks restoreInProgress before awaiting dbWriteChain', async () => {
      const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
      assert.match(mainSrc, /require\(['"]\.\/dbStorage\.cjs['"]\)/, 'main.cjs must require ./dbStorage.cjs');
      assert.doesNotMatch(
        mainSrc,
        /fs\.statSync\(userDbPath\)\.size\s*>\s*1000000/,
        'main.cjs must not keep the > 1MB overwrite check on userDbPath'
      );

      // Verify restoreInProgress = true happens BEFORE await dbWriteChain in backup:restore-sqlite
      const restoreBlockStart = mainSrc.indexOf("ipcMain.handle('backup:restore-sqlite'");
      assert.ok(restoreBlockStart !== -1, 'backup:restore-sqlite handler must exist');
      const restoreBlock = mainSrc.slice(restoreBlockStart, restoreBlockStart + 1200);
      const lockIdx = restoreBlock.indexOf('restoreInProgress = true');
      const awaitIdx = restoreBlock.indexOf('await dbWriteChain');
      assert.ok(lockIdx !== -1 && awaitIdx !== -1, 'Both restoreInProgress = true and await dbWriteChain must exist');
      assert.ok(
        lockIdx < awaitIdx,
        'restoreInProgress = true MUST be set BEFORE await dbWriteChain to eliminate the race window'
      );
    });

    if (!process.exitCode) {
      console.log(`\n🎉 All ${passed} dbStorage safety tests passed!`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
