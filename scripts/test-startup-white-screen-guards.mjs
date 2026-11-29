import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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
  await runTest('electron/main.cjs sets dark backgroundColor, ready-to-show, did-fail-load, and render-process-gone recovery', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.cjs'), 'utf8');
    assert.match(src, /backgroundColor:\s*['"]#0B1220['"]/, 'BrowserWindow must set dark backgroundColor to prevent white screen');
    assert.match(src, /ready-to-show/, 'BrowserWindow should wait for ready-to-show (with fallback) before showing');
    assert.match(src, /did-fail-load/, 'mainWindow.webContents must handle did-fail-load');
    assert.match(src, /render-process-gone/, 'mainWindow.webContents must handle render-process-gone');
  });

  await runTest('electron/main.cjs does not block createWindow with synchronous stageBundledUpdateFeed and gates auto-update behind opt-in', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.cjs'), 'utf8');
    const whenReadyIdx = src.indexOf('app.whenReady().then(');
    const whenReadyBlock = src.slice(whenReadyIdx, whenReadyIdx + 450);
    const createIdx = whenReadyBlock.indexOf('createWindow()');
    const stageIdx = whenReadyBlock.indexOf('stageBundledUpdateFeed()');
    assert.ok(createIdx !== -1, 'createWindow() must be in app.whenReady');
    assert.ok(stageIdx === -1 || stageIdx > createIdx, 'stageBundledUpdateFeed must not block createWindow()');
    assert.equal(src.includes('if (app.isPackaged) performUpdateCheck()'), false, 'main.cjs must not force performUpdateCheck unconditionally on startup/focus');
  });

  await runTest('src/main.jsx wraps root <App /> in <ErrorBoundary>', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'main.jsx'), 'utf8');
    assert.match(src, /ErrorBoundary/, 'main.jsx must wrap root App in ErrorBoundary so startup errors never show blank white screen');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
