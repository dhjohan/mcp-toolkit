import type { NextFunction, Request, Response } from "express";

/** HTTP status carried by a client-error-shaped exception, if any. */
export function clientErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined;
  }
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number" || !Number.isInteger(status)) {
    return undefined;
  }
  return status >= 400 && status < 500 ? status : undefined;
}

/**
 * REST-scoped error handler for `/approve` and `/api/audit`. Keeps those
 * endpoints on their JSON error contract instead of the MCP JSON-RPC envelope:
 * malformed JSON (and other client errors) answer `{ error: "invalid_request" }`
 * and unexpected failures answer `500 { error: "internal_error" }` with no
 * internals disclosed.
 */
export function restErrorHandler(
  error: unknown,
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (response.headersSent) {
    next(error);
    return;
  }
  // Body-parser failures happen before route middleware, so REST error
  // responses must carry the no-store/nosniff headers themselves.
  response.set("Cache-Control", "no-store");
  response.set("X-Content-Type-Options", "nosniff");
  const status = clientErrorStatus(error);
  if (status !== undefined) {
    response.status(status).json({ error: "invalid_request" });
    return;
  }
  response.status(500).json({ error: "internal_error" });
}
