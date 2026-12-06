/**
 * Generates LEADERBOARD.md and leaderboard.yaml by reading `models/<model>/benchmark.yaml`
 * across all agent git branches (or an optional directory of scored YAML files),
 * computing Clust-relative deltas (% slower, % non-cached+output tokens, % USD cost)
 * within each (model, effort) cohort.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseYaml, stringifyYaml } from "./yaml.mjs";

function round(n, digits = 1) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function pctDelta(value, baseValue) {
  if (
    typeof value !== "number" ||
    typeof baseValue !== "number" ||
    !Number.isFinite(value) ||
    !Number.isFinite(baseValue) ||
    baseValue <= 0
  ) {
    return null;
  }
  return round(((value - baseValue) / baseValue) * 100, 1);
}

function formatDelta(delta, positiveWord = "", negativeWord = "") {
  if (delta === null || delta === undefined) return "— (no clust baseline)";
  if (Math.abs(delta) < 0.05) return "0.0%";
  const sign = delta > 0 ? "+" : "";
  const suffix = delta > 0 ? (positiveWord ? " " + positiveWord : "") : (negativeWord ? " " + negativeWord : "");
  return sign + delta.toFixed(1) + "%" + suffix;
}

function collectBranchYamls(repoDir) {
  const entries = [];
  const seenKeys = new Set();

  const r = spawnSync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/", "refs/remotes/origin/"],
    { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  if (r.status !== 0) return entries;

  const refs = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => (a.startsWith("origin/") ? 1 : 0) - (b.startsWith("origin/") ? 1 : 0));

  for (const ref of refs) {
    const branch = ref.startsWith("origin/") ? ref.slice("origin/".length) : ref;
    if (!branch || branch === "main" || branch === "master" || branch === "HEAD" || branch.startsWith("agent/")) {
      continue;
    }

    // Check models/*/benchmark.yaml first
    const ls = spawnSync("git", ["ls-tree", "-r", "--name-only", ref, "models"], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const yamlPaths =
      ls.status === 0 && ls.stdout.trim()
        ? ls.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((p) => /^models\/[^/]+\/benchmark\.yaml$/.test(p))
        : [];

    if (yamlPaths.length > 0) {
      for (const yp of yamlPaths) {
        const modelSlug = yp.split("/")[1];
        const key = `${branch}::${modelSlug}`;
        if (seenKeys.has(key)) continue;
        const show = spawnSync("git", ["show", `${ref}:${yp}`], {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (show.status === 0 && show.stdout.trim()) {
          seenKeys.add(key);
          entries.push({ branch, modelSlug, report: parseYaml(show.stdout) });
        }
      }
    } else {
      const key = `${branch}::root`;
      if (seenKeys.has(key)) continue;
      const show = spawnSync("git", ["show", `${ref}:benchmark.yaml`], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (show.status === 0 && show.stdout.trim()) {
        seenKeys.add(key);
        entries.push({ branch, modelSlug: null, report: parseYaml(show.stdout) });
      }
    }
  }
  return entries;
}

function collectDirYamls(inputDir) {
  const entries = [];
  if (!inputDir || !fs.existsSync(inputDir)) return entries;

  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".yaml") && !ent.name.startsWith("leaderboard")) {
        const report = parseYaml(fs.readFileSync(full, "utf8"));
        if (report?.agent && report?.summary) {
          const branch = report.benchmark?.branch || report.agent?.name || path.basename(cur);
          const modelSlug = report.agent?.model?.primary
            ? report.agent.model.primary.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
            : null;
          entries.push({ branch, modelSlug, report });
        }
      }
    }
  }
  walk(inputDir);
  return entries;
}

