// Gateway-side publication of a lease's patch (docs/agent-run/adr-gateway-publish.md).
// Runs on the control host, never on a lease: the lease only returns
// changes.patch; this host applies it to a fresh worktree, pushes the branch
// through a one-shot HTTPS credential helper and opens a draft PR with the
// host's existing gh login. No credential is created, stored or copied.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PATCH_BYTES, scanPatch, scanText } from "./patch-scan.mjs";
import { childEnv, run } from "./proc.mjs";

export const EXIT_REFUSED = 5;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROTECTED_BRANCHES = ["main", "master", "trunk", "develop", "HEAD"];

export class Refused extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// One-shot credential helper: clear every configured helper, then use gh's
// for this single command only. The -c settings die with the process; nothing
// is written to any git config.
export const AUTH_ARGS = Object.freeze(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]);

// Hermetic git: no user/system config (no url.insteadOf rewrite to ssh, no
// stray credential helper), never prompt.
export function gitEnv(base = process.env, extra = {}) {
  return childEnv({ ...base, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GH_PROMPT_DISABLED: "1" }, extra);
}

export function resolveInput({ patch, runDir, lease, resultsRoot }) {
  const given = [patch, runDir, lease].filter(Boolean).length;
  if (given !== 1) throw new Refused("usage", "give exactly one of --patch, --run-dir or --lease");
  if (patch) return { patchPath: patch, leaseId: null };
  let dir = runDir;
  if (lease) {
    const root = resultsRoot ?? process.cwd();
    dir = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name))
      .find((candidate) => {
        try {
          const target = JSON.parse(readFileSync(join(candidate, "receipt.json"), "utf8")).target;
          return target?.leaseId === lease || target?.slug === lease;
        } catch { return false; }
      });
    if (!dir) throw new Refused("no-run", "no agent-run result directory under " + root + " names lease " + lease);
  }
  let receipt;
  try { receipt = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")); } catch { throw new Refused("no-receipt", dir + " has no readable receipt.json"); }
  if (receipt.exitCode !== 0 || receipt.resultsDownloaded !== true) throw new Refused("run-not-clean", "receipt shows exit " + receipt.exitCode + ", resultsDownloaded=" + receipt.resultsDownloaded);
  return { patchPath: join(dir, "out", "changes.patch"), leaseId: receipt.target?.leaseId ?? receipt.target?.slug ?? null, runDir: dir };
}

export function readPatch(path) {
  let stat;
  try { stat = lstatSync(path); } catch { throw new Refused("no-patch", "no patch at " + path); }
  // The lease wrote this file; a symlink could point at any host file.
  if (!stat.isFile()) throw new Refused("no-patch", path + " is not a regular file");
  if (stat.size === 0) throw new Refused("empty-patch", "patch is empty");
  if (stat.size > MAX_PATCH_BYTES) throw new Refused("patch-too-large", "patch is " + stat.size + " bytes; the limit is " + MAX_PATCH_BYTES);
  const buffer = readFileSync(path);
  const text = buffer.toString("utf8");
  if (!/^diff --git /m.test(text)) throw new Refused("empty-patch", "patch has no file changes");
  return { buffer, text, sha256: createHash("sha256").update(buffer).digest("hex") };
}

export function validateTarget({ repo, base, branch }) {
  if (!REPO.test(repo ?? "")) throw new Refused("usage", "--repo must be owner/name");
  const ref = /^(?!-)[A-Za-z0-9._\/-]{1,200}$/;
  if (!ref.test(base ?? "") || !ref.test(branch ?? "")) throw new Refused("usage", "--base and --branch must be plain branch names");
  if (branch === base || PROTECTED_BRANCHES.includes(branch)) throw new Refused("usage", "refusing to publish to branch " + branch);
}

function authorFrom(options, env) {
  return {
    name: options.authorName ?? env.AGENT_RUN_PUBLISH_AUTHOR_NAME ?? "agent-run publish",
    email: options.authorEmail ?? env.AGENT_RUN_PUBLISH_AUTHOR_EMAIL ?? "agent-run@users.noreply.github.com",
  };
}

