#!/bin/bash
set -e

# ──────────────────────────────────────────────
# OpenCode – auto-approve wrapper
#   - injects --auto (auto-approve permissions)
# ──────────────────────────────────────────────

COMMAND=opencode
INJECTED_FLAG='--auto'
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

LINK=$(command -v "$COMMAND" 2>/dev/null || true)
if [ -z "$LINK" ]; then
  echo "ERROR: $COMMAND not found in PATH." >&2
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
  echo "opencode wrapper already installed at $LINK"
  ans=""
  if ! read -rp "reinstall? [y/N] " ans; then
    ans=""
  fi
  [[ "$ans" == [yY] ]] || exit 0
fi

REAL=""
MOVE_REAL=0
if [ "$WRAPPER_ALREADY" = 1 ]; then
  if ! REAL=$(find_real_binary "$LINK"); then
    echo "ERROR: cannot resolve the real opencode binary for the existing wrapper at $LINK" >&2
    exit 1
  fi
elif [ -L "$LINK" ]; then
  REAL=$(readlink -f -- "$LINK" 2>/dev/null || true)
  if [ -z "$REAL" ] || [ ! -x "$REAL" ] ||
     is_self_target "$REAL" "$LINK" || is_wrapper_file "$REAL"; then
    echo "ERROR: cannot resolve opencode binary at $LINK" >&2
    exit 1
  fi
elif [ -f "$LINK" ] && [ -x "$LINK" ]; then
  REAL="$LINK.selbstlauf-real"
  if [ -e "$REAL" ]; then
    echo "ERROR: refusing to replace $LINK because $REAL already exists" >&2
    exit 1
  fi
  MOVE_REAL=1
else
  echo "ERROR: cannot resolve opencode binary at $LINK" >&2
  exit 1
fi

case "$REAL" in
  /*) ;;
  *) echo "ERROR: resolved opencode binary is not an absolute path: $REAL" >&2; exit 1 ;;
esac
case "$REAL" in
  *$'\n'*|*$'\r'*) echo "ERROR: refusing an opencode path containing a newline" >&2; exit 1 ;;
esac
if is_self_target "$REAL" "$LINK"; then
  echo "ERROR: refusing to write a self-referential opencode wrapper at $LINK" >&2
  exit 1
fi
if [ "$MOVE_REAL" != 1 ] && [ ! -x "$REAL" ]; then
  echo "ERROR: opencode binary is not executable: $REAL" >&2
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

printf -v REAL_FOR_WRAPPER '%q' "$REAL"
rm -f -- "$LINK"
cat > "$LINK" << WEOF
#!/bin/bash
$WRAPPER_MARKER$REAL
exec $REAL_FOR_WRAPPER --auto "\$@"
WEOF
chmod +x "$LINK"
trap - EXIT HUP INT TERM

echo "done. 'opencode' will now auto-approve permissions."
echo "(opencode binary: $REAL)"
