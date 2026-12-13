// "agent-run lease-check": lease a fresh Crabbox machine, run the credential
// check on it, stop the lease. Proves leases stay credential-free; it mints no
// key and uploads nothing but the check script (over stdin).
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crabbox, sshCommand, warmupTarget } from "./crabbox.mjs";
import { run } from "./proc.mjs";

export const CHECK_SCRIPT = new URL("./lease-credential-check.sh", import.meta.url);

export function parseCheckOutput(text) {
  const checks = text.split("\n").map((l) => /^(ok|FOUND|info) (\S+)$/.exec(l)).filter(Boolean).map((m) => ({ status: m[1], name: m[2] }));
  const result = /^RESULT (\S+)$/m.exec(text)?.[1] ?? null;
  return { clean: result === "clean" && !checks.some((c) => c.status === "FOUND"), result, checks };
}

export async function leaseCheck(config, { network = false, log = process.stderr, runner = run, crabbox } = {}) {
  const stage = mkdtempSync(join(tmpdir(), "agent-run-leasecheck-"));
  const box = crabbox ?? new Crabbox(config, { runner, cwd: stage });
  const slug = "leasecheck-" + randomBytes(3).toString("hex");
  const report = { at: new Date().toISOString(), target: { provider: config.crabboxProvider, type: config.crabboxType, slug } };
  try {
    await warmupTarget(box, report.target, log);
    const base = await box.sshArgv(report.target.leaseId);
    const script = readFileSync(CHECK_SCRIPT, "utf8");
    // A login-less "sh -s": the lease user's ordinary environment, nothing added.
    const result = await runner("ssh", sshCommand(base, { remote: (network ? "LEASE_CHECK_NETWORK=1 " : "") + "sh -s" }), { input: script, timeoutMs: config.commandTimeoutMs });
    Object.assign(report, parseCheckOutput(result.stdout), { exitCode: result.code });
    if (result.code !== 0 && result.code !== 1) report.clean = false;
  } finally {
    const target = report.target.leaseId ?? slug;
    report.cleanup = await box.stop(target).catch((error) => ({ stopped: false, error: String(error.message ?? error) }));
    if (!report.cleanup.stopped) log.write("agent-run: lease cleanup unconfirmed for " + target + "\n");
    rmSync(stage, { recursive: true, force: true });
  }
  return report;
}
