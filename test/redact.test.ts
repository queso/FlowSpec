import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact";

function redactorWithWarnings() {
  const warnings: string[] = [];
  const redactor = new Redactor((message) => warnings.push(message));
  return { redactor, warnings };
}

describe("Redactor", () => {
  it("replaces every occurrence of an env secret with [REDACTED:NAME]", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("PORTER_BUY_KEY", "sk_live_buy_123456");
    expect(
      redactor.redact(
        "Authorization: Bearer sk_live_buy_123456 and again sk_live_buy_123456",
      ),
    ).toBe(
      "Authorization: Bearer [REDACTED:PORTER_BUY_KEY] and again [REDACTED:PORTER_BUY_KEY]",
    );
  });

  it("labels a secret capture by its variable name", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addCaptureSecret("token", "tok_abcdefghijkl");
    expect(redactor.redact('{"token":"tok_abcdefghijkl"}')).toBe(
      '{"token":"[REDACTED:token]"}',
    );
  });

  it("redacts the JSON-escaped and URL-encoded forms of a secret", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("ODD", 'a"b c/d&e=f');
    expect(redactor.redact(JSON.stringify({ v: 'a"b c/d&e=f' }))).toBe(
      '{"v":"[REDACTED:ODD]"}',
    );
    expect(redactor.redact(`/x?k=${encodeURIComponent('a"b c/d&e=f')}`)).toBe(
      "/x?k=[REDACTED:ODD]",
    );
    expect(
      redactor.redact(`/x?${new URLSearchParams({ k: 'a"b c/d&e=f' })}`),
    ).toBe("/x?k=[REDACTED:ODD]");
  });

  it("matches percent escapes in either case, and nothing else", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "abcd/efgh");
    expect(redactor.redact("abcd%2Fefgh abcd%2fefgh")).toBe(
      "[REDACTED:KEY] [REDACTED:KEY]",
    );
    expect(redactor.redact("ABCD%2fefgh")).toBe("ABCD%2fefgh");
  });

  it("redacts the values inside a secret object, however the JSON is spaced", () => {
    const { redactor, warnings } = redactorWithWarnings();
    const value = {
      token: "tok_abcdefghijkl",
      nested: [{ account: 1234567890123 }],
      pin: "12",
    };
    redactor.addCaptureSecret("session", value);
    const output = redactor.redact(JSON.stringify(value, null, 2));
    expect(output).not.toContain("tok_abcdefghijkl");
    expect(output).not.toContain("1234567890123");
    expect(warnings).toEqual([
      "Warning: a value inside {session} is shorter than 8 characters, so its value is not redacted from output",
    ]);
  });

  it("redacts a config header's value and its bare credential, but not content headers", () => {
    const { redactor, warnings } = redactorWithWarnings();
    redactor.addConfigHeader("Authorization", "Bearer cfg-token-1");
    redactor.addConfigHeader("Accept", "application/json");
    redactor.addConfigHeader("x-env", "qa");
    expect(
      redactor.redact("Bearer cfg-token-1, cfg-token-1, application/json, qa"),
    ).toBe(
      "[REDACTED:Authorization], [REDACTED:Authorization], application/json, qa",
    );
    expect(warnings).toEqual([]);
  });

  it("redacts a config header the way it is sent, without surrounding whitespace", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addConfigHeader("x-token", "  header-value-1234 ");
    redactor.addConfigHeader("authorization", " Bearer credential-5678 ");
    expect(redactor.redact("got header-value-1234")).toBe(
      "got [REDACTED:x-token]",
    );
    expect(redactor.redact("got credential-5678.")).toBe(
      "got [REDACTED:authorization].",
    );
  });

  it("registers a secret that holds an unpaired surrogate", () => {
    const { redactor } = redactorWithWarnings();
    const value = "broken-\ud800-value";
    redactor.addCaptureSecret("creds", { token: value });
    expect(redactor.redact(`x ${value} y`)).toBe("x [REDACTED:creds] y");
  });

  it("redacts the start of a secret in front of a truncation marker", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "QZXV9secretABC");
    expect(redactor.redact("out QZXV9sec[truncated] end")).toBe(
      "out [REDACTED:KEY][truncated] end",
    );
    expect(redactor.redact("out QZX[truncated]")).toBe("out QZX[truncated]");
    expect(redactor.redact("out QZXV9sec")).toBe("out QZXV9sec");
  });

  it("redacts the start of a URL-encoded secret in either hex case", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "ab/cd+ef/gh==SECRET-0123456789");
    const upper = "ab%2Fcd%2Bef%2Fgh%3D%3DSECR";
    for (const cut of [
      upper,
      upper.toLowerCase().replace("secr", "SECR"),
      "ab%2fcd%2bef%2",
      "ab%2fcd%2bef%2fgh%3",
    ]) {
      expect(redactor.redact(`v=${cut}[truncated]`)).toBe(
        "v=[REDACTED:KEY][truncated]",
      );
    }
  });

  it("matches a secret that follows a percent sign", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "abcdef0123");
    expect(redactor.redact("%abcdef0123 %2fabcdef0123 %2")).toBe(
      "%[REDACTED:KEY] %2f[REDACTED:KEY] %2",
    );
  });

  it("redacts a secret of a million characters", () => {
    const { redactor } = redactorWithWarnings();
    const text = "SECRET line, with symbols\n".repeat(40_000);
    redactor.addCaptureSecret("report", text);
    for (const form of [
      text,
      JSON.stringify(text).slice(1, -1),
      encodeURIComponent(text),
      encodeURIComponent(text).replace(/%2C/g, "%2c"),
    ]) {
      expect(redactor.redact(`before ${form} after`)).toBe(
        "before [REDACTED:report] after",
      );
    }
  });

  it("redacts a number that is a secret and leaves other numbers alone", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addCaptureSecret("account", 1234567890123);
    expect(
      redactor.redactDeep({ account: 1234567890123, status: 500 }),
    ).toEqual({ account: "[REDACTED:account]", status: 500 });
  });

  it("replaces a longer secret before a shorter one it contains", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("SHORTER", "abcdefgh");
    redactor.addEnvSecret("LONGER", "abcdefgh-ijkl");
    expect(redactor.redact("abcdefgh-ijkl abcdefgh")).toBe(
      "[REDACTED:LONGER] [REDACTED:SHORTER]",
    );
  });

  it("does not redact a value under 8 characters and warns once, naming the variable", () => {
    const { redactor, warnings } = redactorWithWarnings();
    redactor.addEnvSecret("PIN", "1234");
    redactor.addEnvSecret("PIN", "1234");
    redactor.addCaptureSecret("code", 42);
    expect(redactor.redact("pin 1234 code 42")).toBe("pin 1234 code 42");
    expect(warnings).toEqual([
      "Warning: {env.PIN} is shorter than 8 characters, so its value is not redacted from output",
      "Warning: {code} is shorter than 8 characters, so its value is not redacted from output",
    ]);
  });

  it("redacts every string inside a nested value without mutating it", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "secret-value-1");
    const original = {
      message: "expected secret-value-1",
      request: { headers: { authorization: "Bearer secret-value-1" } },
      list: ["secret-value-1", 3],
    };
    const redacted = redactor.redactDeep(original);
    expect(redacted).toEqual({
      message: "expected [REDACTED:KEY]",
      request: { headers: { authorization: "Bearer [REDACTED:KEY]" } },
      list: ["[REDACTED:KEY]", 3],
    });
    expect(original.message).toBe("expected secret-value-1");
  });

  it("redacts a secret inside an object's key", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addEnvSecret("KEY", "secret-value-1");
    expect(redactor.redactDeep({ "/a/secret-value-1": { ok: 1 } })).toEqual({
      "/a/[REDACTED:KEY]": { ok: 1 },
    });
  });

  it("redacts a non-string secret by its string form", () => {
    const { redactor } = redactorWithWarnings();
    redactor.addCaptureSecret("account", 1234567890123);
    expect(redactor.redact("account 1234567890123")).toBe(
      "account [REDACTED:account]",
    );
  });
});
