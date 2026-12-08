const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");
const { IntegrityError } = require("../storage/errors");

const INCOMPRESSIBLE_MIME_PREFIXES = ["video/", "audio/"];
const INCOMPRESSIBLE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/pdf",
  "font/woff2",
]);

const INCOMPRESSIBLE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
  ".zip",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".mp4",
  ".mkv",
  ".avi",
  ".mp3",
  ".aac",
  ".ogg",
  ".woff2",
  ".pdf",
]);

function shouldSkipCompression(mimeType = "", originalName = "") {
  const mime = String(mimeType).toLowerCase().split(";")[0].trim();
  const ext = path.extname(String(originalName)).toLowerCase();

  if (INCOMPRESSIBLE_MIMES.has(mime) || INCOMPRESSIBLE_EXTENSIONS.has(ext)) {
    return true;
  }
  return INCOMPRESSIBLE_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

class CompressionService {
  constructor(options = {}) {
    const envEnabled = process.env.COMPRESSION_ENABLED;
    this.enabled =
      options.enabled ??
      (envEnabled != null ? envEnabled !== "false" : true);
    this.minSavingsRatio =
      options.minSavingsRatio ??
      Number(process.env.COMPRESSION_MIN_SAVINGS_RATIO || 0.05);
  }

  async compressIfBeneficial({ sourcePath, destPath, mimeType, originalName }) {
    const originalStats = await fs.promises.stat(sourcePath);
    const originalSize = originalStats.size;

    if (!this.enabled || originalSize === 0 || shouldSkipCompression(mimeType, originalName)) {
      return {
        compressed: false,
        algorithm: null,
        size: originalSize,
        outputPath: sourcePath,
      };
    }

    try {
      await pipeline(
        fs.createReadStream(sourcePath),
        zlib.createGzip({ level: zlib.constants.Z_DEFAULT_COMPRESSION }),
        fs.createWriteStream(destPath)
      );

      const compressedStats = await fs.promises.stat(destPath);
      const compressedSize = compressedStats.size;
      const savings = (originalSize - compressedSize) / originalSize;

      if (compressedSize < originalSize && savings >= this.minSavingsRatio) {
        return {
          compressed: true,
          algorithm: "gzip",
          size: compressedSize,
          outputPath: destPath,
        };
      }

      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      return {
        compressed: false,
        algorithm: null,
        size: originalSize,
        outputPath: sourcePath,
      };
    } catch (error) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async decompressFile({ sourcePath, destPath, algorithm }) {
    if (!algorithm || algorithm === "none") {
      return sourcePath;
    }
    if (algorithm !== "gzip") {
      throw new IntegrityError(`Unsupported compression algorithm: ${algorithm}`);
    }

    try {
      await pipeline(
        fs.createReadStream(sourcePath),
        zlib.createGunzip(),
        fs.createWriteStream(destPath)
      );
      return destPath;
    } catch (error) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      throw new IntegrityError(`Decompression failed: ${error.message}`);
    }
  }
}

module.exports = { CompressionService, shouldSkipCompression };
