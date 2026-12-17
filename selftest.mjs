import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "./index.js";
import { formatLocal, formatUtc, isPeak, nextTransition } from "./schedule.js";

const at = (value) => new Date(value);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await wait(10);
  }
  return false;
};
const mkdtemp = () => fs.mkdtempSync(path.join(os.tmpdir(), "offpeak-selftest-"));

function readQueue(stateDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, "queue.json"), "utf8"));
    const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function makeCtx(stateDir, sessions, options = {}) {
  const hooks = {};
  const synthetic = [];
  const replayed = [];
  const ctx = {
    options: { stateDir, notify: false, log: false, ...options },
    session: {
      hook: async (name, handler) => {
        hooks[name] = handler;
      },
      get: async ({ sessionID }) => {
        const session = sessions[sessionID];
        if (session?.__throws) throw new Error(`session lookup failed: ${sessionID}`);
        return session || null;
      },
      synthetic: async (value) => {
        synthetic.push(value);
        return {};
      },
      prompt: async (value) => {
        replayed.push(value);
        return {};
      },
    },
    tool: {
      hook: async (name, handler) => {
        hooks[name] = handler;
      },
    },
  };
  return { ctx, hooks, synthetic, replayed };
}

// ---------------------------------------------------------------- schedule

// Weekday boundaries.
assert.equal(isPeak(at("2026-11-23T00:59:00Z")), false, "before first window");
assert.equal(isPeak(at("2026-11-23T01:00:00Z")), true, "first window start");
assert.equal(isPeak(at("2026-11-23T03:59:59Z")), true, "inside first window");
assert.equal(isPeak(at("2026-11-23T04:00:00Z")), false, "first window end");
assert.equal(isPeak(at("2026-11-23T05:59:00Z")), false, "between windows");
assert.equal(isPeak(at("2026-11-23T06:00:00Z")), true, "second window start");
assert.equal(isPeak(at("2026-11-23T09:59:59Z")), true, "inside second window");
assert.equal(isPeak(at("2026-11-23T10:00:00Z")), false, "second window end");

// Weekends never peak, even inside a window hour.
assert.equal(isPeak(at("2026-11-28T02:00:00Z")), false, "Saturday");
assert.equal(isPeak(at("2026-11-29T07:00:00Z")), false, "Sunday");

// Next boundary: forward only, never the boundary just passed.
assert.equal(nextTransition(at("2026-11-23T00:30:00Z")).toISOString(), "2026-11-23T01:00:00.000Z");
assert.equal(nextTransition(at("2026-11-23T01:00:00Z")).toISOString(), "2026-11-23T04:00:00.000Z");
assert.equal(nextTransition(at("2026-11-23T03:59:00Z")).toISOString(), "2026-11-23T04:00:00.000Z");
assert.equal(nextTransition(at("2026-11-23T10:00:00Z")).toISOString(), "2026-11-24T01:00:00.000Z");

// Friday after the last window -> Monday 01:00, skipping the weekend.
assert.equal(nextTransition(at("2026-11-27T10:00:00Z")).toISOString(), "2026-11-30T01:00:00.000Z");
assert.equal(nextTransition(at("2026-11-28T12:00:00Z")).toISOString(), "2026-11-30T01:00:00.000Z");

// Formatting stays explicit about UTC so a notification is never ambiguous.
assert.match(formatUtc(at("2026-11-24T01:00:00Z")), /01:00 UTC$/);
assert.ok(formatLocal(at("2026-11-24T01:00:00Z")).length > 0);

// ---------------------------------------------------------------- fixtures

const sessions = {
  // DeepSeek models are guarded on every provider, including opencode-go.
  "s-off": { model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } },
  "s-peak": { model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } },
  "s-router": { model: { providerID: "openrouter", modelID: "deepseek/deepseek-chat" } },
  "s-direct": { model: { providerID: "deepseek", id: "deepseek-v4-pro" } },
  // Other models on the same provider are never guarded, even at peak.
  "s-go": { model: { providerID: "opencode-go", id: "gpt-5-mini" } },
  "s-local": { model: { providerID: "mac", id: "qwen3.6-35b-a3b" } },
  // A subagent that runs a local model under a guarded conductor: the chain decides.
  "s-child-mixed": {
    model: { providerID: "mac", id: "qwen3.6-35b-a3b" },
    parentID: "s-peak",
  },
  // A subagent of a local session must keep working.
  "s-child-local": {
    model: { providerID: "mac", id: "qwen3.6-35b-a3b" },
    parentID: "s-local",
  },
  // Parentage that cannot be established must fail closed at peak, even when the child's
  // own model is unguarded.
  "s-parent-throws": { __throws: true },
  "s-child-unreadable-parent": {
    model: { providerID: "mac", id: "qwen3.6-35b-a3b" },
    parentID: "s-parent-throws",
  },
  "s-child-missing-parent": {
    model: { providerID: "mac", id: "qwen3.6-35b-a3b" },
    parentID: "s-no-such-parent",
  },
};

