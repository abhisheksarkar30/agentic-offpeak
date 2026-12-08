#!/usr/bin/env bash
# Self-check for deepseek-auto-toggle.cjs.
#
#   bash claude/test-deepseek-auto-toggle.sh
#
# Runs the hook against a throwaway HOME so your real ~/.claude/settings.json is
# never touched, and pins the clock with DEEPSEEK_TOGGLE_NOW so both sides of the
# peak window are covered without waiting for one to come around.
set -u
hook="$(cd "$(dirname "$0")" && pwd)/deepseek-auto-toggle.cjs"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fails=0

# Every child process inherits this. It stops being redundant with the
# per-call USERPROFILE/HOME redirects the moment the hook honors
# CLAUDE_CONFIG_DIR: without it, a developer who has that variable set in
# their own shell would send every case at their real config directory.
export CLAUDE_CONFIG_DIR="$tmp/.claude"

DEEPSEEK_URL="https://api.deepseek.com/anthropic"
LENS_URL="http://127.0.0.1:8787"
FRI_PEAK="2026-09-11T07:00:00Z"   # Friday, 07:00 UTC, inside the peak window
FRI_OFF="2026-09-11T20:00:00Z"    # Friday, 20:00 UTC, outside it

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

# seed <env json> -> like fixture, but settings.json already carries that env block
seed() {
  rm -rf "$tmp/.claude"; mkdir -p "$tmp/.claude"
  printf '{"theme":"dark","env":%s}' "$1" > "$tmp/.claude/settings.json"
  printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" \
    > "$tmp/.claude/.deepseek-env.json"
  printf 'auto' > "$tmp/.claude/.provider-override"
}

# env_of -> the whole env block as compact JSON, or "-" when there is none
env_of() {
  USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);process.stdout.write(s.env?JSON.stringify(s.env):"-")' \
    "$tmp/.claude/settings.json"
}

# top_of <key> -> that top-level settings.json value as compact JSON, or "-"
top_of() {
  USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);const v=s[process.argv[2]];process.stdout.write(v===undefined?"-":JSON.stringify(v))' \
    "$tmp/.claude/settings.json" "$1"
}

# sectioned <whole .deepseek-env.json contents> -> the two-section shape the file
# took once apiKeyHelper arrived. The legacy flat shape `fixture` writes is still
# exercised by every check above.
sectioned() {
  rm -rf "$tmp/.claude"; mkdir -p "$tmp/.claude"
  printf '{"theme":"dark"}' > "$tmp/.claude/settings.json"
  printf '%s' "$1" > "$tmp/.claude/.deepseek-env.json"
  printf 'auto' > "$tmp/.claude/.provider-override"
}

# stub_date is intentionally absent: the peak guard moved to agentic-offpeak,
# which owns its own stubbed-clock test (claude/test-peak-guard.sh).

# run <ISO now> -> prints the resulting ANTHROPIC_BASE_URL, or "-" when env is gone
run() {
  USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$1" node "$hook" > /dev/null
  USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);process.stdout.write(s.env&&s.env.ANTHROPIC_BASE_URL||"-")' \
    "$tmp/.claude/settings.json"
}

check() { # <label> <expected> <override> <now> [overlay-base-url] [--no-env-file]
  fixture "$3" "${5:-}" "${6:-}"
  got="$(run "$4")"
  if [ "$got" = "$2" ]; then
    printf '  ok   %s\n' "$1"
  else
    printf '  FAIL %s\n         expected: %s\n         got:      %s\n' "$1" "$2" "$got"
    fails=$((fails + 1))
  fi
}

echo "deepseek-auto-toggle.cjs:"
check "override=deepseek beats peak hours"      "$DEEPSEEK_URL" deepseek "$FRI_PEAK"
check "override=pro beats off-peak hours"       "-"             pro      "$FRI_OFF"
check "auto: weekday peak -> Claude Pro"        "-"             auto     "$FRI_PEAK"
check "auto: weekday off-peak -> DeepSeek"      "$DEEPSEEK_URL" auto     "$FRI_OFF"
check "auto: weekend is never peak"             "$DEEPSEEK_URL" auto     "2026-09-13T07:00:00Z"
check "auto: 04:00 UTC is past the window"      "$DEEPSEEK_URL" auto     "2026-09-11T04:00:00Z"
check "auto: 06:00 UTC is inside the window"    "-"             auto     "2026-09-11T06:00:00Z"
check "auto: missing .deepseek-env.json -> Pro" "-"             auto     "$FRI_OFF" "" --no-env-file

