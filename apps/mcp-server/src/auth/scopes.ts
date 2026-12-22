/**
 * Scope model for this resource server.
 *
 * The read scope is deployment-configurable (`OAUTH_REQUIRED_SCOPE`, default
 * `mcp:read`) because a resource server may be fronted by an authorization
 * server that names its baseline scope differently. The write, approve, and
 * audit scopes are fixed by this server's own contract.
 */

/** Invoke tools that mutate or propose changes. */
export const MCP_WRITE_SCOPE = "mcp:write";

/** Decide on approval proposals (approval endpoint, Step 6). */
export const MCP_APPROVE_SCOPE = "mcp:approve";

/** Read the audit trail and console views (Step 7). */
export const MCP_AUDIT_SCOPE = "mcp:audit";

/**
 * Every scope advertised in RFC 9728 protected-resource metadata. Clients
 * use this to request the right scope up front.
 */
export function supportedScopes(readScope: string): string[] {
  return [readScope, MCP_WRITE_SCOPE, MCP_APPROVE_SCOPE, MCP_AUDIT_SCOPE];
}

/**
 * Scope required to invoke each tool, as one table shared by registration
 * (discovery filtering) and the invocation-time gate, so the two can never
 * disagree.
 */
export function toolScopes(
  readScope: string,
): Readonly<Record<string, string>> {
  return {
    get_server_status: readScope,
    list_projects: readScope,
    update_project_status: MCP_WRITE_SCOPE,
  };
}
