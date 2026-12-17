# agentic-offpeak

One repository for DeepSeek peak-pricing behaviour, across Claude Code and OpenCode.

- **OpenCode** — a prompt that arrives at peak is **queued** and replayed automatically when the
  window closes (the default); `"onPeak": "block"` rejects it instead. A turn whose tool call was
  refused at peak is resumed automatically when the window closes, unless `resumeInterrupted`
  is `false`.
- **Claude Code prompt guard** — a `UserPromptSubmit` hook blocks the prompt at peak. Claude Code
  has no typed prompt-replay API, so this adapter is block-only.
- **Claude Code provider auto-toggle** — a `SessionStart` hook moves the machine between DeepSeek
  and a Claude Pro subscription by schedule, so the next launch uses Claude Pro when the overlay
  owns the route; a route the overlay cannot remove, or work already in flight, can still bill at peak.
- Notifications are platform-specific: OpenCode uses `osascript`/`notify-send` (macOS/Linux); the
  Claude Code side ships a Windows toast. Windows OpenCode has no toast yet.

This repository owns the peak-pricing policy for both adapters. It does not depend on, import from,
or vendor any other agentic repository.

## Layout

| Path | Surface |
| --- | --- |
| `index.js`, `schedule.js`, `notify.js` | OpenCode plugin |
| `claude/deepseek-peak-guard.sh` | Claude Code `UserPromptSubmit` guard (block only) |
| `claude/deepseek-auto-toggle.cjs` | Claude Code `SessionStart` provider toggle |
| `claude/deepseek-key.ps1` | `apiKeyHelper` credential script (copied to `~/.claude/`) |
| `claude/deepseek-peak-notify.ps1` / `.vbs` | Windows transition toast (Task Scheduler) |
| `hooks/hooks.json` | Claude Code hook wiring |
| `.claude-plugin/` | Claude plugin + marketplace manifests |
| `selftest.mjs` | OpenCode self-check |
| `claude/test-peak-guard.sh` | Claude guard self-check |
| `claude/test-deepseek-auto-toggle.sh` | Claude provider-toggle self-check |

## Schedule

| Window | UTC | Local (IST) |
| --- | --- | --- |
| Peak | Mon-Fri 01:00-04:00 and 06:00-10:00 | 06:30-09:30 and 11:30-15:30 |
| Off-peak | every other hour, including all weekend | every other hour |

`schedule.js` is the OpenCode source of truth and carries the canonical list of copies. Three
Claude-side files carry their own copy and must be updated with it:
`claude/deepseek-peak-guard.sh` (it must run when `node` is unavailable),
`claude/deepseek-auto-toggle.cjs` (Claude starts it with node), and
`claude/deepseek-peak-notify.ps1` (recomputes the window for the Windows toast). Update all four,
plus the table above, if the schedule ever changes.

## How "DeepSeek-backed" is detected

Each surface asks a different question, and an unknown answer diverges on purpose:

| Surface | Rule | Unknown session |
| --- | --- | --- |
| Claude Code prompt guard | `ANTHROPIC_BASE_URL` contains `deepseek`, or equals exactly what `~/.claude/.deepseek-env.json` declares (a literal value — it does not resolve `${VAR}`, see Notes) | passes — the guard **fails open**, so a non-DeepSeek route is never blocked |
| Claude Code provider toggle | `ANTHROPIC_BASE_URL` contains `deepseek`, or equals exactly what `~/.claude/.deepseek-env.json` declares after resolving `${VAR}` placeholders | a route it cannot verify (`unverifiable`: the overlay is missing/invalid, declares no base URL, or has an unresolved placeholder, and the installed base URL does not itself contain `deepseek`) is never trusted as Pro — at peak, a missing/invalid overlay clears the whole `env` block and `apiKeyHelper` (the toggle cannot tell which keys are its own), while a readable overlay with no concrete base URL removes the overlay-owned keys and the bearer token (plus any overlay-owned `apiKeyHelper`); both are reported. Off-peak an `unverifiable` route declines the switch and stays in place; a readable overlay on a known `deepseek` route restores its absent keys, and no installed route means the overlay is installed (subject to the `${VAR}` refusal) |
| OpenCode plugin | any model in the session chain has a model ID matching `models` (default `["deepseek"]`, a case-insensitive substring — so DeepSeek models on `opencode-go` or any other provider are guarded, while non-DeepSeek models on those providers are not); an empty `models` guards every model, and a chain with no resolvable model — or with a parent that cannot be read — is guarded (fail closed) | an unknown session is **rejected** (fails closed — never queued); a resolvable top-level session whose model is unknown is **queued** in `continue` mode and **rejected** in `block` mode — an unresolved model may still be billed |

