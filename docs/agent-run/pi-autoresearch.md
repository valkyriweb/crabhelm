# Pi Autoresearch on Crabbox

Opt in to the separate Linux x64 appliance with the exact Pi version from
`agent-run/pi-runtime/package.json` and pi-autoresearch 2.0.0. Standard Pi runs
and the restricted child-context transport keep their separate extension policy. This flag does not
start a loop on its own; the task prompt must request it. The appliance is
resolved and integrity-checked at build time, not installed from npm on each lease.

```sh
# Optional ahead-of-time appliance build/cache warmup:
node agent-run/bin/agent-run.mjs appliance build pi-autoresearch

# From an isolated source checkout, bundle the committed HEAD for the lease:
git bundle create /tmp/research-workspace.bundle HEAD
printf '%s\n' '/autoresearch <bounded experiment goal and correctness gates>' > goal.md
node agent-run/bin/agent-run.mjs --harness pi --placement remote \
  --pi-autoresearch --pi-workspace-bundle /tmp/research-workspace.bundle \
  --model clawrouter/YOUR_MODEL --prompt-file goal.md --out research-result
```

An ordinary agent-run starts in a disposable inputs directory, not a copy of
the local repository. A self-contained `--pi-workspace-bundle` gives Pi an
isolated local checkout of the bundle's committed `HEAD` on `autoresearch-base`.
Uncommitted changes, remotes, Git config, hooks, submodules and LFS content
are not transferred. The checkout needs no Git credentials or network clone;
the caller must approve the committed history being attached. Optional
`--attach` files are under `$AGENT_RUN_ATTACH_DIR` in a bundled run. Ask the
agent to save Git format-patches, receipts or benchmark records under
`$AGENT_RUN_OUT_DIR` for copy-back; the lease's branch is not pushed or merged.

Use `/autoresearch --help` in the prompt file to check command dispatch without
starting a model turn or experiment; it does not need a workspace bundle.
Use a fixed experiment budget for actual runs. The enclosing Crabbox lease
still limits process lifetime; its cleanup and key revocation are unchanged.

Only the bundled extension and its three skills are explicitly loaded.
`--pi-autoresearch` is remote-only and cannot be combined with
`--pi-context-file`. It does not load project/profile extensions.
