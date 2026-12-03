import initSqlJs from 'sql.js';
import sqlWasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import {
  getSyncEndpoint,
  getReportBaseUrl,
  getLocalReportBaseUrl,
  getSnapshotEndpoint,
  getLocalSnapshotEndpoint,
  getCloudSnapshotEndpoint,
  getPermanentReportBaseUrl,
  isPrivateHost
} from '../utils/reportServer';
import { DEFAULT_SETTINGS } from '../data/mockSettings.js';
import { validateInvoiceDiscount, validateDebtCollection, parseExpiryDate, todayISODate } from '../utils/validation.js';
import { normalizePermissions, canManageUser } from '../utils/permissions.js';
import { hashPassword, verifyPassword, validatePasswordPolicy } from '../utils/password.js';
import { containsArabic, isValidPhoneValue } from '../utils/inputGuards.js';
import { getElectronBridge } from '../utils/electronBridge.js';
import { computeRecoveryCodeHash } from '../utils/licenseToken.js';

// IndexedDB helper for browser & mobile offline database persistence
const IDB_NAME = 'PharmacyPOS_DB';
const IDB_STORE = 'sqlite_file';
const IDB_KEY = 'pharmacy_pos.db';

function openIDB() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) {
      resolve(null);
    }
  });
}

async function getFromIDB() {
  try {
    const db = await openIDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(IDB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (e) {
    return null;
  }
}

async function saveToIDB(uint8Array) {
  try {
    const db = await openIDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(uint8Array, IDB_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch (e) {
    return false;
  }
}

class SQLiteService {
  constructor() {
    this.db = null;
    this.isInitialized = false;
    this.initPromise = null;
    this._syncFlushTimer = null;
    this._heartbeatTimer = null;
    this._heartbeatRunning = false;
    // Batched persistence: a sale touches several tables and used to export +
    // write the whole database (twice) after every single statement. That is
    // what made the program slower as the catalogue and invoices grew.
    this._saveTimer = null;
    this._savePending = false;
    this._saveInFlight = null;
    this._saveSuspended = false;
    this._unloadFlushInstalled = false;
  }

  async init() {
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        console.log('📦 Initializing SQLite Database Service...');

        const bridge = getElectronBridge();
        const isElectron = !!bridge;
        let dbBuffer = null;

        if (isElectron) {
          try {
            this.dbFilePath = await bridge.invoke('db:getPath');
            const ipcBuf = await bridge.invoke('db:read');
            if (ipcBuf && ipcBuf.length > 0) {
              dbBuffer = new Uint8Array(ipcBuf);
              console.log('✅ Loaded database via Electron IPC:', this.dbFilePath);
            }
          } catch (ipcErr) {}

          if (!dbBuffer && typeof window !== 'undefined' && window.require) {
            try {
              const fs = window.require('fs');
              const path = window.require('path');
              
              const possiblePaths = [
                path.join(process.cwd(), 'pharmacy_pos.db'),
                path.join(__dirname, '../../pharmacy_pos.db'),
                path.join(__dirname, '../pharmacy_pos.db')
              ];

              for (const p of possiblePaths) {
                if (fs.existsSync(p)) {
                  dbBuffer = fs.readFileSync(p);
                  this.dbFilePath = p;
                  console.log(`✅ Loaded existing database from disk: ${p}`);
                  break;
                }
              }
            } catch (e) {
              console.warn('Electron fs read error, falling back to fetch:', e);
            }
          }
        }

        if (!dbBuffer && typeof window === 'undefined') {
          try {
            const req = typeof globalThis.require === 'function' ? globalThis.require : null;
            if (req) {
              const nodeFs = req('fs');
              const nodePath = req('path');
              const diskPath = nodePath.join(process.cwd(), 'pharmacy_pos.db');
              if (nodeFs.existsSync(diskPath)) {
                dbBuffer = nodeFs.readFileSync(diskPath);
                this.dbFilePath = diskPath;
                console.log(`✅ Loaded existing database from disk in Node environment: ${diskPath}`);
              }
            }
          } catch (e) {}
        }

        if (!dbBuffer && typeof window !== 'undefined' && !isElectron) {
          try {
            const idbBuf = await getFromIDB();
            if (idbBuf && idbBuf.length > 50000) {
              dbBuffer = idbBuf;
              console.log('✅ Loaded database from browser IndexedDB storage.');
            }
          } catch (idbErr) {}
        }

        // Initialize sql.js with reliable wasm locator
        let locateWasm = () => sqlWasmUrl || '/sql-wasm.wasm';
        if (isElectron) {
          try {
            const fs = window.require('fs');
            const path = window.require('path');
            const possibleWasm = [
              path.join(process.resourcesPath || '', 'sql-wasm.wasm'),
              path.join(__dirname, 'sql-wasm.wasm'),
              path.join(__dirname, '../sql-wasm.wasm'),
              path.join(process.cwd(), 'sql-wasm.wasm'),
              path.join(process.cwd(), 'dist/sql-wasm.wasm'),
              path.join(process.cwd(), 'public/sql-wasm.wasm')
            ];
            for (const p of possibleWasm) {
              if (fs.existsSync(p)) {
                locateWasm = () => p;
                break;
              }
            }
          } catch (e) {}
        }

        const SQL = await initSqlJs({
          locateFile: locateWasm
        });

        if (dbBuffer) {
          this.db = new SQL.Database(dbBuffer);
        } else {
          // Fetch clean database from public/ with cache-busting
          try {
            const res = await fetch(`./pharmacy_pos.db?t=${Date.now()}`, {
              cache: 'no-store',
              headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' }
            });
            if (res.ok) {
              const arrayBuffer = await res.arrayBuffer();
              const u8 = new Uint8Array(arrayBuffer);
              this.db = new SQL.Database(u8);
              console.log('✅ Fetched and loaded clean SQLite DB into memory.');
              if (typeof window !== 'undefined') {
                saveToIDB(u8).catch(() => {});
              }
            } else {
              throw new Error('Database file fetch status: ' + res.status);
            }
          } catch (fetchErr) {
            console.warn('Could not fetch pharmacy_pos.db, creating fresh SQLite schema:', fetchErr);
            this.db = new SQL.Database();
            this.createSchema();
          }
        }

        // Always ensure the latest schema (idempotent) so upgrades from older
        // database files get new tables such as sync_queue/supplier_returns.
        try { this.createSchema(); } catch (schemaErr) {
          console.warn('Schema ensure warning:', schemaErr);
        }

        await this._runFullCatalogMigration();

        this._installUnloadFlush();
        this.isInitialized = true;
        console.log('🚀 SQLite Database Service Ready with 30,000 Egyptian Medicines!');
        return this.db;
      } catch (err) {
        console.error('Failed to initialize SQLite:', err);
        throw err;
      }
    })();

    return this.initPromise;
  }

  // Persist DB to disk (in Electron) or IndexedDB.
  //
  // Every mutation used to export the full database and write it twice — once
  // through IPC and once synchronously from the renderer. With 70k+ medicines
  // and thousands of invoices that blocked the UI for seconds per operation.
  // Saves are now coalesced into one export/write per burst and never run on
  // the renderer's critical path.
  saveToDisk() {
    if (!this.db || this._saveSuspended) return;
    this._savePending = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushSave();
    }, 100);
  }

  _flushSave() {
    if (!this.db || this._saveSuspended || !this._savePending) return Promise.resolve();
    if (this._saveInFlight) {
      // A write is already running: run again afterwards so the newest state
      // is not lost (the in-flight payload may predate the latest mutation).
      return this._saveInFlight.then(() => this._flushSave());
    }

    this._savePending = false;
    let buffer;
    try {
      buffer = new Uint8Array(this.db.export());
    } catch (e) {
      // sql.js refuses to export while a transaction is open; retry shortly.
      this._savePending = true;
      if (!this._saveTimer && !this._saveSuspended) {
        this._saveTimer = setTimeout(() => {
          this._saveTimer = null;
          this._flushSave();
        }, 500);
      }
      console.warn('Database export deferred:', e && e.message);
      return Promise.resolve();
    }

    const bridge = getElectronBridge();
    if (bridge) {
      this._saveInFlight = (async () => {
        try {
          const res = await bridge.invoke('db:write', buffer);
          if (res && res.success === false) {
            // Never fight a database restore in progress.
            this._savePending = false;
          }
        } catch (e) {
          this._savePending = true;
          console.warn('Database save failed:', e && e.message);
        }
      })();
    } else if (typeof window !== 'undefined') {
      this._saveInFlight = saveToIDB(buffer).catch(() => {});
    } else {
      this._saveInFlight = Promise.resolve();
    }

    return this._saveInFlight.finally(() => {
      this._saveInFlight = null;
      if (this._savePending && !this._saveSuspended) this._flushSave();
    });
  }

  /** Force the current in-memory state to disk (backups, imports, restore). */
  async flushToDisk() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._saveSuspended || !this.db) return;
    this._savePending = true;
    await this._flushSave();
    if (this._saveInFlight) await this._saveInFlight.catch(() => {});
  }

  /** Stop persisting this in-memory copy — used while a restore swaps the file. */
  suspendPersistence() {
    this._saveSuspended = true;
    this._savePending = false;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
  }

  resumePersistence() {
    this._saveSuspended = false;
  }

  _installUnloadFlush() {
    if (this._unloadFlushInstalled || typeof window === 'undefined') return;
    this._unloadFlushInstalled = true;
    window.addEventListener('beforeunload', () => {
      if (this._saveSuspended || !this._savePending || !this.db) return;
      try {
        const buffer = new Uint8Array(this.db.export());
        const bridge = getElectronBridge();
        if (bridge) {
          bridge.sendSync('db:write-sync', buffer);
          this._savePending = false;
        }
      } catch (e) {}
    });
  }

  _medicineColumns() {
    return [
      'id', 'trade_name', 'trade_name_ar', 'generic_name', 'barcode',
      'price_box', 'price_strip', 'strips_per_box', 'stock_boxes', 'stock_strips',
      'shelf', 'category', 'reorder_level', 'preferred_supplier', 'unit_type',
      'units_per_strip', 'price_unit', 'stock_units', 'expiry', 'source_code',
      'source_slug', 'description', 'uses'
    ];
  }

  // Convert one baked-catalog entry into the medicines table column order.
  // Stock fields are always zero: the shipped catalog is a price list, not inventory.
  _catalogItemToRow(item) {
    const priceBox = Number(item.priceBox) || 0;
    const priceStrip = Number(item.priceStrip) || 0;
    const units = Math.max(1, Number(item.unitsPerStrip) || 1);
    const strips = Math.max(1, Number(item.stripsPerBox) || 1);
    return [
      Number(item.id), String(item.tradeName || ''), String(item.tradeNameAr || item.tradeName || ''),
      item.genericName || null, item.barcode ? String(item.barcode).trim() : null,
      priceBox, priceStrip, strips, 0, 0, null, item.category || 'other', 5,
      item.supplier || null, item.unitType || 'tablets', units,
      Number(item.priceUnit) || 0, 0, null,
      item.sourceCode ? String(item.sourceCode) : String(item.id),
      item.sourceSlug || null, item.description || item.category || null, item.uses || null
    ];
  }

  // Read the baked-in fixed catalogue (ships with the app, zero stock).
  async _loadBakedCatalog() {
    const fileName = 'catalog-v1500.json';
    const fallbackName = 'catalog-v1423.json';
    let catalog = null;
    const bridge = getElectronBridge();
    if (bridge) {
      try {
        catalog = await bridge.invoke('catalog:read');
      } catch (e) {}
      if (!catalog && typeof window !== 'undefined' && window.require) {
        try {
          const fs = window.require('fs');
          const path = window.require('path');
          const dirs = [
            process.resourcesPath || '',
            path.join(__dirname, '../dist'),
            path.join(__dirname, '../public'),
            process.cwd(),
            path.join(process.cwd(), 'public'),
            path.join(process.cwd(), 'dist')
          ];
          const candidates = [];
          for (const d of dirs) { candidates.push(path.join(d, fileName)); }
          for (const d of dirs) { candidates.push(path.join(d, fallbackName)); }
          const hit = candidates.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
          if (hit) catalog = JSON.parse(fs.readFileSync(hit, 'utf8'));
        } catch (e) {
          console.warn('Catalog file read warning:', e);
        }
      }
    }
    if (!catalog && typeof window !== 'undefined') {
      for (const name of [fileName, fallbackName]) {
        try {
          const res = await fetch(`./${name}?t=` + Date.now(), { cache: 'no-store' });
          if (res.ok) { catalog = await res.json(); break; }
        } catch (e) {
          console.warn('Catalog fetch warning:', e);
        }
      }
    }
    if (!catalog || !Array.isArray(catalog.catalog) || catalog.catalog.length === 0) return null;
    return catalog;
  }

  async _runFullCatalogMigration() {
    const MIGRATION_KEY = 'full_catalog_v1500_applied';
    try {
      const meta = this.db.exec(`SELECT value FROM app_meta WHERE key = '${MIGRATION_KEY}' LIMIT 1`);
      if (meta.length && meta[0].values.length && meta[0].values[0][0] === '1') return;

      // Decide BEFORE loading catalog-v1500.json (29.6 MB). It used to be
      // parsed on every startup even when the database already had a catalogue
      // and transaction rows, which delayed login by seconds.
      const related = ['invoice_items', 'purchase_items', 'expiry_batches'];
      const relatedCounts = related.map((table) => {
        try { return { table, count: Number(this.db.exec(`SELECT COUNT(*) FROM ${table}`)[0].values[0][0]) }; }
        catch (e) { return { table, count: 0 }; }
      });
      let medicineCount = 0;
      try {
        medicineCount = Number(this.db.exec('SELECT COUNT(*) FROM medicines')[0].values[0][0]) || 0;
      } catch (e) {}
      if (relatedCounts.some((x) => x.count > 0) || medicineCount >= 20000) {
        // Nothing to replace: remember that so future launches skip the check
        // immediately instead of re-reading the bundled catalogue.
        this.db.run(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('${MIGRATION_KEY}', '1');`);
        this.saveToDisk();
        return;
      }

      const catalog = await this._loadBakedCatalog();
      if (!catalog) {
        console.warn('Full catalog migration skipped: catalog-v1500.json is unavailable.');
        return;
      }

      const bridge = getElectronBridge();
      try {
        if (bridge) await bridge.invoke('db:backup', 'catalog-before-replace');
      } catch (e) {
        console.warn('Catalog backup warning:', e);
      }

      const columns = this._medicineColumns();
      const placeholders = columns.map(() => '?').join(', ');
      const stmt = this.db.prepare(`INSERT INTO medicines (${columns.join(', ')}) VALUES (${placeholders})`);
      this.db.run('BEGIN TRANSACTION;');
      try {
        this.db.run('DELETE FROM medicines;');
        for (const item of catalog.catalog) {
          try { stmt.run(this._catalogItemToRow(item)); } catch (rowErr) {
            console.warn('Skipped catalog row', item && item.id, rowErr && rowErr.message);
          }
        }
        stmt.free();
        this.db.run(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('${MIGRATION_KEY}', '1');`);
        this.db.run('COMMIT;');
      } catch (e) {
        try { stmt.free(); } catch (freeErr) {}
        this.db.run('ROLLBACK;');
        throw e;
      }
      this.saveToDisk();
      console.log(`✅ Fixed medicine catalogue installed: ${catalog.catalog.length} rows (stock zeroed).`);
    } catch (e) {
      console.warn('Full catalog migration warning:', e);
    }
  }

  // Ensure tables exist
  createSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS medicines (
        id INTEGER PRIMARY KEY,
        trade_name TEXT NOT NULL,
        trade_name_ar TEXT NOT NULL,
        generic_name TEXT,
        barcode TEXT UNIQUE,
        price_box REAL NOT NULL,
        price_strip REAL NOT NULL,
        strips_per_box INTEGER DEFAULT 2,
        stock_boxes INTEGER DEFAULT 0,
        stock_strips INTEGER DEFAULT 0,
        shelf TEXT,
        category TEXT,
        reorder_level INTEGER DEFAULT 5,
        preferred_supplier TEXT,
        unit_type TEXT DEFAULT 'tablets',
        units_per_strip INTEGER DEFAULT 10,
        price_unit REAL DEFAULT 0,
        stock_units INTEGER DEFAULT 0,
        expiry TEXT,
        source_code TEXT,
        source_slug TEXT,
        description TEXT,
        uses TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_med_barcode ON medicines(barcode);
      CREATE INDEX IF NOT EXISTS idx_med_name ON medicines(trade_name);
      CREATE INDEX IF NOT EXISTS idx_med_name_ar ON medicines(trade_name_ar);

      CREATE TABLE IF NOT EXISTS suppliers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        contact_person TEXT,
        phone TEXT,
        hotline TEXT,
        balance REAL DEFAULT 0,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        address TEXT,
        credit_limit REAL DEFAULT 2000,
        balance REAL DEFAULT 0,
        notes TEXT,
        last_payment_date TEXT,
        last_payment_amount REAL
      );

      CREATE TABLE IF NOT EXISTS customer_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER,
        date_time TEXT,
        type TEXT,
        ref_no TEXT,
        description TEXT,
        debit REAL DEFAULT 0,
        credit REAL DEFAULT 0,
        balance REAL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY,
        shift_id TEXT,
        cashier_name TEXT,
        date_time TEXT,
        time_str TEXT,
        customer_name TEXT,
        customer_phone TEXT,
        payment_method TEXT,
        total_retail REAL,
        total_cost REAL,
        total_profit REAL,
        discount REAL DEFAULT 0,
        items_count INTEGER,
        status TEXT DEFAULT 'COMPLETED'
      );

      CREATE TABLE IF NOT EXISTS invoice_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id TEXT,
        medicine_id INTEGER,
        trade_name TEXT,
        trade_name_ar TEXT,
        is_strip INTEGER DEFAULT 0,
        unit_type TEXT DEFAULT 'box',
        quantity INTEGER,
        unit_price REAL,
        total_price REAL,
        unit_cost REAL,
        profit REAL
      );

      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        shift_number INTEGER,
        cashier_name TEXT,
        opened_at TEXT,
        closed_at TEXT,
        opening_cash REAL,
        cash_sales REAL DEFAULT 0,
        visa_sales REAL DEFAULT 0,
        instapay_sales REAL DEFAULT 0,
        credit_sales REAL DEFAULT 0,
        total_sales REAL DEFAULT 0,
        debt_collections REAL DEFAULT 0,
        petty_expenses REAL DEFAULT 0,
        expected_cash REAL DEFAULT 0,
        actual_cash REAL DEFAULT 0,
        discrepancy REAL DEFAULT 0,
        status TEXT DEFAULT 'OPEN'
      );

      CREATE TABLE IF NOT EXISTS purchases (
        id TEXT PRIMARY KEY,
        shift_id TEXT,
        supplier_id INTEGER,
        supplier_name TEXT,
        supplier_invoice_no TEXT,
        date_time TEXT,
        payment_method TEXT,
        total_retail REAL,
        total_discount REAL,
        net_total REAL,
        items_count INTEGER,
        status TEXT DEFAULT 'RECEIVED'
      );

      CREATE TABLE IF NOT EXISTS purchase_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchase_id TEXT,
        medicine_id INTEGER,
        trade_name TEXT,
        trade_name_ar TEXT,
        quantity INTEGER,
        bonus INTEGER DEFAULT 0,
        remainder_units INTEGER DEFAULT 0,
        price_box REAL,
        discount_pct REAL DEFAULT 0,
        net_box_price REAL,
        total_net REAL,
        batch_no TEXT,
        expiry TEXT
      );

      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id TEXT,
        date_time TEXT,
        amount REAL,
        reason TEXT,
        cashier_name TEXT
      );

      CREATE TABLE IF NOT EXISTS fixed_expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        amount REAL NOT NULL,
        expense_month TEXT NOT NULL,
        notes TEXT,
        created_by TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS system_license (
        id INTEGER PRIMARY KEY,
        machine_id TEXT NOT NULL,
        license_status TEXT NOT NULL,
        license_key TEXT,
        first_install_date TEXT,
        trial_days INTEGER DEFAULT 7,
        activated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS license_revocations (
        lid TEXT PRIMARY KEY,
        mid TEXT,
        reason TEXT,
        revoked_at TEXT,
        imported_at TEXT
      );

      CREATE TABLE IF NOT EXISTS app_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'cashier',
        is_active INTEGER DEFAULT 1,
        created_at TEXT,
        created_by TEXT,
        last_login TEXT,
        permissions TEXT DEFAULT '{}',
        is_owner INTEGER DEFAULT 0,
        must_change_password INTEGER DEFAULT 0,
        failed_attempts INTEGER DEFAULT 0,
        locked_until TEXT
      );

      -- Offline outbox: every state-changing operation is queued here.
      -- When the device is online the queue is uploaded (if a sync endpoint
      -- is configured) or archived locally, so no operation is ever lost.
      CREATE TABLE IF NOT EXISTS sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        action TEXT NOT NULL,
        payload TEXT,
        shift_id TEXT,
        created_at TEXT,
        synced INTEGER DEFAULT 0,
        attempts INTEGER DEFAULT 0,
        last_error TEXT,
        synced_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_pending ON sync_queue(synced, created_at);

      -- Supplier returns / disposal notes performed during a shift
      CREATE TABLE IF NOT EXISTS supplier_returns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id TEXT,
        supplier_name TEXT,
        amount REAL DEFAULT 0,
        items_count INTEGER DEFAULT 0,
        kind TEXT DEFAULT 'SUPPLIER_RETURN',
        details TEXT,
        date_time TEXT,
        cashier_name TEXT
      );

      -- 1. Customer Sales Returns / Refunds
      CREATE TABLE IF NOT EXISTS sale_refunds (
        id TEXT PRIMARY KEY,
        invoice_id TEXT,
        shift_id TEXT,
        original_shift_id TEXT,
        cashier_name TEXT,
        date_time TEXT,
        refund_amount REAL DEFAULT 0,
        reason TEXT,
        items_json TEXT
      );

      -- 2. Audit Trail Log
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_name TEXT,
        action TEXT,
        entity TEXT,
        entity_id TEXT,
        details TEXT,
        date_time TEXT
      );

      -- 3. Stock Take / Inventory Audits
      CREATE TABLE IF NOT EXISTS stock_takes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        created_at TEXT,
        status TEXT DEFAULT 'COMPLETED',
        total_items INTEGER DEFAULT 0,
        discrepancy_count INTEGER DEFAULT 0,
        net_difference_value REAL DEFAULT 0,
        auditor_name TEXT,
        notes TEXT
      );
    `);

    // Hot-path indexes. The app only had indexes on medicine names; every
    // report, shift audit and expiry lookup scanned whole tables instead. They
    // are created once and are no-ops on later launches.
    const indexStatements = [
      ['idx_invoices_date', 'CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(date_time)'],
      ['idx_invoices_shift', 'CREATE INDEX IF NOT EXISTS idx_invoices_shift ON invoices(shift_id)'],
      ['idx_invoice_items_invoice', 'CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id)'],
      ['idx_invoice_items_medicine', 'CREATE INDEX IF NOT EXISTS idx_invoice_items_medicine ON invoice_items(medicine_id)'],
      ['idx_purchase_items_purchase', 'CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items(purchase_id)'],
      ['idx_purchase_items_medicine', 'CREATE INDEX IF NOT EXISTS idx_purchase_items_medicine ON purchase_items(medicine_id)'],
      ['idx_purchase_items_expiry', 'CREATE INDEX IF NOT EXISTS idx_purchase_items_expiry ON purchase_items(expiry)'],
      ['idx_purchases_date', 'CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(date_time)'],
      ['idx_purchases_supplier', 'CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_id)'],
      ['idx_shifts_opened', 'CREATE INDEX IF NOT EXISTS idx_shifts_opened ON shifts(opened_at)'],
      ['idx_shifts_status', 'CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status)'],
      ['idx_expenses_shift', 'CREATE INDEX IF NOT EXISTS idx_expenses_shift ON expenses(shift_id)'],
      ['idx_expenses_date', 'CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date_time)'],
      ['idx_customers_phone', 'CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)'],
      ['idx_customers_name', 'CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name)'],
      ['idx_customer_ledger_customer', 'CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger(customer_id)'],
      ['idx_sale_refunds_invoice', 'CREATE INDEX IF NOT EXISTS idx_sale_refunds_invoice ON sale_refunds(invoice_id)'],
      ['idx_sale_refunds_shift', 'CREATE INDEX IF NOT EXISTS idx_sale_refunds_shift ON sale_refunds(shift_id)'],
      ['idx_audit_logs_date', 'CREATE INDEX IF NOT EXISTS idx_audit_logs_date ON audit_logs(date_time)'],
      ['idx_stock_takes_date', 'CREATE INDEX IF NOT EXISTS idx_stock_takes_date ON stock_takes(created_at)'],
      ['idx_supplier_returns_shift', 'CREATE INDEX IF NOT EXISTS idx_supplier_returns_shift ON supplier_returns(shift_id)'],
      ['idx_med_expiry', 'CREATE INDEX IF NOT EXISTS idx_med_expiry ON medicines(expiry)']
    ];
    let existingIndexes = new Set();
    try {
      const res = this.db.exec("SELECT name FROM sqlite_master WHERE type = 'index'");
      existingIndexes = new Set((res[0]?.values || []).map((row) => row[0]));
    } catch (e) {}
    let createdAnyIndex = false;
    for (const [indexName, indexSql] of indexStatements) {
      if (existingIndexes.has(indexName)) continue;
      try {
        this.db.run(indexSql);
        createdAnyIndex = true;
      } catch (indexErr) {
        // A very old database may not have every column yet; skip that index.
      }
    }
    // Persist new indexes once, otherwise they would be rebuilt on every launch.
    if (createdAnyIndex) this.saveToDisk();

    // Migration for customer loyalty points and partial payments
    try {
      this.db.run("ALTER TABLE customers ADD COLUMN loyalty_points INTEGER DEFAULT 0;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE invoices ADD COLUMN paid_cash REAL DEFAULT 0;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE invoices ADD COLUMN paid_credit REAL DEFAULT 0;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE invoices ADD COLUMN paid_card REAL DEFAULT 0;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE invoices ADD COLUMN discount_type TEXT DEFAULT 'FIXED';");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE invoices ADD COLUMN coupon_code TEXT;");
    } catch (e) {}

    // Migration safe check for shift_id in purchases
    try {
      this.db.run("ALTER TABLE purchases ADD COLUMN shift_id TEXT;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE sale_refunds ADD COLUMN original_shift_id TEXT;");
    } catch (e) {}

    // Migration: the cloud copy of the outbox is tracked separately from the
    // local one, so the LAN server can be complete while the permanent cloud
    // host is still waiting for the internet to come back.
    try {
      this.db.run("ALTER TABLE sync_queue ADD COLUMN cloud_synced INTEGER DEFAULT 0;");
    } catch (e) {}
    try {
      this.db.run("ALTER TABLE sync_queue ADD COLUMN cloud_synced_at TEXT;");
    } catch (e) {}

    // Migration: ensure new security columns exist in app_users
    try { this.db.run("ALTER TABLE app_users ADD COLUMN is_owner INTEGER DEFAULT 0;"); } catch (e) {}
    try { this.db.run("ALTER TABLE app_users ADD COLUMN must_change_password INTEGER DEFAULT 0;"); } catch (e) {}
    try { this.db.run("ALTER TABLE app_users ADD COLUMN failed_attempts INTEGER DEFAULT 0;"); } catch (e) {}
    try { this.db.run("ALTER TABLE app_users ADD COLUMN locked_until TEXT;"); } catch (e) {}

    // Migration: multi-unit inventory columns in medicines & invoice_items
    try { this.db.run("ALTER TABLE medicines ADD COLUMN unit_type TEXT DEFAULT 'tablets';"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN units_per_strip INTEGER DEFAULT 10;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN price_unit REAL DEFAULT 0;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN stock_units INTEGER DEFAULT 0;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN expiry TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN source_code TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN source_slug TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN description TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE medicines ADD COLUMN uses TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE invoice_items ADD COLUMN unit_type TEXT DEFAULT 'box';"); } catch (e) {}
    try { this.db.run("ALTER TABLE invoice_items ADD COLUMN batch_no TEXT;"); } catch (e) {}
    try { this.db.run("ALTER TABLE invoice_items ADD COLUMN expiry TEXT;"); } catch (e) {}

    // Migration: freeze the real net cost per box (after supplier discount AND
    // bonus) on each purchase line. batch quantity/bonus are mutated by FEFO,
    // so deriving the cost from them after the first sale drifts upward.
    try { this.db.run("ALTER TABLE purchase_items ADD COLUMN unit_net_cost REAL;"); } catch (e) {}
    try { this.db.run("ALTER TABLE purchase_items ADD COLUMN remainder_units INTEGER DEFAULT 0;"); } catch (e) {}
    try {
      this.db.run(`
        UPDATE purchase_items
        SET unit_net_cost = ROUND(
          CASE
            WHEN COALESCE(total_net, 0) > 0 AND (COALESCE(quantity,0) + COALESCE(bonus,0)) > 0
              THEN total_net / (quantity + bonus)
            ELSE COALESCE(net_box_price, price_box, 0) * COALESCE(quantity,0) /
                 NULLIF(COALESCE(quantity,0) + COALESCE(bonus,0), 0)
          END, 4)
        WHERE unit_net_cost IS NULL
          AND COALESCE(net_box_price, price_box, 0) > 0
          AND (COALESCE(quantity,0) + COALESCE(bonus,0)) > 0
      `);
      // Fully depleted legacy batches have no ratio left; their net box price
      // is the closest stable estimate.
      this.db.run(`
        UPDATE purchase_items
        SET unit_net_cost = COALESCE(net_box_price, price_box, 0)
        WHERE unit_net_cost IS NULL
          AND COALESCE(net_box_price, price_box, 0) > 0
          AND (COALESCE(quantity,0) + COALESCE(bonus,0)) <= 0
      `);
    } catch (e) {}

    // Migration safe check for setup_completed and legacy admin
    this._runUserMigration();
    this._runMedicineDosageUnitMigration();
    this._initSettingsTable();
  }

  _initSettingsTable() {
    try {
      this.db.run(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT
        );
      `);
    } catch (e) {}
  }

  async getSettings() {
    await this.init();
    try {
      this._initSettingsTable();
      const res = this.db.exec("SELECT value FROM app_settings WHERE key = 'general_settings' LIMIT 1");
      if (res && res.length && res[0].values && res[0].values.length) {
        const val = JSON.parse(res[0].values[0][0]);
        return { ...DEFAULT_SETTINGS, ...val };
      }
    } catch (e) {
      console.warn('Could not read settings from DB:', e);
    }
    // Fallback to localStorage
    if (typeof localStorage !== 'undefined') {
      try {
        const saved = JSON.parse(localStorage.getItem('PHARMACY_SETTINGS') || '{}');
        if (saved && Object.keys(saved).length > 0) return { ...DEFAULT_SETTINGS, ...saved };
      } catch (e) {}
    }
    return { ...DEFAULT_SETTINGS };
  }

  async saveSettings(settings) {
    await this.init();
    this._requireAuth();
    try {
      this._initSettingsTable();
      const json = JSON.stringify(settings);
      const stmt = this.db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('general_settings', ?)");
      stmt.run([json]);
      stmt.free();
      this.saveToDisk();
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('PHARMACY_SETTINGS', json);
      }
      return { success: true };
    } catch (e) {
      console.error('Error saving settings to SQLite:', e);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('PHARMACY_SETTINGS', JSON.stringify(settings));
      }
      return { success: false, error: e.message };
    }
  }

  _runMedicineDosageUnitMigration() {
    try {
      const metaRes = this.db.exec("SELECT value FROM app_meta WHERE key = 'dosage_units_classified_v1' LIMIT 1");
      if (metaRes.length > 0 && metaRes[0].values.length > 0 && metaRes[0].values[0][0] === '1') {
        return; // Already migrated
      }

      const rows = this.db.exec('SELECT id, trade_name, trade_name_ar, price_box FROM medicines');
      if (!rows || !rows.length || !rows[0].values.length) return;

      const classify = (tn, tnar) => {
        const text = ((tn || '') + ' ' + (tnar || '')).toLowerCase();
        if (text.includes('eye drop') || text.includes('ear drop') || text.includes('nasal drop') || text.includes('oral drop') || text.includes('قطرة') || text.includes('قطارة') || text.includes('نقط ') || text.includes('drops')) {
          return 'droppers';
        }
        if (text.includes('spray') || text.includes('بخاخ') || text.includes('inhaler') || text.includes('استنشاق') || text.includes('aerosol') || text.includes('بخاخة')) {
          return 'sprays';
        }
        if (text.includes('sachet') || text.includes('كيس') || text.includes('أكياس') || text.includes('فوار') || text.includes('efferv') || text.includes('granule') || text.includes('ساشيت') || text.includes('حبيبات فوارة')) {
          return 'sachets';
        }
        if (text.includes('supp') || text.includes('لبوس') || text.includes('قمع') || text.includes('أقماع') || text.includes('ovule') || text.includes('بويضة مهبلية')) {
          return 'suppositories';
        }
        if (text.includes('amp') || text.includes('أمبول') || text.includes('امبول') || text.includes('vial') || text.includes('فيال') || text.includes('حقن') || text.includes('سيرينج') || text.includes('syringe') || text.includes('cartridge') || text.includes('خرطوشة') || text.includes('inj') || text.includes('infusion') || text.includes('حقنة')) {
          if (text.includes('vial') || text.includes('فيال')) return 'vials';
          return 'ampoules';
        }
        if ((text.includes('cap') && !text.includes('caplet')) || text.includes('كبسول') || text.includes('softgel') || text.includes('soft gel')) {
          return 'capsules';
        }
        if (text.includes('cream') || text.includes('كريم') || text.includes('ointment') || text.includes('مرهم') || text.includes(' gel') || text.includes('جل ') || text.includes('tube') || text.includes('أنبوبة') || text.includes('انبوبة') || text.includes('دهان') || text.includes('paste') || text.includes('معجون')) {
          return 'tubes';
        }
        if (text.includes('syrup') || text.includes('شراب') || text.includes('susp') || text.includes('معلق') || text.includes('bottle') || text.includes('زجاجة') || text.includes('liquid') || text.includes('سائل') || text.includes('solution') || text.includes('محلول') || text.includes('mouthwash') || text.includes('غسول') || text.includes('lotion') || text.includes('لوشن') || text.includes('elixir') || text.includes('شامبو') || text.includes('shampoo')) {
          return 'bottles';
        }
        return 'tablets';
      };

      const extractCounts = (tn, tnar, unitType) => {
        const str = ((tn || '') + ' ' + (tnar || '')).toLowerCase();
        if (unitType === 'bottles' || unitType === 'tubes' || unitType === 'droppers' || unitType === 'sprays') {
          return { strips_per_box: 1, units_per_strip: 1 };
        }
        const countMatch = str.match(/(\d+)\s*(sachet|كيس|أكياس|amp|أمبول|امبول|supp|لبوس|vial|فيال|tab|قرص|cap|كبسول)/i);
        const totalItems = countMatch ? parseInt(countMatch[1], 10) : null;
        if (unitType === 'ampoules' || unitType === 'vials') {
          return { strips_per_box: 1, units_per_strip: totalItems || 3 };
        }
        if (unitType === 'sachets') {
          return { strips_per_box: 1, units_per_strip: totalItems || 10 };
        }
        if (unitType === 'tablets' || unitType === 'capsules') {
          let strips = 2;
          let units = 10;
          if (totalItems) {
            if (totalItems >= 30) {
              strips = 3;
              units = Math.round(totalItems / 3);
            } else if (totalItems >= 20) {
              strips = 2;
              units = Math.round(totalItems / 2);
            } else if (totalItems >= 10) {
              strips = totalItems <= 10 ? 1 : 2;
              units = totalItems <= 10 ? totalItems : Math.round(totalItems / 2);
            } else {
              strips = 1;
              units = totalItems;
            }
          }
          return { strips_per_box: strips, units_per_strip: units };
        }
        return { strips_per_box: 1, units_per_strip: totalItems || 1 };
      };

      this.db.run('BEGIN TRANSACTION;');
      const stmt = this.db.prepare('UPDATE medicines SET unit_type = ?, strips_per_box = ?, units_per_strip = ?, price_strip = ?, price_unit = ? WHERE id = ?');
      for (const [id, tn, tnar, priceBox] of rows[0].values) {
        const unitType = classify(tn, tnar);
        const counts = extractCounts(tn, tnar, unitType);
        const pBox = Number(priceBox) || 0;
        const strips = counts.strips_per_box;
        const units = counts.units_per_strip;

        let pStrip = pBox;
        let pUnit = pBox;
        if (unitType === 'tablets' || unitType === 'capsules' || unitType === 'suppositories') {
          pStrip = strips > 0 ? parseFloat((pBox / strips).toFixed(2)) : pBox;
          pUnit = (strips * units) > 0 ? parseFloat((pBox / (strips * units)).toFixed(2)) : pStrip;
        } else if (unitType === 'ampoules' || unitType === 'vials' || unitType === 'sachets') {
          pStrip = pBox;
          pUnit = units > 0 ? parseFloat((pBox / units).toFixed(2)) : pBox;
        }
        stmt.run([unitType, strips, units, pStrip, pUnit, id]);
      }
      stmt.free();
      this.db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('dosage_units_classified_v1', '1');");
      this.db.run('COMMIT;');
      this.saveToDisk();
      console.log('✅ Medicine dosage unit classification migration completed successfully.');
    } catch (e) {
      console.warn('Medicine dosage unit migration warning:', e);
    }
  }

  _runUserMigration() {
    try {
      const usersRes = this.db.exec("SELECT id, username, created_by, password_hash, is_owner FROM app_users");
      const users = this._formatRows(usersRes);
      if (users && users.length > 0) {
        // Mark setup_completed = 1 since users already exist
        this.db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('setup_completed', '1');");

        // Ensure at least one admin has is_owner = 1
        const hasOwner = users.some(u => u.is_owner === 1);
        if (!hasOwner) {
          const firstAdmin = users.find(u => u.role === 'admin') || users[0];
          if (firstAdmin) {
            this.db.run(`UPDATE app_users SET is_owner = 1 WHERE id = ${firstAdmin.id}`);
          }
        }

        }
    } catch (e) {
      console.warn('User migration error:', e);
    }
  }

  // Simple deterministic password hash (SHA-256-like using btoa for offline use)
  setCurrentUser(user) {
    this._currentUser = user || null;
  }

  clearCurrentUser() {
    this._currentUser = null;
  }

  _requireAuth() {
    if (!this._currentUser) {
      throw new Error('يجب تسجيل الدخول أولاً لتنفيذ هذه العملية.');
    }
    return this._currentUser;
  }

  _requirePermission(key) {
    const user = this._requireAuth();
    if (user.role === 'admin') return;
    const perms = user.permissions || {};
    if (perms[key] !== true) {
      throw new Error(`عذراً، ليس لديك الصلاحية الكافية لتنفيذ هذه العملية (${key}).`);
    }
  }

  /**
   * Applies a credit amount to a customer inside the caller's transaction.
   * Creates the customer when missing, enforces the credit ceiling in the
   * SERVICE layer (not only in POSView), updates the balance and writes the
   * matching DEBIT row in customer_ledger so the SQL consistency check
   * (balance = SUM(debit - credit)) always holds.
   */
  _findCustomerForCredit(customerName, customerPhone, customerId = null) {
    const numId = Number(customerId);
    if (Number.isFinite(numId) && numId > 0) {
      const byId = this._formatRows(
        this.db.exec('SELECT id, name, phone, balance, credit_limit FROM customers WHERE id = ? LIMIT 1', [numId])
      );
      if (byId.length > 0) return byId[0];
    }

    const cleanPhone = String(customerPhone || '').trim();
    const hasRealPhone = cleanPhone !== '' && cleanPhone !== '-';
    if (hasRealPhone) {
      const byPhone = this._formatRows(
        this.db.exec('SELECT id, name, phone, balance, credit_limit FROM customers WHERE TRIM(phone) = ? LIMIT 1', [cleanPhone])
      );
      if (byPhone.length > 0) return byPhone[0];
    }

    const safeName = String(customerName || '').trim();
    if (!safeName) return null;

    if (hasRealPhone) {
      // Never match another customer with the same name but a different phone number
      const byNameAndNoPhone = this._formatRows(
        this.db.exec(
          "SELECT id, name, phone, balance, credit_limit FROM customers WHERE name = ? AND (phone IS NULL OR TRIM(phone) = '' OR TRIM(phone) = '-' OR TRIM(phone) = ?) LIMIT 1",
          [safeName, cleanPhone]
        )
      );
      return byNameAndNoPhone[0] || null;
    }

    const byName = this._formatRows(
      this.db.exec('SELECT id, name, phone, balance, credit_limit FROM customers WHERE name = ? LIMIT 1', [safeName])
    );
    return byName[0] || null;
  }

  _applyCreditCharge(customerName, customerPhone, amount, refNo, dateTime, description, customerId = null) {
    const charge = Number(amount) || 0;
    if (charge <= 0) return null;

    const safeName = String(customerName || '').trim() || 'عميل نقدي';
    const cleanPhone = String(customerPhone || '').trim();
    let customer = this._findCustomerForCredit(safeName, cleanPhone, customerId);
    if (!customer) {
      this.db.run(
        `INSERT INTO customers (name, phone, address, credit_limit, balance, notes) VALUES (?, ?, ?, ?, 0, ?)`,
        [safeName, cleanPhone === '-' ? '' : cleanPhone, '', 2000, 'عميل آجل']
      );
      customer = this._findCustomerForCredit(safeName, cleanPhone, null);
    }
    if (!customer) throw new Error('تعذر العثور على العميل أو إنشاؤه.');

    const currentBalance = Number(customer.balance) || 0;
    const creditLimit = Number(customer.credit_limit) || 0;
    const newBalance = Math.round((currentBalance + charge) * 100) / 100;

    // A zero/negative limit means "no ceiling configured".
    if (creditLimit > 0 && newBalance > creditLimit + 0.009) {
      const available = Math.max(0, Math.round((creditLimit - currentBalance) * 100) / 100);
      throw new Error(
        `لا يمكن إتمام البيع الآجل: إجمالي مديونية العميل [${safeName}] سيصبح ${newBalance.toFixed(2)} ج.م وهو يتجاوز سقف الائتمان ${creditLimit.toFixed(2)} ج.م. المتاح على الحساب: ${available.toFixed(2)} ج.م فقط.`
      );
    }

    this.db.run(`UPDATE customers SET balance = ? WHERE id = ?`, [newBalance, customer.id]);
    this.db.run(
      `INSERT INTO customer_ledger (customer_id, date_time, type, ref_no, description, debit, credit, balance)
       VALUES (?, ?, 'SALE', ?, ?, ?, 0, ?)`,
      [customer.id, dateTime || new Date().toISOString(), refNo || '', description || 'بيع آجل', charge, newBalance]
    );

    return { id: customer.id, newBalance };
  }

  /**
   * Reverses part of a customer debt (credit refund) and writes the matching
   * CREDIT row in customer_ledger. Caps credit at remainingDebt so
   * SUM(debit - credit) === customers.balance >= 0, returning excessCash
   * for cash payout from the open shift.
   */
  _applyCreditRefund(customerName, amount, refNo, dateTime, description, { customerId = null, customerPhone = '' } = {}) {
    const refund = Math.round((Number(amount) || 0) * 100) / 100;
    if (refund <= 0) return { id: null, creditApplied: 0, excessCash: 0, newBalance: 0 };

    const customer = this._findCustomerForCredit(customerName, customerPhone, customerId);
    if (!customer) return { id: null, creditApplied: 0, excessCash: refund, newBalance: 0 };

    const remainingDebt = Math.max(0, Math.round((Number(customer.balance) || 0) * 100) / 100);
    const creditApplied = Math.min(refund, remainingDebt);
    const excessCash = Math.round((refund - creditApplied) * 100) / 100;
    const newBalance = Math.round((remainingDebt - creditApplied) * 100) / 100;

    if (creditApplied > 0) {
      this.db.run(`UPDATE customers SET balance = ? WHERE id = ?`, [newBalance, customer.id]);
      this.db.run(
        `INSERT INTO customer_ledger (customer_id, date_time, type, ref_no, description, debit, credit, balance)
         VALUES (?, ?, 'REFUND', ?, ?, 0, ?, ?)`,
        [customer.id, dateTime || new Date().toISOString(), refNo || '', description || 'مرتجع آجل', creditApplied, newBalance]
      );
    }

    if (excessCash > 0) {
      this.db.run(
        `INSERT INTO customer_ledger (customer_id, date_time, type, ref_no, description, debit, credit, balance)
         VALUES (?, ?, 'CASH_REFUND', ?, ?, 0, 0, ?)`,
        [
          customer.id,
          dateTime || new Date().toISOString(),
          refNo || '',
          `${description || 'مرتجع'} (صرف نقدي للعميل ${excessCash.toFixed(2)} ج.م)`,
          newBalance
        ]
      );
    }

    return { id: customer.id, creditApplied, excessCash, newBalance };
  }


  // --- SETUP STATE & OWNER CREATION API ---

  async getSetupState() {
    await this.init();
    try {
      const metaRes = this.db.exec("SELECT value FROM app_meta WHERE key = 'setup_completed' LIMIT 1");
      const isCompleted = metaRes.length > 0 && metaRes[0].values.length > 0 && metaRes[0].values[0][0] === '1';

      const userCountRes = this.db.exec("SELECT COUNT(*) FROM app_users");
      const userCount = (userCountRes.length > 0 && userCountRes[0].values.length > 0) ? Number(userCountRes[0].values[0][0]) : 0;

      return {
        needsSetup: !isCompleted && userCount === 0,
        setupCompleted: isCompleted,
        userCount
      };
    } catch (e) {
      console.warn('getSetupState error:', e);
      return { needsSetup: false, setupCompleted: true, userCount: 1 };
    }
  }

  async createOwner({ full_name, username, password }) {
    await this.init();
    const safeUser = String(username || '').trim();
    const safeName = String(full_name || '').trim();

    if (!safeUser || !safeName || !password) {
      return { success: false, error: 'يرجى ملء جميع الحقول المطلوبة لإنشاء حساب المالك.' };
    }

    if (!/^[a-zA-Z0-9._-]+$/.test(safeUser) || safeUser.length < 3 || safeUser.length > 32) {
      return { success: false, error: 'اسم المستخدم يجب أن يتراوح بين 3 و32 حرفاً إنجليزياً أو أرقاماً فقط.' };
    }

    const policy = validatePasswordPolicy(password, safeUser);
    if (!policy.valid) {
      return { success: false, error: policy.error };
    }

    const state = await this.getSetupState();
    if (state.setupCompleted || state.userCount > 0) {
      return { success: false, error: 'تم إعداد النظام مسبقاً ولا يمكن إنشاء حساب مالك جديد.' };
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      const hashed = await hashPassword(password);
      const ownerPerms = normalizePermissions('admin', {});

      const stmt = this.db.prepare(`
        INSERT INTO app_users (username, password_hash, full_name, role, is_active, created_at, created_by, permissions, is_owner, must_change_password)
        VALUES (?, ?, ?, 'admin', 1, ?, 'SELF_SETUP', ?, 1, 0)
      `);
      stmt.run([
        safeUser,
        hashed,
        safeName,
        new Date().toISOString(),
        JSON.stringify(ownerPerms)
      ]);
      stmt.free();

      this.db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('setup_completed', '1');");
      this._recordAuditLogInternal(safeUser, 'OWNER_CREATE', 'app_users', safeUser, `إنشاء حساب المالك والمدير العام لأول مرة [${safeUser}]`);

      this.db.run('COMMIT;');
      this.saveToDisk();

      const userRes = this.db.exec(`SELECT * FROM app_users WHERE username = '${safeUser.replace(/'/g, "''")}' LIMIT 1`);
      const user = this._formatRows(userRes)[0];
      const { password_hash, ...safeUserObj } = user;
      const loggedUser = { ...safeUserObj, permissions: ownerPerms };
      this.setCurrentUser(loggedUser);

      return { success: true, user: loggedUser };
    } catch (err) {
      this.db.run('ROLLBACK;');
      return { success: false, error: err.message || 'حدث خطأ أثناء إنشاء حساب المالك.' };
    }
  }

  // --- USER MANAGEMENT API ---

  async loginUser(username, password) {
    await this.init();
    const safeUser = String(username).trim();
    if (!safeUser || !password) {
      return { success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' };
    }

    const res = this.db.exec(`
      SELECT * FROM app_users 
      WHERE username = '${safeUser.replace(/'/g, "''")}' COLLATE NOCASE 
      LIMIT 1
    `);
    const rows = this._formatRows(res);
    if (!rows || rows.length === 0) {
      // Unified error message preventing user enumeration
      return { success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' };
    }

    const user = rows[0];

    // Check account status
    if (user.is_active === 0) {
      return { success: false, error: 'تم تعطيل هذا الحساب. يرجى مراجعة إدارة الصيدلية.' };
    }

    // Rate Limiting & Account Lock check
    const now = Date.now();
    if (user.locked_until) {
      const lockUntil = new Date(user.locked_until).getTime();
      if (now < lockUntil) {
        const remainingSec = Math.ceil((lockUntil - now) / 1000);
        return { success: false, error: `تم قفل الحساب مؤقتاً لتكرار المحاولات الخاطئة. يرجى الانتظار ${remainingSec} ثانية.` };
      }
    }

    // Verify password securely
    const check = await verifyPassword(password, user.password_hash);
    if (!check.valid) {
      const newAttempts = (Number(user.failed_attempts) || 0) + 1;
      let lockStmt = '';
      if (newAttempts >= 5) {
        const lockUntilIso = new Date(now + 60000).toISOString();
        lockStmt = `, locked_until = '${lockUntilIso}', failed_attempts = 0`;
      } else {
        lockStmt = `, failed_attempts = ${newAttempts}`;
      }
      this.db.run(`UPDATE app_users SET id = ${user.id} ${lockStmt} WHERE id = ${user.id}`);
      this.saveToDisk();

      if (newAttempts >= 5) {
        return { success: false, error: 'تم تجاوز الحد الأقصى للمحاولات الخاطئة (5). تم قفل الحساب لمدة 60 ثانية.' };
      }
      return { success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' };
    }

    // Success: Reset rate limit counters and re-hash legacy password if needed
    let updateSql = `UPDATE app_users SET last_login = '${new Date().toISOString()}', failed_attempts = 0, locked_until = NULL`;
    if (check.needsRehash) {
      const newHash = await hashPassword(password);
      const stmt = this.db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?');
      stmt.run([newHash, user.id]);
      stmt.free();
    }
    this.db.run(`${updateSql} WHERE id = ${user.id}`);
    this.saveToDisk();

    const { password_hash, ...safeUser2 } = user;
    let permissions = {};
    try { permissions = JSON.parse(user.permissions || '{}'); } catch (e) {}
    permissions = normalizePermissions(user.role, permissions);
    const loggedUser = { ...safeUser2, permissions };
    this.setCurrentUser(loggedUser);
    return { success: true, user: loggedUser };
  }

  async changeUserPassword(userId, newPassword) {
    await this.init();
    // Fail closed and stop privilege escalation: only owners can change
    // someone else's password; every other user may change only their own.
    const actor = this._requireAuth();
    const targetId = Number(userId);
    if (actor.role !== 'admin' && Number(actor.id) !== targetId) {
      throw new Error('عذراً، لا يمكنك تغيير كلمة مرور مستخدم آخر.');
    }
    const userRes = this.db.exec('SELECT * FROM app_users WHERE id = ? LIMIT 1', [targetId]);
    const users = this._formatRows(userRes);
    if (!users.length) return { success: false, error: 'المستخدم غير موجود.' };
    const user = users[0];

    if (Number(actor.id) !== targetId) {
      const escalCheck = canManageUser({
        actor,
        targetUser: user,
        action: 'update'
      });
      if (!escalCheck.allowed) {
        return { success: false, error: escalCheck.error };
      }
    }

    const policy = validatePasswordPolicy(newPassword, user.username);
    if (!policy.valid) return { success: false, error: policy.error };

    const hashed = await hashPassword(newPassword);
    const stmt = this.db.prepare(`UPDATE app_users SET password_hash = ?, must_change_password = 0 WHERE id = ?`);
    stmt.run([hashed, user.id]);
    stmt.free();

    this._recordAuditLogInternal(user.username, 'USER_PASSWORD_CHANGE', 'app_users', user.username, `تغيير كلمة المرور للمستخدم [${user.username}]`);
    this.saveToDisk();
    return { success: true, message: 'تم تحديث كلمة المرور بنجاح.' };
  }

  /**
   * Resets a user's password using the pharmacy's unique recovery code
   * embedded as `rkh` in the active LIC2 license token.
   */
  async resetPasswordWithRecoveryCode({
    username = '',
    recoveryCode = '',
    newPassword = '',
    machineId = '',
    expectedRkh = ''
  } = {}) {
    await this.init();

    const cleanExpected = String(expectedRkh || '').trim().toLowerCase();
    if (!cleanExpected) {
      return {
        success: false,
        error: 'لم يتم تعيين كود استعادة كلمة مرور في ترخيص هذه الصيدلية.'
      };
    }

    const actualHash = await computeRecoveryCodeHash(machineId, recoveryCode);
    if (!actualHash || actualHash.length !== cleanExpected.length) {
      return { success: false, error: 'كود إعادة تعيين كلمة السر غير صحيح.' };
    }

    let diff = 0;
    for (let i = 0; i < actualHash.length; i++) {
      diff |= actualHash.charCodeAt(i) ^ cleanExpected.charCodeAt(i);
    }
    if (diff !== 0) {
      return { success: false, error: 'كود إعادة تعيين كلمة السر غير صحيح.' };
    }

    const safeUsername = String(username || '').trim();
    let targetRows = [];
    if (safeUsername) {
      const res = this.db.exec(
        'SELECT * FROM app_users WHERE username = ? COLLATE NOCASE LIMIT 1',
        [safeUsername]
      );
      targetRows = this._formatRows(res);
      if (!targetRows.length) {
        return { success: false, error: 'المستخدم غير موجود.' };
      }
    } else {
      const res = this.db.exec(
        "SELECT * FROM app_users WHERE (is_owner = 1 OR role = 'admin') ORDER BY is_owner DESC, id ASC LIMIT 1"
      );
      targetRows = this._formatRows(res);
      if (!targetRows.length) {
        return { success: false, error: 'لم يتم العثور على حساب المدير أو المالك.' };
      }
    }

    const targetUser = targetRows[0];
    const policy = validatePasswordPolicy(newPassword, targetUser.username);
    if (!policy.valid) {
      return { success: false, error: policy.error };
    }

    const hashed = await hashPassword(newPassword);
    const stmt = this.db.prepare(
      'UPDATE app_users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 0 WHERE id = ?'
    );
    stmt.run([hashed, targetUser.id]);
    stmt.free();

    this._recordAuditLogInternal(
      targetUser.username,
      'PASSWORD_RESET_RECOVERY_CODE',
      'app_users',
      targetUser.username,
      `إعادة تعيين كلمة المرور عبر كود استعادة الترخيص للمستخدم [${targetUser.username}]`
    );
    await this.flushToDisk();

    return { success: true, username: targetUser.username };
  }

  async getUsers() {
    await this.init();
    const res = this.db.exec(`SELECT id, username, full_name, role, is_active, created_at, last_login, permissions, is_owner, must_change_password FROM app_users ORDER BY id ASC`);
    const rows = this._formatRows(res);
    return rows.map(u => {
      let permissions = {};
      try { permissions = JSON.parse(u.permissions || '{}'); } catch (e) {}
      permissions = normalizePermissions(u.role, permissions);
      return { ...u, permissions };
    });
  }

  async createUser({ username, password, full_name, role = 'cashier', permissions = {}, created_by = 'admin', actor = null }) {
    await this.init();
    const effectiveActor = actor || this._currentUser || null;
    const safeUsername = String(username).trim();

    if (!safeUsername || !password || !full_name) {
      return { success: false, error: 'يجب ملء جميع الحقول المطلوبة.' };
    }

    if (!/^[a-zA-Z0-9._-]+$/.test(safeUsername) || safeUsername.length < 3 || safeUsername.length > 32) {
      return { success: false, error: 'اسم المستخدم يجب أن يتراوح بين 3 و32 حرفاً إنجليزياً أو أرقاماً فقط.' };
    }

    const policy = validatePasswordPolicy(password, safeUsername);
    if (!policy.valid) {
      return { success: false, error: policy.error };
    }

    // Role Escalation Check
    const escalCheck = canManageUser({
      actor: effectiveActor,
      action: 'create',
      requestedRole: role,
      requestedPermissions: permissions
    });
    if (!escalCheck.allowed) {
      return { success: false, error: escalCheck.error };
    }

    // Check username uniqueness
    const existing = this.db.exec(`SELECT id FROM app_users WHERE username = '${safeUsername.replace(/'/g,"''")}' COLLATE NOCASE`);
    if (existing.length > 0 && existing[0].values.length > 0) {
      return { success: false, error: 'اسم المستخدم موجود مسبقاً. اختر اسماً آخر.' };
    }

    const defaultPermissions = normalizePermissions(role, permissions);
    const hashed = await hashPassword(password);

    const stmt = this.db.prepare(`
      INSERT INTO app_users (username, password_hash, full_name, role, is_active, created_at, created_by, permissions, is_owner, must_change_password)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, 0, 0)
    `);
    stmt.run([
      safeUsername,
      hashed,
      String(full_name).trim(),
      role,
      new Date().toISOString(),
      created_by,
      JSON.stringify(defaultPermissions)
    ]);
    stmt.free();
    this._recordAuditLogInternal(created_by, 'USER_CREATE', 'app_users', safeUsername, `إنشاء مستخدم جديد [${safeUsername}] بدور [${role}]`);
    this.saveToDisk();
    return { success: true, message: `تم إنشاء حساب "${safeUsername}" بنجاح.` };
  }

  async updateUser({ id, full_name, role, is_active, permissions, newPassword, updated_by = 'admin', actor = null }) {
    await this.init();
    const safeId = Number(id);
    if (!Number.isInteger(safeId) || safeId <= 0) {
      return { success: false, error: 'معرف المستخدم غير صالح.' };
    }
    const effectiveActor = actor || this._currentUser || null;

    const userRes = this.db.exec(`SELECT * FROM app_users WHERE id = ?`, [safeId]);
    const targetUser = this._formatRows(userRes)[0];
    if (!targetUser) return { success: false, error: 'المستخدم غير موجود.' };

    const adminsRes = this.db.exec(`SELECT id FROM app_users WHERE role = 'admin' AND is_active = 1`);
    const totalAdminsCount = this._formatRows(adminsRes).length;

    const escalCheck = canManageUser({
      actor: effectiveActor,
      targetUser,
      action: 'update',
      requestedRole: role,
      requestedPermissions: permissions,
      requestedIsActive: is_active,
      totalAdminsCount
    });
    if (!escalCheck.allowed) {
      return { success: false, error: escalCheck.error };
    }

    if (newPassword) {
      const policy = validatePasswordPolicy(newPassword, targetUser.username);
      if (!policy.valid) return { success: false, error: policy.error };
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      const setParts = [];
      const params = [];
      if (full_name !== undefined) {
        setParts.push('full_name = ?');
        params.push(String(full_name));
      }
      if (role !== undefined) {
        setParts.push('role = ?');
        params.push(String(role));
      }
      if (is_active !== undefined) {
        setParts.push('is_active = ?');
        params.push(is_active ? 1 : 0);
      }
      if (permissions !== undefined) {
        setParts.push('permissions = ?');
        params.push(JSON.stringify(permissions));
      }

      if (setParts.length > 0) {
        params.push(safeId);
        this.db.run(`UPDATE app_users SET ${setParts.join(', ')} WHERE id = ?`, params);
      }

      if (newPassword) {
        const hashed = await hashPassword(newPassword);
        const stmt = this.db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?');
        stmt.run([hashed, safeId]);
        stmt.free();
      }

      this._recordAuditLogInternal(updated_by, 'USER_UPDATE', 'app_users', String(safeId), `تعديل بيانات المستخدم #${safeId}`);
      this.db.run('COMMIT;');
      this.saveToDisk();
      return { success: true, message: 'تم تحديث بيانات المستخدم بنجاح.' };
    } catch (e) {
      this.db.run('ROLLBACK;');
      return { success: false, error: e.message || 'حدث خطأ أثناء تعديل المستخدم.' };
    }
  }

  async deleteUser(id, deleted_by = 'admin', actor = null) {
    await this.init();
    const safeId = Number(id);
    if (!Number.isInteger(safeId) || safeId <= 0) {
      return { success: false, error: 'معرف المستخدم غير صالح.' };
    }
    const effectiveActor = actor || this._currentUser || null;

    const userRes = this.db.exec(`SELECT * FROM app_users WHERE id = ?`, [safeId]);
    const targetUser = this._formatRows(userRes)[0];
    if (!targetUser) return { success: false, error: 'المستخدم غير موجود.' };

    const adminsRes = this.db.exec(`SELECT id FROM app_users WHERE role = 'admin' AND is_active = 1`);
    const totalAdminsCount = this._formatRows(adminsRes).length;

    const escalCheck = canManageUser({
      actor: effectiveActor,
      targetUser,
      action: 'delete',
      totalAdminsCount
    });
    if (!escalCheck.allowed) {
      return { success: false, error: escalCheck.error };
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run(`DELETE FROM app_users WHERE id = ?`, [safeId]);
      this._recordAuditLogInternal(deleted_by, 'USER_DELETE', 'app_users', String(safeId), `حذف المستخدم [${targetUser.username}]`);
      this.db.run('COMMIT;');
      this.saveToDisk();
      return { success: true, message: 'تم حذف المستخدم بنجاح.' };
    } catch (e) {
      this.db.run('ROLLBACK;');
      return { success: false, error: e.message || 'حدث خطأ أثناء حذف المستخدم.' };
    }
  }

  // --- REVOCATION LIST API ---

  async getRevocations() {
    await this.init();
    try {
      const res = this.db.exec('SELECT * FROM license_revocations ORDER BY imported_at DESC');
      return this._formatRows(res);
    } catch (e) {
      return [];
    }
  }

  async importRevocations(items) {
    await this.init();
    if (!Array.isArray(items) || items.length === 0) {
      return { success: false, error: 'لا توجد عناصر إلغاء في القائمة.' };
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO license_revocations (lid, mid, reason, revoked_at, imported_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      const nowIso = new Date().toISOString();
      for (const item of items) {
        stmt.run([item.lid, item.mid || '', item.reason || '', item.at || nowIso, nowIso]);
      }
      stmt.free();
      this.db.run('COMMIT;');
      this.saveToDisk();
      return { success: true, count: items.length };
    } catch (e) {
      this.db.run('ROLLBACK;');
      return { success: false, error: e.message || 'فشل استيراد قائمة الإلغاءات.' };
    }
  }

  // --- 1. MEDICINES API (30,000 Records High-Speed Search) ---

  async searchMedicines(query = '', limit = 50) {
    await this.init();
    const q = query.trim();

    if (!q) {
      const res = this.db.exec(`SELECT * FROM medicines ORDER BY id ASC LIMIT ${limit}`);
      return this._formatRows(res);
    }

    // Normalize Arabic/Persian digits so typing/scanning Arabic numbers matches ASCII barcodes.
    const normalizedQ = String(q).replace(/[٠-٩۰-۹]/g, (ch) => {
      const idx = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹'.indexOf(ch);
      return idx >= 0 ? String(idx % 10) : ch;
    });
    // Escape before ANY interpolation: sql.js exec() runs multiple statements,
    // so a crafted barcode containing a quote could otherwise run arbitrary SQL.
    const safeQ = normalizedQ.replace(/'/g, "''");

    // Exact barcode match (Indexed lookup in 0.1ms)
    const exactBarcode = this.db.exec(`SELECT * FROM medicines WHERE barcode = '${safeQ}' LIMIT 1`);
    if (exactBarcode.length > 0 && exactBarcode[0].values.length > 0) {
      return this._formatRows(exactBarcode);
    }

    // Substring search in name, arabic name, generic, shelf
    const sql = `
      SELECT * FROM medicines 
      WHERE barcode LIKE '${safeQ}%'
         OR trade_name LIKE '%${safeQ}%'
         OR trade_name_ar LIKE '%${safeQ}%'
         OR generic_name LIKE '%${safeQ}%'
         OR shelf LIKE '${safeQ}%'
      ORDER BY 
        CASE 
          WHEN barcode = '${safeQ}' THEN 1
          WHEN trade_name LIKE '${safeQ}%' THEN 2
          WHEN trade_name_ar LIKE '${safeQ}%' THEN 3
          ELSE 4 
        END, id ASC
      LIMIT ${limit}
    `;

    const res = this.db.exec(sql);
    return this._formatRows(res);
  }

  async getMedicineByBarcode(barcode) {
    await this.init();
    const safeBarcode = String(barcode).trim().replace(/'/g, "''");
    const res = this.db.exec(`SELECT * FROM medicines WHERE barcode = '${safeBarcode}' LIMIT 1`);
    const rows = this._formatRows(res);
    return rows[0] || null;
  }

  async getMedicineById(id) {
    await this.init();
    const safeId = Number(id);
    if (!Number.isFinite(safeId) || safeId <= 0) return null;
    const res = this.db.exec(`SELECT * FROM medicines WHERE id = ${safeId} LIMIT 1`);
    const rows = this._formatRows(res);
    return rows[0] || null;
  }

  async getDistinctCategories() {
    await this.init();
    try {
      const res = this.db.exec(
        `SELECT DISTINCT category FROM medicines WHERE category IS NOT NULL AND TRIM(category) != '' ORDER BY category ASC`
      );
      return this._formatRows(res).map((r) => r.category).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  async getAlternativeMedicines(medicine, limit = 40) {
    await this.init();
    if (!medicine || typeof medicine !== 'object') return [];
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    const medId = Number(medicine.id) || 0;
    const genericToken = medicine.generic_name
      ? String(medicine.generic_name).split('+')[0].trim().toLowerCase()
      : '';
    const category = String(medicine.category || '').trim();

    if (!genericToken && !category) return [];

    try {
      const cols = `id, trade_name, trade_name_ar, generic_name, barcode, price_box, price_strip, price_unit, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, shelf, category, unit_type, expiry`;
      let res;
      if (genericToken) {
        const pattern = `%${genericToken}%`;
        res = this.db.exec(
          `SELECT ${cols} FROM medicines
           WHERE id != ? AND LOWER(COALESCE(generic_name, '')) LIKE ?
           ORDER BY CASE WHEN (COALESCE(stock_boxes,0) > 0 OR COALESCE(stock_strips,0) > 0 OR COALESCE(stock_units,0) > 0) THEN 0 ELSE 1 END, id ASC
           LIMIT ?`,
          [medId, pattern, safeLimit]
        );
      } else {
        res = this.db.exec(
          `SELECT ${cols} FROM medicines
           WHERE id != ? AND category = ?
           ORDER BY CASE WHEN (COALESCE(stock_boxes,0) > 0 OR COALESCE(stock_strips,0) > 0 OR COALESCE(stock_units,0) > 0) THEN 0 ELSE 1 END, id ASC
           LIMIT ?`,
          [medId, category, safeLimit]
        );
      }
      return this._formatRows(res);
    } catch (e) {
      return [];
    }
  }

  async getShortageMedicines({ includeFullCatalog = false, limit = 2000 } = {}) {
    await this.init();
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 2000));
    const cols = `id, trade_name, trade_name_ar, generic_name, barcode, price_box, price_strip, strips_per_box, units_per_strip, stock_boxes, stock_strips, stock_units, reorder_level, preferred_supplier, shelf, category, unit_type, expiry`;
    // Effective boxes = stock_boxes + stock_strips/strips_per_box + stock_units/(strips_per_box*units_per_strip)
    const effStockExpr = `(COALESCE(stock_boxes, 0) + (CAST(COALESCE(stock_strips, 0) AS REAL) / MAX(1, COALESCE(strips_per_box, 1))) + (CAST(COALESCE(stock_units, 0) AS REAL) / MAX(1, COALESCE(strips_per_box, 1) * COALESCE(units_per_strip, 1))))`;
    const reorderExpr = `(CASE WHEN COALESCE(reorder_level, 0) > 0 THEN reorder_level ELSE 5 END)`;

    try {
      let sql;
      if (includeFullCatalog) {
        sql = `
          SELECT ${cols} FROM medicines
          WHERE ${effStockExpr} <= ${reorderExpr}
          ORDER BY ${effStockExpr} ASC, id ASC
          LIMIT ${safeLimit}
        `;
      } else {
        sql = `
          SELECT ${cols} FROM medicines
          WHERE ${effStockExpr} <= ${reorderExpr}
            AND (
              ${effStockExpr} > 0
              OR id IN (SELECT DISTINCT medicine_id FROM purchase_items WHERE medicine_id IS NOT NULL)
              OR id IN (SELECT DISTINCT medicine_id FROM invoice_items WHERE medicine_id IS NOT NULL)
            )
          ORDER BY ${effStockExpr} ASC, id ASC
          LIMIT ${safeLimit}
        `;
      }
      return this._formatRows(this.db.exec(sql));
    } catch (e) {
      return [];
    }
  }

  async getAllMedicines(limit = 100) {
    await this.init();
    const res = this.db.exec(`SELECT * FROM medicines ORDER BY id ASC LIMIT ${limit}`);
    return this._formatRows(res);
  }

  /** Refresh only the items touched by a sale/refund instead of all 70k rows. */
  async getMedicinesByIds(ids = []) {
    await this.init();
    const clean = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )];
    if (clean.length === 0) return [];
    const res = this.db.exec(`SELECT * FROM medicines WHERE id IN (${clean.join(',')})`);
    return this._formatRows(res);
  }

  /** Row counts used to preview what a backup contains before restoring it. */
  async getDataCounts() {
    await this.init();
    const count = (table) => {
      try {
        return Number(this.db.exec(`SELECT COUNT(*) FROM ${table}`)[0].values[0][0]) || 0;
      } catch (e) {
        return 0;
      }
    };
    return {
      medicines: count('medicines'),
      invoices: count('invoices'),
      shifts: count('shifts'),
      purchases: count('purchases'),
      expenses: count('expenses'),
      customers: count('customers'),
      suppliers: count('suppliers')
    };
  }

  async saveMedicine(med) {
    await this.init();
    this._requireAuth();
    const id = med.id || Date.now();
    const existingRows = this._formatRows(this.db.exec(`SELECT * FROM medicines WHERE id = ${id} LIMIT 1`));
    const isUpdate = existingRows.length > 0;

    let priceChanged = false;
    let oldPriceBox = 0;
    let oldPriceStrip = 0;

    if (isUpdate) {
      const old = existingRows[0];
      oldPriceBox = Number(old.price_box) || 0;
      oldPriceStrip = Number(old.price_strip) || 0;
      const newPriceBox = Number(med.price_box) || 0;
      const newPriceStrip = Number(med.price_strip) || 0;
      if (Math.abs(oldPriceBox - newPriceBox) > 0.001 || Math.abs(oldPriceStrip - newPriceStrip) > 0.001) {
        priceChanged = true;
        this._requirePermission('canEditPrice');
      }
    }

    const unitType = med.unit_type || 'tablets';
    const unitsPerStrip = Math.max(1, parseInt(med.units_per_strip, 10) || 10);
    const stripsPerBox = Math.max(1, parseInt(med.strips_per_box, 10) || 1);
    const priceBox = parseFloat(med.price_box) || 0;
    const priceStrip = parseFloat(med.price_strip) || (stripsPerBox > 0 ? parseFloat((priceBox / stripsPerBox).toFixed(2)) : 0);
    const priceUnit = parseFloat(med.price_unit) || (unitsPerStrip > 0 ? parseFloat((priceStrip / unitsPerStrip).toFixed(2)) : 0);
    const stockBoxes = parseInt(med.stock_boxes, 10) || 0;
    const stockStrips = parseInt(med.stock_strips, 10) || 0;
    const stockUnits = parseInt(med.stock_units, 10) || 0;
    const expiry = (med.expiry || '').trim();

    // Normalize every bound value: new products do not carry all legacy
    // columns (for example preferred_supplier), and binding `undefined`
    // makes sql.js throw and silently loses the whole insert.
    const tradeName = med.trade_name || '';
    const tradeNameAr = med.trade_name_ar || '';
    const genericName = med.generic_name || '';
    const barcode = String(med.barcode ?? '').trim();
    const shelf = med.shelf || '';
    const category = med.category || '';
    const reorderLevel = parseInt(med.reorder_level, 10) || 5;
    const preferredSupplier = med.preferred_supplier || '';

    if (isUpdate) {
      // Update
      const stmt = this.db.prepare(`
        UPDATE medicines SET
          trade_name = ?, trade_name_ar = ?, generic_name = ?, barcode = ?,
          price_box = ?, price_strip = ?, strips_per_box = ?, stock_boxes = ?,
          stock_strips = ?, shelf = ?, category = ?, reorder_level = ?, preferred_supplier = ?,
          unit_type = ?, units_per_strip = ?, price_unit = ?, stock_units = ?, expiry = ?
        WHERE id = ?
      `);
      stmt.run([
        tradeName, tradeNameAr, genericName, barcode,
        priceBox, priceStrip, stripsPerBox, stockBoxes,
        stockStrips, shelf, category, reorderLevel,
        preferredSupplier, unitType, unitsPerStrip, priceUnit, stockUnits, expiry, id
      ]);
      stmt.free();

      if (priceChanged) {
        const userName = this._currentUser?.full_name || this._currentUser?.name || 'النظام';
        this._recordAuditLogInternal(
          userName,
          'PRICE_CHANGE',
          'medicine',
          String(id),
          `تغيير سعر [${med.trade_name_ar || med.trade_name}]: علبة من ${oldPriceBox} إلى ${med.price_box} ج.م`
        );
      }
    } else {
      // Insert
      const stmt = this.db.prepare(`
        INSERT INTO medicines (
          id, trade_name, trade_name_ar, generic_name, barcode,
          price_box, price_strip, strips_per_box, stock_boxes, stock_strips,
          shelf, category, reorder_level, preferred_supplier,
          unit_type, units_per_strip, price_unit, stock_units, expiry
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run([
        id, tradeName, tradeNameAr, genericName, barcode,
        priceBox, priceStrip, stripsPerBox, stockBoxes,
        stockStrips, shelf, category, reorderLevel,
        preferredSupplier, unitType, unitsPerStrip, priceUnit, stockUnits, expiry
      ]);
      stmt.free();
    }

    this.saveToDisk();
    return { ...med, id };
  }

  async deleteMedicine(id) {
    await this.init();
    this._requireAuth();
    this._requirePermission('canDeleteItem');
    const safeId = Number(id);
    const existingRows = this._formatRows(this.db.exec(`SELECT trade_name, trade_name_ar FROM medicines WHERE id = ${safeId} LIMIT 1`));
    const name = existingRows[0]?.trade_name_ar || existingRows[0]?.trade_name || String(id);
    this.db.run(`DELETE FROM medicines WHERE id = ${safeId}`);
    const userName = this._currentUser?.full_name || this._currentUser?.name || 'النظام';
    this._recordAuditLogInternal(userName, 'DELETE_MEDICINE', 'medicine', String(id), `حذف الصنف الدوائي [${name}] من المخزن`);
    this.saveToDisk();
  }

  async clearAllMedicines() {
    await this.init();
    const actor = this._requireAuth();
    if (actor.role !== 'admin') {
      throw new Error('عذراً، حذف كل الأصناف مخصص لمدير النظام فقط.');
    }
    try {
      this.db.run('DELETE FROM medicines;');
      try { this.db.run('DELETE FROM medicines_fts;'); } catch (e) {}
      this.db.run('VACUUM;');
      this.saveToDisk();
      console.log('🗑️ All medicines cleared from SQLite database.');
      return true;
    } catch (err) {
      console.warn('Error clearing medicines from SQLite:', err);
      return false;
    }
  }

  async importMedicines(medicinesList) {
    await this.init();
    this._requirePermission('canManageStock');
    if (!Array.isArray(medicinesList) || medicinesList.length === 0) return 0;

    this.db.run('BEGIN TRANSACTION;');
    try {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO medicines (
          id, trade_name, trade_name_ar, generic_name, barcode,
          price_box, price_strip, strips_per_box, stock_boxes, stock_strips,
          shelf, category, reorder_level, preferred_supplier
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const seenBarcodes = new Set();
      let count = 0;
      for (const m of medicinesList) {
        const id = m.id || (Date.now() + count);
        const trade_name_ar = (m.trade_name_ar || m.name_ar || m.name || '').trim();
        if (!trade_name_ar) continue;
        const trade_name = (m.trade_name || m.name_en || '').trim();
        const generic_name = (m.generic_name || m.active_ingredient || '').trim();
        let barcode = (m.barcode || '').trim().replace(/^'/, '');
        if (!barcode || seenBarcodes.has(barcode)) {
          barcode = `622${String(1000000000 + count).padStart(10, '0')}`;
        }
        seenBarcodes.add(barcode);
        const price_box = parseFloat(m.price_box) || 0;
        const strips_per_box = parseInt(m.strips_per_box, 10) || 1;
        const price_strip = parseFloat(m.price_strip) || (strips_per_box > 0 ? parseFloat((price_box / strips_per_box).toFixed(2)) : 0);
        const stock_boxes = parseInt(m.stock_boxes, 10) || 0;
        const stock_strips = parseInt(m.stock_strips, 10) || 0;
        const shelf = (m.shelf || 'A-01').trim();
        const category = (m.category || 'أدوية عامة').trim();
        const reorder_level = parseInt(m.reorder_level, 10) || 3;
        const preferred_supplier = (m.preferred_supplier || '-').trim();

        stmt.run([
          id, trade_name, trade_name_ar, generic_name, barcode,
          price_box, price_strip, strips_per_box, stock_boxes, stock_strips,
          shelf, category, reorder_level, preferred_supplier
        ]);
        count++;
      }
      stmt.free();
      this.db.run('COMMIT;');
      this.saveToDisk();
      return count;
    } catch (err) {
      this.db.run('ROLLBACK;');
      console.error('Error importing medicines into SQLite:', err);
      throw err;
    }
  }

  // --- 2. SALES INVOICE & STRICT CASH DRAWER TRANSACTIONS ---

  /**
   * Generate a collision-proof invoice number.
   * The old implementation used a fixed sequence that restarted at 1001 on
   * every mount, which caused a PRIMARY KEY conflict and rolled back the whole
   * sale transaction (so neither the sale nor the stock deduction was saved).
   */
  generateInvoiceId() {
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const hms = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
    const rnd = Math.floor(Math.random() * 900) + 100;
    return `INV-${ymd}-${hms}${rnd}`;
  }

  async saveInvoice(invoiceData) {
    await this.init();
    // Fail closed: no authenticated session means no sale, even when the
    // caller invokes the service directly from the console.
    this._requireAuth();

    const items = Array.isArray(invoiceData.items) ? invoiceData.items : [];
    if (items.length === 0) throw new Error('لا يمكن حفظ فاتورة بدون أصناف');

    // Always attach the sale to the currently OPEN shift from the database.
    // Never trust a caller-supplied shift_id: it may belong to a shift that
    // was already closed (a stale UI), which would corrupt a closed Z-report.
    // STRICT REQUIREMENT: No sales allowed without an open shift.
    const currentShift = await this.getCurrentShift();
    const shiftId = currentShift?.id || '';
    if (!shiftId) {
      throw new Error('لا توجد وردية مفتوحة! يرجى فتح وردية أولاً لتسجيل الفواتير.');
    }

    const dateTime = invoiceData.date_time || new Date().toISOString();
    const timeStr = invoiceData.time_str || new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    const customerName = invoiceData.customer_name || 'عميل نقدي (كاشير)';
    const customerPhone = invoiceData.customer_phone || '-';
    const paymentMethod = String(invoiceData.payment_method || 'كاش').trim();
    const ALLOWED_PAYMENT_METHODS = ['كاش', 'فيزا', 'إنستاباي', 'انستاباي', 'آجل', 'مختلط'];
    if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
      throw new Error(`طريقة الدفع "${paymentMethod}" غير معتمدة.`);
    }

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

    // Validate every line item and recompute line totals, cost, and subtotal server/service-side
    // (never trust UI-supplied total_retail, total_cost, total_profit, or line total_price).
    const fefoStates = new Map();
    const saleLineMeta = items.map((item) => {
      const medicineId = Number(item.medicine_id);
      const qty = Number(item.quantity);
      const rawUnitPrice = item.unit_price !== undefined && item.unit_price !== null
        ? item.unit_price
        : item.unitPrice;
      const unitPrice = Number(rawUnitPrice);
      const itemName = item.trade_name_ar || item.trade_name || '';

      if (!Number.isFinite(qty) || qty <= 0) {
        throw new Error(`كمية الصنف [${itemName}] يجب أن تكون أكبر من صفر.`);
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new Error(`سعر الصنف [${itemName}] يجب أن يكون رقماً غير سالب.`);
      }

      const lineTotal = round2(unitPrice * qty);
      const unitType = item.unitType || (item.is_strip ? 'strip' : 'box');
      if (!medicineId) {
        const fallbackUnitCost = Math.max(0, Number(item.unit_cost) || 0);
        return {
          unitPrice,
          unitCost: fallbackUnitCost,
          lineCost: round2(fallbackUnitCost * qty),
          lineTotal
        };
      }

      const medRows = this._formatRows(
        this.db.exec(`SELECT trade_name, trade_name_ar, expiry, strips_per_box, units_per_strip, price_box, price_strip, price_unit FROM medicines WHERE id = ${medicineId} LIMIT 1`)
      );
      const med = medRows[0];
      if (!med) {
        const fallbackUnitCost = Math.max(0, Number(item.unit_cost) || 0);
        return {
          unitPrice,
          unitCost: fallbackUnitCost,
          lineCost: round2(fallbackUnitCost * qty),
          lineTotal
        };
      }

      const rawExpiry = String(med.expiry || '').trim();
      if (rawExpiry) {
        const parsed = parseExpiryDate(rawExpiry);
        if (parsed && parsed.effectiveDate < todayISODate()) {
          const name = med.trade_name_ar || med.trade_name || `#${medicineId}`;
          throw new Error(`لا يمكن بيع الصنف [${name}] لأنه منتهي الصلاحية (${rawExpiry}).`);
        }
      }

      const spb = Math.max(1, parseInt(med.strips_per_box, 10) || 1);
      const ups = Math.max(1, parseInt(med.units_per_strip, 10) || 1);
      const perBoxUnits = spb * ups;
      const priceBox = Number(med.price_box) || 0;
      const priceStrip = Number(med.price_strip) > 0 ? Number(med.price_strip) : (priceBox / spb);
      const priceUnit = Number(med.price_unit) > 0 ? Number(med.price_unit) : (priceStrip / ups);
      const expectedPrice = unitType === 'box' ? priceBox : (unitType === 'strip' ? priceStrip : priceUnit);
      if (expectedPrice > 0 && Math.abs(unitPrice - expectedPrice) > 0.01) {
        // Any manual price deviation is a privileged operation (canEditPrice).
        this._requirePermission('canEditPrice');
      }

      let neededUnits = 0;
      if (unitType === 'box') neededUnits = qty * perBoxUnits;
      else if (unitType === 'strip') neededUnits = qty * ups;
      else neededUnits = qty;

      let state = fefoStates.get(medicineId);
      if (!state) {
        state = this._buildFEFOState(medicineId, spb, ups);
        fefoStates.set(medicineId, state);
      }
      const { cost: lineCost } = this._consumeFEFOState(state, neededUnits, priceBox);
      const unitCost = qty > 0 ? Math.round((lineCost / qty) * 100) / 100 : 0;
      return {
        unitPrice,
        unitCost,
        lineCost: round2(lineCost),
        lineTotal
      };
    });

    const computedSubtotal = round2(saleLineMeta.reduce((sum, m) => sum + m.lineTotal, 0));
    const { discount: safeDiscount } = validateInvoiceDiscount(invoiceData.discount, computedSubtotal);

    // Discount is a privileged operation: enforce it in the service layer so a
    // cashier cannot bypass the disabled input by calling saveInvoice directly.
    if (safeDiscount > 0) {
      const actor = this._requireAuth();
      const canDiscount =
        actor.role === 'admin' ||
        actor.permissions?.canDiscount === true ||
        actor.permissions?.canGiveDiscount === true;
      if (!canDiscount) {
        throw new Error('عذراً، لا تملك صلاحية منح خصم على الفاتورة (canDiscount).');
      }
    }

    const computedTotalRetail = round2(computedSubtotal - safeDiscount);
    const totalRetail = computedTotalRetail;
    const computedTotalCost = round2(saleLineMeta.reduce((sum, m) => sum + (Number(m.lineCost) || 0), 0));
    // Invoice-level discount reduces revenue, so it reduces profit as well.
    const computedTotalProfit = round2(computedTotalRetail - computedTotalCost);

    // Allocate invoice discount proportionally across item profits so sum(invoice_items.profit) === total_profit.
    let allocatedDiscountSum = 0;
    const itemDiscounts = saleLineMeta.map((m, idx) => {
      if (safeDiscount <= 0 || computedSubtotal <= 0) return 0;
      if (idx === saleLineMeta.length - 1) {
        return round2(safeDiscount - allocatedDiscountSum);
      }
      const share = round2(safeDiscount * (m.lineTotal / computedSubtotal));
      allocatedDiscountSum = round2(allocatedDiscountSum + share);
      return share;
    });
    const itemProfits = saleLineMeta.map((m, idx) => round2(m.lineTotal - itemDiscounts[idx] - m.lineCost));
    if (itemProfits.length > 0) {
      const profitSum = round2(itemProfits.reduce((s, p) => s + p, 0));
      const profitDiff = round2(computedTotalProfit - profitSum);
      if (profitDiff !== 0) {
        itemProfits[itemProfits.length - 1] = round2(itemProfits[itemProfits.length - 1] + profitDiff);
      }
    }

    const totalCost = computedTotalCost;
    const totalProfit = computedTotalProfit;
    const discount = safeDiscount;
    const cashierName = invoiceData.cashier_name || 'الكاشير';

    for (const [label, val] of [
      ['paid_cash', invoiceData.paid_cash],
      ['paid_credit', invoiceData.paid_credit],
      ['paid_deferred', invoiceData.paid_deferred],
      ['paid_card', invoiceData.paid_card],
      ['paid_visa', invoiceData.paid_visa],
      ['paid_instapay', invoiceData.paid_instapay]
    ]) {
      if (val !== undefined && val !== null) {
        const num = Number(val);
        if (!Number.isFinite(num) || num < 0) {
          throw new Error(`قيمة الدفع (${label}) يجب أن تكون رقماً غير سالب.`);
        }
      }
    }

    let paidCash = 0;
    let paidCredit = 0;
    let paidCard = 0;

    if (paymentMethod === 'كاش') {
      paidCash = Math.max(0, totalRetail);
    } else if (paymentMethod === 'فيزا' || paymentMethod === 'إنستاباي') {
      paidCard = Math.max(0, totalRetail);
    } else if (paymentMethod === 'آجل') {
      paidCredit = Math.max(0, totalRetail);
    } else if (paymentMethod === 'مختلط') {
      paidCash = Number(invoiceData.paid_cash ?? 0);
      paidCredit = Number(invoiceData.paid_credit ?? invoiceData.paid_deferred ?? 0);
      paidCard = invoiceData.paid_card !== undefined && invoiceData.paid_card !== null
        ? Number(invoiceData.paid_card)
        : (Number(invoiceData.paid_visa ?? 0) + Number(invoiceData.paid_instapay ?? 0));

      if (!Number.isFinite(paidCash) || !Number.isFinite(paidCredit) || !Number.isFinite(paidCard) ||
          paidCash < 0 || paidCredit < 0 || paidCard < 0) {
        throw new Error('قيم الدفع المختلط يجب أن تكون أرقاماً موجبة وصحيحة.');
      }
      if (paidCash <= 0 || paidCash >= totalRetail) {
        throw new Error('في الدفع المختلط، يجب أن يكون المبلغ المدفوع كاش أكبر من صفر وأقل من إجمالي الفاتورة.');
      }
      const sumSplit = paidCash + paidCredit + paidCard;
      if (Math.abs(sumSplit - totalRetail) > 0.02) {
        throw new Error(`مجموع مبالغ الدفع المختلط (${sumSplit.toFixed(2)}) لا يطابق إجمالي الفاتورة (${totalRetail.toFixed(2)}).`);
      }
    }

    // Make sure the invoice id is unique even if the caller sends a stale one
    let invoiceId = String(invoiceData.id || '').trim();
    if (!invoiceId) invoiceId = this.generateInvoiceId();
    const dup = this._formatRows(
      this.db.exec(`SELECT id FROM invoices WHERE id = '${invoiceId.replace(/'/g, "''")}' LIMIT 1`)
    );
    if (dup.length > 0) invoiceId = this.generateInvoiceId();

    this.db.run('BEGIN TRANSACTION;');

    try {
      // 1. Insert Invoice Header
      const invStmt = this.db.prepare(`
        INSERT INTO invoices (
          id, shift_id, cashier_name, date_time, time_str, customer_name,
          customer_phone, payment_method, total_retail, total_cost, total_profit,
          discount, items_count, status, paid_cash, paid_credit, paid_card
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      invStmt.run([
        invoiceId, shiftId, cashierName, dateTime, timeStr, customerName,
        customerPhone, paymentMethod, totalRetail, totalCost, totalProfit,
        discount, items.length, 'COMPLETED', paidCash, paidCredit, paidCard
      ]);
      invStmt.free();

      // 2. Insert Invoice Items (with FEFO batch allocation)
      const itemStmt = this.db.prepare(`
        INSERT INTO invoice_items (
          invoice_id, medicine_id, trade_name, trade_name_ar, is_strip, unit_type,
          quantity, unit_price, total_price, unit_cost, profit, batch_no, expiry
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const qty = Number(item.quantity) || 0;
        const meta = saleLineMeta[i] || {};
        const unitPrice = Number(meta.unitPrice) || 0;
        const unitType = item.unitType || (item.is_strip ? 'strip' : 'box');
        
        // Find earliest expiring batch for this medicine
        let itemBatchNo = item.batch_no || null;
        let itemExpiry = item.expiry || null;
        if (item.medicine_id && (!itemBatchNo || !itemExpiry)) {
          const earliest = this._getEarliestBatchForMedicine(item.medicine_id);
          if (earliest) {
            itemBatchNo = earliest.batch_no;
            itemExpiry = earliest.expiry;
          }
        }

        const lineTotal = Number(meta.lineTotal) || round2(unitPrice * qty);
        const lineUnitCost = Number(meta.unitCost) || 0;
        const lineProfit = itemProfits[i] !== undefined ? itemProfits[i] : round2(lineTotal - (Number(meta.lineCost) || 0));

        itemStmt.run([
          invoiceId, item.medicine_id || null, item.trade_name || '', item.trade_name_ar || '',
          unitType === 'box' ? 0 : 1, unitType, qty, unitPrice,
          lineTotal,
          lineUnitCost,
          lineProfit,
          itemBatchNo,
          itemExpiry
        ]);
      }
      itemStmt.free();

      // 3. Deduct stock atomically with multi-unit support (Box / Strip / Unit-Tablet).
      // Stock is validated per MEDICINE (not per cart line) in smallest discrete units.
      const stockStmt = this.db.prepare('UPDATE medicines SET stock_boxes = ?, stock_strips = ?, stock_units = ? WHERE id = ?');
      const requiredSmallestUnits = new Map();
      const medicineInfo = new Map();
      for (const item of items) {
        const medicineId = Number(item.medicine_id);
        const qty = Number(item.quantity) || 0;
        if (!medicineId || qty <= 0) continue;

        const medRows = this._formatRows(
          this.db.exec(`SELECT stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip, unit_type, trade_name, trade_name_ar FROM medicines WHERE id = ${medicineId} LIMIT 1`)
        );
        if (medRows.length === 0) continue;

        const med = medRows[0];
        const spb = Math.max(1, parseInt(med.strips_per_box, 10) || 1);
        const ups = Math.max(1, parseInt(med.units_per_strip, 10) || 1);
        medicineInfo.set(medicineId, { med, spb, ups });

        const itemUnit = item.unitType || (item.is_strip ? 'strip' : 'box');
        let neededInUnits = 0;
        if (itemUnit === 'box') {
          neededInUnits = qty * spb * ups;
        } else if (itemUnit === 'strip') {
          neededInUnits = qty * ups;
        } else {
          // 'unit' / 'tablet'
          neededInUnits = qty;
        }

        requiredSmallestUnits.set(medicineId, (requiredSmallestUnits.get(medicineId) || 0) + neededInUnits);
      }

      for (const [medicineId, neededUnits] of requiredSmallestUnits) {
        const { med, spb, ups } = medicineInfo.get(medicineId);
        const boxes = Math.max(0, parseInt(med.stock_boxes, 10) || 0);
        const strips = Math.max(0, parseInt(med.stock_strips, 10) || 0);
        const units = Math.max(0, parseInt(med.stock_units, 10) || 0);
        const availableUnits = (boxes * spb * ups) + (strips * ups) + units;

        if (neededUnits > availableUnits) {
          const name = med.trade_name_ar || med.trade_name || `#${medicineId}`;
          throw new Error(`الكمية المطلوبة من [${name}] غير متوفرة بالمخزن (المطلوب ${neededUnits} وحدة، المتاح ${availableUnits} وحدة).`);
        }
      }

      for (const [medicineId, neededUnits] of requiredSmallestUnits) {
        const { med, spb, ups } = medicineInfo.get(medicineId);
        const boxes = Math.max(0, parseInt(med.stock_boxes, 10) || 0);
        const strips = Math.max(0, parseInt(med.stock_strips, 10) || 0);
        const units = Math.max(0, parseInt(med.stock_units, 10) || 0);
        const remainingTotalUnits = (boxes * spb * ups) + (strips * ups) + units - neededUnits;

        const unitsPerBox = spb * ups;
        const newBoxes = Math.floor(remainingTotalUnits / unitsPerBox);
        const remainderAfterBoxes = remainingTotalUnits % unitsPerBox;
        const newStrips = Math.floor(remainderAfterBoxes / ups);
        const newUnits = remainderAfterBoxes % ups;

        stockStmt.run([newBoxes, newStrips, newUnits, medicineId]);

        // FEFO (First-Expiry-First-Out) deduction on batches in purchase_items
        this._deductBatchesFEFO(medicineId, neededUnits, spb * ups);
      }
      stockStmt.free();

      // 4. Strict Financial Rules on the Shift Drawer.
      // Only CASH increases the expected cash in the drawer.
      if (shiftId) {
        if (paymentMethod === 'كاش') {
          this.db.run(
            `UPDATE shifts SET cash_sales = cash_sales + ?, total_sales = total_sales + ? WHERE id = ?`,
            [totalRetail, totalRetail, shiftId]
          );
        } else if (paymentMethod === 'فيزا') {
          this.db.run(
            `UPDATE shifts SET visa_sales = visa_sales + ?, total_sales = total_sales + ? WHERE id = ?`,
            [totalRetail, totalRetail, shiftId]
          );
        } else if (paymentMethod === 'إنستاباي' || paymentMethod === 'انستاباي') {
          this.db.run(
            `UPDATE shifts SET instapay_sales = instapay_sales + ?, total_sales = total_sales + ? WHERE id = ?`,
            [totalRetail, totalRetail, shiftId]
          );
        } else if (paymentMethod === 'آجل') {
          this.db.run(
            `UPDATE shifts SET credit_sales = credit_sales + ?, total_sales = total_sales + ? WHERE id = ?`,
            [totalRetail, totalRetail, shiftId]
          );

          // Service-level credit ceiling + customer_ledger DEBIT entry.
          this._applyCreditCharge(
            customerName,
            customerPhone,
            totalRetail,
            invoiceId,
            dateTime,
            `بيع آجل - فاتورة ${invoiceId}`,
            invoiceData.customer_id
          );
        } else if (paymentMethod === 'مختلط') {
          this.db.run(
            `UPDATE shifts
             SET cash_sales = cash_sales + ?,
                 visa_sales = visa_sales + ?,
                 credit_sales = credit_sales + ?,
                 total_sales = total_sales + ?
             WHERE id = ?`,
            [paidCash, paidCard, paidCredit, totalRetail, shiftId]
          );

          if (paidCredit > 0) {
            this._applyCreditCharge(
              customerName,
              customerPhone,
              paidCredit,
              invoiceId,
              dateTime,
              `بيع مختلط (آجل) - فاتورة ${invoiceId}`,
              invoiceData.customer_id
            );
          }
        }

        // Recalculate expected cash from the drawer equation
        this.db.run(
          `UPDATE shifts SET expected_cash = opening_cash + cash_sales + debt_collections - petty_expenses WHERE id = ?`,
          [shiftId]
        );
      }

      if (discount > 0) {
        this._recordAuditLogInternal(
          cashierName,
          'DISCOUNT',
          'invoice',
          invoiceId,
          `منح خصم بقيمة ${discount} ج.م على الفاتورة #${invoiceId} (الإجمالي قبل الخصم: ${(totalRetail + discount).toFixed(2)} ج.م)`
        );
      }

      this.db.run('COMMIT;');
      this._enqueueSync('invoice', invoiceId, 'CREATE', {
        id: invoiceId,
        shift_id: shiftId,
        customer_name: customerName,
        customer_phone: customerPhone,
        payment_method: paymentMethod,
        total_retail: totalRetail,
        total_cost: totalCost,
        total_profit: totalProfit,
        discount,
        paid_cash: paidCash,
        paid_credit: paidCredit,
        paid_card: paidCard,
        items_count: items.length,
        date_time: dateTime,
        items
      }, shiftId);
      // Power-loss durability: flush and fsync to physical disk BEFORE returning success.
      await this.flushToDisk();
      console.log(`✅ Invoice ${invoiceId} saved: ${items.length} items, total ${totalRetail}, shift ${shiftId}.`);

      // Return the final persisted invoice (id may differ from the requested one)
      return {
        ...invoiceData,
        id: invoiceId,
        invoiceNumber: invoiceId,
        shift_id: shiftId,
        subtotal: computedSubtotal,
        discount,
        total_retail: totalRetail,
        total_cost: totalCost,
        total_profit: totalProfit,
        paid_cash: paidCash,
        paid_credit: paidCredit,
        paid_card: paidCard
      };
    } catch (err) {
      try { this.db.run('ROLLBACK;'); } catch (e) {}
      console.error('Invoice save transaction failed:', err);
      throw err;
    }
  }

  // Helper to normalize any expiry string (MM/YYYY, DD/MM/YYYY, YYYY-MM-DD) into sortable YYYY-MM-DD
  _normalizeExpiry(value) {
    const raw = String(value || '').trim();
    if (!raw) return '9999-12-31';
    if (/^\d{4}-\d{1,2}(-\d{1,2})?$/.test(raw)) {
      const parts = raw.split('-');
      const month = String(parts[1]).padStart(2, '0');
      const day = String(parts[2] || '01').padStart(2, '0');
      return `${parts[0]}-${month}-${day}`;
    }
    const parts = raw.split(/[\/.-]/);
    if (parts.length === 2) {
      const p0 = parts[0].length === 4 ? parts[0] : parts[1];
      const p1 = parts[0].length === 4 ? parts[1] : parts[0];
      return `${p0}-${String(p1).padStart(2, '0')}-01`;
    }
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        return `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`;
      }
      return `${parts[2]}-${String(parts[1]).padStart(2, '0')}-${String(parts[0]).padStart(2, '0')}`;
    }
    return raw;
  }

  // Find batch by exact barcode (e.g. if purchase invoice item has custom batch barcode)
  async getBatchByBarcode(barcode) {
    await this.init();
    try {
      const safeCode = String(barcode).trim().replace(/'/g, "''");
      if (!safeCode) return null;
      const res = this.db.exec(`
        SELECT pi.*, m.trade_name_ar, m.trade_name, m.price_box, m.price_strip, m.strips_per_box, m.units_per_strip, m.unit_type
        FROM purchase_items pi
        JOIN medicines m ON m.id = pi.medicine_id
        WHERE (pi.batch_no = '${safeCode}') AND (pi.quantity > 0 OR pi.bonus > 0)
        ORDER BY pi.id DESC LIMIT 1
      `);
      const rows = this._formatRows(res);
      return rows[0] || null;
    } catch (e) {
      return null;
    }
  }

  // Check if there is an older active batch in stock than the requested batch/expiry
  async checkOlderExpiryBatch(medicineId, scannedExpiry, scannedBatchNo = null) {
    await this.init();
    try {
      const safeId = Number(medicineId);
      if (!safeId) return null;

      const rows = this._formatRows(
        this.db.exec(`SELECT id, batch_no, expiry, quantity, bonus FROM purchase_items WHERE medicine_id = ${safeId} AND (quantity > 0 OR bonus > 0) AND expiry IS NOT NULL AND expiry != ''`)
      );
      if (!rows || rows.length <= 1) return null;

      // Sort ascending by normalized expiry (earliest first)
      rows.sort((a, b) => this._normalizeExpiry(a.expiry).localeCompare(this._normalizeExpiry(b.expiry)));

      const earliest = rows[0];
      const earliestNorm = this._normalizeExpiry(earliest.expiry);

      const targetExpiry = scannedExpiry || (rows.find(r => scannedBatchNo && r.batch_no === scannedBatchNo)?.expiry);
      if (!targetExpiry) return null;

      const targetNorm = this._normalizeExpiry(targetExpiry);

      // If the target is newer than the earliest active batch (and not the same batch)
      if (targetNorm > earliestNorm) {
        if (!scannedBatchNo || earliest.batch_no !== scannedBatchNo) {
          return {
            hasOlder: true,
            earliestBatch: earliest.batch_no,
            earliestExpiry: earliest.expiry,
            scannedExpiry: targetExpiry,
            boxesAvailable: (earliest.quantity || 0) + (earliest.bonus || 0)
          };
        }
      }

      return null;
    } catch (e) {
      console.warn('Check older expiry error:', e);
      return null;
    }
  }

  /**
   * Real purchase cost per BOX, after the supplier discount and the bonus
   * (net_box_price is per box before bonus). Falls back to 75% of the retail
   * price only when the item was never purchased in this pharmacy.
   */
  _getActualBoxCost(medicineId, fallbackPrice = 0) {
    const safeId = Number(medicineId);
    if (safeId) {
      try {
        const rows = this._formatRows(this.db.exec(`
          SELECT net_box_price, price_box, quantity, bonus, unit_net_cost
          FROM purchase_items
          WHERE medicine_id = ${safeId}
          ORDER BY id DESC
          LIMIT 1
        `));
        const row = rows && rows[0];
        if (row) {
          // Prefer the frozen cost saved at purchase time: FEFO mutates
          // quantity/bonus later, so the old ratio would drift after a sale.
          const frozen = Number(row.unit_net_cost) || 0;
          if (frozen > 0) return Math.round(frozen * 100) / 100;

          const qty = Math.max(0, Number(row.quantity) || 0);
          const bonus = Math.max(0, Number(row.bonus) || 0);
          const netBox = Number(row.net_box_price) || Number(row.price_box) || 0;
          const totalBoxes = qty + bonus;
          if (netBox > 0 && totalBoxes > 0) {
            return Math.round((netBox * qty / totalBoxes) * 100) / 100;
          }
        }
      } catch (e) {}
    }
    return Math.round((Number(fallbackPrice) || 0) * 0.75 * 100) / 100;
  }

  /**
   * Builds a mutable FEFO state (earliest-expiring batches first) for one
   * medicine, with the frozen per-box cost of every batch. The state is
   * consumed line by line so an invoice that splits the same medicine across
   * several cart lines still charges the right batch costs.
   */
  _buildFEFOState(medicineId, spb, ups) {
    const safeId = Number(medicineId);
    const perBoxUnits = Math.max(1, (parseInt(spb, 10) || 1) * (parseInt(ups, 10) || 1));
    let rows = [];
    try {
      if (safeId) {
        rows = this._formatRows(this.db.exec(`
          SELECT id, batch_no, expiry, quantity, bonus, remainder_units, unit_net_cost, net_box_price, price_box
          FROM purchase_items
          WHERE medicine_id = ${safeId}
            AND (COALESCE(quantity, 0) > 0 OR COALESCE(bonus, 0) > 0 OR COALESCE(remainder_units, 0) > 0)
        `));
      }
    } catch (e) { rows = []; }

    rows.sort((a, b) => {
      const ea = this._normalizeExpiry(a.expiry);
      const eb = this._normalizeExpiry(b.expiry);
      return ea.localeCompare(eb) || (Number(a.id) - Number(b.id));
    });

    const state = rows.map((r) => {
      const qty = Math.max(0, Number(r.quantity) || 0);
      const bonus = Math.max(0, Number(r.bonus) || 0);
      const remUnits = Math.max(0, Number(r.remainder_units) || 0);
      const boxes = qty + bonus;
      const frozen = Number(r.unit_net_cost) || 0;
      const netBox = Number(r.net_box_price) || Number(r.price_box) || 0;
      const boxCost = frozen > 0 ? frozen : (boxes > 0 ? (netBox * qty / boxes) : netBox);
      return { id: r.id, units: boxes * perBoxUnits + remUnits, boxCost };
    }).filter((r) => r.units > 0);

    return { rows: state, perBoxUnits };
  }

  /**
   * Consumes `soldUnits` smallest units from a FEFO state and returns the real
   * cost of the consumed batches. Falls back to 75% of the retail box price
   * only for units that have no purchase history at all.
   */
  _consumeFEFOState(state, soldUnits, fallbackBoxPrice = 0) {
    let remaining = Math.max(0, Number(soldUnits) || 0);
    let cost = 0;

    for (const batch of state.rows) {
      if (remaining <= 0) break;
      if (batch.units <= 0) continue;
      const take = Math.min(batch.units, remaining);
      cost += take * (batch.boxCost / state.perBoxUnits);
      batch.units -= take;
      remaining -= take;
    }

    if (remaining > 0) {
      cost += remaining * ((Number(fallbackBoxPrice) || 0) * 0.75 / state.perBoxUnits);
    }

    return { cost: Math.round(cost * 100) / 100, remaining };
  }

  // Get earliest active batch for a medicine
  _getEarliestBatchForMedicine(medicineId) {
    try {
      const safeId = Number(medicineId);
      if (!safeId) return null;
      const rows = this._formatRows(
        this.db.exec(`
          SELECT id, batch_no, expiry, quantity, bonus, remainder_units
          FROM purchase_items
          WHERE medicine_id = ${safeId}
            AND (COALESCE(quantity, 0) > 0 OR COALESCE(bonus, 0) > 0 OR COALESCE(remainder_units, 0) > 0)
        `)
      );
      if (!rows || rows.length === 0) return null;
      rows.sort((a, b) => this._normalizeExpiry(a.expiry).localeCompare(this._normalizeExpiry(b.expiry)) || (Number(a.id) - Number(b.id)));
      return rows[0];
    } catch (e) {
      return null;
    }
  }

  // FEFO: Deduct sold discrete units from the earliest expiring purchase batches first
  _deductBatchesFEFO(medicineId, soldUnits, unitsPerBox) {
    try {
      const safeId = Number(medicineId);
      if (!safeId || soldUnits <= 0) return;

      const rows = this._formatRows(
        this.db.exec(`
          SELECT id, quantity, bonus, remainder_units, expiry, batch_no
          FROM purchase_items
          WHERE medicine_id = ${safeId}
            AND (COALESCE(quantity, 0) > 0 OR COALESCE(bonus, 0) > 0 OR COALESCE(remainder_units, 0) > 0)
        `)
      );
      if (!rows || rows.length === 0) return;

      // Sort by normalized expiry date ASC (Earliest expiring first, id tie-break)
      rows.sort((a, b) => {
        const ea = this._normalizeExpiry(a.expiry);
        const eb = this._normalizeExpiry(b.expiry);
        return ea.localeCompare(eb) || (Number(a.id) - Number(b.id));
      });

      let remainingUnitsToDeduct = soldUnits;
      const upPerBox = Math.max(1, unitsPerBox || 1);

      for (const b of rows) {
        if (remainingUnitsToDeduct <= 0) break;
        const totalBatchBoxes = Math.max(0, (Number(b.quantity) || 0) + (Number(b.bonus) || 0));
        const existingRemainder = Math.max(0, Number(b.remainder_units) || 0);
        const batchUnitsAvailable = totalBatchBoxes * upPerBox + existingRemainder;
        if (batchUnitsAvailable <= 0) continue;

        if (batchUnitsAvailable <= remainingUnitsToDeduct) {
          // Deplete this entire batch
          this.db.run(
            `UPDATE purchase_items SET quantity = 0, bonus = 0, remainder_units = 0 WHERE id = ?`,
            [b.id]
          );
          remainingUnitsToDeduct -= batchUnitsAvailable;
        } else {
          // Partially deduct from this batch using exact sub-box remainder_units
          const remUnits = batchUnitsAvailable - remainingUnitsToDeduct;
          const newBoxes = Math.floor(remUnits / upPerBox);
          const newRemainderUnits = remUnits % upPerBox;
          this.db.run(
            `UPDATE purchase_items SET quantity = ?, bonus = 0, remainder_units = ? WHERE id = ?`,
            [newBoxes, newRemainderUnits, b.id]
          );
          remainingUnitsToDeduct = 0;
        }
      }

      // Sync medicine's active nearest expiry
      this._syncMedicineNearestExpiry(safeId);
    } catch (e) {
      console.warn('FEFO batch deduction error:', e);
    }
  }

  // Sync nearest active expiry date from remaining batches into medicines.expiry
  _syncMedicineNearestExpiry(medicineId) {
    try {
      const safeId = Number(medicineId);
      if (!safeId) return;

      const rows = this._formatRows(
        this.db.exec(`
          SELECT id, expiry FROM purchase_items
          WHERE medicine_id = ${safeId}
            AND (COALESCE(quantity, 0) > 0 OR COALESCE(bonus, 0) > 0 OR COALESCE(remainder_units, 0) > 0)
            AND expiry IS NOT NULL AND expiry != ''
        `)
      );

      if (rows && rows.length > 0) {
        rows.sort((a, b) => this._normalizeExpiry(a.expiry).localeCompare(this._normalizeExpiry(b.expiry)) || (Number(a.id) - Number(b.id)));
        const nearest = rows[0].expiry;
        this.db.run(`UPDATE medicines SET expiry = ? WHERE id = ?`, [nearest, safeId]);
      } else {
        // Clear stale expiry when all batches and shelf stock are depleted
        const medRows = this._formatRows(
          this.db.exec(`SELECT stock_boxes, stock_strips, stock_units FROM medicines WHERE id = ${safeId} LIMIT 1`)
        );
        const m = medRows && medRows[0];
        if (m && (Number(m.stock_boxes) || 0) <= 0 && (Number(m.stock_strips) || 0) <= 0 && (Number(m.stock_units) || 0) <= 0) {
          this.db.run(`UPDATE medicines SET expiry = NULL WHERE id = ?`, [safeId]);
        }
      }
    } catch (e) {
      console.warn('Sync nearest expiry error:', e);
    }
  }

  async getInvoices(limit = 100) {
    await this.init();
    // Aliases keep the UI (ReportsView/Receipts) working with the SQL column names.
    const res = this.db.exec(`
      SELECT
        i.*,
        i.id              AS invoice_number,
        i.total_retail    AS total,
        i.total_retail    AS net_total,
        i.date_time       AS created_at
      FROM invoices i
      ORDER BY i.date_time DESC
      LIMIT ${Number(limit) || 100}
    `);
    return this._formatRows(res);
  }

  async searchInvoicesByDateRange({ fromDateTime, toDateTime, searchQuery = '', limit = 200 } = {}) {
    await this.init();
    let whereClauses = [];
    if (fromDateTime) {
      const safeFrom = String(fromDateTime).replace(/'/g, "''");
      whereClauses.push(`i.date_time >= '${safeFrom}'`);
    }
    if (toDateTime) {
      const safeTo = String(toDateTime).replace(/'/g, "''");
      whereClauses.push(`i.date_time <= '${safeTo}'`);
    }
    if (searchQuery && searchQuery.trim()) {
      const safeQ = String(searchQuery).trim().replace(/'/g, "''");
      whereClauses.push(`(
        i.id LIKE '%${safeQ}%' OR 
        i.customer_name LIKE '%${safeQ}%' OR 
        i.cashier_name LIKE '%${safeQ}%' OR
        EXISTS (
          SELECT 1 FROM invoice_items ii 
          WHERE ii.invoice_id = i.id AND (ii.trade_name LIKE '%${safeQ}%' OR ii.trade_name_ar LIKE '%${safeQ}%')
        )
      )`);
    }
    const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const query = `
      SELECT
        i.*,
        i.id              AS invoice_number,
        i.total_retail    AS total,
        i.total_retail    AS net_total,
        i.date_time       AS created_at
      FROM invoices i
      ${whereStr}
      ORDER BY i.date_time DESC
      LIMIT ${Number(limit) || 200}
    `;
    const res = this.db.exec(query);
    return this._formatRows(res);
  }

  async getInvoiceItems(invoiceId) {
    await this.init();
    const safeId = String(invoiceId).replace(/'/g, "''");
    const res = this.db.exec(`SELECT * FROM invoice_items WHERE invoice_id = '${safeId}' ORDER BY id ASC`);
    return this._formatRows(res);
  }

  /**
   * Medicine IDs that were actually purchased or sold at least once.
   * The seeded catalogue has ~27k items with zero stock that were never part of
   * this pharmacy's inventory; the shortages screen must not treat them all as
   * "out of stock" (it produced a 395M EGP fake order).
   */
  async getTrackedMedicineIds() {
    await this.init();
    const res = this.db.exec(`
      SELECT DISTINCT medicine_id FROM invoice_items
      WHERE medicine_id IS NOT NULL
      UNION
      SELECT DISTINCT medicine_id FROM purchase_items
      WHERE medicine_id IS NOT NULL
    `);
    if (!res || !res[0]) return [];
    return res[0].values.map((v) => Number(v[0])).filter((n) => Number.isFinite(n));
  }

  // --- 3. CUSTOMERS & CASH DEBT COLLECTION ---

  async getCustomers() {
    await this.init();
    const res = this.db.exec('SELECT * FROM customers ORDER BY balance DESC');
    return this._formatRows(res);
  }

  async saveCustomer(customer) {
    await this.init();
    const actor = this._requireAuth();
    const hasProvidedId = Number(customer.id) > 0;
    const id = Number(customer.id) || Date.now();
    const name = (customer.name || '').trim();
    if (!name) throw new Error('اسم العميل مطلوب');
    const phone = (customer.phone || '').trim();
    if (phone && !isValidPhoneValue(phone)) {
      throw new Error('رقم هاتف العميل يجب أن يكون أرقاماً فقط من 7 إلى 15 رقماً.');
    }
    const address = (customer.address || '').trim();
    const credit_limit = parseFloat(customer.credit_limit) || 0;
    const notes = (customer.notes || '').trim();

    const canManageCustomers =
      actor.role === 'admin' ||
      actor.permissions?.canManageSettings === true ||
      actor.permissions?.canManageUsers === true;

    const existingRows = hasProvidedId
      ? this._formatRows(this.db.exec('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]))
      : [];
    const existing = existingRows[0] || null;

    if (existing) {
      if (!canManageCustomers) {
        throw new Error('عذراً، لا تملك صلاحية تعديل بيانات العميل أو سقف الائتمان.');
      }
      // Debt is only moved by invoices/payments, never by editing a customer card.
      const balance = actor.role === 'admin' && customer.balance !== undefined
        ? (parseFloat(customer.balance) || 0)
        : (Number(existing.balance) || 0);
      this.db.run(
        `UPDATE customers
         SET name = ?, phone = ?, address = ?, credit_limit = ?, balance = ?, notes = ?,
             last_payment_date = ?, last_payment_amount = ?
         WHERE id = ?`,
        [
          name, phone, address, credit_limit, balance, notes,
          customer.last_payment_date !== undefined ? customer.last_payment_date : existing.last_payment_date,
          customer.last_payment_amount !== undefined ? customer.last_payment_amount : existing.last_payment_amount,
          id
        ]
      );
      this.saveToDisk();
      this._enqueueSync('customer', id, 'UPSERT', { id, name, phone, address, credit_limit, balance, notes });
      return { ...customer, id, name, phone, address, credit_limit, balance, notes };
    }

    if (customer.credit_limit !== undefined && Number(customer.credit_limit) > 0 && !canManageCustomers) {
      throw new Error('عذراً، لا تملك صلاحية تحديد أو تعديل سقف الائتمان.');
    }

    const balance = 0;
    this.db.run(`
      INSERT INTO customers (
        id, name, phone, address, credit_limit, balance, notes,
        last_payment_date, last_payment_amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id, name, phone, address, credit_limit, balance, notes,
      customer.last_payment_date || null,
      customer.last_payment_amount != null ? customer.last_payment_amount : null
    ]);
    this.saveToDisk();
    this._enqueueSync('customer', id, 'UPSERT', { id, name, phone, address, credit_limit, balance, notes });
    return { ...customer, id, name, phone, address, credit_limit, balance, notes };
  }

  async getCustomerLedger(customerId) {
    await this.init();
    const res = this.db.exec(`
      SELECT * FROM customer_ledger
      WHERE customer_id = ${Number(customerId) || 0}
      ORDER BY date_time DESC, id DESC
    `);
    return this._formatRows(res);
  }

  async collectCustomerPayment(customerId, amountPaid, receiptData) {
    await this.init();
    this._requirePermission('canCloseShift');
    const actor = this._requireAuth();
    this.db.run('BEGIN TRANSACTION;');

    try {
      const paymentMethod = receiptData?.paymentMethod || 'كاش';

      // 1. Read current customer balance inside transaction
      const custRows = this._formatRows(
        this.db.exec(`SELECT id, name, balance FROM customers WHERE id = ${Number(customerId) || 0} LIMIT 1`)
      );
      if (custRows.length === 0) {
        throw new Error('العميل غير موجود في قاعدة البيانات.');
      }
      const currentBalance = Number(custRows[0].balance) || 0;

      const { amount: effectiveAmount, newBalance: newBal } = validateDebtCollection(currentBalance, amountPaid);

      // 2. Deduct customer balance using parameterized prepared statement
      const updateCustStmt = this.db.prepare(`
        UPDATE customers SET
          balance = ?,
          last_payment_date = ?,
          last_payment_amount = ?
        WHERE id = ?
      `);
      updateCustStmt.run([newBal, new Date().toISOString().slice(0, 10), effectiveAmount, Number(customerId)]);
      updateCustStmt.free();

      // 3. Insert into customer ledger
      const stmt = this.db.prepare(`
        INSERT INTO customer_ledger (
          customer_id, date_time, type, ref_no, description, debit, credit, balance
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run([
        Number(customerId), new Date().toISOString(), 'PAYMENT',
        receiptData?.receiptNo || `REC-${Date.now()}`,
        `سداد نقدي (${paymentMethod})`, 0, effectiveAmount, newBal
      ]);
      stmt.free();

      // 4. If paid in CASH, update active shift's debt_collections and EXPECTED CASH!
      if (paymentMethod === 'كاش') {
        const shiftStmt = this.db.prepare(`
          UPDATE shifts SET
            debt_collections = debt_collections + ?,
            expected_cash = opening_cash + cash_sales + debt_collections + ? - petty_expenses
          WHERE status = 'OPEN'
        `);
        shiftStmt.run([effectiveAmount, effectiveAmount]);
        shiftStmt.free();
      }

      this._recordAuditLogInternal(
        actor.username || actor.full_name || 'system',
        'CUSTOMER_PAYMENT',
        'customers',
        String(customerId),
        `تحصيل مديونية من العميل [${custRows[0].name || customerId}] بقيمة ${effectiveAmount.toFixed(2)} ج.م (${paymentMethod})`
      );

      this.db.run('COMMIT;');
      this._enqueueSync('customer_payment', receiptData?.receiptNo || customerId, 'CREATE', {
        customerId, amountPaid: effectiveAmount, paymentMethod, receiptNo: receiptData?.receiptNo
      });
      await this.flushToDisk();
      console.log(`✅ Customer ${customerId} paid ${effectiveAmount} EGP (Drawer Expected Cash updated).`);
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  // --- 4. EXPENSES (F8) ---

  async recordExpense(amount, reason, shiftId, cashierName = '') {
    await this.init();
    this._requirePermission('canCloseShift');
    const actor = this._requireAuth();
    const parsedAmount = parseFloat(amount) || 0;
    if (!shiftId) {
      throw new Error('لا توجد وردية مفتوحة! لا يمكن خصم مصروف من الدرج بدون وردية.');
    }
    if (parsedAmount <= 0) {
      throw new Error('قيمة المصروف يجب أن تكون أكبر من صفر.');
    }

    // Never allow the drawer to go negative or mutate a closed Z-report.
    const shiftRow = this._formatRows(
      this.db.exec('SELECT status, expected_cash FROM shifts WHERE id = ? LIMIT 1', [String(shiftId)])
    )[0];
    if (!shiftRow) {
      throw new Error('الوردية المحددة غير موجودة! لا يمكن خصم مصروف من الدرج.');
    }
    if (shiftRow.status !== 'OPEN') {
      throw new Error('لا يمكن تسجيل مصروف على وردية مغلقة.');
    }
    const drawerAvailable = Number(shiftRow.expected_cash) || 0;
    if (parsedAmount > drawerAvailable + 0.009) {
      throw new Error(
        `المبلغ المطلوب (${parsedAmount.toFixed(2)} ج.م) يتجاوز النقدية المتاحة في الدرج (${drawerAvailable.toFixed(2)} ج.م).`
      );
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      const stmt = this.db.prepare(`
        INSERT INTO expenses (shift_id, date_time, amount, reason, cashier_name)
        VALUES (?, ?, ?, ?, ?)
      `);
      stmt.run([shiftId, new Date().toISOString(), parsedAmount, reason, cashierName]);
      stmt.free();

      // Deduct from the drawer of THIS shift only — never touch another
      // shift that happens to be OPEN, and never a closed Z-report.
      this.db.run(
        'UPDATE shifts SET petty_expenses = petty_expenses + ? WHERE id = ?',
        [parsedAmount, shiftId]
      );
      this.db.run(
        'UPDATE shifts SET expected_cash = opening_cash + cash_sales + debt_collections - petty_expenses WHERE id = ?',
        [shiftId]
      );

      this._recordAuditLogInternal(
        actor.username || actor.full_name || cashierName || 'system',
        'PETTY_EXPENSE',
        'shifts',
        String(shiftId),
        `صرف مصروف نقدي بقيمة ${parsedAmount.toFixed(2)} ج.م من الوردية #${shiftId} - السبب: ${String(reason || '').trim()}`
      );

      this.db.run('COMMIT;');
      this._enqueueSync('expense', `${shiftId}-${Date.now()}`, 'CREATE', {
        amount: parsedAmount, reason, cashierName, shiftId
      }, shiftId);
      await this.flushToDisk();
      console.log(`✅ Expense of ${parsedAmount} recorded (Drawer expected cash reduced).`);
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  // --- 4.a FIXED MONTHLY PHARMACY EXPENSES (Rent, Salaries, Electricity, etc.) ---

  async getFixedExpenses(monthKey = '') {
    await this.init();
    const cleanMonth = String(monthKey || '').trim();
    const sql = /^\d{4}-\d{2}$/.test(cleanMonth)
      ? 'SELECT * FROM fixed_expenses WHERE expense_month = ? ORDER BY id DESC'
      : 'SELECT * FROM fixed_expenses ORDER BY expense_month DESC, id DESC LIMIT 200';
    const res = /^\d{4}-\d{2}$/.test(cleanMonth)
      ? this.db.exec(sql, [cleanMonth])
      : this.db.exec(sql);
    return this._formatRows(res);
  }

  async addFixedExpense({ category = 'أخرى', title = '', amount = 0, expense_month = '', notes = '', created_by = '' } = {}) {
    await this.init();
    this._requirePermission('canManageSettings');
    const cleanTitle = String(title || '').trim();
    const cleanCategory = String(category || 'أخرى').trim() || 'أخرى';
    const parsedAmount = Number(amount);
    if (!cleanTitle) {
      throw new Error('يرجى إدخال بيان المصروف الثابت.');
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new Error('قيمة المصروف الثابت يجب أن تكون أكبر من صفر.');
    }
    const cleanMonth = /^\d{4}-\d{2}$/.test(String(expense_month || '').trim())
      ? String(expense_month).trim()
      : new Date().toISOString().slice(0, 7);
    const nowIso = new Date().toISOString();
    const actorName = String(created_by || this._currentUser?.full_name || this._currentUser?.username || 'المدير');

    const stmt = this.db.prepare(`
      INSERT INTO fixed_expenses (category, title, amount, expense_month, notes, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run([cleanCategory, cleanTitle, Math.round(parsedAmount * 100) / 100, cleanMonth, String(notes || '').trim(), actorName, nowIso]);
    stmt.free();

    const insertedId = this._formatRows(this.db.exec('SELECT last_insert_rowid() AS id'))[0]?.id;
    this._recordAuditLogInternal(
      actorName,
      'FIXED_EXPENSE_ADD',
      'fixed_expenses',
      String(insertedId || ''),
      `إضافة مصروف ثابت [${cleanCategory} - ${cleanTitle}] لشهر ${cleanMonth} بقيمة ${parsedAmount.toFixed(2)} ج.م`
    );
    await this.flushToDisk();
    return {
      id: Number(insertedId),
      category: cleanCategory,
      title: cleanTitle,
      amount: Math.round(parsedAmount * 100) / 100,
      expense_month: cleanMonth,
      notes: String(notes || '').trim(),
      created_by: actorName,
      created_at: nowIso
    };
  }

  async deleteFixedExpense(id) {
    await this.init();
    this._requirePermission('canManageSettings');
    const safeId = Number(id);
    if (!Number.isInteger(safeId) || safeId <= 0) {
      throw new Error('معرف المصروف غير صالح.');
    }
    this.db.run('DELETE FROM fixed_expenses WHERE id = ?', [safeId]);
    this._recordAuditLogInternal(
      this._currentUser?.username || 'المدير',
      'FIXED_EXPENSE_DELETE',
      'fixed_expenses',
      String(safeId),
      `حذف مصروف ثابت #${safeId}`
    );
    await this.flushToDisk();
    return { success: true };
  }

  // --- 4.b CUSTOMER SALE REFUND & AUDIT LOG ---

  async getAllRefunds(limit = 200) {
    await this.init();
    const res = this.db.exec(`
      SELECT 
        sr.*,
        inv.payment_method,
        inv.paid_cash,
        inv.paid_credit,
        inv.paid_card,
        inv.total_retail as invoice_total
      FROM sale_refunds sr
      LEFT JOIN invoices inv ON sr.invoice_id = inv.id
      ORDER BY sr.date_time DESC
      LIMIT ${Number(limit) || 200}
    `);
    return this._formatRows(res);
  }

  /**
   * Refunds recorded against one specific invoice.
   * ReportsView used to call this method before it existed, which made the
   * invoice preview swallow the error and always show "0 items".
   */
  async getInvoiceRefunds(invoiceId) {
    await this.init();
    const safeId = String(invoiceId || '').replace(/'/g, "''");
    const res = this.db.exec(`
      SELECT *
      FROM sale_refunds
      WHERE invoice_id = '${safeId}'
      ORDER BY date_time ASC
    `);
    return this._formatRows(res);
  }

  async refundInvoice(refundData) {
    await this.init();
    this._requirePermission('canRefund');

    const invoiceId = String(refundData.invoice_id || '').trim();
    if (!invoiceId) {
      throw new Error('رقم الفاتورة مطلوب لإتمام المرتجع.');
    }

    const currentShift = await this.getCurrentShift();
    // Always charge the active OPEN shift — never allow a caller to mutate a closed shift's Z-report.
    const shiftId = currentShift?.id ? String(currentShift.id) : '';
    if (!shiftId) {
      throw new Error('لا يمكن تسجيل مرتجع بيع بدون وجود وردية مفتوحة!');
    }

    const invRows = this._formatRows(this.db.exec('SELECT * FROM invoices WHERE id = ? LIMIT 1', [invoiceId]));
    if (invRows.length === 0) {
      throw new Error(`الفاتورة رقم #${invoiceId} غير موجودة في قاعدة البيانات.`);
    }
    const origInvoice = invRows[0];
    if (origInvoice.status === 'REFUNDED') {
      throw new Error(`الفاتورة #${invoiceId} تم استرجاعها بالكامل مسبقاً.`);
    }

    const origTotal = Number(origInvoice.total_retail) || 0;
    const origDiscount = Math.max(0, Number(origInvoice.discount) || 0);
    const paymentMethod = origInvoice.payment_method || 'كاش';

    // Verify previously refunded amount
    const prevRefundsRes = this.db.exec('SELECT refund_amount, items_json FROM sale_refunds WHERE invoice_id = ?', [invoiceId]);
    const prevRefunds = this._formatRows(prevRefundsRes);
    const prevRefundedAmount = prevRefunds.reduce((sum, r) => sum + (Number(r.refund_amount) || 0), 0);
    const remainingEligibleAmount = Math.max(0, origTotal - prevRefundedAmount);

    if (remainingEligibleAmount <= 0.009) {
      throw new Error(`تم استرجاع كامل قيمة الفاتورة #${invoiceId} مسبقاً.`);
    }

    const hasSuppliedRefundAmount =
      refundData.refund_amount !== undefined &&
      refundData.refund_amount !== null &&
      String(refundData.refund_amount).trim() !== '';
    const suppliedRefundAmount = hasSuppliedRefundAmount ? Number(refundData.refund_amount) : null;
    if (hasSuppliedRefundAmount && (!Number.isFinite(suppliedRefundAmount) || suppliedRefundAmount <= 0)) {
      throw new Error('مبلغ المرتجع يجب أن يكون أكبر من صفر.');
    }

    const reason = String(refundData.reason || 'طلب العميل').trim();
    const cashierName = String(refundData.cashier_name || this._currentUser?.full_name || 'الكاشير').trim();

    // Fetch original items from invoice_items directly — never trust client list blindly
    const origItemsRes = this.db.exec('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);
    const origInvoiceItems = this._formatRows(origItemsRes);

    // Sum previously refunded quantities per (medicine_id, unit_type)
    const previouslyRefundedQtyMap = new Map(); // key: `${medicine_id}_${unit_type}` => total qty
    for (const pr of prevRefunds) {
      let prItems = [];
      try { prItems = JSON.parse(pr.items_json || '[]'); } catch (e) {}
      for (const pi of prItems) {
        const uType = pi.unit_type || (pi.is_strip ? 'strip' : 'box');
        const key = `${Number(pi.medicine_id)}_${uType}`;
        previouslyRefundedQtyMap.set(key, (previouslyRefundedQtyMap.get(key) || 0) + (Number(pi.quantity) || 0));
      }
    }

    // Determine items to refund
    const hasExplicitItems = Array.isArray(refundData.items) && refundData.items.length > 0;
    const incomingItems = hasExplicitItems ? refundData.items : origInvoiceItems;
    const isFullRemainingRequested = hasSuppliedRefundAmount
      ? Math.abs(suppliedRefundAmount - remainingEligibleAmount) <= 0.01
      : !hasExplicitItems;

    const validatedItemsToRefund = [];
    for (const inc of incomingItems) {
      const medId = Number(inc.medicine_id);
      const uType = inc.unit_type || (inc.is_strip ? 'strip' : 'box');
      const key = `${medId}_${uType}`;

      const origLine = origInvoiceItems.find((oi) => {
        const origUType = oi.unit_type || (oi.is_strip ? 'strip' : 'box');
        return Number(oi.medicine_id) === medId && origUType === uType;
      });
      if (!origLine) {
        throw new Error(`الصنف رقم #${medId} لا ينتمي إلى الفاتورة الأصلية #${invoiceId}.`);
      }

      const origQty = Number(origLine.quantity) || 0;
      const alreadyReturned = previouslyRefundedQtyMap.get(key) || 0;
      const remainingQty = Math.max(0, origQty - alreadyReturned);

      let qtyToReturn = Number(inc.quantity) || 0;
      // Only auto-cap remaining qty when caller didn't pass explicit items (full-invoice fallback)
      if (!hasExplicitItems && isFullRemainingRequested && (qtyToReturn <= 0 || qtyToReturn > remainingQty)) {
        qtyToReturn = remainingQty;
      }

      if (qtyToReturn > (remainingQty + 0.0001)) {
        throw new Error(`الكمية المرتجعة من [${origLine.trade_name_ar || origLine.trade_name}] (${qtyToReturn}) تتجاوز الكمية المتبقية القابلة للإرجاع (${remainingQty}).`);
      }

      if (qtyToReturn > 0) {
        // Track cumulative return inside this same payload to block duplicate-line double restock
        previouslyRefundedQtyMap.set(key, alreadyReturned + qtyToReturn);
        validatedItemsToRefund.push({
          medicine_id: medId,
          is_strip: uType === 'strip' ? 1 : 0,
          unit_type: uType,
          quantity: qtyToReturn,
          unit_price: Number(origLine.unit_price) || 0,
          trade_name: origLine.trade_name || '',
          trade_name_ar: origLine.trade_name_ar || ''
        });
      }
    }

    if (validatedItemsToRefund.length === 0) {
      throw new Error('يرجى تحديد كمية صنف واحد على الأقل لإرجاعه.');
    }

    // Recompute refund amount from authoritative invoice_items unit prices and invoice discount ratio
    const rawRefundSubtotal = validatedItemsToRefund.reduce(
      (sum, v) => sum + (v.quantity * v.unit_price),
      0
    );
    const origSubtotalFromItems = origInvoiceItems.reduce(
      (sum, oi) => sum + ((Number(oi.quantity) || 0) * (Number(oi.unit_price) || 0)),
      0
    );
    const origSubtotal = origSubtotalFromItems > 0 ? origSubtotalFromItems : (origTotal + origDiscount);
    const discountRatio = origSubtotal > 0 && origDiscount > 0
      ? Math.min(1, Math.max(0, origDiscount / origSubtotal))
      : 0;
    const computedRefundAmount = Math.round((rawRefundSubtotal * (1 - discountRatio)) * 100) / 100;

    if (hasSuppliedRefundAmount && Math.abs(suppliedRefundAmount - computedRefundAmount) > 0.05) {
      throw new Error(`مبلغ المرتجع (${suppliedRefundAmount.toFixed(2)}) لا يطابق قيمة الأصناف المرتجعة المحسوبة (${computedRefundAmount.toFixed(2)} ج.م).`);
    }

    const refundAmount = computedRefundAmount;
    if (refundAmount <= 0) {
      throw new Error('مبلغ المرتجع يجب أن يكون أكبر من صفر.');
    }
    if (refundAmount > (remainingEligibleAmount + 0.01)) {
      throw new Error(`مبلغ المرتجع المطلوب (${refundAmount.toFixed(2)}) يتجاوز المتبقي القابل للاسترجاع للفاتورة (${remainingEligibleAmount.toFixed(2)} ج.م)`);
    }

    // Unique refund ID using timestamp + random crypto/hex
    const randSuffix = Math.floor(Math.random() * 900000 + 100000);
    const refundId = `REF-${Date.now()}-${randSuffix}`;
    const nowIso = new Date().toISOString();
    const originalShiftId = origInvoice.shift_id || '';

    this.db.run('BEGIN TRANSACTION;');
    try {
      // 1. Insert Refund Record (storing only clean items array)
      const cleanItemsJson = JSON.stringify(
        validatedItemsToRefund.map((v) => ({
          medicine_id: v.medicine_id,
          is_strip: v.is_strip,
          unit_type: v.unit_type,
          quantity: v.quantity
        }))
      );

      const stmt = this.db.prepare(`
        INSERT INTO sale_refunds (
          id, invoice_id, shift_id, original_shift_id, cashier_name,
          date_time, refund_amount, reason, items_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run([
        refundId, invoiceId, shiftId, originalShiftId, cashierName,
        nowIso, refundAmount, reason, cleanItemsJson
      ]);
      stmt.free();

      // 2. Restock medicines in inventory with naturalization across Box / Strip / Unit
      const stockStmt = this.db.prepare('UPDATE medicines SET stock_boxes = ?, stock_strips = ?, stock_units = ? WHERE id = ?');
      for (const item of validatedItemsToRefund) {
        const medId = Number(item.medicine_id);
        const qty = Number(item.quantity) || 0;
        if (!medId || qty <= 0) continue;

        const medRows = this._formatRows(this.db.exec(`SELECT stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip FROM medicines WHERE id = ${medId} LIMIT 1`));
        if (medRows.length === 0) continue;

        const med = medRows[0];
        const spb = Math.max(1, parseInt(med.strips_per_box, 10) || 1);
        const ups = Math.max(1, parseInt(med.units_per_strip, 10) || 1);
        let boxes = Math.max(0, parseInt(med.stock_boxes, 10) || 0);
        let strips = Math.max(0, parseInt(med.stock_strips, 10) || 0);
        let units = Math.max(0, parseInt(med.stock_units, 10) || 0);

        let returnedSmallestUnits = 0;
        const uType = item.unit_type || (item.is_strip ? 'strip' : 'box');
        if (uType === 'box') {
          returnedSmallestUnits = qty * spb * ups;
        } else if (uType === 'strip') {
          returnedSmallestUnits = qty * ups;
        } else {
          returnedSmallestUnits = qty;
        }

        const currentTotalUnits = (boxes * spb * ups) + (strips * ups) + units;
        const newTotalUnits = currentTotalUnits + returnedSmallestUnits;

        const unitsPerBox = spb * ups;
        const newBoxes = Math.floor(newTotalUnits / unitsPerBox);
        const remAfterBoxes = newTotalUnits % unitsPerBox;
        const newStrips = Math.floor(remAfterBoxes / ups);
        const newUnits = remAfterBoxes % ups;

        stockStmt.run([newBoxes, newStrips, newUnits, medId]);
      }
      stockStmt.free();

      // 3. Deduct from Shift and/or Customer Balance according to original payment method
      // Note: Drawer cash is deducted from the CURRENT open shift because actual cash is given out now.
      // Never clamp cash_sales to 0: cross-shift cash refunds paid from opening_cash MUST reduce expected_cash!
      if (paymentMethod === 'كاش') {
        this.db.run(
          `UPDATE shifts
           SET cash_sales = cash_sales - ?,
               total_sales = total_sales - ?
           WHERE id = ?`,
          [refundAmount, refundAmount, shiftId]
        );
        this.db.run(
          'UPDATE shifts SET expected_cash = opening_cash + cash_sales + debt_collections - petty_expenses WHERE id = ?',
          [shiftId]
        );
      } else if (paymentMethod === 'فيزا') {
        this.db.run(
          `UPDATE shifts
           SET visa_sales = visa_sales - ?,
               total_sales = total_sales - ?
           WHERE id = ?`,
          [refundAmount, refundAmount, shiftId]
        );
      } else if (paymentMethod === 'إنستاباي') {
        this.db.run(
          `UPDATE shifts
           SET instapay_sales = instapay_sales - ?,
               total_sales = total_sales - ?
           WHERE id = ?`,
          [refundAmount, refundAmount, shiftId]
        );
      } else if (paymentMethod === 'آجل') {
        let creditApplied = refundAmount;
        let excessCash = 0;
        if (origInvoice.customer_name || origInvoice.customer_phone) {
          const creditRes = this._applyCreditRefund(
            origInvoice.customer_name,
            refundAmount,
            refundId,
            nowIso,
            `مرتجع آجل - فاتورة ${invoiceId}`,
            { customerPhone: origInvoice.customer_phone || '' }
          );
          if (creditRes) {
            creditApplied = creditRes.creditApplied;
            excessCash = creditRes.excessCash;
          }
        }
        this.db.run(
          `UPDATE shifts
           SET credit_sales = credit_sales - ?,
               cash_sales = cash_sales - ?,
               total_sales = total_sales - ?
           WHERE id = ?`,
          [creditApplied, excessCash, refundAmount, shiftId]
        );
        if (excessCash > 0) {
          this.db.run(
            'UPDATE shifts SET expected_cash = opening_cash + cash_sales + debt_collections - petty_expenses WHERE id = ?',
            [shiftId]
          );
        }
      } else if (paymentMethod === 'مختلط') {
        // Proportionate 3-way split across paid_cash, paid_credit, paid_card
        const invPaidCash = Math.max(0, Number(origInvoice.paid_cash) || 0);
        const invPaidCredit = Math.max(0, Number(origInvoice.paid_credit) || 0);
        const invPaidCard = Math.max(0, Number(origInvoice.paid_card) || 0);
        const denom = (invPaidCash + invPaidCredit + invPaidCard) || origTotal || 1;

        let refundCash = Math.round((refundAmount * (invPaidCash / denom)) * 100) / 100;
        let refundCredit = Math.round((refundAmount * (invPaidCredit / denom)) * 100) / 100;
        let refundCard = Math.round((refundAmount * (invPaidCard / denom)) * 100) / 100;

        // Ensure sum matches refundAmount exactly (absorb rounding into largest allocation)
        const diffRounding = Math.round((refundAmount - (refundCash + refundCredit + refundCard)) * 100) / 100;
        if (diffRounding !== 0) {
          if (refundCash >= refundCredit && refundCash >= refundCard) {
            refundCash = Math.max(0, Math.round((refundCash + diffRounding) * 100) / 100);
          } else if (refundCredit >= refundCash && refundCredit >= refundCard) {
            refundCredit = Math.max(0, Math.round((refundCredit + diffRounding) * 100) / 100);
          } else {
            refundCard = Math.max(0, Math.round((refundCard + diffRounding) * 100) / 100);
          }
        }

        let creditApplied = refundCredit;
        if (refundCredit > 0 && (origInvoice.customer_name || origInvoice.customer_phone)) {
          const creditRes = this._applyCreditRefund(
            origInvoice.customer_name,
            refundCredit,
            refundId,
            nowIso,
            `مرتجع آجل - فاتورة ${invoiceId}`,
            { customerPhone: origInvoice.customer_phone || '' }
          );
          if (creditRes) {
            creditApplied = creditRes.creditApplied;
            refundCash = Math.round((refundCash + creditRes.excessCash) * 100) / 100;
          }
        }

        this.db.run(
          `UPDATE shifts
           SET cash_sales = cash_sales - ?,
               credit_sales = credit_sales - ?,
               visa_sales = visa_sales - ?,
               total_sales = total_sales - ?
           WHERE id = ?`,
          [refundCash, creditApplied, refundCard, refundAmount, shiftId]
        );
        this.db.run(
          'UPDATE shifts SET expected_cash = opening_cash + cash_sales + debt_collections - petty_expenses WHERE id = ?',
          [shiftId]
        );
      }

      // 4. Update Invoice Status if fully refunded
      if ((prevRefundedAmount + refundAmount) >= (origTotal - 0.01)) {
        this.db.run(`UPDATE invoices SET status = 'REFUNDED' WHERE id = ?`, [invoiceId]);
      }

      // 5. Record Audit Log
      this._recordAuditLogInternal(
        cashierName,
        'REFUND',
        'invoice',
        invoiceId,
        `استرجاع مبيعات بقيمة ${refundAmount.toFixed(2)} ج.م [طريقة الدفع: ${paymentMethod}] - السبب: ${reason}`
      );

      this.db.run('COMMIT;');
      this._enqueueSync('sale_refund', refundId, 'CREATE', {
        id: refundId,
        invoice_id: invoiceId,
        shift_id: shiftId,
        original_shift_id: originalShiftId,
        refund_amount: refundAmount,
        reason,
        cashier_name: cashierName,
        date_time: nowIso,
        items: cleanItemsJson
      }, shiftId);
      await this.flushToDisk();

      return { success: true, refundId, refundAmount };
    } catch (err) {
      this.db.run('ROLLBACK;');
      throw err;
    }
  }

  // Record Audit Trail
  _recordAuditLogInternal(userName, action, entity, entityId, details) {
    try {
      const stmt = this.db.prepare(`
        INSERT INTO audit_logs (user_name, action, entity, entity_id, details, date_time)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      stmt.run([userName, action, entity, entityId, details, new Date().toISOString()]);
      stmt.free();
    } catch (e) {
      console.warn('Audit log write error:', e);
    }
  }

  async recordAudit(action, entity, entityId, details, userName = '') {
    await this.init();
    this._recordAuditLogInternal(userName || 'المستخدم', action, entity, entityId, details);
    this.saveToDisk();
  }

  async getAuditLogs(limit = 100) {
    await this.init();
    const res = this.db.exec(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ${Number(limit) || 100}`);
    return this._formatRows(res);
  }

  // Stock Take / Physical Inventory Audits
  async getMedicinesForStockTake(page = 1, pageSize = 500) {
    await this.init();
    const offset = (Math.max(1, page) - 1) * pageSize;
    const res = this.db.exec(`
      SELECT id, trade_name, trade_name_ar, barcode, stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip, price_box, price_strip, price_unit, shelf, category
      FROM medicines
      ORDER BY id ASC
      LIMIT ${pageSize} OFFSET ${offset}
    `);
    const totalRes = this.db.exec('SELECT COUNT(*) as count FROM medicines');
    const total = this._formatRows(totalRes)[0]?.count || 0;
    return { items: this._formatRows(res), total, hasMore: offset + pageSize < total };
  }

  async saveStockTake(stockTakeData) {
    await this.init();
    this._requirePermission('canStockTake');

    const title = stockTakeData.title || `جرد مخزون - ${new Date().toLocaleDateString('ar-EG')}`;
    const items = Array.isArray(stockTakeData.items) ? stockTakeData.items : [];
    const auditor = stockTakeData.auditor_name || this._currentUser?.full_name || 'مدير الصيدلية';
    const notes = stockTakeData.notes || '';

    this.db.run('BEGIN TRANSACTION;');
    try {
      let discrepancyCount = 0;
      let netDiffValue = 0;

      const updateMedStmt = this.db.prepare('UPDATE medicines SET stock_boxes = ?, stock_strips = ?, stock_units = ? WHERE id = ?');

      for (const item of items) {
        const medId = Number(item.id);
        if (!Number.isFinite(medId) || medId <= 0) continue;

        // Fetch current stock from the database directly
        const currentRows = this._formatRows(
          this.db.exec(`SELECT stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip, price_box FROM medicines WHERE id = ${medId} LIMIT 1`)
        );
        if (currentRows.length === 0) continue;

        const currentMed = currentRows[0];
        const spb = Math.max(1, parseInt(currentMed.strips_per_box, 10) || 1);
        const ups = Math.max(1, parseInt(currentMed.units_per_strip, 10) || 1);
        const unitsPerBox = spb * ups;
        const priceBox = Number(currentMed.price_box) || 0;

        const rawActualBoxes = Number(item.actual_boxes);
        const rawActualStrips = Number(item.actual_strips != null ? item.actual_strips : 0);
        const rawActualUnits = Number(item.actual_units != null ? item.actual_units : 0);

        if (!Number.isFinite(rawActualBoxes) || rawActualBoxes < 0 ||
            !Number.isFinite(rawActualStrips) || rawActualStrips < 0 ||
            !Number.isFinite(rawActualUnits) || rawActualUnits < 0) {
          throw new Error(`قيم الجرد للصنف #${medId} غير صالحة (NaN أو سالبة).`);
        }

        // Naturalize input actual count across all 3 tiers (boxes -> strips -> units)
        const actualTotalUnits = Math.round(
          (Math.floor(rawActualBoxes) * unitsPerBox) +
          (Math.floor(rawActualStrips) * ups) +
          Math.floor(rawActualUnits)
        );
        const finalBoxes = Math.floor(actualTotalUnits / unitsPerBox);
        const remAfterBoxes = actualTotalUnits % unitsPerBox;
        const finalStrips = Math.floor(remAfterBoxes / ups);
        const finalUnits = remAfterBoxes % ups;

        const currentBoxes = Math.max(0, parseInt(currentMed.stock_boxes, 10) || 0);
        const currentStrips = Math.max(0, parseInt(currentMed.stock_strips, 10) || 0);
        const currentUnits = Math.max(0, parseInt(currentMed.stock_units, 10) || 0);
        const currentTotalUnits = (currentBoxes * unitsPerBox) + (currentStrips * ups) + currentUnits;

        const diffUnits = actualTotalUnits - currentTotalUnits;
        if (diffUnits !== 0) {
          discrepancyCount++;
          const diffBoxesEquiv = diffUnits / unitsPerBox;
          netDiffValue += diffBoxesEquiv * priceBox;
          updateMedStmt.run([finalBoxes, finalStrips, finalUnits, medId]);
        }
      }
      updateMedStmt.free();

      netDiffValue = Math.round(netDiffValue * 100) / 100;

      const nowIso = new Date().toISOString();
      const stmt = this.db.prepare(`
        INSERT INTO stock_takes (title, created_at, total_items, discrepancy_count, net_difference_value, auditor_name, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run([title, nowIso, items.length, discrepancyCount, netDiffValue, auditor, notes]);
      stmt.free();

      // Retrieve inserted stock take id
      const lastIdRes = this.db.exec('SELECT last_insert_rowid() as id');
      const stockTakeId = this._formatRows(lastIdRes)[0]?.id || Date.now();

      this._recordAuditLogInternal(
        auditor,
        'STOCK_TAKE',
        'inventory',
        `${items.length} items`,
        `إجراء جرد مخزون فعلي: فروقات في ${discrepancyCount} صنف بقيمة ${netDiffValue.toFixed(2)} ج.م`
      );

      this.db.run('COMMIT;');
      this.saveToDisk();

      this._enqueueSync('stock_take', String(stockTakeId), 'CREATE', {
        id: stockTakeId,
        title,
        created_at: nowIso,
        total_items: items.length,
        discrepancy_count: discrepancyCount,
        net_difference_value: netDiffValue,
        auditor_name: auditor,
        notes
      });

      return { success: true, discrepancyCount, netDiffValue };
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  async getStockTakes(limit = 30) {
    await this.init();
    const res = this.db.exec(`SELECT * FROM stock_takes ORDER BY id DESC LIMIT ${Number(limit) || 30}`);
    return this._formatRows(res);
  }

  // --- 5. SHIFT MANAGEMENT & Z-REPORT ---

  async getCurrentShift() {
    await this.init();
    const res = this.db.exec("SELECT * FROM shifts WHERE status = 'OPEN' ORDER BY opened_at DESC LIMIT 1");
    const rows = this._formatRows(res);
    return rows[0] || null;
  }

  async getShiftsHistory(limit = 30) {
    await this.init();
    const res = this.db.exec(`
      SELECT * FROM shifts
      WHERE status = 'CLOSED'
      ORDER BY opened_at DESC
      LIMIT ${Number(limit) || 30}
    `);
    return this._formatRows(res);
  }

  async openShift(shiftData) {
    await this.init();
    this._requireAuth();
    const {
      id,
      shift_number = 1,
      cashier_name,
      opened_at = new Date().toISOString(),
      opening_cash
    } = shiftData;

    if (!Number.isFinite(Number(opening_cash)) || Number(opening_cash) < 0) {
      throw new Error('عهدة بداية الوردية يجب أن تكون صفراً أو مبلغاً موجباً.');
    }
    if (!String(cashier_name || '').trim()) {
      throw new Error('اسم مسؤول الوردية إجباري.');
    }

    // Never silently close an open shift without counting actual cash.
    const openRows = this._formatRows(
      this.db.exec("SELECT id FROM shifts WHERE status = 'OPEN' LIMIT 1")
    );
    if (openRows.length > 0) {
      throw new Error('يوجد وردية مفتوحة حالياً! يجب إغلاقها بإدخال النقدية الفعلية أولاً.');
    }

    const existingShift = this._formatRows(
      this.db.exec('SELECT id FROM shifts WHERE id = ? LIMIT 1', [String(id || '')])
    );
    if (existingShift.length > 0) {
      throw new Error(`معرف الوردية #${id} مستخدم مسبقاً ولا يمكن إعادة فتحه.`);
    }

    const stmt = this.db.prepare(`
      INSERT INTO shifts (
        id, shift_number, cashier_name, opened_at, opening_cash,
        cash_sales, visa_sales, instapay_sales, credit_sales, total_sales,
        debt_collections, petty_expenses, expected_cash, actual_cash, discrepancy, status
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?, 0, 'OPEN')
    `);
    stmt.run([id, shift_number, cashier_name, opened_at, opening_cash, opening_cash, opening_cash]);
    stmt.free();

    this._enqueueSync('shift', id, 'OPEN', { id, shift_number, cashier_name, opened_at, opening_cash }, id);
    await this.flushToDisk();
    return shiftData;
  }

  async closeShift(shiftIdOrData, actualCashParam) {
    await this.init();
    this._requirePermission('canCloseShift');
    const requestedId = String(
      typeof shiftIdOrData === 'object' && shiftIdOrData !== null ? (shiftIdOrData.id || '') : (shiftIdOrData || '')
    ).trim();
    const actualCashCounted = typeof shiftIdOrData === 'object' && shiftIdOrData !== null
      ? (shiftIdOrData.actual_cash !== undefined ? shiftIdOrData.actual_cash : actualCashParam)
      : actualCashParam;

    if (
      actualCashCounted === null ||
      actualCashCounted === undefined ||
      String(actualCashCounted).trim() === '' ||
      !Number.isFinite(Number(actualCashCounted)) ||
      Number(actualCashCounted) < 0
    ) {
      throw new Error('يجب إدخال النقدية الفعلية بالجرد (صفر أو مبلغ موجب) لإغلاق الوردية.');
    }

    // Fetch the authoritative shift row from SQLite — never trust caller-supplied sales totals
    let dbShift = null;
    if (requestedId) {
      const rows = this._formatRows(this.db.exec('SELECT * FROM shifts WHERE id = ? LIMIT 1', [requestedId]));
      dbShift = rows[0] || null;
    } else {
      dbShift = await this.getCurrentShift();
    }

    if (!dbShift) {
      throw new Error('الوردية المطلوب إغلاقها غير موجودة.');
    }
    if (dbShift.status === 'CLOSED') {
      throw new Error(`الوردية #${dbShift.id} مغلقة مسبقاً.`);
    }

    const shiftId = String(dbShift.id);
    const openingCash = Number(dbShift.opening_cash) || 0;
    const cashSales = Number(dbShift.cash_sales) || 0;
    const visaSales = Number(dbShift.visa_sales) || 0;
    const instapaySales = Number(dbShift.instapay_sales) || 0;
    const creditSales = Number(dbShift.credit_sales) || 0;
    const totalSales = Number(dbShift.total_sales) || 0;
    const debtCollections = Number(dbShift.debt_collections) || 0;
    const pettyExpenses = Number(dbShift.petty_expenses) || 0;

    // Strict Cash Calculation from authoritative DB row:
    // Expected Cash = opening_cash + cash_sales (CASH ONLY) + debt_collections - petty_expenses
    const expected = Math.round((openingCash + cashSales + debtCollections - pettyExpenses) * 100) / 100;
    const parsedCounted = parseFloat(actualCashCounted);
    const counted = Number.isFinite(parsedCounted) ? Math.round(parsedCounted * 100) / 100 : 0;
    const discrepancy = Math.round((counted - expected) * 100) / 100;
    const closedAt = new Date().toISOString();

    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run(
        `UPDATE shifts SET
          closed_at = ?,
          expected_cash = ?,
          actual_cash = ?,
          discrepancy = ?,
          status = 'CLOSED'
        WHERE id = ? AND status = 'OPEN'`,
        [closedAt, expected, counted, discrepancy, shiftId]
      );
      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }

    this._enqueueSync('shift', shiftId, 'CLOSE', {
      id: shiftId,
      shift_number: dbShift.shift_number || null,
      cashier_name: dbShift.cashier_name || null,
      opened_at: dbShift.opened_at || null,
      closed_at: closedAt,
      status: 'CLOSED',
      opening_cash: openingCash,
      cash_sales: cashSales,
      visa_sales: visaSales,
      instapay_sales: instapaySales,
      credit_sales: creditSales,
      total_sales: totalSales,
      debt_collections: debtCollections,
      petty_expenses: pettyExpenses,
      expected_cash: expected,
      actual_cash: counted,
      discrepancy
    }, shiftId);
    // Write the closed shift to disk BEFORE snapshotting, otherwise the backup
    // could miss the very shift it is named after.
    await this.flushToDisk();
    console.log(`🔒 Shift ${shiftId} closed: Expected=${expected}, Counted=${counted}, Discrepancy=${discrepancy}`);

    // Automatic SQLite Database Backup to offline backups folder
    try {
      const bridge = getElectronBridge();
      if (bridge) {
        await bridge.invoke('db:backup', `shift_${shiftId}`);
      }
    } catch (bkErr) {
      console.warn('Backup trigger error:', bkErr);
    }

    return {
      ...dbShift,
      status: 'CLOSED',
      closed_at: closedAt,
      expected_cash: expected,
      actual_cash: counted,
      discrepancy
    };
  }

  // Complete Detailed Audit of a Shift (All sold items, purchases, cash audit, expenses)
  async getShiftFullAudit(shiftId) {
    await this.init();
    const safeId = String(shiftId).replace(/'/g, "''");
    
    // 1. Shift record
    let shiftRes = this.db.exec(`SELECT * FROM shifts WHERE id = '${safeId}' LIMIT 1`);
    let shift = this._formatRows(shiftRes)[0];
    if (!shift) {
      shiftRes = this.db.exec(`SELECT * FROM shifts WHERE id LIKE '%${safeId}%' OR status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`);
      shift = this._formatRows(shiftRes)[0];
    }
    
    if (!shift) {
      shift = {
        id: shiftId,
        cashier_name: 'الكاشير المسؤول',
        opened_at: new Date().toISOString(),
        opening_cash: 500,
        cash_sales: 0,
        visa_sales: 0,
        instapay_sales: 0,
        credit_sales: 0,
        total_sales: 0,
        debt_collections: 0,
        petty_expenses: 0,
        expected_cash: 500,
        actual_cash: 500,
        discrepancy: 0,
        status: 'OPEN'
      };
    }

    // 2. Aggregated Sold Medicines during this shift
    const soldItemsRes = this.db.exec(`
      SELECT 
        ii.trade_name,
        ii.trade_name_ar,
        ii.is_strip,
        SUM(ii.quantity) as total_qty,
        AVG(ii.unit_price) as unit_price,
        SUM(ii.total_price) as total_amount
      FROM invoice_items ii
      JOIN invoices inv ON ii.invoice_id = inv.id
      WHERE inv.shift_id = '${safeId}' OR (inv.date_time >= '${shift.opened_at}' AND (inv.date_time <= '${shift.closed_at || new Date().toISOString()}'))
      GROUP BY ii.trade_name, ii.is_strip
      ORDER BY total_amount DESC
    `);
    const soldItems = this._formatRows(soldItemsRes);

    // 3. Sales Invoices
    const invoicesRes = this.db.exec(`
      SELECT * FROM invoices 
      WHERE shift_id = '${safeId}' OR (date_time >= '${shift.opened_at}' AND (date_time <= '${shift.closed_at || new Date().toISOString()}'))
      ORDER BY date_time ASC
    `);
    const invoices = this._formatRows(invoicesRes);

    // 4. Purchases / Supply Invoices during this shift
    const purchasesRes = this.db.exec(`
      SELECT * FROM purchases 
      WHERE shift_id = '${safeId}' OR (date_time >= '${shift.opened_at}' AND (date_time <= '${shift.closed_at || new Date().toISOString()}'))
      ORDER BY date_time ASC
    `);
    const purchases = this._formatRows(purchasesRes);

    // For each purchase, fetch its line items
    for (const pur of purchases) {
      const pItemsRes = this.db.exec('SELECT * FROM purchase_items WHERE purchase_id = ?', [pur.id]);
      pur.items = this._formatRows(pItemsRes);
    }

    // 5. Petty Expenses
    const expRes = this.db.exec(`
      SELECT * FROM expenses 
      WHERE shift_id = '${safeId}' OR (date_time >= '${shift.opened_at}' AND (date_time <= '${shift.closed_at || new Date().toISOString()}'))
      ORDER BY date_time ASC
    `);
    const expenses = this._formatRows(expRes);

    // 5.b Supplier returns / disposal notes during this shift
    const returnsRes = this.db.exec(`
      SELECT * FROM supplier_returns
      WHERE shift_id = '${safeId}' OR (date_time >= '${shift.opened_at}' AND (date_time <= '${shift.closed_at || new Date().toISOString()}'))
      ORDER BY date_time ASC
    `);
    const returns = this._formatRows(returnsRes);
    const supplier_returns_total = returns
      .filter((r) => r.kind !== 'DISPOSAL')
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const disposals_total = returns
      .filter((r) => r.kind === 'DISPOSAL')
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

    // 5.b-2 Customer sale refunds during this shift
    const refundsRes = this.db.exec(`
      SELECT * FROM sale_refunds
      WHERE shift_id = '${safeId}' OR (date_time >= '${shift.opened_at}' AND (date_time <= '${shift.closed_at || new Date().toISOString()}'))
      ORDER BY date_time ASC
    `);
    const saleRefunds = this._formatRows(refundsRes);
    const customer_refunds_total = saleRefunds.reduce((sum, r) => sum + (Number(r.refund_amount) || 0), 0);

    // 5.c Out of stock items at shift close
    const outOfStockRes = this.db.exec(`
      SELECT id, barcode, trade_name, trade_name_ar, stock_boxes, stock_strips, price_box, price_strip
      FROM medicines
      WHERE stock_boxes <= 0 AND stock_strips <= 0
      LIMIT 100
    `);
    const outOfStock = this._formatRows(outOfStockRes);

    // 6. Summary stats
    const opening_cash = shift.opening_cash || 0;
    const cash_sales = shift.cash_sales || 0;
    const visa_sales = shift.visa_sales || 0;
    const instapay_sales = shift.instapay_sales || 0;
    const credit_sales = shift.credit_sales || 0;
    const total_sales = shift.total_sales || (cash_sales + visa_sales + instapay_sales + credit_sales);
    const debt_collections = shift.debt_collections || 0;
    const petty_expenses = shift.petty_expenses || 0;
    const expected_cash =
      shift.expected_cash !== null && shift.expected_cash !== undefined
        ? Number(shift.expected_cash)
        : Math.round((opening_cash + cash_sales + debt_collections - petty_expenses) * 100) / 100;
    const actual_cash = shift.actual_cash !== undefined ? shift.actual_cash : expected_cash;
    const discrepancy = actual_cash - expected_cash;

    return {
      shift,
      summary: {
        id: shift.id,
        cashier_name: shift.cashier_name || 'الكاشير المسؤول',
        opened_at: shift.opened_at,
        closed_at: shift.closed_at,
        opening_cash,
        cash_sales,
        visa_sales,
        instapay_sales,
        credit_sales,
        total_sales,
        debt_collections,
        petty_expenses,
        customer_refunds_total,
        expected_cash,
        actual_cash,
        discrepancy,
        supplier_returns_total,
        disposals_total,
        sales_invoices_count: invoices.length,
        purchases_count: purchases.length,
        expenses_count: expenses.length,
        returns_count: returns.length,
        refunds_count: saleRefunds.length,
        status: shift.status
      },
      soldItems,
      invoices,
      purchases,
      expenses,
      returns,
      saleRefunds,
      outOfStock
    };
  }

  // --- ONLINE / OFFLINE OUTBOX & SYNC ENGINE ---
  // Every state-changing operation is appended to `sync_queue`. While the
  // device is offline the queue simply grows (the app keeps working 100%).
  // As soon as connectivity returns, the queue is uploaded in batches to the
  // configured endpoint, or archived locally when no cloud endpoint is set.

  _getSyncSettings() {
    try {
      if (typeof localStorage === 'undefined') return { ...DEFAULT_SETTINGS };
      const saved = JSON.parse(localStorage.getItem('PHARMACY_SETTINGS') || '{}') || {};
      // Merge with the defaults so a settings record saved by an older
      // version still carries `cloudPharmacyId`. Without this the QR code and
      // the uploaded snapshot could end up under two different pharmacy IDs
      // and the hosted report would come up empty.
      const settings = { ...DEFAULT_SETTINGS, ...saved };
      // When no explicit cloud endpoint is configured, the embedded LAN
      // report server doubles as the sync endpoint so shift reports are
      // complete on any phone without internet.
      if (!String(settings.syncEndpoint || '').trim()) {
        const autoEndpoint = getSyncEndpoint();
        // Offline-first: never auto-fill a public internet endpoint when cloud sync is OFF.
        if (autoEndpoint && (settings.enableCloudSync === true || isPrivateHost(autoEndpoint))) {
          settings.syncEndpoint = autoEndpoint;
        }
      }
      return settings;
    } catch (e) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  _isOnline() {
    try {
      return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    } catch (e) {
      return true;
    }
  }

  _enqueueSync(entityType, entityId, action, payload = null, shiftId = null) {
    try {
      const stmt = this.db.prepare(`
        INSERT INTO sync_queue (entity_type, entity_id, action, payload, shift_id, created_at, synced)
        VALUES (?, ?, ?, ?, ?, ?, 0)
      `);
      stmt.run([
        entityType,
        String(entityId ?? ''),
        action,
        JSON.stringify(payload || {}),
        shiftId || null,
        new Date().toISOString()
      ]);
      stmt.free();
      this.saveToDisk();

      // Always try to flush shortly (debounced so bulk operations batch up).
      // The flush itself skips the cloud while there is no internet, but the
      // local copy is still completed so the on-site QR report stays whole.
      if (typeof window !== 'undefined') {
        clearTimeout(this._syncFlushTimer);
        this._syncFlushTimer = setTimeout(() => {
          this.flushSyncQueue().catch(() => {});
        }, 900);
      }
    } catch (e) {
      console.warn('Failed to enqueue sync operation:', e);
    }
  }

  async getSyncStatus() {
    await this.init();
    const pending = this._formatRows(
      this.db.exec('SELECT COUNT(*) AS c FROM sync_queue WHERE synced = 0')
    )[0]?.c || 0;
    const failed = this._formatRows(
      this.db.exec('SELECT COUNT(*) AS c FROM sync_queue WHERE synced = 0 AND attempts > 0')
    )[0]?.c || 0;
    const localArchived = this._formatRows(
      this.db.exec('SELECT COUNT(*) AS c FROM sync_queue WHERE synced = 2')
    )[0]?.c || 0;
    const cloudPending = this._formatRows(
      this.db.exec('SELECT COUNT(*) AS c FROM sync_queue WHERE cloud_synced != 1')
    )[0]?.c || 0;
    const lastCloudSynced = this._formatRows(
      this.db.exec('SELECT cloud_synced_at FROM sync_queue WHERE cloud_synced = 1 ORDER BY cloud_synced_at DESC LIMIT 1')
    )[0]?.cloud_synced_at || null;
    const lastSynced = this._formatRows(
      this.db.exec('SELECT synced_at FROM sync_queue WHERE synced >= 1 ORDER BY synced_at DESC LIMIT 1')
    )[0]?.synced_at || null;
    const settings = this._getSyncSettings();
    const endpoint = String(settings.syncEndpoint || '').trim();
    return {
      online: this._isOnline(),
      pending: Number(pending) || 0,
      failed: Number(failed) || 0,
      localArchived: Number(localArchived) || 0,
      cloudPending: Number(cloudPending) || 0,
      lastSyncedAt: lastSynced,
      lastCloudSyncedAt: lastCloudSynced,
      endpointConfigured: !!endpoint,
      cloudEnabled: settings.enableCloudSync === true,
      totalQueued: Number(
        this._formatRows(this.db.exec('SELECT COUNT(*) AS c FROM sync_queue'))[0]?.c || 0
      )
    };
  }

  // Post one batch of operations to a sync endpoint.
  async _postSyncBatch(endpoint, payload, pharmacyId, settings, timeoutMs = 15000) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      const token = isPrivateHost(endpoint)
        ? String(settings.lanReportToken || settings.reportToken || '').trim()
        : String(settings.reportToken || '').trim();
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pharmacy-Id': pharmacyId,
          ...(token ? { 'X-Report-Token': token } : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (response.ok) return { ok: true, error: '' };
      return { ok: false, error: `HTTP ${response.status}` };
    } catch (e) {
      return {
        ok: false,
        error: e.name === 'AbortError' ? 'انتهت مهلة الاتصال' : (e.message || 'فشل الاتصال بالسيرفر')
      };
    }
  }

  // Upload pending operations. Returns a detailed result used by the UI.
  //
  // TWO destinations are used at the same time:
  //   • the LAN report server → completes the on-site QR report and keeps
  //     working when the pharmacy has no internet at all;
  //   • the permanent cloud host → what the owner sees from another city.
  // Each destination has its own "done" flag, so the local copy can be
  // complete while the cloud copy is still waiting in the queue for the
  // internet to come back.
  async flushSyncQueue() {
    await this.init();
    this.saveToDisk();

    const settings = this._getSyncSettings();
    const endpoint = String(settings.syncEndpoint || '').trim();
    const localBase = getLocalReportBaseUrl();

    const targets = [];
    const addTarget = (url, cloud) => {
      const clean = String(url || '').trim();
      if (!clean) return;
      if (targets.some((t) => t.url === clean)) return;
      targets.push({ url: clean, cloud: !!cloud });
    };

    // 1. The LAN server (same network — reachable without internet).
    if (localBase) addTarget(`${localBase}/api/pharmacy/sync`, false);
    // 2. A manually configured endpoint (private LAN always allowed; public cloud requires enableCloudSync === true).
    if (endpoint && (!localBase || !endpoint.startsWith(localBase))) {
      const isCloudEndpoint = !isPrivateHost(endpoint);
      if (!isCloudEndpoint || settings.enableCloudSync === true) {
        addTarget(endpoint, isCloudEndpoint);
      }
    }
    // 3. The permanent cloud host — opt-in ONLY for online pharmacies.
    if (settings.enableCloudSync === true) {
      const cloudBase = getPermanentReportBaseUrl();
      if (cloudBase) addTarget(`${cloudBase}/api/pharmacy/sync`, true);
    }

    // No destination at all: keep the operations safely archived locally. They
    // are marked `synced = 2` so they can still be uploaded later.
    if (targets.length === 0) {
      const now = new Date().toISOString();
      this.db.run(`UPDATE sync_queue SET synced = 2, synced_at = '${now}', last_error = NULL WHERE synced = 0`);
      this.saveToDisk();
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('PHARMACY_LAST_SYNC', now);
      }
      return { success: true, mode: 'LOCAL', uploaded: 0, ...(await this.getSyncStatus()) };
    }

    const pharmacyId = settings.cloudPharmacyId || 'PHARMACY-LOCAL';
    let totalUploaded = 0;
    let ok = true;
    let offline = false;
    let errorMessage = '';
    let cloudPending = 0;

    // Upload every archived/pending operation in batches of 100 — one pass per
    // destination so a failing host never blocks the other one.
    const uploadTo = async (target, whereClause, markColumn) => {
      let uploaded = 0;
      let targetOk = true;
      let targetError = '';
      let guard = 0;
      while (guard < 200) {
        guard += 1;
        const rows = this._formatRows(this.db.exec(
          `SELECT * FROM sync_queue WHERE ${whereClause} ORDER BY id ASC LIMIT 100`
        ));
        if (rows.length === 0) break;

        const payload = {
          pharmacyId,
          pharmacyName: settings.pharmacyName || '',
          sentAt: new Date().toISOString(),
          operations: rows.map((r) => ({
            queueId: r.id,
            entityType: r.entity_type,
            entityId: r.entity_id,
            action: r.action,
            shiftId: r.shift_id,
            createdAt: r.created_at,
            data: (() => { try { return JSON.parse(r.payload || '{}'); } catch (e) { return {}; } })()
          }))
        };

        // The cloud host may be far away (or unreachable) → a shorter timeout
        // keeps the local work snappy; the LAN server is always instant.
        const res = await this._postSyncBatch(
          target.url,
          payload,
          pharmacyId,
          settings,
          markColumn === 'cloud_synced' ? 10000 : 6000
        );

        const now = new Date().toISOString();
        const ids = rows.map((r) => r.id).join(',');
        if (res.ok) {
          if (markColumn === 'cloud_synced') {
            this.db.run(`UPDATE sync_queue SET cloud_synced = 1, cloud_synced_at = '${now}', synced_at = COALESCE(synced_at, '${now}'), last_error = NULL WHERE id IN (${ids})`);
          } else {
            this.db.run(`UPDATE sync_queue SET synced = 1, synced_at = '${now}', last_error = NULL WHERE id IN (${ids})`);
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('PHARMACY_LAST_SYNC', now);
            }
          }
          uploaded += rows.length;
        } else {
          const safeErr = String(res.error || 'فشل الاتصال').replace(/'/g, "''");
          this.db.run(`UPDATE sync_queue SET attempts = attempts + 1, last_error = '${safeErr}' WHERE id IN (${ids})`);
          targetOk = false;
          targetError = res.error;
          break;
        }
      }
      return { uploaded, ok: targetOk, error: targetError };
    };

    for (const target of targets) {
      if (target.cloud && !this._isOnline()) {
        // No internet: the operations stay in the queue and are pushed
        // automatically the moment the connection is back. The local copy is
        // already complete, so this is not a failure.
        offline = true;
        errorMessage = 'لا يوجد إنترنت — العمليات محفوظة وتُرفع تلقائياً عند عودة الاتصال';
        const waiting = this._formatRows(this.db.exec(
          'SELECT COUNT(*) AS c FROM sync_queue WHERE cloud_synced != 1'
        ))[0]?.c || 0;
        cloudPending = Number(waiting) || 0;
        continue;
      }

      const isCloud = target.cloud;
      const res = await uploadTo(
        target,
        isCloud ? 'cloud_synced != 1' : 'synced != 1',
        isCloud ? 'cloud_synced' : 'synced'
      );
      totalUploaded += res.uploaded;
      if (!res.ok) {
        ok = false;
        errorMessage = res.error || errorMessage;
        if (isCloud) {
          const waiting = this._formatRows(this.db.exec(
            'SELECT COUNT(*) AS c FROM sync_queue WHERE cloud_synced != 1'
          ))[0]?.c || 0;
          cloudPending = Number(waiting) || 0;
        }
      }
    }

    this.saveToDisk();
    const status = await this.getSyncStatus();
    return {
      success: ok,
      mode: 'CLOUD',
      uploaded: totalUploaded,
      cloudPending,
      offline,
      error: ok ? (offline ? errorMessage : null) : (errorMessage || null),
      ...status
    };
  }

  // Re-upload every queued operation belonging to one shift so the hosted
  // report page is complete even if those operations were uploaded earlier
  // to a different server. Only does this when sync and reports share a host.
  async resendShiftToReportServer(shiftId) {
    await this.init();
    const id = String(shiftId || '').trim();
    if (!id) return this.flushSyncQueue();
    const safeId = id.replace(/'/g, "''");
    // Re-queue the shift for BOTH destinations (the LAN server and the
    // permanent cloud host) so the hosted report is complete everywhere.
    this.db.run(`
      UPDATE sync_queue
      SET synced = 0, cloud_synced = 0, attempts = 0, last_error = NULL
      WHERE shift_id = '${safeId}'
         OR (entity_type = 'shift' AND entity_id = '${safeId}')
    `);
    this.saveToDisk();
    return this.flushSyncQueue();
  }

  // Upload a full snapshot of the database (shifts + invoices + purchases +
  // expenses + returns) so that every shift — including the historical ones
  // created before the offline outbox existed — gets a complete hosted report.
  async backfillReportSnapshot(options = {}) {
    await this.init();
    const settings = this._getSyncSettings();

    // The snapshot goes to BOTH destinations:
    //   • the LAN server  → the on-site QR report stays complete,
    //   • the permanent cloud host → the owner's remote view (Cairo, …).
    const endpoints = [];
    const addEndpoint = (url) => {
      const clean = String(url || '').trim();
      if (!clean) return;
      if (!endpoints.includes(clean)) endpoints.push(clean);
    };
    addEndpoint(getLocalSnapshotEndpoint());
    if (settings.enableCloudSync === true) {
      addEndpoint(getCloudSnapshotEndpoint());
      if (endpoints.length === 0) addEndpoint(getSnapshotEndpoint());
    }

    if (endpoints.length === 0) {
      return { success: false, error: 'لا يوجد سيرفر تقارير مفعّل' };
    }

    const shiftLimit = Math.max(1, Number(options.shiftLimit) || 200);
    const shifts = this._formatRows(this.db.exec(
      `SELECT * FROM shifts ORDER BY opened_at DESC LIMIT ${shiftLimit}`
    ));
    const shiftIds = new Set(shifts.map((s) => String(s.id)));

    // A LEFT JOIN keeps the invoices / purchases that were saved without an
    // open shift (returns, disposals and invoices issued outside a shift) —
    // they must reach the hosted report as well.
    const invoices = this._formatRows(this.db.exec(`
      SELECT i.* FROM invoices i
      LEFT JOIN shifts s ON s.id = i.shift_id
      ORDER BY i.date_time DESC LIMIT 5000
    `));
    const invoiceRows = invoices.filter((i) => !i.shift_id || shiftIds.has(String(i.shift_id)));
    const invoiceIds = new Set(invoiceRows.map((i) => String(i.id)));
    const invoiceItems = this._formatRows(this.db.exec(`
      SELECT ii.* FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      LIMIT 20000
    `)).filter((ii) => invoiceIds.has(String(ii.invoice_id)));
    const purchases = this._formatRows(this.db.exec(`
      SELECT p.* FROM purchases p
      LEFT JOIN shifts s ON s.id = p.shift_id
      ORDER BY p.date_time DESC LIMIT 3000
    `));
    const purchaseRows = purchases.filter((p) => !p.shift_id || shiftIds.has(String(p.shift_id)));
    const purchaseIds = new Set(purchaseRows.map((p) => String(p.id)));
    const purchaseItems = this._formatRows(this.db.exec(`
      SELECT pi.* FROM purchase_items pi
      JOIN purchases p ON p.id = pi.purchase_id
      LIMIT 20000
    `)).filter((pi) => purchaseIds.has(String(pi.purchase_id)));
    const expenses = this._formatRows(this.db.exec(`
      SELECT e.* FROM expenses e
      LEFT JOIN shifts s ON s.id = e.shift_id
      ORDER BY e.date_time DESC LIMIT 5000
    `)).filter((e) => !e.shift_id || shiftIds.has(String(e.shift_id)));
    const returns = this._formatRows(this.db.exec(`
      SELECT r.* FROM supplier_returns r
      LEFT JOIN shifts s ON s.id = r.shift_id
      ORDER BY r.date_time DESC LIMIT 5000
    `)).filter((r) => !r.shift_id || shiftIds.has(String(r.shift_id)));
    const refunds = this._formatRows(this.db.exec(`
      SELECT rf.* FROM sale_refunds rf
      LEFT JOIN shifts s ON s.id = rf.shift_id
      ORDER BY rf.date_time DESC LIMIT 5000
    `)).filter((rf) => !rf.shift_id || shiftIds.has(String(rf.shift_id)));

    const itemsByInvoice = new Map();
    for (const item of invoiceItems) {
      const key = String(item.invoice_id);
      if (!itemsByInvoice.has(key)) itemsByInvoice.set(key, []);
      itemsByInvoice.get(key).push({
        medicine_id: item.medicine_id,
        trade_name: item.trade_name,
        trade_name_ar: item.trade_name_ar,
        is_strip: !!item.is_strip,
        quantity: Number(item.quantity || 0),
        unit_price: Number(item.unit_price || 0),
        total_price: Number(item.total_price || 0)
      });
    }
    const itemsByPurchase = new Map();
    for (const item of purchaseItems) {
      const key = String(item.purchase_id);
      if (!itemsByPurchase.has(key)) itemsByPurchase.set(key, []);
      itemsByPurchase.get(key).push({
        medicine_id: item.medicine_id,
        trade_name: item.trade_name,
        trade_name_ar: item.trade_name_ar,
        quantity: Number(item.quantity || 0),
        bonus: Number(item.bonus || 0),
        price_box: Number(item.price_box || 0),
        discount_pct: Number(item.discount_pct || 0),
        net_box_price: Number(item.net_box_price || 0),
        total_net: Number(item.total_net || 0),
        batch_no: item.batch_no,
        expiry: item.expiry
      });
    }

    const outOfStockMeds = this._formatRows(this.db.exec(`
      SELECT id, barcode, trade_name, trade_name_ar, stock_boxes, stock_strips, price_box, price_strip
      FROM medicines
      WHERE stock_boxes <= 0 AND stock_strips <= 0
      LIMIT 100
    `));

    const snapshot = {
      shifts,
      invoices: invoiceRows.map((i) => ({ ...i, items: itemsByInvoice.get(String(i.id)) || [] })),
      purchases: purchaseRows.map((p) => ({ ...p, items: itemsByPurchase.get(String(p.id)) || [] })),
      expenses,
      returns,
      refunds,
      outOfStock: outOfStockMeds
    };

    // Skip the upload when nothing changed since the last successful push.
    // This keeps the free cloud quota (1 000 writes / day) comfortable even
    // with the periodic heartbeat. Every endpoint has its own fingerprint.
    const snapshotHash = this._hashSnapshot(snapshot);
    const localEndpoint = getLocalSnapshotEndpoint();
    const results = [];
    let anySuccess = false;
    let allSkipped = true;

    for (const endpoint of endpoints) {
      const hashKey = `PHARMACY_LAST_SNAPSHOT_HASH:${endpoint}`;
      let lastHash = '';
      try {
        lastHash = String(localStorage.getItem(hashKey) || '');
      } catch (e) {}
      // Only the on-site server may skip an unchanged snapshot. A free cloud
      // host can wipe its disk when it sleeps, so the periodic heartbeat MUST
      // re-push the full data even when the local database did not change.
      if (endpoint === localEndpoint && lastHash && lastHash === snapshotHash) {
        results.push({ endpoint, success: true, skipped: true });
        continue;
      }
      allSkipped = false;

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000);
        const token = (endpoint === localEndpoint || isPrivateHost(endpoint))
          ? String(settings.lanReportToken || settings.reportToken || '').trim()
          : String(settings.reportToken || '').trim();
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Pharmacy-Id': settings.cloudPharmacyId || 'PHARMACY-LOCAL',
            ...(token ? { 'X-Report-Token': token } : {})
          },
          body: JSON.stringify({
            pharmacyId: settings.cloudPharmacyId || 'PHARMACY-LOCAL',
            pharmacyName: settings.pharmacyName || '',
            snapshot
          }),
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (!response.ok) {
          results.push({ endpoint, success: false, error: `HTTP ${response.status}` });
          continue;
        }
        const result = await response.json().catch(() => ({}));
        try {
          localStorage.setItem(hashKey, snapshotHash);
        } catch (e) {}
        anySuccess = true;
        results.push({ endpoint, success: true, ...result });
      } catch (e) {
        results.push({
          endpoint,
          success: false,
          error: e.name === 'AbortError' ? 'انتهت مهلة رفع التقرير' : (e.message || 'فشل الاتصال بالسيرفر')
        });
      }
    }

    const failure = results.find((r) => r.success === false);
    const success = results.find((r) => r.success === true);
    return {
      success: !!success,
      skipped: allSkipped,
      unchanged: allSkipped,
      endpoint: endpoints[0],
      endpoints: results,
      error: failure ? failure.error : null,
      shifts: snapshot.shifts.length,
      invoices: snapshot.invoices.length,
      purchases: snapshot.purchases.length,
      expenses: snapshot.expenses.length,
      returns: snapshot.returns.length,
      ...(success || {})
    };
  }

  // A small, stable fingerprint of the snapshot — used to skip uploads when
  // nothing changed (keeps the free cloud write quota low).
  _hashSnapshot(snapshot) {
    let text = '';
    try {
      text = JSON.stringify(snapshot) || '';
    } catch (e) {
      return '';
    }
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0;
    }
    return `${text.length.toString(36)}-${h1.toString(36)}-${h2.toString(36)}`;
  }

  async triggerAutoSync() {
    await this.init();
    try {
      this.saveToDisk();
      const result = await this.flushSyncQueue();
      if (typeof window !== 'undefined') {
        const syncEvent = new CustomEvent('pharmacy:sync-completed', {
          detail: { timestamp: new Date().toISOString(), ...result }
        });
        window.dispatchEvent(syncEvent);
      }
      return result;
    } catch (err) {
      console.error('AutoSync failed:', err);
      return { success: false, error: err.message };
    }
  }

  // -------------------------------------------------------------------------
  // CLOUD REFRESH — keeps the hosted reports alive on free (ephemeral) tiers
  // -------------------------------------------------------------------------
  // Free hosts (Render / Koyeb / Railway) delete their disk whenever the
  // service sleeps or restarts. The pharmacy PC is therefore the source of
  // truth: after every shift close — and on a periodic heartbeat — it pushes
  // a complete snapshot that rebuilds the hosted reports from scratch.

  // Push a snapshot, but only when a report server is configured and the
  // cloud sync toggle allows it. The local LAN server is always allowed
  // because the QR report depends on it.
  async syncReportSnapshot(options = {}) {
    await this.init();
    const settings = this._getSyncSettings();
    const hasLocal = !!getLocalSnapshotEndpoint();
    const hasCloud = settings.enableCloudSync === true && !!(getCloudSnapshotEndpoint() || getSnapshotEndpoint());
    if (!hasLocal && !hasCloud) {
      return {
        success: false,
        skipped: true,
        error: settings.enableCloudSync === true ? 'لا يوجد سيرفر تقارير مفعّل' : 'الوضع الأوفلاين نشط (المزامنة السحابية متوقفة)'
      };
    }

    return this.backfillReportSnapshot(options);
  }

  // Flush the outbox + push a full snapshot. Used after a shift close and by
  // the hourly heartbeat.
  async refreshCloudReports(options = {}) {
    await this.init();
    const result = { flushed: null, snapshot: null };
    try {
      result.flushed = await this.flushSyncQueue();
    } catch (e) {
      result.flushed = { success: false, error: e.message };
    }
    try {
      result.snapshot = await this.syncReportSnapshot(options);
    } catch (e) {
      result.snapshot = { success: false, error: e.message };
    }
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('pharmacy:cloud-refresh', {
          detail: { timestamp: new Date().toISOString(), ...result }
        }));
      } catch (e) {}
    }
    return result;
  }

  // Start the periodic refresh (default: every 60 minutes). Returns a handle
  // so the caller can stop it again.
  startHeartbeat(intervalMs = 60 * 60 * 1000) {
    this.stopHeartbeat();
    if (typeof setInterval === 'undefined') return null;
    this._heartbeatTimer = setInterval(() => {
      if (this._heartbeatRunning) return;
      this._heartbeatRunning = true;
      this.refreshCloudReports()
        .catch(() => {})
        .finally(() => { this._heartbeatRunning = false; });
    }, Math.max(5 * 60 * 1000, Number(intervalMs) || 0));
    if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === 'function') {
      this._heartbeatTimer.unref();
    }
    console.log(`☁️ Cloud refresh heartbeat started (every ${Math.round((Math.max(5 * 60 * 1000, Number(intervalMs) || 0)) / 60000)} min)`);
    return this._heartbeatTimer;
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  // --- 6. PURCHASES & INVENTORY AUGMENTATION ---

  async savePurchase(purchaseData) {
    await this.init();
    this._requireAuth();
    this.db.run('BEGIN TRANSACTION;');

    try {
      const {
        id,
        shift_id,
        supplier_id,
        supplier_name,
        supplier_invoice_no,
        date_time = new Date().toISOString(),
        payment_method = 'آجل',
        items = []
      } = purchaseData;

      if (!String(supplier_name || '').trim()) {
        throw new Error('اسم المورد إجباري ولا يمكن حفظ الفاتورة بدونه.');
      }
      if (!String(supplier_invoice_no || '').trim()) {
        throw new Error('رقم الفاتورة الورقية إجباري ولا يتم توليده تلقائياً.');
      }
      if (containsArabic(supplier_invoice_no)) {
        throw new Error('رقم الفاتورة الورقية لا يقبل الحروف العربية. استخدم أرقاماً وحروفاً إنجليزية فقط.');
      }
      const parsedInvoiceDate = new Date(date_time);
      if (Number.isNaN(parsedInvoiceDate.getTime())) {
        throw new Error('تاريخ فاتورة الشراء غير صحيح. أدخل تاريخاً صالحاً بصيغة يوم/شهر/سنة.');
      }
      if (todayISODate(parsedInvoiceDate) > todayISODate()) {
        throw new Error('لا يمكن حفظ فاتورة شراء بتاريخ مستقبلي. اختر تاريخ اليوم أو تاريخاً سابقاً.');
      }
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('يجب إضافة صنف واحد على الأقل إلى الفاتورة.');
      }

      const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
      const computedLines = [];
      let computedNetTotal = 0;
      let computedTotalRetail = 0;

      for (const item of items) {
        const itemLabel = item.trade_name_ar || item.trade_name || '';
        const qty = Number(item.quantity);
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new Error(`كمية الصنف [${itemLabel}] يجب إدخالها يدوياً وتكون أكبر من صفر.`);
        }
        const bonus = Number(item.bonus ?? 0);
        if (!Number.isFinite(bonus) || bonus < 0) {
          throw new Error(`بونص الصنف [${itemLabel}] لا يمكن أن يكون سالباً أو غير رقمي.`);
        }
        const discount = Number(item.discount_pct ?? 0);
        if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
          throw new Error(`خصم الصنف [${itemLabel}] يجب أن يكون بين 0 و 100.`);
        }

        const rawUnitCost = item.unit_cost !== undefined && item.unit_cost !== null
          ? item.unit_cost
          : (item.net_box_price !== undefined && item.net_box_price !== null
            ? item.net_box_price
            : (Number(item.price_box ?? 0) * (1 - discount / 100)));
        const unitCost = Number(rawUnitCost);
        if (!Number.isFinite(unitCost) || unitCost < 0) {
          throw new Error(`تكلفة الوحدة للصنف [${itemLabel}] يجب أن تكون رقماً غير سالب.`);
        }

        const priceBox = item.price_box !== undefined && item.price_box !== null
          ? Number(item.price_box)
          : unitCost;
        if (!Number.isFinite(priceBox) || priceBox < 0) {
          throw new Error(`سعر الصنف [${itemLabel}] يجب أن يكون رقماً غير سالب.`);
        }

        if (!String(item.expiry || '').trim()) {
          throw new Error(`تاريخ صلاحية الصنف [${itemLabel}] إجباري.`);
        }
        const parsedExpiry = parseExpiryDate(item.expiry);
        if (!parsedExpiry) {
          throw new Error(`صيغة تاريخ صلاحية الصنف [${itemLabel}] غير صحيحة. استخدم شهر/سنة أو يوم/شهر/سنة.`);
        }
        if (parsedExpiry.effectiveDate < todayISODate()) {
          throw new Error(`تاريخ صلاحية الصنف [${itemLabel}] منتهٍ بالفعل (${String(item.expiry).trim()}). لا يمكن تسجيل بضاعة منتهية الصلاحية.`);
        }

        const lineNet = round2(qty * unitCost);
        computedNetTotal = round2(computedNetTotal + lineNet);
        computedTotalRetail = round2(computedTotalRetail + priceBox * (qty + bonus));
        computedLines.push({ unitCost, priceBox, lineNet, discount });
      }

      const computedTotalDiscount = Math.max(0, round2(computedTotalRetail - computedNetTotal));

      let activeShiftId = shift_id;
      if (!activeShiftId) {
        const curShift = await this.getCurrentShift();
        if (curShift) activeShiftId = curShift.id;
      }

      // Ensure supplier exists in DB. skipSave keeps the active transaction
      // open — saveToDisk() is illegal until the COMMIT below.
      let currentSupplierId = supplier_id;
      if (supplier_name) {
        const sup = await this.ensureSupplier(supplier_name, '', { skipSave: true });
        if (sup) currentSupplierId = sup.id;
      }

      // Reject duplicate paper supplier invoice numbers for the same supplier
      const cleanSupInvNo = String(supplier_invoice_no || '').trim();
      if (cleanSupInvNo && Number.isFinite(Number(currentSupplierId)) && Number(currentSupplierId) > 0) {
        const dupPurchase = this._formatRows(
          this.db.exec(
            'SELECT id FROM purchases WHERE supplier_id = ? AND LOWER(TRIM(supplier_invoice_no)) = LOWER(TRIM(?)) LIMIT 1',
            [Number(currentSupplierId), cleanSupInvNo]
          )
        );
        if (dupPurchase.length > 0) {
          throw new Error(`رقم فاتورة المورد [${cleanSupInvNo}] مسجل مسبقاً لهذا المورد.`);
        }
      }

      // 1. Insert Purchase Header (using recomputed totals, never trusting UI-supplied totals)
      const pStmt = this.db.prepare(`
        INSERT INTO purchases (
          id, shift_id, supplier_id, supplier_name, supplier_invoice_no,
          date_time, payment_method, total_retail, total_discount,
          net_total, items_count, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      pStmt.run([
        id, activeShiftId || '', currentSupplierId, supplier_name, supplier_invoice_no,
        date_time, payment_method, computedTotalRetail, computedTotalDiscount,
        computedNetTotal, items.length, 'RECEIVED'
      ]);
      pStmt.free();

      // 2. Insert Items & Augment Stock in medicines table
      const itemStmt = this.db.prepare(`
        INSERT INTO purchase_items (
          purchase_id, medicine_id, trade_name, trade_name_ar,
          quantity, bonus, price_box, discount_pct, net_box_price,
          total_net, batch_no, expiry, unit_net_cost
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let newMedSeq = 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const lineMeta = computedLines[i];
        // Freeze the real cost per box after discount + bonus at insert time.
        const paidBoxes = Math.max(0, Number(item.quantity) || 0);
        const bonusBoxes = Math.max(0, Number(item.bonus) || 0);
        const totalBoxes = paidBoxes + bonusBoxes;
        const lineNet = lineMeta.lineNet;
        const priceBox = lineMeta.priceBox;
        const netBox = lineMeta.unitCost;
        const unitNetCost = totalBoxes > 0
          ? Math.round((lineNet / totalBoxes) * 10000) / 10000
          : 0;

        const addedBoxes = paidBoxes + bonusBoxes;
        const itemExp = String(item.expiry || '').trim();
        let resolvedMedId = Number(item.medicine_id) || null;
        let createdNewMed = false;

        // Create new medicine FIRST so purchase_items.medicine_id links to it (and avoid Date.now() PK collisions)
        if (!resolvedMedId && item.trade_name_ar) {
          if (!String(item.barcode || '').trim()) {
            throw new Error(`الباركود إجباري للصنف الجديد [${item.trade_name_ar}].`);
          }
          resolvedMedId = Date.now() + (++newMedSeq);
          const barcode = String(item.barcode).trim();
          this.db.run(
            `INSERT INTO medicines (id, trade_name, trade_name_ar, barcode, price_box, price_strip, strips_per_box, stock_boxes, stock_strips, shelf, category, reorder_level, expiry)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [resolvedMedId, item.trade_name || item.trade_name_ar, item.trade_name_ar, barcode, priceBox, parseFloat((priceBox / 2).toFixed(2)), 2, addedBoxes, 0, 'A-01', 'أدوية عامة', 3, itemExp]
          );
          item.medicine_id = resolvedMedId;
          createdNewMed = true;
        }

        itemStmt.run([
          id, resolvedMedId, item.trade_name, item.trade_name_ar,
          paidBoxes, bonusBoxes, priceBox,
          Number(item.discount_pct) || 0, netBox,
          lineNet, item.batch_no || null, itemExp,
          unitNetCost
        ]);

        // Augment stock for existing medicines (parameterized SQL)
        if (resolvedMedId && !createdNewMed && addedBoxes > 0) {
          this.db.run(
            `UPDATE medicines
             SET stock_boxes = stock_boxes + ?,
                 price_box = CASE WHEN ? > 0 THEN ? ELSE price_box END,
                 expiry = CASE WHEN expiry IS NULL OR expiry = '' THEN ? ELSE expiry END
             WHERE id = ?`,
            [addedBoxes, priceBox, priceBox, itemExp, resolvedMedId]
          );
          this._syncMedicineNearestExpiry(resolvedMedId);
        }
      }
      itemStmt.free();

      // 3. Update supplier balance if credit (parameterized SQL), or deduct cash from open shift
      const safeSupplierId = Number(currentSupplierId);
      const safeNetTotal = computedNetTotal;
      if (payment_method === 'آجل' && Number.isFinite(safeSupplierId) && safeSupplierId > 0) {
        this.db.run(
          `UPDATE suppliers SET balance = balance + ? WHERE id = ?`,
          [safeNetTotal, safeSupplierId]
        );
      } else if ((payment_method === 'كاش' || payment_method === 'نقدي') && activeShiftId && safeNetTotal > 0) {
        const openShift = this._formatRows(
          this.db.exec("SELECT id FROM shifts WHERE id = ? AND status = 'OPEN' LIMIT 1", [String(activeShiftId)])
        );
        if (openShift.length > 0) {
          this.db.run(
            `UPDATE shifts
             SET petty_expenses = petty_expenses + ?,
                 expected_cash = opening_cash + cash_sales + debt_collections - (petty_expenses + ?)
             WHERE id = ?`,
            [safeNetTotal, safeNetTotal, String(activeShiftId)]
          );
        }
      }

      this.db.run('COMMIT;');
      this._enqueueSync('purchase', id || `${Date.now()}`, 'CREATE', {
        id,
        shift_id: activeShiftId,
        supplier_id: currentSupplierId,
        supplier_name,
        supplier_invoice_no,
        date_time,
        payment_method,
        total_retail: computedTotalRetail,
        total_discount: computedTotalDiscount,
        net_total: computedNetTotal,
        items_count: items.length,
        items
      }, activeShiftId);
      await this.flushToDisk();
      return {
        ...purchaseData,
        id,
        shift_id: activeShiftId,
        supplier_id: currentSupplierId,
        total_retail: computedTotalRetail,
        total_discount: computedTotalDiscount,
        net_total: computedNetTotal,
        total_amount: computedNetTotal
      };
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  async getPurchases(limit = 100) {
    await this.init();
    const res = this.db.exec(`
      SELECT
        p.*,
        p.id           AS invoice_code,
        p.date_time    AS date,
        p.id           AS invoice_id
      FROM purchases p
      ORDER BY p.date_time DESC
      LIMIT ${Number(limit) || 100}
    `);
    return this._formatRows(res);
  }

  async getPurchaseItems(purchaseId) {
    await this.init();
    const safeId = String(purchaseId).replace(/'/g, "''");
    const res = this.db.exec(`SELECT * FROM purchase_items WHERE purchase_id = '${safeId}' ORDER BY id ASC`);
    return this._formatRows(res);
  }

  async updatePurchaseItemBatch(itemId, patch = {}) {
    await this.init();
    this._requirePermission('canManageStock');
    const id = Number(itemId);
    if (!id) return null;
    const expiry = patch.expiry_date
      ? (() => {
          const parts = String(patch.expiry_date).split('-');
          return parts.length >= 2 ? `${parts[1]}/${parts[0]}` : patch.expiry_date;
        })()
      : null;

    this.db.run(`
      UPDATE purchase_items SET
        trade_name = COALESCE(?, trade_name),
        trade_name_ar = COALESCE(?, trade_name_ar),
        batch_no = COALESCE(?, batch_no),
        expiry = COALESCE(?, expiry),
        quantity = COALESCE(?, quantity),
        bonus = COALESCE(?, bonus),
        price_box = COALESCE(?, price_box),
        net_box_price = COALESCE(?, net_box_price)
      WHERE id = ${id}
    `, [
      patch.trade_name ?? null,
      patch.trade_name_ar ?? null,
      patch.batch_no ?? null,
      expiry,
      patch.quantity_boxes != null ? Number(patch.quantity_boxes) : null,
      patch.bonus != null ? Number(patch.bonus) : null,
      patch.price_box != null ? Number(patch.price_box) : null,
      patch.cost_box != null ? Number(patch.cost_box) : null
    ]);

    // Keep the frozen real cost in sync when the batch cost is edited.
    if (patch.cost_box != null) {
      try {
        const row = this._formatRows(this.db.exec(`SELECT quantity, bonus, net_box_price FROM purchase_items WHERE id = ${id} LIMIT 1`))[0];
        if (row) {
          const qty = Math.max(0, Number(row.quantity) || 0);
          const bonus = Math.max(0, Number(row.bonus) || 0);
          const net = Number(row.net_box_price) || 0;
          const boxes = qty + bonus;
          if (boxes > 0 && net > 0) {
            this.db.run(`UPDATE purchase_items SET unit_net_cost = ? WHERE id = ${id}`, [Math.round((net * qty / boxes) * 10000) / 10000]);
          }
        }
      } catch (e) {}
    }

    this.saveToDisk();
    return id;
  }

  async deletePurchaseItem(itemId) {
    await this.init();
    this._requirePermission('canManageStock');
    const id = Number(itemId);
    if (!id) return false;

    this.db.run('BEGIN TRANSACTION;');
    try {
      const pi = this._formatRows(
        this.db.exec('SELECT id, purchase_id, medicine_id, quantity, bonus, total_net FROM purchase_items WHERE id = ? LIMIT 1', [id])
      )[0];
      if (!pi) {
        this.db.run('ROLLBACK;');
        return false;
      }

      const parentPurchase = pi.purchase_id
        ? this._formatRows(
            this.db.exec('SELECT id, supplier_id, payment_method, net_total, items_count FROM purchases WHERE id = ? LIMIT 1', [String(pi.purchase_id)])
          )[0]
        : null;

      // Reverse the stock added by this purchase item
      const medId = Number(pi.medicine_id);
      const totalBoxes = Math.max(0, (Number(pi.quantity) || 0) + (Number(pi.bonus) || 0));
      if (medId && totalBoxes > 0) {
        const med = this._formatRows(
          this.db.exec('SELECT stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip FROM medicines WHERE id = ? LIMIT 1', [medId])
        )[0];
        if (med) {
          const spb = Math.max(1, Number(med.strips_per_box) || 1);
          const ups = Math.max(1, Number(med.units_per_strip) || 1);
          const currentBoxes = (Number(med.stock_boxes) || 0)
            + (Number(med.stock_strips) || 0) / spb
            + (Number(med.stock_units) || 0) / (spb * ups);
          const next = Math.max(0, currentBoxes - totalBoxes);
          const boxes = Math.floor(next + 1e-9);
          const restUnits = Math.max(0, Math.round((next - boxes) * spb * ups + 1e-9));
          const strips = Math.floor(restUnits / ups);
          const units = Math.max(0, restUnits - strips * ups);
          this.db.run(
            'UPDATE medicines SET stock_boxes = ?, stock_strips = ?, stock_units = ? WHERE id = ?',
            [boxes, strips, units, medId]
          );
        }
      }

      this.db.run('DELETE FROM purchase_items WHERE id = ?', [id]);

      const lineNet = Math.max(0, Number(pi.total_net) || 0);
      if (parentPurchase) {
        this.db.run(
          `UPDATE purchases
           SET net_total = CASE WHEN net_total - ? < 0 THEN 0 ELSE ROUND(net_total - ?, 2) END,
               items_count = CASE WHEN items_count - 1 < 0 THEN 0 ELSE items_count - 1 END
           WHERE id = ?`,
          [lineNet, lineNet, String(parentPurchase.id)]
        );
        if (parentPurchase.payment_method === 'آجل' && Number(parentPurchase.supplier_id) > 0 && lineNet > 0) {
          this.db.run(
            `UPDATE suppliers
             SET balance = CASE WHEN balance - ? < 0 THEN 0 ELSE ROUND(balance - ?, 2) END
             WHERE id = ?`,
            [lineNet, lineNet, Number(parentPurchase.supplier_id)]
          );
        }
      }

      this.db.run('COMMIT;');
      this.saveToDisk();
      return true;
    } catch (e) {
      try { this.db.run('ROLLBACK;'); } catch (_) {}
      throw e;
    }
  }

  // Expiry batches are derived from received purchase items (real batches only).
  async getExpiryBatches() {
    await this.init();
    const res = this.db.exec(`
      SELECT
        pi.id,
        pi.purchase_id,
        pi.medicine_id,
        pi.trade_name,
        pi.trade_name_ar,
        pi.quantity,
        pi.bonus,
        pi.remainder_units,
        pi.price_box,
        pi.net_box_price,
        pi.batch_no,
        pi.expiry,
        p.supplier_name,
        m.generic_name,
        m.shelf,
        m.strips_per_box,
        m.units_per_strip
      FROM purchase_items pi
      LEFT JOIN purchases p ON p.id = pi.purchase_id
      LEFT JOIN medicines m ON m.id = pi.medicine_id
      WHERE (COALESCE(pi.quantity, 0) > 0 OR COALESCE(pi.bonus, 0) > 0 OR COALESCE(pi.remainder_units, 0) > 0)
      ORDER BY pi.id DESC
    `);
    const rows = this._formatRows(res) || [];

    const normalizeExpiry = (value) => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      // YYYY-MM-DD / YYYY-MM
      if (/^\d{4}-\d{1,2}(-\d{1,2})?$/.test(raw)) {
        const parts = raw.split('-');
        const month = String(parts[1]).padStart(2, '0');
        const day = String(parts[2] || '01').padStart(2, '0');
        return `${parts[0]}-${month}-${day}`;
      }
      // MM/YYYY or DD/MM/YYYY
      const parts = raw.split(/[\/.-]/);
      if (parts.length === 2) {
        return `${parts[1]}-${String(parts[0]).padStart(2, '0')}-01`;
      }
      if (parts.length === 3) {
        return `${parts[2]}-${String(parts[1]).padStart(2, '0')}-${String(parts[0]).padStart(2, '0')}`;
      }
      return raw;
    };

    const mapped = rows.map((r) => {
      const ups = Math.max(1, parseInt(r.units_per_strip, 10) || 1);
      const remUnits = Math.max(0, Number(r.remainder_units) || 0);
      return {
        id: r.id,
        purchase_id: r.purchase_id,
        medicine_id: r.medicine_id,
        trade_name: r.trade_name,
        trade_name_ar: r.trade_name_ar,
        generic_name: r.generic_name || '',
        shelf: r.shelf || '',
        batch_no: r.batch_no,
        expiry_date: normalizeExpiry(r.expiry),
        quantity_boxes: (Number(r.quantity) || 0) + (Number(r.bonus) || 0),
        quantity_strips: Math.floor(remUnits / ups),
        remainder_units: remUnits,
        cost_box: r.net_box_price || (r.price_box || 0) * 0.75,
        price_box: r.price_box || 0,
        supplier_name: r.supplier_name || 'غير محدد',
        is_manual: false
      };
    });

    // A product whose stock and expiry were edited by hand has no purchase
    // batch behind it, so it never appeared in the expiry screen. Add one
    // virtual row per such medicine (only when no active batch covers it).
    const activeBatchMedicineIds = new Set(
      mapped
        .filter((b) => (Number(b.quantity_boxes) || 0) > 0 || (Number(b.quantity_strips) || 0) > 0 || (Number(b.remainder_units) || 0) > 0)
        .map((b) => Number(b.medicine_id))
    );
    let manualRows = [];
    try {
      const medRes = this.db.exec(`
        SELECT id, trade_name, trade_name_ar, generic_name, shelf, expiry,
               price_box, preferred_supplier, strips_per_box, units_per_strip,
               stock_boxes, stock_strips, stock_units
        FROM medicines
        WHERE expiry IS NOT NULL AND TRIM(expiry) != ''
          AND (stock_boxes > 0 OR stock_strips > 0 OR stock_units > 0)
      `);
      manualRows = this._formatRows(medRes) || [];
    } catch (e) {
      manualRows = [];
    }

    const manualMapped = manualRows
      .filter((m) => !activeBatchMedicineIds.has(Number(m.id)))
      .map((m) => {
        const spb = Math.max(1, Number(m.strips_per_box) || 1);
        const ups = Math.max(1, Number(m.units_per_strip) || 1);
        const boxes = Number(m.stock_boxes) || 0;
        const strips = Number(m.stock_strips) || 0;
        const units = Number(m.stock_units) || 0;
        const totalBoxes = boxes + strips / spb + units / (spb * ups);
        return {
          id: `MED-${m.id}`,
          purchase_id: null,
          medicine_id: m.id,
          trade_name: m.trade_name,
          trade_name_ar: m.trade_name_ar,
          generic_name: m.generic_name || '',
          shelf: m.shelf || '',
          batch_no: 'رصيد يدوي',
          expiry_date: normalizeExpiry(m.expiry),
          quantity_boxes: Math.round(totalBoxes * 100) / 100,
          quantity_strips: strips,
          cost_box: (Number(m.price_box) || 0) * 0.75,
          price_box: Number(m.price_box) || 0,
          supplier_name: m.preferred_supplier || 'غير محدد',
          is_manual: true
        };
      })
      .filter((m) => m.expiry_date && m.quantity_boxes > 0);

    return [...mapped, ...manualMapped];
  }

  /** Set the expiry recorded on the medicine itself (manual stock edits). */
  async setMedicineExpiry(medicineId, expiryValue) {
    await this.init();
    this._requirePermission('canManageStock');
    const id = Number(medicineId);
    if (!id) return null;
    const parsed = parseExpiryDate(expiryValue);
    const normalized = parsed
      ? `${String(parsed.month).padStart(2, '0')}/${parsed.year}`
      : String(expiryValue || '').trim();
    this.db.run('UPDATE medicines SET expiry = ? WHERE id = ?', [normalized || null, id]);
    this.saveToDisk();
    return normalized;
  }

  /** Remove manual (non-batch) stock and its expiry from a medicine. */
  async clearMedicineStockAndExpiry(medicineId) {
    await this.init();
    this._requirePermission('canManageStock');
    const id = Number(medicineId);
    if (!id) return false;
    this.db.run(
      'UPDATE medicines SET stock_boxes = 0, stock_strips = 0, stock_units = 0, expiry = NULL WHERE id = ?',
      [id]
    );
    this.saveToDisk();
    return true;
  }

  async getSuppliers() {
    await this.init();
    let res = this.db.exec('SELECT * FROM suppliers ORDER BY id ASC');
    let rows = this._formatRows(res);
    if (!rows || rows.length === 0) {
      // Seed default Egyptian distributors if empty
      const defaults = [
        [1, 'ابن سينا فارما (Ibnsina)', 'إدارة التوزيع', '01001234567', '19001', 0, 'موزع رئيسي معتمد'],
        [2, 'الشركة المتحدة للصيادلة (UCP)', 'إدارة المبيعات', '01007654321', '19002', 0, 'موزع رئيسي معتمد'],
        [3, 'فارما أوفرسيز (Pharma Overseas)', 'قسم الطلبيات', '01112233445', '19003', 0, 'موزع رئيسي معتمد'],
        [4, 'مالتي فارما (Multi Pharma)', 'خدمة العملاء', '01223344556', '19004', 0, 'موزع أدوية معتمد'],
        [5, 'شركة الشرق الأوسط (Middle East)', 'مندوب المنطقة', '01011223344', '19005', 0, 'موزع أدوية'],
        [6, 'شركة رامكو فارما (Ramco)', 'المبيعات', '01022334455', '19006', 0, 'موزع أدوية']
      ];
      for (const d of defaults) {
        this.db.run(`INSERT OR IGNORE INTO suppliers (id, name, contact_person, phone, hotline, balance, notes) VALUES (?, ?, ?, ?, ?, ?, ?);`, d);
      }
      this.saveToDisk();
      res = this.db.exec('SELECT * FROM suppliers ORDER BY id ASC');
      rows = this._formatRows(res);
    }
    return rows;
  }

  async adjustMedicineStock(medicineId, boxDelta) {
    await this.init();
    this._requirePermission('canManageStock');
    const actor = this._requireAuth();
    const id = Number(medicineId);
    const delta = Number(boxDelta) || 0;
    if (!id || !delta) return;
    this.db.run(
      `UPDATE medicines SET stock_boxes =
        CASE WHEN stock_boxes + (?) < 0 THEN 0 ELSE stock_boxes + (?) END
      WHERE id = ?`,
      [delta, delta, id]
    );
    this._recordAuditLogInternal(
      actor.username || actor.full_name || 'system',
      'STOCK_ADJUST',
      'medicines',
      String(id),
      `تعديل رصيد الصنف #${id} بمقدار ${delta} علبة`
    );
    this.saveToDisk();
    this._enqueueSync('stock_adjustment', id, 'UPDATE', { medicineId: id, boxDelta: delta });
  }

  /**
   * Removes `boxDelta` boxes from a medicine, spilling into loose strips and
   * units when boxes run out. Used when a batch is disposed/returned so the
   * leftover strips on the shelf are not silently ignored.
   */
  async deductMedicineStockAcrossTiers(medicineId, boxDelta) {
    await this.init();
    this._requirePermission('canManageStock');
    const actor = this._requireAuth();
    const id = Number(medicineId);
    const delta = Math.abs(Number(boxDelta) || 0);
    if (!id || !delta) return null;
    const row = (this._formatRows(this.db.exec(
      'SELECT stock_boxes, stock_strips, stock_units, strips_per_box, units_per_strip FROM medicines WHERE id = ? LIMIT 1',
      [id]
    )) || [])[0];
    if (!row) return null;
    const spb = Math.max(1, Number(row.strips_per_box) || 1);
    const ups = Math.max(1, Number(row.units_per_strip) || 1);
    const current = (Number(row.stock_boxes) || 0)
      + (Number(row.stock_strips) || 0) / spb
      + (Number(row.stock_units) || 0) / (spb * ups);
    const next = Math.max(0, current - delta);
    const boxes = Math.floor(next + 1e-9);
    const restUnits = Math.max(0, Math.round((next - boxes) * spb * ups + 1e-9));
    const strips = Math.floor(restUnits / ups);
    const units = Math.max(0, restUnits - strips * ups);
    this.db.run(
      'UPDATE medicines SET stock_boxes = ?, stock_strips = ?, stock_units = ? WHERE id = ?',
      [boxes, strips, units, id]
    );
    this._recordAuditLogInternal(
      actor.username || actor.full_name || 'system',
      'STOCK_ADJUST',
      'medicines',
      String(id),
      `خصم رصيد الصنف #${id} بمقدار ${delta} علبة`
    );
    this.saveToDisk();
    this._enqueueSync('stock_adjustment', id, 'UPDATE', { medicineId: id, boxDelta: -delta });
    return { stock_boxes: boxes, stock_strips: strips, stock_units: units };
  }

  // Record a supplier return / disposal so it appears in the shift audit & QR
  async recordSupplierReturn({ supplierName, amount, itemsCount = 0, kind = 'SUPPLIER_RETURN', details = '', shiftId = null, cashierName = '' }) {
    await this.init();
    this._requirePermission('canManageStock');
    let activeShiftId = shiftId;
    if (!activeShiftId) {
      const cur = await this.getCurrentShift();
      if (cur) activeShiftId = cur.id;
    }
    const parsedAmount = Number(amount) || 0;
    const stmt = this.db.prepare(`
      INSERT INTO supplier_returns (shift_id, supplier_name, amount, items_count, kind, details, date_time, cashier_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run([
      activeShiftId,
      supplierName || 'شركة التوزيع',
      parsedAmount,
      Number(itemsCount) || 0,
      kind,
      String(details || ''),
      new Date().toISOString(),
      cashierName || ''
    ]);
    stmt.free();
    this.saveToDisk();
    this._enqueueSync('supplier_return', `${activeShiftId || 'NA'}-${Date.now()}`, 'CREATE', {
      supplierName, amount: parsedAmount, itemsCount, kind, details, shiftId: activeShiftId
    }, activeShiftId);
    return true;
  }

  async adjustSupplierBalanceByName(supplierName, amountDelta) {
    await this.init();
    this._requirePermission('canManageStock');
    const name = String(supplierName || '').trim();
    const delta = Number(amountDelta) || 0;
    if (!name || !delta) return;
    this.db.run(
      `UPDATE suppliers SET balance =
        CASE WHEN balance + (?) < 0 THEN 0 ELSE ROUND(balance + (?), 2) END
      WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))`,
      [delta, delta, name]
    );
    this.saveToDisk();
    this._enqueueSync('supplier_balance', name, 'ADJUST', { supplierName: name, amountDelta: delta });
  }

  // --- BACKUP / RESTORE (all SQLite tables) ---
  async exportAllData() {
    await this.init();
    this._requirePermission('canManageSettings');
    const redactedColumnsByTable = {
      app_users: new Set(['password_hash']),
      system_license: new Set(['license_key'])
    };
    const tables = [
      // Inventory & commercial data
      'medicines', 'suppliers', 'customers', 'customer_ledger',
      'invoices', 'invoice_items', 'sale_refunds',
      'shifts', 'purchases', 'purchase_items', 'expenses',
      'supplier_returns', 'stock_takes', 'expiry_batches',
      // Security & licensing
      'app_users', 'audit_logs', 'system_license', 'license_revocations',
      'sync_queue'
    ];
    const data = {};
    for (const table of tables) {
      try {
        const res = this.db.exec(`SELECT * FROM ${table}`);
        if (res && res.length > 0) {
          const redacted = redactedColumnsByTable[table];
          if (redacted) {
            const keepIndices = [];
            const columns = [];
            res[0].columns.forEach((col, idx) => {
              if (!redacted.has(col)) {
                keepIndices.push(idx);
                columns.push(col);
              }
            });
            const rows = res[0].values.map((row) => keepIndices.map((idx) => row[idx]));
            data[table] = { columns, rows };
          } else {
            data[table] = {
              columns: res[0].columns,
              rows: res[0].values
            };
          }
        } else {
          data[table] = { columns: [], rows: [] };
        }
      } catch (e) {
        data[table] = { columns: [], rows: [] };
      }
    }
    return data;
  }

  async importAllData(data) {
    await this.init();
    const actor = this._requireAuth();
    if (actor.role !== 'admin') {
      throw new Error('عذراً، استعادة النسخة الاحتياطية مخصصة لمدير النظام فقط.');
    }
    if (!data || typeof data !== 'object') throw new Error('ملف النسخة الاحتياطية غير صالح');

    const medPayload = data.medicines;
    const hasMedicines = !!(
      medPayload && Array.isArray(medPayload.columns) &&
      Array.isArray(medPayload.rows) && medPayload.columns.length > 0
    );
    let baked = null;
    if (hasMedicines) {
      try { baked = await this._loadBakedCatalog(); } catch (e) { baked = null; }
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      for (const [table, payload] of Object.entries(data)) {
        if (table === 'medicines' && hasMedicines) continue; // merged below
        if (!payload || !Array.isArray(payload.columns) || !Array.isArray(payload.rows)) continue;
        if (payload.columns.length === 0) continue;
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) continue;

        this.db.run(`DELETE FROM ${table}`);
        const placeholders = payload.columns.map(() => '?').join(', ');
        const cols = payload.columns.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(', ');
        const stmt = this.db.prepare(`INSERT INTO ${table} (${cols}) VALUES (${placeholders})`);
        for (const row of payload.rows) {
          stmt.run(row.map((v) => (v === undefined ? null : v)));
        }
        stmt.free();
      }

      if (hasMedicines) {
        // 1) The backup is authoritative: every item it contains is written back
        //    with its price, barcode, packing and stock exactly as in the backup.
        this.db.run('DELETE FROM medicines');
        const medCols = medPayload.columns.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(', ');
        const medPlaceholders = medPayload.columns.map(() => '?').join(', ');
        const medBarcodeIdx = medPayload.columns.findIndex((c) => String(c).toLowerCase() === 'barcode');
        const medStmt = this.db.prepare(`INSERT INTO medicines (${medCols}) VALUES (${medPlaceholders})`);
        for (const row of medPayload.rows) {
          const values = row.map((v) => (v === undefined ? null : v));
          if (medBarcodeIdx >= 0 && typeof values[medBarcodeIdx] === 'string' && values[medBarcodeIdx].trim() === '') {
            values[medBarcodeIdx] = null; // empty barcode must be NULL, not '' (UNIQUE index)
          }
          try {
            medStmt.run(values);
          } catch (rowErr) {
            console.warn('Skipped backup medicine row:', rowErr && rowErr.message);
          }
        }
        medStmt.free();

        // 2) Keep the fixed catalogue complete: append any baked item that the
        //    backup does not mention (matched by barcode, then by name). These
        //    arrive with zero stock and never overwrite backup rows.
        if (baked) {
          const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
          const colIndex = (name) => medPayload.columns.findIndex((c) => String(c).toLowerCase() === name);
          const iId = colIndex('id');
          const iBarcode = colIndex('barcode');
          const iName = colIndex('trade_name');
          const iNameAr = colIndex('trade_name_ar');
          const bcSet = new Set();
          const nameSet = new Set();
          let maxId = 0;
          for (const row of medPayload.rows) {
            if (iId >= 0) { const id = Number(row[iId]); if (Number.isFinite(id) && id > maxId) maxId = id; }
            if (iBarcode >= 0 && row[iBarcode]) bcSet.add(String(row[iBarcode]).trim());
            if (iName >= 0) { const n = norm(row[iName]); if (n) nameSet.add(n); }
            if (iNameAr >= 0) { const n = norm(row[iNameAr]); if (n) nameSet.add(n); }
          }
          const columns = this._medicineColumns();
          const placeholders = columns.map(() => '?').join(', ');
          const ins = this.db.prepare(`INSERT INTO medicines (${columns.join(', ')}) VALUES (${placeholders})`);
          let nextId = maxId + 1;
          let appended = 0;
          for (const item of baked.catalog) {
            const bc = item.barcode ? String(item.barcode).trim() : '';
            if (bc && bcSet.has(bc)) continue;
            const n1 = norm(item.tradeName);
            const n2 = norm(item.tradeNameAr || item.tradeName);
            if ((n1 && nameSet.has(n1)) || (n2 && nameSet.has(n2))) continue;
            if (bc) bcSet.add(bc);
            const row = this._catalogItemToRow(item);
            row[0] = nextId++;
            try { ins.run(row); appended++; } catch (e) {
              console.warn('Skipped baked catalogue row during restore:', e && e.message);
            }
          }
          ins.free();
          console.log(`✅ Restore finished: backup catalogue + ${appended} fixed items kept.`);
        }
      }

      this.db.run('COMMIT;');
      this.saveToDisk();
      return true;
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }
  }

  /**
   * Merge an external pharmacy catalogue (produced by the eStock converter).
   * The fixed catalogue shipped with the app stays intact; this import:
   *   - adds items that do not exist yet (zero stock), and
   *   - updates price / packing / names / category of matching items.
   * It never changes stock levels and never creates purchase batches/invoices.
   *
   * payload = {
   *   source: 'eStock',
   *   products: [{ id, ar, en, sci, bc, cat, spb, ups, pb, ps, pu, bx, st, un, exp, sup, ut }],
   *   vendors:  [{ id, name, phone, addr, bal }]
   * }
   */
  async importExternalCatalog(payload, { dryRun = false } = {}) {
    await this.init();
    const actor = this._requireAuth();
    if (actor.role !== 'admin') {
      throw new Error('عذراً، استيراد كتالوج خارجي مخصص لمدير النظام فقط.');
    }
    if (!payload || !Array.isArray(payload.products)) {
      throw new Error('ملف الاستيراد غير صالح: لا يحتوي على قائمة أصناف.');
    }

    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const existingRows = this._formatRows(this.db.exec(
      `SELECT id, barcode, trade_name, trade_name_ar, generic_name, price_box, price_strip,
              strips_per_box, category, preferred_supplier, unit_type, units_per_strip, price_unit,
              stock_boxes, stock_strips, stock_units, expiry
       FROM medicines`
    ));
    const byBarcode = new Map();
    const byName = new Map();
    const rowsById = new Map();
    for (const m of existingRows) {
      const id = Number(m.id);
      rowsById.set(id, m);
      if (m.barcode) byBarcode.set(String(m.barcode).trim(), id);
      const n1 = norm(m.trade_name);
      const n2 = norm(m.trade_name_ar);
      if (n1) byName.set(n1, id);
      if (n2) byName.set(n2, id);
    }

    let nextId = (Number(this._formatRows(this.db.exec('SELECT MAX(id) AS m FROM medicines'))[0]?.m) || 0) + 1;
    // eStock product ids are only used inside the file; remember which local
    // medicine each one became so the stock batches below land on the right item.
    const idMap = new Map();

    const toInsert = [];
    const toUpdate = [];
    for (const p of payload.products) {
      if (!p) continue;
      const bc = String(p.bc || '').trim();
      const n1 = norm(p.ar);
      const n2 = norm(p.en);
      let matchId = bc ? byBarcode.get(bc) : null;
      if (!matchId) matchId = (n1 && byName.get(n1)) || (n2 && byName.get(n2)) || null;

      if (matchId) {
        if (p.id != null) idMap.set(Number(p.id), matchId);
        const cur = rowsById.get(matchId) || {};
        // Keep an existing barcode; only fill it when the item has none and the code is free.
        let newBc = cur.barcode ? String(cur.barcode).trim() : '';
        if (!newBc && bc && !byBarcode.has(bc)) {
          newBc = bc;
          byBarcode.set(bc, matchId);
        }
        // Never clobber live inventory: adopt the legacy balance only when the
        // local item currently has no stock at all.
        const curStock = (Number(cur.stock_boxes) || 0) + (Number(cur.stock_strips) || 0) + (Number(cur.stock_units) || 0);
        const incomingStock = (Number(p.bx) || 0) + (Number(p.st) || 0) + (Number(p.un) || 0);
        const adoptStock = curStock === 0 && incomingStock > 0;
        const merged = {
          id: matchId,
          trade_name: String(p.en || '').trim() || String(cur.trade_name || ''),
          trade_name_ar: String(p.ar || '').trim() || String(cur.trade_name_ar || ''),
          generic_name: String(p.sci || '').trim() || String(cur.generic_name || ''),
          barcode: newBc || null,
          price_box: Number(p.pb) > 0 ? Number(p.pb) : (Number(cur.price_box) || 0),
          price_strip: Number(p.ps) > 0 ? Number(p.ps) : (Number(cur.price_strip) || 0),
          price_unit: Number(p.pu) > 0 ? Number(p.pu) : (Number(cur.price_unit) || 0),
          strips_per_box: Math.max(1, Number(p.spb) > 0 ? Number(p.spb) : (Number(cur.strips_per_box) || 1)),
          units_per_strip: Math.max(1, Number(p.ups) > 0 ? Number(p.ups) : (Number(cur.units_per_strip) || 1)),
          category: String(p.cat || '').trim() || String(cur.category || ''),
          preferred_supplier: String(p.sup || '').trim() || String(cur.preferred_supplier || ''),
          unit_type: String(p.ut || '').trim() || String(cur.unit_type || 'tablets'),
          stock_boxes: adoptStock ? (Number(p.bx) || 0) : (Number(cur.stock_boxes) || 0),
          stock_strips: adoptStock ? (Number(p.st) || 0) : (Number(cur.stock_strips) || 0),
          stock_units: adoptStock ? (Number(p.un) || 0) : (Number(cur.stock_units) || 0),
          expiry: (adoptStock && p.exp) ? String(p.exp).trim() : (cur.expiry || null),
          restoredStock: adoptStock
        };
        if (adoptStock) rowsById.set(matchId, { ...cur, stock_boxes: merged.stock_boxes, stock_strips: merged.stock_strips, stock_units: merged.stock_units });
        toUpdate.push(merged);
        // refresh lookup so later duplicates map to the same row
        if (merged.barcode) byBarcode.set(String(merged.barcode).trim(), matchId);
        const mn1 = norm(merged.trade_name), mn2 = norm(merged.trade_name_ar);
        if (mn1) byName.set(mn1, matchId);
        if (mn2) byName.set(mn2, matchId);
      } else {
        if (p.id != null) idMap.set(Number(p.id), nextId);
        if (bc) byBarcode.set(bc, nextId);
        if (n1) byName.set(n1, nextId);
        if (n2) byName.set(n2, nextId);
        toInsert.push({ newId: nextId, p });
        nextId++;
      }
    }

    const vendors = Array.isArray(payload.vendors) ? payload.vendors : [];
    const supRows = this._formatRows(this.db.exec('SELECT name FROM suppliers'));
    const supNames = new Set(supRows.map((s) => norm(s.name)));
    const newVendors = [];
    for (const v of vendors) {
      const nm = String(v?.name || '').trim();
      if (!nm || supNames.has(norm(nm))) continue;
      supNames.add(norm(nm));
      newVendors.push(v);
    }

    const customers = Array.isArray(payload.customers) ? payload.customers : [];
    const custRows = this._formatRows(this.db.exec('SELECT id, name FROM customers'));
    const custNames = new Set(custRows.map((c) => norm(c.name)));
    let custNextId = (custRows.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0)) + 1;
    const newCustomers = [];
    for (const c of customers) {
      const nm = String(c?.name || '').trim();
      if (!nm || custNames.has(norm(nm))) continue;
      custNames.add(norm(nm));
      newCustomers.push(c);
    }

    const batchRows = Array.isArray(payload.batches) ? payload.batches : [];
    const knownBatchNos = new Set(
      (this._formatRows(this.db.exec('SELECT batch_no FROM purchase_items')) || [])
        .map((r) => String(r.batch_no || ''))
        .filter(Boolean)
    );
    const newBatches = [];
    for (const b of batchRows) {
      if (!b) continue;
      const localId = idMap.get(Number(b.mid));
      const qty = Math.round(Number(b.qty) || 0);
      const batchNo = String(b.bn || '').trim();
      if (!localId || qty <= 0 || !b.exp || !batchNo || knownBatchNos.has(batchNo)) continue;
      knownBatchNos.add(batchNo);
      newBatches.push({ ...b, mid: localId, qty, batch_no: batchNo });
    }

    const stats = {
      addedProducts: toInsert.length,
      updatedProducts: toUpdate.length,
      addedSuppliers: newVendors.length,
      addedCustomers: newCustomers.length,
      addedBatches: newBatches.length,
      restoredStock: toInsert.filter(({ p }) => (Number(p.bx) || 0) + (Number(p.st) || 0) + (Number(p.un) || 0) > 0).length
        + toUpdate.filter((u) => u.restoredStock).length,
      skippedExisting: 0,
      totalInFile: payload.products.length
    };
    if (dryRun) return stats;

    this.db.run('BEGIN TRANSACTION;');
    try {
      const medStmt = this.db.prepare(`
        INSERT INTO medicines (
          id, trade_name, trade_name_ar, generic_name, barcode, price_box, price_strip,
          strips_per_box, stock_boxes, stock_strips, shelf, category, reorder_level,
          preferred_supplier, unit_type, units_per_strip, price_unit, stock_units, expiry,
          source_code
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
      for (const { newId, p } of toInsert) {
        medStmt.run([
          newId,
          String(p.en || p.ar || '').trim(),
          String(p.ar || p.en || '').trim(),
          p.sci ? String(p.sci).trim() : null,
          p.bc ? String(p.bc).trim() : null,
          Number(p.pb) || 0,
          Number(p.ps) || 0,
          Math.max(1, Number(p.spb) || 1),
          Number(p.bx) || 0,
          Number(p.st) || 0,
          null,
          p.cat ? String(p.cat).trim() : null,
          3,
          p.sup ? String(p.sup).trim() : null,
          p.ut || 'tablets',
          Math.max(1, Math.floor(Number(p.ups) || 1)),
          Number(p.pu) || 0,
          Number(p.un) || 0,
          p.exp ? String(p.exp).trim() : null,
          'ESTOCK'
        ]);
      }
      medStmt.free();

      if (toUpdate.length > 0) {
        const upStmt = this.db.prepare(`
          UPDATE medicines SET
            trade_name = ?, trade_name_ar = ?, generic_name = ?, barcode = ?,
            price_box = ?, price_strip = ?, price_unit = ?, strips_per_box = ?,
            units_per_strip = ?, category = ?, preferred_supplier = ?, unit_type = ?,
            stock_boxes = ?, stock_strips = ?, stock_units = ?, expiry = ?
          WHERE id = ?
        `);
        for (const u of toUpdate) {
          try {
            upStmt.run([
              u.trade_name, u.trade_name_ar, u.generic_name, u.barcode,
              u.price_box, u.price_strip, u.price_unit, u.strips_per_box,
              u.units_per_strip, u.category, u.preferred_supplier, u.unit_type,
              u.stock_boxes, u.stock_strips, u.stock_units, u.expiry,
              u.id
            ]);
          } catch (rowErr) {
            console.warn('Skipped medicine update:', u.id, rowErr && rowErr.message);
          }
        }
        upStmt.free();
      }

      // Opening batches keep the expiry screen (FEFO) accurate for every
      // imported item that came with a dated balance.
      if (newBatches.length > 0) {
        const insertedById = new Map(toInsert.map((t) => [t.newId, t.p]));
        const itemStmt = this.db.prepare(`
          INSERT INTO purchase_items (
            purchase_id, medicine_id, trade_name, trade_name_ar, quantity, bonus,
            price_box, discount_pct, net_box_price, total_net, batch_no, expiry
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        for (const b of newBatches) {
          const med = rowsById.get(b.mid) || {};
          const ins = insertedById.get(b.mid);
          const nameEn = med.trade_name || (ins ? (ins.en || ins.ar) : '') || '';
          const nameAr = med.trade_name_ar || (ins ? (ins.ar || ins.en) : '') || '';
          const priceBox = Math.max(0, Number(med.price_box) || (ins ? Number(ins.pb) : 0) || 0);
          const expiry = String(b.exp).trim();
          const expiryIso = /^\d{4}-\d{2}/.test(expiry)
            ? `${expiry.slice(0, 4)}-${expiry.slice(5, 7)}-01`
            : (() => {
                const m = expiry.match(/^(\d{1,2})\/(\d{4})$/);
                return m ? `${m[2]}-${m[1].padStart(2, '0')}-01` : expiry;
              })();
          itemStmt.run([
            `ESTOCK-OPENING`, b.mid, nameEn, nameAr, b.qty, 0,
            priceBox, 0, Number(b.cost) || 0, (Number(b.cost) || 0) * b.qty,
            b.batch_no, expiryIso
          ]);
        }
        itemStmt.free();
      }

      if (newCustomers.length > 0) {
        const cStmt = this.db.prepare(
          'INSERT INTO customers (id, name, phone, address, credit_limit, balance, notes) VALUES (?,?,?,?,?,?,?)'
        );
        for (const c of newCustomers) {
          cStmt.run([
            custNextId++, String(c.name).trim(),
            c.phone ? String(c.phone).trim() : null,
            c.addr ? String(c.addr).trim() : null,
            Number(c.limit) > 0 ? Number(c.limit) : 2000,
            Number(c.bal) || 0,
            'مستورد من نسخة eStock'
          ]);
        }
        cStmt.free();
      }

      if (newVendors.length > 0) {
        const supMax = Number(this._formatRows(this.db.exec('SELECT MAX(id) AS m FROM suppliers'))[0]?.m) || 0;
        let supId = supMax + 1;
        const sStmt = this.db.prepare(
          'INSERT INTO suppliers (id, name, contact_person, phone, hotline, balance, notes) VALUES (?,?,?,?,?,?,?)'
        );
        for (const v of newVendors) {
          sStmt.run([
            supId++, String(v.name).trim(), null,
            v.phone ? String(v.phone).trim() : null, null,
            Number(v.bal) || 0, 'مستورد من كتالوج خارجي'
          ]);
        }
        sStmt.free();
      }

      this.db.run('COMMIT;');
    } catch (e) {
      this.db.run('ROLLBACK;');
      throw e;
    }

    await this.flushToDisk();
    this._recordAuditLogInternal(
      actor.username, 'IMPORT_EXTERNAL_CATALOG', 'medicines', null,
      `استيراد خارجي: ${stats.addedProducts} صنف جديد، ${stats.updatedProducts} صنف محّدث، ${stats.addedSuppliers} مورد، ${stats.addedCustomers || 0} عميل، ${stats.addedBatches || 0} تشغيلة`
    );
    this._enqueueSync('catalog', null, 'IMPORT', stats);
    return stats;
  }

  async saveSupplier(sup) {
    await this.init();
    this._requireAuth();
    const id = sup.id || Date.now();
    const name = (sup.name || '').trim();
    if (!name) return null;
    const contact = (sup.contact_person || 'مسؤول التوريد').trim();
    const phone = (sup.phone || '').trim();
    if (phone && !isValidPhoneValue(phone)) {
      throw new Error('رقم هاتف المورد يجب أن يكون أرقاماً فقط من 7 إلى 15 رقماً.');
    }
    const hotline = (sup.hotline || '').trim();
    const balance = parseFloat(sup.balance) || 0;
    const notes = (sup.notes || '').trim();

    this.db.run(`
      INSERT OR REPLACE INTO suppliers (id, name, contact_person, phone, hotline, balance, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [id, name, contact, phone, hotline, balance, notes]);
    this.saveToDisk();
    this._enqueueSync('supplier', id, 'UPSERT', { id, name, contact_person: contact, phone, hotline, balance, notes });
    return { id, name, contact_person: contact, phone, hotline, balance, notes };
  }

  async ensureSupplier(supplierName, phone = '', options = {}) {
    await this.init();
    const cleanName = (supplierName || '').trim();
    if (!cleanName) return null;
    // Callers that are already inside a BEGIN TRANSACTION (e.g. savePurchase)
    // must pass { skipSave: true }: sql.js refuses to export the database while
    // a write transaction is open ("SQLite is busy or locked"). The surrounding
    // transaction persists everything once it commits.
    const skipSave = options && options.skipSave === true;
    const res = this.db.exec(`SELECT * FROM suppliers WHERE name = '${cleanName.replace(/'/g, "''")}' LIMIT 1;`);
    const rows = this._formatRows(res);
    if (rows && rows.length > 0) return rows[0];

    const id = Date.now();
    this.db.run(`
      INSERT INTO suppliers (id, name, contact_person, phone, hotline, balance, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [id, cleanName, 'مسؤول التوريد', phone || '', '', 0, 'مورد مضاف حديثاً']);
    if (!skipSave) this.saveToDisk();
    return { id, name: cleanName, contact_person: 'مسؤول التوريد', phone, hotline: '', balance: 0, notes: '' };
  }

  // --- 7. STARTUP LICENSE & ACTIVATION GUARD API ---

  async getLicenseInfo() {
    await this.init();
    try {
      this.createSchema();
      const res = this.db.exec('SELECT * FROM system_license WHERE id = 1 LIMIT 1');
      const rows = this._formatRows(res);
      return rows[0] || null;
    } catch (e) {
      console.warn('Error reading system_license table:', e);
      return null;
    }
  }

  async saveLicenseInfo(info) {
    await this.init();
    try {
      this.createSchema();
      const existing = await this.getLicenseInfo();
      if (existing) {
        const stmt = this.db.prepare(`
          UPDATE system_license SET
            machine_id = ?, license_status = ?, license_key = ?,
            first_install_date = ?, trial_days = ?, activated_at = ?
          WHERE id = 1
        `);
        stmt.run([
          info.machine_id, info.license_status, info.license_key || '',
          info.first_install_date, info.trial_days ?? 7, info.activated_at || ''
        ]);
        stmt.free();
      } else {
        const stmt = this.db.prepare(`
          INSERT INTO system_license (id, machine_id, license_status, license_key, first_install_date, trial_days, activated_at)
          VALUES (1, ?, ?, ?, ?, ?, ?)
        `);
        stmt.run([
          info.machine_id, info.license_status, info.license_key || '',
          info.first_install_date, info.trial_days ?? 7, info.activated_at || ''
        ]);
        stmt.free();
      }
      this.saveToDisk();
      return info;
    } catch (e) {
      console.error('Error saving license info to SQLite:', e);
      throw e;
    }
  }

  async revokeLicense(machineId) {
    await this.init();
    const actor = this._requireAuth();
    if (actor.role !== 'admin') {
      throw new Error('عذراً، إلغاء الترخيص مخصص لمدير النظام فقط.');
    }
    try {
      this.createSchema();
      return await this.saveLicenseInfo({
        machine_id: machineId,
        license_status: 'REVOKED',
        license_key: '',
        first_install_date: new Date().toISOString(),
        trial_days: 0,
        activated_at: ''
      });
    } catch (e) {
      console.error('Error revoking license in SQLite:', e);
      throw e;
    }
  }

  /**
   * One-time per-device license epoch reset (v1.5.12):
   * clears system_license once while preserving all other tables,
   * and records completion in app_meta so subsequent boots stay intact.
   */
  async clearLicenseForEpoch(epochKey = 'license_reset_epoch_v1512') {
    await this.init();
    this.createSchema();
    const safeKey = String(epochKey || 'license_reset_epoch_v1512').trim();
    const existing = this.db.exec('SELECT value FROM app_meta WHERE key = ? LIMIT 1', [safeKey]);
    const rows = this._formatRows(existing);
    if (rows.length && rows[0].value === 'done') {
      return false;
    }

    this.db.run('BEGIN TRANSACTION;');
    try {
      this.db.run('DELETE FROM system_license;');
      this.db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, 'done');", [safeKey]);
      this.db.run('COMMIT;');
    } catch (err) {
      try { this.db.run('ROLLBACK;'); } catch (_) {}
      throw err;
    }
    await this.flushToDisk();
    return true;
  }

  async getInventoryStats() {
    await this.init();
    try {
      const countRes = this.db.exec('SELECT COUNT(*) FROM medicines');
      const totalItems = countRes[0]?.values[0]?.[0] || 0;

      const sumRes = this.db.exec('SELECT SUM(price_box * stock_boxes + price_strip * stock_strips) FROM medicines');
      const totalRetailValue = Number(sumRes[0]?.values[0]?.[0]) || 0;

      const outOfStockRes = this.db.exec('SELECT COUNT(*) FROM medicines WHERE stock_boxes = 0 AND stock_strips = 0');
      const outOfStockCount = outOfStockRes[0]?.values[0]?.[0] || 0;

      const nearEmptyRes = this.db.exec('SELECT COUNT(*) FROM medicines WHERE stock_boxes > 0 AND stock_boxes <= reorder_level');
      const nearEmptyCount = nearEmptyRes[0]?.values[0]?.[0] || 0;

      return {
        totalItems,
        totalRetailValue: parseFloat(totalRetailValue.toFixed(2)),
        estimatedCostValue: parseFloat((totalRetailValue * 0.75).toFixed(2)),
        outOfStockCount,
        nearEmptyCount
      };
    } catch (e) {
      console.error('Error fetching inventory stats:', e);
      return { totalItems: 0, totalRetailValue: 0, estimatedCostValue: 0, outOfStockCount: 0, nearEmptyCount: 0 };
    }
  }

  async getPaginatedMedicines({ page = 1, pageSize = 20, search = '', filter = 'ALL', category = 'ALL' }) {
    await this.init();
    const offset = (page - 1) * pageSize;
    let whereClauses = [];

    const safeSearch = (search || '').trim().replace(/'/g, "''");
    if (safeSearch) {
      whereClauses.push(`(
        barcode LIKE '${safeSearch}%' OR 
        trade_name LIKE '%${safeSearch}%' OR 
        trade_name_ar LIKE '%${safeSearch}%' OR 
        generic_name LIKE '%${safeSearch}%' OR 
        shelf LIKE '${safeSearch}%'
      )`);
    }

    if (filter === 'AVAILABLE') {
      whereClauses.push('(stock_boxes > 0 OR stock_strips > 0)');
    } else if (filter === 'NEAR_EMPTY') {
      whereClauses.push('(stock_boxes > 0 AND stock_boxes <= reorder_level)');
    } else if (filter === 'OUT_OF_STOCK') {
      whereClauses.push('(stock_boxes = 0 AND stock_strips = 0)');
    }

    if (category && category !== 'ALL') {
      whereClauses.push(`category = '${category.replace(/'/g, "''")}'`);
    }

    const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    
    // Total count for pagination
    const countRes = this.db.exec(`SELECT COUNT(*) FROM medicines ${whereStr}`);
    const total = countRes[0]?.values[0]?.[0] || 0;

    // Items query
    const sql = `
      SELECT * FROM medicines 
      ${whereStr} 
      ORDER BY id ASC 
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const res = this.db.exec(sql);
    const items = this._formatRows(res);

    return {
      items,
      total,
      page,
      totalPages: Math.ceil(total / pageSize) || 1
    };
  }

  async getShortages(limit = 100) {
    await this.init();
    // Count loose strips and single units as fractions of a box so an item with
    // only strips left is still measured against its real reorder level.
    const sql = `
      SELECT *,
        (COALESCE(stock_boxes,0)
          + COALESCE(stock_strips,0) / MAX(1, COALESCE(strips_per_box,1))
          + COALESCE(stock_units,0) / (MAX(1, COALESCE(strips_per_box,1)) * MAX(1, COALESCE(units_per_strip,1)))
        ) AS effective_stock
      FROM medicines
      WHERE (COALESCE(stock_boxes,0)
          + COALESCE(stock_strips,0) / MAX(1, COALESCE(strips_per_box,1))
          + COALESCE(stock_units,0) / (MAX(1, COALESCE(strips_per_box,1)) * MAX(1, COALESCE(units_per_strip,1)))
        ) <= COALESCE(reorder_level, 5)
      ORDER BY effective_stock ASC, id ASC
      LIMIT ${Number(limit) || 100}
    `;
    const res = this.db.exec(sql);
    return this._formatRows(res);
  }

  // Helper to format sql.js exec output into array of JS objects
  _formatRows(execResult) {
    if (!execResult || execResult.length === 0) return [];
    const { columns, values } = execResult[0];
    return values.map((row) => {
      const obj = {};
      columns.forEach((col, idx) => {
        obj[col] = row[idx];
      });
      return obj;
    });
  }
}

export const sqliteService = new SQLiteService();