`.provider-override` is matched case-insensitively on both sides, and both hooks follow
`CLAUDE_CONFIG_DIR` when it relocates the config directory.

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

Then `/reload`. The first load announces itself — "DeepSeek off-peak guard active" off-peak, or
"DeepSeek peak pricing: ON" if you load inside a window — then it notifies on each window
transition; a load that drains queued work with no transition posts "Queued prompts resumed", and
peak "paused"/"queued" notices are throttled to one per 5 minutes each. No `node` on PATH is
required: the plugin runs inside OpenCode and shells out to `osascript` (macOS) or
`notify-send` (Linux).

## Install — Claude Code

```
/plugin marketplace add /path/to/agentic-offpeak
/plugin install agentic-offpeak@agentic-offpeak
```

That installs both Claude hooks: the `SessionStart` provider toggle and the `UserPromptSubmit`
prompt guard. The guard only applies when the session actually targets DeepSeek:
`ANTHROPIC_BASE_URL` names DeepSeek, or matches exactly what `~/.claude/.deepseek-env.json`
declares (a literal value, not `${VAR}`-resolved; this recognizes a local-proxy-fronted route such
as `deepseek-lens`).
`~/.claude/.provider-override` set to exactly `deepseek` makes the guard step aside entirely.

`claude/deepseek-peak-notify.ps1` + `.vbs` are **not** Claude hooks. They are a Windows toast on
transitions, meant to run from Task Scheduler every 5 minutes whether Claude Code is open or not.
The `schtasks` command is in the script header.

## Claude Code provider auto-toggle

The `SessionStart` hook keeps `~/.claude/settings.json`'s top-level `env` block in sync with the
schedule:

- **Peak** — the overlay named in `~/.claude/.deepseek-env.json` is removed, so the next launch
  uses the Claude Pro subscription when the overlay owns the installed route. If the overlay
  declares no `ANTHROPIC_BASE_URL`, that route is not the toggle's to remove, so the installed base
  URL is left in place and the hook says so instead of claiming a switch it did not make. For a
  route the overlay cannot verify (no declared base URL or an unresolved `${VAR}`), the peak run
  removes the overlay-owned keys and the bearer token (plus any overlay-owned `apiKeyHelper`) and
  reports it, per the detection table above. A missing/invalid overlay is blunter: the whole `env`
  block and `apiKeyHelper` are cleared, because the toggle cannot tell which keys are its own.
- **Off-peak** — that overlay is restored, so the next launch uses DeepSeek. A missing/invalid
  overlay, or a readable overlay whose installed route it cannot verify (the URL contains no
  `deepseek`, and the overlay declares no concrete base URL to match), declines the switch and
  leaves any installed route in place; a readable overlay on a route that already names `deepseek`
  restores any absent overlay keys, and with no installed route the overlay is installed (unless a
  `${VAR}` in it cannot be resolved).
  Restoration is per-key: an overlay key that is absent from `settings.json` is installed even when
  the installed route already points at DeepSeek (e.g. a key you added to the overlay after the
  first run, or a machine that was already on DeepSeek when the overlay was set up), while a value
  you edited by hand on a key the overlay already installed is left untouched.

It only affects the **next** launch: env vars are read once at process start, so a running session
is never mutated under itself. It owns exactly what the overlay names — the `env` keys it merges
into settings.json's `env` block, plus any top-level `settings` keys — and nothing else. Anything
else you keep in `settings.json` survives a switch untouched, with two credential-safety exceptions
at peak:

