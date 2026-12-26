export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export const badRequest = (code: string, m: string, d?: unknown) => new AppError(400, code, m, d);
export const unauthorized = (m = 'Missing or invalid access token') => new AppError(401, 'UNAUTHORIZED', m);
export const forbidden = (m = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', m);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, m: string, d?: unknown) => new AppError(409, code, m, d);
