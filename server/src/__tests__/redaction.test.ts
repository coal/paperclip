import { describe, expect, it } from "vitest";
import { REDACTED_EVENT_VALUE, redactEventPayload, redactSensitiveText, sanitizeRecord } from "../redaction.js";

describe("redaction", () => {
  it("redacts sensitive keys and nested secret values", () => {
    const input = {
      apiKey: "abc123",
      nested: {
        AUTH_TOKEN: "token-value",
        safe: "ok",
      },
      env: {
        OPENAI_API_KEY: "sk-openai",
        OPENAI_API_KEY_REF: {
          type: "secret_ref",
          secretId: "11111111-1111-1111-1111-111111111111",
        },
        OPENAI_API_KEY_PLAIN: {
          type: "plain",
          value: "sk-plain",
        },
        PAPERCLIP_API_URL: "http://localhost:3100",
      },
    };

    const result = sanitizeRecord(input);

    expect(result.apiKey).toBe(REDACTED_EVENT_VALUE);
    expect(result.nested).toEqual({
      AUTH_TOKEN: REDACTED_EVENT_VALUE,
      safe: "ok",
    });
    expect(result.env).toEqual({
      OPENAI_API_KEY: REDACTED_EVENT_VALUE,
      OPENAI_API_KEY_REF: {
        type: "secret_ref",
        secretId: "11111111-1111-1111-1111-111111111111",
      },
      OPENAI_API_KEY_PLAIN: {
        type: "plain",
        value: REDACTED_EVENT_VALUE,
      },
      PAPERCLIP_API_URL: "http://localhost:3100",
    });
  });

  it("redacts jwt-looking values even when key name is not sensitive", () => {
    const input = {
      session: "aaa.bbb.ccc",
      normal: "plain",
    };

    const result = sanitizeRecord(input);

    expect(result.session).toBe(REDACTED_EVENT_VALUE);
    expect(result.normal).toBe("plain");
  });

  it("redacts payload objects while preserving null", () => {
    expect(redactEventPayload(null)).toBeNull();
    expect(redactEventPayload({ password: "hunter2", safe: "value" })).toEqual({
      password: REDACTED_EVENT_VALUE,
      safe: "value",
    });
  });

  it("redacts common secret shapes from unstructured text", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const githubToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const input = [
      "Authorization: Bearer live-bearer-token-value",
      `payload {"apiKey":"json-secret-value"}`,
      `paperclip {"PAPERCLIP_API_KEY":"paperclip-json-secret"}`,
      `escaped {\\"apiKey\\":\\"escaped-json-secret\\"}`,
      `export PAPERCLIP_API_KEY='paperclip-shell-secret'`,
      `GITHUB_TOKEN=${githubToken}`,
      `session=${jwt}`,
    ].join("\n");

    const result = redactSensitiveText(input);

    expect(result).toContain(REDACTED_EVENT_VALUE);
    expect(result).not.toContain("live-bearer-token-value");
    expect(result).not.toContain("json-secret-value");
    expect(result).not.toContain("paperclip-json-secret");
    expect(result).not.toContain("escaped-json-secret");
    expect(result).not.toContain("paperclip-shell-secret");
    expect(result).not.toContain(githubToken);
    expect(result).not.toContain(jwt);
  });

  it("redacts inline secrets from command metadata without hiding safe command text", () => {
    const input = {
      command: "custom-acp --token ghp_example_secret env OPENAI_API_KEY=sk-live-example custom-acp",
      commandArgs: ["--safe", "ok", "--token", "ghp_arg_secret", "--api-key=sk-inline-example"],
      env: {
        PAPERCLIP_RESOLVED_COMMAND: "env OPENAI_API_KEY=sk-live-example custom-acp --token ghp_example_secret",
        SAFE_VALUE: "visible",
      },
    };

    const result = redactEventPayload(input);

    expect(result?.command).toBe(
      `custom-acp --token ${REDACTED_EVENT_VALUE} env OPENAI_API_KEY=${REDACTED_EVENT_VALUE} custom-acp`,
    );
    expect(result?.commandArgs).toEqual([
      "--safe",
      "ok",
      "--token",
      REDACTED_EVENT_VALUE,
      `--api-key=${REDACTED_EVENT_VALUE}`,
    ]);
    expect(result?.env).toEqual({
      PAPERCLIP_RESOLVED_COMMAND:
        `env OPENAI_API_KEY=${REDACTED_EVENT_VALUE} custom-acp --token ${REDACTED_EVENT_VALUE}`,
      SAFE_VALUE: "visible",
    });
  });

  it("redacts non-string command args after secret flags", () => {
    const result = redactEventPayload({
      commandArgs: ["--api-key", { nested: "secret-value" }, "safe-next"],
    });

    expect(result?.commandArgs).toEqual(["--api-key", REDACTED_EVENT_VALUE, "safe-next"]);
  });

  it("does not treat bare args payloads as command args", () => {
    const result = redactEventPayload({
      args: ["--api-key", "not-a-command-secret"],
      argv: ["--api-key", "command-secret"],
    });

    expect(result?.args).toEqual(["--api-key", "not-a-command-secret"]);
    expect(result?.argv).toEqual(["--api-key", REDACTED_EVENT_VALUE]);
  });
});

