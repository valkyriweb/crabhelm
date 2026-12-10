# ADR: Crabbox leases publish through the host, not through a lease credential

Status: accepted (Luke, 2026-12-10: "gateway does the push", "same setup as
OpenClaw"). Option B is deferred until Luke says yes.

## Context

An agent on a Crabbox lease often changes code that must end up as a pull
request. Leases start credential-free by design, and they cannot reach GitHub
by themselves: egress allows only ports 80 and 443 to the internet and blocks
22, `10/8` and `100.64/10`, so `git ls-remote` of a private repo fails with
"could not read Username" (PROG-11 diagnosis). `agent-run` already returns
`changes.patch` from the lease. OpenClaw solves the same problem with a
gateway-brokered `github_publish` tool: sandboxes get no GitHub credential, and
the gateway commits, pushes through a one-shot HTTPS credential helper and opens
the PR after the result is accepted. OpenClaw uses GitHub App installation
tokens only for admitted session reads, never for publication.

## Options

| | A. No credential on the lease; the host publishes | B. Per-lease App installation token minted on the host | C. lue-kube token broker |
|---|---|---|---|
| On the lease | nothing | a read-only, repo-scoped token valid for at most 1 hour | the same, or nothing behind a localhost proxy |
| Leak blast radius | none | the named repos, read-only by default, gone within the hour | like B |
| Effort | small (this change) | about a day, plus a one-time App create, install and 1Password approval by Luke | days, plus a production lue-kube change |
| Caveat | a lease cannot read private repos or CI itself | the host must be up to mint; an App spans one owner or must be public | key lives in the cluster; more moving parts |

## Decision

Option A now. The lease returns `changes.patch`; `agent-run publish` runs on the
control host (the M2 Max) and acts as the gateway:

1. read the patch from the run directory (or a path), and refuse an empty patch,
   a symlink, an oversized patch, a failed `git apply --check`, a likely secret,
   a credential-shaped file name, or a change under `.github/` (CI runs with
   repository secrets as soon as a branch is pushed);
2. apply it to a fresh `git worktree` of the target repo at the base branch;
3. commit, and push the new branch with
   `git -c credential.helper= -c credential.helper='!gh auth git-credential' push`:
   the helper exists for that one command only, and nothing is written to any
   git config (the command verifies this and reports it);
4. open a **draft** PR with `gh pr create --draft`, using the host's existing
   `gh` login.

A rerun with the same branch and the same result changes nothing and reuses the
open PR. A different result on an existing branch stops with exit 5; `--update`
adds a fast-forward commit. It never force-pushes and never merges.

A fresh lease is checked with `agent-run lease-check` (script:
`agent-run/lib/lease-credential-check.sh`): no `GH_TOKEN`/`GITHUB_TOKEN`, no
`gh` config, no `.git-credentials`/`.netrc`, no SSH private key or agent, no
credential helper, optionally no unauthenticated read of a private repo.

## Consequences

- No GitHub token, key or App exists on any lease. Prompt injection of a lease
  agent can at worst produce a patch that a person reviews as a draft PR.
- The host's `gh` login pushes. Its scope is the person's own; the lease cannot
  influence which repo, base or branch is used (they are publish arguments).
- A lease cannot clone private repos or read CI. The caller supplies the source
  snapshot (`git archive`) as today.
- Publication needs the control host to be up, and pushes to the target repo
  need write access there (no fork flow yet).
- The secret scan is a quick pattern check, not a guarantee. Reviewing the draft
  PR remains the control.
- **Option B is deferred.** If a lane needs a lease to read or push itself: create
  App `crabbox-leases` on valkyriweb and leo-labs-ai only, read-only by default,
  and mint per-lease tokens on the host with `gh-app-token`. This needs Luke's
  explicit yes; nothing in this change creates an App, token or 1Password item.
  Option C waits until B proves too heavy.

## References

- OpenClaw `docs/gateway/config-tools/github-identity.md`, `src/agents/github-app-identity.ts`
- `agent-run/docs/ORCHESTRATION.md` (publish step), `docs/agent-run/credentials.md`
