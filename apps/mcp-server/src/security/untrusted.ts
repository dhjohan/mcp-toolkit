/**
 * Hardening for free-text data before it reaches a model.
 *
 * Tool output ultimately comes from a database a tenant controls, so it is
 * untrusted input as far as the model is concerned. Two independent attacks
 * are mitigated here:
 *
 * - **Invisible text smuggling / bidi spoofing.** Zero-width and bidirectional
 *   format controls let text read one way to a human reviewer and another way
 *   (or not at all) to the model. They are stripped rather than escaped.
 * - **Prompt-injection framing breakout.** Free-text fields are wrapped in
 *   `<untrusted_data>` markers, with every angle bracket (and ampersand)
 *   escaped inside, so the data can never forge a tag of its own.
 *
 * Ordering with redaction matters. The pipeline is strip → redact → frame:
 * stripping runs first, because an attacker could otherwise split a secret
 * with zero-width characters and slip it past the redaction patterns, and
 * redaction runs before framing so the frame markers are only ever added to
 * already-redacted content. Lone surrogates (e.g. a lone `\uD800`) are not
 * format controls and remain untouched — the pattern uses the `/gu` flag, so
 * it matches per code point and a lone surrogate cannot match any range.
 */

/**
 * Invisible format controls that are stripped from untrusted text.
 *
 * This is deliberately the full set, including U+200C (ZWNJ) and U+200D (ZWJ):
 * they are legitimate in emoji sequences and some scripts, but they are just
 * as usable to hide text, and a security boundary is worth the cosmetic cost.
 * Soft hyphen, combining grapheme joiner, and the Unicode tag characters
 * (U+E0000–U+E007F) are included as well; the tag range requires the `/u` flag.
 */
const DANGEROUS_FORMAT_CHARACTERS =
  /[\u034F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

/** Opening marker of the untrusted-data frame. */
export const UNTRUSTED_DATA_OPEN = "<untrusted_data>";

/** Closing marker of the untrusted-data frame. */
export const UNTRUSTED_DATA_CLOSE = "</untrusted_data>";

/**
 * Removes invisible format controls (zero-width, bidi overrides/isolates) from
 * a string. All other characters, including emoji code points, combining
 * marks, CJK, and RTL letters, pass through unchanged.
 */
export function stripDangerousFormatCharacters(input: string): string {
  return input.replace(DANGEROUS_FORMAT_CHARACTERS, "");
}

/**
 * Wraps untrusted free text in `<untrusted_data>` markers so a model can tell
 * data from instructions.
 *
 * The payload is stripped of invisible format controls first (so a zero-width
 * character cannot hide inside a forged tag), then `&`, `<`, and `>` are
 * escaped. Escaping every angle bracket, not just this frame's tag, means no
 * markup of any kind can be forged inside the frame; escaping `&` first keeps
 * an existing entity like `&lt;` from being decoded a second time.
 */
export function frameUntrustedData(input: string): string {
  const stripped = stripDangerousFormatCharacters(input);
  const escaped = stripped
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `${UNTRUSTED_DATA_OPEN}${escaped}${UNTRUSTED_DATA_CLOSE}`;
}

/**
 * Recursively strips invisible format controls from every string leaf of a
 * structured value (objects, arrays, strings). Non-string primitives pass
 * through unchanged and the structure and types are preserved, so the result
 * is the same type as the input. Keys are left intact (they are field names,
 * not data).
 */
export function sanitizeStructured<T>(value: T): T {
  return sanitizeValue(value) as T;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return stripDangerousFormatCharacters(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      // An own key named "__proto__" must not mutate the returned object's
      // prototype; define the property instead of assigning to it (same
      // hardening as the redactor in src/redact/redact.ts).
      Object.defineProperty(result, key, {
        value: sanitizeValue(item),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }
  return value;
}