// SYN-2884: the run-log capture path has applied `redactSensitiveText` since
// 2026-05-17, yet 4.9 GB of `run-logs/*.ndjson` still accumulated live
// credentials. The wiring was never the defect -- the value-shape catalogue
// was. It covered `sk-`, `gh[pousr]_`, JWTs and `Authorization: Bearer`, and
// everything else was field-name-driven, so a BARE literal in prose or a
// markdown table (the shape agent stdout actually takes) walked straight
// through. These cases are the measured corpus, by vendor shape.
//
// Every literal below is SYNTHETIC -- hand-built to match a shape. No real
// credential appears in this file.
//
// Three of them are assembled by `j(...)` rather than written contiguously,
// and that is load-bearing, not style. GitHub push protection refused this
// whole branch (GH013) on exactly three shapes -- the Stripe LIVE secret, the
// Slack bot token and the Slack incoming webhook -- because those provider
// patterns are pure regex with no checksum arm, so a synthetic body matches
// them just as well as a real one. The other twelve pass untouched: their
// real-world formats embed a checksum (github_pat_, ghp_, dop_v1_, npm_) or
// are documented example values (AKIA/ASIA), and a hand-built body cannot
// satisfy that arm. Splitting the prefix leaves the assembled VALUE
// byte-identical -- every assertion below is unchanged -- while the bytes on
// disk carry no contiguous match.
//
// DO NOT RE-INLINE THESE. The guard test at the bottom of this describe reads
// this file back and fails if you do; that is cheaper than discovering it as
// an unpushable branch. If push protection ever flags a fourth shape, split it
// the same way and add its needle to SCANNER_TRIPPING.
describe("redaction: bare vendor credential literals (SYN-2884)", () => {
  const j = (...parts: string[]) => parts.join("");

  const SYNTHETIC: Array<[string, string]> = [
    ["Google OAuth client secret", "GOCSPX-aB3dEfGhIjKlMnOpQrStUvWx"],
    ["Synaptiq ak_live_", "ak_live_7ZZ3Uv0000000000000000000000000000qF4n"],
    ["Stripe LIVE secret", j("sk_", "live_51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")],
    ["Stripe LIVE publishable", "pk_live_51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
    [
      "GitHub fine-grained PAT",
      "github_pat_11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPqRsTuV",
    ],
    ["AWS access key id", "AKIAIOSFODNN7EXAMPLE"],
    ["AWS STS temporary key id", "ASIAIOSFODNN7EXAMPLE"],
    ["Slack bot token", j("xox", "b-123456789012-123456789012-aBcDeFgHiJkLmNoPqRsT")],
    ["Slack user token", "xoxp-123456789012-123456789012-123456789012-aBcDeFgHiJkLmNoPqRsTuVwXyZ01"],
    ["Slack app token", `xapp-1-A01BCDEFGHI-1234567890123-${"a".repeat(64)}`],
    [
      "Slack incoming webhook",
      j("https://hooks.slack.", "com/services/T00000000/B00000000/aBcDeFgHiJkLmNoPqRsTuVwX"),
    ],
    ["DigitalOcean PAT", `dop_v1_${"0123456789abcdef".repeat(4)}`],
    ["npm automation token", "npm_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"],
    // controls: these two were the only shapes the original table caught
    ["OpenAI key (control)", "sk-aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"],
    ["GitHub classic PAT (control)", "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"],
  ];

  for (const [label, value] of SYNTHETIC) {
    it(`redacts a bare ${label} in prose`, () => {
      const line = `2026-07-27T12:00:00Z stdout | the value is ${value} and that is all`;
      expect(redactSensitiveText(line)).not.toContain(value);
    });

    it(`redacts a bare ${label} in a markdown table cell`, () => {
      const table = `| prefix | value |\n|---|---|\n| x | ${value} |`;
      expect(redactSensitiveText(table)).not.toContain(value);
    });
  }

  it("redacts a whole PEM private key block, not just the banner", () => {
    const body = "MIIEowIBAAKCAQEAvR7f0000000000000000000000000000000000000000";
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    expect(redactSensitiveText(`key follows:\n${pem}\ndone`)).not.toContain(body);
  });

  // The false-positive arm. Redaction that corrupts debugging output gets
  // turned off, so the write-path table stays anchored and prefix-only --
  // entropy detection lives in the offline sweep, never here.
  it("leaves non-credential high-entropy text intact", () => {
    const benign = [
      "commit 516e1418aab2c4d9f0e1b3a5c7d9e1f3a5b7c9d1",
      "run d5e934e8-b1a1-4a9c-b59a-798ce55f098f finished",
      "The secret sauce here is that the index is append-only.",
      "image: registry.digitalocean.com/synova/settlement:v1.4.2-rc3",
      "/Volumes/Apps/agent-work/syn2884/wt/server/src/redaction.ts",
      "sha256:efeafe9468f2aabbccddeeff00112233445566778899aabbccddeeff0011",
    ];
    for (const line of benign) expect(redactSensitiveText(line)).toBe(line);
  });

  // SYN-2884 / SYN-2963 s6. This file is a corpus of credential SHAPES, so it
  // is permanently one careless edit away from being unpushable: GitHub push
  // protection rejects the whole branch (GH013) and the only in-band escape is
  // a bypass URL, i.e. a human deliberately overriding secret scanning to land
  // a test fixture. That trade should never be on the table, so the invariant
  // is enforced here rather than left to the comment above.
  //
  // The needles are assembled the same way the fixtures are -- writing them
  // contiguously would make this guard trip on itself.
  it("keeps scanner-tripping shapes out of its own source bytes", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");

    const SCANNER_TRIPPING: Array<[string, string[]]> = [
      ["Stripe live secret", ["sk_", "live_5"]],
      ["Slack bot token", ["xox", "b-1234"]],
      ["Slack incoming webhook", ["hooks.slack.", "com/services/"]],
    ];

    for (const [label, parts] of SCANNER_TRIPPING) {
      const needle = parts.join("");
      // Positive control: the shape must still reach redactSensitiveText as a
      // real value, or this guard would pass on a file that dropped the case.
      expect(SYNTHETIC.some(([, value]) => value.includes(needle))).toBe(true);
      expect(
        source.includes(needle),
        `${label} is written contiguously in this file; push protection will refuse the branch. Split it with j().`,
      ).toBe(false);
    }
  });
});
