const crypto = require("crypto");
const argon2 = require("argon2");
const {
  AuthenticationError,
  ForbiddenError,
  StorageNotFoundError,
  StorageValidationError,
} = require("../storage/errors");

function hashShareToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

class SharingService {
  constructor({ db, storageService }) {
    this.db = db;
    this.storageService = storageService;
  }

  getFileOrThrow(fileId) {
    const file = this.db
      .prepare("SELECT * FROM files WHERE id = ?")
      .get(Number(fileId));
    if (!file) {
      throw new StorageNotFoundError("File not found");
    }
    return file;
  }

  assertOwnerOrAdmin(file, actor) {
    if (!actor) {
      throw new AuthenticationError("Authentication required");
    }
    if (actor.role !== "admin" && file.user_id !== actor.id) {
      throw new ForbiddenError("Only the file owner or an admin can manage sharing or visibility");
    }
  }

  updateVisibility({ fileId, actor, visibility }) {
    const normalized = String(visibility || "").trim().toLowerCase();
    if (!["private", "public", "link-only"].includes(normalized)) {
      throw new StorageValidationError("Visibility must be 'private', 'public', or 'link-only'");
    }

    const file = this.getFileOrThrow(fileId);
    this.assertOwnerOrAdmin(file, actor);

    this.db.prepare(`
      UPDATE files
      SET visibility = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(normalized, file.id);

    this.storageService.writeAuditLog({
      userId: actor.id,
      fileId: file.id,
      action: "VISIBILITY_UPDATE",
      status: "SUCCESS",
      details: normalized,
    });

    return this.storageService.sanitizeFileRecord(
      this.getFileOrThrow(file.id)
    );
  }

  async createShare({
    fileId,
    actor,
    shareType = "link",
    sharedWithEmail = null,
    permission = "download",
    expiresInHours = null,
    expiresAt = null,
    password = null,
    maxDownloads = null,
  }) {
    const file = this.getFileOrThrow(fileId);
    this.assertOwnerOrAdmin(file, actor);

    const normalizedPerm = String(permission || "download").trim().toLowerCase();
    if (!["view", "download"].includes(normalizedPerm)) {
      throw new StorageValidationError("Permission must be 'view' or 'download'");
    }

    let resolvedExpiresAt = null;
    if (expiresAt) {
      const parsed = new Date(expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new StorageValidationError("Invalid expiration timestamp");
      }
      resolvedExpiresAt = parsed.toISOString();
    } else if (expiresInHours != null && expiresInHours !== "") {
      const hours = Number(expiresInHours);
      if (!Number.isFinite(hours) || hours <= 0) {
        throw new StorageValidationError("expiresInHours must be a positive number");
      }
      resolvedExpiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
    }

    let resolvedMaxDownloads = null;
    if (maxDownloads != null && maxDownloads !== "") {
      const maxNum = Number(maxDownloads);
      if (!Number.isInteger(maxNum) || maxNum <= 0) {
        throw new StorageValidationError("maxDownloads must be a positive integer");
      }
      resolvedMaxDownloads = maxNum;
    }

    const passwordHash = password
      ? await argon2.hash(String(password), { type: argon2.argon2id })
      : null;

    if (shareType === "user") {
      const email = String(sharedWithEmail || "").trim().toLowerCase();
      if (!email) {
        throw new StorageValidationError("sharedWithEmail is required for user shares");
      }
      const targetUser = this.db
        .prepare("SELECT id, name, email FROM users WHERE LOWER(email) = LOWER(?)")
        .get(email);
      if (!targetUser) {
        throw new StorageNotFoundError("Target user not found");
      }
      if (targetUser.id === file.user_id) {
        throw new StorageValidationError("Cannot share a file with its own owner");
      }

      const result = this.db.prepare(`
        INSERT INTO file_shares (
          file_id, shared_with_user_id, permission, password_hash,
          max_downloads, expires_at, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        file.id,
        targetUser.id,
        normalizedPerm,
        passwordHash,
        resolvedMaxDownloads,
        resolvedExpiresAt,
        actor.id
      );

      this.storageService.writeAuditLog({
        userId: actor.id,
        fileId: file.id,
        action: "SHARE_USER",
        status: "SUCCESS",
        details: JSON.stringify({ targetUserId: targetUser.id, permission: normalizedPerm }),
      });

      return {
        share: this.getSanitizedShareById(result.lastInsertRowid),
        token: null,
      };
    }

    // Link share: ensure file visibility allows link access if currently private
    if (file.visibility === "private") {
      this.db.prepare(`
        UPDATE files
        SET visibility = 'link-only', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(file.id);
    }

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = hashShareToken(rawToken);

    const result = this.db.prepare(`
      INSERT INTO file_shares (
        file_id, token_hash, permission, password_hash,
        max_downloads, expires_at, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      file.id,
      tokenHash,
      normalizedPerm,
      passwordHash,
      resolvedMaxDownloads,
      resolvedExpiresAt,
      actor.id
    );

    this.storageService.writeAuditLog({
      userId: actor.id,
      fileId: file.id,
      action: "SHARE_LINK",
      status: "SUCCESS",
      details: JSON.stringify({ permission: normalizedPerm, expiresAt: resolvedExpiresAt }),
    });

    return {
      share: this.getSanitizedShareById(result.lastInsertRowid),
      token: rawToken,
    };
  }

  getSanitizedShareById(shareId) {
    const row = this.db.prepare(`
      SELECT
        s.id,
        s.file_id,
        s.shared_with_user_id,
        u.email AS shared_with_email,
        u.name AS shared_with_name,
        CASE WHEN s.token_hash IS NOT NULL THEN 1 ELSE 0 END AS is_link_share,
        CASE WHEN s.password_hash IS NOT NULL THEN 1 ELSE 0 END AS has_password,
        s.permission,
        s.max_downloads,
        s.download_count,
        s.expires_at,
        s.created_at,
        s.revoked_at
      FROM file_shares s
      LEFT JOIN users u ON u.id = s.shared_with_user_id
      WHERE s.id = ?
    `).get(Number(shareId));
    return row || null;
  }

  listShares({ fileId, actor }) {
    const file = this.getFileOrThrow(fileId);
    this.assertOwnerOrAdmin(file, actor);

    return this.db.prepare(`
      SELECT
        s.id,
        s.file_id,
        s.shared_with_user_id,
        u.email AS shared_with_email,
        u.name AS shared_with_name,
        CASE WHEN s.token_hash IS NOT NULL THEN 1 ELSE 0 END AS is_link_share,
        CASE WHEN s.password_hash IS NOT NULL THEN 1 ELSE 0 END AS has_password,
        s.permission,
        s.max_downloads,
        s.download_count,
        s.expires_at,
        s.created_at,
        s.revoked_at
      FROM file_shares s
      LEFT JOIN users u ON u.id = s.shared_with_user_id
      WHERE s.file_id = ? AND s.revoked_at IS NULL
      ORDER BY s.id DESC
    `).all(file.id);
  }

  revokeShare({ fileId, shareId, actor }) {
    const file = this.getFileOrThrow(fileId);
    this.assertOwnerOrAdmin(file, actor);

    const share = this.db
      .prepare("SELECT * FROM file_shares WHERE id = ? AND file_id = ?")
      .get(Number(shareId), file.id);

    if (!share) {
      throw new StorageNotFoundError("Share record not found");
    }

    this.db.prepare(`
      UPDATE file_shares
      SET revoked_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(share.id);

    this.storageService.writeAuditLog({
      userId: actor.id,
      fileId: file.id,
      action: "SHARE_REVOKE",
      status: "SUCCESS",
      details: JSON.stringify({ shareId: share.id }),
    });

    return { revokedId: share.id };
  }

  async validateShareLink(rawToken, { password = null, requireDownload = false } = {}) {
    const tokenHash = hashShareToken(rawToken);
    const share = this.db
      .prepare("SELECT * FROM file_shares WHERE token_hash = ?")
      .get(tokenHash);

    if (!share) {
      throw new StorageNotFoundError("Sharing link is invalid");
    }
    if (share.revoked_at) {
      throw new ForbiddenError("This sharing link has been revoked");
    }
    if (share.expires_at && new Date(share.expires_at).getTime() <= Date.now()) {
      throw new ForbiddenError("This sharing link has expired");
    }

    const file = this.getFileOrThrow(share.file_id);
    if (file.visibility === "private") {
      throw new ForbiddenError("This file is set to private");
    }

    if (requireDownload && share.permission !== "download") {
      throw new ForbiddenError("This sharing link allows viewing only, not downloading");
    }

    if (share.password_hash) {
      if (!password) {
        throw new AuthenticationError("Password is required to access this shared link");
      }
      const ok = await argon2.verify(share.password_hash, String(password));
      if (!ok) {
        throw new AuthenticationError("Incorrect password for sharing link");
      }
    }

    return { share, file };
  }

  async viewSharedLink({ rawToken, password = null }) {
    const { share, file } = await this.validateShareLink(rawToken, {
      password,
      requireDownload: false,
    });

    return {
      file: this.storageService.sanitizeFileRecord(file),
      permission: share.permission,
      expires_at: share.expires_at,
      max_downloads: share.max_downloads,
      download_count: share.download_count,
    };
  }

  async downloadSharedLink({ rawToken, password = null }) {
    const { share, file } = await this.validateShareLink(rawToken, {
      password,
      requireDownload: true,
    });

    const reserveDownload = this.db.transaction(() => {
      const latest = this.db
        .prepare("SELECT max_downloads, download_count FROM file_shares WHERE id = ?")
        .get(share.id);
      if (
        latest.max_downloads != null &&
        latest.download_count >= latest.max_downloads
      ) {
        throw new ForbiddenError("Maximum download limit reached for this sharing link");
      }
      this.db.prepare(`
        UPDATE file_shares
        SET download_count = download_count + 1
        WHERE id = ?
      `).run(share.id);
    });

    reserveDownload();

    const prepared = await this.storageService.resolveAndPrepareDownload(file, {
      actorUserId: null,
    });

    return {
      file: this.storageService.sanitizeFileRecord(file),
      ...prepared,
    };
  }
}

module.exports = { SharingService, hashShareToken };
