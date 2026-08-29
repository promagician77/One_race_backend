// Uniform error shape. Every failure the client sees looks like this, so the
// UI can switch on `code` and never has to parse a message string.

export class ApiError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const CODES = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  INSUFFICIENT_FUNDS: 400,
  INCOMPATIBLE_PART: 400,
  SHOP_LOCKED: 403,
  NO_PARKING_SPACE: 400,
  CAR_DAMAGED: 400,
  VALIDATION_FAILED: 400,
  RATE_LIMITED: 429,
  USERNAME_TAKEN: 409,
};

export const fail = (code, message) =>
  new ApiError(code, message, CODES[code] ?? 400);

export function errorHandler(err, _req, res, _next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  console.error('[unhandled]', err);
  return res.status(500).json({
    error: { code: 'INTERNAL', message: 'Something went wrong on our end.' },
  });
}
