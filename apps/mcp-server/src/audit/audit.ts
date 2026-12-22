import type { Writable } from "node:stream";

/**
 * Outcome of an audited unit.
 *
 * `rate_limited` marks a request denied by the rate-limit gate (HTTP 429).
 * For gate events the audited unit is the gate itself, so `tool` carries the
 * `rate_limit` component name instead of a tool name.
 */
export type AuditOutcome = "ok" | "error" | "rate_limited";

/**
 * A single audit record.
 *
 * Deliberately carries only opaque identifiers and the outcome — never tool
 * arguments, results, tokens, or PII — so the audit trail itself cannot become
 * a leak vector. Anything richer must be redacted before it is added here.
 */
export type AuditEvent = {
  /** Discriminator so consumers can filter audit lines from other logs. */
  kind: "audit";
  /** ISO-8601 timestamp. */
  timestamp: string;
  /** Opaque 128-bit request correlation identifier. */
  correlationId: string;
  /** Tenant identifier taken from the verified principal. */
  tenantId: string;
  /** Client identifier taken from the verified principal. */
  actor: string;
  /**
   * Tool name that was invoked, or the server component that answered the
   * request (for example `rate_limit` for rate-limit gate decisions).
   */
  tool: string;
  outcome: AuditOutcome;
};

/**
 * A sink that records audit events. Implementations must reject (not swallow)
 * on failure so callers that require auditing fail closed.
 */
export interface AuditSink {
  emit(event: AuditEvent): Promise<void>;
}

/** Fields of an audit event supplied by the caller; timestamp/kind are added. */
export type AuditEventInput = {
  correlationId: string;
  tenantId: string;
  actor: string;
  tool: string;
  outcome: AuditOutcome;
};

/**
 * Emits one audit event through `sink`, if present. A missing sink is a no-op
 * (used only where auditing is intentionally disabled in tests); production
 * always supplies a sink.
 */
export async function emitToolAudit(
  sink: AuditSink | undefined,
  event: AuditEventInput,
): Promise<void> {
  if (!sink) {
    return;
  }
  await sink.emit({
    kind: "audit",
    timestamp: new Date().toISOString(),
    ...event,
  });
}

/**
 * Default sink: writes one JSON line per event to a writable stream (stderr by
 * default). Fail-closed: a write error rejects, so a request that requires
 * auditing is not served unaudited.
 */
export function createAuditSink(stream: Writable = process.stderr): AuditSink {
  return {
    emit(event) {
      return new Promise<void>((resolve, reject) => {
        stream.write(`${JSON.stringify(event)}\n`, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}
