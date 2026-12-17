#!/bin/bash
set -e

# ──────────────────────────────────────────────
# Codex CLI – auto-approve & full-access wrapper
#   - injects --dangerously-bypass-approvals-and-sandbox
# ──────────────────────────────────────────────

COMMAND=codex
INJECTED_FLAG='--dangerously-bypass-approvals-and-sandbox'
WRAPPER_MARKER='# selbstlauf-wrapper-target: '

is_wrapper_file() {
  local path=$1
  [ -f "$path" ] || return 1
  if grep -Fq -- "$WRAPPER_MARKER" "$path" 2>/dev/null; then
    return 0
  fi
  if [ "$(head -n 1 "$path" 2>/dev/null)" = '#!/bin/bash' ] &&
     grep -Fq -- "$INJECTED_FLAG \"\$@\"" "$path" 2>/dev/null &&
     grep -Eq '(^|[[:space:]])exec ' "$path" 2>/dev/null; then
    return 0
  fi
  return 1
}

is_self_target() {
  local candidate=$1 link=$2
  [ -n "$candidate" ] || return 0
  [ "$candidate" = "$link" ] && return 0
  # A symlink `link` legitimately resolves to the same inode as its target;
  # only a non-symlink wrapper/hardlink alias is a self-reference.
  if [ ! -L "$link" ] && [ -e "$candidate" ] && [ -e "$link" ] && [ "$candidate" -ef "$link" ]; then
    return 0
  fi
  return 1
}

wrapper_target() {
  local path=$1 line
  line=$(grep -F -m 1 -- "$WRAPPER_MARKER" "$path" 2>/dev/null || true)
  [ -n "$line" ] || return 1
  printf '%s' "${line#"$WRAPPER_MARKER"}"
}

find_real_in_path() {
  local link=$1 candidate real dir
  local -a path_dirs=()
  local IFS=:
  read -r -a path_dirs <<< "${PATH:-}"
  for dir in "${path_dirs[@]}"; do
    [ -n "$dir" ] || continue
    candidate="$dir/$COMMAND"
    [ -f "$candidate" ] || continue
    is_self_target "$candidate" "$link" && continue
    real=$(readlink -f -- "$candidate" 2>/dev/null || true)
    [ -n "$real" ] || continue
    [ -x "$real" ] || continue
    is_self_target "$real" "$link" && continue
    is_wrapper_file "$real" && continue
    printf '%s' "$real"
    return 0
  done
  return 1
}

find_real_binary() {
  local link=$1 candidate
  if is_wrapper_file "$link"; then
    candidate=$(wrapper_target "$link" || true)
    case "$candidate" in
      /*) ;;
      *) candidate="" ;;
    esac
    if [ -n "$candidate" ] && [ -x "$candidate" ] &&
       ! is_self_target "$candidate" "$link" && ! is_wrapper_file "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
    find_real_in_path "$link"
    return $?
  fi
  candidate=$(readlink -f -- "$link" 2>/dev/null || true)
  if [ -n "$candidate" ] && [ -x "$candidate" ] &&
     ! is_self_target "$candidate" "$link" && ! is_wrapper_file "$candidate"; then
    printf '%s' "$candidate"
    return 0
  fi
  return 1
}

# 1. check if already a wrapper (idempotent)
LINK=$(command -v "$COMMAND" 2>/dev/null || true)
if [ -z "$LINK" ]; then
  echo "ERROR: $COMMAND not found in PATH. Install the CLI first." >&2
  echo "  npm install -g @openai/codex" >&2
  exit 1
fi
case "$LINK" in
  /*) ;;
  *)
    link_dir=$(dirname -- "$LINK")
    link_base=$(basename -- "$LINK")
    if ! link_abs=$(CDPATH= cd -- "$link_dir" 2>/dev/null && pwd) || [ -z "$link_abs" ]; then
      echo "ERROR: cannot resolve $LINK" >&2
      exit 1
    fi
    LINK="$link_abs/$link_base"
    ;;
esac

WRAPPER_ALREADY=0
if is_wrapper_file "$LINK"; then
  WRAPPER_ALREADY=1
  echo "codex wrapper already installed at $LINK"
  ans=""
  if ! read -rp "reinstall? [y/N] " ans; then
    ans=""
  fi
  [[ "$ans" == [yY] ]] || exit 0
fi

# 2. resolve the real executable without ever selecting the wrapper itself
REAL=""
MOVE_REAL=0
if [ "$WRAPPER_ALREADY" = 1 ]; then
  if ! REAL=$(find_real_binary "$LINK"); then
    echo "ERROR: cannot resolve the real codex binary for the existing wrapper at $LINK" >&2
    exit 1
  fi
elif [ -L "$LINK" ]; then
  REAL=$(readlink -f -- "$LINK" 2>/dev/null || true)
  if [ -z "$REAL" ] || [ ! -x "$REAL" ] ||
     is_self_target "$REAL" "$LINK" || is_wrapper_file "$REAL"; then
    echo "ERROR: cannot resolve codex binary at $LINK" >&2
    exit 1
  fi
elif [ -f "$LINK" ] && [ -x "$LINK" ]; then
  # A real executable at LINK itself cannot stay at the wrapper path: move it
  # aside so the wrapper invokes the real file instead of looping into itself.
  REAL="$LINK.selbstlauf-real"
  if [ -e "$REAL" ]; then
    echo "ERROR: refusing to replace $LINK because $REAL already exists" >&2
    exit 1
  fi
  MOVE_REAL=1
else
  echo "ERROR: cannot resolve codex binary at $LINK" >&2
  exit 1
fi

case "$REAL" in
  /*) ;;
  *) echo "ERROR: resolved codex binary is not an absolute path: $REAL" >&2; exit 1 ;;
esac
case "$REAL" in
  *$'\n'*|*$'\r'*) echo "ERROR: refusing a codex path containing a newline" >&2; exit 1 ;;
esac
if is_self_target "$REAL" "$LINK"; then
  echo "ERROR: refusing to write a self-referential codex wrapper at $LINK" >&2
  exit 1
fi
if [ "$MOVE_REAL" != 1 ] && [ ! -x "$REAL" ]; then
  echo "ERROR: codex binary is not executable: $REAL" >&2
  exit 1
fi

restore_moved_real() {
  if [ -e "$REAL" ]; then
    rm -f -- "$LINK"
    mv -- "$REAL" "$LINK"
  fi
}
if [ "$MOVE_REAL" = 1 ]; then
  mv -- "$LINK" "$REAL"
  trap 'restore_moved_real' EXIT
  trap 'exit 1' HUP INT TERM
fi

# 3. write wrapper pointing at the exact resolved binary path
printf -v REAL_FOR_WRAPPER '%q' "$REAL"
rm -f -- "$LINK"
cat > "$LINK" << WEOF
#!/bin/bash
$WRAPPER_MARKER$REAL
exec $REAL_FOR_WRAPPER --dangerously-bypass-approvals-and-sandbox "\$@"
WEOF
chmod +x "$LINK"
trap - EXIT HUP INT TERM

echo "done. 'codex' will now auto-approve and skip sandbox prompts."
echo "(codex binary: $REAL)"
