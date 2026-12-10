// Pre-publish checks on a lease-produced patch. The lease is untrusted: its
// patch is read, never executed. Findings name a rule and a location only;
// they never echo the matched text, so a report cannot leak what it found.

export const MAX_PATCH_BYTES = 5 * 1024 * 1024;

const CONTENT_RULES = [
  ["private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["api-key", /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35})/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["bearer-header", /\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ["url-credentials", /\bhttps?:\/\/[^\s/:@]+:[^\s/@]{6,}@[^\s/]+/i],
  ["secret-assignment", /\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key)["']?\s*[:=]\s*["'][^"'\s$<{][^"'\s]{15,}["']/i],
];

// Files that hold credentials by convention (matched on the final path part).
const PATH_RULES = [
  ["credential-file", /^(?:\.env(?:\..*)?|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.dockercfg|id_(?:rsa|dsa|ecdsa|ed25519)|hosts\.yml|credentials(?:\.json)?|.*\.(?:pem|p12|pfx|key|keystore|jks))$/i, /^\.env\.(?:example|sample|template)$/i],
];

// Paths a lease patch may not touch without an explicit allow: CI definitions
// run with repository secrets as soon as a branch is pushed.
const SENSITIVE_PREFIXES = [".github/", ".git/"];

export function scanPatch(text, { allow = [] } = {}) {
  const findings = [];
  const add = (rule, file, line) => { if (!allow.includes(rule)) findings.push({ rule, file, ...(line ? { line } : {}) }); };
  const files = [];
  let file = null;
  let newLine = 0;
  let binary = false;
  for (const raw of text.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (header) {
      file = header[2];
      files.push(file);
      binary = false;
      newLine = 0;
      checkPath(file, add);
      continue;
    }
    if (raw.startsWith("GIT binary patch")) { binary = true; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) { newLine = Number(hunk[1]) - 1; continue; }
    if (binary || !file) continue;
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (raw.startsWith("+")) {
      newLine += 1;
      for (const [rule, pattern] of CONTENT_RULES) if (pattern.test(raw)) add(rule, file, newLine);
    } else if (raw.startsWith(" ")) newLine += 1;
  }
  return { files, findings };
}

export function scanText(text, label, { allow = [] } = {}) {
  const findings = [];
  for (const [rule, pattern] of CONTENT_RULES) if (!allow.includes(rule) && pattern.test(text)) findings.push({ rule, file: label });
  return findings;
}

function checkPath(path, add) {
  const parts = path.split("/");
  if (path.startsWith("/") || parts.includes("..")) add("unsafe-path", path);
  for (const prefix of SENSITIVE_PREFIXES) if (path.startsWith(prefix) || path + "/" === prefix) add(prefix === ".git/" ? "git-dir-path" : "ci-config-path", path);
  const name = parts.at(-1);
  for (const [rule, pattern, except] of PATH_RULES) if (pattern.test(name) && !(except && except.test(name))) add(rule, path);
}