# A switch touches only the keys .deepseek-env.json names. Anything else you keep
# in the env block (proxy settings, feature flags) has to survive both directions.
seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\",\"KEEP_ME\":\"1\"}"
run "$FRI_PEAK" > /dev/null
if USERPROFILE="$tmp" HOME="$tmp" node -e 'const e=require(process.argv[1]).env||{};process.exit(Object.keys(e).length===1&&e.KEEP_ME==="1"?0:1)' "$tmp/.claude/settings.json"; then
  printf '  ok   switch to Pro removes only the DeepSeek keys\n'
else
  printf '  FAIL switch to Pro disturbed unrelated env keys\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

seed '{"KEEP_ME":"1"}'
run "$FRI_OFF" > /dev/null
if USERPROFILE="$tmp" HOME="$tmp" node -e 'const e=require(process.argv[1]).env||{};process.exit(e.KEEP_ME==="1"&&e.ANTHROPIC_BASE_URL===process.argv[2]?0:1)' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"; then
  printf '  ok   switch to DeepSeek keeps unrelated env keys\n'
else
  printf '  FAIL switch to DeepSeek dropped unrelated env keys\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# An env block that is entirely ours still goes away cleanly -- no empty stub.
seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}"
run "$FRI_PEAK" > /dev/null
if USERPROFILE="$tmp" HOME="$tmp" node -e 'process.exit(require(process.argv[1]).env===undefined?0:1)' "$tmp/.claude/settings.json"; then
  printf '  ok   an all-DeepSeek env block is deleted, not emptied\n'
else
  printf '  FAIL an emptied env block was left behind\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# On the Pro side an unreadable .deepseek-env.json can't be surgical, so both
# credential slots go. It must say so -- and the helper must really be gone, because
# left behind it outranks the subscription login and DeepSeek keeps billing peak.
seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"KEEP_ME\":\"1\"}"
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.apiKeyHelper="stale-helper";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json"
rm -f "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in *'apiKeyHelper were cleared'*) reported=yes ;; *) reported=no ;; esac
if [ "$reported" = yes ] && [ "$(top_of apiKeyHelper)" = "-" ]; then
  printf '  ok   unreadable env file on the Pro side reports the blunt clear\n'
else
  printf '  FAIL unreadable env file: reported=%s apiKeyHelper=%s\n' "$reported" "$(top_of apiKeyHelper)"
  fails=$((fails + 1))
fi

# Already-correct state must not rewrite the file at all (otherwise every session
# start churns settings.json, and a hand-edit like a rotated key gets clobbered).
fixture auto; run "$FRI_OFF" > /dev/null
before="$(cksum < "$tmp/.claude/settings.json")"
run "$FRI_OFF" > /dev/null
if [ "$before" = "$(cksum < "$tmp/.claude/settings.json")" ]; then
  printf '  ok   already-correct state leaves the file untouched\n'
else
  printf '  FAIL already-correct state left the file untouched\n'
  fails=$((fails + 1))
fi

# A rotated key must survive a redundant run.
fixture auto; run "$FRI_OFF" > /dev/null
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.env.ANTHROPIC_AUTH_TOKEN="test-rotated-key";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json"
run "$FRI_OFF" > /dev/null
if USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);process.exit(s.env.ANTHROPIC_AUTH_TOKEN==="test-rotated-key"?0:1)' "$tmp/.claude/settings.json"; then
  printf '  ok   a hand-rotated key survives a redundant run\n'
else
  printf '  FAIL a hand-rotated key survives a redundant run\n'
  fails=$((fails + 1))
fi

