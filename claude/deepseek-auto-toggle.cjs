#!/usr/bin/env node
// SessionStart hook: keeps ~/.claude/settings.json's top-level "env" block in
// sync with DeepSeek's peak-pricing schedule (same window as the peak guard:
// 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri).
//
// Peak hours  -> the overlay named in ~/.claude/.deepseek-env.json is removed
//                (next launch uses the Claude Pro subscription)
// Off-peak    -> that same overlay is restored from that file (DeepSeek)
//
// The overlay names exactly what the toggle owns: env keys it merges into
// settings.json's "env" block, plus any top-level settings keys. apiKeyHelper is
// the important one -- it supplies the credential by reading the key from the
// environment, so no config file holds it in plaintext. Everything else in
// settings.json is yours and survives a switch.
//
// Only affects the *next* Claude Code launch: env vars are read once at
// process startup, so the running session is never changed by this hook.
//
// Manual override: ~/.claude/.provider-override containing "deepseek" or
// "pro" pins that choice regardless of the schedule. Any other content
// (including "auto", the default) follows the schedule.

const fs = require("fs");
const os = require("os");
const path = require("path");

// CLAUDE_CONFIG_DIR relocates Claude Code's whole config directory; fall back
// to its own home rule (os.homedir() resolves USERPROFILE first on Windows)
// when unset, rather than assuming ~/.claude.
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const settingsPath = path.join(configDir, "settings.json");
const overridePath = path.join(configDir, ".provider-override");
const deepseekEnvPath = path.join(configDir, ".deepseek-env.json");

function readTrimmed(p) {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
}

function isPeakHours(now) {
  const dow = now.getUTCDay(); // 0=Sun ... 6=Sat
  const isWeekday = dow >= 1 && dow <= 5;
  const hour = now.getUTCHours();
  const inPeak = (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
  return isWeekday && inPeak;
}

function resolvePlaceholder(value) {
  if (typeof value !== "string") return undefined;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] || "");
}

// Same rule as the peak guard's case statement (the two files implement one
// rule, not one piece of code -- see that file's comment): a session is
// DeepSeek-backed when its effective base URL names DeepSeek, or matches
// exactly what .deepseek-env.json declares. The second clause is what
// recognizes a local-proxy-fronted route (e.g. lens), whose URL contains no
// "deepseek" substring.
function isDeepSeekBacked(effectiveUrl, declaredUrl) {
  if (typeof effectiveUrl === "string" && effectiveUrl.includes("deepseek")) return true;
  return typeof declaredUrl === "string" && effectiveUrl === declaredUrl;
}

function desiredProvider() {
  const override = readTrimmed(overridePath).toLowerCase();
  if (override === "deepseek" || override === "pro") return override;
  // DEEPSEEK_TOGGLE_NOW (any Date-parseable string) pins "now" for testing the
  // schedule without waiting for the window to come around. Unset = real clock.
  const now = process.env.DEEPSEEK_TOGGLE_NOW
    ? new Date(process.env.DEEPSEEK_TOGGLE_NOW)
    : new Date();
  return isPeakHours(now) ? "pro" : "deepseek";
}

function main() {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch (err) {
    console.log(
      JSON.stringify({
        systemMessage: `DeepSeek auto-toggle skipped: couldn't read ${settingsPath} (${err.message})`,
      })
    );
    return;
  }

  // .deepseek-env.json declares the overlay the toggle owns, in two sections:
  //   env      -> merged into settings.json's top-level "env" block
  //   settings -> assigned at the top level of settings.json, because some keys
  //               are settings rather than environment variables (apiKeyHelper)
  // A bare map of env keys -- the shape this file had before sections existed --
  // is still accepted.
  //
  // Read before computing `current`: the DeepSeek-backed predicate below needs
  // the overlay's declared ANTHROPIC_BASE_URL to recognize a proxy-fronted route.
  let ownedEnv = null;
  let ownedSettings = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(deepseekEnvPath, "utf8"));
    if (parsed && typeof parsed === "object" && ("env" in parsed || "settings" in parsed)) {
      ownedEnv = parsed.env && typeof parsed.env === "object" ? parsed.env : {};
      ownedSettings =
        parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {};
    } else {
      ownedEnv = parsed;
    }
  } catch {
    ownedEnv = null; // missing/invalid -- each direction handles that below
  }

  // Resolved here for the comparison only -- the full substitution below (with
  // its missing-var refusal) still runs, and only when a switch is about to
  // happen.
  const declaredBaseUrl = ownedEnv ? resolvePlaceholder(ownedEnv.ANTHROPIC_BASE_URL) : undefined;
  const current = isDeepSeekBacked(settings.env?.ANTHROPIC_BASE_URL, declaredBaseUrl)
    ? "deepseek"
    : "pro";

  const desired = desiredProvider();
  if (current === desired) return; // already correct, stay quiet

  // Resolve ${VAR} placeholders from this process's environment. A placeholder that
  // reaches settings.json unresolved is sent verbatim and only fails at the *next*
  // launch, as an auth error with no hint of the cause, so refuse before writing.
  if (ownedEnv) {
    const missing = new Set();
    for (const [key, value] of Object.entries(ownedEnv)) {
      if (typeof value !== "string") continue;
      ownedEnv[key] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
        if (!process.env[name]) missing.add(name);
        return process.env[name] || "";
      });
    }
    if (missing.size) {
      console.log(
        JSON.stringify({
          systemMessage: `DeepSeek auto-toggle: ${[...missing].join(", ")} is not set in this environment, so ${deepseekEnvPath} cannot be resolved. Staying on Claude Pro -- set the variable and start a new session.`,
        })
      );
      return;
    }
  }

  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  let note = "";

  if (desired === "deepseek") {
    if (ownedEnv === null) {
      console.log(
        JSON.stringify({
          systemMessage: `DeepSeek auto-toggle wanted to switch to DeepSeek but ${deepseekEnvPath} is missing/invalid. Staying on Claude Pro.`,
        })
      );
      return;
    }
    settings.env = { ...env, ...ownedEnv };
    Object.assign(settings, ownedSettings);
  } else if (ownedEnv === null) {
    // Can't tell which keys are ours, so nothing can be removed surgically.
    // Clearing both credential slots is the only way to actually get off peak
    // billing, so do that -- loudly, rather than silently leaving it in place.
    // apiKeyHelper is named here because it outranks the subscription login: left
    // behind, it would keep billing DeepSeek through the whole peak window.
    delete settings.env;
    delete settings.apiKeyHelper;
    note = ` (${deepseekEnvPath} is unreadable, so the env block and apiKeyHelper were cleared, including anything you added yourself)`;
  } else {
    for (const key of Object.keys(ownedEnv)) delete env[key];
    // Cleared unconditionally rather than only when the overlay names it: a bearer
    // token outranks apiKeyHelper, so any copy left over from before the credential
    // moved to the helper would shadow it and keep billing DeepSeek through peak.
    delete env.ANTHROPIC_AUTH_TOKEN;
    if (Object.keys(env).length) settings.env = env;
    else delete settings.env;
    for (const key of Object.keys(ownedSettings)) delete settings[key];
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");

  console.log(
    JSON.stringify({
      systemMessage: `Provider switched to ${desired === "deepseek" ? "DeepSeek" : "Claude Pro"} for the next Claude Code launch (this running session is unaffected).${note} Override anytime by editing ${overridePath}.`,
    })
  );
}

main();
