# agentic-offpeak

Guards DeepSeek-backed [OpenCode](https://opencode.ai) sessions during DeepSeek's peak-pricing
hours. By default a prompt that arrives at peak is **queued** and replayed automatically when the
window closes; set `"onPeak": "block"` to reject it instead. The plugin posts a desktop
notification on every peak <-> off-peak transition.

This repository is the OpenCode adapter only. It does not depend on, import from, or vendor any
other agentic repository. The schedule lives in `schedule.js`; if it ever changes, update the
Claude Code adapter separately.

## Schedule

| Window | UTC | Local (IST) |
| --- | --- | --- |
| Peak | Mon-Fri 01:00-04:00 and 06:00-10:00 | 06:30-09:30 and 11:30-15:30 |
| Off-peak | every other hour, including all weekend | every other hour |

## Install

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

## Behaviour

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

## Options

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
```

The selftest covers weekday boundaries, the two windows, weekends, the Friday-to-Monday
boundary, `continue` and `block` modes, de-duplication, subagent refusal, tool blocking, replay
after the transition, a queue persisted across a restart, and stale-entry expiry. It does not
touch the live OpenCode config.

## Notes

- Notifications go through `osascript` on macOS, so they appear in Notification Center. If Script
  Editor has never been granted notification permission, allow it in System Settings >
  Notifications.
- Windows has no toast implementation in this adapter yet; the plugin still guards and queues,
  it just stays silent. `notify.js` is the only file to extend.
