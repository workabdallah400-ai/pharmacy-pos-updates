/**
 * Test harness that loads the real `src/db/sqliteService.js` inside Node 22+
 * against a fresh, isolated in-memory sql.js database (never touching disk).
 */
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');

let hooksInstalled = false;

function installNodeViteShims() {
  if (hooksInstalled) return;
  hooksInstalled = true;

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('?url')) {
        return {
          url: 'virtual:sql-wasm-url',
          shortCircuit: true
        };
      }
      if (specifier.startsWith('.') && !/\.(js|mjs|cjs|json)$/.test(specifier)) {
        try {
          return nextResolve(`${specifier}.js`, context);
        } catch (_) {}
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'virtual:sql-wasm-url') {
        const wasmPath = path.join(ROOT, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
        return {
          format: 'module',
          source: `export default ${JSON.stringify(wasmPath)};`,
          shortCircuit: true
        };
      }
      return nextLoad(url, context);
    }
  });
}

export async function createFreshSqliteService() {
  installNodeViteShims();

  const SQL = await initSqlJs({
    locateFile: (file) => path.join(ROOT, 'node_modules', 'sql.js', 'dist', file)
  });

  const modUrl = pathToFileURL(path.join(ROOT, 'src', 'db', 'sqliteService.js')).href;
  const { sqliteService } = await import(modUrl);

  // Reset singleton cleanly onto a brand-new in-memory DB without touching disk
  if (sqliteService._saveTimer) {
    clearTimeout(sqliteService._saveTimer);
    sqliteService._saveTimer = null;
  }
  sqliteService.db = new SQL.Database();
  sqliteService.isInitialized = true;
  sqliteService.initPromise = Promise.resolve(sqliteService.db);
  sqliteService._saveSuspended = true;
  sqliteService.createSchema();

  // Attach an active admin actor for service-layer permission checks
  sqliteService.setCurrentUser({
    id: 1,
    username: 'test_admin',
    full_name: 'Test Admin',
    role: 'admin',
    is_owner: 1,
    permissions: {}
  });

  return sqliteService;
}