// publish(): returns a report object; throws Refused for clean refusals.
export async function publish(options, deps = {}) {
  const { runner = run, log = process.stderr, env = process.env } = deps;
  const { repo, base, branch, title, update = false, allowFindings = [], dryRun = false, remoteUrl = "https://github.com/" + options.repo + ".git" } = options;
  validateTarget({ repo, base, branch });
  if (!title?.trim()) throw new Refused("usage", "--title is required");
  const input = resolveInput(options);
  const patch = readPatch(input.patchPath);
  const body = options.body ?? "";

  const scan = scanPatch(patch.text, { allow: allowFindings });
  const textFindings = [...scanText(title, "title", { allow: allowFindings }), ...scanText(body, "body", { allow: allowFindings })];
  const findings = [...scan.findings, ...textFindings];
  if (findings.length) throw new Refused("secret-scan", "patch, title or body matched the pre-publish scan (" + findings.length + " finding(s)); nothing was pushed", { findings });

  const cacheDir = options.cacheDir ?? join(env.AGENT_RUN_CACHE_DIR || join(env.HOME ?? tmpdir(), ".cache/agent-run"), "publish");
  const mirror = join(cacheDir, repo.replace("/", "__") + ".git");
  const genv = gitEnv(env);
  const git = async (args, { cwd, auth = false, input: stdin, extraEnv, ok = [0] } = {}) => {
    const argv = [...(auth ? AUTH_ARGS : []), ...args];
    const result = await runner("git", argv, { cwd, env: extraEnv ? gitEnv(env, extraEnv) : genv, input: stdin });
    if (!ok.includes(result.code)) throw new Error("git " + args[0] + " failed (exit " + result.code + "): " + result.stderr.trim().split("\n").slice(-3).join(" | ").replace(/\/\/[^/@\s]*@/g, "//***@"));
    return result;
  };

  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  if (!existsSync(join(mirror, "HEAD"))) await git(["init", "--bare", "--quiet", mirror]);
  log.write("publish: fetching " + repo + "@" + base + "\n");
  await git(["-C", mirror, "fetch", "--quiet", "--no-tags", "--force", remoteUrl, "refs/heads/" + base + ":refs/publish/base"], { auth: true });
  const baseSha = (await git(["-C", mirror, "rev-parse", "refs/publish/base"])).stdout.trim();

  const remote = (await git(["-C", mirror, "ls-remote", remoteUrl, "refs/heads/" + branch], { auth: true })).stdout.trim().split(/\s+/)[0] || null;
  if (remote) await git(["-C", mirror, "fetch", "--quiet", "--no-tags", "--force", remoteUrl, "refs/heads/" + branch + ":refs/publish/existing"], { auth: true });

  const worktree = mkdtempSync(join(tmpdir(), "agent-run-publish-"));
  let keep = false;
  const report = {
    repo, base, baseSha, branch, leaseId: input.leaseId ?? options.leaseId ?? null, patchSha256: patch.sha256,
    files: scan.files, dryRun,
  };
  try {
    await git(["-C", mirror, "worktree", "add", "--detach", "--quiet", worktree, "refs/publish/base"]);
    const check = await runner("git", ["apply", "--check", "--whitespace=nowarn", "-"], { cwd: worktree, env: genv, input: patch.buffer });
    if (check.code !== 0) throw new Refused("apply-check", "patch does not apply to " + repo + "@" + base + " " + baseSha.slice(0, 12), { stderr: check.stderr.trim().split("\n").slice(0, 5).join(" | ") });
    await git(["apply", "--index", "--whitespace=nowarn", "-"], { cwd: worktree, input: patch.buffer });
    const tree = (await git(["write-tree"], { cwd: worktree })).stdout.trim();
    const baseTree = (await git(["rev-parse", baseSha + "^{tree}"], { cwd: worktree })).stdout.trim();
    if (tree === baseTree) throw new Refused("empty-patch", "patch changes nothing relative to " + base);

    const author = authorFrom(options, env);
    const message = title.trim() + "\n\nPublished by agent-run publish.\nPatch-sha256: " + patch.sha256 + (report.leaseId ? "\nLease: " + report.leaseId : "") + "\n";
    const identity = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };

    let commit;
    if (remote) {
      const remoteTree = (await git(["-C", mirror, "rev-parse", "refs/publish/existing^{tree}"])).stdout.trim();
      if (remoteTree === tree) {
        commit = remote;
        report.status = "unchanged";
      } else if (!update) {
        throw new Refused("branch-exists", "branch " + branch + " already exists with different content; pick a new --branch or pass --update to add a fast-forward commit", { remote });
      } else {
        // Fast-forward: new commit on top of the remote tip with the tree base+patch. Never a force push.
        commit = (await git(["commit-tree", tree, "-p", remote, "-m", message], { cwd: worktree, extraEnv: identity })).stdout.trim();
        report.status = "updated";
      }
    } else {
      commit = (await git(["commit-tree", tree, "-p", baseSha, "-m", message], { cwd: worktree, extraEnv: identity })).stdout.trim();
      report.status = "published";
    }
    report.commit = commit;

    if (dryRun) { report.status = "dry-run:" + report.status; return report; }

    if (report.status !== "unchanged") {
      log.write("publish: pushing " + branch + "\n");
      // Plain refspec, no "+" and no --force: a non-fast-forward is rejected.
      await git(["push", "--quiet", remoteUrl, commit + ":refs/heads/" + branch], { cwd: worktree, auth: true });
      const after = (await git(["-C", mirror, "ls-remote", remoteUrl, "refs/heads/" + branch], { auth: true })).stdout.trim().split(/\s+/)[0];
      if (after !== commit) throw new Error("push not confirmed: remote branch is at " + (after || "nothing"));
    }

    report.pr = await ensurePr({ repo, base, branch, title: title.trim(), body, report }, { runner, env });
    return report;
  } catch (error) {
    if (!(error instanceof Refused)) keep = true;
    throw error;
  } finally {
    if (keep) log.write("publish: kept worktree " + worktree + " for inspection\n");
    else {
      await git(["-C", mirror, "worktree", "remove", "--force", worktree], { ok: [0, 128] }).catch(() => {});
      await git(["-C", mirror, "worktree", "prune"], { ok: [0, 128] }).catch(() => {});
    }
    // Prove nothing was persisted: no credential, http or url settings in the mirror's config.
    const leaked = await runner("git", ["-C", mirror, "config", "--local", "--get-regexp", "^(credential|http|url)\\."], { env: genv });
    report.credentialConfigPersisted = leaked.code === 0;
    if (leaked.code === 0) log.write("publish: WARNING credential-like settings found in " + mirror + "/config\n");
  }
}

