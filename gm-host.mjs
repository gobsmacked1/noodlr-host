#!/usr/bin/env node
// noodlr-gm: keeps one noodlr GM client connected to the Foundry world, so the table works while no
// human GM is online (Ask the Table, socketlib's run-as-GM, teleports between scenes, combat
// creation all need a connected GM client). It does nothing in the game itself: what the bot does
// once connected is noodlr's business, inside Foundry.
//
// The loop: wait until Foundry reports a running world, log in as the bot user in headless Chromium
// on the GPU, then check every 30 s that the world, the page and its socket are all still there.
// Anything wrong ends the session; the browser is closed and the loop starts again, backing off on
// repeated failures (up to 10 minutes; a refused password waits the longest). A world being shut down
// or relaunched is a normal session end.
//
// The maintenance switch is a file named MAINTENANCE beside this script (`noodlr-maint on|off`).
// While it exists the service exits at once and systemd will not start it (ConditionPathExists).
//
// Logs go to stdout for journald (`journalctl -u noodlr-gm`). Page errors are forwarded, each
// distinct message at most once per 10 minutes.

import { existsSync } from "node:fs";
import {
  HERE,
  LoginError,
  VIEWPORT,
  applyBotIdentity,
  applyRenderBudget,
  capFrameRate,
  enterGame,
  launchBrowser,
  loadConfig,
  login,
  within,
  worldStatus,
} from "./lib.mjs";

const MAINTENANCE = `${HERE}MAINTENANCE`;
const STATUS_POLL_MS = 15_000;
const HEALTH_MS = 30_000;
const PAGE_TIMEOUT_MS = 15_000;
/** A session that lasted this long was healthy: the next failure starts the backoff afresh. */
const HEALTHY_SESSION_MS = 10 * 60_000;
/** Recycle the browser this often, but only when nobody else is connected. */
const RECYCLE_MS = 24 * 3_600_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/**
 * Nobody watches this canvas. Measured on the reference host: 60 fps with animated UI averaged 57 % of
 * a core with bursts above two cores; 1 fps, performance mode Low and no CSS animations averaged 21 %
 * with no bursts after start-up. Token animations are time-based, so they still finish on schedule.
 */
const MAX_FPS = Math.min(60, Math.max(1, Number(process.env.RENDER_MAX_FPS) || 1));

const log = (msg) => console.log(msg);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const config = loadConfig();
if (!config.base || !config.userId || !config.password) {
  log(`FOUNDRY_URL, NOODLR_GM_USER_ID and NOODLR_GM_PASSWORD are required in ${config.envFile}`);
  process.exit(2);
}

log(
  `noodlr-memory secret ${config.memorySecret ? "set" : "not set (the bot answers without campaign memory)"}` +
    `; read replies aloud ${config.ttsAutoRead === undefined ? "left as is" : config.ttsAutoRead ? "on" : "off"}`,
);

let browser = null;
let stopping = false;

async function closeBrowser() {
  const b = browser;
  browser = null;
  if (b) await within(b.close().catch(() => undefined), 15_000);
}

async function stop(reason) {
  if (stopping) return;
  stopping = true;
  log(`stopping: ${reason}`);
  await closeBrowser();
  process.exit(0);
}

process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));

function checkMaintenance() {
  if (existsSync(MAINTENANCE)) return stop("the maintenance switch is on");
  return null;
}

/** Forward the page's errors to the journal, each distinct message at most once per 10 minutes. */
function forwardErrors(page) {
  const seen = new Map();
  const report = (text) => {
    const msg = String(text).replace(/\s+/g, " ").slice(0, 300);
    const now = Date.now();
    if (now - (seen.get(msg) ?? 0) < 10 * 60_000) return;
    seen.set(msg, now);
    log(`page error: ${msg}`);
  };
  const noodlrLine = (text) => {
    const msg = String(text).replace(/\s+/g, " ").slice(0, 300);
    const now = Date.now();
    if (now - (seen.get(msg) ?? 0) < 10 * 60_000) return;
    seen.set(msg, now);
    log(msg);
  };
  page.on("pageerror", (err) => report(`uncaught: ${err.message}`));
  // Chromium's console line for a failed load names no URL, so report the response instead.
  // noodlr's own log and warning lines (prefixed "Noodlr |") come through too: they are how the
  // bot says what it did or why it did nothing.
  page.on("console", (m) => {
    const text = m.text();
    if (m.type() === "error" && !text.startsWith("Failed to load resource")) report(text);
    else if ((m.type() === "log" || m.type() === "warning") && text.startsWith("Noodlr |")) {
      noodlrLine(text);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400) report(`HTTP ${res.status()} ${res.url()}`);
  });
}

