#!/bin/sh
# Asserts the current machine (a Crabbox lease) holds no GitHub credential.
# Prints one "ok|FOUND <check>" line per check and never a value. Exit 0 when
# clean, 1 when any credential is present. Run it ON the lease:
#   agent-run lease-check            (leases, checks, stops)
#   sh lease-credential-check.sh     (directly, e.g. in a container)
# LEASE_CHECK_NETWORK=1 also proves github.com refuses an unauthenticated
# private-repo read (needs egress).
found=0
mark() { # name present(0|1)
  if [ "$2" = 1 ]; then echo "FOUND $1"; found=1; else echo "ok $1"; fi
}
home="${HOME:-/nonexistent}"

# Environment: variable names only; any non-empty value counts.
for name in GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GITHUB_PAT GH_PAT GH_CONFIG_DIR GIT_ASKPASS SSH_ASKPASS SSH_AUTH_SOCK GIT_SSH GIT_SSH_COMMAND; do
  eval "value=\${$name:-}"
  if [ -n "$value" ]; then mark "env:$name" 1; else mark "env:$name" 0; fi
done

# Files that hold GitHub or SSH credentials.
present() { if [ -e "$1" ] || [ -L "$1" ]; then mark "file:$2" 1; else mark "file:$2" 0; fi; }
present "$home/.config/gh/hosts.yml" "~/.config/gh/hosts.yml"
present "$home/.config/gh/config.yml" "~/.config/gh/config.yml"
present "$home/.git-credentials" "~/.git-credentials"
present "$home/.config/git/credentials" "~/.config/git/credentials"
present "$home/.netrc" "~/.netrc"
present "$home/.ssh/id_rsa" "~/.ssh/id_rsa"
present "$home/.ssh/id_ed25519" "~/.ssh/id_ed25519"

# Any private key file under ~/.ssh (public keys, known_hosts, authorized_keys are fine).
keys=0
if [ -d "$home/.ssh" ]; then
  for f in "$home"/.ssh/*; do
    [ -f "$f" ] || continue
    case "$f" in *.pub|*/authorized_keys|*/known_hosts|*/known_hosts.old|*/config) continue ;; esac
    if grep -qs -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' "$f"; then keys=1; fi
  done
fi
mark "ssh-private-key" "$keys"

# Git credential helpers and URL rewrites, at every config level.
helper=0
for scope in --system --global; do
  if git config $scope --get-all credential.helper >/dev/null 2>&1; then helper=1; fi
done
if git config --get-regexp '^credential\.' >/dev/null 2>&1; then helper=1; fi
mark "git-credential-helper" "$helper"
rewrite=0
if git config --get-regexp '^url\..*\.insteadof$' 2>/dev/null | grep -qi 'github.com'; then rewrite=1; fi
mark "git-github-url-rewrite" "$rewrite"

# ssh-agent identities, when an agent is reachable (SSH_AUTH_SOCK is already flagged above).
agent=0
if command -v ssh-add >/dev/null 2>&1 && ssh-add -l >/dev/null 2>&1; then agent=1; fi
mark "ssh-agent-identities" "$agent"

# gh on PATH is informational: the binary is not a credential.
if command -v gh >/dev/null 2>&1; then echo "info gh-binary-present"; else echo "info gh-binary-absent"; fi

# Optional functional proof: an unauthenticated read of a private repo must fail.
if [ "${LEASE_CHECK_NETWORK:-0}" = 1 ]; then
  repo="${LEASE_CHECK_PRIVATE_REPO:-https://github.com/valkyriweb/lue-kube.git}"
  reach=0
  if GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true timeout 30 git ls-remote "$repo" HEAD >/dev/null 2>&1; then reach=1; fi
  mark "network:private-repo-readable" "$reach"
fi

if [ "$found" = 0 ]; then echo "RESULT clean"; exit 0; fi
echo "RESULT credentials-present"
exit 1