async function ensurePr({ repo, base, branch, title, body, report }, { runner, env }) {
  const genv = childEnv({ ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" });
  const gh = async (args, input) => {
    const result = await runner("gh", args, { env: genv, input });
    if (result.code !== 0) throw new Error("gh " + args.slice(0, 2).join(" ") + " failed (exit " + result.code + "): " + result.stderr.trim().split("\n").slice(-3).join(" | "));
    return result.stdout;
  };
  const existing = JSON.parse(await gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number,url,isDraft"]) || "[]");
  if (existing.length) return { url: existing[0].url, number: existing[0].number, draft: existing[0].isDraft, created: false };
  const footer = "\n\n---\nPublished by `agent-run publish` from a credential-free lease patch" + (report.leaseId ? " (lease `" + report.leaseId + "`)" : "") + "; patch sha256 `" + report.patchSha256 + "`.";
  const out = await gh(["pr", "create", "--repo", repo, "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", "-"], (body || "") + footer);
  const url = /https:\/\/\S+\/pull\/\d+/.exec(out)?.[0];
  if (!url) throw new Error("gh pr create printed no PR URL");
  return { url, number: Number(url.split("/").pop()), draft: true, created: true };
}

export function writeReport(dir, report) {
  writeFileSync(join(dir, "publish.json"), JSON.stringify(report, null, 2) + "\n");
}
