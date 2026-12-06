# Clust Benchmark Leaderboard

Reproducible comparative results across **ASCII Tetris (Python)**, **Conway's Game of Life (Python)**, and **Liquid Simulator (HTML + CSS + JS)** on a single-provider **Anthropic** baseline (`claude-sonnet-5-5` & `claude-haiku-5-5` at `medium` effort).

- **Branch Convention**: Each agent has its own dedicated orphan branch (`clust`, `claude-code`, `cline`, `gemini-cli`, `hermes`, etc.) storing each evaluated model under `models/<model>/`.
- **Statistical rigor**: Each task reports the **median** across `N` repeated trials (default `N=3`) with IQR dispersion; multi-agent cohorts run **interleaved** round-robin.
- **Fair token & cost accounting**: Reports **Non-Cached + Output Tokens** (excluding cached prompt reads that distort context-heavy agents) alongside Total Tokens (with cache hit %) and estimated **USD cost**.
- **Baseline**: Relative `vs clust` percentages compare each run against `clust` on the exact same `(model, effort)` cohort.

| Rank | Agent | Model (Effort) | Runs (N) | Overall Score | Tetris | Conway | Liquid | Wall Median (s) | vs clust Time | Non-Cached+Out | vs clust Non-Cached | Total Tokens (Cache %) | Est. Cost (USD) | vs clust Cost | Branch |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| — | *Pending first evaluated run* | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

_Updated via `node harness/cli.mjs leaderboard` or the `Update Leaderboard` GitHub Actions workflow._
