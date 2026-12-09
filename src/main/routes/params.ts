import type { Request } from 'express';

/**
 * Read a named route parameter as a string.
 *
 * Express 5 types `req.params[x]` as `string | string[]` (wildcard params are
 * arrays at runtime). Named `:param` segments are always strings, so collapse
 * the array case to its first element.
 */
export function param(req: Pick<Request, 'params'>, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}
