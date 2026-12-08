#!/usr/bin/env bash
# Self-check for claude/deepseek-peak-guard.sh.
#
#   bash claude/test-peak-guard.sh
#
# Runs the guard against a throwaway CLAUDE_CONFIG_DIR so your real
# ~/.claude/config is never touched. `date` is stubbed on PATH so the window
# logic can be exercised at any hour.
set -u
guard="$(cd "$(dirname "$0")" && pwd)/deepseek-peak-guard.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fails=0

export CLAUDE_CONFIG_DIR="$tmp/.claude"

DEEPSEEK_URL="https://api.deepseek.com/anthropic"
LENS_URL="http://127.0.0.1:8787"

# fixture <provider-override content> [overlay ANTHROPIC_BASE_URL] [--no-env-file]
fixture() {
  local base_url="${2:-$DEEPSEEK_URL}"
  rm -rf "$tmp/.claude"; mkdir -p "$tmp/.claude"
  printf '%s' '{"theme":"dark"}' > "$tmp/.claude/settings.json"
  if [ "${3:-}" != "--no-env-file" ]; then
    printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$base_url\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" \
      > "$tmp/.claude/.deepseek-env.json"
  fi
  printf '%s' "$1" > "$tmp/.claude/.provider-override"
}

# stub_date <dow> <hour> -> makes `date -u +%u`/`date -u +%H` on PATH report
# the given weekday/hour, for the guard's window logic.
stub_date() {
  mkdir -p "$tmp/bin"
  printf '#!/usr/bin/env bash\nfor a in "$@"; do\n  case "$a" in *%%u*) echo %s; exit 0;; *%%H*) echo %s; exit 0;; esac\ndone\n' \
    "$1" "$2" > "$tmp/bin/date"
  chmod +x "$tmp/bin/date"
}

guard_check() { # <label> <expected: block|pass> <ANTHROPIC_BASE_URL> <override> <dow> <hour> [overlay-base-url] [--no-env-file]
  stub_date "$5" "$6"
  fixture "$4" "${7:-$3}" "${8:-}"
  out="$(PATH="$tmp/bin:$PATH" ANTHROPIC_BASE_URL="$3" bash "$guard")"
  if [ "$2" = block ]; then
    case "$out" in *'"continue": false'*) got=block ;; *) got=pass ;; esac
  else
    [ -z "$out" ] && got=pass || got=block
  fi
  if [ "$got" = "$2" ]; then
    printf '  ok   %s\n' "$1"
  else
    printf '  FAIL %s\n         expected: %s\n         got:      %s\n' "$1" "$2" "$got"
    fails=$((fails + 1))
  fi
}

echo "deepseek-peak-guard.sh:"
guard_check "peak + DeepSeek session -> blocked"      block "$DEEPSEEK_URL" auto     5 07
guard_check "off-peak + DeepSeek session -> allowed"  pass  "$DEEPSEEK_URL" auto     5 20
guard_check "weekend + DeepSeek session -> allowed"   pass  "$DEEPSEEK_URL" auto     7 07
guard_check "override=deepseek pins past the block"   pass  "$DEEPSEEK_URL" deepseek 5 07
guard_check "override=DeepSeek (mixed case) pins too"  pass  "$DEEPSEEK_URL" DeepSeek 5 07
guard_check "override=pro does not pin DeepSeek"      block "$DEEPSEEK_URL" pro      5 07
guard_check "Claude Pro session is never blocked"     pass  ""               auto     5 07
guard_check "04:00 UTC is past the window"            pass  "$DEEPSEEK_URL" auto     5 04
guard_check "06:00 UTC is inside the second window"   block "$DEEPSEEK_URL" auto     5 06

# Lens (proxy-fronted) routes: recognized only via the overlay's declared value.
guard_check "lens URL, peak -> blocked"                          block "$LENS_URL" auto 5 07
guard_check "lens URL, off-peak -> allowed"                      pass  "$LENS_URL" auto 5 20
guard_check "lens URL, overlay missing -> allowed (fallback)"    pass  "$LENS_URL" auto 5 07 "" --no-env-file
guard_check 'lens URL declared as ${VAR} -> not recognized (known gap)' \
                                                                  pass  "$LENS_URL" auto 5 07 '${LENS_URL}'
guard_check ".provider-override=deepseek still pins past a lens URL" pass "$LENS_URL" deepseek 5 07

# Relocated config directory: CLAUDE_CONFIG_DIR points at a fixture the platform
# home variables cannot reach, so the guard must find the overlay only through it.
reloc="$tmp/relocated/.claude"
mkdir -p "$reloc"
printf '{"theme":"dark"}' > "$reloc/settings.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$reloc/.deepseek-env.json"
printf 'auto' > "$reloc/.provider-override"
missing_home="$tmp/does-not-exist"

stub_date 5 07
out="$(CLAUDE_CONFIG_DIR="$reloc" USERPROFILE="$missing_home" HOME="$missing_home" ANTHROPIC_BASE_URL="$LENS_URL" PATH="$tmp/bin:$PATH" bash "$guard")"
case "$out" in *'"continue": false'*) got=block ;; *) got=pass ;; esac
if [ "$got" = block ]; then
  printf '  ok   relocated config dir: guard blocks at peak\n'
else
  printf '  FAIL relocated config dir: guard did not block at peak\n         got: %s\n' "$out"
  fails=$((fails + 1))
fi

# Mirror case: CLAUDE_CONFIG_DIR unset, USERPROFILE and HOME disagree. Pins
# the guard's Windows-first fallback (${USERPROFILE:-$HOME}).
up_dir="$tmp/up/.claude"; hm_dir="$tmp/hm/.claude"
mkdir -p "$up_dir" "$hm_dir"
printf '{"theme":"dark"}' > "$up_dir/settings.json"
printf '{"theme":"dark"}' > "$hm_dir/settings.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$up_dir/.deepseek-env.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$hm_dir/.deepseek-env.json"
printf 'auto' > "$up_dir/.provider-override"
printf 'auto' > "$hm_dir/.provider-override"

stub_date 5 07
out="$(CLAUDE_CONFIG_DIR= USERPROFILE="$tmp/up" HOME="$tmp/hm" ANTHROPIC_BASE_URL="$LENS_URL" PATH="$tmp/bin:$PATH" bash "$guard")"
case "$out" in *'"continue": false'*) got=block ;; *) got=pass ;; esac
if [ "$got" = block ]; then
  printf '  ok   mirror case: guard resolves USERPROFILE over HOME when unset\n'
else
  printf '  FAIL mirror case: guard did not resolve USERPROFILE over HOME\n         got: %s\n' "$out"
  fails=$((fails + 1))
fi

echo
[ "$fails" -eq 0 ] && echo "all checks passed" || echo "$fails check(s) FAILED"
exit "$fails"
