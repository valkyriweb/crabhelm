import { StringDecoder } from "node:string_decoder";
import { run } from "./proc.mjs";
import { quote, splitWords } from "./shell.mjs";

// Thin wrapper over the crabbox CLI: one warmed broker lease per run, raw ssh
// for upload, the run itself (with a remote forward) and download, then stop.
export class Crabbox {
  #config;
  #run;
  #cwd;

  constructor(config, { runner = run, cwd } = {}) {
    this.#config = config;
    this.#run = runner;
    this.#cwd = cwd;
  }

  #providerArgs() {
    return ["--provider", this.#config.crabboxProvider];
  }

  async warmup(slug, log = process.stderr, { onSpawn, leaseId } = {}) {
    const c = this.#config;
    const matchingLease = (line) => {
      const match = /^leased (\S+) slug=(\S+)/.exec(line);
      if (!match || match[2] !== slug || !SAFE_LEASE_ID.test(match[1])) return;
      if (leaseId && match[1] !== leaseId) return;
      return match[1];
    };
    const watchProgress = (stream) => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      const writeLines = (text) => {
        const lines = (pending + text).split("\n");
        pending = lines.pop();
        for (const line of lines) {
          const id = matchingLease(line);
          if (id) log.write(`agent-run: crabbox leased ${id} slug=${slug}\n`);
          else if (/^(ready|warmup complete|serve route|run details|waiting)/.test(line)) log.write("agent-run: crabbox " + line + "\n");
        }
      };
      stream.on("data", (chunk) => writeLines(decoder.write(chunk)));
      stream.once("end", () => writeLines(decoder.end() + "\n"));
    };
    const result = await this.#run("crabbox", [
      "warmup", ...this.#providerArgs(), "--type", c.crabboxType, "--class", "standard", "--slug", slug,
      ...(leaseId ? ["--lease-id", leaseId] : []),
      ...(c.crabboxProvider === "serve" && c.crabboxMachine ? ["--serve-machine", c.crabboxMachine] : []),
      "--idle-timeout", c.leaseIdleTimeout, "--ttl", c.leaseTtl,
    ], { cwd: this.#cwd, stdout: "capture", stderr: "capture", onSpawn: (child) => {
      onSpawn?.(child);
      watchProgress(child.stdout);
      watchProgress(child.stderr);
    } });
    const text = result.stdout + "\n" + result.stderr;
    const validLeaseId = consistentReport(text, /^leased\b/, matchingLease);
    if (result.code !== 0 || !validLeaseId) {
      const capacity = result.code !== 0 && /serve_capacity_unavailable|awaiting-capacity/.test(text);
      const reason = result.code === 0 ? "missing or conflicting lease identity" : classifyWarmupFailure(text, capacity);
      const error = new Error("crabbox warmup failed (exit " + result.code + ")" + (reason ? ": " + reason : ""));
      error.capacity = capacity;
      error.leaseId = validLeaseId;
      throw error;
    }
    return { leaseId: validLeaseId, slug };
  }

  // argv for ssh to the lease, as printed by "crabbox ssh".
  async sshArgv(target) {
    const result = await this.#run("crabbox", ["ssh", ...this.#providerArgs(), "--id", target], { cwd: this.#cwd });
    if (result.code !== 0) throw new Error("crabbox ssh failed (exit " + result.code + ")");
    const line = result.stdout.trim().split("\n").filter((l) => l.startsWith("'ssh'") || l.startsWith("ssh ")).at(-1);
    if (!line) throw new Error("crabbox ssh printed no ssh command");
    const argv = splitWords(line);
    if (argv[0] !== "ssh" || argv.length < 2) throw new Error("unexpected crabbox ssh output");
    if (this.#config.serveProxyCommand) {
      if (this.#config.crabboxProvider !== "serve") throw new Error("AGENT_RUN_SERVE_PROXY_COMMAND requires provider serve");
      return withServeProxy(argv, this.#config.serveProxyCommand);
    }
    return argv;
  }

  async stop(target) {
    const result = await this.#run("crabbox", ["stop", ...this.#providerArgs(), "--id", target], { cwd: this.#cwd });
    const text = result.stdout + "\n" + result.stderr;
    const lease = consistentReport(text, /^(released\b|release accepted\b|coordinator .*\/release\b)/, (line) => {
      const missing = /^coordinator POST \/v1\/leases\/([^/\s]+)\/release: http 404(?::|$)/.exec(line);
      if (missing?.[1] === target) return "absent";
      const id = /^released lease=(\S+)/.exec(line)?.[1];
      if (id && SAFE_LEASE_ID.test(id) && (!SAFE_LEASE_ID.test(target) || id === target)) return id;
    });
    if (lease === "absent") return { stopped: true, absent: true, exitCode: result.code, lease: null };
    return { stopped: result.code === 0 && Boolean(lease), exitCode: result.code, lease: lease ?? null };
  }
}

// Both streams may repeat the same grant or release. A malformed line also vetoes a valid one.
function consistentReport(text, prefix, parse) {
  const reports = new Set(text.split(/\r?\n/).filter((line) => prefix.test(line)).map(parse));
  if (reports.size === 1) return reports.values().next().value;
}

// A grant can precede a failed readiness check. Record it for the caller's
// finally block, but never take a cleanup ID from an unrelated later error.
export async function warmupTarget(box, target, log, options) {
  try {
    const lease = await box.warmup(target.slug, log, options);
    target.leaseId = lease.leaseId;
  } catch (error) {
    if (typeof error?.leaseId === "string" && SAFE_LEASE_ID.test(error.leaseId)) target.leaseId = error.leaseId;
    throw error;
  }
}

// Replace only the broker relay transport. Both donor and lease SSH authentication
// (including pinned host keys) remain in the CLI-generated command.
export function withServeProxy(argv, proxyCommand) {
  const result = [...argv];
  const index = result.findIndex((arg, i) => i > 0 && result[i - 1] === "-o" && arg.startsWith("ProxyCommand="));
  if (index === -1) throw new Error("serve SSH command has no relay hop to replace");
  const donor = splitWords(result[index].slice("ProxyCommand=".length));
  const relay = donor.findIndex((arg, i) => i > 0 && donor[i - 1] === "-o" && arg.startsWith("ProxyCommand=") && arg.includes("__serve-relay-proxy"));
  if (donor[0] !== "ssh" || relay === -1) throw new Error("serve SSH command has no recognized broker relay hop");
  donor[relay] = "ProxyCommand=" + proxyCommand;
  result[index] = "ProxyCommand=" + donor.map(quote).join(" ");
  return result;
}

// Insert ssh options before the destination (the last word of the argv).
export function sshCommand(baseArgv, { options = [], remote }) {
  const destination = baseArgv.at(-1);
  return [...baseArgv.slice(1, -1), ...options, destination, ...(remote ? [remote] : [])];
}

const SAFE_LEASE_ID = /^cbx_[a-z0-9_-]+$/i;
const KNOWN_LEASE_STATES = new Set(["failed", "released", "expired", "stopped", "terminated", "canceled", "cancelled"]);
const KNOWN_SSH_PHASES = new Set(["bootstrap", "before sync", "before command", "tailscale metadata", "workspace owner", "native runtime transport", "windows openssh"]);
const KNOWN_SSH_PROBES = new Set(["transport", "readiness", "auth", "tcp"]);

// Allowlisted non-secret failure classification from crabbox warmup output.
// Never echo raw stderr or unrecognized tokens so credentials cannot leak.
function classifyWarmupFailure(text, capacity) {
  if (capacity) return "no broker capacity";
  const leaseState = /lease \S+ (became (\S+)|disappeared) while waiting for SSH/im.exec(text);
  if (leaseState) {
    if (!leaseState[2]) return "lease disappeared while waiting for SSH";
    const normalized = leaseState[2].toLowerCase();
    return KNOWN_LEASE_STATES.has(normalized)
      ? "lease became " + normalized + " while waiting for SSH"
      : "lease state changed while waiting for SSH";
  }
  const sshTimeout = /timed out waiting for SSH on \S+ during ([a-z0-9 _-]+?)(?: probe=(\S+))?(?: cause=| authentication=| ports=|;|$)/im.exec(text);
  if (sshTimeout) {
    const phase = sshTimeout[1].trim().toLowerCase();
    const probe = sshTimeout[2]?.toLowerCase();
    const safePhase = KNOWN_SSH_PHASES.has(phase) ? " during " + phase : "";
    const safeProbe = probe && KNOWN_SSH_PROBES.has(probe) ? " (probe=" + probe + ")" : "";
    return "timed out waiting for SSH" + safePhase + safeProbe;
  }
  return "";
}
