import type { PoolClient, QueryResult } from "pg";
import { z } from "zod";

/** Input schema for {@link listProjects}. Validated at the tool boundary. */
export const listProjectsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(20),
    /** Opaque keyset cursor from a previous page. */
    cursor: z.string().optional(),
  })
  .strict();

export type ListProjectsInput = z.infer<typeof listProjectsInputSchema>;

/** Input schema for {@link updateProjectStatus}. */
export const updateProjectStatusInputSchema = z
  .object({
    projectId: z.string().uuid(),
    status: z.string().min(1).max(64),
  })
  .strict();

export type UpdateProjectStatusInput = z.infer<
  typeof updateProjectStatusInputSchema
>;

/** One project row as seen by a write preview. */
export type ProjectPreviewRow = {
  id: string;
  name: string;
  status: string;
  /**
   * Monotonic row version (PG `row_version`, a bigint the driver returns as a
   * string). The execution-time TOCTOU re-check compares it alongside name
   * and status, so a row that changes and changes back (ABA) is still caught.
   */
  rowVersion: number;
};

/** Raw query shape: the pg driver returns the bigint version as a string. */
export type ProjectPreviewRowRaw = {
  id: string;
  name: string;
  status: string;
  row_version: string;
};

/** Maps a raw query row to the wire shape, parsing the bigint version. */
export function toPreviewRow(row: ProjectPreviewRowRaw): ProjectPreviewRow {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    rowVersion: Number(row.row_version),
  };
}

/** What a mutation would change, captured inside a rolled-back transaction. */
export type MutationPreview = {
  before: ProjectPreviewRow | null;
  after: ProjectPreviewRow | null;
  affectedRows: number;
};

/** One project as returned by the repository (wire shape is declared in server.ts). */
export type ListProjectsOutput = {
  projects: Array<{
    id: string;
    name: string;
    status: string;
    createdAt: string;
  }>;
  nextCursor?: string;
};

type ProjectRow = {
  id: string;
  tenant_id: string;
  name: string;
  status: string;
  /** Parsed by the pg driver for display; truncated to milliseconds. */
  created_at: Date;
  /**
   * Full-precision timestamp text. The keyset cursor must carry this exact
   * value: a JS `Date` would drop PostgreSQL microseconds and the next page's
   * `(created_at, id) < (...)` comparison would silently match nothing.
   */
  created_at_text: string;
};

export type Cursor = { createdAt: string; id: string };

/** Raised when a keyset cursor cannot be decoded into a valid key. */
export class InvalidCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCursorError";
  }
}

const cursorSchema = z
  .object({ createdAt: z.string(), id: z.string().uuid() })
  .strict();

/**
 * Shape of a Postgres timestamptz rendered as text (e.g. `2026-12-22 02:53:00.123456+00`).
 * The keyset cursor must carry a timestamp of this exact shape and a
 * calendar-valid value: the `::timestamptz` cast in the query is stricter than
 * `Date.parse`, which normalizes values such as `2026-02-30` instead of
 * rejecting them. Letting one through would surface a PostgreSQL data error.
 */
const cursorCreatedAtPattern =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?([+-])(\d{2})(?::?(\d{2}))?$/;

const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Calendar- and offset-validates a cursor timestamp without V8 rollover. */
function isValidCursorTimestamp(value: string): boolean {
  const match = cursorCreatedAtPattern.exec(value);
  if (!match) {
    return false;
  }
  const [
    ,
    year,
    month,
    day,
    hour,
    minute,
    second,
    ,
    offsetHours,
    offsetMinutes,
  ] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (y < 1 || m < 1 || m > 12) {
    return false;
  }
  const leapYear = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const lastDay = leapYear && m === 2 ? 29 : daysInMonth[m - 1];
  if (d < 1 || lastDay === undefined || d > lastDay) {
    return false;
  }
  const h = Number(hour);
  const min = Number(minute);
  const sec = Number(second);
  if (h > 23 || min > 59 || sec > 59) {
    return false;
  }
  const offsetH = Number(offsetHours);
  const offsetM = offsetMinutes === undefined ? 0 : Number(offsetMinutes);
  return offsetH <= 14 && offsetM <= 59 && (offsetH < 14 || offsetM === 0);
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  let parsed: Cursor;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    parsed = cursorSchema.parse(JSON.parse(decoded) as unknown);
  } catch {
    throw new InvalidCursorError("Invalid cursor");
  }
  if (!isValidCursorTimestamp(parsed.createdAt)) {
    throw new InvalidCursorError("Invalid cursor");
  }
  return parsed;
}

