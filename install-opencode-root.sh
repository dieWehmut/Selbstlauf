#!/bin/sh
set -eu

# Resolve the checkout directory only when this entry point is a real script
# file. A piped entry (`curl ... | sh`) has no script directory, and a failed
# `cd` must never fall back to the current working directory or `/`.
is_direct_script() {
  case "${0:-}" in
    ""|sh|dash|bash|ash|ksh|zsh|*/sh|*/dash|*/bash|*/ash|*/ksh|*/zsh) return 1 ;;
  esac
  [ -f "$0" ]
}

SCRIPT_DIR=""
if is_direct_script; then
  if ! SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd); then
    echo "error: could not resolve the directory of '$0'" >&2
    exit 1
  fi
  if [ -z "$SCRIPT_DIR" ]; then
    echo "error: resolved an empty script directory for '$0'" >&2
    exit 1
  fi
  IMPLEMENTATION="$SCRIPT_DIR/scripts/install/linux/install-opencode-root.sh"
  if [ -f "$IMPLEMENTATION" ]; then
    exec /bin/bash "$IMPLEMENTATION" "$@"
  fi
fi

REMOTE_URL="https://raw.githubusercontent.com/dieWehmut/Selbstlauf/main/scripts/install/linux/install-opencode-root.sh"
TEMP_SCRIPT=$(mktemp "${TMPDIR:-/tmp}/selbstlauf-entry.XXXXXX")
trap 'rm -f "$TEMP_SCRIPT"' EXIT HUP INT TERM
curl -fsSL "$REMOTE_URL" -o "$TEMP_SCRIPT"
exec /bin/bash "$TEMP_SCRIPT" "$@"
