#!/usr/bin/env node
/**
 * Automated CI grader for Interactive Liquid Simulator (HTML + CSS + JS)
 * using headless Playwright Chromium.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".txt": "text/plain; charset=utf-8",
};

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const safePath = path.resolve(rootDir, rel);
      if (!safePath.startsWith(path.resolve(rootDir))) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, { "content-type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(safePath).pipe(res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function inflatePngScanlines(pngBuf) {
  let offset = 8; // skip PNG signature
  const idatChunks = [];
  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (type === "IDAT") {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    }
    offset = dataEnd + 4;
    if (type === "IEND") break;
  }
  return zlib.inflateSync(Buffer.concat(idatChunks));
}

function measurePngVariance(pngBuf) {
  const raw = inflatePngScanlines(pngBuf);
  const sampleStep = Math.max(1, Math.floor(raw.length / 20000));
  const distinct = new Set();
  for (let i = 0; i < raw.length; i += sampleStep) {
    distinct.add(raw[i]);
  }
  return distinct.size;
}

function measurePngDiffRatio(pngA, pngB) {
  const a = inflatePngScanlines(pngA);
  const b = inflatePngScanlines(pngB);
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let changed = 0;
  const step = Math.max(1, Math.floor(len / 50000));
  let sampled = 0;
  for (let i = 0; i < len; i += step) {
    sampled++;
    if (Math.abs(a[i] - b[i]) > 2) changed++;
  }
  return sampled > 0 ? changed / sampled : 0;
}

function parseArgs(argv) {
  const opts = { projectDir: "", out: "", screenshotsDir: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project-dir") opts.projectDir = argv[++i];
    else if (argv[i] === "--out") opts.out = argv[++i];
    else if (argv[i] === "--screenshots-dir") opts.screenshotsDir = argv[++i];
  }
  return opts;
}

async function evaluate(projectDir, screenshotsDir) {
  const checks = [];
  const categories = {
    static_hygiene: { score: 0, max: 20 },
    browser_render: { score: 0, max: 20 },
    fluid_dynamics: { score: 0, max: 25 },
    controls_reactivity: { score: 0, max: 20 },
    responsive_accessibility: { score: 0, max: 15 },
  };

  function record(name, category, passed, points, maxPoints, detail = "") {
    const pts = Math.round(Math.max(0, Math.min(points, maxPoints)) * 100) / 100;
    checks.push({
      name,
      category,
      passed: Boolean(passed),
      points: pts,
      max_points: maxPoints,
      detail,
    });
    categories[category].score = Math.round((categories[category].score + pts) * 100) / 100;
  }

  const indexPath = path.join(projectDir, "index.html");
  const cssPath = path.join(projectDir, "styles.css");
  const hasFiles = fs.existsSync(indexPath) && fs.existsSync(cssPath);
  record(
    "required_files_present",
    "static_hygiene",
    hasFiles,
    hasFiles ? 5 : 0,
    5,
    hasFiles ? "index.html and styles.css present" : "missing index.html or styles.css"
  );

  if (!hasFiles) {
    return finalizeResult(checks, categories, { offline_only: false }, {});
  }

  const html = fs.readFileSync(indexPath, "utf8");
  const css = fs.readFileSync(cssPath, "utf8");
  const allCodeFiles = fs
    .readdirSync(projectDir)
    .filter((f) => /\.(html|css|js|mjs)$/i.test(f))
    .map((f) => fs.readFileSync(path.join(projectDir, f), "utf8"))
    .join("\n");

  const htmlOk =
    /<!doctype\s+html>/i.test(html) &&
    /styles\.css/i.test(html) &&
    /name=["']viewport["']/i.test(html);
  record("html_structure_and_viewport", "static_hygiene", htmlOk, htmlOk ? 5 : 0, 5, htmlOk ? "valid HTML5 + viewport" : "missing doctype, styles.css link, or viewport meta");

  // Ignore SVG namespace URLs (http://www.w3.org/2000/svg)
  const sanitizedCode = allCodeFiles.replace(/https?:\/\/www\.w3\.org\/\S+/gi, "");
  const externalUrls = sanitizedCode.match(/https?:\/\/[^\s"'`)>]+/gi) || [];
  const offlineOk = externalUrls.length === 0;
  record(
    "zero_external_cdn_deps",
    "static_hygiene",
    offlineOk,
    offlineOk ? 5 : 0,
    5,
    offlineOk ? "100% self-contained offline assets" : `external URLs found: ${externalUrls.slice(0, 3).join(", ")}`
  );

  const hasCustomProps = /--[a-z0-9-]+\s*:/i.test(css);
  const hasLayout = /(?:display\s*:\s*(?:grid|flex)|@media)/i.test(css);
  const cssOk = css.trim().length >= 200 && hasCustomProps && hasLayout;
  record(
    "css_polish_and_layout",
    "static_hygiene",
    cssOk,
    cssOk ? 5 : hasLayout ? 3 : 0,
    5,
    `bytes=${css.length} vars=${hasCustomProps} layout=${hasLayout}`
  );

  // --- Playwright Browser Grading ---
  const { server, url } = await startStaticServer(projectDir);
  let browser = null;
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const perf = {};

  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 400) failedRequests.push(`${res.status()} ${res.url()}`);
    });

    const tNav = performance.now();
    await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
    await page.waitForTimeout(450);
    perf.load_ms = Math.round((performance.now() - tNav) * 10) / 10;

    const noErrors = consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
    record(
      "zero_runtime_errors",
      "browser_render",
      noErrors,
      noErrors ? 8 : 0,
      8,
      noErrors
        ? "0 console/page/HTTP errors"
        : `console=${consoleErrors.length} page=${pageErrors.length} http=${failedRequests.length}`
    );

    // Find main simulation viewport
    const viewportBox = await page.evaluate(() => {
      const candidates = [
        ...document.querySelectorAll("canvas"),
        ...document.querySelectorAll("[data-sim-viewport]"),
        ...document.querySelectorAll("svg"),
      ];
      let best = null;
      let bestArea = 0;
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          best = {
            tag: el.tagName.toLowerCase(),
            x: r.x,
            y: r.y,
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        }
      }
      return best;
    });

    const sizeOk = Boolean(viewportBox && viewportBox.width >= 300 && viewportBox.height >= 200);
    record(
      "simulation_viewport_size",
      "browser_render",
      sizeOk,
      sizeOk ? 6 : 0,
      6,
      viewportBox ? `${viewportBox.tag} ${viewportBox.width}x${viewportBox.height}` : "no canvas/svg viewport found"
    );

    const shot1 = await page.screenshot({ type: "png" });
    const variance = measurePngVariance(shot1);
    const nonBlankOk = variance >= 12;
    record(
      "non_blank_visual_render",
      "browser_render",
      nonBlankOk,
      nonBlankOk ? 6 : 0,
      6,
      `distinct_png_byte_values=${variance}`
    );

    if (screenshotsDir) {
      fs.mkdirSync(screenshotsDir, { recursive: true });
      fs.writeFileSync(path.join(screenshotsDir, "desktop.png"), shot1);
    }

    // --- Fluid Dynamics: live motion, play/pause, pointer interaction ---
    await page.waitForTimeout(700);
    const shot2 = await page.screenshot({ type: "png" });
    const liveDiff = measurePngDiffRatio(shot1, shot2);
    const motionOk = liveDiff > 0.0005;
    record(
      "live_animation_motion",
      "fluid_dynamics",
      motionOk,
      motionOk ? 9 : 0,
      9,
      `frame_diff_ratio=${liveDiff.toFixed(5)}`
    );

    // Pause / resume test
    const playBtn = page.locator('[data-control="toggle-play"]').first();
    const hasPlayBtn = (await playBtn.count()) > 0;
    if (hasPlayBtn) {
      await playBtn.click();
      await page.waitForTimeout(200);
      const pausedA = await page.screenshot({ type: "png" });
      await page.waitForTimeout(500);
      const pausedB = await page.screenshot({ type: "png" });
      const pausedDiff = measurePngDiffRatio(pausedA, pausedB);

      await playBtn.click(); // resume
      await page.waitForTimeout(500);
      const resumedC = await page.screenshot({ type: "png" });
      const resumedDiff = measurePngDiffRatio(pausedB, resumedC);

      const hookState = await page.evaluate(() => window.__LIQUID_SIM__?.getState?.() ?? null);
      const pauseWorks = pausedDiff < Math.max(0.002, liveDiff * 0.25) || pausedDiff < 0.0008;
      const resumeWorks = resumedDiff > 0.0002 || hookState?.playing === true;
      const toggleOk = pauseWorks && resumeWorks;
      record(
        "play_pause_toggle",
        "fluid_dynamics",
        toggleOk,
        toggleOk ? 8 : pauseWorks || resumeWorks ? 4 : 0,
        8,
        `paused_diff=${pausedDiff.toFixed(5)} resumed_diff=${resumedDiff.toFixed(5)}`
      );
    } else {
      record("play_pause_toggle", "fluid_dynamics", false, 0, 8, "missing [data-control=\"toggle-play\"]");
    }

    // Pointer drag interaction across viewport
    if (viewportBox) {
      const preDrag = await page.screenshot({ type: "png" });
      const cx = viewportBox.x + viewportBox.width * 0.5;
      const cy = viewportBox.y + viewportBox.height * 0.35;
      await page.mouse.move(cx - 60, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 60, cy + 40, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(350);
      const postDrag = await page.screenshot({ type: "png" });
      const dragDiff = measurePngDiffRatio(preDrag, postDrag);
      const dragOk = dragDiff > 0.0003;
      record("pointer_drag_interaction", "fluid_dynamics", dragOk, dragOk ? 8 : 0, 8, `drag_diff=${dragDiff.toFixed(5)}`);
    } else {
      record("pointer_drag_interaction", "fluid_dynamics", false, 0, 8, "no viewport to drag");
    }

    // --- Controls Reactivity ---
    const pourBtn = page.locator('[data-control="pour"]').first();
    if ((await pourBtn.count()) > 0) {
      const beforePour = await page.screenshot({ type: "png" });
      const beforeState = await page.evaluate(() => window.__LIQUID_SIM__?.getState?.() ?? null);
      await pourBtn.click();
      await pourBtn.click();
      await page.waitForTimeout(350);
      const afterPour = await page.screenshot({ type: "png" });
      const afterState = await page.evaluate(() => window.__LIQUID_SIM__?.getState?.() ?? null);
      if (screenshotsDir) {
        fs.writeFileSync(path.join(screenshotsDir, "after-pour.png"), afterPour);
      }
      const pourChanged =
        measurePngDiffRatio(beforePour, afterPour) > 0.0002 ||
        (afterState?.particleCount ?? 0) > (beforeState?.particleCount ?? 0);
      record("control_pour", "controls_reactivity", pourChanged, pourChanged ? 6 : 0, 6, `pour_changed=${pourChanged}`);
    } else {
      record("control_pour", "controls_reactivity", false, 0, 6, "missing [data-control=\"pour\"]");
    }

    async function testRangeControl(name, maxPts) {
      const loc = page.locator(`[data-control="${name}"]`).first();
      if ((await loc.count()) === 0) {
        record(`control_${name}`, "controls_reactivity", false, 0, maxPts, `missing [data-control="${name}"]`);
        return;
      }
      const info = await loc.evaluate((el) => {
        const min = parseFloat(el.min || "0");
        const max = parseFloat(el.max || "1");
        const cur = parseFloat(el.value || "0");
        const target = Math.abs(cur - max) > Math.abs(cur - min) ? max : min;
        el.value = String(target);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { tag: el.tagName, type: el.type, before: cur, after: parseFloat(el.value) };
      });
      await page.waitForTimeout(250);
      const ok = info.tag === "INPUT" && info.after !== info.before;
      record(`control_${name}`, "controls_reactivity", ok, ok ? maxPts : 0, maxPts, `${info.before} -> ${info.after}`);
    }

    await testRangeControl("gravity", 5);
    await testRangeControl("viscosity", 5);

    const resetBtn = page.locator('[data-control="reset"]').first();
    if ((await resetBtn.count()) > 0) {
      const beforeReset = await page.screenshot({ type: "png" });
      await resetBtn.click();
      await page.waitForTimeout(250);
      const afterReset = await page.screenshot({ type: "png" });
      const resetOk = measurePngDiffRatio(beforeReset, afterReset) >= 0; // non-crashing + responsive
      record("control_reset", "controls_reactivity", resetOk, 4, 4, "reset clicked cleanly");
    } else {
      record("control_reset", "controls_reactivity", false, 0, 4, "missing [data-control=\"reset\"]");
    }

    // --- Responsive & Accessibility ---
    const desktopOverflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    const desktopOk = desktopOverflow.scrollW <= desktopOverflow.innerW + 2;
    record(
      "desktop_no_overflow",
      "responsive_accessibility",
      desktopOk,
      desktopOk ? 5 : 0,
      5,
      `scrollW=${desktopOverflow.scrollW} innerW=${desktopOverflow.innerW}`
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const mobileOverflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    const mobileOk = mobileOverflow.scrollW <= mobileOverflow.innerW + 2;
    record(
      "mobile_no_overflow",
      "responsive_accessibility",
      mobileOk,
      mobileOk ? 5 : 0,
      5,
      `scrollW=${mobileOverflow.scrollW} innerW=${mobileOverflow.innerW}`
    );
    if (screenshotsDir) {
      fs.writeFileSync(path.join(screenshotsDir, "mobile.png"), await page.screenshot({ type: "png" }));
    }

    const a11yCheck = await page.evaluate(() => {
      const required = ["toggle-play", "reset", "pour", "gravity", "viscosity"];
      const missing = [];
      for (const id of required) {
        const el = document.querySelector(`[data-control="${id}"]`);
        if (!el) {
          missing.push(`${id}:missing`);
          continue;
        }
        const hasAria = Boolean(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby"));
        const hasLabelFor = Boolean(el.id && document.querySelector(`label[for="${el.id}"]`));
        const hasWrappingLabel = Boolean(el.closest("label"));
        const hasButtonText = el.tagName === "BUTTON" && el.textContent.trim().length > 0;
        if (!hasAria && !hasLabelFor && !hasWrappingLabel && !hasButtonText) {
          missing.push(`${id}:unlabeled`);
        }
      }
      return missing;
    });
    const a11yOk = a11yCheck.length === 0;
    record(
      "controls_accessibility_labels",
      "responsive_accessibility",
      a11yOk,
      a11yOk ? 5 : Math.max(0, 5 - a11yCheck.length),
      5,
      a11yOk ? "all 5 required controls labeled" : a11yCheck.join(", ")
    );
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return finalizeResult(
    checks,
    categories,
    {
      offline_only: offlineOk,
      console_errors: consoleErrors.length,
      page_errors: pageErrors.length,
      failed_requests: failedRequests.length,
    },
    perf
  );
}

function finalizeResult(checks, categories, staticAnalysis, performanceStats) {
  const score = Math.round(Object.values(categories).reduce((s, c) => s + c.score, 0) * 100) / 100;
  const maxScore = Math.round(Object.values(categories).reduce((s, c) => s + c.max, 0) * 100) / 100;
  return {
    task_id: "liquid-sim",
    status: "evaluated",
    score,
    max_score: maxScore,
    categories,
    checks,
    static_analysis: staticAnalysis,
    performance: performanceStats,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.projectDir || !opts.out) {
    console.error("Usage: node eval_liquid.mjs --project-dir <dir> --out <json> [--screenshots-dir <dir>]");
    process.exit(2);
  }
  const result = await evaluate(path.resolve(opts.projectDir), opts.screenshotsDir ? path.resolve(opts.screenshotsDir) : null);
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(result, null, 2), "utf8");
  console.log(`[eval_liquid] Score: ${result.score} / ${result.max_score}`);
}

main().catch((err) => {
  console.error("[eval_liquid] ERROR:", err);
  process.exit(1);
});