- `ANTHROPIC_AUTH_TOKEN` is always cleared, even if the overlay does not name it: a bearer token
  outranks `apiKeyHelper`, so a stale copy would shadow the helper and keep billing DeepSeek
  through the window.
- If the overlay is missing or invalid, the whole `env` block and `apiKeyHelper` are cleared —
  the only way to be sure of getting off peak billing when the toggle cannot tell which keys are
  its own. The hook says so in its message.

### Setup (once per machine)

The key lives in a **user environment variable**, so no config file on the machine holds it in
plaintext. Three pieces:

1. **The variable.** Set it at user scope; restart the terminal afterwards if the overlay below
   uses `${VAR}`, since the hook resolves placeholders from its own launch-time environment:

   ```powershell
   [Environment]::SetEnvironmentVariable('DEEPSEEK_API_KEY', '<your key>', 'User')
   ```

2. **The helper** — copy `claude/deepseek-key.ps1` to `~/.claude/deepseek-key.ps1`. This is the
   `apiKeyHelper` Claude Code runs to obtain the credential, and it is why the key never needs to
   be written to disk. It prints the variable and *nothing else* — since Claude Code 2.1.227 a
   banner or log line alongside it makes the helper fail, and `[Console]::Out.Write` is used over
   `Write-Output` to avoid the trailing newline.

   Read the registry rather than `$env:`, as the script does. Windows never pushes an environment
   change into a running process, so a variable set after `claude` launched is invisible to it —
   `$env:DEEPSEEK_API_KEY` comes back empty, the helper prints nothing, and Claude Code reports
   *"Your apiKeyHelper script is failing"*. Reading
   `[Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY','User')` **first** gets the live value,
   so a key set *or edited* after launch takes effect without a restart; `$env:` is only a fallback
   for a value that is not stored in the User scope. Printing nothing when the variable is
   genuinely unset is still deliberate: loud, rather than a stale credential or a silent 401.

3. **The overlay** — `~/.claude/.deepseek-env.json` declares what the toggle owns. `env` keys go
   into `settings.json`'s `env` block; `settings` keys are written at its top level, which is where
   `apiKeyHelper` lives (it is a settings key, not an environment variable):

   ```json
   {
     "env": {
       "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
       "ANTHROPIC_MODEL": "deepseek-flash"
     },
     "settings": {
       "apiKeyHelper": "powershell -NoProfile -File C:\\Users\\<you>\\.claude\\deepseek-key.ps1"
     }
   }
   ```

   Values may reference `${VAR}`, resolved from the environment when the hook runs. Claude Code
   does **not** expand `${VAR}` in an `env` block itself (that is an open feature request, and it
   expands them only in `.mcp.json`), so the hook resolves them before writing. If one cannot be
   resolved it refuses the switch **to DeepSeek** — leaving the current route in place and saying
   so (when that route is Claude Pro, the message is simply "staying on Claude Pro"). The peak/Pro
   direction writes no overlay value and still removes the overlay, so a missing variable never
   leaves a session on DeepSeek through the window. This includes the overlay's own
   `ANTHROPIC_BASE_URL`: when that declaration is an unresolved `${VAR}`, or the overlay does not
   declare one at all, a proxy-fronted route cannot be recognized, so the peak run still removes
   the overlay-owned keys and the bearer token (plus any overlay-owned `apiKeyHelper`), and says
   the route could not be verified — it is never silently trusted as Claude Pro.

4. `~/.claude/.provider-override` pins the choice regardless of schedule — `deepseek` or `pro`.
   Any other content (including `auto`, the default, or a missing file) follows the schedule.

### Proxy-fronted DeepSeek routes (e.g. `deepseek-lens`)

