#!/usr/bin/env bash
# Blocks prompt submission during DeepSeek's announced peak-pricing hours
# (01:00-04:00 and 06:00-10:00 UTC, Monday-Friday; effective 2026-08-16),
# so Claude Code sessions backed by DeepSeek don't accidentally run at 2x price.
# Off-peak: everything else, including all weekend hours.
#
# Only applies when this session's outbound traffic actually targets the
# DeepSeek API (ANTHROPIC_BASE_URL pointed at DeepSeek) -- sessions running
# against the normal Anthropic API are unaffected regardless of time of day.
#
# Manual override: ~/.claude/.provider-override containing "deepseek" pins
# DeepSeek regardless of price/time -- this guard steps aside entirely.
#
# A session is DeepSeek-backed when ANTHROPIC_BASE_URL either names DeepSeek,
# or matches exactly what ~/.claude/.deepseek-env.json declares -- the second
# clause recognizes a local-proxy-fronted route (e.g. lens), whose URL contains
# no "deepseek" substring. Same rule as the provider auto-toggle's
# isDeepSeekBacked() (the two files implement one rule, not one piece of code).
# Known gap: unlike the JS hook, this grep does not resolve ${VAR} placeholders
# in the overlay's declared value, so a placeholder-declared route is not
# recognized here -- fails open (the prompt passes), i.e. today's behaviour,
# never a regression.

config_dir="${CLAUDE_CONFIG_DIR:-${USERPROFILE:-$HOME}/.claude}"
deepseek_env_file="$config_dir/.deepseek-env.json"

declared_base_url=""
if [ -f "$deepseek_env_file" ]; then
  declared_base_url=$(grep -o '"ANTHROPIC_BASE_URL"[[:space:]]*:[[:space:]]*"[^"]*"' "$deepseek_env_file" 2>/dev/null \
    | head -n1 | sed -E 's/.*:[[:space:]]*"([^"]*)"/\1/')
fi

case "${ANTHROPIC_BASE_URL:-}" in
  *deepseek*) ;;
  *)
    [ -n "$declared_base_url" ] && [ "${ANTHROPIC_BASE_URL:-}" = "$declared_base_url" ] || exit 0
    ;;
esac

override_file="$config_dir/.provider-override"
if [ -f "$override_file" ] && [ "$(tr -d '[:space:]' < "$override_file" | tr '[:upper:]' '[:lower:]')" = "deepseek" ]; then
  exit 0
fi

dow=$(date -u +%u)                 # 1=Mon ... 7=Sun
hour=$((10#$(date -u +%H)))        # strip leading zero to avoid octal parsing

is_weekday=0
[ "$dow" -ge 1 ] && [ "$dow" -le 5 ] && is_weekday=1

in_peak=0
if { [ "$hour" -ge 1 ] && [ "$hour" -lt 4 ]; } || { [ "$hour" -ge 6 ] && [ "$hour" -lt 10 ]; }; then
  in_peak=1
fi

if [ "$is_weekday" -eq 1 ] && [ "$in_peak" -eq 1 ]; then
  hh=$(printf "%02d" "$hour")
  printf '{"continue": false, "stopReason": "Blocked: current time is %s:xx UTC on a weekday, inside DeepSeek peak-pricing window (01:00-04:00 or 06:00-10:00 UTC, Mon-Fri), where API rates are 2x off-peak. Retry after the window closes, or off-peak (evenings/nights UTC, or any weekend).", "systemMessage": "Prompt blocked: DeepSeek peak-pricing hours (2x rate) are active."}' "$hh"
fi

exit 0
