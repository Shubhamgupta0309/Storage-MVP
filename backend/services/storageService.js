const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");
const { buildUserStorageKey } = require("../storage/StorageProvider");
const {
  StorageNotFoundError,
  StorageValidationError,
  DuplicateRequestError,
  ForbiddenError,
  IntegrityError,
} = require("../storage/errors");
const { validateUploadFile, enforceStorageQuota } = require("./uploadPolicy");

const PUBLIC_FILE_COLUMNS = `
  id,
  user_id,
  original_name,
  storage_type,
  mime_type,
  size,
  compressed_size,
  checksum,
  visibility,
  encryption_status,
  compression_status,
  compression_algorithm,
  current_version,
  created_at,
  updated_at
`;

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function normalizeStorageType(storageType) {
  const normalized = String(storageType || "offline").trim().toLowerCase();
  if (normalized !== "offline" && normalized !== "online") {
    throw new StorageValidationError("Invalid storage type. Must be 'offline' or 'online'.");
  }
  return normalized;
}

function createAutoCleanupStream(filePath, cleanupPaths = []) {
  const stream = fs.createReadStream(filePath);
  let cleaned = false;
  const cleanupAll = () => {
    if (cleaned) return;
    cleaned = true;
    for (const target of cleanupPaths) {
      fs.promises.rm(target, { force: true }).catch(() => {});
    }
  };
  stream.on("close", cleanupAll);
  stream.on("error", cleanupAll);
  return stream;
}

class StorageService {
  constructor({
    db,
    localProvider,
    s3Provider,
    compressionService = null,
    encryptionService = null,
    sessionTtlMs = 24 * 60 * 60 * 1000,
    maxFileSizeBytes = Number(process.env.MAX_FILE_SIZE_BYTES || 100 * 1024 * 1024),
  }) {
    this.db = db;
    this.providers = {
      offline: localProvider,
      online: s3Provider,
    };
    this.compressionService = compressionService;
    this.encryptionService = encryptionService;
    this.sessionTtlMs = sessionTtlMs;
    this.maxFileSizeBytes = maxFileSizeBytes;
  }

  getProvider(storageType) {
    const normalized = normalizeStorageType(storageType);
    const provider = this.providers[normalized];
    if (!provider) {
      throw new StorageValidationError(`No storage provider registered for '${normalized}'`);
    }
    return { storageType: normalized, provider };
  }

