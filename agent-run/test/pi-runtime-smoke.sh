#!/bin/sh
# Check the runtime and opt-in CLI against the official packages without a provider.
set -eu
bin=$1/node_modules/.bin/pi
addon=$1/node_modules/pi-autoresearch
pin=$2
mode=$3
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export HOME="$work/home" PI_CODING_AGENT_DIR="$work/pi"
export PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0
mkdir -p "$HOME"
test "$("$bin" --version)" = "$pin"
probe() {
  printf '%s\n' '{"id":"check","type":"get_commands"}' |
    "$bin" --mode rpc --no-extensions --no-mcp --no-skills "$@"
}
probe > ordinary.jsonl
if [ "$mode" = pi ]; then
  test ! -e "$addon"
else
  test "$mode" = pi-autoresearch
  probe -e "$addon/extensions/pi-autoresearch/index.ts" \
  --skill "$addon/skills/autoresearch-create" \
  --skill "$addon/skills/autoresearch-finalize" \
  --skill "$addon/skills/autoresearch-hooks" > opt-in.jsonl
fi
node --input-type=commonjs - "$addon" "$mode" <<'JS'
const { strict: assert } = require('node:assert');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const [, , addon, mode] = process.argv;
const commands = (file) => {
  const replies = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  const response = replies.find((r) => r.id === 'check' && r.success);
  assert.ok(response);
  return new Map(response.data.commands.map((c) => [c.name, c.sourceInfo.path]));
};
assert.equal(commands('ordinary.jsonl').has('autoresearch'), false);
if (mode === 'pi-autoresearch') {
  const loaded = commands('opt-in.jsonl');
  assert.equal(loaded.get('autoresearch'), join(addon, 'extensions/pi-autoresearch/index.ts'));
  for (const skill of ['autoresearch-create', 'autoresearch-finalize', 'autoresearch-hooks']) {
    assert.equal(loaded.get('skill:' + skill), join(addon, 'skills', skill, 'SKILL.md'));
  }
}
assert.equal(existsSync('.auto'), false);
JS

printf '%s\n' "$mode pinned CLI smoke passed at Pi $pin"
