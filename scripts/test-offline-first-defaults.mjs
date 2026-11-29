import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS } from '../src/data/mockSettings.js';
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
  await runTest('DEFAULT_SETTINGS is 100% offline-first (cloud sync, auto updates, tunnel all OFF by default)', () => {
    assert.equal(DEFAULT_SETTINGS.enableCloudSync, false, 'enableCloudSync must default to false');
    assert.equal(DEFAULT_SETTINGS.autoCheckUpdates, false, 'autoCheckUpdates must default to false');
    assert.equal(DEFAULT_SETTINGS.useCloudflareTunnel, false, 'useCloudflareTunnel must default to false');
    assert.equal(DEFAULT_SETTINGS.autoStartTunnel, false, 'autoStartTunnel must default to false');
  });

  await runTest('App.jsx gates cloud identity, heartbeat, tunnel, and auto-update check behind strict opt-in (=== true)', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'App.jsx'), 'utf8');
    // Must NOT use `enableCloudSync === false` (which treats undefined as online!)
    assert.equal(src.includes('enableCloudSync === false'), false, 'App.jsx must use opt-in (enableCloudSync !== true), not opt-out');
    assert.match(src, /enableCloudSync\s*!==\s*true/, 'App.jsx must require explicit enableCloudSync === true');
    assert.match(src, /autoCheckUpdates\s*!==\s*true/, 'App.jsx must require explicit autoCheckUpdates === true before calling checkForUpdates');
  });

  await runTest('sqliteService.flushSyncQueue and pushFullSnapshot make ZERO cloud network calls when enableCloudSync is false/unset', async () => {
    const svc = await createFreshSqliteService();
    const fetchCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const origStorage = globalThis.localStorage;
    globalThis.localStorage = {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); }
    };

    try {
      svc._enqueueSync('invoice', 'INV-OFF-1', 'CREATE', { id: 'INV-OFF-1', total_retail: 50 });
      await svc.flushSyncQueue();
      await svc.syncReportSnapshot();
      const cloudCalls = fetchCalls.filter((u) => /workers\.dev|pharmacy-monitor|https?:\/\/(?!localhost|127\.0\.0\.1)/i.test(u));
      assert.equal(cloudCalls.length, 0, `Expected ZERO outbound cloud requests in default offline mode, got: ${cloudCalls.join(', ')}`);
      const status = await svc.getSyncStatus();
      assert.equal(status.cloudEnabled, false, 'getSyncStatus().cloudEnabled must be false in default offline mode');
    } finally {
      globalThis.fetch = origFetch;
      globalThis.localStorage = origStorage;
    }
  });

  await runTest('SettingsView.jsx provides explicit opt-in toggles for online cloud sync and auto updates', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'SettingsView.jsx'), 'utf8');
    assert.match(src, /enableCloudSync/, 'SettingsView must let online pharmacies toggle enableCloudSync');
    assert.match(src, /autoCheckUpdates/, 'SettingsView must let online pharmacies toggle autoCheckUpdates');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
