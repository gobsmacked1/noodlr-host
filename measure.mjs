#!/usr/bin/env node
// Read-only measurement for the headless GM (noodlr AGENTS.md, READ FIRST item 5, step 6).
//
// Logs the bot user into the running world in a headless browser, reports what that client can see
// and do, samples what it costs, and closes. It never unpauses, moves, writes a setting or calls a
// verb: while a human GM is online the bot is not the primary GM, so noodlr on it stays passive.
//
//   node measure.mjs                       # Chromium on the GPU; credentials from .env beside this script
//   node measure.mjs --env-file ./gm.env --seconds 90 --no-canvas
//
// The GPU needs read/write on /dev/dri/renderD128 (the service user in group `render`).
//
// The env file holds FOUNDRY_URL (with its route prefix, e.g. https://host/vtt),
// NOODLR_GM_USER_ID (the user's id, not its name) and NOODLR_GM_PASSWORD. Keep it mode 600, owned by
// the service user, as noodlr-memory's .env is.
// Process cost is read from /proc, so it is reported on Linux only.

import { chromium } from "playwright";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const envFile = value("env-file", fileURLToPath(new URL(".env", import.meta.url)));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const base = String(value("url", process.env.FOUNDRY_URL ?? "")).replace(/\/+$/, "");
const userId = process.env.NOODLR_GM_USER_ID ?? "";
const password = process.env.NOODLR_GM_PASSWORD ?? "";
const seconds = Math.max(10, Number(value("seconds", 60)) || 60);
const noCanvas = flag("no-canvas");

if (!base || !userId) {
  console.error(`FOUNDRY_URL and NOODLR_GM_USER_ID are required (env file: ${envFile}).`);
  process.exit(2);
}

const out = [];
const line = (k, v) => out.push(`${k.padEnd(26)} ${v}`);

/** CPU ticks and resident memory of this process's descendants (the browser), from /proc. */
function descendantsCost() {
  if (process.platform !== "linux") return null;
  const procs = new Map();
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      procs.set(Number(pid), {
        ppid: Number(f[1]),
        ticks: Number(f[11]) + Number(f[12]),
        rssKb: rss ? Number(rss[1]) : 0,
      });
    } catch {
      // A process that exited mid-scan.
    }
  }
  const mine = new Set([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, p] of procs) {
      if (!mine.has(pid) && mine.has(p.ppid)) {
        mine.add(pid);
        grew = true;
      }
    }
  }
  mine.delete(process.pid);
  let ticks = 0;
  let rssKb = 0;
  for (const pid of mine) {
    ticks += procs.get(pid).ticks;
    rssKb += procs.get(pid).rssKb;
  }
  return { count: mine.size, ticks, rssKb };
}

const status = await fetch(`${base}/api/status`)
  .then((r) => r.json())
  .catch((err) => {
    console.log(`${"world".padEnd(26)} UNREACHABLE at ${base} (${err.cause?.code ?? err.message})`);
    process.exit(1);
  });
line("world", status.active ? `${status.world} (${status.system} ${status.systemVersion}), Foundry ${status.version}` : "NOT RUNNING");
if (!status.active) {
  console.log(out.join("\n"));
  process.exit(1);
}

