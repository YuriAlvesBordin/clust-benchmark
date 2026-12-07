/**
 * Publishes an agent's benchmark run onto a dedicated agent-named orphan branch
 * (`<agent-name>`, e.g., `clust`, `claude-code`, `hermes`) containing ONLY:
 *   - .github/workflows/evaluate.yml
 *   - benchmark.yaml
 *   - REPORT.md
 *   - projects/{ascii-tetris,conway-life,liquid-sim}/**
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { auditSubmission } from "../evaluators/security_guard.mjs";
import { parseYaml, stringifyYaml } from "./yaml.mjs";

const EVALUATE_WORKFLOW_YML = `name: Evaluate Agent Submission

on:
  push:
    branches-ignore:
      - main
      - master
  workflow_dispatch:

permissions:
  contents: read

jobs:
  evaluate:
    uses: YuriAlvesBordin/clust-benchmark/.github/workflows/reusable-evaluate.yml@main
    with:
      branch: \${{ github.ref_name }}
`;

export function sanitizeBranchSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
}

export function buildReportMarkdown(report) {
  const lines = [];
  const effort = report.agent?.model?.effort || "medium";
  const provider = report.agent?.model?.provider || "anthropic";
  const primaryModel = report.agent?.model?.primary || "claude-sonnet-5-5";
  const subModel = report.agent?.model?.subagent_model || null;
  const subEffort = report.agent?.model?.subagent_effort || effort;
  const orch = Boolean(report.agent?.model?.orchestrator_enabled && subModel);
  const repeats = report.benchmark?.repeats ?? 1;
  const order = report.benchmark?.execution_order || "sequential";
  const tok = report.summary?.tokens || {};
  const billable =
    tok.billable_non_cached_tokens ??
    ((tok.uncached_prompt_tokens || 0) + (tok.completion_tokens || 0));
  const cachePct = tok.cache_hit_pct ?? 0;
  const costUsd = typeof tok.est_cost_usd === "number" ? `$${tok.est_cost_usd.toFixed(4)}` : "—";

  const modelHeadline = orch
    ? `${primaryModel} -> ${subModel} @ ${effort}`
    : `${primaryModel} @ ${effort}`;

  lines.push(`# Benchmark Report: ${report.agent.name} (${modelHeadline})`);
  lines.push("");
  lines.push(`- **Benchmark ID**: \`${report.benchmark.id}\``);
  lines.push(`- **Execution Mode**: \`${report.benchmark?.execution_mode || "tui"}\``);
  lines.push(`- **Branch**: \`${report.benchmark.branch || "unassigned"}\``);
  lines.push(`- **Provider**: \`${provider}\``);
  lines.push(`- **Orchestrator Model**: \`${primaryModel}\` (\`effort: ${effort}\`)`);
  if (orch) {
    lines.push(`- **Subagent Model**: \`${subModel}\` (\`effort: ${subEffort}\`)`);
  }
  lines.push(`- **Proxy Effort Enforced**: \`${Boolean(report.agent?.model?.effort_enforced_by_proxy)}\``);
  lines.push(`- **Repeats / Order**: \`${repeats}x\` (\`${order}\`)`);
  lines.push(`- **Agent Version**: \`${report.agent.version}\``);
  lines.push(`- **Telemetry Source**: \`${report.agent.telemetry_source}\``);
  lines.push(`- **Started**: ${report.benchmark.started_at}`);
  lines.push(`- **Duration**: ${report.benchmark.duration_s}s`);
  lines.push(
    `- **Overall CI Score**: ${report.summary.overall_score ?? "Pending CI"} / ${report.summary.max_possible_score}`
  );
  lines.push("");
  lines.push("## Summary Metrics");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Tasks Completed | ${report.summary.tasks_completed} / ${report.summary.tasks_total} |`);
  lines.push(
    `| Median Wall Time (Sum) | ${report.summary.timing.total_wall_s}s (per-task IQR: ${report.summary.timing.wall_s_stats?.iqr ?? "—"}s) |`
  );
  lines.push(`| Total API Wait Time | ${report.summary.timing.total_api_wait_s}s |`);
  if (typeof report.summary.timing.tui_first_render_ms === "number") {
    lines.push(`| TUI First Render (Median) | ${report.summary.timing.tui_first_render_ms} ms |`);
  }
  lines.push(`| Non-Cached + Output Tokens | ${billable.toLocaleString("en-US")} |`);
  lines.push(
    `| Total Tokens (Cache Hit %) | ${(tok.total_tokens || 0).toLocaleString("en-US")} (${cachePct}%) |`
  );
  lines.push(`| Estimated Cost (USD) | ${costUsd} |`);
  lines.push(
    `| Tool Calls (Succeeded / Executed) | ${report.summary.tool_calls.succeeded} / ${report.summary.tool_calls.executed} (emitted: ${report.summary.tool_calls.emitted}) |`
  );
  lines.push(
    `| Generated Files / Code Lines | ${report.summary.artifacts.total_files} files / ${report.summary.artifacts.total_code_lines} LOC |`
  );

  if (Array.isArray(tok.by_model) && tok.by_model.length > 0) {
    lines.push("");
    lines.push("## Usage by Model (Orchestrator vs Subagent)");
    lines.push("");
    lines.push("| Model | Share | Requests | Non-Cached+Out | Cached | Total Tokens | Est. Cost (USD) |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const m of tok.by_model) {
      const mBill = m.billable_non_cached_tokens ?? (m.prompt_tokens - (m.cached_tokens || 0) + m.completion_tokens);
      const mCost = typeof m.est_cost_usd === "number" ? `$${m.est_cost_usd.toFixed(4)}` : "—";
      lines.push(
        `| \`${m.model}\` | ${m.share_pct ?? 0}% | ${m.requests} | ${mBill.toLocaleString("en-US")} | ${(m.cached_tokens || 0).toLocaleString("en-US")} | ${m.total_tokens.toLocaleString("en-US")} | ${mCost} |`
      );
    }
  }

  lines.push("");
  lines.push("## Per-Task Breakdown");
  lines.push("");
  lines.push("| Task | Status | Wall Median (IQR) | Turns | Non-Cached+Out | Total Tokens | Cost (USD) | Code LOC | CI Score |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const t of report.tasks) {
    const scoreStr =
      t.quality_evaluation?.score !== null && t.quality_evaluation?.score !== undefined
        ? `${t.quality_evaluation.score}/${t.quality_evaluation.max_score}`
        : t.quality_evaluation?.status || "pending_ci";
    const tBill =
      t.tokens.billable_non_cached_tokens ??
      ((t.tokens.uncached_prompt_tokens || 0) + (t.tokens.completion_tokens || 0));
    const tIqr = t.statistics?.wall_s?.iqr;
    const wallStr = tIqr !== undefined && tIqr !== null ? `${t.timing.wall_s}s (±${tIqr})` : `${t.timing.wall_s}s`;
    const tCost = typeof t.tokens.est_cost_usd === "number" ? `$${t.tokens.est_cost_usd.toFixed(4)}` : "—";
    lines.push(
      `| \`${t.id}\` | ${t.status} | ${wallStr} | ${t.process.turns ?? "-"} | ${tBill.toLocaleString("en-US")} | ${t.tokens.total_tokens.toLocaleString("en-US")} | ${tCost} | ${t.artifacts.total_code_lines} | ${scoreStr} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

function runGit(repoDir, args, allowFailure = false) {
  const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr || r.stdout}`);
  }
  return r;
}

export function publishRunBranch({ repoDir, runDir, branchName = null, push = false }) {
  const absRepo = path.resolve(repoDir);
  const absRun = path.resolve(runDir);
  const yamlFile = path.join(absRun, "benchmark.yaml");
  if (!fs.existsSync(yamlFile)) {
    throw new Error(`benchmark.yaml not found in ${absRun}`);
  }

  const report = parseYaml(fs.readFileSync(yamlFile, "utf8"));
  const resolvedBranch = sanitizeBranchSlug(branchName || report.benchmark?.branch || report.agent.name);

  if (!resolvedBranch || resolvedBranch === "main" || resolvedBranch === "master") {
    throw new Error(`Invalid submission branch "${resolvedBranch}" (must be the agent name, not main/master)`);
  }

  report.benchmark.branch = resolvedBranch;

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-stage-"));
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-wt-"));
  const tempBranch = `__bench_stage_${Date.now()}`;

  try {
    copyDirRecursive(path.join(absRun, "projects"), path.join(stageDir, "projects"));
    fs.mkdirSync(path.join(stageDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(stageDir, ".github", "workflows", "evaluate.yml"),
      EVALUATE_WORKFLOW_YML,
      "utf8"
    );

    const preAudit = auditSubmission({
      dir: stageDir,
      yamlPath: yamlFile,
      verifyHashes: false,
      strictLayout: true,
    });
    if (!preAudit.passed) {
      throw new Error(`Security audit failed before staging:\n${JSON.stringify(preAudit, null, 2)}`);
    }

    report.security_audit = {
      passed: preAudit.passed,
      checked_at: preAudit.checked_at,
      leaked_agent_source_detected: preAudit.leaked_agent_source_detected,
      secrets_detected: preAudit.secrets_detected,
      forbidden_files: preAudit.forbidden_files,
      hash_mismatches: [],
    };

    const finalYaml = stringifyYaml(
      report,
      "Clust Benchmark Submission Report (validated against schemas/benchmark-report.schema.json)"
    );
    fs.writeFileSync(path.join(stageDir, "benchmark.yaml"), finalYaml, "utf8");
    fs.writeFileSync(path.join(stageDir, "REPORT.md"), buildReportMarkdown(report), "utf8");

    const finalAudit = auditSubmission({
      dir: stageDir,
      yamlPath: path.join(stageDir, "benchmark.yaml"),
      verifyHashes: true,
      strictLayout: true,
    });
    if (!finalAudit.passed) {
      throw new Error(`Final security/hash audit failed:\n${JSON.stringify(finalAudit, null, 2)}`);
    }

    // Use a temporary orphan branch name in the worktree so republishing an existing
    // branch never fails with "a branch named X already exists" or "used by worktree".
    runGit(absRepo, ["worktree", "add", "--detach", worktreeDir]);
    runGit(worktreeDir, ["checkout", "--orphan", tempBranch]);
    runGit(worktreeDir, ["rm", "-rf", "--ignore-unmatch", "."], true);

    for (const ent of fs.readdirSync(worktreeDir)) {
      if (ent === ".git") continue;
      fs.rmSync(path.join(worktreeDir, ent), { recursive: true, force: true });
    }
    copyDirRecursive(stageDir, worktreeDir);

    runGit(worktreeDir, ["add", "-A"]);
    const status = runGit(worktreeDir, ["status", "--porcelain"]).stdout.trim();
    if (!status) {
      throw new Error("Nothing staged in submission branch");
    }
    const subTag = report.agent?.model?.subagent_model ? ` -> ${report.agent.model.subagent_model}` : "";
    runGit(worktreeDir, [
      "commit",
      "-m",
      `bench(${report.agent.name}): ${report.agent.model.primary}${subTag} (${report.agent.model.effort || "medium"})`,
    ]);

    const sha = runGit(worktreeDir, ["rev-parse", "HEAD"]).stdout.trim();
    runGit(absRepo, ["worktree", "remove", "--force", worktreeDir], true);
    runGit(absRepo, ["branch", "-f", resolvedBranch, sha]);
    runGit(absRepo, ["branch", "-D", tempBranch], true);

    if (push) {
      runGit(absRepo, ["fetch", "origin", resolvedBranch], true);
      runGit(absRepo, ["push", "-u", "origin", resolvedBranch, "--force-with-lease"]);
    }

    return { branch: resolvedBranch, commit: sha, pushed: push, audit: finalAudit };
  } finally {
    runGit(absRepo, ["worktree", "remove", "--force", worktreeDir], true);
    runGit(absRepo, ["branch", "-D", tempBranch], true);
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}
