#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
test_root=$(mktemp -d)
trap 'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)" "$test_root"' EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

run_wrapper() {  # run_wrapper <capture> <tool-path> [args...]
  local capture=$1 tool_path=$2
  shift 2
  if output=$(FAKE_CAPTURE_FILE="$capture" PATH="$(dirname -- "$tool_path"):/usr/bin:/bin" \
    "$tool_path" "$@" 2>&1); then
    status=0
  else
    status=$?
  fi
}

assert_arguments() {  # assert_arguments <capture> <flag> <tool>
  python3 - "$1" "$2" "$3" <<'PY'
import pathlib
import sys

actual = pathlib.Path(sys.argv[1]).read_bytes().split(b"\0")[:-1]
expected = [sys.argv[2].encode(), b"argument with spaces", b"$HOME;*", b""]
if actual != expected:
    raise SystemExit(f"FAIL: {sys.argv[3]} arguments were {actual!r}, expected {expected!r}")
PY
}

real_bin="$test_root/npm prefix O'Brien with spaces"
mkdir -p "$real_bin"

for tool in codex opencode; do
  tool_root="$test_root/$tool"
  bin="$tool_root/bin"
  real_cli="$real_bin/$tool-real"
  capture="$tool_root/arguments.bin"
  reinstall_capture="$tool_root/reinstall-arguments.bin"
  installer="$repo_root/scripts/install/linux/install-$tool-root.sh"
  mkdir -p "$bin"

  cat > "$real_cli" <<'CLI'
#!/usr/bin/env bash
printf '%s\0' "$@" > "$FAKE_CAPTURE_FILE"
exit 37
CLI
  chmod +x "$real_cli"
  ln -s "$real_cli" "$bin/$tool"

  PATH="$bin:/usr/bin:/bin" bash "$installer" >/dev/null

  case "$tool" in
    codex) injected_flag='--dangerously-bypass-approvals-and-sandbox' ;;
    opencode) injected_flag='--auto' ;;
  esac

  run_wrapper "$capture" "$bin/$tool" 'argument with spaces' '$HOME;*' ''

  if [[ $status -ne 37 ]]; then
    printf 'FAIL: %s wrapper returned %s; expected 37. Output: %s\n' "$tool" "$status" "$output" >&2
    exit 1
  fi

  assert_arguments "$capture" "$injected_flag" "$tool"
  printf 'PASS: %s wrapper handles spaced executable paths and preserves arguments/status\n' "$tool"

  # Reinstalling over an existing wrapper must resolve the recorded real binary
  # instead of writing a wrapper that execs itself.
  printf 'y\n' | PATH="$bin:/usr/bin:/bin" bash "$installer" >/dev/null
  grep -Fq "# selbstlauf-wrapper-target: $real_cli" "$bin/$tool" ||
    fail "$tool reinstall did not record the exact real binary path: $(cat "$bin/$tool")"
  if grep -Fq "exec \"$bin/$tool\"" "$bin/$tool"; then
    fail "$tool reinstall produced a self-referential wrapper"
  fi
  run_wrapper "$reinstall_capture" "$bin/$tool" 'argument with spaces' '$HOME;*' ''
  [[ $status -eq 37 ]] || fail "$tool reinstalled wrapper returned $status; expected 37. Output: $output"
  assert_arguments "$reinstall_capture" "$injected_flag" "$tool"
  printf 'PASS: %s reinstall resolves the real binary and does not loop\n' "$tool"
done

for tool in codex opencode; do
  tool_root="$test_root/regular-$tool"
  bin="$tool_root/bin"
  real_cli="$bin/$tool"
  capture="$tool_root/arguments.bin"
  installer="$repo_root/scripts/install/linux/install-$tool-root.sh"
  mkdir -p "$bin"

  cat > "$real_cli" <<'CLI'
#!/usr/bin/env bash
printf '%s\0' "$@" > "$FAKE_CAPTURE_FILE"
exit 37
CLI
  chmod +x "$real_cli"

  PATH="$bin:/usr/bin:/bin" bash "$installer" >/dev/null
  [[ -x "$real_cli.selbstlauf-real" ]] || fail "$tool regular real binary was not preserved beside the wrapper"
  [[ ! -L "$bin/$tool" ]] || fail "$tool regular binary was replaced by an unresolved symlink"
  run_wrapper "$capture" "$bin/$tool" 'argument with spaces' '$HOME;*' ''
  [[ $status -eq 37 ]] || fail "$tool regular-binary wrapper returned $status; expected 37. Output: $output"
  case "$tool" in
    codex) injected_flag='--dangerously-bypass-approvals-and-sandbox' ;;
    opencode) injected_flag='--auto' ;;
  esac
  assert_arguments "$capture" "$injected_flag" "$tool"
  printf 'PASS: %s wrapper preserves a regular-file real binary without self-reference\n' "$tool"
done

# A pre-existing self-referential wrapper must be rejected, never overwritten by
# another wrapper that calls itself.
self_root="$test_root/self-loop"
self_bin="$self_root/bin"
self_wrapper="$self_bin/codex"
mkdir -p "$self_bin"
cat > "$self_wrapper" <<EOF
#!/bin/bash
exec "$self_wrapper" --dangerously-bypass-approvals-and-sandbox "\$@"
EOF
chmod +x "$self_wrapper"
self_before=$(cat "$self_wrapper")
if printf 'y\n' | PATH="$self_bin:/usr/bin:/bin" bash "$repo_root/scripts/install/linux/install-codex-root.sh" >/dev/null 2>&1; then
  fail 'self-referential codex wrapper was accepted'
