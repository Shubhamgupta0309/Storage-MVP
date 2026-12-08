const crypto = require("crypto");
const fs = require("fs");
const { pipeline } = require("stream/promises");
const { IntegrityError } = require("../storage/errors");

function parseKeyMaterial(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 32) {
    return b64;
  }
  throw new Error("Encryption key must be 32 bytes (64 hex chars or 32-byte base64)");
}

class EncryptionService {
  constructor(options = {}) {
    this.activeKeyId =
      options.activeKeyId || process.env.ENCRYPTION_KEY_ID || "kek-v1";
    this.explicitMasterKey = options.masterKey || null;
    this.explicitRetiredKeys = options.retiredKeys || null;
  }

  getKeyRing() {
    const rawActive =
      this.explicitMasterKey || process.env.ENCRYPTION_MASTER_KEY;
    const activeKey = parseKeyMaterial(rawActive);
    if (!activeKey) {
      throw new Error(
        "ENCRYPTION_MASTER_KEY must be configured (64 hex chars / 32 bytes)"
      );
    }

    const keys = new Map([[this.activeKeyId, activeKey]]);

    const retiredSource =
      this.explicitRetiredKeys ||
      (process.env.ENCRYPTION_RETIRED_KEYS
        ? JSON.parse(process.env.ENCRYPTION_RETIRED_KEYS)
        : {});

    for (const [keyId, value] of Object.entries(retiredSource)) {
      const parsed = parseKeyMaterial(value);
      if (parsed) {
        keys.set(keyId, parsed);
      }
    }

    return { activeKeyId: this.activeKeyId, activeKey, keys };
  }

  wrapDek(dek, kek) {
    const wrapIv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", kek, wrapIv);
    const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
    const tag = cipher.getAuthTag();

    return JSON.stringify({
      v: 1,
      iv: wrapIv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
    });
  }

  unwrapDek(wrappedDekJson, kek) {
    let payload;
    try {
      payload = JSON.parse(wrappedDekJson);
    } catch {
      throw new IntegrityError("Corrupted wrapped encryption key metadata");
    }

    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        kek,
        Buffer.from(payload.iv, "base64")
      );
      decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(payload.ct, "base64")),
        decipher.final(),
      ]);
    } catch {
      throw new IntegrityError("Failed to authenticate or unwrap file encryption key");
    }
  }

  async encryptFile({ sourcePath, destPath }) {
    const { activeKeyId, activeKey } = this.getKeyRing();
    const dek = crypto.randomBytes(32);
    const dataIv = crypto.randomBytes(12);

    try {
      const cipher = crypto.createCipheriv("aes-256-gcm", dek, dataIv);
      await pipeline(
        fs.createReadStream(sourcePath),
        cipher,
        fs.createWriteStream(destPath)
      );

      const authTag = cipher.getAuthTag();
      const wrappedDek = this.wrapDek(dek, activeKey);
      const stats = await fs.promises.stat(destPath);

      return {
        algorithm: "aes-256-gcm",
        keyId: activeKeyId,
        iv: dataIv.toString("base64"),
        tag: authTag.toString("base64"),
        wrappedDek,
        size: stats.size,
      };
    } catch (error) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      dek.fill(0);
    }
  }

  async decryptFile({ sourcePath, destPath, keyId, iv, tag, wrappedDek }) {
    const { keys } = this.getKeyRing();
    const kek = keys.get(keyId);
    if (!kek) {
      throw new IntegrityError(`Unknown encryption key ID: ${keyId}`);
    }

    const dek = this.unwrapDek(wrappedDek, kek);

    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        dek,
        Buffer.from(iv, "base64")
      );
      decipher.setAuthTag(Buffer.from(tag, "base64"));

      await pipeline(
        fs.createReadStream(sourcePath),
        decipher,
        fs.createWriteStream(destPath)
      );
      return destPath;
    } catch {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      throw new IntegrityError(
        "Encrypted file authentication failed (ciphertext or tag was tampered with)"
      );
    } finally {
      dek.fill(0);
    }
  }

  rotateWrappedDek({ keyId, wrappedDek }) {
    const { activeKeyId, activeKey, keys } = this.getKeyRing();
    const oldKek = keys.get(keyId);
    if (!oldKek) {
      throw new IntegrityError(`Cannot rotate unknown key ID: ${keyId}`);
    }

    const dek = this.unwrapDek(wrappedDek, oldKek);
    try {
      return {
        keyId: activeKeyId,
        wrappedDek: this.wrapDek(dek, activeKey),
      };
    } finally {
      dek.fill(0);
    }
  }
}

module.exports = { EncryptionService, parseKeyMaterial };