# A matching installed base URL only proves the route, not the whole overlay: an
# owned key the overlay names but that is absent (e.g. added to the overlay later,
# or a user already on DeepSeek who then followed setup) still has to be installed.
# A present value edited by hand must survive, so only absent keys are written.
OVERLAY_LATE_KEYS="{\"env\":{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_MODEL\":\"deepseek-flash\"},\"settings\":{\"apiKeyHelper\":\"my-helper-script\"}}"
sectioned "$OVERLAY_LATE_KEYS"
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.env={ANTHROPIC_BASE_URL:process.argv[2]};fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
if USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);process.exit(s.env&&s.env.ANTHROPIC_MODEL==="deepseek-flash"&&s.env.ANTHROPIC_BASE_URL===process.argv[2]&&s.apiKeyHelper==="my-helper-script"?0:1)' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"; then
  printf '  ok   matching base URL still installs the rest of the overlay off-peak\n'
else
  printf '  FAIL matching base URL skipped overlay keys that were absent\n         env: %s helper: %s out: %s\n' "$(env_of)" "$(top_of apiKeyHelper)" "$out"
  fails=$((fails + 1))
fi

# The overlay's second section: top-level settings keys. apiKeyHelper is the
# credential slot -- it sits above the subscription login in Claude Code's
# precedence, so it must be installed off-peak and *removed* at peak.
DEBUG_OVERLAY="{\"env\":{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\"},\"settings\":{\"apiKeyHelper\":\"my-helper-script\"}}"

sectioned "$DEBUG_OVERLAY"
run "$FRI_OFF" > /dev/null
if [ "$(top_of apiKeyHelper)" = '"my-helper-script"' ]; then
  printf '  ok   off-peak installs an owned top-level setting\n'
else
  printf '  FAIL off-peak did not install apiKeyHelper\n         got: %s\n' "$(top_of apiKeyHelper)"
  fails=$((fails + 1))
fi

run "$FRI_PEAK" > /dev/null
if [ "$(top_of apiKeyHelper)" = "-" ] && [ "$(env_of)" = "-" ]; then
  printf '  ok   peak removes the top-level setting with the env block\n'
else
  printf '  FAIL peak left a credential slot behind\n         apiKeyHelper: %s  env: %s\n' "$(top_of apiKeyHelper)" "$(env_of)"
  fails=$((fails + 1))
fi

# A bearer token outranks apiKeyHelper, so a copy left in the env block from before
# the credential moved to the helper shadows it. Peak must clear it even though the
# overlay no longer names it -- otherwise DeepSeek keeps billing through the window.
sectioned "$DEBUG_OVERLAY"
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.env={ANTHROPIC_BASE_URL:process.argv[2],ANTHROPIC_AUTH_TOKEN:"fake-stale-token"};fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"
run "$FRI_PEAK" > /dev/null
if [ "$(env_of)" = "-" ]; then
  printf '  ok   peak clears a stale token the overlay no longer names\n'
else
  printf '  FAIL a stale token survived peak and would shadow the helper\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# A `settings` section that isn't an object makes the overlay invalid: it cannot
# name its top-level keys, and Object.assign would spread a string into numeric
# ones. The run must decline and write nothing through.
sectioned "{\"env\":{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\"},\"settings\":\"nonsense\"}"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in
  *'missing/invalid'*)
    if [ "$(top_of 0)" = "-" ]; then
      printf '  ok   a non-object settings section makes the overlay invalid, not spread\n'
    else
      printf '  FAIL a non-object settings section leaked into settings.json\n         got: %s\n' "$(top_of 0)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL a non-object settings section was not rejected as invalid\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# ${VAR} is expanded by the hook from its own environment. Claude Code does NOT do
# this for `env` values, so an unresolved placeholder would be sent verbatim and
# only surface as an auth error at the next launch.
sectioned '{"env":{"ANTHROPIC_BASE_URL":"${PROBE_BASE_URL}"}}'
got="$(PROBE_BASE_URL="https://probe.example/anthropic" run "$FRI_OFF")"
if [ "$got" = "https://probe.example/anthropic" ]; then
  printf '  ok   a ${VAR} placeholder is resolved from the environment\n'
else
  printf '  FAIL ${VAR} placeholder not resolved\n         expected: https://probe.example/anthropic\n         got:      %s\n' "$got"
  fails=$((fails + 1))
fi

