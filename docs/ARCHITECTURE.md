# Technical Architecture Documentation

## 1. Layered Backend Design

```text
HTTP Request
   │
   ├─► CORS + JSON + Optional JWT Decode + API Rate Limiter
   │
   ├─► Route Layer (authRoutes.js, fileRoutes.js, shareRoutes.js)
   │      ├─ Auth Middleware (authenticateRequired / authenticateOptional / requireRole)
   │      ├─ Upload Policy Middleware (uploadLimiter, ConcurrentUploadTracker, uploadTimeout)
   │      └─ Multer Temp Staging (storage-data/tmp/incoming/<uuid>.upload)
   │
   ├─► Service Layer
   │      ├─ AuthService (Argon2id hashing, 5-attempt lockout, JWT verification, RBAC)
   │      ├─ StorageService (validation, quota, SHA-256, compression, encryption, versions, multipart)
   │      ├─ SharingService (visibility, token hashing, share passwords, max-downloads, revocation)
   │      ├─ CompressionService (zlib gzip when savings >= 5%, skips incompressible formats)
   │      └─ EncryptionService (AES-256-GCM envelope encryption & key rotation)
   │
   └─► Provider Layer (StorageProvider interface)
          ├─ LocalStorageProvider (storage-data/users/user-<id>/<uuid>, atomic tmp->rename)
          └─ S3StorageProvider (users/user-<id>/<uuid> in Silo/S3, @aws-sdk/lib-storage Upload)
```

---

## 2. Key Management & Envelope Encryption Model

- **Data Encryption Key (DEK)**: Fresh 256-bit key (`crypto.randomBytes(32)`) per file/version upload, never reused.
- **Cipher & Auth**: `AES-256-GCM` with unique 96-bit IV (`crypto.randomBytes(12)`) and 128-bit GCM authentication tag.
- **Key Encryption Key (KEK)**: Loaded from `ENCRYPTION_MASTER_KEY` (`ENCRYPTION_KEY_ID`) in `backend/.env` (plus `ENCRYPTION_RETIRED_KEYS` JSON map for decrypting older versions after key rotation).
- **Separation of Duties**: Physical files/objects contain only ciphertext. Wrapped DEKs, IVs, tags, and `key_id` live in SQLite metadata. Master KEKs live only in environment/secret storage.
- **Verification Order on Download**: Ciphertext is decrypted and authenticated (GCM tag verified) and SHA-256 checked against the stored original plaintext digest **before** streaming plaintext bytes to the client.
- **Production Recommendation**: Replace `.env` KEK storage with an external KMS (AWS KMS, GCP Cloud KMS, or HashiCorp Vault Transit) so the application server never holds raw KEK material in process memory.

---

## 3. Concurrency & Database Scalability

- **SQLite Configuration**:
  - `PRAGMA journal_mode = WAL` allows concurrent readers without blocking on active writes.
  - `PRAGMA busy_timeout = 5000` avoids spurious `SQLITE_BUSY` errors under bursty metadata transactions.
  - `PRAGMA foreign_keys = ON` guarantees relational integrity across `users`, `files`, `file_versions`, `file_shares`, and `upload_sessions`.
- **Streamed Storage I/O**: File encryption, compression, and disk/S3 transfers happen outside SQLite transactions; SQLite transactions only insert/update small metadata rows.
- **Migration to PostgreSQL**: When deploying multiple stateless backend containers behind a load balancer, replace SQLite with PostgreSQL and replace process-local `express-rate-limit` / `ConcurrentUploadTracker` stores with Redis.
