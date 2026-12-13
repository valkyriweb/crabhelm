import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AUTH_ARGS, publish, Refused } from "../lib/publish.mjs";
import { scanPatch } from "../lib/patch-scan.mjs";
import { run } from "../lib/proc.mjs";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const silent = { write() {} };

// A local bare repo stands in for GitHub; a seed clone makes "main".
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "publish-test-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  git(root, "init", "--bare", "--quiet", "-b", "main", remote);
  mkdirSync(seed);
  git(seed, "init", "--quiet", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "one\ntwo\nthree\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "seed");
  git(seed, "push", "--quiet", remote, "main");
  return { root, remote, seed };
}

function makePatch(seed, name, edit) {
  edit(seed);
  git(seed, "add", "-N", ".");
  const patch = git(seed, "diff", "--binary") + "\n";
  git(seed, "reset", "--hard", "--quiet");
  git(seed, "clean", "-fdq");
  const file = join(seed, "..", name);
  writeFileSync(file, patch);
  return file;
}

// Real git and gh-less: gh is a recording stub. Every git argv is kept.
function harness({ existingPr } = {}) {
  const calls = [];
  const runner = async (cmd, args, options) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") {
      if (args[1] === "list") return { code: 0, stdout: JSON.stringify(existingPr ? [existingPr] : []), stderr: "" };
      if (args[1] === "create") return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
    }
    return run(cmd, args, options);
  };
  return { calls, runner };
}

function opts(f, patch, extra = {}) {
  return { patch, repo: "o/r", base: "main", branch: "agent/change", title: "Add line", body: "Why", remoteUrl: f.remote, cacheDir: join(f.root, "cache"), ...extra };
}

