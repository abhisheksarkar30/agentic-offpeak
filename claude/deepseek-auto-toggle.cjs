#!/usr/bin/env node
// SessionStart hook: keeps ~/.claude/settings.json's top-level "env" block in
// sync with DeepSeek's peak-pricing schedule (same window as the peak guard:
// 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri).
//
// Peak hours  -> the overlay named in ~/.claude/.deepseek-env.json is removed
//                (the next launch uses the Claude Pro subscription when the
//                overlay owns the installed route; if it declares no base URL the
//                installed route is left in place and the hook says so, and when
//                the route cannot be verified its overlay keys + credentials are
//                still removed and the hook says so)
// Off-peak    -> that same overlay is restored from that file (DeepSeek)
//
// The overlay names what the toggle owns: env keys it merges into
// settings.json's "env" block, plus any top-level settings keys. apiKeyHelper is
// the important one -- it supplies the credential by reading the key from the
// environment, so no config file holds it in plaintext. Everything else in
// settings.json is yours and survives a switch, with two credential-safety
// exceptions on the peak (Pro) side: ANTHROPIC_AUTH_TOKEN is always cleared
// (a bearer token outranks apiKeyHelper, so a stale copy would shadow the helper
// and keep billing DeepSeek), and if the overlay is missing/invalid the whole env
// block and apiKeyHelper are cleared, because the toggle cannot tell which keys
// are ours. A route that cannot be verified (missing/invalid overlay, no declared
// base URL, or an unresolved ${VAR}) is never trusted as Pro: at peak the
// overlay-owned keys, the bearer token and any overlay-owned apiKeyHelper are
// removed and the hook says so.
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

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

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
    // The overlay must be a JSON object, and its sections (when present) must be
    // objects too. An array or scalar cannot name our keys, so it is treated as
    // missing/invalid and the peak path takes the blunt clear below: spreading a
    // scalar into settings.json would create numeric env keys and removing
    // Object.keys([]) would leave the DeepSeek base URL in place.
    if (!isPlainObject(parsed)) throw new Error("overlay is not a JSON object");
    if ("env" in parsed || "settings" in parsed) {
      if (parsed.env !== undefined && !isPlainObject(parsed.env)) {
        throw new Error("overlay env section is not a JSON object");
      }
      if (parsed.settings !== undefined && !isPlainObject(parsed.settings)) {
        throw new Error("overlay settings section is not a JSON object");
      }
      ownedEnv = parsed.env || {};
      ownedSettings = parsed.settings || {};
    } else {
      ownedEnv = parsed;
    }
  } catch {
    ownedEnv = null; // missing/invalid -- each direction handles that below
  }

  // Resolved here for the comparison only -- the full substitution below (with
  // its missing-var refusal) still runs on the switch-to-DeepSeek direction.
  const installedBaseUrl = settings.env?.ANTHROPIC_BASE_URL;
  const hasInstalledBaseUrl =
    typeof installedBaseUrl === "string" && installedBaseUrl.length > 0;
  const declaredRaw =
    ownedEnv && typeof ownedEnv.ANTHROPIC_BASE_URL === "string"
      ? ownedEnv.ANTHROPIC_BASE_URL
      : undefined;
  const declaredBaseUrl = declaredRaw !== undefined ? resolvePlaceholder(declaredRaw) : undefined;
  // A route can only be judged "pro" when the overlay's declared base URL is
  // concrete: a resolvable declaration that the installed route does not match
  // proves the session is on some other provider. When the declaration is
  // missing, unresolvable (a ${VAR} with no value), or the overlay is
  // missing/invalid, we cannot tell whether the installed route is
  // DeepSeek-backed, so it is "unverifiable" -- never silently treated as Pro,
  // which would return early and leave a proxy route installed and billing
  // DeepSeek at 2x through peak.
  const declaredUnresolved =
    declaredRaw !== undefined &&
    /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(declaredRaw) &&
    [...declaredRaw.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].some(
      (m) => !process.env[m[1]]
    );
  const hasConcreteDeclaration =
    typeof declaredRaw === "string" &&
    !declaredUnresolved &&
    typeof declaredBaseUrl === "string" &&
    declaredBaseUrl.length > 0;
  const declarationUnknown = ownedEnv === null || !hasConcreteDeclaration;
  const current = isDeepSeekBacked(
    installedBaseUrl,
    hasConcreteDeclaration ? declaredBaseUrl : undefined
  )
    ? "deepseek"
    : declarationUnknown && hasInstalledBaseUrl
      ? "unverifiable"
      : "pro";

  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? settings.env
      : {};
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const desired = desiredProvider();

  // "Already correct" must not short-circuit work that still has to happen. At
  // peak, overlay-owned keys / a stale bearer token / an apiKeyHelper can remain
  // even though the base URL already looks Pro (e.g. a settings-only overlay, or
  // a missing overlay with a stale helper and no installed route). Off-peak, the
  // route alone is not proof the whole overlay is applied either -- an overlay key
  // that is absent still has to be merged (see overlayFullyPresent below).
  const pendingPeakCleanup =
    desired === "pro" &&
    (ownedEnv === null
      ? settings.env !== undefined || hasOwn(settings, "apiKeyHelper")
      : Object.keys(ownedEnv).some((key) => hasOwn(env, key)) ||
        Object.keys(ownedSettings).some((key) => hasOwn(settings, key)) ||
        hasOwn(env, "ANTHROPIC_AUTH_TOKEN"));
  // Whether every key the overlay owns is already present. Presence, not value:
  // a hand-rotated value of a present key must survive, and a route that already
  // names DeepSeek is not proof the *whole* overlay is applied -- a key the
  // overlay names but that is absent (an overlay edited after the first run, or a
  // user who was already on DeepSeek when they set the overlay up) still has to
  // be merged. Checking only the route here is what left those keys uninstalled.
  const overlayFullyPresent =
    ownedEnv !== null &&
    Object.keys(ownedEnv).every((key) => hasOwn(env, key)) &&
    Object.keys(ownedSettings).every((key) => hasOwn(settings, key));
  if (current === desired) {
    if (desired === "pro") {
      if (!pendingPeakCleanup) return;
    } else if (ownedEnv === null || overlayFullyPresent) {
      return; // route already correct and every owned key present; do not rewrite
    }
  }

  // Resolve ${VAR} placeholders from this process's environment, but only when
  // switching *to* DeepSeek -- that is the direction that writes overlay values into
  // settings.json. A placeholder that reaches settings.json unresolved is sent
  // verbatim and only fails at the *next* launch, as an auth error with no hint of
  // the cause, so refuse before writing. The Pro direction writes no overlay value
  // (it only removes keys), so an unresolved overlay must not block the removal --
  // refusing there would leave the session on DeepSeek through the whole peak window.
  if (desired === "deepseek" && ownedEnv) {
    const missing = new Set();
    for (const [key, value] of Object.entries(ownedEnv)) {
      if (typeof value !== "string") continue;
      ownedEnv[key] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
        if (!process.env[name]) missing.add(name);
        return process.env[name] || "";
      });
    }
    if (missing.size) {
      // The refusal leaves whatever is currently installed in place. Only claim
      // "Staying on Claude Pro" when that route actually is Pro; an unverified
      // proxy route is not Claude Pro, and a route already recognized as
      // DeepSeek by its URL is not either.
      const stay =
        current === "unverifiable"
          ? "the current route could not be verified, so it was left in place"
          : current === "deepseek"
            ? "the current route is already DeepSeek, so it was left in place, but the overlay's other keys were not applied"
            : "Staying on Claude Pro";
      console.log(
        JSON.stringify({
          systemMessage: `DeepSeek auto-toggle: ${[...missing].join(", ")} is not set in this environment, so ${deepseekEnvPath} cannot be resolved. ${stay} -- set the variable and start a new session.`,
        })
      );
      return;
    }
  }

  // Avoid rewriting an overlay that is already fully installed. The early return
  // above covers the route-already-DeepSeek case by presence; this value check
  // also covers a route-less (settings-only / no base URL) overlay whose keys all
  // match, so a repeated off-peak session stays byte-identical.
  if (
    desired === "deepseek" &&
    ownedEnv &&
    Object.entries(ownedEnv).every(([key, value]) => env[key] === value) &&
    Object.entries(ownedSettings).every(([key, value]) => settings[key] === value)
  ) {
    return;
  }

  // Off-peak, an unverifiable installed route cannot be replaced: the overlay
  // declares no concrete base URL, so merging its keys over an unknown route
  // would be half a switch. Leave the current route in place and say so.
  if (desired === "deepseek" && current === "unverifiable" && ownedEnv) {
    console.log(
      JSON.stringify({
        systemMessage: `DeepSeek auto-toggle wanted to switch to DeepSeek but the current route could not be verified (${deepseekEnvPath} declares no concrete ANTHROPIC_BASE_URL). The current route was left in place.`,
      })
    );
    return;
  }

  let note = "";
  let routeLeftInPlace = false;

  if (desired === "deepseek") {
    if (ownedEnv === null) {
      const stay =
        current === "unverifiable"
          ? "the current route could not be verified, so it was left in place."
          : "Staying on Claude Pro.";
      console.log(
        JSON.stringify({
          systemMessage: `DeepSeek auto-toggle wanted to switch to DeepSeek but ${deepseekEnvPath} is missing/invalid. ${stay}`,
        })
      );
      return;
    }
    if (current === "deepseek") {
      // The installed route already names DeepSeek: fill in only the overlay keys
      // that are absent, so a value the user edited by hand (a rotated key)
      // survives while an overlay key added after the first run still lands.
      settings.env = { ...env };
      for (const [key, value] of Object.entries(ownedEnv)) {
        if (!hasOwn(env, key)) settings.env[key] = value;
      }
      for (const [key, value] of Object.entries(ownedSettings)) {
        if (!hasOwn(settings, key)) settings[key] = value;
      }
    } else {
      settings.env = { ...env, ...ownedEnv };
      Object.assign(settings, ownedSettings);
    }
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
    // The overlay only removes the base URL when it names it. When it does not, an
    // installed route is not ours to delete, so it stays -- the completion message
    // below must not claim a switch it did not make.
    routeLeftInPlace = hasOwn(env, "ANTHROPIC_BASE_URL");
    if (Object.keys(env).length) settings.env = env;
    else delete settings.env;
    for (const key of Object.keys(ownedSettings)) delete settings[key];
    if (current === "unverifiable") {
      note = ` (the DeepSeek route could not be verified: ${deepseekEnvPath} declares no concrete ANTHROPIC_BASE_URL (missing or an unresolved placeholder), so the overlay-owned keys and the bearer token (and any overlay-owned apiKeyHelper) were removed to avoid 2x peak billing${routeLeftInPlace ? "; the installed route itself was left in place" : ""})`;
    } else if (routeLeftInPlace) {
      note = ` (${deepseekEnvPath} does not declare an ANTHROPIC_BASE_URL, so the installed route was left in place; the overlay-owned keys and the bearer token (and any overlay-owned apiKeyHelper) were removed, but the next launch still uses that route)`;
    }
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");

  // Don't say "switched to Claude Pro" when the overlay does not own the installed
  // route: that route survives peak, so the next launch may still reach it.
  const headline =
    desired === "deepseek"
      ? "Provider switched to DeepSeek for the next Claude Code launch"
      : routeLeftInPlace
        ? "Overlay-owned keys and the bearer token (plus any overlay-owned apiKeyHelper) were removed for the next Claude Code launch, but the installed base URL was left in place because the overlay does not declare one"
        : "Provider switched to Claude Pro for the next Claude Code launch";
  console.log(
    JSON.stringify({
      systemMessage: `${headline} (this running session is unaffected).${note} Override anytime by editing ${overridePath}.`,
    })
  );
}

main();
