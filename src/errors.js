import { ZodError } from 'zod';

/** Every error leaves the API as { error: { code, message, details?, request_id } }. */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export const badRequest = (message, details) => new ApiError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message) => new ApiError(401, 'UNAUTHORIZED', message);
export const forbidden = (message) => new ApiError(403, 'FORBIDDEN', message);
export const notFound = (what) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code, message, details) => new ApiError(409, code, message, details);

// Postgres codes for text it cannot store (NUL characters) and numbers that do not fit the column.
const UNSTORABLE = new Set(['22P05', '22021', '22003']);

export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let e = err;
  if (err instanceof ZodError) {
    e = badRequest('Request validation failed', err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  } else if (err.type === 'entity.parse.failed') {
    e = badRequest('Request body is not valid JSON');
  } else if (err.type === 'entity.too.large') {
    e = new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  } else if (UNSTORABLE.has(err.code)) {
    e = badRequest('Request contains a value that cannot be stored');
  } else if (!(err instanceof ApiError) && err.status >= 400 && err.status < 500) { // raised by Express: bad URL encoding, unsupported charset...
    e = new ApiError(err.status, 'BAD_REQUEST', err.message);
  } else if (/timeout exceeded when trying to connect/.test(err.message)) {
    e = new ApiError(503, 'OVERLOADED', 'The server is busy, try again shortly'); // no free database connection
  } else if (!(err instanceof ApiError)) {
    console.error(`[${req.id}] ${req.method} ${req.path}`, err);
    e = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(e.status).json({
    error: { code: e.code, message: e.message, ...(e.details && { details: e.details }), request_id: req.id },
  });
}