  getIncomingTmpDir() {
    const local = this.providers.offline;
    const dir = path.join(local.tmpDir, "incoming");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getProcessingTmpDir() {
    const local = this.providers.offline;
    const dir = path.join(local.tmpDir, "processing");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  sanitizeFileRecord(fileRow) {
    if (!fileRow) return null;
    return {
      id: fileRow.id,
      user_id: fileRow.user_id,
      original_name: fileRow.original_name,
      storage_type: fileRow.storage_type,
      mime_type: fileRow.mime_type,
      size: fileRow.size,
      compressed_size: fileRow.compressed_size,
      checksum: fileRow.checksum,
      visibility: fileRow.visibility,
      encryption_status: fileRow.encryption_status,
      compression_status: fileRow.compression_status,
      compression_algorithm: fileRow.compression_algorithm,
      current_version: fileRow.current_version,
      created_at: fileRow.created_at,
      updated_at: fileRow.updated_at,
    };
  }

  writeAuditLog({ userId = null, fileId = null, action, status, details = null }) {
    this.db.prepare(`
      INSERT INTO audit_logs (user_id, file_id, action, status, details)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, fileId, action, status, details);
  }

  assertCanAccessFile(file, actor, requiredPermission = "view") {
    if (!actor) {
      if (file.visibility === "public" && requiredPermission !== "delete") {
        return true;
      }
      throw new ForbiddenError("You do not have permission to access this file");
    }

    if (actor.role === "admin") {
      return true;
    }

    if (file.user_id === actor.id) {
      if (actor.role === "viewer" && requiredPermission === "delete") {
        throw new ForbiddenError("Viewers cannot delete files");
      }
      return true;
    }

    if (requiredPermission === "delete" || requiredPermission === "share") {
      throw new ForbiddenError("Only the file owner or an admin can perform this action");
    }

    if (file.visibility === "public") {
      return true;
    }

    const share = this.db.prepare(`
      SELECT * FROM file_shares
      WHERE file_id = ?
        AND shared_with_user_id = ?
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
      ORDER BY id DESC
      LIMIT 1
    `).get(file.id, actor.id);

    if (share) {
      if (requiredPermission === "download" && share.permission !== "download") {
        throw new ForbiddenError("This share grants view-only access, not download");
      }
      return true;
    }

    throw new ForbiddenError("You do not have permission to access this file");
  }

  async processAndStorePayload({
    provider,
    storageKey,
    sourcePath,
    originalName,
    mimeType,
    size,
    sessionToken,
  }) {
    const procDir = this.getProcessingTmpDir();
    const tempArtifacts = [];
    let uploadedToProvider = false;

    try {
      // Pipeline: Validation -> Checksum -> Compression -> Encryption -> Storage
      const checksum = await computeFileSha256(sourcePath);

      let payloadPath = sourcePath;
      let payloadSize = size;
      let compressionStatus = "none";
      let compressionAlgorithm = null;
      let compressedSize = null;

      if (this.compressionService) {
        const compPath = path.join(procDir, `${sessionToken}.gz`);
        tempArtifacts.push(compPath);
        const compResult = await this.compressionService.compressIfBeneficial({
          sourcePath,
          destPath: compPath,
          mimeType,
          originalName,
        });
        if (compResult.compressed) {
          payloadPath = compResult.outputPath;
          payloadSize = compResult.size;
          compressionStatus = "compressed";
          compressionAlgorithm = compResult.algorithm;
          compressedSize = compResult.size;
        }
      }

      let encryptionStatus = "none";
      let encryptionAlgorithm = null;
      let encryptionKeyId = null;
      let encryptionIv = null;
      let encryptionTag = null;
      let wrappedDek = null;

      if (this.encryptionService) {
        const encPath = path.join(procDir, `${sessionToken}.enc`);
        tempArtifacts.push(encPath);
        const encResult = await this.encryptionService.encryptFile({
          sourcePath: payloadPath,
          destPath: encPath,
        });
        payloadPath = encPath;
        payloadSize = encResult.size;
        encryptionStatus = "encrypted";
        encryptionAlgorithm = encResult.algorithm;
        encryptionKeyId = encResult.keyId;
        encryptionIv = encResult.iv;
        encryptionTag = encResult.tag;
        wrappedDek = encResult.wrappedDek;
      }

      await provider.upload({
        key: storageKey,
        sourcePath: payloadPath,
        size: payloadSize,
        contentType: encryptionStatus === "encrypted" ? "application/octet-stream" : mimeType,
      });
      uploadedToProvider = true;

      return {
        checksum,
        compressedSize,
        compressionStatus,
        compressionAlgorithm,
        encryptionStatus,
        encryptionAlgorithm,
        encryptionKeyId,
        encryptionIv,
        encryptionTag,
        wrappedDek,
        cleanupTemp: async () => {
          for (const tempFile of tempArtifacts) {
            await fs.promises.rm(tempFile, { force: true }).catch(() => {});
          }
        },
      };
    } catch (error) {
      if (uploadedToProvider) {
        await provider.delete({ key: storageKey }).catch(() => {});
      }
      for (const tempFile of tempArtifacts) {
        await fs.promises.rm(tempFile, { force: true }).catch(() => {});
      }
      throw error;
    }
  }

  async uploadFile({
    userId,
    sourcePath,
    originalName,
    mimeType = "application/octet-stream",
    size,
    storageType = "offline",
    visibility = "private",
    idempotencyKey = null,
  }) {
    const numericUserId = Number(userId);
    if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
      await fs.promises.rm(sourcePath, { force: true }).catch(() => {});
      throw new StorageValidationError("Valid userId is required");
    }

    const { storageType: normalizedType, provider } = this.getProvider(storageType);
    const normalizedVisibility = String(visibility || "private").trim().toLowerCase();
    if (!["private", "public", "link-only"].includes(normalizedVisibility)) {
      await fs.promises.rm(sourcePath, { force: true }).catch(() => {});
      throw new StorageValidationError("Invalid visibility mode");
    }

    const tempArtifacts = [sourcePath];

    try {
      validateUploadFile({
        originalName,
        mimeType,
        size,
        maxFileSizeBytes: this.maxFileSizeBytes,
      });
      enforceStorageQuota(this.db, numericUserId, size);

      if (idempotencyKey) {
        const existingSession = this.db.prepare(`
          SELECT * FROM upload_sessions
          WHERE user_id = ? AND idempotency_key = ?
            AND status IN ('initiated', 'uploading', 'completed')
          ORDER BY created_at DESC
          LIMIT 1
        `).get(numericUserId, idempotencyKey);

        if (existingSession) {
          if (existingSession.status === "completed" && existingSession.file_id) {
            const existingFile = this.db
              .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
              .get(existingSession.file_id);
            if (existingFile) {
              return { file: existingFile, deduplicated: true };
            }
          }
          throw new DuplicateRequestError();
        }
      }

      const sessionId = crypto.randomUUID();
      const storageKey = buildUserStorageKey(numericUserId);
      const expiresAt = new Date(Date.now() + this.sessionTtlMs).toISOString();

      try {
        this.db.prepare(`
          INSERT INTO upload_sessions (
            id, user_id, storage_type, storage_key, original_name, mime_type,
            total_size, idempotency_key, status, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?)
        `).run(
          sessionId,
          numericUserId,
          normalizedType,
          storageKey,
          originalName,
          mimeType,
          size,
          idempotencyKey || null,
          expiresAt
        );
      } catch (err) {
        if (err.code === "SQLITE_CONSTRAINT_UNIQUE" && idempotencyKey) {
          throw new DuplicateRequestError();
        }
        throw err;
      }

      let processed = null;
      try {
        processed = await this.processAndStorePayload({
          provider,
          storageKey,
          sourcePath,
          originalName,
          mimeType,
          size,
          sessionToken: sessionId,
        });

        const saveMetadata = this.db.transaction(() => {
          const insertFile = this.db.prepare(`
            INSERT INTO files (
              user_id, original_name, storage_key, storage_type, mime_type,
              size, compressed_size, checksum, visibility,
              encryption_status, encryption_algorithm, encryption_key_id,
              encryption_iv, encryption_tag, wrapped_dek,
              compression_status, compression_algorithm,
              current_version, legacy_path_mode
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
          `).run(
            numericUserId,
            originalName,
            storageKey,
            normalizedType,
            mimeType,
            size,
            processed.compressedSize,
            processed.checksum,
            normalizedVisibility,
            processed.encryptionStatus,
            processed.encryptionAlgorithm,
            processed.encryptionKeyId,
            processed.encryptionIv,
            processed.encryptionTag,
            processed.wrappedDek,
            processed.compressionStatus,
            processed.compressionAlgorithm
          );

          const fileId = Number(insertFile.lastInsertRowid);

          this.db.prepare(`
            INSERT INTO file_versions (
              file_id, version_number, storage_key, storage_type, size,
              compressed_size, checksum,
              encryption_status, encryption_algorithm, encryption_key_id,
              encryption_iv, encryption_tag, wrapped_dek,
              compression_status, compression_algorithm,
              legacy_path_mode, created_by
            ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          `).run(
            fileId,
            storageKey,
            normalizedType,
            size,
            processed.compressedSize,
            processed.checksum,
            processed.encryptionStatus,
            processed.encryptionAlgorithm,
            processed.encryptionKeyId,
            processed.encryptionIv,
            processed.encryptionTag,
            processed.wrappedDek,
            processed.compressionStatus,
            processed.compressionAlgorithm,
            numericUserId
          );

          this.db.prepare(`
            UPDATE users
            SET used_storage_bytes = used_storage_bytes + ?
            WHERE id = ?
          `).run(size, numericUserId);

          this.db.prepare(`
            UPDATE upload_sessions
            SET file_id = ?, status = 'completed', updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(fileId, sessionId);

          this.writeAuditLog({
            userId: numericUserId,
            fileId,
            action: "UPLOAD",
            status: "SUCCESS",
            details: JSON.stringify({
              storage_type: normalizedType,
              size,
              encrypted: processed.encryptionStatus,
              compressed: processed.compressionStatus,
            }),
          });

          return this.db
            .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
            .get(fileId);
        });

        const fileRecord = saveMetadata();
        return { file: fileRecord, deduplicated: false };
      } catch (error) {
        this.db.prepare(`
          UPDATE upload_sessions
          SET status = 'failed', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(sessionId);

        if (processed) {
          await provider.delete({ key: storageKey }).catch(() => {});
        }

        this.writeAuditLog({
          userId: numericUserId,
          action: "UPLOAD",
          status: "FAILED",
          details: error.message,
        });
        throw error;
      } finally {
        if (processed) {
          await processed.cleanupTemp();
        }
      }
    } finally {
      for (const tempFile of tempArtifacts) {
        if (tempFile) {
          await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        }
      }
    }
  }

  listFiles({ actor = null } = {}) {
    if (!actor) {
      return this.db.prepare(`
        SELECT ${PUBLIC_FILE_COLUMNS}
        FROM files
        WHERE visibility = 'public'
        ORDER BY id DESC
      `).all();
    }

    if (actor.role === "admin") {
      return this.db.prepare(`
        SELECT ${PUBLIC_FILE_COLUMNS}
        FROM files
        ORDER BY id DESC
      `).all();
    }

    if (actor.role === "viewer") {
      return this.db.prepare(`
        SELECT DISTINCT f.id, f.user_id, f.original_name, f.storage_type, f.mime_type,
          f.size, f.compressed_size, f.checksum, f.visibility,
          f.encryption_status, f.compression_status, f.compression_algorithm,
          f.current_version, f.created_at, f.updated_at
        FROM files f
        LEFT JOIN file_shares s
          ON s.file_id = f.id
         AND s.shared_with_user_id = ?
         AND s.revoked_at IS NULL
         AND (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP)
        WHERE f.visibility = 'public' OR s.id IS NOT NULL
        ORDER BY f.id DESC
      `).all(actor.id);
    }

    return this.db.prepare(`
      SELECT DISTINCT f.id, f.user_id, f.original_name, f.storage_type, f.mime_type,
        f.size, f.compressed_size, f.checksum, f.visibility,
        f.encryption_status, f.compression_status, f.compression_algorithm,
        f.current_version, f.created_at, f.updated_at
      FROM files f
      LEFT JOIN file_shares s
        ON s.file_id = f.id
       AND s.shared_with_user_id = ?
       AND s.revoked_at IS NULL
       AND (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP)
      WHERE f.user_id = ? OR s.id IS NOT NULL
      ORDER BY f.id DESC
    `).all(actor.id, actor.id);
  }

  async resolveAndPrepareDownload(record, { actorUserId = null } = {}) {
    const { provider } = this.getProvider(record.storage_type);
    const result = await provider.download({
      key: record.storage_key,
      legacyPathMode: Boolean(record.legacy_path_mode),
    });

    const needsPipeline =
      record.encryption_status === "encrypted" ||
      record.compression_status === "compressed";

    if (!needsPipeline) {
      this.writeAuditLog({
        userId: actorUserId ?? record.user_id,
        fileId: record.file_id ?? record.id,
        action: "DOWNLOAD",
        status: "SUCCESS",
      });

      return {
        stream: result.stream,
        size: result.size ?? record.size,
        contentType: result.contentType || record.mime_type || "application/octet-stream",
      };
    }

    // Pipeline: Storage -> Decryption -> Decompression -> Integrity Verification -> User
    const procDir = this.getProcessingTmpDir();
    const token = crypto.randomUUID();
    const rawPath = path.join(procDir, `dl-${token}.raw`);
    const decPath = path.join(procDir, `dl-${token}.dec`);
    const plainPath = path.join(procDir, `dl-${token}.plain`);
    const allTemps = [rawPath, decPath, plainPath];

    try {
      await pipeline(result.stream, fs.createWriteStream(rawPath));
      let currentPath = rawPath;

      if (record.encryption_status === "encrypted") {
        if (!this.encryptionService) {
          throw new IntegrityError("Encryption service is not configured to decrypt this file");
        }
        await this.encryptionService.decryptFile({
          sourcePath: currentPath,
          destPath: decPath,
          keyId: record.encryption_key_id,
          iv: record.encryption_iv,
          tag: record.encryption_tag,
          wrappedDek: record.wrapped_dek,
        });
        currentPath = decPath;
      }

      if (record.compression_status === "compressed") {
        if (!this.compressionService) {
          throw new IntegrityError("Compression service is not configured to decompress this file");
        }
        await this.compressionService.decompressFile({
          sourcePath: currentPath,
          destPath: plainPath,
          algorithm: record.compression_algorithm,
        });
        currentPath = plainPath;
      }

      if (record.checksum) {
        const actualChecksum = await computeFileSha256(currentPath);
        if (actualChecksum !== record.checksum) {
          throw new IntegrityError("Decrypted file checksum does not match stored SHA-256 digest");
        }
      }

      const finalStats = await fs.promises.stat(currentPath);
      // Remove intermediate files not being streamed
      for (const temp of allTemps) {
        if (temp !== currentPath) {
          await fs.promises.rm(temp, { force: true }).catch(() => {});
        }
      }

      this.writeAuditLog({
        userId: actorUserId ?? record.user_id,
        fileId: record.file_id ?? record.id,
        action: "DOWNLOAD",
        status: "SUCCESS",
      });

      return {
        stream: createAutoCleanupStream(currentPath, [currentPath]),
        size: finalStats.size,
        contentType: record.mime_type || "application/octet-stream",
      };
    } catch (error) {
      for (const temp of allTemps) {
        await fs.promises.rm(temp, { force: true }).catch(() => {});
      }
      this.writeAuditLog({
        userId: actorUserId ?? record.user_id,
        fileId: record.file_id ?? record.id,
        action: "DOWNLOAD",
        status: "FAILED",
        details: error.message,
      });
      throw error;
    }
  }

  async downloadFile({ fileId, actor = null }) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(fileId);

    if (!file) {
      throw new StorageNotFoundError("File not found in database");
    }

    this.assertCanAccessFile(file, actor, "download");
    const prepared = await this.resolveAndPrepareDownload(file, {
      actorUserId: actor?.id ?? null,
    });

    return {
      file: this.sanitizeFileRecord(file),
      ...prepared,
    };
  }

  async deleteFile({ fileId, actor = null }) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(fileId);

    if (!file) {
      throw new StorageNotFoundError("File not found");
    }

    if (actor) {
      this.assertCanAccessFile(file, actor, "delete");
    }

    const versions = this.db
      .prepare("SELECT storage_key, storage_type, legacy_path_mode, size FROM file_versions WHERE file_id = ?")
      .all(file.id);

    const targets = versions.length > 0
      ? versions
      : [{
          storage_key: file.storage_key,
          storage_type: file.storage_type,
          legacy_path_mode: file.legacy_path_mode,
          size: file.size,
        }];

    for (const target of targets) {
      const { provider } = this.getProvider(target.storage_type);
      await provider.delete({
        key: target.storage_key,
        legacyPathMode: Boolean(target.legacy_path_mode),
      });
    }

    const totalSizeToReclaim = versions.length > 0
      ? versions.reduce((sum, v) => sum + (v.size || 0), 0)
      : file.size;

    const deleteMetadata = this.db.transaction(() => {
      this.db.prepare("DELETE FROM files WHERE id = ?").run(file.id);
      this.db.prepare(`
        UPDATE users
        SET used_storage_bytes = MAX(0, used_storage_bytes - ?)
        WHERE id = ?
      `).run(totalSizeToReclaim, file.user_id);

      this.writeAuditLog({
        userId: actor?.id ?? file.user_id,
        fileId: file.id,
        action: "DELETE",
        status: "SUCCESS",
      });
    });

    deleteMetadata();
    return { deletedId: file.id };
  }

  // --- Application-Level File Versioning ---

  async uploadNewVersion({
    fileId,
    actor,
    sourcePath,
    originalName,
    mimeType = "application/octet-stream",
    size,
    storageType = null,
  }) {
    const tempArtifacts = [sourcePath];

    try {
      const file = this.db
        .prepare("SELECT * FROM files WHERE id = ?")
        .get(Number(fileId));

      if (!file) {
        throw new StorageNotFoundError("File not found");
      }
      this.assertCanAccessFile(file, actor, "delete");

      validateUploadFile({
        originalName: originalName || file.original_name,
        mimeType,
        size,
        maxFileSizeBytes: this.maxFileSizeBytes,
      });
      enforceStorageQuota(this.db, file.user_id, size);

      const effectiveStorageType = storageType || file.storage_type;
      const { storageType: normalizedType, provider } = this.getProvider(effectiveStorageType);
      const newStorageKey = buildUserStorageKey(file.user_id);
      const sessionToken = crypto.randomUUID();

      let processed = null;
      try {
        processed = await this.processAndStorePayload({
          provider,
          storageKey: newStorageKey,
          sourcePath,
          originalName: originalName || file.original_name,
          mimeType,
          size,
          sessionToken,
        });

        const saveVersion = this.db.transaction(() => {
          const maxRow = this.db
            .prepare("SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM file_versions WHERE file_id = ?")
            .get(file.id);
          const nextVersion = maxRow.max_ver + 1;

          this.db.prepare(`
            INSERT INTO file_versions (
              file_id, version_number, storage_key, storage_type, size,
              compressed_size, checksum,
              encryption_status, encryption_algorithm, encryption_key_id,
              encryption_iv, encryption_tag, wrapped_dek,
              compression_status, compression_algorithm,
              legacy_path_mode, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          `).run(
            file.id,
            nextVersion,
            newStorageKey,
            normalizedType,
            size,
            processed.compressedSize,
            processed.checksum,
            processed.encryptionStatus,
            processed.encryptionAlgorithm,
            processed.encryptionKeyId,
            processed.encryptionIv,
            processed.encryptionTag,
            processed.wrappedDek,
            processed.compressionStatus,
            processed.compressionAlgorithm,
            actor.id
          );

          this.db.prepare(`
            UPDATE files
            SET original_name = ?,
                storage_key = ?,
                storage_type = ?,
                mime_type = ?,
                size = ?,
                compressed_size = ?,
                checksum = ?,
                encryption_status = ?,
                encryption_algorithm = ?,
                encryption_key_id = ?,
                encryption_iv = ?,
                encryption_tag = ?,
                wrapped_dek = ?,
                compression_status = ?,
                compression_algorithm = ?,
                current_version = ?,
                legacy_path_mode = 0,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(
            originalName || file.original_name,
            newStorageKey,
            normalizedType,
            mimeType,
            size,
            processed.compressedSize,
            processed.checksum,
            processed.encryptionStatus,
            processed.encryptionAlgorithm,
            processed.encryptionKeyId,
            processed.encryptionIv,
            processed.encryptionTag,
            processed.wrappedDek,
            processed.compressionStatus,
            processed.compressionAlgorithm,
            nextVersion,
            file.id
          );

          this.db.prepare(`
            UPDATE users
            SET used_storage_bytes = used_storage_bytes + ?
            WHERE id = ?
          `).run(size, file.user_id);

          this.writeAuditLog({
            userId: actor.id,
            fileId: file.id,
            action: "VERSION_UPLOAD",
            status: "SUCCESS",
            details: JSON.stringify({ version_number: nextVersion, size }),
          });

          const updatedFile = this.db
            .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
            .get(file.id);
          const versionRecord = this.db
            .prepare(`
              SELECT id, file_id, version_number, storage_type, size, compressed_size,
                     checksum, encryption_status, compression_status, compression_algorithm,
                     created_by, created_at
              FROM file_versions
              WHERE file_id = ? AND version_number = ?
            `)
            .get(file.id, nextVersion);

          return { file: updatedFile, version: versionRecord };
        });

        return saveVersion();
      } catch (error) {
        if (processed) {
          await provider.delete({ key: newStorageKey }).catch(() => {});
        }
        throw error;
      } finally {
        if (processed) {
          await processed.cleanupTemp();
        }
      }
    } finally {
      for (const tempFile of tempArtifacts) {
        if (tempFile) {
          await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        }
      }
    }
  }

  listVersions({ fileId, actor }) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(Number(fileId));

    if (!file) {
      throw new StorageNotFoundError("File not found");
    }
    this.assertCanAccessFile(file, actor, "view");

    return this.db.prepare(`
      SELECT id, file_id, version_number, storage_type, size, compressed_size,
             checksum, encryption_status, compression_status, compression_algorithm,
             created_by, created_at
      FROM file_versions
      WHERE file_id = ?
      ORDER BY version_number DESC
    `).all(file.id);
  }