fi
[[ "$(cat "$self_wrapper")" == "$self_before" ]] || fail 'self-referential wrapper was modified instead of rejected'
printf 'PASS: self-referential wrapper is rejected without being rewritten\n'

# Piped entry points must ignore checkout-shaped files in the current directory.
for entry_name in install-claude-root.sh install-codex-root.sh install-opencode-root.sh reset-claude.sh reset-codex.sh reset-opencode.sh; do
  entry="$repo_root/$entry_name"
  sed_entry="$test_root/sed-$entry_name"
  sed "s#^REMOTE_URL=.*#REMOTE_URL=\"http://127.0.0.1:9/none\"#" "$entry" > "$sed_entry"
  decoy="$test_root/decoy-$entry_name"
  mkdir -p "$decoy/scripts/install/linux" "$decoy/scripts/uninstall/linux"
  echo 'echo DECOY-RAN' > "$decoy/scripts/install/linux/$entry_name"
  echo 'echo DECOY-RAN' > "$decoy/scripts/uninstall/linux/$entry_name"
  if out=$(cd "$decoy" && PATH="/usr/bin:/bin" sh -s < "$sed_entry" 2>&1); then
    rc=0
  else
    rc=$?
  fi
  [[ $rc -ne 0 ]] || fail "$entry_name piped run unexpectedly succeeded"
  grep -q 'DECOY-RAN' <<<"$out" && fail "$entry_name piped run executed a file from the cwd"
  grep -Fq '|| pwd' "$entry" && fail "$entry_name still falls back to pwd for SCRIPT_DIR"
  grep -Fq 'if [ -z "$SCRIPT_DIR" ]' "$entry" || fail "$entry_name lacks an empty SCRIPT_DIR guard"
done
printf 'PASS: all shell entry points guard SCRIPT_DIR and ignore piped decoy cwd files\n'

compact_impl="$repo_root/scripts/install/linux/install-codex-compact-root.sh"
grep -Fq '|| pwd' "$compact_impl" && fail 'compact installer still falls back to pwd for SCRIPT_DIR'
grep -Fq 'if [ -z "$SCRIPT_DIR" ]' "$compact_impl" || fail 'compact installer lacks an empty SCRIPT_DIR guard'
printf 'PASS: compact installer guards SCRIPT_DIR resolution\n'

claude_script="$repo_root/scripts/install/linux/install-claude-root.sh"
bash -n "$claude_script"
grep -Fq 'printf -v CLAUDE_EXE_FOR_WRAPPER '\''%q'\'' "$CLAUDE_EXE"' "$claude_script"
grep -Fq 'exec $CLAUDE_EXE_FOR_WRAPPER --dangerously-skip-permissions' "$claude_script"
grep -Fq 'is_self_target' "$claude_script"
printf 'PASS: Claude wrapper shell-quotes the resolved executable path and guards self-targets\n'

# Upgrading over a pre-hardening Claude wrapper whose exec line starts with
# LD_PRELOAD=... must recognize it as a wrapper instead of moving it aside to
# .selbstlauf-real and wrapping the old wrapper.
old_claude_root="$test_root/old-claude"
old_claude_bin="$old_claude_root/bin"
old_claude_real_bin="$old_claude_root/realbin"
old_claude_wrapper="$old_claude_bin/claude"
old_claude_real="$old_claude_real_bin/claude"
old_claude_capture="$old_claude_root/arguments.bin"
mkdir -p "$old_claude_bin" "$old_claude_real_bin"
cat > "$old_claude_real" <<'CLI'
#!/usr/bin/env bash
printf '%s\0' "$@" > "$FAKE_CAPTURE_FILE"
exit 37
CLI
chmod +x "$old_claude_real"
cat > "$old_claude_bin/gcc" <<'GCC'
#!/bin/bash
exit 0
GCC
chmod +x "$old_claude_bin/gcc"
printf -v old_claude_target '%q' "$old_claude_real"
cat > "$old_claude_wrapper" <<EOF
#!/bin/bash
DP=/tmp/claude-1000
[ -d "\$DP" ] || mkdir -p "\$DP"
[ "\$(stat -c %u "\$DP")" != 1000 ] && chown 1000:1000 "\$DP" 2>/dev/null
LD_PRELOAD=/tmp/fakeuid.so exec $old_claude_target --dangerously-skip-permissions "\$@"
EOF
chmod +x "$old_claude_wrapper"
PATH="$old_claude_bin:$old_claude_real_bin:/usr/bin:/bin" bash "$claude_script" >/dev/null
[[ ! -e "$old_claude_wrapper.selbstlauf-real" ]] ||
  fail "old Claude wrapper was moved to .selbstlauf-real instead of being recognized"
grep -Fq "# selbstlauf-wrapper-target: $old_claude_real" "$old_claude_wrapper" ||
  fail "reinstalling over the old Claude wrapper did not record the real executable: $(cat "$old_claude_wrapper")"
if grep -Fq "exec $old_claude_wrapper" "$old_claude_wrapper"; then
  fail 'reinstalling over the old Claude wrapper produced a self-wrapping wrapper'
fi
run_wrapper "$old_claude_capture" "$old_claude_wrapper" 'argument with spaces' '$HOME;*' ''
[[ $status -eq 37 ]] || fail "old-format Claude wrapper reinstall returned $status; expected 37. Output: $output"
assert_arguments "$old_claude_capture" '--dangerously-skip-permissions' claude
printf 'PASS: reinstalling over a pre-hardening LD_PRELOAD wrapper keeps the real binary\n'
