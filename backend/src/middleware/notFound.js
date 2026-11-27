/**
 * Operational application error with HTTP status code and machine-readable error code.
 */
export class AppError extends Error {
  constructor(message, statusCode = 500, errorCode = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.isOperational = true;
  }
}

/**
 * Handles unmatched API routes with standardized HTTP 404 JSON response.
 */
export function notFoundHandler(req, res) {
  const requestId = req.requestId || null;
  const message = `API route not found: ${req.method} ${req.originalUrl}`;
  res.status(404).json({
    success: false,
    error: {
      code: 'ROUTE_NOT_FOUND',
      message,
    },
    message,
    requestId,
  });
}
