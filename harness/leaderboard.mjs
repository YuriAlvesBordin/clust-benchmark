/**
 * Generates LEADERBOARD.md and leaderboard.yaml by reading benchmark.yaml across
 * all `agent/*` git branches (or an optional directory of scored YAML files).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseYaml, stringifyYaml } from "./yaml.mjs";

function collectBranchYamls(repoDir) {
  const entries = [];
  const seenBranches = new Set();

  // Discover both local agent/* branches and origin/agent/* remote branches
  const r = spawnSync(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent/*", "refs/remotes/origin/agent/*"],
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
    if (seenBranches.has(branch)) continue;
    const show = spawnSync("git", ["show", `${ref}:benchmark.yaml`], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (show.status === 0 && show.stdout.trim()) {
      seenBranches.add(branch);
      entries.push({ branch, report: parseYaml(show.stdout) });
    }
  }
  return entries;
}

function collectDirYamls(inputDir) {
  const entries = [];
  if (!inputDir || !fs.existsSync(inputDir)) return entries;
  for (const name of fs.readdirSync(inputDir).sort()) {
    const full = path.join(inputDir, name);
    const yamlPath = fs.statSync(full).isDirectory() ? path.join(full, "benchmark.yaml") : full;
    if (yamlPath.endsWith(".yaml") && fs.existsSync(yamlPath)) {
      const report = parseYaml(fs.readFileSync(yamlPath, "utf8"));
      entries.push({ branch: report.benchmark?.branch || name, report });
    }
  }
  return entries;
}

export function generateLeaderboard({ repoDir, inputDir = null, outMd = "LEADERBOARD.md", outYaml = "leaderboard.yaml" }) {
  const absRepo = path.resolve(repoDir);
  const items = inputDir ? collectDirYamls(inputDir) : collectBranchYamls(absRepo);

  const rows = items.map(({ branch, report }) => {
    const tasksById = new Map((report.tasks || []).map((t) => [t.id, t]));
    const tetrisScore = tasksById.get("ascii-tetris")?.quality_evaluation?.score ?? null;
    const conwayScore = tasksById.get("conway-life")?.quality_evaluation?.score ?? null;
    const liquidScore = tasksById.get("liquid-sim")?.quality_evaluation?.score ?? null;
    const overallScore = report.summary?.overall_score ?? null;
    const maxScore = report.summary?.max_possible_score ?? 300;
    const totalTokens = report.summary?.tokens?.total_tokens ?? 0;
    const totalWall = report.summary?.timing?.total_wall_s ?? 0;
    const tokensPerPt =
      overallScore && overallScore > 0 ? Math.round((totalTokens / overallScore) * 10) / 10 : null;

    return {
      agent: report.agent?.name || "unknown",
      provider: report.agent?.model?.provider || "anthropic",
      model: report.agent?.model?.primary || "unknown",
      effort: report.agent?.model?.effort || "medium",
      branch,
      overall_score: overallScore,
      max_score: maxScore,
      score_pct:
        overallScore !== null && maxScore > 0
          ? Math.round((overallScore / maxScore) * 1000) / 10
          : null,
      tetris_score: tetrisScore,
      conway_score: conwayScore,
      liquid_score: liquidScore,
      total_tokens: totalTokens,
      tokens_per_quality_point: tokensPerPt,
      total_wall_s: totalWall,
      tool_success_pct: report.summary?.tool_calls?.success_pct ?? null,
      ci_status: overallScore !== null ? "evaluated" : "pending_ci",
    };
  });

  rows.sort((a, b) => {
    const sa = a.overall_score ?? -1;
    const sb = b.overall_score ?? -1;
    if (sb !== sa) return sb - sa;
    return a.total_tokens - b.total_tokens;
  });

  const md = [];
  md.push("# Clust Benchmark Leaderboard");
  md.push("");
  md.push(
    "Automated leaderboard comparing AI coding agents across **ASCII Tetris (Python)**, **Conway's Game of Life (Python)**, and **Liquid Simulator (HTML + CSS + JS)**."
  );
  md.push("");
  md.push(
    "Each entry links to a dedicated orphan `agent/*` branch containing the generated project files, `benchmark.yaml`, and `REPORT.md`, verified by GitHub Actions CI."
  );
  md.push("");
  md.push(
    "| Rank | Agent | Provider | Model | Effort | Overall Score | Tetris (/100) | Conway (/100) | Liquid (/100) | Total Tokens | Tokens / Pt | Total Wall (s) | Branch |"
  );
  md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");

  if (rows.length === 0) {
    md.push("| — | *Pending first evaluated run* | — | — | — | — | — | — | — | — | — | — | — |");
  } else {
    rows.forEach((r, idx) => {
      const rank = r.overall_score !== null ? String(idx + 1) : "—";
      const overall =
        r.overall_score !== null ? `**${r.overall_score} / ${r.max_score}** (${r.score_pct}%)` : "*Pending CI*";
      const fmtScore = (s) => (s !== null ? String(s) : "—");
      const fmtTok = r.total_tokens.toLocaleString("en-US");
      const fmtTpp = r.tokens_per_quality_point !== null ? r.tokens_per_quality_point.toLocaleString("en-US") : "—";
      const branchLink = `[\`${r.branch}\`](../../tree/${r.branch})`;
      md.push(
        `| ${rank} | \`${r.agent}\` | \`${r.provider}\` | \`${r.model}\` | \`${r.effort}\` | ${overall} | ${fmtScore(r.tetris_score)} | ${fmtScore(r.conway_score)} | ${fmtScore(r.liquid_score)} | ${fmtTok} | ${fmtTpp} | ${r.total_wall_s} | ${branchLink} |`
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
        entries: rows,
      },
      "Clust Benchmark Leaderboard Data"
    ),
    "utf8"
  );

  return { count: rows.length, rows, outMd: absMd, outYaml: absYaml };
}
