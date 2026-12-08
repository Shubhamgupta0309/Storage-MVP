const path = require("path");
const {
  QuotaExceededError,
  StorageValidationError,
} = require("../storage/errors");

const BLOCKED_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/x-msdownload",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-sh",
  "application/x-csh",
  "application/x-bat",
]);

const BLOCKED_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".sh",
  ".ps1",
  ".msi",
  ".html",
  ".htm",
  ".svg",
  ".js",
  ".mjs",
]);

function validateUploadFile({ originalName, mimeType, size, maxFileSizeBytes }) {
  if (!originalName || typeof originalName !== "string" || originalName.trim().length === 0) {
    throw new StorageValidationError("Original filename is required");
  }
  if (size == null || size < 0) {
    throw new StorageValidationError("Invalid file size");
  }
  if (maxFileSizeBytes && size > maxFileSizeBytes) {
    throw new QuotaExceededError(
      `File exceeds maximum allowed size of ${maxFileSizeBytes} bytes`
    );
  }

  const normalizedMime = String(mimeType || "application/octet-stream")
    .toLowerCase()
    .split(";")[0]
    .trim();
  const ext = path.extname(originalName).toLowerCase();

  if (BLOCKED_MIMES.has(normalizedMime) || BLOCKED_EXTENSIONS.has(ext)) {
    throw new StorageValidationError(
      `File type '${normalizedMime || ext}' is not permitted`
    );
  }

  const allowedEnv = process.env.ALLOWED_MIME_TYPES;
  if (allowedEnv) {
    const allowedSet = new Set(
      allowedEnv
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    if (!allowedSet.has(normalizedMime)) {
      throw new StorageValidationError(
        `MIME type '${normalizedMime}' is not in the configured allowlist`
      );
    }
  }
}

function enforceStorageQuota(db, userId, additionalBytes) {
  const user = db
    .prepare("SELECT id, storage_quota_bytes, used_storage_bytes FROM users WHERE id = ?")
    .get(Number(userId));

  if (!user) {
    throw new StorageValidationError("User account not found");
  }
  if (user.used_storage_bytes + additionalBytes > user.storage_quota_bytes) {
    throw new QuotaExceededError(
      `Storage quota exceeded (${user.used_storage_bytes}/${user.storage_quota_bytes} bytes used)`
    );
  }
}

module.exports = {
  validateUploadFile,
  enforceStorageQuota,
  BLOCKED_MIMES,
  BLOCKED_EXTENSIONS,
};
