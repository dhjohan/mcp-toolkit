import type { AuthInfo } from "@modelcontextprotocol/server";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export type ScopeGateOptions = {
  /** Scope required per tool name, from {@link toolScopes}. */
  toolScopes: Readonly<Record<string, string>>;
  /** RFC 9728 metadata URL advertised in the challenge. */
  resourceMetadataUrl: string;
};

type ToolCallBody = {
  method?: unknown;
  params?: { name?: unknown };
};

/**
 * Invocation-time authorization for `tools/call`.
 *
 * Discovery filtering (tools are only registered for scopes the caller
 * holds) is the first checkpoint, but it alone would answer an under-scoped
 * call with "unknown tool". This gate runs after the bearer wall, looks up
 * the tool named in the (already parsed) request body, and refuses with the
 * RFC 6750 §3.1 `403 insufficient_scope` response the SDK uses for its own
 * scope failures: an OAuth error JSON body plus a `WWW-Authenticate: Bearer`
 * challenge that advertises the required scope and the resource metadata.
 *
 * Only the scope value from the server-side table is ever interpolated into
 * the header; nothing from the request is echoed there.
 */
export function createScopeGate(options: ScopeGateOptions): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    if (request.method !== "POST") {
      next();
      return;
    }

    const body = request.body as ToolCallBody | undefined;
    if (
      body?.method !== "tools/call" ||
      typeof body.params?.name !== "string"
    ) {
      next();
      return;
    }

    const toolName = body.params.name;
    // Own-property lookup only: tool names like "toString" or "constructor"
    // must never resolve to a prototype member (e.g. a scope string) and be
    // treated as scoped tools.
    const requiredScope = Object.hasOwn(options.toolScopes, toolName)
      ? options.toolScopes[toolName]
      : undefined;
    if (requiredScope === undefined) {
      next();
      return;
    }

    const authInfo = (request as Request & { auth?: AuthInfo }).auth;
    if (
      Array.isArray(authInfo?.scopes) &&
      authInfo.scopes.includes(requiredScope)
    ) {
      next();
      return;
    }

    sendInsufficientScope(response, requiredScope, options.resourceMetadataUrl);
  };
}

/**
 * RFC 6750 §3.1 refusal for a valid token that lacks a required scope: the
 * OAuth error JSON body plus the `WWW-Authenticate` challenge the SDK uses for
 * its own scope failures. Shared by the tool gate and the approval endpoint.
 */
export function sendInsufficientScope(
  response: Response,
  requiredScope: string,
  resourceMetadataUrl: string,
): void {
  response.set(
    "WWW-Authenticate",
    [
      "Bearer",
      'error="insufficient_scope"',
      `scope="${requiredScope}"`,
      `resource_metadata="${resourceMetadataUrl}"`,
    ].join(" "),
  );
  response.status(403).json({
    error: "insufficient_scope",
    error_description: `The ${requiredScope} scope is required`,
  });
}
