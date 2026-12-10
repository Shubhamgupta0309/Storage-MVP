# Storage MVP

A multi-user file storage platform supporting **local filesystem storage (Offline)** and **S3-compatible object storage (Online via Silo)** behind a unified storage abstraction, with JWT + Argon2id authentication, RBAC, AES-256-GCM envelope encryption, lossless gzip compression, rate limiting, visibility policies, file sharing, and application-level file versioning.

Built with React, Vite, Tailwind CSS, Node.js, Express, SQLite (`better-sqlite3`), Multer, Axios, `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, and Docker Compose.

---

## 1. System Architecture

```text
                        React + Vite Frontend (Port 5173)
                                      │
                               Axios (Bearer JWT)
                                      │
                                      ▼
                     Express API Server (Port 5000)
                ┌─────────────────────┴─────────────────────┐
                │  Rate Limiter / CORS / Auth / RBAC        │
                └─────────────────────┬─────────────────────┘
                                      │
                   StorageService & SharingService
         ┌────────────────────────────┼────────────────────────────┐
         │ Upload Pipeline            │ Download Pipeline          │
         │ 1. Size / MIME / Quota     │ 1. Ownership / Share Check │
         │ 2. SHA-256 Checksum        │ 2. Provider Download       │
         │ 3. Optional Gzip           │ 3. AES-256-GCM Decrypt     │
         │ 4. AES-256-GCM Encrypt     │ 4. Decompress (if gzip)    │
         │ 5. Provider Upload         │ 5. SHA-256 Integrity Check │
         └────────────────────────────┼────────────────────────────┘
                                      │
                              StorageProvider
                         ┌────────────┴────────────┐
                         │                         │
                         ▼                         ▼
               LocalStorageProvider        S3StorageProvider
          storage-data/users/user-<id>/   Silo bucket: storage-mvp
                   <file-uuid>          users/user-<id>/<file-uuid>
                         │                         │
                         └────────────┬────────────┘
                                      ▼
                      SQLite Metadata DB (WAL + Foreign Keys)
```

For deep design details (key-management/KMS recommendations, SQLite vs. PostgreSQL scaling analysis, and sequence flows), see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 2. Storage Layouts

### Local Filesystem (`LocalStorageProvider`)
- Root directory: `storage-data/` (configurable via `LOCAL_STORAGE_ROOT`).
- Per-user namespace: `storage-data/users/user-<userId>/<file-uuid>` (opaque UUIDs, never original filenames).
- Writes stream to `storage-data/tmp/<uuid>.part` and finalize atomically via `fs.promises.rename`.
- Strict path-traversal validation blocks `..`, backslashes, null bytes, and escapes outside root.
- Pre-upgrade files in `backend/uploads/` remain readable via `legacy_path_mode = 1`.
- A locked `System Owner` is created only when migrating legacy files without existing users, to preserve their ownership; fresh databases do not create this account.

### S3-Compatible Storage (`S3StorageProvider`)
- Local S3 service: **Silo** (`pgsty/silo`) running in Docker (`http://localhost:9000`, bucket `storage-mvp`).
- Object key layout: `users/user-<userId>/<file-uuid>`.
- Uses `PutObjectCommand` for standard uploads and `@aws-sdk/lib-storage` (`Upload`) when payloads reach the multipart threshold (`10 MB` default, `5 MB` parts).
- Note: Local Silo is a development S3-compatible service, **not** publicly accessible cloud storage.

---

## 3. Database Schema & Relationships

