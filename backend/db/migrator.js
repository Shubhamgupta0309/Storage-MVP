const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const MIGRATIONS = [
  require("../migrations/001_storage_foundation"),
];

/**
 * Create a standalone SQLite backup before running schema migrations.
 * Uses SQLite's VACUUM INTO for a consistent snapshot even when WAL is active.
 */
function backupDatabase(db, dbPath, backupDir) {
  if (!dbPath || dbPath === ":memory:" || !fs.existsSync(dbPath)) {
    return null;
  }

  const stats = fs.statSync(dbPath);
  if (stats.size === 0) {
    return null;
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `storage-${stamp}.db`);
  const escaped = backupPath.replace(/'/g, "''");

  db.exec(`VACUUM INTO '${escaped}';`);
  return backupPath;
}

/**
 * Apply pending numbered migrations inside transactions with pre-migration backup.
 */
function runMigrations(db, { dbPath, backupDir, migrations = MIGRATIONS } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedVersions = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((row) => row.version)
  );

  const pending = migrations
    .slice()
    .sort((a, b) => a.version - b.version)
    .filter((migration) => !appliedVersions.has(migration.version));

  if (pending.length === 0) {
    return { backupPath: null, applied: [] };
  }

  const backupPath = backupDatabase(
    db,
    dbPath,
    backupDir || path.join(__dirname, "..", "backups")
  );

  const applied = [];
  for (const migration of pending) {
    migration.up(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name) VALUES (?, ?)"
    ).run(migration.version, migration.name);
    applied.push(migration.name);
  }

  return { backupPath, applied };
}

/**
 * Open a SQLite connection configured for concurrent WAL reads/writes,
 * enforced foreign keys, and pending schema migrations.
 */
function createDatabase(dbPath, options = {}) {
  if (dbPath && dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  runMigrations(db, {
    dbPath,
    backupDir: options.backupDir,
    migrations: options.migrations,
  });

  return db;
}

module.exports = {
  createDatabase,
  runMigrations,
  backupDatabase,
  MIGRATIONS,
};
