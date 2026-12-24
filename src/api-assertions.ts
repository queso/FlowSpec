/**
 * Evaluates api-surface assertions (status, json, header, latency_under)
 * against one HTTP response. Assertion values arrive with their templates
 * already resolved (src/api-runner.ts does that before the request is sent).
 *
 * Comparison for json `equals` and `in` is src/matchers.ts's deepEqual, the
 * same strict equality the CLI surface's json_output uses: "1.25" never
 * equals 1.25. Paths resolve with the same dot-path resolver.
 */

import { boundedExcerpt, deepEqual, resolvePath } from "./matchers.js";
import type { ApiAssertion } from "./types.js";

/** How much of a response body a failure quotes back. */
export const BODY_EXCERPT_BYTES = 500;

const TRUNCATION_MARKER = "[truncated]";

/** Replaces secrets in a string; the identity when there are none. */
export type Redact = (text: string) => string;

const noRedaction: Redact = (text) => text;

/**
 * The first BODY_EXCERPT_BYTES bytes of `text`, marked when cut.
 *
 * `redact` runs on the whole text before it is cut. Redacting afterwards
 * cannot work: a secret that straddles the cut point is no longer a whole
 * occurrence, so its first bytes would be printed.
 */
export function bodyExcerpt(
  text: string,
  redact: Redact = noRedaction,
): string {
  const redacted = redact(redactJsonStrings(text, redact));
  const bytes = Buffer.from(redacted, "utf-8");
  if (bytes.length <= BODY_EXCERPT_BYTES) {
    return redacted;
  }
  return `${bytes.subarray(0, BODY_EXCERPT_BYTES).toString("utf-8")}${TRUNCATION_MARKER}`;
}

/**
 * Redact the decoded value of each string in a JSON body.
 *
 * JSON allows several spellings of one string: PHP writes "/" as "\/", and
 * any character can be a \u escape. A secret spelled another way than
 * JSON.stringify spells it does not match in the raw text. Strings that hold
 * no secret, and text that is not JSON, are returned as they were.
 */
function redactJsonStrings(text: string, redact: Redact): string {
  if (!text.includes("\\") || !parseBody(text).ok) {
    return text;
  }
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => {
    if (!literal.includes("\\")) {
      return literal;
    }
    const decoded: string = JSON.parse(literal);
    const redacted = redact(decoded);
    return redacted === decoded ? literal : JSON.stringify(redacted);
  });
}

export interface ApiResponseSnapshot {
  status: number;
  headers: Headers;
  body: string;
  /** Milliseconds from sending the request to having read the whole body. */
  latencyMs: number;
}

export type ParsedBody = { ok: true; value: unknown } | { ok: false };

/**
 * Parse a response body as JSON without throwing. The parser's message is
 * dropped: it can quote the first few characters of the body, and part of a
 * secret is not recognized by redaction.
 */
