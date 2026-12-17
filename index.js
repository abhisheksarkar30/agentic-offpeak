// OpenCode plugin: pause DeepSeek-backed sessions during peak-pricing hours.
//
// The schedule matches the Claude Code peak guard (deepseek-peak-guard.sh):
// 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday.
//
// Load it from opencode.json(c):
//   { "plugins": [{ "package": "<this repo>" }] }
//
// Options:
//   onPeak      "continue" (default) queues a rejected prompt and replays it when the window
//               closes; "block" rejects it as before and never replays.
//   models      case-insensitive substrings matched against session model IDs (default
//               ["deepseek"]); this guards DeepSeek models under any provider without guarding
//               other models on the same provider. An empty array guards every model.
//   blockTools  refuse the next tool call of an already-running turn at peak. Defaults to
//               true in "block" mode and false in "continue" mode: a refused tool call kills
//               the turn, so "continue" lets in-flight work finish.
//   resumeInterrupted  resume a turn that blockTools killed, once the window closes (default
//               true). The resumed turn continues from the refused tool call. Set false to
//               leave interrupted turns stopped.
//   queueMaxAgeMin  drop queued prompts and interrupted turns older than this many minutes
//               (default 720 = 12h; 0 disables expiry)
//   notify      desktop notifications (default true)
//   sound       macOS notification sound (default "Glass"; "" for silent)
//   stateDir    where state.json, queue.json, queue.lock and offpeak.log live
//               (default: "offpeak" under the user's ~/.config/opencode; a supplied
//               path is used verbatim and must be absolute -- "~" is not expanded)
//   log         write offpeak.log (default true)
//
// Escape hatch while testing: OPENCODE_OFFPEAK_DISABLE=1.
//
// Replay is best-effort, not exactly-once: the prompt hook has no typed rejection API, so a
// queued prompt is re-submitted through ctx.session.prompt() after the transition. Only
// top-level (human) prompts are queued -- a guarded subagent dispatch is rejected because
// replaying it without its conductor is unsafe. A turn killed by blockTools is recorded
// separately and resumed with a synthetic message sent with resume:true, which re-enters the
// inbox and wakes the agent without admitting a user prompt. Only a top-level turn is resumed;
// a subagent turn is left to its conductor.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatLocal, formatUtc, isPeak, nextTransition, PEAK_TEXT } from "./schedule.js";
import { notify } from "./notify.js";

const DEFAULT_MODELS = ["deepseek"];
const SESSION_TTL_MS = 30_000;
const BLOCK_NOTIFY_MS = 5 * 60_000;
const DEFAULT_TICK_MS = 20_000;
const DEFAULT_QUEUE_MAX_AGE_MIN = 12 * 60;
const MAX_QUEUE_ENTRIES = 50;
const MAX_REPLAY_ATTEMPTS = 5;
const LOCK_STALE_MS = 60_000;
const RESUME_TEXT =
  "Off-peak guard: DeepSeek peak pricing has ended. Resume the task you were working on " +
  "when the peak window interrupted your tool call, and continue from where you left off. " +
  "If the task is already complete, stop and report the result.";