/** PostgreSQL data-exception codes for an out-of-range datetime cast. */
const INVALID_TIMESTAMP_CODES = new Set(["22007", "22008", "22009"]);

function isInvalidTimestampError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && INVALID_TIMESTAMP_CODES.has(code);
}

/**
 * Lists projects for one tenant using keyset pagination.
 *
 * The query always carries an explicit `tenant_id = $1` predicate; row-level
 * security is the second, independent layer. No caller-supplied SQL or
 * ordering reaches this function.
 */
export async function listProjects(
  client: PoolClient,
  tenantId: string,
  input: ListProjectsInput,
): Promise<ListProjectsOutput> {
  const params: unknown[] = [tenantId, input.limit + 1];
  let predicate = "tenant_id = $1";
  if (input.cursor !== undefined) {
    const cursor = decodeCursor(input.cursor);
    params.push(cursor.createdAt, cursor.id);
    predicate += " AND (created_at, id) < ($3::timestamptz, $4::uuid)";
  }

  let result: QueryResult<ProjectRow>;
  try {
    result = await client.query<ProjectRow>(
      `SELECT id, tenant_id, name, status, created_at,
              created_at::text AS created_at_text
         FROM projects
        WHERE ${predicate}
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      params,
    );
  } catch (error) {
    // Defense in depth: validation above should reject every timestamp the
    // cast would refuse, but a PostgreSQL datetime data error must never
    // reach the caller as anything other than the fixed cursor error.
    if (input.cursor !== undefined && isInvalidTimestampError(error)) {
      throw new InvalidCursorError("Invalid cursor");
    }
    throw error;
  }

  const rows = result.rows;
  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];

  return {
    projects: page.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      createdAt: row.created_at.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeCursor({
            createdAt: last.created_at_text,
            id: last.id,
          })
        : undefined,
  };
}

/**
 * Applies a status change to one tenant project and reports what changed.
 *
 * Intended to run inside the dry-run transaction (Phase A preview) or the
 * verified execution transaction (Phase C): it performs the real queries and
 * the surrounding transaction decides whether they persist. The row is locked
 * (`FOR UPDATE`) so the preview reflects a stable row, and both statements
 * carry the explicit tenant predicate on top of row-level security.
 */
export async function updateProjectStatus(
  client: PoolClient,
  tenantId: string,
  input: UpdateProjectStatusInput,
): Promise<MutationPreview> {
  // `row_version` rides along so the preview captures the version the TOCTOU
  // re-check compares against. The UPDATE's RETURNING reflects the version
  // AFTER the bump trigger has run: the after-preview describes the row as it
  // will exist once committed.
  const columns = "id, name, status, row_version";
  const before = await client.query<ProjectPreviewRowRaw>(
    `SELECT ${columns} FROM projects
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [tenantId, input.projectId],
  );
  const updated = await client.query<ProjectPreviewRowRaw>(
    `UPDATE projects SET status = $3
      WHERE tenant_id = $1 AND id = $2
      RETURNING ${columns}`,
    [tenantId, input.projectId, input.status],
  );
  const beforeRow = before.rows[0];
  const afterRow = updated.rows[0];
  return {
    before: beforeRow ? toPreviewRow(beforeRow) : null,
    after: afterRow ? toPreviewRow(afterRow) : null,
    affectedRows: updated.rowCount ?? 0,
  };
}