const started = Date.now();
// Foundry's canvas needs WebGL2. Measured on DEMIURGE (Intel Arc, Mesa): Chromium's new headless
// mode renders it on the GPU through ANGLE (60 fps, about half a core). Chromium's default headless
// shell (SwiftShader) and Firefox (none headless; llvmpipe under xvfb-run) render in software at
// eight to nine cores, so neither is offered.
const browser = await chromium.launch({
  headless: true,
  channel: "chromium",
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl"],
});
line("browser", `Chromium ${browser.version()}, headless on the GPU`);try {
  // Foundry warns below 1366 × 768, and Playwright's default viewport is 1280 × 720.
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  if (noCanvas) {
    await context.addInitScript(() => localStorage.setItem("core.noCanvas", "true"));
  }
  // Foundry refuses any POST that is not same-origin (Sec-Fetch-Site, else Origin), so log in from the
  // join page itself, as its own form does; a request from outside a page is turned away with a 400.
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (err) => problems.push(`uncaught: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(msg.text());
  });
  await page.goto(`${base}/join`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const join = await page.evaluate(
    async ({ url, userId, password }) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "join", userId, password }),
      });
      return { status: res.status, body: await res.text() };
    },
    { url: `${base}/join`, userId, password },
  );
  let joined = {};
  try {
    joined = JSON.parse(join.body);
  } catch {
    // Foundry answers a refused login with plain text.
  }
  if (join.status !== 200 || joined.status !== "success") {
    const why = (joined.message ?? join.body).replace(/\s+/g, " ").trim().slice(0, 200);
    line("login", `FAILED (HTTP ${join.status}${why ? `: ${why}` : ""})`);
    throw new Error("login failed");
  }
  line("login", "ok");

  await page.goto(`${base}/game`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForFunction(() => globalThis.game?.ready === true, null, { timeout: 180_000 });
  line("time to game ready", `${((Date.now() - started) / 1000).toFixed(1)} s (browser launch included)`);

  const seen = await page.evaluate(() => {
    const R = CONST.USER_ROLES;
    const role = (r) => Object.keys(R).find((k) => R[k] === r);
    const gl = document.createElement("canvas").getContext("webgl2");
    const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
    const noodlr = game.modules.get("noodlr");
    return {
      user: `${game.user.name} [${role(game.user.role)}], isGM ${game.user.isGM}`,
      activeGM: game.users.activeGM?.name ?? "none",
      paused: game.paused,
      scene: game.scenes.active?.name ?? "none",
      canvas: game.settings.get("core", "noCanvas")
        ? "disabled (core.noCanvas)"
        : `ready ${Boolean(canvas?.ready)}, ${canvas?.app?.ticker ? `${Math.round(canvas.app.ticker.FPS)} fps` : "no ticker"}`,
      webgl: gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "webgl2, renderer hidden") : "NO WEBGL2",
      noodlr: noodlr?.active ? `${noodlr.version}, ${noodlr.api?.verbs?.list?.().length ?? "?"} verbs` : "not active",
      lacks: Object.keys(CONST.USER_PERMISSIONS).filter((k) => !game.user.hasPermission(k)),
    };
  });
  line("signed in as", seen.user);
  line("primary GM (activeGM)", seen.activeGM);
  line("paused / active scene", `${seen.paused} / ${seen.scene}`);
  line("canvas", seen.canvas);
  line("WebGL", seen.webgl);
  line("noodlr", seen.noodlr);
  line("permissions lacking", seen.lacks.length ? seen.lacks.join(", ") : "none");

  const first = descendantsCost();
  if (!first) {
    line("cost", "sampling is Linux-only (/proc)");
  } else {
    const hz = 100;
    let peakKb = first.rssKb;
    let prev = first;
    const cpu = [];
    for (let s = 0; s < seconds; s += 5) {
      await new Promise((r) => setTimeout(r, 5_000));
      const now = descendantsCost();
      cpu.push(((now.ticks - prev.ticks) / hz / 5) * 100);
      peakKb = Math.max(peakKb, now.rssKb);
      prev = now;
    }
    const avg = cpu.reduce((a, b) => a + b, 0) / cpu.length;
    line("browser processes", String(prev.count));
    line(`CPU over ${seconds} s`, `avg ${avg.toFixed(1)} %, max ${Math.max(...cpu).toFixed(1)} % (of one core)`);
    line("memory (RSS, summed)", `now ${(prev.rssKb / 1024).toFixed(0)} MB, peak ${(peakKb / 1024).toFixed(0)} MB`);
  }
  line("primary GM at the end", await page.evaluate(() => game.users.activeGM?.name ?? "none"));
  line("console errors", String(problems.length));
  for (const p of problems.slice(0, 8)) out.push(`  - ${p.replace(/\s+/g, " ").slice(0, 220)}`);
} catch (err) {
  if (err?.message !== "login failed") line("error", err?.message ?? String(err));
  process.exitCode = 1;
} finally {
  await browser.close();
  console.log(out.join("\n"));
}
