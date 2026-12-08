class StorageError extends Error {
  constructor(message, statusCode = 500, code = "STORAGE_ERROR") {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
  }
}

class StorageNotFoundError extends StorageError {
  constructor(message = "File not found in storage") {
    super(message, 404, "STORAGE_NOT_FOUND");
  }
}

class StorageValidationError extends StorageError {
  constructor(message = "Invalid storage request") {
    super(message, 400, "STORAGE_VALIDATION_ERROR");
  }
}

class StorageConnectionError extends StorageError {
  constructor(message = "Storage backend unavailable") {
    super(message, 502, "STORAGE_CONNECTION_ERROR");
  }
}

class DuplicateRequestError extends StorageError {
  constructor(message = "Duplicate upload request already in progress") {
    super(message, 409, "DUPLICATE_REQUEST");
  }
}

class AuthenticationError extends StorageError {
  constructor(message = "Authentication required") {
    super(message, 401, "AUTHENTICATION_ERROR");
  }
}

class ForbiddenError extends StorageError {
  constructor(message = "You do not have permission to perform this action") {
    super(message, 403, "FORBIDDEN");
  }
}

class RateLimitError extends StorageError {
  constructor(message = "Too many requests", statusCode = 429) {
    super(message, statusCode, "RATE_LIMIT_EXCEEDED");
  }
}

class QuotaExceededError extends StorageError {
  constructor(message = "Storage quota exceeded") {
    super(message, 413, "QUOTA_EXCEEDED");
  }
}

class IntegrityError extends StorageError {
  constructor(message = "File integrity verification failed") {
    super(message, 500, "INTEGRITY_ERROR");
  }
}

module.exports = {
  StorageError,
  StorageNotFoundError,
  StorageValidationError,
  StorageConnectionError,
  DuplicateRequestError,
  AuthenticationError,
  ForbiddenError,
  RateLimitError,
  QuotaExceededError,
  IntegrityError,
};
