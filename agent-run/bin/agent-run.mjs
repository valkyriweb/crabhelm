#!/usr/bin/env node
// agent-run: run one non-interactive harness turn, on the laptop when Harbor
// placement says local, otherwise on a Crabbox lease with a per-run
// ClawRouter key that is revoked when the run ends. It never asks a person.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildAppliance, loadPins } from "../lib/appliance.mjs";
import { ClawRouterAdmin, newKeyName } from "../lib/clawrouter.mjs";
import { loadConfig } from "../lib/config.mjs";
import { Crabbox } from "../lib/crabbox.mjs";
import { HARNESSES, PLANNED } from "../lib/harnesses.mjs";
import { leaseCheck } from "../lib/lease-check.mjs";
import { EXIT_REFUSED, publish, Refused, writeReport } from "../lib/publish.mjs";
import { agentRun, EXIT_INFRA, placement, sweep } from "../lib/run.mjs";

const USAGE = [
  "usage:",
  "  agent-run --harness <name> --prompt-file F [--model M] [--thinking T] [--attach FILE]... [--out DIR] [--placement auto|local|remote] [--placement-decision FILE] [--pi-context-file FILE] [--task-id ID]",
  "  agent-run place --harness <name> [--run-id ID]",
  "  agent-run appliance build <harness>",
  "  agent-run sweep",
  "  agent-run publish (--patch FILE | --run-dir DIR | --lease ID [--results-root DIR]) --repo OWNER/NAME --base BRANCH --branch NEW --title T [--body TEXT | --body-file F] [--update] [--dry-run] [--allow-finding RULE]...",
  "  agent-run lease-check [--network]",
  "",
  "Harnesses: " + Object.keys(HARNESSES).join(", ") + (PLANNED.length ? " (planned: " + PLANNED.join(", ") + ")" : "") + ".",
  "Placement auto asks harbor-capacity-placement.mjs; queue and remote run on a Crabbox broker lease.",
  "The place command exits 0 with the decision JSON, or 2 if the check fails; --placement-decision reuses that decision.",
  "Exit: the harness exit code; 75 no capacity; 3 agent-run failure; 4 key revocation not proven.",
  "publish applies a lease's changes.patch on this host and opens a draft PR (exit 5: refused, nothing pushed). lease-check exits 1 if a fresh lease holds a GitHub credential.",
].join("\n");

async function publishCommand(args) {
  const { values } = parseArgs({
    args,
    options: {
      patch: { type: "string" }, "run-dir": { type: "string" }, lease: { type: "string" }, "results-root": { type: "string" },
      repo: { type: "string" }, base: { type: "string" }, branch: { type: "string" }, title: { type: "string" },
      body: { type: "string" }, "body-file": { type: "string" }, update: { type: "boolean" }, "dry-run": { type: "boolean" },
      "allow-finding": { type: "string", multiple: true }, "lease-id": { type: "string" },
    },
  });
  try {
    const body = values["body-file"] ? readFileSync(values["body-file"], "utf8") : values.body;
    const report = await publish({
      patch: values.patch, runDir: values["run-dir"], lease: values.lease, resultsRoot: values["results-root"], leaseId: values["lease-id"],
      repo: values.repo, base: values.base, branch: values.branch, title: values.title, body,
      update: values.update, dryRun: values["dry-run"], allowFindings: values["allow-finding"] ?? [],
    });
    const dir = values["run-dir"];
    if (dir) writeReport(dir, report);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.log(JSON.stringify({ status: "refused", code: error.code, message: error.message, ...error.details }, null, 2));
    console.error("agent-run publish: refused (" + error.code + "): " + error.message);
    return error.code === "usage" ? 2 : EXIT_REFUSED;
  }
}

async function main(argv) {
  const config = loadConfig();
  if (argv[0] === "place") {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv.slice(1),
        options: {
          harness: { type: "string" },
          "run-id": { type: "string" },
          help: { type: "boolean", short: "h" },
        },
      }));
    } catch (error) {
      console.error("agent-run place: " + (error?.message ?? error));
      return 2;
    }
    if (values.help) { console.log("usage: agent-run place --harness <name> [--run-id ID]"); return 0; }
    if (!values.harness || !HARNESSES[values.harness]) {
      console.error("usage: agent-run place --harness <name> [--run-id ID]");
      return 2;
    }
    const runId = values["run-id"] ?? newKeyName();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      console.error("agent-run place: --run-id must contain only letters, numbers, underscores or hyphens");
      return 2;
    }
    try {
      const decision = await placement(config, { harness: values.harness, runId });
      console.log(JSON.stringify(decision, null, 2));
      return 0;
    } catch (error) {
      console.error("agent-run place: " + (error?.message ?? error));
      return 2;
    }
  }
  if (argv[0] === "appliance") {
    if (argv[1] !== "build" || !argv[2]) throw new Error("usage: agent-run appliance build <harness>");
    const stage = mkdtempSync(join(tmpdir(), "agent-run-build-"));
    try {
      const built = await buildAppliance({ config, pins: loadPins(), harness: argv[2], crabbox: new Crabbox(config, { cwd: stage }) });
      console.log(JSON.stringify(built, null, 2));
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return 0;
  }
  if (argv[0] === "publish") return publishCommand(argv.slice(1));
  if (argv[0] === "lease-check") {
    const { values } = parseArgs({ args: argv.slice(1), options: { network: { type: "boolean" } } });
    const report = await leaseCheck(config, { network: values.network });
    console.log(JSON.stringify(report, null, 2));
    if (!report.clean) return 1;
    return report.cleanup.stopped ? 0 : EXIT_INFRA;
  }
  if (argv[0] === "sweep") {
    const revoked = await sweep(config, new ClawRouterAdmin(config));
    console.log(JSON.stringify({ revoked }));
    return 0;
  }
  const { values } = parseArgs({
    args: argv,
    options: {
      harness: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string" },
      "prompt-file": { type: "string" },
      attach: { type: "string", multiple: true },
      out: { type: "string" },
      placement: { type: "string", default: "auto" },
      "placement-decision": { type: "string" },
      "pi-context-file": { type: "string" },
      "task-id": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { console.log(USAGE); return 0; }
  if (!values.harness || !values["prompt-file"] || !["auto", "local", "remote"].includes(values.placement)) {
    console.error(USAGE);
    return 2;
  }
  if (values["task-id"] !== undefined && !values["task-id"].trim()) {
    console.error("agent-run: --task-id must be a non-empty string");
    return 2;
  }
  return agentRun({
    harness: values.harness, model: values.model, thinking: values.thinking,
    promptFile: values["prompt-file"], attach: values.attach, out: values.out, placement: values.placement,
    placementDecision: values["placement-decision"], piContextFile: values["pi-context-file"],
    taskId: values["task-id"],
  }, { config });
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (error) => { console.error("agent-run: " + (error?.message ?? error)); process.exitCode = EXIT_INFRA; },
);
