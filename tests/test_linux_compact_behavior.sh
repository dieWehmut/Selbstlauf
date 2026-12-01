#!/usr/bin/env bash
# Behavioural tests for the Linux Codex compaction installer.
#
# The installer edits a live config and then offers to install the
# codex-context-handoff plugin. These tests pin the two non-destructive modes:
#
#   --dry-run  prints the diff but leaves the config, state and plugin alone
#   --revert   restores the config bytes, drops its state and never installs or
#              updates the plugin again
#
# A fake `codex` records every plugin command, so an accidental install in a
# dry run or a revert is observable without touching the network or the real
# ~/.codex. Every fixture uses placeholder URLs and contains no credentials.
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
impl="$repo_root/scripts/install/linux/install-codex-compact-root.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$1"; }

bash -n "$impl"
pass 'the Linux installer parses'

bin="$work/bin"
fake_home="$work/home with space"
codex_home="$fake_home/.codex"
config="$codex_home/config.toml"
original="$work/original.toml"
state="$codex_home/.codex-compact-state.json"
handoff="$codex_home/codex-handoff.json"
plugin_cache="$codex_home/plugins/cache/codex-context-handoff"
codex_log="$work/codex-calls.log"

mkdir -p "$bin" "$codex_home"
: > "$codex_log"

# Keep the fixture on disk as CRLF with no final newline. Revert has to restore
# those bytes exactly through the shell wrapper, not merely produce equivalent
# TOML. The URL and provider name are deliberately synthetic.
python3 - "$config" <<'PY'
import sys
body = (
    '# synthetic config; no real credentials\r\n'
    'model_provider = "OpenAI"\r\n'
    'model_context_window = 100000\r\n'
    'model_auto_compact_token_limit = 100000\r\n'
    '\r\n'
    '[model_providers.OpenAI]\r\n'
    'name = "OpenAI"\r\n'
    'base_url = "https://gateway.example/v1"\r\n'
    'wire_api = "responses"'
)
with open(sys.argv[1], 'wb') as stream:
    stream.write(body.encode('utf-8'))
PY
cp "$config" "$original"

# A codex command that only logs and, on `plugin add`, creates the cache
# directory the installer probes on a re-run. No network or real plugin state is
# involved.
cat > "$bin/codex" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> "$COMPACT_CODEX_LOG"
if [ "${1:-}" = plugin ] && [ "${2:-}" = add ]; then
  mkdir -p "$CODEX_HOME/plugins/cache/codex-context-handoff"
fi
exit 0
STUB
chmod +x "$bin/codex"

export HOME="$fake_home"
export CODEX_HOME="$codex_home"
export COMPACT_CODEX_LOG="$codex_log"
export PATH="$bin:/usr/bin:/bin"
unset SUDO_USER SELFRUNNING || true

run_installer() {
  bash "$impl" --config "$config" --skip-validation "$@"
}

count_codex_calls() {
  wc -l < "$codex_log" | tr -d ' '
}

# --------------------------------------------------------------- dry run ----
out=$(run_installer --dry-run 2>&1) || fail "dry run failed: $out"
grep -Fq '+remote_compaction = "unsupported"' <<<"$out" \
  || fail "dry-run diff omitted the capability: $out"
grep -Fq '+model_auto_compact_token_limit = 90000' <<<"$out" \
  || fail "dry-run diff omitted the reachable limit: $out"
grep -Fq 'Dry run only: config.toml was not modified.' <<<"$out" \
  || fail "dry run did not say the config stayed untouched: $out"
cmp -s "$original" "$config" || fail 'dry run modified config.toml'
[ ! -e "$state" ] || fail 'dry run created the compact state file'
[ ! -e "$handoff" ] || fail 'dry run created codex-handoff.json'
[ ! -d "$plugin_cache" ] || fail 'dry run created the plugin cache directory'
[ "$(count_codex_calls)" -eq 0 ] || fail "dry run invoked codex: $(cat "$codex_log")"
[ -z "$(find "$codex_home" -maxdepth 1 -type f -name 'config.toml.bak-compact-*' -print -quit)" ] \
  || fail 'dry run created a config backup'
pass 'dry run prints the patch without changing config, state or plugin files'