The toggle used to decide "is this session DeepSeek-backed?" by looking for the substring
`deepseek` in `ANTHROPIC_BASE_URL` — which a local proxy's `127.0.0.1` URL never contains, so a
proxy-fronted session was invisible to it: the toggle overwrote the proxy URL on the next
off-peak launch. It now also recognizes a route as DeepSeek-backed when the effective
`ANTHROPIC_BASE_URL` matches **exactly** what `.deepseek-env.json` declares — so when a local
proxy sits in front of DeepSeek, point the overlay at the proxy instead of at DeepSeek directly:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787"
  },
  ...
}
```

(`http://127.0.0.1:8787` is `deepseek-lens`'s default address; use whatever address your proxy
actually listens on.) The overlay is the machine's statement of what the DeepSeek route looks
like — the toggle reads it to decide whether a session is DeepSeek-backed, so a non-DeepSeek-looking
URL there is expected and correct. The prompt guard reads the same declared value when it is a
literal, so one overlay covers both; for a `${VAR}`-declared value the guard does not resolve the
placeholder (see Notes), so a route whose variable resolves is recognized by the toggle but not
the guard.

The `.provider-override` escape hatch is unchanged: `deepseek` still pins the provider for the
toggle, and the prompt guard steps aside too, proxy or not.

**If `CLAUDE_CONFIG_DIR` relocates your config directory**, both hooks follow it — `settings.json`,
the overlay and `.provider-override` all move together. The *manual* setup steps above do not:
where you copied `deepseek-key.ps1`, and the absolute `apiKeyHelper` path inside the overlay
(step 3), are literals you wrote yourself and must update by hand if you relocate the directory.

## OpenCode behaviour

- **At peak, a new prompt (default `onPeak: "continue"`)** — the prompt is refused at admission,
  written to `queue.json`, and the session gets a synthetic message explaining that it will run at
  the resume time. When the window closes the plugin submits it again through
  `session.prompt()`, preserving text, file attachments, agent/skill mentions and metadata (up to
  4 KB; a larger metadata object is dropped), and always replaying with `delivery: "queue"` (see
  below). Nothing is sent to the provider while queued.
- **At peak, a new prompt (`onPeak: "block"`)** — rejected with a message naming the window and
  the resume time, as before. Nothing is queued.
- **A turn already running at peak** — `blockTools` defaults to `false` in `continue` mode, so the
  turn is allowed to finish instead of dying on a refused tool call. In `block` mode it defaults
  to `true`: the next tool call is refused, which stops the turn instead of billing at 2x. The
  stopped turn is recorded and, when the window closes, resumed with a synthetic "continue"
  message (`resumeInterrupted`, default `true`). Only a top-level turn is resumed; a subagent
  turn is left to its conductor, which is itself recorded when its own next tool call is refused.
- **Transitions** — the 20-second timer drains the queue as soon as the window closes, and a load
  that happens while already off-peak drains work left by a previous run (queued prompts and
  interrupted turns). Every transition posts one notification, as do the throttled peak
  "paused"/"queued" notices and a "Queued prompts resumed" notice when a load drains work with no
  transition; the off-peak one reports how many items resumed.
- **Subagents** — a child prompt on a guarded chain at peak is refused, and a child tool call at
  peak is refused when `blockTools` is on; neither is ever queued, because replaying a subagent dispatch
  without its conductor is unsafe. The session chain is checked (up to 8 levels), so a local-model
  worker under a DeepSeek conductor is still guarded. A parent that cannot be read leaves the chain
  unknown, so the session is refused at peak instead of trusted on a partial model set.

## Replay semantics and limits

Replay is best-effort, not exactly-once:

- The `prompt` hook has no typed rejection API, so in `continue` mode the prompt is refused (the
  client sees an error) *and* queued. Retrying the same prompt is de-duplicated by session + text.
- Only top-level human prompts are queued. A prompt whose session has a parent, or whose session
  cannot be resolved, is rejected instead.
- A turn killed by a refused tool call (`blockTools: true`) is recorded and resumed when the
  window closes (`resumeInterrupted`, default `true`). The resume is a synthetic message sent with
  `resume: true` — OpenCode's documented way to add context to the inbox and start the agent
  without admitting a user prompt — so the model continues from the refused tool call. Only a
  top-level turn is resumed; a subagent turn is not replayed without its conductor. Set
  `resumeInterrupted: false` to leave killed turns stopped, or `blockTools: false` to let
  in-flight turns survive the boundary untouched. Like prompt replay this is best-effort: if you
  continue the session yourself during the window, the transition may add one extra "continue"
  turn.