SQLite (`backend/storage.db`) runs with `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, and `busy_timeout = 5000`. Before applying migrations, [backend/db/migrator.js](backend/db/migrator.js) creates a consistent snapshot in `backend/backups/` using `VACUUM INTO`.

| Table | Purpose |
|---|---|
| `roles` | RBAC roles (`admin`, `owner`, `viewer`) |
| `users` | Account credentials (`password_hash`), role FK, `storage_quota_bytes`, `used_storage_bytes`, failed-login lockout fields |
| `files` | Logical file metadata (`user_id`, `original_name`, `storage_key`, `storage_type`, `mime_type`, `size`, `compressed_size`, `checksum`, `visibility`, encryption/compression metadata, `current_version`) |
| `file_versions` | Immutable version history (`file_id` FK `ON DELETE CASCADE`, `version_number`, `storage_key`, `size`, `checksum`, crypto/compression metadata, `created_by`) |
| `file_shares` | User-to-user shares and link shares (`token_hash`, `permission`, optional Argon2id `password_hash`, `max_downloads`, `download_count`, `expires_at`, `revoked_at`) |
| `upload_sessions` | Tracking for standard and resumable/chunked multipart uploads (`idempotency_key`, `s3_upload_id`, `completed_parts_json`, `status`, `expires_at`) |
| `audit_logs` | Security and file activity audit trail (`user_id`, `file_id`, `action`, `status`, `details`) |
| `schema_migrations` | Applied migration versions |

---

## 4. Concurrent Upload Handling

- **Independent streams & UUIDs**: Every upload receives a `crypto.randomUUID()` staging filename and storage key; simultaneous uploads across users never collide.
- **Duplicate submission protection**: Optional `Idempotency-Key` / `x-idempotency-key` header prevents duplicate file creation on retries.
- **Resumable / Chunked Multipart API**: Large files can use `/api/files/multipart/init`, `/api/files/multipart/:uploadId/parts/:partNumber`, `/api/files/multipart/:uploadId/complete`, and `DELETE /api/files/multipart/:uploadId` without forcing chunking on normal uploads.
- **Abandoned upload cleanup**: `cleanupExpiredResources()` runs at backend startup to abort expired multipart sessions and remove stale temporary files.

---

## 5. Security Architecture

### Authentication & RBAC
- Passwords hashed with **Argon2id** (`argon2`).
- Stateless **JWT** tokens verified on every protected request; backend always uses `req.user.id` from the verified token and never trusts frontend-supplied `user_id` or role claims.
- Account lockout after `5` consecutive failed login attempts.

| Operation | Admin | Owner | Shared User | Viewer |
|---|---|---|---|---|
| Upload | Yes | Yes | No | No |
| View | Yes | Yes | Yes (if shared) | Yes (public/shared only) |
| Download | Yes | Yes | Yes (if `download` permission) | Yes (public/shared `download`) |
| Delete | Yes | Yes | No | No |
| Share / Visibility | Yes | Yes | No | No |
| Manage Users | Yes | No | No | No |

### Application-Level Encryption (`AES-256-GCM`)
- Envelope encryption: each file/version generates a random 256-bit Data Encryption Key (DEK) and unique 96-bit IV.
- Ciphertext + 128-bit GCM auth tag are authenticated before plaintext bytes are released on download.
- The DEK is wrapped using the active Key Encryption Key (`ENCRYPTION_MASTER_KEY` + `ENCRYPTION_KEY_ID` in `backend/.env`), keeping keys separate from stored files. Supports retired keys (`ENCRYPTION_RETIRED_KEYS`) for key rotation.

### Lossless Compression (`gzip`)
- Skips already-compressed formats (`.jpg`, `.png`, `.webp`, `.zip`, `.gz`, `.pdf`, `video/*`, `audio/*`).
- Compresses with `zlib` gzip only when savings exceed `5%`; otherwise stores uncompressed data.
- Upload order: `Validation -> Checksum -> Compression -> Encryption -> Storage`.
- Download order: `Storage -> Decryption -> Decompression -> Checksum Verification -> Client`.

### Visibility & File Sharing
- Visibility modes: `private`, `public`, `link-only`.
- Share links use `crypto.randomBytes(32)` tokens; only the **SHA-256 `token_hash`** is stored in SQLite.
- Supports `view` vs `download` permissions, expiration timestamps, revocation, optional password protection, and `max_downloads` limits.

### File Versioning
- Uploading a new version (`POST /api/files/:id/versions`) creates a new UUID object without overwriting previous versions.
- Any previous version can be downloaded or restored (`POST /api/files/:id/versions/:versionNumber/restore`), which creates a new latest version.

### Rate Limiting & Upload Policies
- General API: `100` requests/min/user.
- Upload API: `10` requests/min/user.
- Concurrent uploads: `3` simultaneous uploads/user.
- Max file size: `100 MB` (`MAX_FILE_SIZE_BYTES`), configurable upload timeout (`120000 ms`), blocked executable/active-content MIME/extensions, and per-user storage quota enforcement.
- *Multi-instance note*: Rate limiters and concurrent upload counters are currently process-local (in-memory). Scaling horizontally across multiple backend replicas requires replacing them with a shared store (e.g., Redis) and migrating metadata from SQLite to PostgreSQL.

---

## 6. Environment Configuration

Copy [backend/.env.example](backend/.env.example) to `backend/.env` and configure root `.env` for Docker Compose:

**Root `.env`**
```env
MINIO_ROOT_USER=your_silo_username
MINIO_ROOT_PASSWORD=your_silo_password
```

**Backend `backend/.env`**
```env
MINIO_ROOT_USER=your_silo_username
MINIO_ROOT_PASSWORD=your_silo_password
S3_ENDPOINT=http://localhost:9000
S3_BUCKET=storage-mvp
JWT_SECRET=your_strong_random_jwt_secret
ENCRYPTION_KEY_ID=kek-v1
ENCRYPTION_MASTER_KEY=your_64_hex_char_master_key
```

Never commit `.env` files or encryption keys to GitHub.

---

## 7. Running & Testing

### 1. Start Silo (Object Storage)
```bash
docker compose up -d
```
- S3 API: `http://localhost:9000`
- Silo Web Console: `http://localhost:9001` (ensure bucket `storage-mvp` exists)

### 2. Start Backend
```bash
cd backend
npm install
npm run dev
```
Runs at `http://localhost:5000`.

### 3. Start Frontend
```bash
cd frontend
npm install
npm run dev
```
Runs at `http://localhost:5173`.

### 4. Run Tests & Frontend Checks
```bash
# Backend unit, migration, concurrency, security, sharing, versioning & performance tests
cd backend
npm test

# Frontend lint and production build
cd frontend
npm run lint
npm run build
```

---

## 8. API Summary

- **Auth**: `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/auth/users` (admin), `PATCH /api/auth/users/:id/role` (admin)
- **Files**: `POST /api/files/upload`, `GET /api/files`, `GET /api/files/:id/download`, `DELETE /api/files/:id`, `PATCH /api/files/:id/visibility`
- **Multipart**: `POST /api/files/multipart/init`, `PUT /api/files/multipart/:uploadId/parts/:partNumber`, `POST /api/files/multipart/:uploadId/complete`, `DELETE /api/files/multipart/:uploadId`
- **Versions**: `GET /api/files/:id/versions`, `POST /api/files/:id/versions`, `GET /api/files/:id/versions/:versionNumber/download`, `POST /api/files/:id/versions/:versionNumber/restore`
- **Sharing**: `POST /api/files/:id/shares`, `GET /api/files/:id/shares`, `DELETE /api/files/:id/shares/:shareId`, `GET /api/shares/:token`, `GET|POST /api/shares/:token/download`

---

## 9. Implemented vs. Future Scope

**Implemented:**
- Storage provider abstraction (`LocalStorageProvider`, `S3StorageProvider`, `StorageService`)
- Per-user UUID keys, atomic local writes, S3 `@aws-sdk/lib-storage` multipart uploads, resumable multipart API
- SQLite relational schema with migrations, backups, WAL mode, foreign keys, and audit logs
- Argon2id + JWT auth, RBAC (`admin`, `owner`, `viewer`), account lockout, ownership validation
- AES-256-GCM envelope encryption + key rotation support, lossless gzip compression, SHA-256 integrity checks
- Rate limiting, concurrent upload caps, MIME validation, upload timeouts, storage quotas
- Visibility (`private`, `public`, `link-only`), user/link sharing with expiry/password/download limits/revocation, file versioning & restore
- React UI for auth, profile/quota, upload progress, storage selector, visibility, sharing, and version history

**Planned / Future Scope:**
- Managed KMS / Vault integration for production KEK management
- PostgreSQL & Redis adapters for multi-instance horizontal scaling
- Admin user-management UI view
- Automated live-Silo CI job in Docker environment

---

## 10. Known Limitations

- Silo runs locally via Docker and is not publicly hosted cloud storage.
- Rate limits and concurrent upload tracking use in-memory stores (single-node only).
- SQLite single-writer architecture requires migrating to PostgreSQL if scaling across multiple backend instances.
- Master encryption key (`ENCRYPTION_MASTER_KEY`) is stored in local `backend/.env` for development; production deployments must use an external KMS or secrets manager.