  async downloadVersion({ fileId, versionNumber, actor = null }) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(Number(fileId));

    if (!file) {
      throw new StorageNotFoundError("File not found");
    }
    this.assertCanAccessFile(file, actor, "download");

    const version = this.db
      .prepare("SELECT * FROM file_versions WHERE file_id = ? AND version_number = ?")
      .get(file.id, Number(versionNumber));

    if (!version) {
      throw new StorageNotFoundError(`Version ${versionNumber} not found`);
    }

    const prepared = await this.resolveAndPrepareDownload(
      {
        ...version,
        user_id: file.user_id,
        mime_type: file.mime_type,
      },
      { actorUserId: actor?.id ?? null }
    );

    return {
      file: this.sanitizeFileRecord(file),
      versionNumber: version.version_number,
      ...prepared,
    };
  }

  async restoreVersion({ fileId, versionNumber, actor }) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(Number(fileId));

    if (!file) {
      throw new StorageNotFoundError("File not found");
    }
    this.assertCanAccessFile(file, actor, "delete");

    const targetVersion = this.db
      .prepare("SELECT * FROM file_versions WHERE file_id = ? AND version_number = ?")
      .get(file.id, Number(versionNumber));

    if (!targetVersion) {
      throw new StorageNotFoundError(`Version ${versionNumber} not found`);
    }

    enforceStorageQuota(this.db, file.user_id, targetVersion.size);

    const { provider } = this.getProvider(targetVersion.storage_type);
    const newStorageKey = buildUserStorageKey(file.user_id);
    const tempCopyPath = path.join(this.getProcessingTmpDir(), `restore-${crypto.randomUUID()}.bin`);

    let uploadedCopy = false;
    try {
      const sourceDownload = await provider.download({
        key: targetVersion.storage_key,
        legacyPathMode: Boolean(targetVersion.legacy_path_mode),
      });
      await pipeline(sourceDownload.stream, fs.createWriteStream(tempCopyPath));
      const copyStats = await fs.promises.stat(tempCopyPath);

      await provider.upload({
        key: newStorageKey,
        sourcePath: tempCopyPath,
        size: copyStats.size,
        contentType:
          targetVersion.encryption_status === "encrypted"
            ? "application/octet-stream"
            : file.mime_type,
      });
      uploadedCopy = true;

      const saveRestored = this.db.transaction(() => {
        const maxRow = this.db
          .prepare("SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM file_versions WHERE file_id = ?")
          .get(file.id);
        const nextVersion = maxRow.max_ver + 1;

        this.db.prepare(`
          INSERT INTO file_versions (
            file_id, version_number, storage_key, storage_type, size,
            compressed_size, checksum,
            encryption_status, encryption_algorithm, encryption_key_id,
            encryption_iv, encryption_tag, wrapped_dek,
            compression_status, compression_algorithm,
            legacy_path_mode, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `).run(
          file.id,
          nextVersion,
          newStorageKey,
          targetVersion.storage_type,
          targetVersion.size,
          targetVersion.compressed_size,
          targetVersion.checksum,
          targetVersion.encryption_status,
          targetVersion.encryption_algorithm,
          targetVersion.encryption_key_id,
          targetVersion.encryption_iv,
          targetVersion.encryption_tag,
          targetVersion.wrapped_dek,
          targetVersion.compression_status,
          targetVersion.compression_algorithm,
          actor.id
        );

        this.db.prepare(`
          UPDATE files
          SET storage_key = ?,
              storage_type = ?,
              size = ?,
              compressed_size = ?,
              checksum = ?,
              encryption_status = ?,
              encryption_algorithm = ?,
              encryption_key_id = ?,
              encryption_iv = ?,
              encryption_tag = ?,
              wrapped_dek = ?,
              compression_status = ?,
              compression_algorithm = ?,
              current_version = ?,
              legacy_path_mode = 0,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          newStorageKey,
          targetVersion.storage_type,
          targetVersion.size,
          targetVersion.compressed_size,
          targetVersion.checksum,
          targetVersion.encryption_status,
          targetVersion.encryption_algorithm,
          targetVersion.encryption_key_id,
          targetVersion.encryption_iv,
          targetVersion.encryption_tag,
          targetVersion.wrapped_dek,
          targetVersion.compression_status,
          targetVersion.compression_algorithm,
          nextVersion,
          file.id
        );

        this.db.prepare(`
          UPDATE users
          SET used_storage_bytes = used_storage_bytes + ?
          WHERE id = ?
        `).run(targetVersion.size, file.user_id);

        this.writeAuditLog({
          userId: actor.id,
          fileId: file.id,
          action: "VERSION_RESTORE",
          status: "SUCCESS",
          details: JSON.stringify({
            restored_from_version: targetVersion.version_number,
            new_version: nextVersion,
          }),
        });

        return {
          file: this.db
            .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
            .get(file.id),
          restoredVersion: nextVersion,
        };
      });

      return saveRestored();
    } catch (error) {
      if (uploadedCopy) {
        await provider.delete({ key: newStorageKey }).catch(() => {});
      }
      throw error;
    } finally {
      await fs.promises.rm(tempCopyPath, { force: true }).catch(() => {});
    }
  }

  // --- Resumable / Chunked Multipart Uploads (for large files) ---

  async initMultipartUpload({
    userId,
    originalName,
    mimeType = "application/octet-stream",
    totalSize = null,
    partSize = 5 * 1024 * 1024,
    storageType = "offline",
    idempotencyKey = null,
  }) {
    const numericUserId = Number(userId);
    if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
      throw new StorageValidationError("Valid userId is required");
    }

    validateUploadFile({
      originalName,
      mimeType,
      size: totalSize ?? 0,
      maxFileSizeBytes: this.maxFileSizeBytes,
    });
    if (totalSize != null) {
      enforceStorageQuota(this.db, numericUserId, totalSize);
    }

    const { storageType: normalizedType, provider } = this.getProvider(storageType);

    if (idempotencyKey) {
      const existing = this.db.prepare(`
        SELECT * FROM upload_sessions
        WHERE user_id = ? AND idempotency_key = ?
          AND status IN ('initiated', 'uploading', 'completed')
        LIMIT 1
      `).get(numericUserId, idempotencyKey);
      if (existing) {
        if (existing.status === "completed" && existing.file_id) {
          const existingFile = this.db
            .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
            .get(existing.file_id);
          return { session: existing, file: existingFile, deduplicated: true };
        }
        return { session: existing, deduplicated: true };
      }
    }

    const uploadId = crypto.randomUUID();
    const storageKey = buildUserStorageKey(numericUserId);
    const expiresAt = new Date(Date.now() + this.sessionTtlMs).toISOString();

    const initResult = await provider.initMultipart({
      uploadId,
      key: storageKey,
      contentType: mimeType,
    });

    this.db.prepare(`
      INSERT INTO upload_sessions (
        id, user_id, storage_type, storage_key, original_name, mime_type,
        total_size, part_size, s3_upload_id, completed_parts_json, idempotency_key,
        status, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 'initiated', ?)
    `).run(
      uploadId,
      numericUserId,
      normalizedType,
      storageKey,
      originalName,
      mimeType,
      totalSize,
      partSize,
      normalizedType === "online" ? initResult.uploadId : null,
      idempotencyKey || null,
      expiresAt
    );

    const session = this.db
      .prepare("SELECT * FROM upload_sessions WHERE id = ?")
      .get(uploadId);

    return { session, deduplicated: false };
  }

  async uploadMultipartPart({ uploadId, userId = null, partNumber, body, contentLength }) {
    const session = this.db
      .prepare("SELECT * FROM upload_sessions WHERE id = ?")
      .get(uploadId);

    if (!session) {
      throw new StorageNotFoundError("Upload session not found");
    }
    if (userId != null && session.user_id !== Number(userId)) {
      throw new ForbiddenError("Upload session does not belong to user");
    }
    if (!["initiated", "uploading"].includes(session.status)) {
      throw new StorageValidationError(`Cannot upload part for session in '${session.status}' state`);
    }

    const { storageType, provider } = this.getProvider(session.storage_type);
    const partResult = await provider.uploadPart({
      uploadId: storageType === "online" ? session.s3_upload_id : session.id,
      key: session.storage_key,
      partNumber,
      body,
      contentLength,
    });

    const updateParts = this.db.transaction(() => {
      const latest = this.db
        .prepare("SELECT completed_parts_json FROM upload_sessions WHERE id = ?")
        .get(uploadId);
      const parts = JSON.parse(latest.completed_parts_json || "[]")
        .filter((p) => p.partNumber !== partResult.partNumber);
      parts.push(partResult);
      parts.sort((a, b) => a.partNumber - b.partNumber);

      this.db.prepare(`
        UPDATE upload_sessions
        SET completed_parts_json = ?, status = 'uploading', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(JSON.stringify(parts), uploadId);
      return parts;
    });

    const completedParts = updateParts();
    return { uploadId, part: partResult, completedParts };
  }

  async completeMultipartUpload({ uploadId, userId }) {
    const session = this.db
      .prepare("SELECT * FROM upload_sessions WHERE id = ?")
      .get(uploadId);

    if (!session) {
      throw new StorageNotFoundError("Upload session not found");
    }
    if (userId != null && session.user_id !== Number(userId)) {
      throw new ForbiddenError("Upload session does not belong to user");
    }
    if (session.status === "completed" && session.file_id) {
      const existingFile = this.db
        .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
        .get(session.file_id);
      return { file: existingFile, deduplicated: true };
    }
    if (!["initiated", "uploading"].includes(session.status)) {
      throw new StorageValidationError(`Cannot complete session in '${session.status}' state`);
    }

    const parts = JSON.parse(session.completed_parts_json || "[]");
    if (parts.length === 0) {
      throw new StorageValidationError("Cannot complete multipart upload with zero parts");
    }

    const { storageType, provider } = this.getProvider(session.storage_type);
    await provider.completeMultipart({
      uploadId: storageType === "online" ? session.s3_upload_id : session.id,
      key: session.storage_key,
      parts,
    });

    const meta = await provider.getMetadata({ key: session.storage_key });
    const finalSize = meta.size ?? session.total_size ?? parts.reduce((acc, p) => acc + (p.size || 0), 0);

    enforceStorageQuota(this.db, session.user_id, finalSize);

    const finalize = this.db.transaction(() => {
      const insertFile = this.db.prepare(`
        INSERT INTO files (
          user_id, original_name, storage_key, storage_type, mime_type,
          size, visibility, encryption_status, compression_status,
          current_version, legacy_path_mode
        ) VALUES (?, ?, ?, ?, ?, ?, 'private', 'none', 'none', 1, 0)
      `).run(
        session.user_id,
        session.original_name,
        session.storage_key,
        session.storage_type,
        session.mime_type,
        finalSize
      );

      const fileId = Number(insertFile.lastInsertRowid);

      this.db.prepare(`
        INSERT INTO file_versions (
          file_id, version_number, storage_key, storage_type, size,
          encryption_status, compression_status, legacy_path_mode, created_by
        ) VALUES (?, 1, ?, ?, ?, 'none', 'none', 0, ?)
      `).run(fileId, session.storage_key, session.storage_type, finalSize, session.user_id);

      this.db.prepare(`
        UPDATE users
        SET used_storage_bytes = used_storage_bytes + ?
        WHERE id = ?
      `).run(finalSize, session.user_id);

      this.db.prepare(`
        UPDATE upload_sessions
        SET file_id = ?, status = 'completed', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(fileId, uploadId);

      this.writeAuditLog({
        userId: session.user_id,
        fileId,
        action: "MULTIPART_UPLOAD",
        status: "SUCCESS",
        details: JSON.stringify({ parts: parts.length, size: finalSize }),
      });

      return this.db
        .prepare(`SELECT ${PUBLIC_FILE_COLUMNS} FROM files WHERE id = ?`)
        .get(fileId);
    });

    const file = finalize();
    return { file, deduplicated: false };
  }

  async abortMultipartUpload({ uploadId, userId = null }) {
    const session = this.db
      .prepare("SELECT * FROM upload_sessions WHERE id = ?")
      .get(uploadId);

    if (!session) {
      throw new StorageNotFoundError("Upload session not found");
    }
    if (userId != null && session.user_id !== Number(userId)) {
      throw new ForbiddenError("Upload session does not belong to user");
    }

    if (["initiated", "uploading"].includes(session.status)) {
      const { storageType, provider } = this.getProvider(session.storage_type);
      await provider.abortMultipart({
        uploadId: storageType === "online" ? session.s3_upload_id : session.id,
        key: session.storage_key,
      }).catch(() => {});

      this.db.prepare(`
        UPDATE upload_sessions
        SET status = 'aborted', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(uploadId);
    }

    return { uploadId, status: "aborted" };
  }

  async cleanupExpiredResources({ tempMaxAgeMs = 60 * 60 * 1000 } = {}) {
    const nowIso = new Date().toISOString();
    const expiredSessions = this.db.prepare(`
      SELECT * FROM upload_sessions
      WHERE status IN ('initiated', 'uploading') AND expires_at <= ?
    `).all(nowIso);

    let cleanedSessions = 0;
    for (const session of expiredSessions) {
      const { storageType, provider } = this.getProvider(session.storage_type);
      await provider.abortMultipart({
        uploadId: storageType === "online" ? session.s3_upload_id : session.id,
        key: session.storage_key,
      }).catch(() => {});

      this.db.prepare(`
        UPDATE upload_sessions
        SET status = 'expired', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(session.id);
      cleanedSessions += 1;
    }

    let cleanedTempFiles = 0;
    for (const dir of [this.getIncomingTmpDir(), this.getProcessingTmpDir()]) {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      const cutoff = Date.now() - tempMaxAgeMs;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(dir, entry.name);
        const stats = await fs.promises.stat(fullPath).catch(() => null);
        if (stats && stats.mtimeMs < cutoff) {
          await fs.promises.rm(fullPath, { force: true }).catch(() => {});
          cleanedTempFiles += 1;
        }
      }
    }

    return { cleanedSessions, cleanedTempFiles };
  }
}

module.exports = {
  StorageService,
  computeFileSha256,
  normalizeStorageType,
  PUBLIC_FILE_COLUMNS,
  createAutoCleanupStream,
};
