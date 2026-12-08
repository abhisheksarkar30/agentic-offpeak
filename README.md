# agentic-offpeak

Guards DeepSeek-backed sessions during DeepSeek's peak-pricing hours, for both
[OpenCode](https://opencode.ai) and Claude Code.

- **OpenCode** — a prompt that arrives at peak is **queued** and replayed automatically when the
  window closes (the default); `"onPeak": "block"` rejects it instead.
- **Claude Code** — a `UserPromptSubmit` hook blocks the prompt at peak. Claude Code has no typed
  prompt-replay API, so this adapter is block-only.
- Both adapters post a desktop notification on every peak <-> off-peak transition.

This repository owns the peak-pricing policy for both adapters. It does not depend on, import from,
or vendor any other agentic repository.

## Layout

| Path | Surface |
| --- | --- |
| `index.js`, `schedule.js`, `notify.js` | OpenCode plugin |
| `claude/deepseek-peak-guard.sh` | Claude Code `UserPromptSubmit` guard (block only) |
| `claude/deepseek-peak-notify.ps1` / `.vbs` | Windows transition toast (Task Scheduler) |
| `hooks/hooks.json` | Claude Code hook wiring |
| `.claude-plugin/` | Claude plugin + marketplace manifests |
| `selftest.mjs` | OpenCode self-check |
| `claude/test-peak-guard.sh` | Claude guard self-check |

## Schedule

| Window | UTC | Local (IST) |
| --- | --- | --- |
| Peak | Mon-Fri 01:00-04:00 and 06:00-10:00 | 06:30-09:30 and 11:30-15:30 |
| Off-peak | every other hour, including all weekend | every other hour |

`schedule.js` is the OpenCode source of truth. The bash guard carries its own copy of the window
(it must run even when `node` is unavailable); update both if the schedule ever changes.

## Install — OpenCode

Point OpenCode at this repository (no copying):

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    { "package": "/path/to/agentic-offpeak" }
  ]
}
```

Then `/reload`. The first load posts one "guard active" notification so you can see it is armed;
after that it is silent until a window opens or closes. No `node` on PATH is required: the plugin
runs inside OpenCode and shells out to `osascript` (macOS) or `notify-send` (Linux).

## Install — Claude Code

```
/plugin marketplace add /path/to/agentic-offpeak
/plugin install agentic-offpeak@agentic-offpeak
```

The guard only applies when the session actually targets DeepSeek: `ANTHROPIC_BASE_URL` names
DeepSeek, or matches exactly what `~/.claude/.deepseek-env.json` declares (this recognizes a
local-proxy-fronted route such as `deepseek-lens`). `~/.claude/.provider-override` containing
`deepseek` makes the guard step aside entirely.

`claude/deepseek-peak-notify.ps1` + `.vbs` are **not** a Claude hook. They are a Windows toast on
transitions, meant to run from Task Scheduler every 5 minutes whether Claude Code is open or not.
The `schtasks` command is in the script header.

## OpenCode behaviour

- **At peak, a new prompt (default `onPeak: "continue"`)** — the prompt is refused at admission,
  written to `queue.json`, and the session gets a synthetic message explaining that it will run at
  the resume time. When the window closes the plugin submits it again through
  `session.prompt()`, preserving text, file attachments, agent/skill mentions, metadata and
  delivery mode. Nothing is sent to the provider while queued.
- **At peak, a new prompt (`onPeak: "block"`)** — rejected with a message naming the window and
  the resume time, as before. Nothing is queued.
- **A turn already running at peak** — `blockTools` defaults to `false` in `continue` mode, so the
  turn is allowed to finish instead of dying on a refused tool call. In `block` mode it defaults
  to `true`: the next tool call is refused, which stops the turn instead of billing at 2x.
- **Transitions** — the 20-second timer drains the queue as soon as the window closes, and a load
  that happens while already off-peak drains a queue left by a previous run. One notification per
  transition; the off-peak one reports how many prompts resumed.
- **Subagents** — a child prompt or tool call at peak is refused, never queued: replaying a
  subagent dispatch without its conductor is unsafe. The whole session chain is checked, so a
  local-model worker under a DeepSeek conductor is still guarded.

## Replay semantics and limits

Replay is best-effort, not exactly-once:

- The `prompt` hook has no typed rejection API, so the prompt is refused (the client sees an
  error) *and* queued. Retrying the same prompt is de-duplicated by session + text.
- Only top-level human prompts are queued. A prompt whose session has a parent, or whose session
  cannot be resolved, is rejected instead.
- A turn killed by a refused tool call (`blockTools: true`) is **not** replayed. Set
  `blockTools: false` (the default) if you want in-flight turns to survive the boundary.
- Queued prompts are replayed with `delivery: "queue"` so they do not steer a turn you are
  running in that session when the window closes.
- A prompt older than `queueMaxAgeMin` (default 12 hours) is dropped rather than replayed, so a
  queue left across a weekend does not fire stale work. A failed replay is retried a few times,
  then dropped.
- The queue is capped at 50 entries; the oldest are discarded first.

## OpenCode options

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/agentic-offpeak",
      "options": {
        "onPeak": "continue",
        "providers": ["deepseek", "opencode-go"],
        "blockTools": false,
        "queueMaxAgeMin": 720,
        "notify": true,
        "sound": "Glass",
        "stateDir": "~/.config/opencode/offpeak",
        "log": true
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `onPeak` | `"continue"` | `"continue"` queues a rejected prompt and replays it at off-peak; `"block"` rejects it and never replays. |
| `providers` | `["deepseek","opencode-go"]` | Provider IDs to guard. An empty array guards every provider. A provider that cannot be resolved is guarded (fail closed). |
| `blockTools` | `true` in `block` mode, `false` in `continue` mode | Refuse the next tool call when a turn crosses into peak. A refused tool call kills the turn and is not replayable. |
| `queueMaxAgeMin` | `720` | Drop queued prompts older than this many minutes. `0` disables expiry. |
| `notify` | `true` | Desktop notifications. |
| `sound` | `"Glass"` | macOS sound name; `""` is silent. |
| `stateDir` | `~/.config/opencode/offpeak` | Holds `state.json`, `queue.json`, `queue.lock` and `offpeak.log`. |
| `log` | `true` | Append load/state/queue information to `offpeak.log`. |

`OPENCODE_OFFPEAK_DISABLE=1` disables both blocking and queuing without editing config.

## Test

```bash
node selftest.mjs
bash claude/test-peak-guard.sh
```

The OpenCode selftest covers weekday boundaries, the two windows, weekends, the Friday-to-Monday
boundary, `continue` and `block` modes, de-duplication, subagent refusal, tool blocking, replay
after the transition, a queue persisted across a restart, and stale-entry expiry. The Claude
selftest stubs `date` and covers the peak/off-peak/weekend boundaries, the override, direct and
proxy-fronted routes, and a relocated config directory. Neither touches the live config.

## Notes

- OpenCode notifications go through `osascript` on macOS, so they appear in Notification Center.
  If Script Editor has never been granted notification permission, allow it in System Settings >
  Notifications. Linux uses `notify-send`; Windows has no OpenCode toast implementation yet.
- The Claude guard's known gap is unchanged: its `grep` does not resolve `${VAR}` placeholders in
  the overlay's declared `ANTHROPIC_BASE_URL`, so a placeholder-declared route is not recognized
  (fails closed — the prompt passes).
