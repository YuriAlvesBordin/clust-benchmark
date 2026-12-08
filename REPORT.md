# Benchmark Report: claude-code (nvidia/nemotron-3-ultra-550b-a55b -> nvidia/nemotron-3-ultra-550b-a55b @ medium)

- **Benchmark ID**: `claude-code-nvidia-nemotron-3-ultra-550b-a55b-medium-2026-12-08T14-19-33-553Z`
- **Execution Mode**: `tui`
- **Branch**: `claude-code`
- **Provider**: `openai`
- **Orchestrator Model**: `nvidia/nemotron-3-ultra-550b-a55b` (`effort: medium`)
- **Subagent Model**: `nvidia/nemotron-3-ultra-550b-a55b` (`effort: medium`)
- **Proxy Effort Enforced**: `false`
- **Repeats / Order**: `1x` (`sequential`)
- **Agent Version**: `2.1.339 (Claude Code)`
- **Telemetry Source**: `hybrid`
- **Started**: 2026-12-08T13:26:06.534Z
- **Duration**: 3207.014s
- **Overall CI Score**: Pending CI / 300

## Summary Metrics

| Metric | Value |
|---|---|
| Tasks Completed | 3 / 3 |
| Median Wall Time (Sum) | 606.984s (per-task IQR: 239.61s) |
| Total API Wait Time | 2628.681s |
| TUI First Render (Median) | 99.8 ms |
| Non-Cached + Output Tokens | 618,242 |
| Total Tokens (Cache Hit %) | 6,488,418 (91.52%) |
| Estimated Cost (USD) | $0.0000 |
| Tool Calls (Succeeded / Executed) | 117 / 131 (emitted: 131) |
| Generated Files / Code Lines | 10 files / 3415 LOC |

## Usage by Model (Orchestrator vs Subagent)

| Model | Share | Requests | Non-Cached+Out | Cached | Total Tokens | Est. Cost (USD) |
|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` | 100% | 137 | 618,242 | 5,870,176 | 6,488,418 | $0.0000 |

## Per-Task Breakdown

| Task | Status | Wall Median (IQR) | Turns | Non-Cached+Out | Total Tokens | Cost (USD) | Code LOC | CI Score |
|---|---|---|---|---|---|---|---|---|
| `ascii-tetris` | completed | 497.874s (±0) | 69 | 283,725 | 4,119,725 | $0.0000 | 1221 | pending_ci |
| `conway-life` | completed | 18.654s (±0) | 33 | 148,231 | 1,309,991 | $0.0000 | 894 | pending_ci |
| `liquid-sim` | completed | 90.456s (±0) | 32 | 186,286 | 1,058,702 | $0.0000 | 1300 | pending_ci |