test("publishes a patch as one commit on a new branch and opens a draft PR", async () => {
  const f = fixture();
  const patch = makePatch(f.seed, "p1.patch", (d) => { writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfour\n"); writeFileSync(join(d, "new.txt"), "hello\n"); });
  const h = harness();
  const report = await publish(opts(f, patch), { runner: h.runner, log: silent });
  assert.equal(report.status, "published");
  assert.equal(report.pr.draft, true);
  assert.equal(report.pr.created, true);
  assert.equal(report.credentialConfigPersisted, false);
  const tip = git(f.remote, "rev-parse", "refs/heads/agent/change");
  assert.equal(tip, report.commit);
  assert.equal(git(f.remote, "rev-parse", tip + "^"), git(f.remote, "rev-parse", "main"));
  assert.equal(git(f.remote, "show", tip + ":new.txt"), "hello");
  assert.equal(git(f.remote, "show", "main:a.txt").includes("four"), false);
  assert.match(git(f.remote, "log", "-1", "--format=%B", tip), /Patch-sha256: [0-9a-f]{64}/);

  const push = h.calls.find((c) => c[0] === "git" && c.includes("push"));
  assert.deepEqual(push.slice(1, 5), AUTH_ARGS, "push uses the one-shot helper, helpers cleared first");
  assert.equal(push.some((a) => /--force|-f$|^\+/.test(a)), false);
  const create = h.calls.find((c) => c[0] === "gh" && c[2] === "create");
  assert.ok(create.includes("--draft"));
  assert.equal(readFileSync(join(f.root, "cache", "o__r.git", "config"), "utf8").match(/credential|helper|token/i), null);
});

test("rerun with the same patch and branch changes nothing and reuses the PR", async () => {
  const f = fixture();
  const patch = makePatch(f.seed, "p.patch", (d) => writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfour\n"));
  await publish(opts(f, patch), { runner: harness().runner, log: silent });
  const tip = git(f.remote, "rev-parse", "agent/change");
  const h = harness({ existingPr: { url: "https://github.com/o/r/pull/7", number: 7, isDraft: true } });
  const again = await publish(opts(f, patch), { runner: h.runner, log: silent });
  assert.equal(again.status, "unchanged");
  assert.equal(again.pr.created, false);
  assert.equal(git(f.remote, "rev-parse", "agent/change"), tip);
  assert.equal(h.calls.some((c) => c.includes("push")), false);
  assert.equal(h.calls.some((c) => c[0] === "gh" && c[2] === "create"), false);
});

test("an existing branch with different content stops cleanly; --update fast-forwards, never forces", async () => {
  const f = fixture();
  const first = makePatch(f.seed, "p1.patch", (d) => writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfour\n"));
  const second = makePatch(f.seed, "p2.patch", (d) => writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfive\n"));
  await publish(opts(f, first), { runner: harness().runner, log: silent });
  const tip = git(f.remote, "rev-parse", "agent/change");
  await assert.rejects(publish(opts(f, second), { runner: harness().runner, log: silent }), (e) => e instanceof Refused && e.code === "branch-exists");
  assert.equal(git(f.remote, "rev-parse", "agent/change"), tip);
  const h = harness();
  const updated = await publish(opts(f, second, { update: true }), { runner: h.runner, log: silent });
  assert.equal(updated.status, "updated");
  assert.equal(git(f.remote, "rev-parse", updated.commit + "^"), tip, "new commit sits on the old tip");
  assert.equal(git(f.remote, "show", "agent/change:a.txt"), "one\ntwo\nthree\nfive");
  assert.equal(h.calls.filter((c) => c.includes("push")).some((c) => c.some((a) => /^--force|^-f$|^\+|:\+/.test(a))), false);
});

test("refuses empty, unappliable, secret-bearing and CI-touching patches without pushing", async () => {
  const f = fixture();
  const reject = async (patchFile, code, extra) => {
    await assert.rejects(publish(opts(f, patchFile, extra), { runner: harness().runner, log: silent }), (e) => e instanceof Refused && e.code === code, code);
    assert.throws(() => git(f.remote, "rev-parse", "--verify", "refs/heads/agent/change"), "nothing pushed after " + code);
  };
  const empty = join(f.root, "empty.patch");
  writeFileSync(empty, "");
  await reject(empty, "empty-patch");
  const noDiff = join(f.root, "nodiff.patch");
  writeFileSync(noDiff, "just words\n");
  await reject(noDiff, "empty-patch");

  const stale = makePatch(f.seed, "stale.patch", (d) => writeFileSync(join(d, "a.txt"), "one\nTWO\nthree\n"));
  writeFileSync(stale, readFileSync(stale, "utf8").replace("-two", "-zzz"));
  await reject(stale, "apply-check");

  const token = "ghp_" + "a1B2".repeat(9);
  const secret = makePatch(f.seed, "secret.patch", (d) => writeFileSync(join(d, "cfg.js"), "const t = '" + token + "';\n"));
  await reject(secret, "secret-scan");
  const envFile = makePatch(f.seed, "env.patch", (d) => writeFileSync(join(d, ".env"), "A=1\n"));
  await reject(envFile, "secret-scan");
  const ci = makePatch(f.seed, "ci.patch", (d) => { mkdirSync(join(d, ".github/workflows"), { recursive: true }); writeFileSync(join(d, ".github/workflows/x.yml"), "on: push\n"); });
  await reject(ci, "secret-scan");

  const report = await publish(opts(f, ci, { allowFindings: ["ci-config-path"], dryRun: true }), { runner: harness().runner, log: silent });
  assert.match(report.status, /^dry-run:/);
  assert.throws(() => git(f.remote, "rev-parse", "--verify", "refs/heads/agent/change"));
});

test("a refusal never echoes the matched secret", async () => {
  const token = "ghp_" + "Zz9Y".repeat(9);
  const { findings } = scanPatch("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+k = " + token + "\n");
  assert.deepEqual(findings, [{ rule: "github-token", file: "x", line: 1 }]);
  assert.equal(JSON.stringify(findings).includes(token), false);
});

test("a symlinked patch and an unclean run are refused", async () => {
  const f = fixture();
  const real = join(f.root, "real.patch");
  writeFileSync(real, "diff --git a/a b/a\n");
  const link = join(f.root, "link.patch");
  symlinkSync(real, link);
  await assert.rejects(publish(opts(f, link), { runner: harness().runner, log: silent }), (e) => e.code === "no-patch");
  const dir = join(f.root, "res");
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ exitCode: 1, resultsDownloaded: true, target: { leaseId: "cbx_1" } }));
  await assert.rejects(publish({ ...opts(f, undefined), patch: undefined, runDir: dir }, { runner: harness().runner, log: silent }), (e) => e.code === "run-not-clean");
});

test("a clean run directory supplies the patch and the lease id", async () => {
  const f = fixture();
  const patch = makePatch(f.seed, "p.patch", (d) => writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfour\n"));
  const dir = join(f.root, "results", "run1");
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "out", "changes.patch"), readFileSync(patch));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ exitCode: 0, resultsDownloaded: true, target: { leaseId: "cbx_abc" } }));
  const byLease = await publish({ ...opts(f, undefined), patch: undefined, lease: "cbx_abc", resultsRoot: join(f.root, "results") }, { runner: harness().runner, log: silent });
  assert.equal(byLease.leaseId, "cbx_abc");
  assert.match(git(f.remote, "log", "-1", "--format=%B", "agent/change"), /Lease: cbx_abc/);
});

