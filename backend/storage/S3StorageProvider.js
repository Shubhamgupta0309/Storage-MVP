const fs = require("fs");
const {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} = require("@aws-sdk/client-s3");
const { Upload } = require("@aws-sdk/lib-storage");
const defaultS3Client = require("../config/s3");
const { StorageProvider, validateStorageKey } = require("./StorageProvider");
const {
  StorageNotFoundError,
  StorageConnectionError,
  StorageValidationError,
} = require("./errors");

const DEFAULT_MULTIPART_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

function isS3NotFound(error) {
  return (
    error?.name === "NoSuchKey" ||
    error?.name === "NotFound" ||
    error?.Code === "NoSuchKey" ||
    error?.$metadata?.httpStatusCode === 404
  );
}

class S3StorageProvider extends StorageProvider {
  constructor(options = {}) {
    super();
    this.client = options.client || defaultS3Client;
    this.bucket = options.bucket || process.env.S3_BUCKET || "storage-mvp";
    this.multipartThresholdBytes =
      options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
    this.partSizeBytes = options.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
  }

  validateKey(key, { legacyPathMode = false } = {}) {
    return validateStorageKey(key, { allowLegacySingleSegment: legacyPathMode });
  }

  async upload({ key, sourcePath, stream, buffer, size, contentType }) {
    this.validateKey(key);

    let fileStream = null;
    try {
      const body = Buffer.isBuffer(buffer)
        ? buffer
        : sourcePath
          ? (fileStream = fs.createReadStream(sourcePath))
          : stream;

      if (!body) {
        throw new StorageValidationError("No upload source provided");
      }

      const useMultipart =
        !Buffer.isBuffer(body) &&
        (size == null || size >= this.multipartThresholdBytes);

      if (useMultipart) {
        const parallelUpload = new Upload({
          client: this.client,
          params: {
            Bucket: this.bucket,
            Key: key,
            Body: body,
            ContentType: contentType || "application/octet-stream",
          },
          partSize: this.partSizeBytes,
          queueSize: 4,
          leavePartsOnError: false,
        });

        const result = await parallelUpload.done();
        return {
          storageKey: key,
          size: size ?? null,
          etag: result?.ETag || null,
        };
      }

      const putResult = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentLength: Buffer.isBuffer(body) ? body.length : size,
          ContentType: contentType || "application/octet-stream",
        })
      );

      return {
        storageKey: key,
        size: Buffer.isBuffer(body) ? body.length : size,
        etag: putResult?.ETag || null,
      };
    } catch (error) {
      if (error instanceof StorageValidationError) {
        throw error;
      }
      throw new StorageConnectionError(
        `Failed to upload object to online storage: ${error.message}`
      );
    } finally {
      if (fileStream && !fileStream.closed) {
        await new Promise((resolve) => {
          fileStream.once("close", resolve);
          fileStream.destroy();
        });
      }
    }
  }

  async download({ key, legacyPathMode = false }) {
    this.validateKey(key, { legacyPathMode });

    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );

      return {
        stream: response.Body,
        size: response.ContentLength ?? null,
        contentType: response.ContentType ?? null,
        etag: response.ETag ?? null,
      };
    } catch (error) {
      if (isS3NotFound(error)) {
        throw new StorageNotFoundError("Physical file not found in online storage");
      }
      throw new StorageConnectionError(
        `Failed to download object from online storage: ${error.message}`
      );
    }
  }

  async delete({ key, legacyPathMode = false }) {
    this.validateKey(key, { legacyPathMode });

    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      return true;
    } catch (error) {
      throw new StorageConnectionError(
        `Failed to delete object from online storage: ${error.message}`
      );
    }
  }

  async exists({ key, legacyPathMode = false }) {
    this.validateKey(key, { legacyPathMode });

    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      return true;
    } catch (error) {
      if (isS3NotFound(error)) {
        return false;
      }
      throw new StorageConnectionError(
        `Failed to check object existence in online storage: ${error.message}`
      );
    }
  }

  async getMetadata({ key, legacyPathMode = false }) {
    this.validateKey(key, { legacyPathMode });

    try {
      const head = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      return {
        size: head.ContentLength ?? null,
        contentType: head.ContentType ?? null,
        etag: head.ETag ?? null,
        lastModified: head.LastModified ?? null,
      };
    } catch (error) {
      if (isS3NotFound(error)) {
        throw new StorageNotFoundError("Physical file not found in online storage");
      }
      throw new StorageConnectionError(
        `Failed to retrieve object metadata from online storage: ${error.message}`
      );
    }
  }

  async initMultipart({ key, contentType }) {
    this.validateKey(key);
    try {
      const res = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType || "application/octet-stream",
        })
      );
      return { uploadId: res.UploadId };
    } catch (error) {
      throw new StorageConnectionError(
        `Failed to initialize online multipart upload: ${error.message}`
      );
    }
  }

  async uploadPart({ key, uploadId, partNumber, body, contentLength }) {
    this.validateKey(key);
    const num = Number(partNumber);
    if (!Number.isInteger(num) || num < 1 || num > 10000) {
      throw new StorageValidationError("Part number must be an integer between 1 and 10000");
    }

    try {
      const res = await this.client.send(
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: num,
          Body: body,
          ContentLength: Buffer.isBuffer(body) ? body.length : contentLength,
        })
      );
      return {
        partNumber: num,
        etag: res.ETag,
        size: Buffer.isBuffer(body) ? body.length : contentLength ?? null,
      };
    } catch (error) {
      throw new StorageConnectionError(
        `Failed to upload part ${num} to online storage: ${error.message}`
      );
    }
  }

  async completeMultipart({ key, uploadId, parts }) {
    this.validateKey(key);
    const sortedParts = parts
      .slice()
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({
        PartNumber: part.partNumber,
        ETag: part.etag,
      }));

    try {
      const res = await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: sortedParts },
        })
      );
      return {
        storageKey: key,
        etag: res.ETag || null,
      };
    } catch (error) {
      throw new StorageConnectionError(
        `Failed to complete online multipart upload: ${error.message}`
      );
    }
  }

  async abortMultipart({ key, uploadId }) {
    this.validateKey(key);
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        })
      );
    } catch (error) {
      throw new StorageConnectionError(
        `Failed to abort online multipart upload: ${error.message}`
      );
    }
  }
}

module.exports = S3StorageProvider;