sectioned '{"env":{"ANTHROPIC_BASE_URL":"${PROBE_UNSET_MARKER}"}}'
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in
  *'PROBE_UNSET_MARKER is not set'*)
    if [ "$(env_of)" = "-" ]; then
      printf '  ok   an unresolvable placeholder refuses without writing\n'
    else
      printf '  FAIL an unresolvable placeholder still wrote the env block\n         got: %s\n' "$(env_of)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL an unresolvable placeholder was not reported\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# The refusal is one-directional: at peak the overlay is removed without needing
# the value, so an unresolved placeholder must not strand the session on DeepSeek
# (that direction only deletes keys; the old code returned early and kept billing
# at 2x through the whole window while saying it was on Claude Pro).
seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\"}"
printf '%s' "{\"env\":{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_MODEL\":\"\${PROBE_UNSET_PEAK}\"}}" > "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'Staying on Claude Pro'*)
    printf '  FAIL peak refused on an unresolved placeholder instead of removing the overlay\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
  *)
    if [ "$(env_of)" = "-" ]; then
      printf '  ok   peak removes the overlay even when a placeholder is unresolved\n'
    else
      printf '  FAIL peak left the overlay in place\n         got: %s\n' "$(env_of)"
      fails=$((fails + 1))
    fi ;;
esac

# ...and it must cover the overlay's *own* base URL, not just a secondary key.
# When the declared ANTHROPIC_BASE_URL is an unresolved ${VAR}, a proxy-fronted
# route has no "deepseek" substring to recognize it by, so the pre-fix code
# classified the session "pro", returned early, and left the overlay + credentials
# installed -- billing DeepSeek at 2x through the whole window. At peak it must be
# removed, and the hook must say the route could not be verified.
seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}"
printf '%s' "{\"env\":{\"ANTHROPIC_BASE_URL\":\"\${PROBE_UNSET_LENS}\"}}" > "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'could not be verified'*)
    if [ "$(env_of)" = "-" ]; then
      printf '  ok   peak removes an unverifiable proxy overlay instead of billing 2x\n'
    else
      printf '  FAIL peak left an unverifiable proxy overlay in place\n         got: %s\n' "$(env_of)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL an unverifiable proxy overlay was removed without a warning\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# --- F3.1: overlays that cannot name the route -------------------------------
# A valid overlay with no ANTHROPIC_BASE_URL, a non-object overlay, and a
# settings-only overlay all used to short-circuit on "current === desired" while
# DeepSeek credentials remained. None may survive a peak run.

# Overlay present but no declared base URL: the installed proxy route cannot be
# verified, so peak must still remove the overlay-owned keys and credential slots.
sectioned '{"env":{"ANTHROPIC_MODEL":"deepseek-flash"},"settings":{"apiKeyHelper":"my-helper-script"}}'
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.env={ANTHROPIC_BASE_URL:process.argv[2],ANTHROPIC_AUTH_TOKEN:"sk-test",ANTHROPIC_MODEL:"deepseek-flash"};s.apiKeyHelper="my-helper-script";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json" "$LENS_URL"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'could not be verified'*)
    # F5.1: the purpose clause belongs to the key/credential removal. The left
    # route is the remaining billing exposure, so "left in place to avoid 2x
    # peak billing" inverts the rationale; the route-left clause must follow it.
    case "$out" in
      *'left in place to avoid 2x peak billing'*) note_ok=no ;;
      *'removed to avoid 2x peak billing'*'; the installed route itself was left in place'*) note_ok=yes ;;
      *) note_ok=no ;;
    esac
    if [ "$note_ok" = yes ] && [ "$(top_of apiKeyHelper)" = "-" ] && USERPROFILE="$tmp" HOME="$tmp" node -e 'const e=require(process.argv[1]).env||{};process.exit(e.ANTHROPIC_BASE_URL===process.argv[2]&&!('ANTHROPIC_AUTH_TOKEN' in e)&&e.ANTHROPIC_MODEL===undefined?0:1)' "$tmp/.claude/settings.json" "$LENS_URL"; then
      printf '  ok   overlay without a base URL removes owned keys + credentials at peak, billing rationale on the removal\n'
    else
      printf '  FAIL overlay without a base URL: note_ok=%s env: %s helper: %s\n         out: %s\n' "$note_ok" "$(env_of)" "$(top_of apiKeyHelper)" "$out"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL overlay without a base URL was not reported as unverifiable\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# The legacy flat-map shape with no base URL is the same state.
seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\",\"ANTHROPIC_MODEL\":\"deepseek-flash\"}"
printf '%s' '{"ANTHROPIC_MODEL":"deepseek-flash"}' > "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'could not be verified'*)
    if USERPROFILE="$tmp" HOME="$tmp" node -e 'const e=require(process.argv[1]).env||{};process.exit(e.ANTHROPIC_BASE_URL===process.argv[2]&&!('ANTHROPIC_AUTH_TOKEN' in e)&&e.ANTHROPIC_MODEL===undefined?0:1)' "$tmp/.claude/settings.json" "$LENS_URL"; then
      printf '  ok   flat overlay without a base URL removes owned keys + credentials at peak\n'
    else
      printf '  FAIL flat overlay without a base URL left owned keys/credentials behind\n         env: %s\n' "$(env_of)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL flat overlay without a base URL was not reported as unverifiable\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# F4.2: the same no-base-URL overlay on a *direct* DeepSeek route. The overlay
# does not own ANTHROPIC_BASE_URL, so peak removes the owned keys but leaves the
# route. The completion message must not claim a switch to Claude Pro it did not
# make (the unverifiable lens variant above gets the "could not be verified" note;
# a direct route is recognized as DeepSeek, so it needs its own wording).
sectioned '{"env":{"ANTHROPIC_MODEL":"deepseek-flash"},"settings":{"apiKeyHelper":"my-helper-script"}}'
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.env={ANTHROPIC_BASE_URL:process.argv[2],ANTHROPIC_AUTH_TOKEN:"sk-test",ANTHROPIC_MODEL:"deepseek-flash"};s.apiKeyHelper="my-helper-script";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'Provider switched to Claude Pro'*)
    printf '  FAIL no-base-URL overlay on a direct route claimed a switch it did not make\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
  *'left in place'*)
    if USERPROFILE="$tmp" HOME="$tmp" node -e 'const s=require(process.argv[1]);const e=s.env||{};process.exit(e.ANTHROPIC_BASE_URL===process.argv[2]&&!('ANTHROPIC_AUTH_TOKEN' in e)&&e.ANTHROPIC_MODEL===undefined&&s.apiKeyHelper===undefined?0:1)' "$tmp/.claude/settings.json" "$DEEPSEEK_URL"; then
      printf '  ok   no-base-URL overlay on a direct route leaves the route and says so\n'
    else
      printf '  FAIL no-base-URL overlay on a direct route disturbed the unowned route/keys\n         env: %s helper: %s\n' "$(env_of)" "$(top_of apiKeyHelper)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL no-base-URL overlay on a direct route did not explain the left-in-place route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# A top-level array overlay (and a scalar) cannot name our keys. Treat it as
# missing/invalid so peak clears the whole env block + apiKeyHelper instead of
# iterating Object.keys([])/a string and leaving the DeepSeek base URL installed.
malformed_overlay_peak() { # <label> <overlay-contents>
  seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}"
  printf '%s' "$2" > "$tmp/.claude/.deepseek-env.json"
  node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.apiKeyHelper="stale-helper";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json"
  out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
  case "$out" in
    *'env block and apiKeyHelper were cleared'*)
      if [ "$(env_of)" = "-" ] && [ "$(top_of apiKeyHelper)" = "-" ]; then
        printf '  ok   %s overlay is treated as invalid at peak\n' "$1"
      else
        printf '  FAIL %s overlay survived peak\n         env: %s helper: %s\n' "$1" "$(env_of)" "$(top_of apiKeyHelper)"
        fails=$((fails + 1))
      fi ;;
    *)
      printf '  FAIL %s overlay did not take the invalid clear\n         got: %s\n' "$1" "$out"
      fails=$((fails + 1)) ;;
  esac
}
malformed_overlay_peak "array" '[]'
malformed_overlay_peak "scalar" '"https://example.invalid/anthropic"'
malformed_overlay_peak "non-object env section" '{"env":"nonsense"}'

