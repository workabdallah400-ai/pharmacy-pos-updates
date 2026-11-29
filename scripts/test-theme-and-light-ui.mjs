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
  await runTest('index.css eliminates broken filter: invert() Light Mode hack completely', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf8');
    assert.equal(/filter\s*:\s*invert/i.test(css), false, 'index.css must NOT use filter: invert() for Light Mode');
    assert.equal(/hue-rotate\(180deg\)/i.test(css), false, 'index.css must NOT use hue-rotate(180deg)');
  });

  await runTest('index.css provides true semantic Light Mode surfaces, dark ink text, form inputs, and CTA white-text preservation', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf8');
    assert.match(css, /html\.theme-light/, 'index.css must style html.theme-light');
    assert.match(css, /--surface-bg:/, 'index.css must define semantic CSS theme variables');
    assert.match(css, /bg-\\\[\\#0B1220\\\]/, 'Light Mode must remap #0B1220 canvas background');
    assert.match(css, /bg-\\\[\\#111A2B\\\]/, 'Light Mode must remap #111A2B card surfaces');
    assert.match(css, /text-white/, 'Light Mode must remap text-white on light surfaces to dark ink');
    assert.match(css, /bg-gradient-to-/, 'Light Mode must keep text-white bright white on gradient/solid CTA buttons');
    assert.match(css, /html\.theme-light\s+input/, 'Light Mode must explicitly style form inputs for crisp contrast');
  });

  await runTest('index.css disables expensive GPU backdrop-blur for smooth 4GB RAM / Win7 performance', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf8');
    assert.match(css, /backdrop-filter\s*:\s*none\s*!important/, 'index.css should neutralize heavy backdrop-blur on low-spec PCs');
  });

  await runTest('useThemeAndFontSize.js sets data-theme alongside theme-light class', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'useThemeAndFontSize.js'), 'utf8');
    assert.match(src, /setAttribute\(['"]data-theme['"]/, 'useThemeAndFontSize should set data-theme attribute');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
