/**
 * Node.js bridge to the cross-platform real PTY TUI driver (harness/pty_runner.py).
 * Handles Windows Python binary discovery (bypassing Microsoft Store aliases) and
 * executes interactive TUI benchmarks over ConPTY / POSIX PTY without headless flags.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PTY_RUNNER_PATH = path.join(HARNESS_DIR, "pty_runner.py");

let cachedPythonBin = undefined;

function testPythonBinary(binPath) {
  if (!binPath) return false;
  if (process.platform === "win32" && /\\WindowsApps\\python/i.test(binPath)) {
    return false;
  }
  const r = spawnSync(binPath, ["-c", "import sys; print(sys.version)"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 8000,
    windowsHide: true,
  });
  return r.status === 0 && /3\.\d+/.test(r.stdout || "");
}

export function resolvePythonExecutable() {
  if (cachedPythonBin !== undefined) return cachedPythonBin;

  const candidates = [];
  if (process.env.CLUST_BENCH_PYTHON) candidates.push(process.env.CLUST_BENCH_PYTHON);
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || "";
    const appData = process.env.APPDATA || "";
    for (const ver of ["Python314", "Python313", "Python312", "Python311", "Python310"]) {
      if (localApp) candidates.push(path.join(localApp, "Programs", "Python", ver, "python.exe"));
    }
    if (appData) {
      const uvPyDir = path.join(appData, "uv", "python");
      if (fs.existsSync(uvPyDir)) {
        for (const ent of fs.readdirSync(uvPyDir, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            const exe = path.join(uvPyDir, ent.name, "python.exe");
            if (fs.existsSync(exe)) candidates.push(exe);
          }
        }
      }
    }
    const whereRes = spawnSync("where.exe", ["python"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (whereRes.status === 0 && whereRes.stdout) {
      for (const ln of whereRes.stdout.split(/\r?\n/)) {
        const p = ln.trim();
        if (p) candidates.push(p);
      }
    }
  } else {
    candidates.push("python3", "python");
  }

  for (const c of candidates) {
    if (testPythonBinary(c)) {
      cachedPythonBin = c;
      return c;
    }
  }
  cachedPythonBin = null;
  return null;
}

export function runAgentInPty({
  cmd,
  args = [],
  cwd,
  env = {},
  timeoutMs = 600000,
  tuiConfig = {},
  runTmp,
}) {
  const pythonBin = resolvePythonExecutable();
  if (!pythonBin) {
    return Promise.reject(
      new Error("Python 3.10+ executable not found for real ConPTY/PTY TUI runner (set CLUST_BENCH_PYTHON).")
    );
  }
  const tmpDir = runTmp || cwd;
  fs.mkdirSync(tmpDir, { recursive: true });
  const runId = crypto.randomBytes(6).toString("hex");
  const specPath = path.join(tmpDir, `pty_spec_${runId}.json`);
  const resultPath = path.join(tmpDir, `pty_result_${runId}.json`);

  const spec = {
    cmd,
    args,
    cwd,
    env,
    cols: tuiConfig.cols ?? 120,
    rows: tuiConfig.rows ?? 40,
    timeout_s: Math.max(1, timeoutMs / 1000),
    prompt_paste: tuiConfig.promptPaste ?? null,
    bracketed_paste: tuiConfig.bracketedPaste ?? true,
    prompt_delay_s: tuiConfig.promptDelayS ?? 1.8,
    auto_trust: tuiConfig.autoTrust ?? true,
    done_file: tuiConfig.doneFile ?? null,
    session_watch: tuiConfig.sessionWatch ?? null,
    idle_seconds: tuiConfig.idleSeconds ?? 25,
    min_runtime_s: tuiConfig.minRuntimeS ?? 8,
    workspace_dir: tuiConfig.workspaceDir ?? cwd,
    exit_sequences: tuiConfig.exitSequences ?? ["\x1b", "/exit\r", "\x03\x03", "\x04"],
    transcript_file: tuiConfig.transcriptFile ?? null,
    proxy_state_file: tuiConfig.proxyStateFile ?? null,
  };
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), "utf8");

  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(pythonBin, [PTY_RUNNER_PATH, "--spec", specPath, "--result", resultPath], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));

    // With a proxy, the runner owns the deadline (it defers it while API requests are in flight).
    const killTimer = tuiConfig.proxyStateFile
      ? null
      : setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }, timeoutMs + 15000);

    child.on("error", (err) => {
      clearTimeout(killTimer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(killTimer);
      const fallbackWallS = Math.round(((performance.now() - t0) / 1000) * 1000) / 1000;
      const rawOut = Buffer.concat(outChunks).toString("utf8");
      const rawErr = Buffer.concat(errChunks).toString("utf8");

      let parsed = null;
      if (fs.existsSync(resultPath)) {
        try {
          parsed = JSON.parse(fs.readFileSync(resultPath, "utf8"));
        } catch {
          parsed = null;
        }
      }
      if (!parsed) {
        const lastLine = rawOut
          .split(/\r?\n/)
          .reverse()
          .find((ln) => ln.trim().startsWith("{"));
        if (lastLine) {
          try {
            parsed = JSON.parse(lastLine.trim());
          } catch {
            parsed = null;
          }
        }
      }

      if (!parsed) {
        resolve({
          exitCode: code ?? -1,
          timedOut: false,
          completed: false,
          completionReason: "runner_error",
          wallS: fallbackWallS,
          firstRenderMs: null,
          ptyBytes: 0,
          stdout: rawOut,
          stderr: rawErr,
        });
        return;
      }

      resolve({
        exitCode: parsed.exit_code ?? (code ?? -1),
        timedOut: Boolean(parsed.timed_out),
        completed: Boolean(parsed.completed),
        completionReason: parsed.completion_reason || "unknown",
        wallS: typeof parsed.wall_s === "number" ? parsed.wall_s : fallbackWallS,
        firstRenderMs: typeof parsed.first_render_ms === "number" ? parsed.first_render_ms : null,
        ptyBytes: typeof parsed.pty_bytes === "number" ? parsed.pty_bytes : 0,
        stdout: parsed.transcript_tail || "",
        stderr: rawErr,
      });
    });
  });
}