// A short tick so the transition is observable without waiting the real 20 s.
process.env.OFFPEAK_TICK_MS = "25";

// ------------------------------------------------- continue mode (default)
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T10:05:00Z"; // Monday, off-peak
  const run = makeCtx(stateDir, sessions);
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json"))); // load-time checkTransition

  // Off-peak: a guarded prompt passes and nothing is queued.
  await run.hooks.prompt({ sessionID: "s-off", prompt: { text: "off peak" } });
  assert.equal(run.synthetic.length, 0, "off-peak prompt was blocked");
  assert.equal(readQueue(stateDir).length, 0, "off-peak prompt was queued");

  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z"; // inside the first peak window
  await assert.rejects(
    () =>
      run.hooks.prompt({
        sessionID: "s-peak",
        prompt: {
          text: "do the thing",
          files: [{ uri: "file:///project/a.txt" }],
        },
        metadata: { source: "selftest" },
        delivery: "steer",
      }),
    /Queued:/,
  );
  assert.equal(readQueue(stateDir).length, 1, "peak prompt was not queued");
  const queued = readQueue(stateDir)[0];
  assert.equal(queued.text, "do the thing");
  assert.deepEqual(queued.files, [{ uri: "file:///project/a.txt" }]);
  assert.equal(queued.metadata.source, "selftest");
  assert.match(run.synthetic.at(-1).text, /Queued by off-peak guard/);
  assert.equal(run.synthetic.at(-1).resume, false, "queued notice resumed a turn at peak");

  // The same prompt retried (clients retry on the error) is one queue entry, not two.
  await assert.rejects(
    () => run.hooks.prompt({ sessionID: "s-peak", prompt: { text: "do the thing" } }),
    /Queued:/,
  );
  assert.equal(readQueue(stateDir).length, 1, "a retried prompt stacked a duplicate");

  // A subagent dispatch is refused, never queued: replaying it without its conductor is unsafe.
  await assert.rejects(
    () => run.hooks.prompt({ sessionID: "s-child-mixed", prompt: { text: "child work" } }),
    /Queued:|Paused:/,
  );
  assert.equal(readQueue(stateDir).length, 1, "a subagent prompt was queued");

  // A session that cannot be resolved is rejected, not queued: parentage is unknown.
  await assert.rejects(
    () => run.hooks.prompt({ sessionID: "s-missing", prompt: { text: "ghost" } }),
    /Paused:/,
  );
  assert.equal(readQueue(stateDir).length, 1, "an unresolvable session was queued");

  // Local / non-DeepSeek providers keep working through peak.
  await run.hooks.prompt({ sessionID: "s-local", prompt: { text: "local" } });
  await run.hooks.prompt({ sessionID: "s-child-local", prompt: { text: "local child" } });
  await run.hooks.prompt({ sessionID: "s-go", prompt: { text: "opencode go" } });
  assert.equal(readQueue(stateDir).length, 1, "a non-DeepSeek prompt was queued");

  // continue mode does not block tools by default: an in-flight turn may finish.
  assert.equal(run.hooks["execute.before"], undefined, "continue mode blocked tools by default");

  // Off-peak arrives: the tick replays the queued prompt and empties the queue.
  process.env.OFFPEAK_NOW = "2026-11-23T04:00:05Z";
  await until(() => readQueue(stateDir).length === 0 && run.replayed.length === 1);
  assert.equal(readQueue(stateDir).length, 0, "the queue was not drained");
  assert.equal(run.replayed.length, 1, "the queued prompt was not replayed");
  const replay = run.replayed[0];
  assert.equal(replay.sessionID, "s-peak");
  assert.equal(replay.text, "do the thing");
  assert.deepEqual(replay.files, [{ uri: "file:///project/a.txt" }]);
  assert.equal(replay.delivery, "queue", "replay should queue rather than steer");
  assert.equal(replay.metadata.offpeakReplay, true, "replay is not marked, so it can requeue");

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------------------------- guard follows the model, not the provider
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z";
  const run = makeCtx(stateDir, sessions, { onPeak: "block", resumeInterrupted: false });
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json")));

  // DeepSeek models are guarded on opencode-go, OpenRouter and DeepSeek itself.
  for (const sessionID of ["s-peak", "s-router", "s-direct"]) {
    await assert.rejects(
      () => run.hooks.prompt({ sessionID, prompt: { text: "deepseek work" } }),
      /Paused:/,
      `${sessionID} DeepSeek model was not guarded`,
    );
    await assert.rejects(
      () => run.hooks["execute.before"]({ sessionID }),
      /Paused:/,
      `${sessionID} DeepSeek model tool call was not blocked`,
    );
  }
  // Non-DeepSeek models on the same provider pass prompt and tool checks at peak.
  for (const sessionID of ["s-go", "s-local"]) {
    await run.hooks.prompt({ sessionID, prompt: { text: "other work" } });
    await run.hooks["execute.before"]({ sessionID });
  }
  assert.equal(readQueue(stateDir).length, 0, "a prompt was queued in block mode");

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------------------------- unknown parentage fails closed
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z";
  const run = makeCtx(stateDir, sessions, { blockTools: true, resumeInterrupted: false });
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json")));

  // A local child whose parent lookup throws must not be treated as a local-only chain.
  for (const sessionID of ["s-child-unreadable-parent", "s-child-missing-parent"]) {
    await assert.rejects(
      () => run.hooks.prompt({ sessionID, prompt: { text: "orphan work" } }),
      /Paused:/,
      `${sessionID} prompt was allowed with an unknown ancestor`,
    );
    await assert.rejects(
      () => run.hooks["execute.before"]({ sessionID }),
      /Paused:/,
      `${sessionID} tool call was allowed with an unknown ancestor`,
    );
  }
  assert.equal(readQueue(stateDir).length, 0, "an unresolved-parent session was queued");

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- block mode
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z";
  const run = makeCtx(stateDir, sessions, { onPeak: "block" });
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json")));

  await assert.rejects(
    () => run.hooks.prompt({ sessionID: "s-peak", prompt: { text: "blocked" } }),
    /Paused:/,
  );
  assert.equal(readQueue(stateDir).length, 0, "block mode queued a prompt");
  assert.match(run.synthetic.at(-1).text, /Paused by off-peak guard/);
  assert.equal(run.synthetic.at(-1).resume, false, "blocked notice resumed a turn at peak");

  assert.ok(run.hooks["execute.before"], "block mode did not block tools by default");
  await assert.rejects(() => run.hooks["execute.before"]({ sessionID: "s-peak" }), /Paused:/);

  // A non-DeepSeek provider is not queued or interrupted even in block mode.
  const queuedBeforeGo = readQueue(stateDir).length;
  await run.hooks.prompt({ sessionID: "s-go", prompt: { text: "opencode go" } });
  await run.hooks["execute.before"]({ sessionID: "s-go" });
  assert.equal(
    readQueue(stateDir).length,
    queuedBeforeGo,
    "a non-DeepSeek session was affected by block mode",
  );

  // The turn that the refused tool call killed is recorded so off-peak can continue it.
  let queued = readQueue(stateDir);
  assert.equal(queued.length, 1, "a blocked turn was not queued for resume");
  assert.equal(queued[0].kind, "resume");
  assert.equal(queued[0].sessionID, "s-peak");

  // Another block in the same session refreshes the entry instead of stacking a second one.
  await assert.rejects(() => run.hooks["execute.before"]({ sessionID: "s-peak" }), /Paused:/);
  assert.equal(readQueue(stateDir).length, 1, "a repeated block stacked a second resume");

  // A subagent turn is not resumed on its own: replaying it without its conductor is unsafe.
  await assert.rejects(
    () => run.hooks["execute.before"]({ sessionID: "s-child-mixed" }),
    /Paused:/,
  );
  assert.equal(readQueue(stateDir).length, 1, "a subagent turn was queued for resume");

  // Off-peak: the interrupted turn resumes through a synthetic resume:true message.
  process.env.OFFPEAK_NOW = "2026-11-23T04:00:05Z";
  await until(() => readQueue(stateDir).length === 0 && run.synthetic.some((s) => s.resume === true));
  assert.equal(readQueue(stateDir).length, 0, "the resume queue was not drained");
  const resumed = run.synthetic.find((s) => s.resume === true);
  assert.equal(resumed.sessionID, "s-peak", "the wrong session was resumed");
  assert.match(resumed.text, /peak pricing has ended/);

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------- continue mode with an explicit blockTools override
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z";
  const run = makeCtx(stateDir, sessions, { blockTools: true });
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json")));

  assert.ok(run.hooks["execute.before"], "an explicit blockTools:true did not block tools");
  await assert.rejects(() => run.hooks["execute.before"]({ sessionID: "s-peak" }), /Paused:/);
  // The killed turn is recorded for resume, separately from prompt replay.
  assert.equal(
    readQueue(stateDir).filter((e) => e.kind === "resume").length,
    1,
    "a blocked turn in continue mode was not queued for resume",
  );
  // A prompt still queues: blockTools only governs in-flight turns.
  await assert.rejects(
    () => run.hooks.prompt({ sessionID: "s-peak", prompt: { text: "queued anyway" } }),
    /Queued:/,
  );
  assert.equal(readQueue(stateDir).filter((e) => e.kind === "prompt").length, 1, "blockTools:true changed prompt queuing");

  // Off-peak: the turn resumes first, then the queued prompt is replayed.
  process.env.OFFPEAK_NOW = "2026-11-23T04:00:05Z";
  await until(
    () =>
      readQueue(stateDir).length === 0 &&
      run.replayed.length === 1 &&
      run.synthetic.some((s) => s.resume === true),
  );
  assert.equal(run.replayed[0].text, "queued anyway", "the queued prompt was not replayed");
  assert.equal(
    run.synthetic.find((s) => s.resume === true).sessionID,
    "s-peak",
    "the interrupted turn was not resumed for the right session",
  );

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------------------------- resumeInterrupted:false leaves turns stopped
{
  const stateDir = mkdtemp();
  process.env.OFFPEAK_NOW = "2026-11-23T02:00:00Z";
  const run = makeCtx(stateDir, sessions, { blockTools: true, resumeInterrupted: false });
  const cleanup = await plugin.setup(run.ctx);
  await until(() => fs.existsSync(path.join(stateDir, "state.json")));

  await assert.rejects(() => run.hooks["execute.before"]({ sessionID: "s-peak" }), /Paused:/);
  assert.equal(readQueue(stateDir).length, 0, "resumeInterrupted:false still queued a turn");

  process.env.OFFPEAK_NOW = "2026-11-23T04:00:05Z";
  await wait(150);
  assert.equal(
    run.synthetic.some((s) => s.resume === true),
    false,
    "resumeInterrupted:false still resumed the turn",
  );

  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------------------------- persisted queue drains on load
{
  const stateDir = mkdtemp();
  fs.writeFileSync(
    path.join(stateDir, "queue.json"),
    JSON.stringify({
      version: 1,
      entries: [
        { id: "q_old", sessionID: "s-off", text: "queued before restart", at: Date.now() },
      ],
    }),
  );
  process.env.OFFPEAK_NOW = "2026-11-23T10:05:00Z"; // off-peak on load
  const run = makeCtx(stateDir, sessions);
  const cleanup = await plugin.setup(run.ctx);
  await until(() => run.replayed.length === 1);
  assert.equal(run.replayed.length, 1, "a persisted queue did not replay after a restart");
  assert.equal(run.replayed[0].text, "queued before restart");
  assert.equal(readQueue(stateDir).length, 0, "the persisted queue was not cleared");
  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ------------------------------------------- persisted resume drains on load
{
  const stateDir = mkdtemp();
  fs.writeFileSync(
    path.join(stateDir, "queue.json"),
    JSON.stringify({
      version: 1,
      entries: [
        { kind: "resume", id: "q_turn", sessionID: "s-off", at: Date.now() },
      ],
    }),
  );
  process.env.OFFPEAK_NOW = "2026-11-23T10:05:00Z"; // off-peak on load
  const run = makeCtx(stateDir, sessions);
  const cleanup = await plugin.setup(run.ctx);
  await until(() => run.synthetic.some((s) => s.resume === true));
  assert.equal(
    run.synthetic.filter((s) => s.resume === true).length,
    1,
    "a persisted interrupted turn did not resume after a restart",
  );
  assert.equal(readQueue(stateDir).length, 0, "the persisted resume was not cleared");
  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

// -------------------------------------------------- stale entries are dropped
{
  const stateDir = mkdtemp();
  fs.writeFileSync(
    path.join(stateDir, "queue.json"),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: "q_stale",
          sessionID: "s-off",
          text: "from days ago",
          at: Date.now() - 13 * 60 * 60_000,
        },
        {
          kind: "resume",
          id: "q_stale_turn",
          sessionID: "s-peak",
          at: Date.now() - 13 * 60 * 60_000,
        },
      ],
    }),
  );
  process.env.OFFPEAK_NOW = "2026-11-23T10:05:00Z";
  const run = makeCtx(stateDir, sessions);
  const cleanup = await plugin.setup(run.ctx);
  await until(() => readQueue(stateDir).length === 0);
  assert.equal(run.replayed.length, 0, "a stale prompt was replayed");
  assert.equal(
    run.synthetic.some((s) => s.resume === true),
    false,
    "a stale interrupted turn was resumed",
  );
  assert.equal(readQueue(stateDir).length, 0, "a stale entry stayed in the queue");
  cleanup();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

delete process.env.OFFPEAK_NOW;
delete process.env.OFFPEAK_TICK_MS;

console.log("agentic-offpeak selftest: ok");
