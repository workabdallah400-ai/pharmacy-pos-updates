/**
 * Integration & unit tests for Report Server, Report Core, Cloudflare Worker & reportServer.js (Problem #9).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const { startReportServer } = require(path.join(ROOT, 'server', 'index.cjs'));
const reportCore = require(path.join(ROOT, 'server', 'report-core.cjs'));
const workerModule = await import(`file:///${path.join(ROOT, 'worker', 'src', 'index.js').replace(/\\/g, '/')}`);
const worker = workerModule.default;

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

await test('server/index.cjs parseBody preserves split multi-byte UTF-8 Arabic characters across TCP chunks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-utf8-test-'));
  const srv = await startReportServer({ port: 0, dataDir: tmpDir, token: 'SECRET-TOK' });
  const port = srv.server.address().port;

  try {
    const arabicName = 'صيدلية الشفاء العاجل — فرع المعادي';
    const rawBuf = Buffer.from(JSON.stringify({
      pharmacyId: 'PH-UTF8',
      pharmacyName: arabicName,
      snapshot: { shifts: [], invoices: [], purchases: [], expenses: [], returns: [], refunds: [] }
    }), 'utf8');

    // Find the first byte of a 2-byte UTF-8 Arabic char (>= 0xC0) and split right in the middle of it!
    const splitIdx = rawBuf.findIndex((b) => b >= 0xC0) + 1;
    assert.ok(splitIdx > 1, 'Must find a multi-byte UTF-8 character to split');
    const part1 = rawBuf.subarray(0, splitIdx);
    const part2 = rawBuf.subarray(splitIdx);

    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/pharmacy/snapshot',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': rawBuf.length,
          'x-report-token': 'SECRET-TOK'
        }
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write(part1);
      setTimeout(() => {
        req.write(part2);
        req.end();
      }, 20);
    });

    assert.equal(status, 200, 'Split UTF-8 Arabic POST must succeed with 200');
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'PH-UTF8.json'), 'utf8'));
    assert.equal(saved.name, arabicName, `Arabic text corrupted across TCP boundary: got "${saved.name}"`);

    // Also verify GET /health works even with REPORT_TOKEN enabled
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200, 'GET /health must remain accessible when REPORT_TOKEN is configured');

    // Also verify /updates/ invalid reversed Range returns 416 (never 500 or negative Content-Length)
    fs.mkdirSync(path.join(tmpDir, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'updates', 'test.bin'), Buffer.alloc(100, 0x42));
    const badRangeRes = await fetch(`http://127.0.0.1:${port}/updates/test.bin?token=SECRET-TOK`, {
      headers: { Range: 'bytes=80-20' }
    });
    assert.equal(badRangeRes.status, 416, 'Reversed Range bytes=80-20 must return 416');
  } finally {
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('report-core.cjs uses Africa/Cairo timezone for late-night UTC timestamps (22:30Z -> next day in Cairo)', () => {
  // In Cairo (UTC+2 in November), 2026-11-04T22:30:00.000Z is 2026-11-05 00:30 local time!
  const store = {
    pharmacyId: 'PH-TZ',
    name: 'صيدلية التوقيت',
    operations: [],
    snapshot: {
      shifts: [],
      invoices: [
        {
          id: 'INV-LATE',
          date_time: '2026-11-04T22:30:00.000Z',
          payment_method: 'كاش',
          total_retail: 125,
          items: []
        }
      ],
      purchases: [],
      expenses: [],
      returns: [],
      refunds: []
    }
  };

  const nov5 = reportCore.buildDaily(store, '2026-11-05');
  assert.equal(nov5.totals.salesTotal, 125, '22:30Z (00:30 Cairo) must be bucketed into 2026-11-05');
});

await test('report-core.cjs does NOT zero out daily sales when an OPEN shift has total_sales = 0', () => {
  const store = {
    pharmacyId: 'PH-OPEN',
    name: 'صيدلية المفتوحة',
    operations: [],
    snapshot: {
      shifts: [
        {
          id: 'SH-OPEN-1',
          cashier_name: 'أحمد',
          opened_at: '2026-11-10T08:00:00.000Z',
          closed_at: null,
          opening_cash: 500,
          cash_sales: 0,
          total_sales: 0,
          status: 'OPEN'
        }
      ],
      invoices: [
        { id: 'INV-1', shift_id: 'SH-OPEN-1', date_time: '2026-11-10T09:00:00.000Z', payment_method: 'كاش', total_retail: 200, items: [] },
        { id: 'INV-2', shift_id: 'SH-OPEN-1', date_time: '2026-11-10T10:00:00.000Z', payment_method: 'فيزا', total_retail: 150, items: [] }
      ],
      purchases: [],
      expenses: [],
      returns: [],
      refunds: []
    }
  };

  const day = reportCore.buildDaily(store, '2026-11-10');
  assert.equal(day.totals.invoiceCount, 2);
  assert.equal(day.totals.salesTotal, 350, 'Open shift with 0 total_sales must sum its live invoices (350 EGP), not 0');
  assert.equal(day.totals.cash, 200);
  assert.equal(day.totals.visa, 150);
});

await test('report-core.cjs does NOT double-count overnight closed shifts across Day 1 and Day 2', () => {
  const store = {
    pharmacyId: 'PH-NIGHT',
    name: 'صيدلية الليلية',
    operations: [],
    snapshot: {
      shifts: [
        {
          id: 'SH-NIGHT-1',
          cashier_name: 'محمد',
          opened_at: '2026-11-10T19:00:00.000Z', // 21:00 Cairo Nov 10
          closed_at: '2026-11-11T04:00:00.000Z', // 06:00 Cairo Nov 11
          opening_cash: 500,
          cash_sales: 400,
          total_sales: 400,
          status: 'CLOSED'
        }
      ],
      invoices: [
        // 22:30 Cairo Nov 10
        { id: 'INV-N1', shift_id: 'SH-NIGHT-1', date_time: '2026-11-10T20:30:00.000Z', payment_method: 'كاش', total_retail: 250, items: [] },
        // 03:00 Cairo Nov 11
        { id: 'INV-N2', shift_id: 'SH-NIGHT-1', date_time: '2026-11-11T01:00:00.000Z', payment_method: 'كاش', total_retail: 150, items: [] }
      ],
      purchases: [],
      expenses: [],
      returns: [],
      refunds: []
    }
  };

  const day1 = reportCore.buildDaily(store, '2026-11-10');
  const day2 = reportCore.buildDaily(store, '2026-11-11');
  assert.equal(day1.totals.salesTotal + day2.totals.salesTotal, 400, 'Combined Day1 + Day2 sales must equal 400, not 650');
});

await test('worker/src/index.js hides tenant pharmacy IDs from /health and rejects oversized Content-Length with 413', async () => {
  const kv = new Map();
  kv.set('pharmacies', JSON.stringify([{ id: 'PH-SECRET-1', name: 'Secret Pharmacy' }]));
  const env = {
    REPORT_TOKEN: 'MASTER-KEY',
    REPORTS: {
      async get(k, type) {
        const val = kv.get(k);
        if (val === undefined) return null;
        return type === 'json' ? JSON.parse(val) : val;
      },
      async put(k, v) { kv.set(k, v); }
    }
  };

  const healthRes = await worker.fetch(new Request('https://example.workers.dev/health'), env, {});
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.pharmacies, undefined, 'GET /health must NOT expose registered pharmacy IDs publicly');

  const bigReq = new Request('https://example.workers.dev/api/pharmacy/snapshot', {
    method: 'POST',
    headers: { 'content-length': String(50 * 1024 * 1024), 'content-type': 'application/json' },
    body: '{}'
  });
  const bigRes = await worker.fetch(bigReq, env, {});
  assert.equal(bigRes.status, 413, 'Oversized Content-Length must be rejected with 413 before reading body');
});

await test('reportServer.js claimCloudIdentity targets permanent cloud host and preserves existing token on failure', async () => {
  const store = new Map();
  store.set('PHARMACY_SETTINGS', JSON.stringify({
    cloudPharmacyId: 'PH-KEEP-1',
    reportToken: 'ORIGINAL-PRINTED-QR-TOKEN',
    reportBaseUrl: 'http://192.168.1.50:4100'
  }));
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  let requestedUrl = '';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({ ok: false, error: 'offline' }), { status: 503 });
  };
  try {
    const mod = await import(`file:///${path.join(ROOT, 'src', 'utils', 'reportServer.js').replace(/\\/g, '/')}`);
    const res = await mod.claimCloudIdentity();
    assert.equal(res.ok, false);
    assert.match(requestedUrl, /workers\.dev\/api\/pharmacy\/claim$/, 'claimCloudIdentity must target permanent cloud Worker, not LAN URL');
    const after = JSON.parse(store.get('PHARMACY_SETTINGS'));
    assert.equal(after.reportToken, 'ORIGINAL-PRINTED-QR-TOKEN', 'Failed claim must NOT overwrite existing printed QR reportToken');
  } finally {
    globalThis.fetch = origFetch;
  }
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} report server & worker fixes tests passed!`);
}
