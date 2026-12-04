#!/bin/sh
# Reports Claude Code's context usage to herdr-app as the terminal label
# ctx=<used>/<size> (tokens). ja-agents shows it on the agent's row. Prints nothing.
#   statusLine:       claude-context.sh         (statusline JSON on stdin)
#   SessionEnd hook:  claude-context.sh clear   (removes the label)

if [ -z "${HC_TERMINAL_ID:-}" ]; then
  cat >/dev/null
  exit 0
fi
hc_bin="$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc")"
if [ ! -x "$hc_bin" ]; then
  cat >/dev/null
  exit 0
fi
# The statusline runs after every message: label only when the value changes.
cache="${TMPDIR:-/tmp}/herdr-ja-ctx.$HC_TERMINAL_ID"

if [ "${1:-}" = "clear" ]; then
  cat >/dev/null
  rm -f "$cache"
  "$hc_bin" label "$HC_TERMINAL_ID" ctx= >/dev/null 2>&1
  exit 0
fi

value="$(python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
cw = d.get("context_window") or {}
size = cw.get("context_window_size") or 200000
cu = cw.get("current_usage") or {}
used = sum(cu.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
if not used and cw.get("used_percentage") is not None:
    used = int(size * float(cw["used_percentage"]) / 100)
print(f"{used}/{size}")
' 2>/dev/null)" || exit 0
[ -n "$value" ] || exit 0
[ "$(cat "$cache" 2>/dev/null)" = "$value" ] && exit 0
"$hc_bin" label "$HC_TERMINAL_ID" "ctx=$value" >/dev/null 2>&1 && printf '%s' "$value" >"$cache"
exit 0
