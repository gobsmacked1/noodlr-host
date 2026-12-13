// What the service (gm-host.mjs) and the measurement (measure.mjs) share: configuration, Foundry's
// status endpoint, the browser, and the login.

import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** This folder (`/opt/noodlr-host` when deployed), with a trailing slash. */
export const HERE = fileURLToPath(new URL(".", import.meta.url));

/** Foundry warns below 1366 × 768, and Playwright's default viewport is 1280 × 720. */
export const VIEWPORT = { width: 1920, height: 1080 };

/**
 * Settings from `.env` beside this file (mode 600; it holds the bot's password). Values already in the
 * environment win, as with `process.loadEnvFile`.
 */
export function loadConfig(envFile = `${HERE}.env`) {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return {
    envFile,
    base: String(process.env.FOUNDRY_URL ?? "").replace(/\/+$/, ""),
    userId: process.env.NOODLR_GM_USER_ID ?? "",
    password: process.env.NOODLR_GM_PASSWORD ?? "",
    optionsJson: process.env.FOUNDRY_OPTIONS_JSON ?? "",
    foundryService: process.env.FOUNDRY_SERVICE ?? "",
    memorySecret: process.env.NOODLR_MEMORY_SECRET ?? "",
    ttsAutoRead: /^(true|1|yes|on)$/i.test(process.env.NOODLR_TTS_AUTOREAD ?? "")
      ? true
      : /^(false|0|no|off)$/i.test(process.env.NOODLR_TTS_AUTOREAD ?? "")
        ? false
        : undefined,
  };
}

/**
 * Foundry's unauthenticated `GET /api/status`: `{active, version, world, system, systemVersion, users,
 * uptime}`, with `active: false` and nothing else while no world is running. Null when unreachable.
 */
export async function worldStatus(base, timeoutMs = 10_000) {
  try {
    const res = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/**
 * Chromium's new headless mode on the GPU. Foundry's canvas needs WebGL2; measured on an Intel Arc
 * (Mesa), this renders at 60 fps for about half a core, where Chromium's default headless shell
 * (SwiftShader) and Firefox (no WebGL headless, llvmpipe under xvfb-run) take eight to nine cores.
 * The user running it needs read/write on the GPU's render device (group `render`).
 */
export function launchBrowser() {
  return chromium.launch({
    headless: true,
    channel: "chromium",
    args: ["--enable-gpu", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl"],
  });
}

/**
 * Nobody watches the bot's canvas, so render as little as Foundry allows. These are Foundry's own
 * per-browser settings (scope "client", kept in localStorage as JSON strings) written before the game
 * loads: `core.maxFPS` (10–60, default 60) caps the canvas ticker, `core.performanceMode` 0 is Low.
 * `noCanvas` switches the canvas off entirely (`core.noCanvas`), which loses whatever needs it.
 */
export async function applyRenderBudget(context, { maxFps, performanceMode, noCanvas, stillUi } = {}) {
  const items = {};
  if (maxFps) items["core.maxFPS"] = String(Math.max(10, maxFps));
  if (performanceMode !== undefined) items["core.performanceMode"] = String(performanceMode);
  if (noCanvas) items["core.noCanvas"] = "true";
  if (Object.keys(items).length) {
    await context.addInitScript((pairs) => {
      for (const [k, v] of Object.entries(pairs)) localStorage.setItem(k, v);
    }, items);
  }
  // CSS animations keep the browser compositing at full frame rate whatever the canvas does (a
  // paused world's spinning "Game Paused" banner is one); nobody sees this page, so stop them all.
  if (stillUi) {
    await context.addInitScript(() => {
      const css = "*,*::before,*::after{animation:none!important;transition:none!important}";
      const add = () => {
        const style = document.createElement("style");
        style.textContent = css;
        document.head.append(style);
      };
      if (document.head) add();
      else document.addEventListener("DOMContentLoaded", add, { once: true });
    });
  }
}

/**
 * Tell noodlr this browser is the hosted bot (`noodlr.hostedBot`), and give it the noodlr settings
 * a GM normally enters in their own browser, because each session starts with a fresh one: the
 * noodlr-memory secret (stored per browser on purpose, so it never reaches players) and whether to
 * read replies aloud. Foundry keeps client settings in localStorage as JSON, keyed `noodlr.<key>`.
 * The measurement never calls this, so it can never take charge of the table.
 */
export async function applyBotIdentity(context, { memorySecret, ttsAutoRead } = {}) {
  const items = { "noodlr.hostedBot": "1" };
  if (memorySecret) items["noodlr.rag.secret"] = JSON.stringify(memorySecret);
  if (ttsAutoRead !== undefined) items["noodlr.tts.autoRead"] = JSON.stringify(ttsAutoRead);
  await context.addInitScript((pairs) => {
    for (const [k, v] of Object.entries(pairs)) localStorage.setItem(k, v);
  }, items);
}

/**
 * Below Foundry's floor: `core.maxFPS` cannot go under 10, but the setting only sets PIXI's ticker
 * caps, so set those directly once the game is up, and again after every canvas draw. `minFPS` goes
 * first because PIXI will not let `maxFPS` fall below it.
 */
export async function capFrameRate(page, fps) {
  if (!fps || fps >= 10) return;
  await page.evaluate((fps) => {
    const apply = () => {
      for (const t of [globalThis.canvas?.app?.ticker, PIXI.Ticker.shared, PIXI.Ticker.system]) {
        if (!t) continue;
        t.minFPS = fps;
        t.maxFPS = fps;
      }
    };
    apply();
    Hooks.on("canvasReady", apply);
  }, fps);
}

export class LoginError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "LoginError";
    this.status = status;
  }

  /** The credentials or the user are wrong: retrying soon will not help. */
  get refused() {
    return this.status === 401 || this.status === 403;
  }
}

/**
 * Log in from Foundry's join page, as its own form does. Foundry refuses any POST that is not
 * same-origin (`Sec-Fetch-Site`, else `Origin`) with a 400, so a request from outside a page fails.
 */
export async function login(page, { base, userId, password }) {
  await page.goto(`${base}/join`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const res = await page.evaluate(
    async ({ url, userId, password }) => {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "join", userId, password }),
      });
      return { status: r.status, body: await r.text() };
    },
    { url: `${base}/join`, userId, password },
  );
  let parsed = {};
  try {
    parsed = JSON.parse(res.body);
  } catch {
    // A refused login is answered in plain text.
  }
  if (res.status !== 200 || parsed.status !== "success") {
    const why = String(parsed.message ?? res.body)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    throw new LoginError(`login failed (HTTP ${res.status}${why ? `: ${why}` : ""})`, res.status);
  }
}

/** Open the game after `login` and wait until Foundry reports it ready. */
export async function enterGame(page, base, timeoutMs = 180_000) {
  await page.goto(`${base}/game`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForFunction(() => globalThis.game?.ready === true, null, { timeout: timeoutMs });
}

/** `promise`, or `fallback` once `ms` have passed. */
export function within(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