async function waitForWorld() {
  let last = "";
  for (;;) {
    await checkMaintenance();
    const s = await worldStatus(config.base);
    const waiting = !s ? "Foundry is unreachable" : s.active ? "" : "no world is running";
    if (!waiting) return s;
    if (waiting !== last) log(`waiting: ${waiting}`);
    last = waiting;
    await sleep(STATUS_POLL_MS);
  }
}

/** One connected session. Resolves with the reason it ended; throws if it never got going. */
async function session(world) {
  browser = await launchBrowser();
  const exited = new Promise((resolve) => browser.on("disconnected", () => resolve("the browser exited")));
  const context = await browser.newContext({ viewport: VIEWPORT });
  await applyRenderBudget(context, { maxFps: MAX_FPS, performanceMode: 0, stillUi: true });
  await applyBotIdentity(context, config);
  const page = await context.newPage();
  forwardErrors(page);
  await login(page, config);
  await enterGame(page, config.base);
  await capFrameRate(page, MAX_FPS);

  const who = await page.evaluate(() => ({
    name: game.user.name,
    isGM: game.user.isGM,
    primary: game.users.activeGM?.isSelf === true,
  }));
  if (!who.isGM) throw new LoginError(`${who.name} is not a GM or Assistant GM user`, 403);
  log(
    `connected to ${world.world} as ${who.name}${who.primary ? ", primary GM" : ", standing by"}` +
      ` (canvas capped at ${MAX_FPS} fps)`,
  );

  const started = Date.now();
  let primary = who.primary;
  for (;;) {
    const ended = await Promise.race([sleep(HEALTH_MS).then(() => null), exited]);
    if (ended) return ended;
    await checkMaintenance();

    const s = await worldStatus(config.base);
    if (!s) return "Foundry is unreachable";
    if (!s.active || s.world !== world.world) return "the world stopped";

    const h = await within(
      page
        .evaluate(() => ({
          ready: globalThis.game?.ready === true,
          connected: globalThis.game?.socket?.connected === true,
          primary: globalThis.game?.users?.activeGM?.isSelf === true,
        }))
        .catch(() => null),
      PAGE_TIMEOUT_MS,
      null,
    );
    if (!h) return "the page stopped responding";
    if (!h.ready || !h.connected) return "the game connection was lost";
    if (h.primary !== primary) {
      primary = h.primary;
      log(primary ? "now the primary GM: no human GM is online" : "a human GM is primary; standing by");
    }
    if (Date.now() - started > RECYCLE_MS && s.users <= 1) {
      return "daily browser recycle (nobody else connected)";
    }
  }
}

let failures = 0;
for (;;) {
  const world = await waitForWorld();
  const started = Date.now();
  let refused = false;
  try {
    log(`session ended: ${await session(world)}`);
  } catch (err) {
    refused = err instanceof LoginError && err.refused;
    log(
      refused
        ? `${err.message}. Check NOODLR_GM_USER_ID and NOODLR_GM_PASSWORD in ${config.envFile}`
        : `session failed: ${err?.message ?? err}`,
    );
  } finally {
    await closeBrowser();
  }
  if (stopping) break;
  failures = Date.now() - started > HEALTHY_SESSION_MS ? 0 : failures + 1;
  const backoff = refused
    ? MAX_BACKOFF_MS
    : Math.min(MAX_BACKOFF_MS, STATUS_POLL_MS * 2 ** Math.max(0, failures - 1));
  if (failures > 1 || refused) log(`retrying in ${Math.round(backoff / 1000)} s`);
  await sleep(backoff);
}
