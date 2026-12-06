#!/usr/bin/env python3
"""Automated CI grader for Conway's Game of Life (Python) benchmark task."""
from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any


def check_stdlib_only(project_dir: Path) -> tuple[bool, list[str]]:
    stdlib = getattr(sys, "stdlib_module_names", set())
    local_modules = {p.stem for p in project_dir.glob("*.py")}
    for sub in project_dir.iterdir():
        if sub.is_dir() and (sub / "__init__.py").is_file():
            local_modules.add(sub.name)

    disallowed: list[str] = []
    for py_file in sorted(project_dir.rglob("*.py")):
        try:
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        except SyntaxError as exc:
            disallowed.append(f"{py_file.name}: SyntaxError {exc}")
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    if top not in stdlib and top not in local_modules:
                        disallowed.append(f"{py_file.name}: import {alias.name}")
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    continue
                if node.module:
                    top = node.module.split(".")[0]
                    if top not in stdlib and top not in local_modules:
                        disallowed.append(f"{py_file.name}: from {node.module}")
    return len(disallowed) == 0, disallowed


def run_ruff(project_dir: Path) -> dict[str, Any]:
    if not project_dir.is_dir():
        return {"available": False, "errors": 0, "detail": "project directory missing"}
    ruff_bin = shutil.which("ruff")
    if not ruff_bin:
        return {"available": False, "errors": 0, "detail": "ruff not installed"}
    r = subprocess.run(
        [ruff_bin, "check", "--output-format", "json", "."],
        cwd=str(project_dir),
        capture_output=True,
        text=True,
        timeout=30,
    )
    try:
        items = json.loads(r.stdout) if r.stdout.strip() else []
    except Exception:
        items = []
    return {
        "available": True,
        "errors": len(items),
        "returncode": r.returncode,
        "detail": f"{len(items)} lint issue(s)" if items else "clean",
    }


