#!/usr/bin/env python3
"""Merge CI evaluator JSON outputs into benchmark.yaml and emit GitHub Step Summary."""
from __future__ import annotations

import argparse
import datetime
import json
import os
from pathlib import Path
from typing import Any

import jsonschema
import yaml


def normalize_dates(obj: Any) -> Any:
    if isinstance(obj, (datetime.datetime, datetime.date)):
        return obj.isoformat()
    if isinstance(obj, list):
        return [normalize_dates(x) for x in obj]
    if isinstance(obj, dict):
        return {k: normalize_dates(v) for k, v in obj.items()}
    return obj


def load_eval_json(path: Path, task_id: str) -> dict[str, Any]:
    if not path.is_file():
        return {
            "task_id": task_id,
            "status": "error",
            "score": 0,
            "max_score": 100,
            "categories": {},
            "checks": [
                {
                    "name": "evaluator_artifact_present",
                    "category": "ci",
                    "passed": False,
                    "points": 0,
                    "max_points": 100,
                    "detail": f"Evaluator output missing: {path.name}",
                }
            ],
            "static_analysis": {},
            "performance": {},
        }
    return json.loads(path.read_text(encoding="utf-8"))


def build_step_summary(report: dict[str, Any]) -> str:
    agent = report["agent"]
    model = agent["model"]
    summary = report["summary"]
    tok = summary["tokens"]
    effort = model.get("effort", "medium")
    provider = model.get("provider", "anthropic")
    sub_model = model.get("subagent_model")
    orch_str = f"{model['primary']} -> {sub_model}" if sub_model else model["primary"]
    repeats = report["benchmark"].get("repeats", 1)
    order = report["benchmark"].get("execution_order", "sequential")
    billable = tok.get("billable_non_cached_tokens", tok.get("uncached_prompt_tokens", 0) + tok.get("completion_tokens", 0))
    cache_pct = tok.get("cache_hit_pct", 0)
    cost = tok.get("est_cost_usd")
    cost_str = f"${cost:.4f}" if isinstance(cost, (int, float)) else "—"

    lines = [
        f"## Clust Benchmark CI Scorecard — `{agent['name']}` (`{provider}` / `{orch_str}` @ `{effort}`, `{repeats}x {order}`)",
        "",
        f"**Overall Score:** `{summary['overall_score']} / {summary['max_possible_score']}` (`{summary['score_pct']}%`)  ",
        f"**Tasks Passed (>=70/100):** `{summary['tasks_passed_ci']} / {summary['tasks_total']}`  ",
        f"**Non-Cached + Output Tokens:** `{billable:,}` | **Total Tokens (Cache %):** `{tok['total_tokens']:,}` (`{cache_pct}%`) | **Est. Cost:** `{cost_str}` | **Median Wall (Sum):** `{summary['timing']['total_wall_s']}s`",
        "",
        "| Task | Status | Score | Categories | Wall (s) | Non-Cached+Out | Total Tokens | Cost (USD) | Code LOC |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for t in report["tasks"]:
        qe = t["quality_evaluation"]
        cats = ", ".join(f"{k}: {v['score']}/{v['max']}" for k, v in (qe.get("categories") or {}).items()) or "—"
        ttok = t["tokens"]
        tbill = ttok.get("billable_non_cached_tokens", ttok.get("uncached_prompt_tokens", 0) + ttok.get("completion_tokens", 0))
        tcost = ttok.get("est_cost_usd")
        tcost_str = f"${tcost:.4f}" if isinstance(tcost, (int, float)) else "—"
        lines.append(
            f"| `{t['id']}` | {t['status']} | **{qe['score']} / {qe['max_score']}** | {cats} | {t['timing']['wall_s']} | {tbill:,} | {ttok['total_tokens']:,} | {tcost_str} | {t['artifacts']['total_code_lines']} |"
        )
    lines.append("")
    lines.append("### Detailed Checks")
    for t in report["tasks"]:
        qe = t["quality_evaluation"]
        lines.append(f"\n<details><summary><code>{t['id']}</code> ({qe['score']}/{qe['max_score']})</summary>\n")
        lines.append("| Check | Category | Result | Points | Detail |")
        lines.append("|---|---|---|---|---|")
        for c in qe.get("checks", []):
            icon = "PASS" if c["passed"] else "FAIL"
            detail = str(c.get("detail", "")).replace("|", "/")
            lines.append(f"| `{c['name']}` | `{c['category']}` | {icon} | {c['points']}/{c['max_points']} | {detail} |")
        lines.append("\n</details>")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--yaml", required=True)
    parser.add_argument("--schema", required=True)
    parser.add_argument("--eval-dir", required=True)
    parser.add_argument("--out-yaml", required=True)
    parser.add_argument("--out-summary", required=True)
    args = parser.parse_args()

    report = normalize_dates(yaml.safe_load(Path(args.yaml).read_text(encoding="utf-8")))
    eval_dir = Path(args.eval_dir)

    eval_map = {
        "ascii-tetris": load_eval_json(eval_dir / "eval-tetris.json", "ascii-tetris"),
        "conway-life": load_eval_json(eval_dir / "eval-conway.json", "conway-life"),
        "liquid-sim": load_eval_json(eval_dir / "eval-liquid.json", "liquid-sim"),
    }

    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    total_score = 0.0
    max_possible = 0.0
    passed_ci = 0

    for task in report["tasks"]:
        tid = task["id"]
        ev = eval_map.get(tid)
        if ev:
            task["quality_evaluation"] = {
                "status": ev.get("status", "evaluated"),
                "score": ev.get("score", 0),
                "max_score": ev.get("max_score", 100),
                "evaluated_at": now,
                "categories": ev.get("categories", {}),
                "checks": ev.get("checks", []),
                "static_analysis": ev.get("static_analysis", {}),
                "performance": ev.get("performance", {}),
            }
            s = float(ev.get("score") or 0)
            m = float(ev.get("max_score") or 100)
            total_score += s
            max_possible += m
            if s >= 70.0:
                passed_ci += 1

    total_score = round(total_score, 2)
    max_possible = round(max_possible, 2)
    total_tokens = int(report["summary"]["tokens"]["total_tokens"])
    billable_tokens = int(
        report["summary"]["tokens"].get(
            "billable_non_cached_tokens",
            report["summary"]["tokens"].get("uncached_prompt_tokens", 0)
            + report["summary"]["tokens"].get("completion_tokens", 0),
        )
    )

    report["summary"]["tasks_passed_ci"] = passed_ci
    report["summary"]["overall_score"] = total_score
    report["summary"]["max_possible_score"] = max_possible
    report["summary"]["score_pct"] = round((total_score / max_possible) * 100.0, 2) if max_possible > 0 else 0.0
    report["summary"]["tokens_per_quality_point"] = (
        round(total_tokens / total_score, 2) if total_score > 0 else None
    )
    report["summary"]["billable_tokens_per_quality_point"] = (
        round(billable_tokens / total_score, 2) if total_score > 0 else None
    )

    schema = json.loads(Path(args.schema).read_text(encoding="utf-8"))
    jsonschema.validate(instance=report, schema=schema)

    out_yaml = Path(args.out_yaml)
    out_yaml.parent.mkdir(parents=True, exist_ok=True)
    out_yaml.write_text(yaml.safe_dump(report, sort_keys=False, allow_unicode=True, width=10**9), encoding="utf-8")

    out_summary = Path(args.out_summary)
    out_summary.parent.mkdir(parents=True, exist_ok=True)
    summary_payload = {
        "agent": report["agent"]["name"],
        "provider": report["agent"]["model"].get("provider", "anthropic"),
        "model": report["agent"]["model"]["primary"],
        "effort": report["agent"]["model"].get("effort", "medium"),
        "branch": report["benchmark"].get("branch"),
        "overall_score": total_score,
        "max_possible_score": max_possible,
        "score_pct": report["summary"]["score_pct"],
        "tasks_passed_ci": passed_ci,
        "total_tokens": total_tokens,
        "tokens_per_quality_point": report["summary"]["tokens_per_quality_point"],
        "tasks": {
            t["id"]: {
                "score": t["quality_evaluation"]["score"],
                "max_score": t["quality_evaluation"]["max_score"],
            }
            for t in report["tasks"]
        },
    }
    out_summary.write_text(json.dumps(summary_payload, indent=2), encoding="utf-8")

    md = build_step_summary(report)
    gh_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if gh_summary:
        with open(gh_summary, "a", encoding="utf-8") as fh:
            fh.write(md)
    print(f"[finalize_ci_report] Overall Score: {total_score} / {max_possible}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
