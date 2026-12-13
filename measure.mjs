#!/usr/bin/env node
// Read-only measurement for the headless GM (noodlr AGENTS.md, READ FIRST item 5, step 6).
//
// Logs the bot user into the running world the same way the service does, reports what that client
// can see and do, samples what it costs, and closes. It never unpauses, moves, writes a setting or
// calls a verb. If no human GM is online the bot becomes primary GM for the run, as the service would.
//
//   node measure.mjs                       # credentials from .env beside this script
//   node measure.mjs --env-file ./gm.env --url https://host/vtt --seconds 90 --no-canvas
//
// Run it while the service is stopped, or the two sessions measure each other.
// Process cost is read from /proc, so it is reported on Linux only.

import { readdirSync, readFileSync } from "node:fs";
import {
  LoginError,
  applyRenderBudget,
  capFrameRate,
  VIEWPORT,
  enterGame,
  launchBrowser,
  loadConfig,
  login,
  worldStatus,
} from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const config = loadConfig(value("env-file", undefined));
config.base = String(value("url", config.base)).replace(/\/+$/, "");
const seconds = Math.max(10, Number(value("seconds", 60)) || 60);
const noCanvas = flag("no-canvas");
const maxFps = Number(value("max-fps", 0)) || undefined;
const performanceMode = value("performance", undefined);

if (!config.base || !config.userId) {
  console.error(`FOUNDRY_URL and NOODLR_GM_USER_ID are required (env file: ${config.envFile}).`);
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
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      procs.set(Number(pid), {
        ppid: Number(f[1]),
        ticks: Number(f[11]) + Number(f[12]),
        rssKb: rss ? Number(rss[1]) : 0,
        kind: /--type=([\w-]+)/.exec(cmd)?.[1] ?? "browser",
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
  const byKind = {};
  for (const pid of mine) {
    const p = procs.get(pid);
    ticks += p.ticks;
    rssKb += p.rssKb;
    byKind[p.kind] = (byKind[p.kind] ?? 0) + p.ticks;
  }
  return { count: mine.size, ticks, rssKb, byKind };
}

/** Self time per script source from a V8 CPU profile, largest first, as [label, ms]. */
function profileBySource(profile, base) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const totals = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const node = byId.get(profile.samples[i]);
    const url = node?.callFrame?.url ?? "";
    const fn = node?.callFrame?.functionName ?? "";
    const label = url
      ? url.replace(base, "").replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "")
      : fn.startsWith("(") ? fn : "(native)";
    totals.set(label, (totals.get(label) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
  }
  return [...totals].sort((a, b) => b[1] - a[1]);
}

const status = await worldStatus(config.base);
if (!status) {
  line("world", `UNREACHABLE at ${config.base}`);
} else {
  line(
    "world",
    status.active
      ? `${status.world} (${status.system} ${status.systemVersion}), Foundry ${status.version}`
      : "NOT RUNNING",
  );
}
if (!status?.active) {
  console.log(out.join("\n"));
  process.exit(1);
}

const started = Date.now();
const browser = await launchBrowser();
line("browser", `Chromium ${browser.version()}, headless on the GPU`);
try {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    reducedMotion: flag("reduced-motion") ? "reduce" : "no-preference",
  });
  await applyRenderBudget(context, { maxFps, performanceMode, noCanvas, stillUi: flag("still-ui") });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (err) => problems.push(`uncaught: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource")) {
      problems.push(msg.text());
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400) problems.push(`HTTP ${res.status()} ${res.url()}`);
  });

  await login(page, config);
  line("login", "ok");
  await enterGame(page, config.base);
  await capFrameRate(page, maxFps);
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
        : `ready ${Boolean(canvas?.ready)}, ${canvas?.app?.ticker ? `${Math.round(canvas.app.ticker.FPS)} fps` : "no ticker"}` +
          `, maxFPS ${game.settings.get("core", "maxFPS")}, performance mode ${canvas?.performance?.mode}`,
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
    let cdp = null;
    if (flag("profile")) {
      cdp = await context.newCDPSession(page);
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
      await cdp.send("Profiler.start");
    }
    // Two-second samples: the fan reacts to bursts, which a long average hides.
    const cpu = [];
    const bursts = [];
    const kindTotals = {};
    for (let s = 0; s < seconds; s += 2) {
      await new Promise((r) => setTimeout(r, 2_000));
      const now = descendantsCost();
      const pct = ((now.ticks - prev.ticks) / hz / 2) * 100;
      cpu.push(pct);
      const kinds = Object.entries(now.byKind).map(([k, t]) => [k, ((t - (prev.byKind[k] ?? 0)) / hz / 2) * 100]);
      for (const [k, v] of kinds) kindTotals[k] = (kindTotals[k] ?? 0) + v;
      if (pct >= 100) {
        const parts = kinds.filter(([, v]) => v >= 5).sort((a, b) => b[1] - a[1]);
        bursts.push(`t=${s + 2}s ${pct.toFixed(0)} % (${parts.map(([k, v]) => `${k} ${v.toFixed(0)}`).join(", ")})`);
      }
      peakKb = Math.max(peakKb, now.rssKb);
      prev = now;
    }
    const n = cpu.length;
    line(
      "CPU by process type, avg",
      Object.entries(kindTotals)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${(v / n).toFixed(0)} %`)
        .join(", "),
    );
    for (const b of bursts) out.push(`  burst ${b}`);
    if (cdp) {
      const { profile } = await cdp.send("Profiler.stop");
      const top = profileBySource(profile, config.base).slice(0, 12);
      line("page JS self time, top", `over ${seconds} s (ms)`);
      for (const [label, ms] of top) out.push(`  ${ms.toFixed(0).padStart(7)}  ${label}`);
    }
    const avg = cpu.reduce((a, b) => a + b, 0) / cpu.length;
    const sorted = [...cpu].sort((a, b) => a - b);
    const p90 = sorted[Math.floor(sorted.length * 0.9)];
    const over = cpu.filter((c) => c >= 100).length;
    line("browser processes", String(prev.count));
    line(
      `CPU over ${seconds} s`,
      `avg ${avg.toFixed(0)} %, p90 ${p90.toFixed(0)} %, max ${sorted.at(-1).toFixed(0)} % ` +
        `(one core = 100 %); ${over} of ${cpu.length} two-second samples at a full core or more`,
    );
    line("memory (RSS, summed)", `now ${(prev.rssKb / 1024).toFixed(0)} MB, peak ${(peakKb / 1024).toFixed(0)} MB`);
  }
  const end = await page.evaluate(() => ({
    gm: game.users.activeGM?.name ?? "none",
    fps: globalThis.canvas?.app?.ticker ? canvas.app.ticker.FPS.toFixed(1) : "no canvas",
  }));
  line("primary GM at the end", end.gm);
  line("canvas fps at the end", end.fps);
  line("console errors", String(problems.length));
  for (const p of problems.slice(0, 8)) out.push(`  - ${p.replace(/\s+/g, " ").slice(0, 220)}`);
} catch (err) {
  line(err instanceof LoginError ? "login" : "error", err?.message ?? String(err));
  process.exitCode = 1;
} finally {
  await browser.close();
  console.log(out.join("\n"));
}
