const crypto = require("crypto");
const { StorageValidationError } = require("./errors");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate a logical storage key to prevent traversal, null bytes, or absolute paths.
 */
function validateStorageKey(key, { allowLegacySingleSegment = false } = {}) {
  if (typeof key !== "string" || key.length === 0) {
    throw new StorageValidationError("Storage key must be a non-empty string");
  }
  if (key.includes("\0") || key.includes("\\") || key.startsWith("/")) {
    throw new StorageValidationError("Invalid characters in storage key");
  }

  const segments = key.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw new StorageValidationError("Path traversal segments are not allowed in storage key");
  }

  if (allowLegacySingleSegment && segments.length === 1) {
    return key;
  }

  if (
    segments.length !== 3 ||
    segments[0] !== "users" ||
    !/^user-\d+$/.test(segments[1]) ||
    !UUID_REGEX.test(segments[2])
  ) {
    throw new StorageValidationError("Storage key does not match expected per-user UUID structure");
  }

  return key;
}

/**
 * Build a collision-free per-user object/file storage key:
 * users/user-<userId>/<uuid>
 */
function buildUserStorageKey(userId, fileUuid = crypto.randomUUID()) {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    throw new StorageValidationError("Valid positive userId is required for storage key");
  }
  if (!UUID_REGEX.test(fileUuid)) {
    throw new StorageValidationError("Storage file identifier must be a valid UUID");
  }
  return `users/user-${numericUserId}/${fileUuid}`;
}

/**
 * Abstract storage provider contract implemented by LocalStorageProvider and S3StorageProvider.
 */
class StorageProvider {
  async upload() {
    throw new Error("upload() must be implemented by StorageProvider subclass");
  }

  async download() {
    throw new Error("download() must be implemented by StorageProvider subclass");
  }

  async delete() {
    throw new Error("delete() must be implemented by StorageProvider subclass");
  }

  async exists() {
    throw new Error("exists() must be implemented by StorageProvider subclass");
  }

  async getMetadata() {
    throw new Error("getMetadata() must be implemented by StorageProvider subclass");
  }
}

module.exports = {
  StorageProvider,
  validateStorageKey,
  buildUserStorageKey,
};
