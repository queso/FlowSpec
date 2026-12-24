/**
 * Secret redaction for run output.
 *
 * Every value a flow reads through `{env.NAME}`, and every capture marked
 * `secret: true`, is a secret for the rest of the run. Before output is
 * written, each occurrence of a secret is replaced with `[REDACTED:NAME]`.
 *
 * Config-level header values are secrets too, unless the header only
 * describes content (see NON_SECRET_HEADERS).
 *
 * Values shorter than MIN_REDACTABLE_LENGTH are not redacted: replacing a
 * short substring everywhere would mangle unrelated output. A warning naming
 * the variable is emitted instead, once per variable.
 */

export const MIN_REDACTABLE_LENGTH = 8;

/**
 * Config headers whose values are ordinary text. Redacting `application/json`
 * everywhere would make a failure report unreadable.
 */
const NON_SECRET_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "user-agent",
]);

/** What the excerpt helpers append where they cut a text. */
const TRUNCATION_MARKER = "[truncated]";

/**
 * The shortest start of a secret that is redacted in front of a truncation
 * marker. Anything shorter matches ordinary text too often.
 */
const MIN_CUT_LENGTH = 4;

interface Secret {
  label: string;
  /** The forms the value can take in output: raw, JSON-escaped, URL-encoded. */
  forms: string[];
}

interface Replacement {
  form: string;
  /** `form` after foldEscapes; undefined when it holds no percent escape. */
  folded?: string;
  label: string;
}

function secretString(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Every string and number inside an object or array. */
function* scalarMembers(value: unknown): Generator<string | number> {
  if (typeof value === "string" || typeof value === "number") {
    yield value;
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      yield* scalarMembers(item);
    }
  }
}

/**
 * `text` with the hex digits of its percent escapes in upper case, because
 * `%2F` and `%2f` encode the same byte. An escape cut to one digit counts
 * too. The length does not change, so an index in one fits the other.
 */
function foldEscapes(text: string): string {
  return text.includes("%")
    ? text.replace(/%[0-9A-Fa-f]{1,2}/g, (match) => match.toUpperCase())
    : text;
}

/**
 * Replace every occurrence of a secret's form in `text`. `foldedText` is
 * foldEscapes(text), so percent escapes match in either case. Plain string
 * search: a pattern built from a long secret can exceed the engine's limit,
 * and that error quotes the pattern.
 */
function replaceForm(
  text: string,
  foldedText: string,
  { form, folded, label }: Replacement,
): string {
  const marker = `[REDACTED:${label}]`;
  const exact = text.split(form).join(marker);
  if (folded === undefined) {
    return exact;
  }
  const haystack = exact === text ? foldedText : foldEscapes(exact);
  let result = "";
  let from = 0;
  for (
    let at = haystack.indexOf(folded);
    at !== -1;
    at = haystack.indexOf(folded, from)
  ) {
    result += exact.slice(from, at) + marker;
    from = at + folded.length;
  }
  return result + exact.slice(from);
}

/** Where `text` ends in the first part of `form`; its length when it does not. */
function cutStart(text: string, form: string): number {
  const head = form.slice(0, MIN_CUT_LENGTH);
  let at = text.indexOf(head, text.length - form.length + 1);
  while (at !== -1 && !form.startsWith(text.slice(at))) {
    at = text.indexOf(head, at + 1);
  }
  return at === -1 ? text.length : at;
}

function encodedForms(value: string): string[] {
  const forms = new Set([
    value,
    JSON.stringify(value).slice(1, -1),
    new URLSearchParams({ v: value }).toString().slice(2),
  ]);
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // An unpaired surrogate, which JSON allows, has no percent-encoded form.
  }
  return [...forms];
}

/** `value` as an HTTP header carries it, without surrounding whitespace. */
function headerForm(value: string): string {
  return value.replace(/^[\t\n\r ]+/, "").replace(/[\t\n\r ]+$/, "");
}

export class Redactor {
  private readonly secrets: Secret[] = [];
  /** Every form of every secret, longest first; rebuilt after a new secret. */
  private replacements: Replacement[] | undefined;
  private readonly seenLabels = new Set<string>();
  private readonly warnedReferences = new Set<string>();

  constructor(
    private readonly warn: (message: string) => void = (message) =>
      console.error(message),
  ) {}

