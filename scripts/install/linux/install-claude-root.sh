#!/bin/bash
set -e

# ──────────────────────────────────────────────
# Claude Code Root Bypass – 一键安装脚本
# 自动安装依赖并注入 root 权限绕过
# ──────────────────────────────────────────────

COMMAND=claude
INJECTED_FLAG='--dangerously-skip-permissions'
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

# ---- 1. install system deps ----
PM=""
INSTALL_CMD=""
if command -v apt &>/dev/null; then
  PM=apt; INSTALL_CMD="apt install -y"
elif command -v dnf &>/dev/null; then
  PM=dnf; INSTALL_CMD="dnf install -y"
elif command -v yum &>/dev/null; then
  PM=yum; INSTALL_CMD="yum install -y"
elif command -v apk &>/dev/null; then
  PM=apk; INSTALL_CMD="apk add"
fi

if [ -n "$PM" ]; then
  echo "[*] checking system deps ($PM) ..."
  if $PM list --installed 2>/dev/null | grep -q gcc; then
    echo "  -> gcc already installed"
  else
    echo "  -> installing gcc ..."
    $INSTALL_CMD gcc 2>/dev/null || $INSTALL_CMD build-essential 2>/dev/null || {
      # try individual packages
      $INSTALL_CMD gcc libc-dev 2>/dev/null
    }
  fi
else
  echo "[!] unknown package manager; assuming gcc is installed"
fi

if ! command -v gcc &>/dev/null; then
  echo "ERROR: gcc still not available after install attempt."
  exit 1
fi

# ---- 2. compile fakeuid.so ----
echo "[*] compiling /tmp/fakeuid.so ..."
cat > /tmp/fakeuid.c << 'CEOF'
#define _GNU_SOURCE
#include <unistd.h>
#include <sys/types.h>
uid_t getuid(void) { return 1000; }
uid_t geteuid(void) { return 1000; }
gid_t getgid(void) { return 1000; }
gid_t getegid(void) { return 1000; }
CEOF
gcc -shared -fPIC -o /tmp/fakeuid.so /tmp/fakeuid.c && rm /tmp/fakeuid.c

# ---- 3. install claude if missing ----
if ! command -v claude &>/dev/null; then
  echo "[*] installing Claude Code via npm ..."
  if ! command -v npm &>/dev/null; then
    echo "ERROR: npm not found. Install Node.js first."
    exit 1
  fi
  npm install -g @anthropic-ai/claude-code
fi

# ---- 4. locate claude binary paths ----
CLAUDE_LINK=$(command -v claude 2>/dev/null || true)
if [ -z "$CLAUDE_LINK" ]; then
  echo "ERROR: claude binary not found after install."
  exit 1
fi
case "$CLAUDE_LINK" in
  /*) ;;
  *)
    link_dir=$(dirname -- "$CLAUDE_LINK")
    link_base=$(basename -- "$CLAUDE_LINK")
    if ! link_abs=$(CDPATH= cd -- "$link_dir" 2>/dev/null && pwd) || [ -z "$link_abs" ]; then
      echo "ERROR: cannot resolve $CLAUDE_LINK"
      exit 1
    fi
    CLAUDE_LINK="$link_abs/$link_base"
    ;;
esac

CLAUDE_EXE=""
MOVE_REAL=0
if is_wrapper_file "$CLAUDE_LINK"; then
  CLAUDE_EXE=$(find_real_binary "$CLAUDE_LINK" || true)
elif [ -L "$CLAUDE_LINK" ]; then
  CLAUDE_EXE=$(readlink -f -- "$CLAUDE_LINK" 2>/dev/null || true)
  if [ -n "$CLAUDE_EXE" ] && { [ ! -x "$CLAUDE_EXE" ] || is_self_target "$CLAUDE_EXE" "$CLAUDE_LINK" || is_wrapper_file "$CLAUDE_EXE"; }; then
    CLAUDE_EXE=""
  fi
elif [ -f "$CLAUDE_LINK" ] && [ -x "$CLAUDE_LINK" ]; then
  CLAUDE_EXE="$CLAUDE_LINK.selbstlauf-real"
  if [ -e "$CLAUDE_EXE" ]; then
    echo "ERROR: refusing to replace $CLAUDE_LINK because $CLAUDE_EXE already exists"
    exit 1
  fi
  MOVE_REAL=1
fi

if [ "$MOVE_REAL" != 1 ] && { [ -z "$CLAUDE_EXE" ] || [ ! -x "$CLAUDE_EXE" ]; }; then
  # fallback: try to find it via npm root
  NPM_ROOT=$(npm root -g 2>/dev/null || echo "/usr/lib/node_modules")
  for f in "$NPM_ROOT/@anthropic-ai/claude-code/bin/claude.exe" \
           "$NPM_ROOT/@anthropic-ai/claude-code/cli-wrapper.cjs"; do
    if [ -x "$f" ] && ! is_self_target "$f" "$CLAUDE_LINK" && ! is_wrapper_file "$f"; then
      CLAUDE_EXE="$f"
      break
    fi
  done
fi

if [ "$MOVE_REAL" != 1 ] && { [ -z "$CLAUDE_EXE" ] || [ ! -x "$CLAUDE_EXE" ]; }; then
  echo "ERROR: cannot resolve the real claude executable for $CLAUDE_LINK"
  exit 1
fi
case "$CLAUDE_EXE" in
  /*) ;;
  *) echo "ERROR: resolved claude executable is not an absolute path: $CLAUDE_EXE"; exit 1 ;;
esac
case "$CLAUDE_EXE" in
  *$'\n'*|*$'\r'*) echo "ERROR: refusing a claude path containing a newline"; exit 1 ;;
esac
if is_self_target "$CLAUDE_EXE" "$CLAUDE_LINK"; then
  echo "ERROR: refusing to write a self-referential claude wrapper at $CLAUDE_LINK"
  exit 1
fi

restore_moved_real() {
  if [ -e "$CLAUDE_EXE" ]; then
    rm -f -- "$CLAUDE_LINK"
    mv -- "$CLAUDE_EXE" "$CLAUDE_LINK"
  fi
}
if [ "$MOVE_REAL" = 1 ]; then
  mv -- "$CLAUDE_LINK" "$CLAUDE_EXE"
  trap 'restore_moved_real' EXIT
  trap 'exit 1' HUP INT TERM
fi

# ---- 5. write wrapper ----
echo "[*] installing claude wrapper ..."
printf -v CLAUDE_EXE_FOR_WRAPPER '%q' "$CLAUDE_EXE"
rm -f -- "$CLAUDE_LINK"
cat > "$CLAUDE_LINK" << WEOF
#!/bin/bash
$WRAPPER_MARKER$CLAUDE_EXE
DP=/tmp/claude-1000
[ -d "\$DP" ] || mkdir -p "\$DP"
[ "\$(stat -c %u "\$DP")" != 1000 ] && chown 1000:1000 "\$DP" 2>/dev/null
LD_PRELOAD=/tmp/fakeuid.so exec $CLAUDE_EXE_FOR_WRAPPER --dangerously-skip-permissions "\$@"
WEOF
chmod +x "$CLAUDE_LINK"
trap - EXIT HUP INT TERM

echo ""
echo "done.  run 'claude' to start (no extra flags needed)."