export function parseBody(body: string): ParsedBody {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** "a number", "an object", "null". */
function describeType(value: unknown): string {
  const name = typeName(value);
  if (name === "null") return name;
  return /^[aeiou]/.test(name) ? `an ${name}` : `a ${name}`;
}

function evaluateJson(
  json: Extract<ApiAssertion, { json: unknown }>["json"],
  response: ApiResponseSnapshot,
  parsed: ParsedBody,
  redact: Redact,
): string | undefined {
  const path = json.path ?? "$";

  // JSON rendering, so a string's quotes show and "1" reads differently
  // from 1. Redacted before it is bounded, for the reason bodyExcerpt gives.
  const show = (value: unknown): string =>
    boundedExcerpt(redact(JSON.stringify(value) ?? String(value)));

  if (!parsed.ok) {
    return `json ${path}: response body is not valid JSON. First ${BODY_EXCERPT_BYTES} bytes: ${bodyExcerpt(response.body, redact)}`;
  }

  const resolved = resolvePath(parsed.value, path);

  if (json.exists !== undefined) {
    if (json.exists && !resolved.found) {
      return `json ${path} does not exist`;
    }
    if (!json.exists && resolved.found) {
      return `json ${path} exists: got ${show(resolved.value)}`;
    }
    return undefined;
  }

  if (!resolved.found) {
    return `json ${path} was not found in the response body`;
  }
  const actual = resolved.value;

  if (Object.hasOwn(json, "equals")) {
    if (deepEqual(actual, json.equals)) {
      return undefined;
    }
    const expectedType = typeName(json.equals);
    const actualType = typeName(actual);
    return expectedType === actualType
      ? `json ${path} expected ${show(json.equals)} but got ${show(actual)}`
      : `json ${path} expected ${show(json.equals)} (${expectedType}) but got ${show(actual)} (${actualType})`;
  }

  if (json.in !== undefined) {
    if (json.in.some((candidate) => deepEqual(actual, candidate))) {
      return undefined;
    }
    return `json ${path} expected one of ${show(json.in)} but got ${show(actual)}`;
  }

  if (json.matches !== undefined) {
    if (typeof actual !== "string") {
      return `json ${path} is ${describeType(actual)}, but matches needs a string: got ${show(actual)}`;
    }
    if (new RegExp(json.matches).test(actual)) {
      return undefined;
    }
    return `json ${path} did not match pattern "${json.matches}": got ${show(actual)}`;
  }

  return `json ${path} has no comparison (equals, in, matches or exists)`;
}

const COOKIE_VALUE_PLACEHOLDER = "[cookie value]";

/**
 * A header's value as output shows it. A cookie keeps its name and its
 * attributes but not its value: a session cookie is a credential, and a flow
 * cannot capture one and so cannot mark it `secret`.
 */
export function printableHeader(name: string, value: string): string {
  const nameOnly = (cookie: string) =>
    `${/^[^=]*(?==)/.exec(cookie)?.[0] ?? ""}=${COOKIE_VALUE_PLACEHOLDER}`;

  switch (name.toLowerCase()) {
    case "cookie":
      return value.split(";").map(nameOnly).join(";");
    case "set-cookie": {
      const [cookie, ...attributes] = value.split(";");
      return (
        [nameOnly(cookie), ...attributes]
          .join(";")
          // Early Node 18 joins several Set-Cookie headers with ", ".
          .replace(/(,\s*[^=;,\s]+)=[^;]*/g, `$1=${COOKIE_VALUE_PLACEHOLDER}`)
      );
    }
    default:
      return value;
  }
}

/** Response headers as a failure prints them; repeated ones are joined. */
export function printableHeaders(headers: Headers): Record<string, string> {
  const printable = new Map<string, string>();
  for (const [name, value] of headers.entries()) {
    const shown = printableHeader(name, value);
    const earlier = printable.get(name);
    printable.set(name, earlier === undefined ? shown : `${earlier}, ${shown}`);
  }
  return Object.fromEntries(printable);
}

function evaluateHeader(
  header: Extract<ApiAssertion, { header: unknown }>["header"],
  response: ApiResponseSnapshot,
): string | undefined {
  const actual = response.headers.get(header.name);
  if (actual === null) {
    return `Response header "${header.name}" is missing`;
  }
  const shown = printableHeaders(response.headers)[header.name.toLowerCase()];
  if (header.equals !== undefined && actual !== header.equals) {
    return `Response header "${header.name}" expected "${header.equals}" but got "${shown}"`;
  }
  if (header.contains !== undefined && !actual.includes(header.contains)) {
    return `Response header "${header.name}" expected to contain "${header.contains}" but got "${shown}"`;
  }
  return undefined;
}

/**
 * Check one assertion against `response`. Returns a failure message, or
 * undefined when it passes. `parsed` is the body parsed once per response.
 * `redact` is applied to every body and value before it is excerpted.
 */
export function evaluateApiAssertion(
  assertion: ApiAssertion,
  response: ApiResponseSnapshot,
  parsed: ParsedBody,
  redact: Redact = noRedaction,
): string | undefined {
  if ("status" in assertion) {
    return response.status === assertion.status
      ? undefined
      : `Expected status ${assertion.status} but got ${response.status}. Body: ${bodyExcerpt(response.body, redact)}`;
  }
  if ("json" in assertion) {
    return evaluateJson(assertion.json, response, parsed, redact);
  }
  if ("header" in assertion) {
    return evaluateHeader(assertion.header, response);
  }
  if ("latency_under" in assertion) {
    return response.latencyMs < assertion.latency_under
      ? undefined
      : `Response took ${response.latencyMs}ms, expected under ${assertion.latency_under}ms`;
  }
  return "Unrecognized api assertion shape";
}
