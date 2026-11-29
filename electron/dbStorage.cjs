/**
 * Safe SQLite file resolution and atomic persistence helpers for the Electron main process.
 *
 * Guarantees:
 * - A valid SQLite user database is NEVER overwritten with the bundled seed DB, regardless of size.
 * - Corrupt non-SQLite files are backed up aside before seeding rather than silently destroyed.
 * - Every async/sync DB write validates the SQLite binary header and page size before touching disk.
 * - Writes use temp-file + atomic rename with Windows EBUSY/EPERM retry and guaranteed temp cleanup.
 */
const fs = require('node:fs');
const path = require('node:path');

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');
const MIN_SQLITE_BYTES = 512;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function toBuffer(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function parseValidPageSize(header) {
  if (!header || header.length < 100) return 0;
  if (!header.subarray(0, 16).equals(SQLITE_HEADER)) return 0;
  let pageSize = header.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return 0;
  return pageSize;
}

function isValidSqliteBuffer(input) {
  const buf = toBuffer(input);
  if (!buf || buf.length < MIN_SQLITE_BYTES) return false;
  const pageSize = parseValidPageSize(buf);
  if (!pageSize) return false;
  return buf.length >= pageSize;
}

function isValidSqliteFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < MIN_SQLITE_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(100);
      const read = fs.readSync(fd, header, 0, 100, 0);
      if (read < 100) return false;
      const pageSize = parseValidPageSize(header);
      if (!pageSize) return false;
      return stat.size >= pageSize;
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return false;
  }
}

function resolveDatabasePath({ userDataDir, seedCandidates = [], dbFileName = 'pharmacy_pos.db' }) {
  const userDbPath = path.join(userDataDir, dbFileName);

  // If user DB already exists and is a valid SQLite file (of ANY size), use it as-is.
  if (isValidSqliteFile(userDbPath)) {
    return userDbPath;
  }

  // If an invalid/corrupt non-empty file sits at userDbPath, preserve it before seeding.
  try {
    if (fs.existsSync(userDbPath)) {
      const stat = fs.statSync(userDbPath);
      if (stat.isFile() && stat.size > 0) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const corruptBackup = `${userDbPath}.corrupt-${stamp}`;
        fs.renameSync(userDbPath, corruptBackup);
        console.warn(`Moved corrupt DB file aside to: ${corruptBackup}`);
      }
    }
  } catch (e) {
    console.warn('Could not back up corrupt DB file:', e.message);
  }

  // Otherwise, copy the first valid seed database into userData atomically.
  for (const candidate of seedCandidates) {
    if (isValidSqliteFile(candidate)) {
      if (!fs.existsSync(userDataDir)) {
        fs.mkdirSync(userDataDir, { recursive: true });
      }
      const tempSeed = `${userDbPath}.seed-${Date.now()}.tmp`;
      try {
        fs.copyFileSync(candidate, tempSeed);
        renameWithRetrySync(tempSeed, userDbPath);
        console.log(`Copied seed DB from ${candidate} to ${userDbPath}`);
        return userDbPath;
      } catch (e) {
        try { if (fs.existsSync(tempSeed)) fs.unlinkSync(tempSeed); } catch (_) {}
        throw e;
      }
    }
  }

  return userDbPath;
}

const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));

async function renameWithRetryAsync(fromPath, toPath, maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.promises.rename(fromPath, toPath);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err.code) || attempt === maxAttempts) {
        throw err;
      }
      await sleepAsync(25 * attempt);
    }
  }
}

function renameWithRetrySync(fromPath, toPath, maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err.code) || attempt === maxAttempts) {
        throw err;
      }
      // Short spin-wait for transient Windows file lock (antivirus / backup copy)
      const until = Date.now() + 20 * attempt;
      while (Date.now() < until) { /* busy wait */ }
    }
  }
}

async function writeDatabaseBufferAsync(targetPath, buffer, seq, shouldSkipRename) {
  const payload = toBuffer(buffer);
  if (!isValidSqliteBuffer(payload)) {
    throw new Error('invalid-sqlite-buffer: refused to overwrite database with invalid or empty data');
  }
  const dir = path.dirname(targetPath);
  const tempPath = `${targetPath}.${seq}.tmp`;
  let handle = null;
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Open → write → fsync → close so Windows flushes dirty buffers to the
    // physical HDD/SSD before the atomic rename (power-loss durability).
    handle = await fs.promises.open(tempPath, 'w');
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = null;

    if (typeof shouldSkipRename === 'function' && shouldSkipRename()) {
      try { await fs.promises.unlink(tempPath); } catch (_) {}
      return false;
    }
    await renameWithRetryAsync(tempPath, targetPath);
    return true;
  } catch (e) {
    if (handle) {
      try { await handle.close(); } catch (_) {}
    }
    try { await fs.promises.unlink(tempPath); } catch (_) {}
    throw e;
  }
}

function writeDatabaseBufferSync(targetPath, buffer, seq) {
  const payload = toBuffer(buffer);
  if (!isValidSqliteBuffer(payload)) {
    throw new Error('invalid-sqlite-buffer: refused to overwrite database with invalid or empty data');
  }
  const tempPath = `${targetPath}.sync-${seq}.tmp`;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fd = fs.openSync(tempPath, 'w');
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameWithRetrySync(tempPath, targetPath);
    return true;
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
    throw e;
  }
}

module.exports = {
  SQLITE_HEADER,
  MIN_SQLITE_BYTES,
  isValidSqliteBuffer,
  isValidSqliteFile,
  resolveDatabasePath,
  renameWithRetryAsync,
  renameWithRetrySync,
  writeDatabaseBufferAsync,
  writeDatabaseBufferSync
};