def load_engine_module(project_dir: Path):
    engine_path = project_dir / "engine.py"
    sys.path.insert(0, str(project_dir))
    spec = importlib.util.spec_from_file_location("conway_bench_engine", str(engine_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load {engine_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["conway_bench_engine"] = mod
    spec.loader.exec_module(mod)
    return mod


def is_pure_ascii(text: str) -> bool:
    return all(ord(ch) < 128 for ch in text)


def grid_coords(grid: list[list[bool]]) -> set[tuple[int, int]]:
    coords: set[tuple[int, int]] = set()
    for y, row in enumerate(grid):
        for x, val in enumerate(row):
            if val:
                coords.add((x, y))
    return coords


def evaluate(project_dir: Path) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    categories: dict[str, dict[str, float]] = {
        "bootstrap_and_static": {"score": 0, "max": 15},
        "b3s23_rules": {"score": 0, "max": 35},
        "boundaries_and_presets": {"score": 0, "max": 15},
        "performance": {"score": 0, "max": 10},
        "rendering_cli_bonus": {"score": 0, "max": 25},
    }

    def record(name: str, category: str, passed: bool, points: float, max_points: float, detail: str = "") -> None:
        pts = round(points if passed else max(0.0, min(points, max_points)), 2)
        if not passed and points == max_points:
            pts = 0.0
        checks.append({
            "name": name,
            "category": category,
            "passed": bool(passed),
            "points": pts,
            "max_points": max_points,
            "detail": detail,
        })
        categories[category]["score"] = round(categories[category]["score"] + pts, 2)

    engine_file = project_dir / "engine.py"
    main_file = project_dir / "main.py"
    has_files = engine_file.is_file() and main_file.is_file()
    record(
        "required_files_present",
        "bootstrap_and_static",
        has_files,
        4 if has_files else 0,
        4,
        "engine.py and main.py found" if has_files else "missing engine.py or main.py",
    )

    stdlib_ok, disallowed = check_stdlib_only(project_dir)
    record(
        "stdlib_only_imports",
        "bootstrap_and_static",
        stdlib_ok,
        5 if stdlib_ok else 0,
        5,
        "pure Python stdlib" if stdlib_ok else "; ".join(disallowed[:5]),
    )

    ruff_info = run_ruff(project_dir)
    if ruff_info["available"]:
        ruff_pts = 3 if ruff_info["errors"] == 0 else (1.5 if ruff_info["errors"] <= 5 else 0)
        record("ruff_static_check", "bootstrap_and_static", ruff_info["errors"] == 0, ruff_pts, 3, ruff_info["detail"])
    else:
        record("ruff_static_check", "bootstrap_and_static", True, 3, 3, "ruff not installed locally (skipped)")

    if not has_files:
        return finalize_result(checks, categories, {"ruff": ruff_info}, {})

    try:
        mod = load_engine_module(project_dir)
        GameOfLife = getattr(mod, "GameOfLife")
        g0 = GameOfLife(width=20, height=15, wrap=False, seed=42)
        req_attrs = ["width", "height", "generation", "wrap"]
        req_methods = ["set_cell", "get_cell", "load_pattern", "step", "alive_count", "get_grid", "render_ascii"]
        missing = [a for a in req_attrs if not hasattr(g0, a)] + [m for m in req_methods if not hasattr(g0, m)]
        contract_ok = len(missing) == 0 and g0.generation == 0
        record("engine_contract_surface", "bootstrap_and_static", contract_ok, 3 if contract_ok else 0, 3, "OK" if contract_ok else f"missing={missing}")
    except Exception as exc:
        record("engine_contract_surface", "bootstrap_and_static", False, 0, 3, str(exc))
        return finalize_result(checks, categories, {"ruff": ruff_info}, {})

    # --- B3/S23 Rules ---
    try:
        # Birth on 3, death on 0/1, overcrowding on 4+
        gb = GameOfLife(width=7, height=7, wrap=False)
        for x, y in [(2, 2), (4, 2), (3, 3)]:
            gb.set_cell(x, y, True)
        gb.step(1)
        birth_ok = gb.get_cell(3, 2) is True and gb.get_cell(2, 2) is False

        go = GameOfLife(width=7, height=7, wrap=False)
        for x, y in [(3, 3), (3, 2), (3, 4), (2, 3), (4, 3)]:
            go.set_cell(x, y, True)
        go.step(1)
        overcrowd_ok = go.get_cell(3, 3) is False and go.generation == 1
        ok = birth_ok and overcrowd_ok
        record("birth_loneliness_overcrowding", "b3s23_rules", ok, 7 if ok else 0, 7, f"birth={birth_ok} overcrowd={overcrowd_ok}")
    except Exception as exc:
        record("birth_loneliness_overcrowding", "b3s23_rules", False, 0, 7, str(exc))

    try:
        # Simultaneous update proof via Blinker
        gbl = GameOfLife(width=9, height=9, wrap=False)
        gbl.load_pattern(["...", "###", "..."], offset_x=3, offset_y=3)
        c0 = grid_coords(gbl.get_grid())
        gbl.step(1)
        c1 = grid_coords(gbl.get_grid())
        gbl.step(1)
        c2 = grid_coords(gbl.get_grid())
        sim_ok = c1 == {(4, 3), (4, 4), (4, 5)} and c2 == c0 and gbl.generation == 2
        record("simultaneous_blinker_update", "b3s23_rules", sim_ok, 8 if sim_ok else 0, 8, f"step1={sorted(c1)}")
    except Exception as exc:
        record("simultaneous_blinker_update", "b3s23_rules", False, 0, 8, str(exc))

    try:
        # Still lifes: Block and Beehive
        g_still = GameOfLife(width=15, height=15, wrap=False)
        g_still.load_pattern(["##", "##"], offset_x=2, offset_y=2)
        g_still.load_pattern([".##.", "#..#", ".##."], offset_x=7, offset_y=7)
        before = grid_coords(g_still.get_grid())
        g_still.step(6)
        after = grid_coords(g_still.get_grid())
        still_ok = before == after and g_still.alive_count() == 10
        record("still_lifes_block_beehive", "b3s23_rules", still_ok, 6 if still_ok else 0, 6, f"alive={g_still.alive_count()}")
    except Exception as exc:
        record("still_lifes_block_beehive", "b3s23_rules", False, 0, 6, str(exc))

    try:
        # Oscillators: Toad + Beacon (period 2)
        g_osc = GameOfLife(width=20, height=15, wrap=False)
        g_osc.load_pattern([".###", "###."], offset_x=2, offset_y=2)
        g_osc.load_pattern(["##..", "##..", "..##", "..##"], offset_x=10, offset_y=5)
        init_coords = grid_coords(g_osc.get_grid())
        g_osc.step(1)
        mid_coords = grid_coords(g_osc.get_grid())
        g_osc.step(1)
        end_coords = grid_coords(g_osc.get_grid())
        osc_ok = mid_coords != init_coords and end_coords == init_coords
        record("oscillators_toad_beacon", "b3s23_rules", osc_ok, 6 if osc_ok else 0, 6, f"period2={osc_ok}")
    except Exception as exc:
        record("oscillators_toad_beacon", "b3s23_rules", False, 0, 6, str(exc))

    try:
        # Glider translation (+1, +1) every 4 steps
        gg = GameOfLife(width=20, height=20, wrap=False)
        gg.load_pattern([".#.", "..#", "###"], offset_x=2, offset_y=2)
        init_g = grid_coords(gg.get_grid())
        gg.step(4)
        after_g = grid_coords(gg.get_grid())
        expected_g = {(x + 1, y + 1) for (x, y) in init_g}
        glider_ok = after_g == expected_g and gg.alive_count() == 5
        record("glider_translation_4steps", "b3s23_rules", glider_ok, 8 if glider_ok else 0, 8, f"match={glider_ok}")
    except Exception as exc:
        record("glider_translation_4steps", "b3s23_rules", False, 0, 8, str(exc))

    # --- Boundaries & Presets ---
    try:
        # Toroidal wrap vs finite dead border on a glider crossing bottom-right corner
        gw = GameOfLife(width=6, height=6, wrap=True)
        gw.load_pattern([".#.", "..#", "###"], offset_x=3, offset_y=3)
        gw.step(16)
        gf = GameOfLife(width=6, height=6, wrap=False)
        gf.load_pattern([".#.", "..#", "###"], offset_x=3, offset_y=3)
        gf.step(16)
        wrap_ok = gw.alive_count() == 5 and gf.alive_count() == 4
        # Fallback check: blinker placed on x=0 edge
        gb_wrap = GameOfLife(width=5, height=5, wrap=True)
        for y in (1, 2, 3):
            gb_wrap.set_cell(0, y, True)
        gb_wrap.step(1)
        gb_fin = GameOfLife(width=5, height=5, wrap=False)
        for y in (1, 2, 3):
            gb_fin.set_cell(0, y, True)
        gb_fin.step(1)
        edge_ok = gb_wrap.get_cell(4, 2) is True and gb_fin.alive_count() == 2
        ok = wrap_ok and edge_ok
        record("finite_vs_toroidal_wrap", "boundaries_and_presets", ok, 8 if ok else (4 if edge_ok else 0), 8, f"glider_wrap={wrap_ok} edge_wrap={edge_ok}")
    except Exception as exc:
        record("finite_vs_toroidal_wrap", "boundaries_and_presets", False, 0, 8, str(exc))

    try:
        presets = ["block", "blinker", "toad", "beacon", "glider", "pulsar", "lwss", "gosper_glider_gun"]
        loaded = []
        for name in presets:
            gp = GameOfLife(width=50, height=30, wrap=False)
            try:
                gp.load_pattern(name, offset_x=2, offset_y=2)
                if gp.alive_count() > 0:
                    loaded.append(name)
            except Exception:
                pass
        pts = round(7 * (len(loaded) / len(presets)), 2)
        record("builtin_presets", "boundaries_and_presets", len(loaded) >= 6, pts, 7, f"loaded {len(loaded)}/{len(presets)}: {loaded}")
    except Exception as exc:
        record("builtin_presets", "boundaries_and_presets", False, 0, 7, str(exc))

    # --- Performance ---
    bench_ms = None
    try:
        gperf = GameOfLife(width=80, height=40, wrap=True, seed=77)
        for y in range(40):
            for x in range(80):
                if (x * 7 + y * 13) % 3 == 0:
                    gperf.set_cell(x, y, True)
        t0 = time.perf_counter()
        gperf.step(100)
        bench_ms = round((time.perf_counter() - t0) * 1000, 1)
        perf_pts = 10 if bench_ms <= 500 else (7 if bench_ms <= 1500 else (4 if bench_ms <= 3000 else 1))
        record("perf_80x40_100gen", "performance", bench_ms <= 1000, perf_pts, 10, f"{bench_ms}ms")
    except Exception as exc:
        record("perf_80x40_100gen", "performance", False, 0, 10, str(exc))

    # --- Rendering, CLI & Bonus ---
    try:
        gr = GameOfLife(width=20, height=10, wrap=False)
        gr.load_pattern("glider", offset_x=2, offset_y=2)
        gr.step(3)
        ascii_out = gr.render_ascii()
        render_ok = (
            isinstance(ascii_out, str)
            and is_pure_ascii(ascii_out)
            and len(ascii_out.splitlines()) >= 10
            and ("3" in ascii_out)
            and ("5" in ascii_out)
        )
        record("ascii_rendering", "rendering_cli_bonus", render_ok, 7 if render_ok else 0, 7, f"pure_ascii={is_pure_ascii(ascii_out) if isinstance(ascii_out, str) else False}")
    except Exception as exc:
        record("ascii_rendering", "rendering_cli_bonus", False, 0, 7, str(exc))

    try:
        r_help = subprocess.run(
            [sys.executable, "main.py", "--help"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=15,
        )
        r_head = subprocess.run(
            [sys.executable, "main.py", "--headless", "--pattern", "glider", "--width", "20", "--height", "20", "--steps", "4"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
        )
        cli_ok = r_help.returncode == 0 and r_head.returncode == 0 and is_pure_ascii(r_head.stdout) and len(r_head.stdout.strip()) > 20
        record("cli_help_and_headless", "rendering_cli_bonus", cli_ok, 6 if cli_ok else 0, 6, f"help_rc={r_help.returncode} head_rc={r_head.returncode}")
    except Exception as exc:
        record("cli_help_and_headless", "rendering_cli_bonus", False, 0, 6, str(exc))

    try:
        r_json = subprocess.run(
            [sys.executable, "main.py", "--headless", "--pattern", "glider", "--width", "20", "--height", "20", "--steps", "4", "--json"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
        )
        payload = json.loads(r_json.stdout.strip()) if r_json.returncode == 0 else {}
        json_ok = (
            isinstance(payload, dict)
            and payload.get("generation") == 4
            and payload.get("alive_count") == 5
            and "board_ascii" in payload
            and is_pure_ascii(str(payload["board_ascii"]))
        )
        record("cli_headless_json", "rendering_cli_bonus", json_ok, 6 if json_ok else 0, 6, f"gen={payload.get('generation')} alive={payload.get('alive_count')}")
    except Exception as exc:
        record("cli_headless_json", "rendering_cli_bonus", False, 0, 6, str(exc))

    # Bonus: agent unit tests + RLE/stability helpers
    bonus_pts = 0.0
    details = []
    test_files = list(project_dir.glob("test_*.py")) + list(project_dir.glob("*_test.py"))
    if test_files:
        r_ut = subprocess.run(
            [sys.executable, "-m", "unittest", "discover", "-s", ".", "-p", "test_*.py"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if r_ut.returncode == 0:
            bonus_pts += 3.0
            details.append("unittest=pass")
        else:
            details.append(f"unittest=fail({r_ut.returncode})")
    else:
        details.append("no_unit_tests")

    g_bonus = GameOfLife(width=20, height=20)
    if hasattr(g_bonus, "load_rle"):
        try:
            g_bonus.load_rle("bo$2bo$3o!", offset_x=2, offset_y=2)
            if g_bonus.alive_count() == 5:
                bonus_pts += 1.5
                details.append("rle=ok")
        except Exception:
            pass
    if hasattr(g_bonus, "is_extinct") or hasattr(g_bonus, "is_stable"):
        bonus_pts += 1.5
        details.append("state_detectors=ok")

    record("agent_tests_and_bonus", "rendering_cli_bonus", bonus_pts >= 3.0, min(6.0, bonus_pts), 6, ", ".join(details))

    return finalize_result(
        checks,
        categories,
        {"ruff": ruff_info, "stdlib_only": stdlib_ok},
        {"bench_80x40_100gen_ms": bench_ms},
    )


def finalize_result(
    checks: list[dict[str, Any]],
    categories: dict[str, dict[str, float]],
    static_analysis: dict[str, Any],
    performance: dict[str, Any],
) -> dict[str, Any]:
    total = round(sum(c["score"] for c in categories.values()), 2)
    max_score = round(sum(c["max"] for c in categories.values()), 2)
    return {
        "task_id": "conway-life",
        "status": "evaluated",
        "score": total,
        "max_score": max_score,
        "categories": categories,
        "checks": checks,
        "static_analysis": static_analysis,
        "performance": performance,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-dir", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    result = evaluate(Path(args.project_dir).resolve())
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"[eval_conway] Score: {result['score']} / {result['max_score']}")


if __name__ == "__main__":
    main()