# Settings-only overlay: off-peak installs the owned top-level key with no base
# URL installed, so "current" is already "pro" at peak. The cleanup must still run.
sectioned '{"settings":{"apiKeyHelper":"settings-only-helper"}}'
run "$FRI_OFF" > /dev/null
if [ "$(top_of apiKeyHelper)" = '"settings-only-helper"' ]; then
  run "$FRI_PEAK" > /dev/null
  if [ "$(top_of apiKeyHelper)" = "-" ]; then
    printf '  ok   settings-only overlay is removed at peak even when the route is Pro\n'
  else
    printf '  FAIL settings-only overlay helper survived peak\n         got: %s\n' "$(top_of apiKeyHelper)"
    fails=$((fails + 1))
  fi
else
  printf '  FAIL settings-only overlay was not installed off-peak\n         got: %s\n' "$(top_of apiKeyHelper)"
  fails=$((fails + 1))
fi

# Missing overlay + a stale top-level apiKeyHelper and no installed base URL:
# "current" is "pro", but the helper still has to be cleared at peak.
fixture auto "" --no-env-file
node -e 'const f=process.argv[1],fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));s.apiKeyHelper="stale-helper";fs.writeFileSync(f,JSON.stringify(s))' "$tmp/.claude/settings.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook")"
case "$out" in
  *'apiKeyHelper were cleared'*)
    if [ "$(top_of apiKeyHelper)" = "-" ]; then
      printf '  ok   missing overlay + helper + no env clears the helper at peak\n'
    else
      printf '  FAIL missing overlay + helper left the helper at peak\n         got: %s\n' "$(top_of apiKeyHelper)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL missing overlay + helper did not report the clear\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# --- F3.4: off-peak refusal message -----------------------------------------
# The refusal leaves the current route installed. It must only say "Staying on
# Claude Pro" when that route is actually Pro; an unverified proxy route is not.
seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}"
printf '%s' '{"env":{"ANTHROPIC_BASE_URL":"${PROBE_UNSET_LENS}"}}' > "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in
  *'Staying on Claude Pro'*)
    printf '  FAIL unresolved-placeholder refusal claimed Claude Pro on a proxy route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
  *'could not be verified'*)
    if [ "$(env_of)" = "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}" ]; then
      printf '  ok   off-peak refusal says an unverifiable route was left in place\n'
    else
      printf '  FAIL off-peak refusal changed the unverifiable route\n         got: %s\n' "$(env_of)"
      fails=$((fails + 1))
    fi ;;
  *)
    printf '  FAIL off-peak refusal did not explain the unverifiable route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}"
rm -f "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in
  *'Staying on Claude Pro'*)
    printf '  FAIL missing-overlay refusal claimed Claude Pro on a proxy route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
  *'could not be verified'*)
    printf '  ok   missing-overlay off-peak refusal says the route was left in place\n' ;;
  *)
    printf '  FAIL missing-overlay refusal did not explain the unverifiable route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# A direct DeepSeek route is already recognized by its URL even when the
# overlay's own base URL is an unresolved placeholder. The refusal must not
# claim the user is on Claude Pro in that state.
seed "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\"}"
printf '%s' '{"env":{"ANTHROPIC_BASE_URL":"${PROBE_UNSET_DIRECT}","ANTHROPIC_MODEL":"deepseek-flash"}}' > "$tmp/.claude/.deepseek-env.json"
out="$(USERPROFILE="$tmp" HOME="$tmp" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in
  *'Staying on Claude Pro'*)
    printf '  FAIL unresolved-placeholder refusal claimed Claude Pro on a DeepSeek route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
  *'already DeepSeek'*)
    printf '  ok   off-peak refusal names an already-DeepSeek route correctly\n' ;;
  *)
    printf '  FAIL off-peak refusal did not explain the already-DeepSeek route\n         got: %s\n' "$out"
    fails=$((fails + 1)) ;;
esac

# --- Proxy-fronted (lens) routes --------------------------------------------
# A local proxy's URL contains no "deepseek" substring, so recognition depends
# entirely on the overlay's declared ANTHROPIC_BASE_URL.

# Off-peak with the overlay already applied must not rewrite settings.json at
# all -- the pre-fix code merges the same lens URL back over settings.env
# every launch, clobbering a hand-rotated key. First run installs the overlay
# (starting from "pro"); the second run is the one under test.
fixture auto "$LENS_URL"; run "$FRI_OFF" > /dev/null
before="$(cksum < "$tmp/.claude/settings.json")"
run "$FRI_OFF" > /dev/null
if [ "$before" = "$(cksum < "$tmp/.claude/settings.json")" ]; then
  printf '  ok   lens URL, off-peak leaves settings.json byte-identical\n'
