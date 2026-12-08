# Clust Benchmark Leaderboard

Reproducible comparative results across **ASCII Tetris (Python)**, **Conway's Game of Life (Python)**, and **Liquid Simulator (HTML + CSS + JS)** on a single-provider **NVIDIA NIM** orchestrated baseline (`nvidia/nemotron-3-ultra-550b-a55b` as orchestrator and subagent, both at `medium` effort).

- **Branch Convention**: Each agent has its own dedicated orphan branch (`clust`, `claude-code`, `antigravity`, `hermes`, `opencode`, `goose`, `codex`) storing only `benchmark.yaml`, `REPORT.md`, and `projects/*`.
- **Statistical rigor**: Each task reports the **median** across `N` repeated trials (default `N=3`) with IQR dispersion; multi-agent cohorts run **interleaved** round-robin.
- **Fair token & cost accounting**: Reports **Non-Cached + Output Tokens** alongside Total Tokens (with cache hit %) and **simulated reference USD cost** (free/zero-priced models use `reference_pricing_usd_per_1m`: input 1, cache write 1.25, cache read 0.1, output 5 USD per 1M tokens). These are simulated, not real invoices.
- **Baseline**: Relative `vs clust` percentages compare each run against `clust` on the exact same `(orchestrator, subagent, effort)` configuration.

| Rank | Agent | Orchestrator -> Subagent (Effort) | Runs (N) | Overall Score | Tetris | Conway | Liquid | Wall Median (s) | vs clust Time | Non-Cached+Out | vs clust Non-Cached | Total Tokens (Cache %) | Sim. Ref. Cost (USD) | vs clust Cost | Branch |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `claude-code` | `nvidia/nemotron-3-ultra-550b-a55b` -> `nvidia/nemotron-3-ultra-550b-a55b` (`medium`) | 1 (sequential) | **286/300** (95.3%) | 94 | 97 | 95 | 606.984s (±239.61) | — (no clust baseline) | 618,242 | — (no clust baseline) | 6,488,418 (91.52%) | $1.5034 | — (no clust baseline) | [`claude-code`](../../tree/claude-code) |
| 2 | `antigravity` | `nvidia/nemotron-3-ultra-550b-a55b` (`medium`) | 1 (sequential) | **271/300** (90.3%) | 97 | 91 | 83 | 41.745s (±13.243) | — (no clust baseline) | 604,211 | — (no clust baseline) | 5,312,627 (90.14%) | $1.4321 | — (no clust baseline) | [`antigravity`](../../tree/antigravity) |

_Updated via `node harness/cli.mjs leaderboard` or the `Update Leaderboard` GitHub Actions workflow._
