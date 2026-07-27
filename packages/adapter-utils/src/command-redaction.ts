export const REDACTED_COMMAND_TEXT_VALUE = "***REDACTED***";

const SECRET_NAME_PATTERN =
  String.raw`[A-Za-z0-9_-]*(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization|bearer|secret|passwd|password|credential|jwt|private[-_]?key|cookie|connectionstring)[A-Za-z0-9_-]*`;

const COMMAND_CLI_SECRET_OPTION_RE = new RegExp(
  String.raw`(\B-{1,2}${SECRET_NAME_PATTERN}(?:\s+|=)(["']?))[^\s"'` + "`" + String.raw`]+(\2)`,
  "gi",
);
const COMMAND_ENV_SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`(\b${SECRET_NAME_PATTERN}\s*=\s*)(?:(["'])([^"'` + "`" + String.raw`\r\n]*)\2|([^\s"'` + "`" + String.raw`]+))`,
  "gi",
);
const COMMAND_AUTHORIZATION_BEARER_RE = /(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`]+/gi;
const COMMAND_OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const COMMAND_GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g;
const COMMAND_JWT_RE =
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?\b/g;

// SYN-2884: vendor value shapes that carry no field name and no surrounding
// syntax -- a bare literal in prose or a markdown table. The four patterns
// above are field-name-driven or shaped for a single vendor, so every one of
// the prefixes below walked straight past them into 4.9 GB of run logs.
//
// Every pattern here MUST be anchored, length-bounded and high-specificity.
// This table runs on the run-log hot path; it is a value-shape catalogue, not
// a heuristic. Entropy detection deliberately lives OFF this path, in the
// offline sweep (SYN-2884 sec.1) -- see the CTO ruling on SYN-2884.
const COMMAND_VENDOR_SECRET_RES: readonly RegExp[] = [
  // Google OAuth client secret
  /\bGOCSPX-[A-Za-z0-9_-]{20,60}\b/g,
  // Stripe & Stripe-shaped live/test keys. NOTE: `sk_live_` does NOT match the
  // `sk-` OpenAI pattern above -- different separator.
  /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{16,120}\b/g,
  // GitHub fine-grained PAT (the `gh[pousr]_` pattern above does not cover it)
  /\bgithub_pat_[A-Za-z0-9_]{50,120}\b/g,
  // AWS access key id (long-term + STS temporary)
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Slack bot/user/app/config tokens
  /\bxox[bpars]-[A-Za-z0-9-]{10,80}\b/g,
  /\bxapp-[0-9]-[A-Z0-9]{8,16}-[0-9]{9,16}-[a-f0-9]{40,80}\b/g,
  // Slack incoming webhook (the URL itself is the credential)
  /\bhooks\.slack\.com\/services\/T[A-Za-z0-9]{6,12}\/B[A-Za-z0-9]{6,12}\/[A-Za-z0-9]{20,32}\b/g,
  // Synaptiq / bespoke vendor keys -- found only by the entropy pass on
  // SYN-2844, which is exactly why a prefix catalogue is never coverage.
  /\bak_live_[A-Za-z0-9]{24,64}\b/g,
  // DigitalOcean PAT / registry credential
  /\bdo[pr]_v1_[a-f0-9]{64}\b/g,
  // npm automation token
  /\bnpm_[A-Za-z0-9]{36}\b/g,
];

// PEM private keys are multi-line; redact the whole block, not just the banner.
const COMMAND_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;

// SYN-2884: exported so `server/src/redaction.ts` shares one list instead of
// keeping a second copy. Two hint lists that must agree is the same drift that
// let this class of bug through in the first place -- the vendor table was
// widened here while the server-side prefilter still returned early, so the
// widened table was never reached.
export const COMMAND_SECRET_HINTS = [
  "api",
  "key",
  "token",
  "auth",
  "bearer",
  "secret",
  "pass",
  "credential",
  "jwt",
  "private",
  "cookie",
  "connectionstring",
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  // SYN-2884: keep the cheap prefilter in sync with COMMAND_VENDOR_SECRET_RES,
  // otherwise a chunk carrying only a bare vendor literal returns early
  // unredacted.
  "gocspx-",
  "_live_",
  "_test_",
  "github_pat_",
  "akia",
  "asia",
  "xox",
  "xapp-",
  "hooks.slack.com",
  "dop_v1_",
  "dor_v1_",
  "npm_",
  "-----begin",
] as const;

function maybeContainsSecretText(command: string) {
  const lower = command.toLowerCase();
  return COMMAND_SECRET_HINTS.some((hint) => lower.includes(hint)) || command.includes(".");
}

export function redactCommandText(command: string, redactedValue = REDACTED_COMMAND_TEXT_VALUE): string {
  if (!maybeContainsSecretText(command)) return command;
  let out = command
    .replace(COMMAND_AUTHORIZATION_BEARER_RE, `$1${redactedValue}`)
    .replace(COMMAND_CLI_SECRET_OPTION_RE, `$1${redactedValue}$3`)
    .replace(
      COMMAND_ENV_SECRET_ASSIGNMENT_RE,
      (_match, prefix: string, quote: string | undefined) =>
        quote ? `${prefix}${quote}${redactedValue}${quote}` : `${prefix}${redactedValue}`,
    )
    .replace(COMMAND_OPENAI_KEY_RE, redactedValue)
    .replace(COMMAND_GITHUB_TOKEN_RE, redactedValue)
    .replace(COMMAND_JWT_RE, redactedValue)
    .replace(COMMAND_PRIVATE_KEY_BLOCK_RE, redactedValue);
  // SYN-2884: run last -- the field-name passes above leave bare vendor
  // literals untouched, and these are anchored so order is not load-bearing.
  for (const re of COMMAND_VENDOR_SECRET_RES) out = out.replace(re, redactedValue);
  return out;
}
