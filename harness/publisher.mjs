/**
 * Publishes an evaluated/collected benchmark run onto an isolated orphan git branch
 * (`agent/<slug>`) containing ONLY benchmark.yaml, REPORT.md, projects/*, and the
 * minimal CI evaluation workflow caller.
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
    branches:
      - "agent/**"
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
  return raw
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
  const repeats = report.benchmark?.repeats ?? 1;
  const order = report.benchmark?.execution_order || "sequential";
  const tok = report.summary?.tokens || {};
  const billable = tok.billable_non_cached_tokens ?? ((tok.uncached_prompt_tokens || 0) + (tok.completion_tokens || 0));
  const cachePct = tok.cache_hit_pct ?? 0;
  const costUsd = typeof tok.est_cost_usd === "number" ? `$${tok.est_cost_usd.toFixed(4)}` : "—";

  lines.push(`# Benchmark Report: ${report.agent.name} (${report.agent.model.primary} @ ${effort})`);
  lines.push("");
  lines.push(`- **Benchmark ID**: \`${report.benchmark.id}\``);
  lines.push(`- **Branch**: \`${report.benchmark.branch || "unassigned"}\``);
  lines.push(`- **Provider**: \`${provider}\``);
  lines.push(`- **Effort**: \`${effort}\` (proxy enforced: \`${Boolean(report.agent?.model?.effort_enforced_by_proxy)}\`)`);
  lines.push(`- **Repeats / Order**: \`${repeats}x\` (\`${order}\`)`);
  lines.push(`- **Agent Version**: \`${report.agent.version}\``);
  lines.push(`- **Telemetry Source**: \`${report.agent.telemetry_source}\``);
  lines.push(`- **Started**: ${report.benchmark.started_at}`);
  lines.push(`- **Duration**: ${report.benchmark.duration_s}s`);
  lines.push(`- **Overall CI Score**: ${report.summary.overall_score ?? "Pending CI"} / ${report.summary.max_possible_score}`);
  lines.push("");
  lines.push("## Summary Metrics");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Tasks Completed | ${report.summary.tasks_completed} / ${report.summary.tasks_total} |`);
  lines.push(`| Median Wall Time (Sum) | ${report.summary.timing.total_wall_s}s (per-task IQR: ${report.summary.timing.wall_s_stats?.iqr ?? "—"}s) |`);
  lines.push(`| Total API Wait Time | ${report.summary.timing.total_api_wait_s}s |`);
  lines.push(`| Non-Cached + Output Tokens | ${billable.toLocaleString("en-US")} |`);
  lines.push(`| Total Tokens (Cache Hit %) | ${(tok.total_tokens || 0).toLocaleString("en-US")} (${cachePct}%) |`);
  lines.push(`| Estimated Cost (USD) | ${costUsd} |`);
  lines.push(`| Tool Calls (Succeeded / Executed) | ${report.summary.tool_calls.succeeded} / ${report.summary.tool_calls.executed} (emitted: ${report.summary.tool_calls.emitted}) |`);
  lines.push(`| Generated Files / Code Lines | ${report.summary.artifacts.total_files} files / ${report.summary.artifacts.total_code_lines} LOC |`);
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
    const tBill = t.tokens.billable_non_cached_tokens ?? ((t.tokens.uncached_prompt_tokens || 0) + (t.tokens.completion_tokens || 0));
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

export function publishRunBranch({ repoDir, runDir, branchName, push = false }) {
  const absRepo = path.resolve(repoDir);
  const absRun = path.resolve(runDir);
  const yamlFile = path.join(absRun, "benchmark.yaml");
  if (!fs.existsSync(yamlFile)) {
    throw new Error(`benchmark.yaml not found in ${absRun}`);
  }

  const report = parseYaml(fs.readFileSync(yamlFile, "utf8"));
  const resolvedBranch =
    branchName ||
    report.benchmark?.branch ||
    `agent/${sanitizeBranchSlug(`${report.agent.name}--${report.agent.model.primary}--${report.agent.model.effort || "medium"}`)}`;

  if (!resolvedBranch.startsWith("agent/")) {
    throw new Error(`Submission branch must start with "agent/", got "${resolvedBranch}"`);
  }

  report.benchmark.branch = resolvedBranch;

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-stage-"));
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-wt-"));

  try {
    // 1. Assemble clean submission tree in stageDir
    copyDirRecursive(path.join(absRun, "projects"), path.join(stageDir, "projects"));
    fs.mkdirSync(path.join(stageDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(stageDir, ".github", "workflows", "evaluate.yml"),
      EVALUATE_WORKFLOW_YML,
      "utf8"
    );

    // Run security audit first to embed audit record into benchmark.yaml, then re-verify hashes
    const preAudit = auditSubmission({
      dir: stageDir,
      yamlPath: yamlFile,
      verifyHashes: false,
      strictLayout: true,
    });
    if (!preAudit.passed) {
      throw new Error(
        `Security audit failed before staging:\n${JSON.stringify(preAudit, null, 2)}`
      );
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
      throw new Error(
        `Final security/hash audit failed:\n${JSON.stringify(finalAudit, null, 2)}`
      );
    }

    // 2. Create orphan commit in isolated git worktree (never touching main working directory)
    runGit(absRepo, ["worktree", "add", "--detach", worktreeDir]);
    runGit(worktreeDir, ["checkout", "--orphan", resolvedBranch]);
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
    runGit(worktreeDir, [
      "commit",
      "-m",
      `bench(${report.agent.name}): add ${report.agent.model.primary} results`,
    ]);

    // Update local branch pointer forcefully if replacing previous run for same branch slug
    const sha = runGit(worktreeDir, ["rev-parse", "HEAD"]).stdout.trim();
    runGit(absRepo, ["branch", "-f", resolvedBranch, sha]);

    if (push) {
      runGit(absRepo, ["fetch", "origin", resolvedBranch], true);
      runGit(absRepo, ["push", "-u", "origin", resolvedBranch, "--force-with-lease"]);
    }

    return { branch: resolvedBranch, commit: sha, pushed: push, audit: finalAudit };
  } finally {
    runGit(absRepo, ["worktree", "remove", "--force", worktreeDir], true);
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}