  /** Register the value of `{env.NAME}`. */
  addEnvSecret(name: string, value: unknown): void {
    this.add(name, `{env.${name}}`, value);
  }

  /**
   * Register the value of a capture marked `secret: true`. For an object or
   * array, each string and number inside it is registered as well: the
   * response body can hold the same object with different whitespace, which
   * the compact JSON form would not match.
   */
  addCaptureSecret(name: string, value: unknown): void {
    this.add(name, `{${name}}`, value);
    if (value !== null && typeof value === "object") {
      for (const member of scalarMembers(value)) {
        this.add(name, `a value inside {${name}}`, member);
      }
    }
  }

  /**
   * Register a config-level header's value, and the credential alone when it
   * follows an auth scheme, since a server can reflect either. A short value
   * is skipped without a warning: the header was not declared a secret.
   */
  addConfigHeader(name: string, value: string): void {
    if (NON_SECRET_HEADERS.has(name.toLowerCase())) {
      return;
    }
    const credential = /^(?:Basic|Bearer|Token)\s+(.+)$/i.exec(
      headerForm(value),
    )?.[1];
    for (const text of credential ? [value, credential] : [value]) {
      if (text.length >= MIN_REDACTABLE_LENGTH) {
        this.add(name, name, text);
      }
    }
  }

  private add(label: string, reference: string, value: unknown): void {
    const text = secretString(value);

    if (text.length < MIN_REDACTABLE_LENGTH) {
      if (!this.warnedReferences.has(reference)) {
        this.warnedReferences.add(reference);
        this.warn(
          `Warning: ${reference} is shorter than ${MIN_REDACTABLE_LENGTH} characters, so its value is not redacted from output`,
        );
      }
      return;
    }

    const key = `${label}\0${text}`;
    if (this.seenLabels.has(key)) {
      return;
    }
    this.seenLabels.add(key);
    const forms = encodedForms(text);
    const sent = headerForm(text);
    if (sent !== text && sent.length >= MIN_REDACTABLE_LENGTH) {
      forms.push(...encodedForms(sent));
    }
    this.secrets.push({ label, forms });
    this.replacements = undefined;
  }

  /** Replace every known secret in `text`, longest first. */
  redact(text: string): string {
    this.replacements ??= this.secrets
      .flatMap(({ label, forms }) =>
        forms.map((form) => ({
          form,
          label,
          ...(/%[0-9A-Fa-f]/.test(form) ? { folded: foldEscapes(form) } : {}),
        })),
      )
      .sort((a, b) => b.form.length - a.form.length);
    const replacements = this.replacements;

    let result = text;
    let foldedText = foldEscapes(text);
    for (const replacement of replacements) {
      const replaced = replaceForm(result, foldedText, replacement);
      if (replaced !== result) {
        result = replaced;
        foldedText = foldEscapes(replaced);
      }
    }
    return this.redactCutSecrets(result, replacements);
  }

  /**
   * Replace the start of a secret that was cut off by an excerpt. The CLI
   * surface bounds its output before it reaches the redactor, so a secret
   * across the cut is no longer a whole occurrence.
   */
  private redactCutSecrets(
    text: string,
    replacements: readonly Replacement[],
  ): string {
    const parts = text.split(TRUNCATION_MARKER);
    const last = parts.pop() ?? "";
    const cleaned = parts.map((part) => {
      const foldedPart = foldEscapes(part);
      let cut = { at: part.length, label: "" };
      for (const { form, folded, label } of replacements) {
        const at = Math.min(
          cutStart(part, form),
          folded === undefined ? part.length : cutStart(foldedPart, folded),
        );
        if (at < cut.at) {
          cut = { at, label };
        }
      }
      return cut.at < part.length
        ? `${part.slice(0, cut.at)}[REDACTED:${cut.label}]`
        : part;
    });
    return [...cleaned, last].join(TRUNCATION_MARKER);
  }

  /**
   * A copy of `value` with every string inside it redacted. A number that
   * contains a secret becomes the redacted string.
   */
  redactDeep<T>(value: T): T {
    return this.walk(value) as T;
  }

  private walk(value: unknown): unknown {
    if (typeof value === "string") {
      return this.redact(value);
    }
    if (typeof value === "number") {
      const text = String(value);
      const redacted = this.redact(text);
      return redacted === text ? value : redacted;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.walk(item));
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.redact(key),
          this.walk(item),
        ]),
      );
    }
    return value;
  }
}