test("branch targets are validated", async () => {
  const f = fixture();
  for (const branch of ["main", "-x", "a b", "HEAD"]) {
    await assert.rejects(publish(opts(f, "/x", { branch }), { runner: harness().runner, log: silent }), (e) => e.code === "usage", branch);
  }
});

const SCRIPT = new URL("../lib/lease-credential-check.sh", import.meta.url).pathname;
function check(env, home) {
  const r = spawnSync("sh", [SCRIPT], { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

test("lease credential check: a bare home is clean", () => {
  const home = mkdtempSync(join(tmpdir(), "lease-home-"));
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAA lease\n");
  const r = check({}, home);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT clean/);
  assert.equal(/FOUND/.test(r.out), false);
});

test("lease credential check: every credential kind is caught and no value is printed", () => {
  const secret = "s3cr3t-value-should-never-print";
  for (const env of [{ GH_TOKEN: secret }, { GITHUB_TOKEN: secret }, { GIT_ASKPASS: "/x/" + secret }]) {
    const r = check(env, mkdtempSync(join(tmpdir(), "lease-home-")));
    assert.equal(r.code, 1);
    assert.equal(r.out.includes(secret), false);
  }
  const files = [[".config/gh/hosts.yml", "oauth_token: x\n"], [".git-credentials", "https://u:p@github.com\n"], [".netrc", "machine github.com\n"], [".ssh/deploy_key", "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n"]];
  for (const [name, content] of files) {
    const home = mkdtempSync(join(tmpdir(), "lease-home-"));
    mkdirSync(join(home, name, ".."), { recursive: true });
    writeFileSync(join(home, name), content);
    const r = check({}, home);
    assert.equal(r.code, 1, name);
    assert.match(r.out, /FOUND/);
  }
  const home = mkdtempSync(join(tmpdir(), "lease-home-"));
  const gitconfig = join(home, "gitconfig");
  writeFileSync(gitconfig, "[credential]\n\thelper = store\n");
  const r = check({ GIT_CONFIG_GLOBAL: gitconfig }, home);
  assert.equal(r.code, 1);
  assert.match(r.out, /FOUND git-credential-helper/);
});

test("lease-check parses the script output and fails closed", async () => {
  const { parseCheckOutput, leaseCheck } = await import("../lib/lease-check.mjs");
  assert.equal(parseCheckOutput("ok env:GH_TOKEN\ninfo gh-binary-absent\nRESULT clean\n").clean, true);
  assert.equal(parseCheckOutput("FOUND env:GH_TOKEN\nRESULT credentials-present\n").clean, false);
  assert.equal(parseCheckOutput("ok env:GH_TOKEN\n").clean, false, "no RESULT line means not proven clean");

  const calls = [];
  const crabbox = {
    warmup: async (slug) => { calls.push("warmup"); return { leaseId: "cbx_1", slug }; },
    sshArgv: async (target) => { calls.push(["connect", target]); return ["ssh", "-i", "k", "crabbox@cbx_1"]; },
    stop: async (target) => { calls.push(["stop", target]); return { stopped: true }; },
  };
  const script = readFileSync(SCRIPT, "utf8");
  const runner = async (cmd, args, options) => {
    calls.push(cmd);
    assert.equal(options.input, script, "only the check script is sent");
    assert.equal(args.at(-1), "sh -s");
    return { code: 0, stdout: "ok env:GH_TOKEN\nRESULT clean\n", stderr: "" };
  };
  const report = await leaseCheck({ crabboxProvider: "serve", crabboxType: "cpu2", commandTimeoutMs: 1000 }, { crabbox, runner, log: silent });
  assert.equal(report.clean, true);
  assert.deepEqual(calls, ["warmup", ["connect", "cbx_1"], "ssh", ["stop", "cbx_1"]]);
});

test("lease-check cleans up a failed warmup without connecting", async () => {
  const { leaseCheck } = await import("../lib/lease-check.mjs");
  for (const leaseId of ["cbx_1", undefined]) {
    let requested;
    const stops = [];
    const crabbox = {
      warmup: async (slug) => {
        requested = slug;
        throw Object.assign(new Error("warmup failed"), { leaseId });
      },
      stop: async (target) => { stops.push(target); return { stopped: true }; },
    };
    await assert.rejects(leaseCheck({}, { crabbox, log: silent }), /warmup failed/);
    assert.deepEqual(stops, [leaseId ?? requested]);
  }
});
