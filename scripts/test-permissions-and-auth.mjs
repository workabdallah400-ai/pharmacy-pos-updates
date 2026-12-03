/**
 * Tests for RBAC Privilege Escalation, Password Policy, ForcePasswordChange & UI Guards (Problem #6).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canManageUser, hasPermission } from '../src/utils/permissions.js';
import { validatePasswordPolicy, verifyPassword, FORBIDDEN_PASSWORDS } from '../src/utils/password.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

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

await test('Non-owner admin with SQLite is_owner=0 is NOT treated as Owner and cannot bypass checks', () => {
  const nonOwnerAdmin = { id: 2, username: 'admin2', role: 'admin', is_owner: 0 };
  const owner = { id: 1, username: 'owner', role: 'admin', is_owner: 1 };

  // Non-owner admin cannot modify Owner
  const r1 = canManageUser({ actor: nonOwnerAdmin, targetUser: owner, action: 'update', requestedRole: 'cashier', totalAdminsCount: 2 });
  assert.equal(r1.allowed, false);

  // Non-owner admin with custom false canManageUsers shouldn't slip through isActorOwner shortcut
  // Specifically test pharmacist trying to create uppercase 'Admin' (allowlist check)
  const pharmacist = { id: 3, username: 'ph1', role: 'pharmacist', is_owner: 0, permissions: { canManageUsers: true } };
  const r2 = canManageUser({ actor: pharmacist, action: 'create', requestedRole: 'Admin', totalAdminsCount: 1 });
  assert.equal(r2.allowed, false, 'Allowlist must reject non-canonical role "Admin"');

  // Verify permissions.js source does not contain the broken `actor.is_owner !== false` check
  const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'permissions.js'), 'utf8');
  assert.doesNotMatch(src, /actor\.is_owner\s*!==\s*false/, 'Broken SQLite 0 !== false owner check must be removed');
});

await test('Last active admin cannot be disabled or demoted via canManageUser', () => {
  const owner = { id: 1, username: 'owner', role: 'admin', is_owner: 1 };
  const onlyAdmin = { id: 2, username: 'sole_admin', role: 'admin', is_owner: 0 };

  const disableRes = canManageUser({
    actor: owner,
    targetUser: onlyAdmin,
    action: 'update',
    requestedIsActive: false,
    totalAdminsCount: 1
  });
  assert.equal(disableRes.allowed, false, 'Must block disabling the last active admin');

  const demoteRes = canManageUser({
    actor: owner,
    targetUser: onlyAdmin,
    action: 'update',
    requestedRole: 'cashier',
    totalAdminsCount: 1
  });
  assert.equal(demoteRes.allowed, false, 'Must block demoting the last active admin');
});

await test('validatePasswordPolicy rejects FORBIDDEN_PASSWORDS and password matching username', () => {
  for (const bad of FORBIDDEN_PASSWORDS) {
    const res = validatePasswordPolicy(bad, 'someuser');
    assert.equal(res.valid, false, `Forbidden password "${bad}" must be rejected`);
  }
  const sameAsUser = validatePasswordPolicy('Ahmed999', 'ahmed999');
  assert.equal(sameAsUser.valid, false, 'Password identical to username must be rejected');

  const good = validatePasswordPolicy('Pharma@2026', 'ahmed99');
  assert.equal(good.valid, true);
});

await test('canManageCash defaults to false for cashier/pharmacist and true for admin (S5/S6)', async () => {
  const { DEFAULT_ROLE_PERMISSIONS } = await import('../src/utils/permissions.js');
  assert.equal(DEFAULT_ROLE_PERMISSIONS.admin.canManageCash, true, 'admin must have canManageCash=true');
  assert.equal(DEFAULT_ROLE_PERMISSIONS.pharmacist.canManageCash, false, 'pharmacist must have canManageCash=false');
  assert.equal(DEFAULT_ROLE_PERMISSIONS.cashier.canManageCash, false, 'cashier must have canManageCash=false');
  assert.equal(hasPermission({ role: 'cashier', permissions: {} }, 'canManageCash'), false);
  assert.equal(hasPermission({ role: 'pharmacist', permissions: {} }, 'canManageCash'), false);
  assert.equal(hasPermission({ role: 'admin', permissions: {} }, 'canManageCash'), true);
});

await test('verifyPassword rejects tampered PBKDF2 iteration counts (< 10000 or > 2000000)', async () => {
  const tamperedLow = 'pbkdf2_sha256$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  const resLow = await verifyPassword('test', tamperedLow);
  assert.equal(resLow.valid, false);

  const tamperedHigh = 'pbkdf2_sha256$999999999$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  const resHigh = await verifyPassword('test', tamperedHigh);
  assert.equal(resHigh.valid, false);
});

await test('App.jsx wires ForcePasswordChangeScreen and enforces permissions on all restricted tabs', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'App.jsx'), 'utf8');
  assert.match(appSrc, /ForcePasswordChangeScreen/, 'App.jsx must import and render ForcePasswordChangeScreen');
  assert.match(appSrc, /must_change_password/, 'App.jsx must check currentUser.must_change_password');
  assert.match(appSrc, /activeTab === ['"]reports['"] && canViewReports/, 'reports tab must require canViewReports');
  assert.match(appSrc, /activeTab === ['"]products['"] && canManageStock/, 'products tab must require canManageStock');
  assert.match(appSrc, /activeTab === ['"]purchases['"] && canManageStock/, 'purchases tab must require canManageStock');
  assert.match(appSrc, /activeTab === ['"]shifts['"] && canCloseShift/, 'shifts tab must require canCloseShift');
});

await test('POSView gates refund button with canRefund and SettingsView gates audit tab with canViewAuditLog', () => {
  const posSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'POSView.jsx'), 'utf8');
  assert.match(posSrc, /canRefund/, 'POSView must check canRefund permission');

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'SettingsView.jsx'), 'utf8');
  assert.match(settingsSrc, /activeTab === ['"]audit['"] && .*canViewAuditLog/, 'SettingsView audit tab must check canViewAuditLog');
  assert.match(settingsSrc, /تدوير توكن التقارير/, 'SettingsView must include report token rotation button (5.4)');
  assert.match(settingsSrc, /أنا مالك الصيدلية وأريد الترحيل لهذا الجهاز/, 'SettingsView must include foreign-machine restore confirmation (5.1)');
  assert.match(settingsSrc, /نسخة JSON تحفظ بيانات الصيدلية فقط ولا تتضمن المستخدمين ولا الترخيص/, 'SettingsView must include JSON backup scope note (5.3)');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /report:rotate-token[\s\S]*reportServerInfo\(\)[\s\S]*token:\s*nextToken/, 'electron/main.cjs report:rotate-token must return token, lanUrl, and localUrl');
  assert.match(mainSrc, /backup:restore-sqlite[\s\S]*allowForeignMachine/, 'electron/main.cjs backup:restore-sqlite must forward allowForeignMachine');
});

if (!process.exitCode) {
  console.log(`\n🎉 All ${passed} permissions & auth security tests passed!`);
}