- Prompt replay and turn resume share the queue file, lock and age limit. One interrupted turn is
  recorded per session, so repeated tool blocks refresh that entry instead of stacking copies.
- Queued prompts are replayed with `delivery: "queue"` so they do not steer a turn you are
  running in that session when the window closes.
- A prompt older than `queueMaxAgeMin` (default 12 hours) is dropped rather than replayed, so a
  queue left across a weekend does not fire stale work. A failed replay is retried up to five
  times and then dropped; one whose session is gone (not found/deleted/404) is dropped immediately
  without retry.
- The queue is capped at 50 entries; the earliest queue positions are discarded first — a retried
  prompt or refreshed turn keeps its position while updating its timestamp, so position order can
  differ from age order.

## OpenCode options

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/agentic-offpeak",
      "options": {
        "onPeak": "continue",
        "models": ["deepseek"],
        "blockTools": false,
        "resumeInterrupted": true,
        "queueMaxAgeMin": 720,
        "notify": true,
        "sound": "Glass",
        "log": true
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `onPeak` | `"continue"` | `"continue"` queues a rejected prompt and replays it at off-peak; `"block"` rejects it and never replays. |
| `models` | `["deepseek"]` | Case-insensitive substrings matched against session model IDs, regardless of provider. An empty array guards every model. A model that cannot be resolved is guarded (fail closed). |
| `blockTools` | `true` in `block` mode, `false` in `continue` mode | Refuse the next tool call while peak is active. The killed turn is recorded for the off-peak resume. |
| `resumeInterrupted` | `true` | Resume a turn killed by `blockTools` when the window closes. `false` leaves interrupted turns stopped. |
| `queueMaxAgeMin` | `720` | Drop queued prompts and interrupted turns older than this many minutes. `0` disables expiry. |
| `notify` | `true` | Desktop notifications. |
| `sound` | `"Glass"` | macOS sound name; `""` is silent. |
| `stateDir` | `<home>/.config/opencode/offpeak` | Holds `state.json`, `queue.json`, `queue.lock` and `offpeak.log`. The default resolves under `os.homedir()`; a supplied path is used verbatim and must be absolute — `~` is **not** expanded. |
| `log` | `true` | Append load/state/queue information to `offpeak.log`. |

`OPENCODE_OFFPEAK_DISABLE=1` disables both blocking and queuing without editing config.

## Test

```bash
node selftest.mjs
bash claude/test-peak-guard.sh
bash claude/test-deepseek-auto-toggle.sh
```

The OpenCode selftest covers weekday boundaries, the two windows, weekends, the Friday-to-Monday
boundary, `continue` and `block` modes, de-duplication, model-vs-provider matching (DeepSeek
models guarded under any provider, other models on the same provider left alone), subagent
refusal, a failed parent lookup failing closed, tool blocking, replay after the transition,
resuming a turn killed by a refused
tool call, `resumeInterrupted: false`, a queue and interrupted turn persisted across a restart,
and stale-entry expiry. The Claude
selftests stub `date`/`DEEPSEEK_TOGGLE_NOW` and cover the guard, the provider toggle, direct and
proxy-fronted routes, partial/array overlays, the unverified-route messages, and a relocated config
directory. Neither touches the live config.

## Notes

- OpenCode notifications go through `osascript` on macOS, so they appear in Notification Center.
  If Script Editor has never been granted notification permission, allow it in System Settings >
  Notifications. Linux uses `notify-send`; Windows has no OpenCode toast implementation yet.
- The Claude guard's known gap is unchanged: its `grep` does not resolve `${VAR}` placeholders in
  the overlay's declared `ANTHROPIC_BASE_URL`, so a placeholder-declared route is not recognized
  (fails open — the prompt passes).
- The Claude scripts are installed from a plugin bundle, so editing `claude/` needs a
  `/plugin marketplace update` + reinstall (there is no `--force`).