export function generateLeaderboard({
  repoDir,
  inputDir = null,
  outMd = "LEADERBOARD.md",
  outYaml = "leaderboard.yaml",
  baseline = "clust",
  sortBy = "score",
}) {
  const absRepo = path.resolve(repoDir);
  const items = inputDir ? collectDirYamls(inputDir) : collectBranchYamls(absRepo);

  const rows = items.map(({ branch, modelSlug, report }) => {
    const tasksById = new Map((report.tasks || []).map((t) => [t.id, t]));
    const tetrisScore = tasksById.get("ascii-tetris")?.quality_evaluation?.score ?? null;
    const conwayScore = tasksById.get("conway-life")?.quality_evaluation?.score ?? null;
    const liquidScore = tasksById.get("liquid-sim")?.quality_evaluation?.score ?? null;
    const overallScore = report.summary?.overall_score ?? null;
    const maxScore = report.summary?.max_possible_score ?? 300;
    const tok = report.summary?.tokens || {};
    const totalTokens = Number(tok.total_tokens ?? 0);
    const uncachedPrompt = Number(tok.uncached_prompt_tokens ?? 0);
    const completion = Number(tok.completion_tokens ?? 0);
    const billableNonCached = Number(tok.billable_non_cached_tokens ?? (uncachedPrompt + completion));
    const cacheHitPct = Number(
      tok.cache_hit_pct ??
        (tok.prompt_tokens > 0 ? round(((tok.cached_tokens || 0) / tok.prompt_tokens) * 100, 1) : 0)
    );
    const estCostUsd = typeof tok.est_cost_usd === "number" ? tok.est_cost_usd : null;
    const totalWall = Number(report.summary?.timing?.total_wall_s_median ?? report.summary?.timing?.total_wall_s ?? 0);
    const wallIqr = report.summary?.timing?.wall_s_stats?.iqr ?? null;
    const repeats = Number(report.benchmark?.repeats ?? 1);
    const executionOrder = report.benchmark?.execution_order || "sequential";

    return {
      agent: report.agent?.name || "unknown",
      provider: report.agent?.model?.provider || "anthropic",
      model: report.agent?.model?.primary || "unknown",
      effort: report.agent?.model?.effort || "medium",
      branch,
      model_path: modelSlug ? `models/${modelSlug}` : "",
      repeats,
      execution_order: executionOrder,
      overall_score: overallScore,
      max_score: maxScore,
      score_pct:
        overallScore !== null && maxScore > 0
          ? round((overallScore / maxScore) * 100, 1)
          : null,
      tetris_score: tetrisScore,
      conway_score: conwayScore,
      liquid_score: liquidScore,
      total_wall_s: totalWall,
      wall_iqr_s: wallIqr,
      billable_non_cached_tokens: billableNonCached,
      total_tokens: totalTokens,
      cache_hit_pct: cacheHitPct,
      est_cost_usd: estCostUsd,
      billable_tokens_per_quality_point:
        overallScore && overallScore > 0 ? round(billableNonCached / overallScore, 1) : null,
      tokens_per_quality_point:
        overallScore && overallScore > 0 ? round(totalTokens / overallScore, 1) : null,
      tool_success_pct: report.summary?.tool_calls?.success_pct ?? null,
      ci_status: overallScore !== null ? "evaluated" : "pending_ci",
      time_vs_baseline_pct: null,
      billable_tokens_vs_baseline_pct: null,
      total_tokens_vs_baseline_pct: null,
      cost_vs_baseline_pct: null,
    };
  });

  const baselines = new Map();
  for (const r of rows) {
    if (r.agent === baseline) {
      baselines.set(`${r.model}::${r.effort}`, r);
    }
  }
  for (const r of rows) {
    const base = baselines.get(`${r.model}::${r.effort}`);
    if (!base) continue;
    if (r.agent === baseline) {
      r.time_vs_baseline_pct = 0;
      r.billable_tokens_vs_baseline_pct = 0;
      r.total_tokens_vs_baseline_pct = 0;
      r.cost_vs_baseline_pct = 0;
    } else {
      r.time_vs_baseline_pct = pctDelta(r.total_wall_s, base.total_wall_s);
      r.billable_tokens_vs_baseline_pct = pctDelta(r.billable_non_cached_tokens, base.billable_non_cached_tokens);
      r.total_tokens_vs_baseline_pct = pctDelta(r.total_tokens, base.total_tokens);
      r.cost_vs_baseline_pct = pctDelta(r.est_cost_usd, base.est_cost_usd);
    }
  }

  rows.sort((a, b) => {
    if (sortBy === "cost") {
      return (a.est_cost_usd ?? Infinity) - (b.est_cost_usd ?? Infinity);
    }
    if (sortBy === "billable_tokens") {
      return a.billable_non_cached_tokens - b.billable_non_cached_tokens;
    }
    if (sortBy === "time") {
      return a.total_wall_s - b.total_wall_s;
    }
    const sa = a.overall_score ?? -1;
    const sb = b.overall_score ?? -1;
    if (sb !== sa) return sb - sa;
    return a.billable_non_cached_tokens - b.billable_non_cached_tokens;
  });

  const md = [];
  md.push("# Clust Benchmark Leaderboard");
  md.push("");
  md.push(
    "Reproducible comparative results across **ASCII Tetris (Python)**, **Conway's Game of Life (Python)**, and **Liquid Simulator (HTML + CSS + JS)** on a single-provider **Anthropic** baseline (`claude-sonnet-5-5` & `claude-haiku-5-5` at `medium` effort)."
  );
  md.push("");
  md.push(
    `- **Branch Convention**: Each agent has its own dedicated orphan branch (\`clust\`, \`claude-code\`, \`cline\`, \`gemini-cli\`, \`hermes\`, etc.) storing each evaluated model under \`models/<model>/\`.`
  );
  md.push(
    `- **Statistical rigor**: Each task reports the **median** across \`N\` repeated trials (default \`N=3\`) with IQR dispersion; multi-agent cohorts run **interleaved** round-robin.`
  );
  md.push(
    `- **Fair token & cost accounting**: Reports **Non-Cached + Output Tokens** alongside Total Tokens (with cache hit %) and estimated **USD cost**.`
  );
  md.push(
    `- **Baseline**: Relative \`vs ${baseline}\` percentages compare each run against \`${baseline}\` on the exact same \`(model, effort)\` cohort.`
  );
  md.push("");
  md.push(
    `| Rank | Agent | Model (Effort) | Runs (N) | Overall Score | Tetris | Conway | Liquid | Wall Median (s) | vs ${baseline} Time | Non-Cached+Out | vs ${baseline} Non-Cached | Total Tokens (Cache %) | Est. Cost (USD) | vs ${baseline} Cost | Branch |`
  );
  md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");

  if (rows.length === 0) {
    md.push(
      "| — | *Pending first evaluated run* | — | — | — | — | — | — | — | — | — | — | — | — | — | — |"
    );
  } else {
    rows.forEach((r, idx) => {
      const rank = r.overall_score !== null ? String(idx + 1) : "—";
      const overall =
        r.overall_score !== null ? `**${r.overall_score}/${r.max_score}** (${r.score_pct}%)` : "*Pending CI*";
      const fmtScore = (s) => (s !== null ? String(s) : "—");
      const wallCell = r.wall_iqr_s !== null ? `${r.total_wall_s}s (±${r.wall_iqr_s})` : `${r.total_wall_s}s`;
      const isBase = r.agent === baseline;
      const vsTime = isBase ? "**baseline**" : formatDelta(r.time_vs_baseline_pct, "slower", "faster");
      const vsBillable = isBase ? "**baseline**" : formatDelta(r.billable_tokens_vs_baseline_pct);
      const vsCost = isBase ? "**baseline**" : formatDelta(r.cost_vs_baseline_pct);
      const costCell = r.est_cost_usd !== null ? `$${r.est_cost_usd.toFixed(4)}` : "—";
      const totalCell = `${r.total_tokens.toLocaleString("en-US")} (${r.cache_hit_pct}%)`;
      const branchTarget = r.model_path ? `../../tree/${r.branch}/${r.model_path}` : `../../tree/${r.branch}`;
      const branchLabel = r.model_path ? `${r.branch}/${r.model_path}` : r.branch;
      const branchLink = `[\`${branchLabel}\`](${branchTarget})`;

      md.push(
        `| ${rank} | \`${r.agent}\` | \`${r.model}\` (\`${r.effort}\`) | ${r.repeats} (${r.execution_order}) | ${overall} | ${fmtScore(r.tetris_score)} | ${fmtScore(r.conway_score)} | ${fmtScore(r.liquid_score)} | ${wallCell} | ${vsTime} | ${r.billable_non_cached_tokens.toLocaleString("en-US")} | ${vsBillable} | ${totalCell} | ${costCell} | ${vsCost} | ${branchLink} |`
      );
    });
  }
  md.push("");
  md.push("_Updated via `node harness/cli.mjs leaderboard` or the `Update Leaderboard` GitHub Actions workflow._");
  md.push("");

  const absMd = path.resolve(absRepo, outMd);
  const absYaml = path.resolve(absRepo, outYaml);
  fs.writeFileSync(absMd, md.join("\n"), "utf8");
  fs.writeFileSync(
    absYaml,
    stringifyYaml(
      {
        schema_version: "1.0.0",
        generated_at: new Date().toISOString(),
        baseline_agent: baseline,
        sort_by: sortBy,
        entries: rows,
      },
      "Clust Benchmark Leaderboard Data"
    ),
    "utf8"
  );

  return { count: rows.length, rows, outMd: absMd, outYaml: absYaml };
}
