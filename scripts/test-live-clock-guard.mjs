import assert from 'node:assert/strict';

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
  await runTest('clockGuard detects forward +12h jump while running, keeps original baseline, and recovers when returned', async () => {
    const { createClockGuard } = await import('../src/utils/clockGuard.js');
    const t0Wall = Date.UTC(2026, 10, 30, 1, 0, 0);
    const guard = createClockGuard({ initialWallMs: t0Wall, initialPerfMs: 1000, toleranceMs: 2 * 60 * 1000 });

    // Normal 60s tick
    let r = guard.check({ nowWallMs: t0Wall + 60_000, nowPerfMs: 61_000 });
    assert.equal(r.ok, true);
    assert.equal(r.tampered, false);

    // User jumps Windows clock +12 hours forward while only 10s elapsed
    const jumpedWall = t0Wall + 70_000 + 12 * 3600 * 1000;
    r = guard.check({ nowWallMs: jumpedWall, nowPerfMs: 71_000 });
    assert.equal(r.ok, false);
    assert.equal(r.tampered, true);
    assert.equal(r.reason, 'FORWARD');

    // Still tampered if only moved back 6 hours
    r = guard.check({ nowWallMs: t0Wall + 80_000 + 6 * 3600 * 1000, nowPerfMs: 81_000 });
    assert.equal(r.ok, false);
    assert.equal(r.tampered, true);

    // User restores Windows clock back to original time (+90s since start) -> MUST RECOVER!
    r = guard.check({ nowWallMs: t0Wall + 90_000, nowPerfMs: 91_000 });
    assert.equal(r.ok, true);
    assert.equal(r.tampered, false);
    assert.equal(r.recovered, true);
  });

  await runTest('clockGuard detects backward -10m jump while running and recovers when restored', async () => {
    const { createClockGuard } = await import('../src/utils/clockGuard.js');
    const t0Wall = Date.UTC(2026, 10, 30, 1, 0, 0);
    const guard = createClockGuard({ initialWallMs: t0Wall, initialPerfMs: 1000, toleranceMs: 2 * 60 * 1000 });

    // User rolls back 10 minutes
    let r = guard.check({ nowWallMs: t0Wall + 10_000 - 10 * 60 * 1000, nowPerfMs: 11_000 });
    assert.equal(r.ok, false);
    assert.equal(r.tampered, true);
    assert.equal(r.reason, 'BACKWARD');

    // User restores clock to true time
    r = guard.check({ nowWallMs: t0Wall + 25_000, nowPerfMs: 26_000 });
    assert.equal(r.ok, true);
    assert.equal(r.tampered, false);
    assert.equal(r.recovered, true);
  });

  await runTest('clockGuard ignores real PC Sleep resume (allowForwardResume) but still catches backward rollback', async () => {
    const { createClockGuard } = await import('../src/utils/clockGuard.js');
    const t0Wall = Date.UTC(2026, 10, 30, 1, 0, 0);
    const guard = createClockGuard({ initialWallMs: t0Wall, initialPerfMs: 1000, toleranceMs: 2 * 60 * 1000 });

    // Laptop slept 4 hours and resumed
    let r = guard.check({ nowWallMs: t0Wall + 4 * 3600 * 1000, nowPerfMs: 5000, allowForwardResume: true });
    assert.equal(r.ok, true);
    assert.equal(r.tampered, false);

    // Even after resume, rolling back 10 min is still caught
    r = guard.check({ nowWallMs: t0Wall + 4 * 3600 * 1000 - 10 * 60 * 1000, nowPerfMs: 15000 });
    assert.equal(r.ok, false);
    assert.equal(r.tampered, true);
  });

  await runTest('clockGuard detects Windows TimeZone change (Cairo -> USA / +8) and recovers when returned, while ignoring Egypt DST ±60m', async () => {
    const { createClockGuard } = await import('../src/utils/clockGuard.js');
    const t0Wall = Date.UTC(2026, 10, 30, 2, 0, 0);
    const guard = createClockGuard({
      initialWallMs: t0Wall,
      initialPerfMs: 1000,
      initialTimeZone: 'Africa/Cairo',
      initialTzOffsetMin: -120,
      toleranceMs: 2 * 60 * 1000
    });

    // Egypt DST transition: same Africa/Cairo zone, offset shifts -120 -> -180 (60 min) => ALLOWED
    let r = guard.check({
      nowWallMs: t0Wall + 5000,
      nowPerfMs: 6000,
      nowTimeZone: 'Africa/Cairo',
      nowTzOffsetMin: -180
    });
    assert.equal(r.ok, true, 'Egypt DST (±60m in Africa/Cairo) must not trigger tamper');

    // User changes Windows TimeZone to USA (America/New_York, UTC-5 = +300) => TAMPERED!
    r = guard.check({
      nowWallMs: t0Wall + 10000,
      nowPerfMs: 11000,
      nowTimeZone: 'America/New_York',
      nowTzOffsetMin: 300
    });
    assert.equal(r.ok, false);
    assert.equal(r.tampered, true);
    assert.equal(r.reason, 'TIMEZONE');

    // User switches Windows TimeZone back to Africa/Cairo => RECOVERED!
    r = guard.check({
      nowWallMs: t0Wall + 15000,
      nowPerfMs: 16000,
      nowTimeZone: 'Africa/Cairo',
      nowTzOffsetMin: -120
    });
    assert.equal(r.ok, true);
    assert.equal(r.tampered, false);
    assert.equal(r.recovered, true);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
