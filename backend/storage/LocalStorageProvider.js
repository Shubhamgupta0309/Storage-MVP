const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");
const { StorageProvider, validateStorageKey } = require("./StorageProvider");
const { StorageNotFoundError, StorageValidationError } = require("./errors");

class LocalStorageProvider extends StorageProvider {
  constructor(options = {}) {
    super();
    this.rootDir = path.resolve(
      options.rootDir || path.join(__dirname, "..", "..", "storage-data")
    );
    this.legacyDir = path.resolve(
      options.legacyDir || path.join(__dirname, "..", "uploads")
    );
    this.tmpDir = path.join(this.rootDir, "tmp");

    fs.mkdirSync(this.tmpDir, { recursive: true });
    fs.mkdirSync(path.join(this.rootDir, "users"), { recursive: true });
  }

  resolveSafePath(key, { legacyPathMode = false } = {}) {
    validateStorageKey(key, { allowLegacySingleSegment: legacyPathMode });
    const baseDir = legacyPathMode ? this.legacyDir : this.rootDir;
    const resolved = path.resolve(baseDir, key);

    if (!resolved.startsWith(baseDir + path.sep)) {
      throw new StorageValidationError("Resolved storage path escapes root directory");
    }
    return resolved;
  }

  resolveMultipartDir(uploadId) {
    if (!uploadId || !/^[0-9a-f-]{8,64}$/i.test(uploadId)) {
      throw new StorageValidationError("Invalid multipart upload ID");
    }
    const dir = path.resolve(this.tmpDir, "multipart", uploadId);
    if (!dir.startsWith(path.resolve(this.tmpDir, "multipart") + path.sep)) {
      throw new StorageValidationError("Invalid multipart directory");
    }
    return dir;
  }

  async upload({ key, sourcePath, stream, buffer }) {
    const finalPath = this.resolveSafePath(key);
    const tmpPath = path.join(this.tmpDir, `${crypto.randomUUID()}.part`);

    await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
    await fs.promises.mkdir(this.tmpDir, { recursive: true });

    let sourceStream = null;
    try {
      if (Buffer.isBuffer(buffer)) {
        await fs.promises.writeFile(tmpPath, buffer);
      } else {
        sourceStream = sourcePath ? fs.createReadStream(sourcePath) : stream;
        if (!sourceStream) {
          throw new StorageValidationError("No upload source provided");
        }
        await pipeline(sourceStream, fs.createWriteStream(tmpPath));
      }

      await fs.promises.rename(tmpPath, finalPath);
      const stats = await fs.promises.stat(finalPath);
      return {
        storageKey: key,
        size: stats.size,
        etag: null,
      };
    } catch (error) {
      if (sourceStream && !sourceStream.closed) {
        sourceStream.destroy();
      }
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async download({ key, legacyPathMode = false }) {
    const targetPath = this.resolveSafePath(key, { legacyPathMode });
    let stats;
    try {
      stats = await fs.promises.stat(targetPath);
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new StorageNotFoundError("Physical file not found in local storage");
      }
      throw error;
    }

    return {
      stream: fs.createReadStream(targetPath),
      size: stats.size,
      contentType: null,
      etag: null,
    };
  }

  async delete({ key, legacyPathMode = false }) {
    const targetPath = this.resolveSafePath(key, { legacyPathMode });
    try {
      await fs.promises.unlink(targetPath);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  async exists({ key, legacyPathMode = false }) {
    const targetPath = this.resolveSafePath(key, { legacyPathMode });
    try {
      await fs.promises.access(targetPath, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  async getMetadata({ key, legacyPathMode = false }) {
    const targetPath = this.resolveSafePath(key, { legacyPathMode });
    try {
      const stats = await fs.promises.stat(targetPath);
      return {
        size: stats.size,
        contentType: null,
        etag: null,
        lastModified: stats.mtime,
      };
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new StorageNotFoundError("Physical file not found in local storage");
      }
      throw error;
    }
  }

  async initMultipart({ uploadId }) {
    const dir = this.resolveMultipartDir(uploadId);
    await fs.promises.mkdir(dir, { recursive: true });
    return { uploadId };
  }

  async uploadPart({ uploadId, partNumber, body }) {
    const num = Number(partNumber);
    if (!Number.isInteger(num) || num < 1 || num > 10000) {
      throw new StorageValidationError("Part number must be an integer between 1 and 10000");
    }

    const dir = this.resolveMultipartDir(uploadId);
    await fs.promises.mkdir(dir, { recursive: true });

    const tmpPartPath = path.join(dir, `part-${num}.${crypto.randomUUID()}.tmp`);
    const finalPartPath = path.join(dir, `part-${num}`);
    const hash = crypto.createHash("md5");

    try {
      if (Buffer.isBuffer(body)) {
        hash.update(body);
        await fs.promises.writeFile(tmpPartPath, body);
      } else {
        const readable = body instanceof Readable ? body : Readable.from(body);
        readable.on("data", (chunk) => hash.update(chunk));
        await pipeline(readable, fs.createWriteStream(tmpPartPath));
      }

      await fs.promises.rename(tmpPartPath, finalPartPath);
      const stats = await fs.promises.stat(finalPartPath);
      return {
        partNumber: num,
        etag: hash.digest("hex"),
        size: stats.size,
      };
    } catch (error) {
      await fs.promises.rm(tmpPartPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async completeMultipart({ uploadId, key, parts }) {
    const finalPath = this.resolveSafePath(key);
    const dir = this.resolveMultipartDir(uploadId);
    const assembledTmp = path.join(this.tmpDir, `${crypto.randomUUID()}.assembled`);

    await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });

    const sortedParts = parts.slice().sort((a, b) => a.partNumber - b.partNumber);
    const writeStream = fs.createWriteStream(assembledTmp);

    try {
      for (const part of sortedParts) {
        const partPath = path.join(dir, `part-${part.partNumber}`);
        if (!fs.existsSync(partPath)) {
          throw new StorageValidationError(`Missing uploaded part ${part.partNumber}`);
        }
        await pipeline(fs.createReadStream(partPath), writeStream, { end: false });
      }

      await new Promise((resolve, reject) => {
        writeStream.on("error", reject);
        writeStream.end(resolve);
      });

      await fs.promises.rename(assembledTmp, finalPath);
      const stats = await fs.promises.stat(finalPath);
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});

      return {
        storageKey: key,
        size: stats.size,
        etag: null,
      };
    } catch (error) {
      writeStream.destroy();
      await fs.promises.rm(assembledTmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async abortMultipart({ uploadId }) {
    const dir = this.resolveMultipartDir(uploadId);
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

module.exports = LocalStorageProvider;
