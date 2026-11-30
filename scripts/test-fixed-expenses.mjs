import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  await runTest('sqliteService manages fixed_expenses (add, list by month, delete) with validation', async () => {
    const svc = await createFreshSqliteService();
    assert.equal(typeof svc.addFixedExpense, 'function', 'addFixedExpense must exist');
    assert.equal(typeof svc.getFixedExpenses, 'function', 'getFixedExpenses must exist');
    assert.equal(typeof svc.deleteFixedExpense, 'function', 'deleteFixedExpense must exist');

    // Reject invalid amount
    await assert.rejects(
      () => svc.addFixedExpense({ category: 'إيجار', title: 'إيجار المحل', amount: -500, expense_month: '2026-11' }),
      /أكبر من صفر/
    );

    const rent = await svc.addFixedExpense({
      category: 'إيجار',
      title: 'إيجار الصيدلية',
      amount: 8000,
      expense_month: '2026-11',
      notes: 'شهر نوفمبر'
    });
    const salaries = await svc.addFixedExpense({
      category: 'رواتب',
      title: 'رواتب الصيادلة',
      amount: 12000,
      expense_month: '2026-11'
    });
    await svc.addFixedExpense({
      category: 'كهرباء',
      title: 'فاتورة كهرباء أكتوبر',
      amount: 1500,
      expense_month: '2026-10'
    });

    assert.ok(rent && rent.id);
    const nov = await svc.getFixedExpenses('2026-11');
    assert.equal(nov.length, 2);
    const novTotal = nov.reduce((s, r) => s + Number(r.amount || 0), 0);
    assert.equal(novTotal, 20000);

    await svc.deleteFixedExpense(salaries.id);
    const novAfter = await svc.getFixedExpenses('2026-11');
    assert.equal(novAfter.length, 1);
    assert.equal(novAfter[0].id, rent.id);
  });

  await runTest('ReportsView.jsx integrates fixed_expenses management and true net profit calculation', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ReportsView.jsx'), 'utf8');
    assert.match(src, /getFixedExpenses/, 'ReportsView must load fixed expenses');
    assert.match(src, /addFixedExpense/, 'ReportsView must allow adding fixed expenses');
    assert.match(src, /deleteFixedExpense/, 'ReportsView must allow deleting fixed expenses');
    assert.match(src, /صافي الربح الحقيقي/, 'ReportsView must display true net profit after fixed expenses');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