else
  printf '  FAIL lens URL, off-peak rewrote settings.json\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# Peak removes the overlay exactly as it does for a direct DeepSeek URL.
# (seed() always declares $DEEPSEEK_URL in the overlay, so install via fixture
# + an off-peak run first, same as the byte-identical case above, rather than
# seeding a settings.json whose env the overlay wouldn't actually recognize.)
fixture auto "$LENS_URL"; run "$FRI_OFF" > /dev/null
run "$FRI_PEAK" > /dev/null
if [ "$(env_of)" = "-" ]; then
  printf '  ok   lens URL, peak removes the overlay\n'
else
  printf '  FAIL lens URL, peak left the overlay in place\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# Same two cases, sectioned overlay shape.
LENS_SECTIONED="{\"env\":{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"},\"settings\":{\"apiKeyHelper\":\"my-helper-script\"}}"
sectioned "$LENS_SECTIONED"; run "$FRI_OFF" > /dev/null
before="$(cksum < "$tmp/.claude/settings.json")"
run "$FRI_OFF" > /dev/null
if [ "$before" = "$(cksum < "$tmp/.claude/settings.json")" ]; then
  printf '  ok   lens URL (sectioned), off-peak leaves settings.json byte-identical\n'
else
  printf '  FAIL lens URL (sectioned), off-peak rewrote settings.json\n'
  fails=$((fails + 1))
fi

sectioned "$LENS_SECTIONED"; run "$FRI_OFF" > /dev/null   # install it first
run "$FRI_PEAK" > /dev/null
if [ "$(env_of)" = "-" ] && [ "$(top_of apiKeyHelper)" = "-" ]; then
  printf '  ok   lens URL (sectioned), peak removes the overlay and apiKeyHelper\n'
else
  printf '  FAIL lens URL (sectioned), peak left the overlay in place\n         env: %s apiKeyHelper: %s\n' "$(env_of)" "$(top_of apiKeyHelper)"
  fails=$((fails + 1))
fi

# A ${VAR}-declared lens URL is resolved for the comparison, so an already-applied
# overlay is recognized and left alone -- not just when the overlay is first
# installed.
sectioned '{"env":{"ANTHROPIC_BASE_URL":"${PROBE_LENS_URL}"}}'
PROBE_LENS_URL="$LENS_URL" run "$FRI_OFF" > /dev/null
before="$(cksum < "$tmp/.claude/settings.json")"
PROBE_LENS_URL="$LENS_URL" run "$FRI_OFF" > /dev/null
if [ "$before" = "$(cksum < "$tmp/.claude/settings.json")" ]; then
  printf '  ok   ${VAR} lens URL, off-peak leaves settings.json byte-identical\n'
else
  printf '  FAIL ${VAR} lens URL, off-peak rewrote settings.json\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# Missing overlay, off-peak: the predicate has no declared value to fall back on,
# so a lens-backed route (already configured in settings.json) is left where it is
# (the run declines to switch with no overlay, rather than writing anything).
# Confirms the off-peak fallback is not a crash; the peak sibling below asserts the
# route is actually cleared when it could otherwise bill at 2x.
seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}"
rm -f "$tmp/.claude/.deepseek-env.json"
run "$FRI_OFF" > /dev/null
if [ "$(env_of)" = "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}" ]; then
  printf '  ok   lens URL, overlay missing -> off-peak leaves it as-is\n'
else
  printf '  FAIL lens URL, overlay missing did not fall back cleanly\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# The same missing overlay is equally unverifiable at peak: a lens route left in
# settings.json must not be trusted as Pro, or it keeps billing DeepSeek through
# the window. (Only the substring fallback is off-peak-safe.)
seed "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\"}"
rm -f "$tmp/.claude/.deepseek-env.json"
run "$FRI_PEAK" > /dev/null
if [ "$(env_of)" = "-" ]; then
  printf '  ok   lens URL, overlay missing -> peak clears the route\n'
else
  printf '  FAIL lens URL, overlay missing -> peak left the route installed\n         got: %s\n' "$(env_of)"
  fails=$((fails + 1))