# ----------------------------------------------------------------- apply ----
out=$(run_installer 2>&1) || fail "apply failed: $out"
grep -Fq 'plugin installed' <<<"$out" || fail "apply did not report the plugin: $out"
grep -Fq 'plugin marketplace add Sunwaycoser/codex-context-handoff' "$codex_log" \
  || fail "apply did not register the marketplace: $(cat "$codex_log")"
grep -Fq 'plugin add codex-context-handoff@codex-context-handoff' "$codex_log" \
  || fail "apply did not install the plugin: $(cat "$codex_log")"
[ -d "$plugin_cache" ] || fail 'apply did not materialise the plugin cache'
[ -f "$state" ] || fail 'apply did not write the compact state file'
[ -f "$handoff" ] || fail 'apply did not disable plugin popups'
python3 - "$handoff" <<'PY' || fail 'apply wrote an unexpected handoff settings file'
import json, sys
with open(sys.argv[1], encoding='utf-8') as stream:
    data = json.load(stream)
if data.get('notify') is not False:
    raise SystemExit('notify was not disabled')
PY
cp "$config" "$work/applied.toml"
cp "$state" "$work/applied-state.json"
cp "$handoff" "$work/applied-handoff.json"
applied_calls=$(count_codex_calls)
pass 'apply patches the config, installs the plugin and disables popups'

# --------------------------------------------------- revert, dry run only ----
out=$(run_installer --revert --dry-run 2>&1) || fail "revert dry run failed: $out"
grep -Fq -- '-remote_compaction = "unsupported"' <<<"$out" \
  || fail "revert dry-run diff omitted the removed capability: $out"
grep -Fq 'Dry run only: config.toml was not modified.' <<<"$out" \
  || fail "revert dry run did not say the config stayed untouched: $out"
grep -Fq 'Reverted. Restart Codex' <<<"$out" \
  && fail "revert dry run claimed the config was reverted: $out"
cmp -s "$work/applied.toml" "$config" || fail 'revert dry run modified config.toml'
cmp -s "$work/applied-state.json" "$state" || fail 'revert dry run removed or rewrote state'
cmp -s "$work/applied-handoff.json" "$handoff" || fail 'revert dry run touched codex-handoff.json'
[ "$(count_codex_calls)" -eq "$applied_calls" ] \
  || fail "revert dry run invoked codex: $(cat "$codex_log")"
pass 'revert dry run previews the undo without changing state or plugin files'

# ----------------------------------------------------------------- revert ----
out=$(run_installer --revert 2>&1) || fail "revert failed: $out"
grep -Fq 'Reverted. Restart Codex so it reloads config.toml.' <<<"$out" \
  || fail "revert did not report success: $out"
cmp -s "$original" "$config" || fail 'revert did not restore the original bytes'
[ ! -e "$state" ] || fail 'revert left the compact state file behind'
[ "$(find "$codex_home" -maxdepth 1 -type f -name 'config.toml.bak-compact-*' | wc -l | tr -d ' ')" -eq 1 ] \
  || fail 'revert did not keep exactly the pre-install backup'
cmp -s "$work/applied-handoff.json" "$handoff" || fail 'revert changed codex-handoff.json'
[ -d "$plugin_cache" ] || fail 'revert removed the installed plugin cache'
[ "$(count_codex_calls)" -eq "$applied_calls" ] \
  || fail "revert invoked codex again: $(cat "$codex_log")"
pass 'revert restores the config and leaves the installed plugin untouched'

# ------------------------------------------------------ repeat is refused ----
set +e
out=$(run_installer --revert 2>&1)
status=$?
set -e
[ "$status" -eq 1 ] || fail "second revert returned $status, expected 1: $out"
grep -Fq 'nothing to revert' <<<"$out" || fail "second revert lacked the explanation: $out"
cmp -s "$original" "$config" || fail 'second revert modified config.toml'
[ "$(count_codex_calls)" -eq "$applied_calls" ] \
  || fail "second revert invoked codex: $(cat "$codex_log")"
pass 'a second revert refuses without touching config or plugin state'

printf '\nAll %s Linux compaction behaviour tests passed.\n' "$(grep -c '^pass ' "$0")"
