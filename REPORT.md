# Benchmark Report: antigravity (nvidia/nemotron-3-ultra-550b-a55b @ medium)

- **Benchmark ID**: `antigravity-nvidia-nemotron-3-ultra-550b-a55b-medium-2026-12-08T16-51-08-515Z`
- **Execution Mode**: `tui`
- **Branch**: `antigravity`
- **Provider**: `openai`
- **Orchestrator Model**: `nvidia/nemotron-3-ultra-550b-a55b` (`effort: medium`)
- **Proxy Effort Enforced**: `false`
- **Repeats / Order**: `1x` (`sequential`)
- **Agent Version**: `1.5.26`
- **Telemetry Source**: `proxy`
- **Started**: 2026-12-08T16:03:06.229Z
- **Duration**: 2882.277s
- **Overall CI Score**: Pending CI / 300

## Summary Metrics

| Metric | Value |
|---|---|
| Tasks Completed | 3 / 3 |
| Median Wall Time (Sum) | 41.745s (per-task IQR: 13.243s) |
| Total API Wait Time | 2455.355s |
| TUI First Render (Median) | 234 ms |
| Non-Cached + Output Tokens | 604,211 |
| Total Tokens (Cache Hit %) | 5,312,627 (90.14%) |
| Estimated Cost (USD) | $0.0000 |
| Tool Calls (Succeeded / Executed) | 99 / 124 (emitted: 124) |
| Generated Files / Code Lines | 11 files / 3803 LOC |

## Usage by Model (Orchestrator vs Subagent)

| Model | Share | Requests | Non-Cached+Out | Cached | Total Tokens | Est. Cost (USD) |
|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` | 100% | 127 | 604,211 | 4,708,416 | 5,312,627 | $0.0000 |

## Per-Task Breakdown

| Task | Status | Wall Median (IQR) | Turns | Non-Cached+Out | Total Tokens | Cost (USD) | Code LOC | CI Score |
|---|---|---|---|---|---|---|---|---|
| `ascii-tetris` | completed | 3.826s (±0) | - | 309,692 | 2,891,868 | $0.0000 | 1171 | pending_ci |
| `conway-life` | completed | 7.607s (±0) | - | 120,183 | 983,831 | $0.0000 | 1030 | pending_ci |
| `liquid-sim` | completed | 30.312s (±0) | - | 174,336 | 1,436,928 | $0.0000 | 1602 | pending_ci |