fi

# --- Relocated config directory ---------------------------------------------
# CLAUDE_CONFIG_DIR points at a fixture the platform home variables cannot
# reach (they name a directory that does not exist), so the toggle must find
# the overlay and settings.json only through the variable.
reloc="$tmp/relocated/.claude"
mkdir -p "$reloc"
printf '{"theme":"dark"}' > "$reloc/settings.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$reloc/.deepseek-env.json"
printf 'auto' > "$reloc/.provider-override"
missing_home="$tmp/does-not-exist"

out="$(CLAUDE_CONFIG_DIR="$reloc" USERPROFILE="$missing_home" HOME="$missing_home" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook")"
case "$out" in *"couldn't read"*) toggle_read_ok=no ;; *) toggle_read_ok=yes ;; esac
reloc_env="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.env&&s.env.ANTHROPIC_BASE_URL||"-")' "$reloc/settings.json")"
if [ "$toggle_read_ok" = yes ] && [ "$reloc_env" = "$LENS_URL" ]; then
  printf '  ok   relocated config dir: off-peak leaves the lens URL in place, no read error\n'
else
  printf '  FAIL relocated config dir off-peak: no-read-error=%s env=%s\n' "$toggle_read_ok" "$reloc_env"
  fails=$((fails + 1))
fi

CLAUDE_CONFIG_DIR="$reloc" USERPROFILE="$missing_home" HOME="$missing_home" DEEPSEEK_TOGGLE_NOW="$FRI_PEAK" node "$hook" > /dev/null
reloc_env="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.env?JSON.stringify(s.env):"-")' "$reloc/settings.json")"
if [ "$reloc_env" = "-" ]; then
  printf '  ok   relocated config dir: peak removes the overlay\n'
else
  printf '  FAIL relocated config dir peak did not remove the overlay\n         got: %s\n' "$reloc_env"
  fails=$((fails + 1))
fi

# Mirror-case fixture: USERPROFILE and HOME disagree, so the toggle's own home
# rule decides which directory it touches. CLAUDE_CONFIG_DIR is unset here.
up_dir="$tmp/up/.claude"; hm_dir="$tmp/hm/.claude"
mkdir -p "$up_dir" "$hm_dir"
printf '{"theme":"dark"}' > "$up_dir/settings.json"
printf '{"theme":"dark"}' > "$hm_dir/settings.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$LENS_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$up_dir/.deepseek-env.json"
printf '%s' "{\"ANTHROPIC_BASE_URL\":\"$DEEPSEEK_URL\",\"ANTHROPIC_AUTH_TOKEN\":\"sk-test\"}" > "$hm_dir/.deepseek-env.json"
printf 'auto' > "$up_dir/.provider-override"
printf 'auto' > "$hm_dir/.provider-override"

# The toggle follows its own os.homedir() rule -- whichever of $up_dir/$hm_dir
# that actually is on this platform -- rather than an unconditional
# "USERPROFILE wins", so this checks disk state in both candidate directories
# instead of string-comparing a resolved path (which a shell's own path-style
# conversion when calling a native binary can silently reformat).
CLAUDE_CONFIG_DIR= USERPROFILE="$tmp/up" HOME="$tmp/hm" DEEPSEEK_TOGGLE_NOW="$FRI_OFF" node "$hook" > /dev/null
up_env="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.env&&s.env.ANTHROPIC_BASE_URL||"-")' "$up_dir/settings.json")"
hm_env="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.env&&s.env.ANTHROPIC_BASE_URL||"-")' "$hm_dir/settings.json")"
if { [ "$up_env" = "$LENS_URL" ] && [ "$hm_env" = "-" ]; } || { [ "$up_env" = "-" ] && [ "$hm_env" = "$DEEPSEEK_URL" ]; }; then
  printf '  ok   mirror case: toggle resolves its own home rule\n'
else
  printf '  FAIL mirror case: toggle did not resolve its own home rule\n         up=%s hm=%s\n' "$up_env" "$hm_env"
  fails=$((fails + 1))
fi

echo
[ "$fails" -eq 0 ] && echo "all checks passed" || echo "$fails check(s) FAILED"
exit "$fails"
