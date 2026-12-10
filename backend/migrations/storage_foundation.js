/**
 * Migration 001: Multi-user storage foundation.
 * Non-destructively migrates any legacy `files` table while preserving existing rows,
 * seeds base RBAC roles, creates relational tables, foreign keys, and indexes.
 */

const FILES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    storage_type TEXT NOT NULL DEFAULT 'offline' CHECK (storage_type IN ('offline', 'online')),
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL,
    compressed_size INTEGER,
    checksum TEXT,
    visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public', 'link-only')),
    encryption_status TEXT NOT NULL DEFAULT 'none' CHECK (encryption_status IN ('none', 'encrypted')),
    encryption_algorithm TEXT,
    encryption_key_id TEXT,
    encryption_iv TEXT,
    encryption_tag TEXT,
    wrapped_dek TEXT,
    compression_status TEXT NOT NULL DEFAULT 'none' CHECK (compression_status IN ('none', 'compressed')),
    compression_algorithm TEXT,
    current_version INTEGER NOT NULL DEFAULT 1,
    legacy_path_mode INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`;

function up(db) {
  db.pragma("foreign_keys = OFF");

  try {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS roles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          description TEXT
        );

        INSERT OR IGNORE INTO roles (name, description) VALUES
          ('admin', 'Full administrative access across users and files'),
          ('owner', 'Standard user who can upload, manage, and share own files'),
          ('viewer', 'Read-only access to public or explicitly shared files');

        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role_id INTEGER NOT NULL REFERENCES roles(id),
          storage_quota_bytes INTEGER NOT NULL DEFAULT 1073741824,
          used_storage_bytes INTEGER NOT NULL DEFAULT 0,
          failed_login_attempts INTEGER NOT NULL DEFAULT 0,
          locked_until DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);

      const ownerRole = db
        .prepare("SELECT id FROM roles WHERE name = 'owner'")
        .get();

      const filesTableInfo = db.prepare("PRAGMA table_info(files)").all();
      const hasLegacyFiles =
        filesTableInfo.length > 0 &&
        filesTableInfo.some((col) => col.name === "filename");
      const legacyFileCount = hasLegacyFiles
        ? db.prepare("SELECT COUNT(*) AS count FROM files").get().count
        : 0;
      const existingUsers = db
        .prepare("SELECT COUNT(*) AS count FROM users")
        .get().count;

      if (existingUsers === 0 && legacyFileCount > 0) {
        db.prepare(`
          INSERT INTO users (id, name, email, password_hash, role_id)
          VALUES (1, 'System Owner', 'system@local.mvp', '!MIGRATED_LOCKED!', ?)
        `).run(ownerRole.id);
      }

      if (filesTableInfo.length === 0) {
        db.exec(FILES_TABLE_SQL);
      } else if (hasLegacyFiles) {
        db.exec(FILES_TABLE_SQL.replace("CREATE TABLE IF NOT EXISTS files", "CREATE TABLE files_new"));

        db.exec(`
          INSERT INTO files_new (
            id,
            user_id,
            original_name,
            storage_key,
            storage_type,
            mime_type,
            size,
            visibility,
            encryption_status,
            compression_status,
            current_version,
            legacy_path_mode,
            created_at,
            updated_at
          )
          SELECT
            id,
            1,
            original_name,
            filename,
            CASE WHEN storage_type IN ('offline', 'online') THEN storage_type ELSE 'offline' END,
            'application/octet-stream',
            size,
            'private',
            'none',
            'none',
            1,
            1,
            created_at,
            created_at
          FROM files;

          DROP TABLE files;
          ALTER TABLE files_new RENAME TO files;
        `);

        db.exec(`
          UPDATE users
          SET used_storage_bytes = COALESCE(
            (SELECT SUM(size) FROM files WHERE files.user_id = users.id),
            0
          )
          WHERE id = 1;
        `);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS file_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
          version_number INTEGER NOT NULL,
          storage_key TEXT NOT NULL UNIQUE,
          storage_type TEXT NOT NULL CHECK (storage_type IN ('offline', 'online')),
          size INTEGER NOT NULL,
          compressed_size INTEGER,
          checksum TEXT,
          encryption_status TEXT NOT NULL DEFAULT 'none' CHECK (encryption_status IN ('none', 'encrypted')),
          encryption_algorithm TEXT,
          encryption_key_id TEXT,
          encryption_iv TEXT,
          encryption_tag TEXT,
          wrapped_dek TEXT,
          compression_status TEXT NOT NULL DEFAULT 'none' CHECK (compression_status IN ('none', 'compressed')),
          compression_algorithm TEXT,
          legacy_path_mode INTEGER NOT NULL DEFAULT 0,
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(file_id, version_number)
        );

        INSERT OR IGNORE INTO file_versions (
          file_id,
          version_number,
          storage_key,
          storage_type,
          size,
          compressed_size,
          checksum,
          encryption_status,
          encryption_algorithm,
          encryption_key_id,
          encryption_iv,
          encryption_tag,
          wrapped_dek,
          compression_status,
          compression_algorithm,
          legacy_path_mode,
          created_by,
          created_at
        )
        SELECT
          id,
          current_version,
          storage_key,
          storage_type,
          size,
          compressed_size,
          checksum,
          encryption_status,
          encryption_algorithm,
          encryption_key_id,
          encryption_iv,
          encryption_tag,
          wrapped_dek,
          compression_status,
          compression_algorithm,
          legacy_path_mode,
          user_id,
          created_at
        FROM files;

        CREATE TABLE IF NOT EXISTS file_shares (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
          shared_with_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT UNIQUE,
          permission TEXT NOT NULL DEFAULT 'view' CHECK (permission IN ('view', 'download')),
          password_hash TEXT,
          max_downloads INTEGER,
          download_count INTEGER NOT NULL DEFAULT 0,
          expires_at DATETIME,
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          revoked_at DATETIME
        );

        CREATE TABLE IF NOT EXISTS upload_sessions (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
          storage_type TEXT NOT NULL CHECK (storage_type IN ('offline', 'online')),
          storage_key TEXT NOT NULL UNIQUE,
          original_name TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
          total_size INTEGER,
          part_size INTEGER,
          s3_upload_id TEXT,
          completed_parts_json TEXT NOT NULL DEFAULT '[]',
          idempotency_key TEXT,
          status TEXT NOT NULL DEFAULT 'initiated' CHECK (status IN ('initiated', 'uploading', 'completed', 'failed', 'aborted', 'expired')),
          expires_at DATETIME NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          file_id INTEGER,
          action TEXT NOT NULL,
          status TEXT NOT NULL,
          details TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_files_user_id ON files(user_id);
        CREATE INDEX IF NOT EXISTS idx_files_visibility ON files(visibility);
        CREATE INDEX IF NOT EXISTS idx_file_versions_file_id ON file_versions(file_id);
        CREATE INDEX IF NOT EXISTS idx_file_shares_file_id ON file_shares(file_id);
        CREATE INDEX IF NOT EXISTS idx_file_shares_token_hash ON file_shares(token_hash);
        CREATE INDEX IF NOT EXISTS idx_file_shares_shared_user ON file_shares(shared_with_user_id);
        CREATE INDEX IF NOT EXISTS idx_upload_sessions_user_status ON upload_sessions(user_id, status);
        CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires ON upload_sessions(expires_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_sessions_idempotency
          ON upload_sessions(user_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL AND status IN ('initiated', 'uploading', 'completed');
        CREATE INDEX IF NOT EXISTS idx_audit_logs_user_created ON audit_logs(user_id, created_at);
      `);
    });

    migrate();
  } finally {
    db.pragma("foreign_keys = ON");
  }

  const fkViolations = db.pragma("foreign_key_check");
  if (fkViolations.length > 0) {
    throw new Error(`Foreign key check failed after migration 001: ${JSON.stringify(fkViolations)}`);
  }
}

module.exports = {
  version: 1,
  name: "001_storage_foundation",
  up,
};
