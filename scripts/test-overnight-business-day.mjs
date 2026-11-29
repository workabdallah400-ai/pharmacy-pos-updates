import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const reportCore = require('../server/report-core.cjs');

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
  await runTest('businessDay.js attributes overnight night-shift invoices and open shifts to the shift opening day', async () => {
    const mod = await import('../src/utils/businessDay.js');
    const morningShift = {
      id: 'SH-MORN-29',
      opened_at: '2026-11-29T08:00:00.000Z', // 10:00 Cairo Nov 29
      closed_at: '2026-11-29T15:00:00.000Z', // 17:00 Cairo Nov 29
      status: 'CLOSED'
    };
    const nightShift = {
      id: 'SH-NIGHT-29',
      opened_at: '2026-11-29T15:00:00.000Z', // 17:00 Cairo Nov 29
      closed_at: '2026-11-30T00:00:00.000Z', // 02:00 Cairo Nov 30
      status: 'CLOSED'
    };

    const map = mod.buildShiftBusinessDayMap([morningShift, nightShift]);
    assert.equal(map.get('SH-MORN-29'), '2026-11-29');
    assert.equal(map.get('SH-NIGHT-29'), '2026-11-29');

    // Invoice sold at 01:45 AM Cairo on Nov 30 inside Nov 29 night shift
    const postMidnightInv = {
      id: 'INV-AFTER-12',
      shift_id: 'SH-NIGHT-29',
      date_time: '2026-11-29T23:45:00.000Z' // 01:45 AM Cairo Nov 30
    };
    assert.equal(mod.getBusinessDateKey(postMidnightInv, map), '2026-11-29');

    // Invoice sold at 04:30 AM Cairo on Nov 30 (02:30 UTC Nov 30) inside Nov 29 night shift
    const lateNightInv = {
      id: 'INV-LATE-0430',
      shift_id: 'SH-NIGHT-29',
      date_time: '2026-11-30T02:30:00.000Z' // 04:30 AM Cairo Nov 30
    };
    assert.equal(mod.getBusinessDateKey(lateNightInv, map), '2026-11-29');

    // Active open night shift at 2 AM Nov 30 still reports Nov 29 as active business day
    const openNight = { ...nightShift, status: 'OPEN', closed_at: null };
    assert.equal(mod.getActiveBusinessDay(openNight), '2026-11-29');
  });

  await runTest('report-core.cjs attributes closed overnight shift (Nov 29 17:00 -> Nov 30 02:00) 100% to Nov 29', () => {
    const store = {
      pharmacyId: 'PH-TEST',
      name: 'صيدلية الاختبار',
      operations: [
        {
          entityType: 'shift',
          entityId: 'SH-MORN-29',
          action: 'CLOSE',
          data: {
            id: 'SH-MORN-29',
            opened_at: '2026-11-29T08:00:00.000Z', // 10:00 Cairo Nov 29
            closed_at: '2026-11-29T15:00:00.000Z', // 17:00 Cairo Nov 29
            status: 'CLOSED',
            total_sales: 1000,
            cash_sales: 1000
          }
        },
        {
          entityType: 'shift',
          entityId: 'SH-NIGHT-29',
          action: 'CLOSE',
          data: {
            id: 'SH-NIGHT-29',
            opened_at: '2026-11-29T15:00:00.000Z', // 17:00 Cairo Nov 29
            closed_at: '2026-11-30T00:00:00.000Z', // 02:00 Cairo Nov 30
            status: 'CLOSED',
            total_sales: 750,
            cash_sales: 750
          }
        },
        {
          entityType: 'invoice',
          entityId: 'INV-1',
          shiftId: 'SH-MORN-29',
          data: {
            id: 'INV-1',
            shift_id: 'SH-MORN-29',
            date_time: '2026-11-29T10:00:00.000Z',
            total_retail: 1000,
            payment_method: 'كاش'
          }
        },
        {
          entityType: 'invoice',
          entityId: 'INV-2',
          shiftId: 'SH-NIGHT-29',
          data: {
            id: 'INV-2',
            shift_id: 'SH-NIGHT-29',
            date_time: '2026-11-29T23:30:00.000Z', // 01:30 AM Cairo Nov 30!
            total_retail: 750,
            payment_method: 'كاش'
          }
        }
      ],
      snapshot: null
    };

    const nov29 = reportCore.buildDaily(store, '2026-11-29');
    const nov30 = reportCore.buildDaily(store, '2026-11-30');

    assert.equal(nov29.totals.shiftCount, 2, 'Nov 29 must contain BOTH morning and night shifts');
    assert.equal(nov29.totals.salesTotal, 1750, 'Nov 29 total must include full night shift (1000 + 750)');
    assert.equal(nov29.totals.invoiceCount, 2, 'Nov 29 must include post-midnight invoice from night shift');

    assert.equal(nov30.totals.shiftCount, 0, 'Nov 30 must NOT steal Nov 29 night shift');
    assert.equal(nov30.totals.salesTotal, 0, 'Nov 30 must have 0 sales until a Nov 30 shift opens');
    assert.equal(nov30.totals.invoiceCount, 0, 'Nov 30 must have 0 invoices');

    const monthly = reportCore.buildMonthly(store, '2026-11');
    assert.equal(monthly.totals.salesTotal, 1750, 'Monthly total must equal 1750 with zero double-counting');
    assert.equal(monthly.days.length, 1, 'Monthly breakdown should only have Nov 29');
    assert.equal(monthly.days[0].date, '2026-11-29');
  });

  await runTest('report-core.cjs attributes STILL-OPEN overnight shift post-midnight invoices to Nov 29', () => {
    const store = {
      pharmacyId: 'PH-TEST',
      name: 'صيدلية الاختبار',
      operations: [
        {
          entityType: 'shift',
          entityId: 'SH-OPEN-NIGHT',
          action: 'OPEN',
          data: {
            id: 'SH-OPEN-NIGHT',
            opened_at: '2026-11-29T15:00:00.000Z', // 17:00 Cairo Nov 29
            closed_at: null,
            status: 'OPEN',
            total_sales: 0,
            cash_sales: 0
          }
        },
        {
          entityType: 'invoice',
          entityId: 'INV-OPEN-0130',
          shiftId: 'SH-OPEN-NIGHT',
          data: {
            id: 'INV-OPEN-0130',
            shift_id: 'SH-OPEN-NIGHT',
            date_time: '2026-11-30T00:30:00.000Z', // 02:30 AM Cairo Nov 30
            total_retail: 320,
            payment_method: 'كاش'
          }
        }
      ],
      snapshot: null
    };

    const nov29 = reportCore.buildDaily(store, '2026-11-29');
    const nov30 = reportCore.buildDaily(store, '2026-11-30');
    assert.equal(nov29.totals.salesTotal, 320, 'Open night shift post-midnight sale must belong to Nov 29');
    assert.equal(nov30.totals.salesTotal, 0, 'Nov 30 must stay 0 while Nov 29 shift is still open');
  });

  await runTest('ReportsView.jsx uses businessDay helper and loads shift opening dates', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ReportsView.jsx'), 'utf8');
    assert.match(src, /from ['"]\.\.\/utils\/businessDay['"]/);
    assert.match(src, /getShiftsHistory/);
    assert.match(src, /getBusinessDateKey/);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