function nowDate() {
  const forced = process.env.OFFPEAK_NOW;
  if (forced) {
    const parsed = new Date(forced);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function normalizeOptions(raw) {
  const models = Array.isArray(raw?.models) ? raw.models.map(String) : DEFAULT_MODELS;
  const stateDir =
    typeof raw?.stateDir === "string" && raw.stateDir
      ? raw.stateDir
      : path.join(os.homedir(), ".config", "opencode", "offpeak");
  const onPeak = raw?.onPeak === "block" ? "block" : "continue";
  return {
    models,
    onPeak,
    // A blocked tool call ends the turn and cannot be replayed, so only "block" mode blocks
    // tools by default. An explicit option always wins.
    blockTools: typeof raw?.blockTools === "boolean" ? raw.blockTools : onPeak === "block",
    notifyEnabled: raw?.notify !== false,
    sound: raw?.sound === "" ? "" : typeof raw?.sound === "string" ? raw.sound : "Glass",
    stateDir,
    logEnabled: raw?.log !== false,
    resumeInterrupted:
      typeof raw?.resumeInterrupted === "boolean" ? raw.resumeInterrupted : true,
    queueMaxAgeMin:
      typeof raw?.queueMaxAgeMin === "number" && raw.queueMaxAgeMin >= 0
        ? raw.queueMaxAgeMin
        : DEFAULT_QUEUE_MAX_AGE_MIN,
    tickMs: +process.env.OFFPEAK_TICK_MS || DEFAULT_TICK_MS,
  };
}

export default {
  id: "agentic-offpeak",
  async setup(ctx) {
    const options = normalizeOptions(ctx.options);
    const stateFile = path.join(options.stateDir, "state.json");
    const logFile = path.join(options.stateDir, "offpeak.log");
    const queueFile = path.join(options.stateDir, "queue.json");
    const lockFile = path.join(options.stateDir, "queue.lock");
    const disabled = process.env.OPENCODE_OFFPEAK_DISABLE === "1";

    const log = (message) => {
      if (!options.logEnabled) return;
      try {
        fs.mkdirSync(options.stateDir, { recursive: true });
        fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
      } catch {
        // Logging must never break the guard.
      }
    };

    const readState = () => {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        return parsed && typeof parsed.peak === "boolean" ? parsed : null;
      } catch {
        return null;
      }
    };

    const writeState = (peak) => {
      try {
        fs.mkdirSync(options.stateDir, { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify({ peak, at: new Date().toISOString() }));
      } catch {
        // A missing state file only costs a duplicate notification on the next load.
      }
    };

    const send = (title, text, sound) => {
      if (disabled) return;
      notify(title, text, { notify: options.notifyEnabled, sound: sound ?? options.sound });
    };

    // ------------------------------------------------------------ replay queue
    // queue.json holds prompts rejected at peak plus turns killed by blockTools. It is written
    // by the prompt/tool hooks and drained by the transition tick (or at load when the window
    // already closed while OpenCode was shut). A lock file keeps two plugin instances from
    // replaying the same entry. Prompt entries carry text; resume entries carry only a session
    // and are replayed with a synthetic "continue" that restarts the interrupted agent turn.
    const readQueue = () => {
      try {
        const parsed = JSON.parse(fs.readFileSync(queueFile, "utf8"));
        const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
        if (!Array.isArray(entries)) return [];
        return entries.filter(
          (e) =>
            e &&
            typeof e.sessionID === "string" &&
            (e.kind === "resume" || typeof e.text === "string"),
        );
      } catch {
        return [];
      }
    };

    const writeQueue = (entries) => {
      try {
        fs.mkdirSync(options.stateDir, { recursive: true });
        const kept = entries.slice(-MAX_QUEUE_ENTRIES);
        const tmp = `${queueFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: kept }));
        fs.renameSync(tmp, queueFile);
      } catch {
        // A lost queue entry is recoverable (the user can resend); a broken guard is not.
      }
    };

    const acquireLock = () => {
      try {
        fs.mkdirSync(options.stateDir, { recursive: true });
      } catch {
        return false;
      }
      const take = () => {
        const fd = fs.openSync(lockFile, "wx");
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
      };
      try {
        take();
        return true;
      } catch {
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(lockFile, { force: true });
            take();
            return true;
          }
        } catch {
          // Another instance took the released lock; fall through.
        }
        return false;
      }
    };

    const releaseLock = () => {
      try {
        if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) {
          fs.rmSync(lockFile, { force: true });
        }
      } catch {
        // Already gone.
      }
    };

    const withLock = (fn) => {
      if (!acquireLock()) return false;
      try {
        fn();
        return true;
      } finally {
        releaseLock();
      }
    };

    // A queue write must hold the lock: a drain claims entries by reading and then clearing
    // the shared file, so an unlocked write interleaved with that claim (read old entries,
    // append, write) would be erased by the drain's clear. Retry briefly instead of writing
    // outside the lock; a lock held longer than this loses the attempt (the client can
    // resend), which is recoverable -- a silently lost entry is not.
    const writeQueueLocked = (mutate) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (withLock(mutate)) return true;
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        } catch {
          // No SharedArrayBuffer: retry immediately.
        }
      }
      return false;
    };

    const jsonSafe = (value, limit = 4096) => {
      if (!value || typeof value !== "object") return undefined;
      try {
        return JSON.stringify(value).length <= limit ? value : undefined;
      } catch {
        return undefined;
      }
    };

    // Same session + same text = the same prompt retried; replace instead of stacking copies.
    const enqueue = (entry) => {
      const key = entry.sessionID + "\u0000" + entry.text;
      const write = () => {
        const entries = readQueue();
        const index = entries.findIndex(
          (e) => e.kind !== "resume" && e.sessionID + "\u0000" + e.text === key,
        );
        const now = Date.now();
        if (index >= 0) {
          // Keep fields the retry omitted (a client may resend only the text) instead of
          // wiping the files/metadata captured on the first attempt.
          const defined = Object.fromEntries(
            Object.entries(entry).filter(([, value]) => value !== undefined && value !== null),
          );
          entries[index] = { ...entries[index], ...defined, at: now };
        } else {
          entries.push({
            kind: "prompt",
            ...entry,
            id: `q_${now}_${Math.random().toString(36).slice(2, 8)}`,
            at: now,
            attempts: 0,
          });
        }
        writeQueue(entries);
      };
      if (!writeQueueLocked(write)) {
        log(`queue write skipped session=${entry.sessionID}: lock held`);
      }
    };

    // A turn killed by a refused tool call is resumed, not replayed as a prompt: the session
    // already owns the work, so one entry per session is enough. A later block (e.g. the user
    // continues by hand during the window and is stopped again) refreshes the same entry.
    const enqueueResume = (sessionID, models) => {
      const write = () => {
        const entries = readQueue();
        const index = entries.findIndex((e) => e.kind === "resume" && e.sessionID === sessionID);
        const now = Date.now();
        if (index >= 0) {
          entries[index] = { ...entries[index], models, at: now };
        } else {
          entries.push({
            kind: "resume",
            sessionID,
            models,
            id: `q_${now}_${Math.random().toString(36).slice(2, 8)}`,
            at: now,
            attempts: 0,
          });
        }
        writeQueue(entries);
      };
      if (!writeQueueLocked(write)) {
        log(`resume queue write skipped session=${sessionID}: lock held`);
      } else {
        log(`queued turn resume session=${sessionID} models=${models || "?"}`);
      }
    };

    let draining = false;
    const drainQueue = async () => {
      if (draining || isPeak(nowDate())) return { replayed: 0, dropped: 0, failed: 0 };
      draining = true;
      try {
        // Claim synchronously: remove the entries about to be sent, then dispatch outside the
        // lock so a new prompt can still be queued while replay is in flight.
        const send = [];
        let dropped = 0;
        const claimed = withLock(() => {
          const entries = readQueue();
          if (!entries.length) return;
          const now = Date.now();
          const maxAge = options.queueMaxAgeMin * 60_000;
          for (const entry of entries) {
            const age = now - (Number(entry.at) || now);
            if (options.queueMaxAgeMin > 0 && age > maxAge) dropped++;
            else send.push(entry);
          }
          // Claim all eligible entries before dispatch so a second instance cannot replay them.
          writeQueue([]);
        });
        if (!claimed) return { replayed: 0, dropped: 0, failed: 0 };
        if (!send.length) return { replayed: 0, dropped, failed: 0 };

        let replayed = 0;
        let failed = 0;
        const retry = [];
        for (const entry of send) {
          const isResume = entry.kind === "resume";
          const label = isResume ? "interrupted turn" : "queued prompt";
          if ((Number(entry.attempts) || 0) >= MAX_REPLAY_ATTEMPTS) {
            dropped++;
            log(`dropped ${label} session=${entry.sessionID} after ${MAX_REPLAY_ATTEMPTS} attempts`);
            continue;
          }
          try {
            if (isResume) {
              // resume:true wakes the session and delivers this as model context; no user
              // prompt is admitted, so the prompt hook cannot re-queue it.
              await ctx.session.synthetic({
                sessionID: entry.sessionID,
                text: RESUME_TEXT,
                resume: true,
                // Queue rather than steer: the user may be working in that session by now.
                delivery: "queue",
                metadata: { offpeakResume: true },
              });
            } else {
              await ctx.session.prompt({
                sessionID: entry.sessionID,
                text: entry.text,
                ...(Array.isArray(entry.files) && entry.files.length ? { files: entry.files } : {}),
                ...(Array.isArray(entry.agents) && entry.agents.length ? { agents: entry.agents } : {}),
                ...(Array.isArray(entry.skills) && entry.skills.length ? { skills: entry.skills } : {}),
                metadata: { ...(entry.metadata || {}), offpeakReplay: true },
                // Queue rather than steer: the user may be working in that session by now.
                delivery: "queue",
              });
            }
            replayed++;
            log(
              `${isResume ? "resumed" : "replayed"} ${label} session=${entry.sessionID} ` +
                `age=${Math.round((Date.now() - (Number(entry.at) || Date.now())) / 60000)}m`,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/not found|deleted|404|no such session/i.test(message)) {
              dropped++;
              log(`dropped ${label} session=${entry.sessionID}: ${message}`);
            } else {
              failed++;
              retry.push({ ...entry, attempts: (Number(entry.attempts) || 0) + 1, lastError: message });
              log(`replay failed ${label} session=${entry.sessionID}: ${message}`);
            }
          }
        }
        if (retry.length) {
          if (!writeQueueLocked(() => writeQueue([...readQueue(), ...retry]))) {
            log(`retry re-add skipped: lock held (${retry.length} item(s))`);
          }
        }
        if (replayed || dropped) {
          log(`queue drain: replayed=${replayed} dropped=${dropped} pending=${retry.length}`);
        }
        return { replayed, dropped, failed };
      } finally {
        draining = false;
      }
    };

    // Announce transitions and load-time queue work. The first run announces itself so the
    // user can see the guard is armed; after that a repeated tick or a duplicate plugin load
    // stays quiet.
    const summary = (result) => {
      const bits = [];
      if (result.replayed) bits.push(`${result.replayed} resumed`);
      if (result.dropped) bits.push(`${result.dropped} dropped`);
      if (result.failed) bits.push(`${result.failed} still pending`);
      return bits.length ? ` (${bits.join(", ")})` : "";
    };
    let checking = false;
    const checkTransition = async () => {
      // Overlapping ticks (or the load-time call racing the first timer tick) must not
      // double-notify or double-drain.
      if (checking) return;
      checking = true;
      try {
        const now = nowDate();
        const peak = isPeak(now);
        const previous = readState();
        const transitioned = !previous || previous.peak !== peak;
        if (transitioned) writeState(peak);
        const next = nextTransition(now);

        if (peak) {
          if (transitioned) {
            send(
              "DeepSeek peak pricing: ON",
              `2x rate. Session paused until ${formatUtc(next)} (${formatLocal(next)}).`,
              "Basso",
            );
          }
          return;
        }

        // Off-peak: drain first so the notification can report what actually resumed.
        const result = await drainQueue();
        if (transitioned) {
          if (previous) {
            send("DeepSeek peak pricing: OFF", `Off-peak resumed.${summary(result)}`);
          } else {
            send(
              "DeepSeek off-peak guard active",
              `Off-peak now.${summary(result)} Next peak: ${formatUtc(next)} (${formatLocal(next)}).`,
            );
          }
        } else if (result.replayed || result.dropped) {
          // Loaded off-peak with a queue left from a previous run/window.
          send("Queued prompts resumed", `Queued work after peak.${summary(result)}`);
        }
      } finally {
        checking = false;
      }
    };

    void checkTransition();
    const timer = setInterval(() => {
      void checkTransition();
    }, options.tickMs);
    if (typeof timer.unref === "function") timer.unref();

    // Session model lookups are cheap but sit in front of every prompt and tool call.
    // Walk the whole session chain (the session and its parents): a subagent can run a different
    // model than its conductor (the cross-review agents do), and either one being price-guarded
    // must pause the work.
    const sessions = new Map();
    const sessionInfo = async (sessionID) => {
      if (!sessionID) return null;
      const cached = sessions.get(sessionID);
      if (cached && Date.now() - cached.at < SESSION_TTL_MS) return cached.info;
      try {
        const session = await ctx.session.get({ sessionID });
        // A session that does not resolve is not a parentless session: parentage
        // is unknown, so reject it (the caller treats null as unresolved) rather
        // than queueing a prompt whose ownership we cannot establish.
        if (!session) return null;
        const modelIDs = new Set();
        let current = session;
        for (let depth = 0; current && depth < 8; depth++) {
          // A session stores its model as { id, providerID } (older/other shapes: modelID).
          // Guarding follows the model, not the provider: a DeepSeek model on opencode-go or
          // another host is guarded, while a non-DeepSeek model on that host is not.
          const model =
            typeof current?.model === "string"
              ? current.model
              : current?.model?.id ||
                current?.model?.modelID ||
                current?.modelID ||
                current?.modelId;
          if (model) modelIDs.add(String(model));
          const parentID = current?.parentID || current?.parent?.id;
          if (!parentID) break;
          try {
            current = await ctx.session.get({ sessionID: parentID });
          } catch {
            // A parent that cannot be read leaves parentage and billing unknown. Returning
            // the partial chain would let an unguarded child under a guarded ancestor run at
            // 2x, so treat the whole session as unresolved (guarded(null) fails closed).
            return null;
          }
          if (!current) return null;
        }
        const info = {
          modelIDs: [...modelIDs],
          parentID: session?.parentID || session?.parent?.id,
        };
        sessions.set(sessionID, { at: Date.now(), info });
        return info;
      } catch {
        return null;
      }
    };

    const guarded = (info) => {
      if (!options.models.length) return true;
      if (!info || !info.modelIDs.length) return true; // fail closed: an unknown model may be billed
      const patterns = options.models.map((pattern) => pattern.toLowerCase());
      return info.modelIDs.some((id) => {
        const lower = id.toLowerCase();
        return patterns.some((pattern) => lower.includes(pattern));
      });
    };

    let lastBlockNotify = 0;
    const notifyBlocked = (next) => {
      if (Date.now() - lastBlockNotify < BLOCK_NOTIFY_MS) return;
      lastBlockNotify = Date.now();
      send(
        "DeepSeek peak pricing: paused",
        `Session blocked until ${formatUtc(next)} (${formatLocal(next)}).`,
        "Basso",
      );
    };

    let lastQueueNotify = 0;
    const notifyQueued = (next) => {
      if (Date.now() - lastQueueNotify < BLOCK_NOTIFY_MS) return;
      lastQueueNotify = Date.now();
      send(
        "DeepSeek peak pricing: queued",
        `Prompt queued until ${formatUtc(next)} (${formatLocal(next)}).`,
      );
    };

    const blockReason = (next) =>
      `Paused: DeepSeek peak pricing is active (${PEAK_TEXT}), where API rates are 2x off-peak. ` +
      `Blocking ends at ${formatUtc(next)} (${formatLocal(next)}). ` +
      `Set OPENCODE_OFFPEAK_DISABLE=1 to override.`;

    const toolBlockReason = (next) =>
      `${blockReason(next)} This turn will resume automatically at ` +
      `${formatUtc(next)} (${formatLocal(next)}).`;

    const queueReason = (next) =>
      `Queued: DeepSeek peak pricing is active (${PEAK_TEXT}), where API rates are 2x off-peak. ` +
      `This prompt will run automatically at ${formatUtc(next)} (${formatLocal(next)}). ` +
      `Set "onPeak": "block" to reject prompts instead, or OPENCODE_OFFPEAK_DISABLE=1 to override.`;

    await ctx.session.hook("prompt", async (event) => {
      if (disabled) return;
      // Our own replay re-enters this hook; never queue it again.
      if (event?.metadata?.offpeakReplay) return;
      const sessionID = event?.sessionID || event?.session?.id;
      if (!sessionID) return;
      const now = nowDate();
      if (!isPeak(now)) return;
      const info = await sessionInfo(sessionID);
      // Subagents are guarded too. A child prompt at peak is refused, which stops the
      // conductor's dispatch instead of letting the worker run at 2x.
      if (!guarded(info)) return;
      const next = nextTransition(now);

      // A subagent dispatch is replayed by re-running it without its conductor, which is not
      // safe. Only a top-level human prompt can be queued; a child (or an unresolvable
      // session, where parentage is unknown) is rejected as before.
      const canQueue =
        options.onPeak === "continue" && info != null && !info.parentID;
      if (!canQueue) {
        log(`blocked prompt session=${sessionID} models=${info?.modelIDs.join(",") || "?"}`);
        notifyBlocked(next);
        try {
          await ctx.session.synthetic({
            sessionID,
            text: `Paused by off-peak guard: ${blockReason(next)}`,
            resume: false,
          });
        } catch {
          // The thrown error below still reaches the caller.
        }
        throw new Error(blockReason(next));
      }

      const text = typeof event?.prompt?.text === "string" ? event.prompt.text : "";
      if (!text.trim()) {
        log(`blocked empty prompt session=${sessionID}`);
        throw new Error(blockReason(next));
      }
      enqueue({
        sessionID,
        text,
        files: Array.isArray(event.prompt?.files) ? event.prompt.files : undefined,
        agents: Array.isArray(event.prompt?.agents) ? event.prompt.agents : undefined,
        skills: Array.isArray(event.prompt?.skills) ? event.prompt.skills : undefined,
        metadata: jsonSafe(event.metadata),
      });
      log(`queued prompt session=${sessionID} models=${info.modelIDs.join(",") || "?"}`);
      notifyQueued(next);
      try {
        await ctx.session.synthetic({
          sessionID,
          text: `Queued by off-peak guard: ${queueReason(next)}`,
          resume: false,
        });
      } catch {
        // The thrown error below still reaches the caller.
      }
      throw new Error(queueReason(next));
    });

    if (options.blockTools) {
      await ctx.tool.hook("execute.before", async (event) => {
        if (disabled) return;
        const sessionID = event?.sessionID || event?.session?.id;
        if (!sessionID) return;
        const now = nowDate();
        if (!isPeak(now)) return;
        const info = await sessionInfo(sessionID);
        if (!guarded(info)) return;
        const next = nextTransition(now);
        // Record the killed turn so the transition can continue it. A subagent turn is not
        // resumed on its own (replaying it without its conductor is unsafe); its conductor is
        // recorded when its own next tool call is refused, and an unresolvable session has no
        // parentage we can trust either.
        const resumable = options.resumeInterrupted && info != null && !info.parentID;
        if (resumable) {
          enqueueResume(sessionID, info.modelIDs.join(",") || "?");
        } else if (options.resumeInterrupted) {
          log(
            `turn resume skipped session=${sessionID}: ` +
              `${info == null ? "unresolved session" : "subagent"}`,
          );
        }
        log(`blocked tool session=${sessionID} models=${info?.modelIDs.join(",") || "?"}`);
        notifyBlocked(next);
        throw new Error(resumable ? toolBlockReason(next) : blockReason(next));
      });
    }

    log(
      `loaded: state=${isPeak(nowDate()) ? "peak" : "offpeak"} onPeak=${options.onPeak} ` +
        `models=${options.models.join(",") || "*"} blockTools=${options.blockTools} ` +
        `resumeInterrupted=${options.resumeInterrupted} notify=${options.notifyEnabled} ` +
        `queued=${readQueue().length} disabled=${disabled}`,
    );

    return () => {
      clearInterval(timer);
      sessions.clear();
    };
  },
};
