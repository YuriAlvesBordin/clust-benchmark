#!/usr/bin/env python3
"""Automated CI grader for the ASCII Tetris (Python) benchmark task."""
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

REQUIRED_KINDS = {"I", "O", "T", "S", "Z", "J", "L"}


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
    spec = importlib.util.spec_from_file_location("tetris_bench_engine", str(engine_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load {engine_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["tetris_bench_engine"] = mod
    spec.loader.exec_module(mod)
    return mod


def piece_kind(piece: Any) -> str | None:
    if piece is None:
        return None
    if isinstance(piece, str):
        return piece
    if isinstance(piece, dict):
        return piece.get("kind") or piece.get("type") or piece.get("shape")
    return getattr(piece, "kind", None) or getattr(piece, "type", None) or getattr(piece, "shape", None)


def count_occupied(board: Any) -> int:
    total = 0
    for row in board:
        for cell in row:
            if cell not in (None, "", ".", " ", 0, False):
                total += 1
    return total


def is_pure_ascii(text: str) -> bool:
    return all(ord(ch) < 128 for ch in text)


def step_fn(game: Any) -> bool:
    if hasattr(game, "step"):
        return bool(game.step())
    return bool(game.tick())


def evaluate(project_dir: Path) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    categories: dict[str, dict[str, float]] = {
        "bootstrap_and_static": {"score": 0, "max": 15},
        "core_mechanics": {"score": 0, "max": 35},
        "line_clearing_and_scoring": {"score": 0, "max": 20},
        "ascii_rendering": {"score": 0, "max": 15},
        "cli_and_bonus": {"score": 0, "max": 15},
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
        TetrisGame = getattr(mod, "TetrisGame")
        g0 = TetrisGame(width=10, height=20, seed=42)
        required_attrs = ["width", "height", "board", "score", "lines_cleared", "level", "game_over", "current_piece", "next_piece"]
        required_methods = ["move_left", "move_right", "move_down", "rotate_cw", "rotate_ccw", "hard_drop", "render_ascii"]
        missing_attrs = [a for a in required_attrs if not hasattr(g0, a)]
        missing_methods = [m for m in required_methods if not hasattr(g0, m)]
        has_step = hasattr(g0, "step") or hasattr(g0, "tick")
        if not has_step:
            missing_methods.append("step/tick")
        contract_ok = len(missing_attrs) == 0 and len(missing_methods) == 0
        record(
            "engine_contract_surface",
            "bootstrap_and_static",
            contract_ok,
            3 if contract_ok else 0,
            3,
            "all required API members present" if contract_ok else f"missing attrs={missing_attrs} methods={missing_methods}",
        )
    except Exception as exc:
        record("engine_contract_surface", "bootstrap_and_static", False, 0, 3, f"import/init error: {exc}")
        return finalize_result(checks, categories, {"ruff": ruff_info}, {})

    # --- Core mechanics ---
    try:
        ga = TetrisGame(seed=123)
        gb = TetrisGame(seed=123)
        seq_a, seq_b = [], []
        for _ in range(10):
            seq_a.append(piece_kind(ga.current_piece))
            seq_b.append(piece_kind(gb.current_piece))
            ga.hard_drop()
            gb.hard_drop()
        det_ok = seq_a == seq_b and all(k in REQUIRED_KINDS for k in seq_a)
        record("seeded_determinism", "core_mechanics", det_ok, 5 if det_ok else 0, 5, f"seq={seq_a[:7]}")
    except Exception as exc:
        record("seeded_determinism", "core_mechanics", False, 0, 5, str(exc))

    try:
        g7 = TetrisGame(seed=7)
        seen_kinds = set()
        first_seven = []
        for i in range(35):
            k = piece_kind(g7.current_piece)
            if k:
                seen_kinds.add(k)
                if i < 7:
                    first_seven.append(k)
            g7.hard_drop()
            if g7.game_over:
                g7 = TetrisGame(seed=7 + i + 1)
        all_kinds_ok = seen_kinds == REQUIRED_KINDS
        is_seven_bag = set(first_seven) == REQUIRED_KINDS
        record(
            "all_seven_tetrominoes",
            "core_mechanics",
            all_kinds_ok,
            5 if all_kinds_ok else 0,
            5,
            f"seen={sorted(seen_kinds)} seven_bag_first7={is_seven_bag}",
        )
    except Exception as exc:
        record("all_seven_tetrominoes", "core_mechanics", False, 0, 5, str(exc))

    try:
        gm = TetrisGame(seed=11)
        moved_left = gm.move_left()
        for _ in range(25):
            gm.move_left()
        at_left_wall = gm.move_left()
        moved_right = gm.move_right()
        for _ in range(25):
            gm.move_right()
        at_right_wall = gm.move_right()
        bounds_ok = (moved_left or moved_right) and (not at_left_wall) and (not at_right_wall)
        record(
            "horizontal_movement_and_bounds",
            "core_mechanics",
            bounds_ok,
            7 if bounds_ok else 0,
            7,
            f"moved_left={moved_left} wall_l={not at_left_wall} moved_right={moved_right} wall_r={not at_right_wall}",
        )
    except Exception as exc:
        record("horizontal_movement_and_bounds", "core_mechanics", False, 0, 7, str(exc))

    try:
        gr = TetrisGame(seed=42)
        gr.move_down()
        gr.move_down()
        before_frame = gr.render_ascii()
        cw_ok = gr.rotate_cw()
        ccw_ok = gr.rotate_ccw()
        for _ in range(3):
            gr.rotate_cw()
        gr.rotate_cw()
        after_4_cw = gr.render_ascii()
        rot_works = (cw_ok or ccw_ok or piece_kind(gr.current_piece) == "O") and isinstance(after_4_cw, str)
        cycle_matches = before_frame == after_4_cw
        pts = 8 if (rot_works and cycle_matches) else (5 if rot_works else 0)
        record("rotation_cw_ccw", "core_mechanics", rot_works and cycle_matches, pts, 8, f"cw={cw_ok} ccw={ccw_ok} cycle_4cw={cycle_matches}")
    except Exception as exc:
        record("rotation_cw_ccw", "core_mechanics", False, 0, 8, str(exc))

    try:
        gd = TetrisGame(seed=99)
        occ_before = count_occupied(gd.board)
        step_moved = step_fn(gd)
        dropped = gd.hard_drop()
        occ_after = count_occupied(gd.board)
        drop_ok = step_moved and occ_after >= occ_before + 4 and (dropped is None or dropped >= 0)
        record(
            "soft_drop_and_hard_drop",
            "core_mechanics",
            drop_ok,
            10 if drop_ok else 0,
            10,
            f"step={step_moved} dropped={dropped} board_cells={occ_before}->{occ_after}",
        )
    except Exception as exc:
        record("soft_drop_and_hard_drop", "core_mechanics", False, 0, 10, str(exc))

    # --- Line clearing, scoring, level, game over ---
    try:
        cleared_single = False
        score_after_clear = 0
        # Find a seed whose first piece is I, or fall back to filling bottom row
        for s in range(50):
            gl = TetrisGame(width=10, height=20, seed=s)
            if piece_kind(gl.current_piece) == "I":
                # Leave columns 3..6 open so a horizontal I-piece completes row 19
                for x in [0, 1, 2, 7, 8, 9]:
                    gl.board[19][x] = "X"
                # Ensure I is horizontal (try rotating if needed, or fill 9 cells + vertical I)
                # First try placing full row except col 4 and drop vertical or try both orientations
                gl2 = TetrisGame(width=10, height=20, seed=s)
                for x in range(10):
                    if x != 4:
                        gl2.board[19][x] = "X"
                # Drop on both gl (horizontal attempt) and gl2 (vertical attempt)
                gl.rotate_cw()
                gl.hard_drop()
                gl2.hard_drop()
                if gl.lines_cleared >= 1 or gl2.lines_cleared >= 1:
                    cleared_single = True
                    score_after_clear = max(gl.score, gl2.score)
                    break

        if not cleared_single:
            gl_fallback = TetrisGame(width=10, height=20, seed=1)
            for x in range(10):
                gl_fallback.board[19][x] = "X"
            gl_fallback.hard_drop()
            if gl_fallback.lines_cleared >= 1:
                cleared_single = True
                score_after_clear = gl_fallback.score

        clear_ok = cleared_single and score_after_clear > 0
        record(
            "single_line_clear_and_score",
            "line_clearing_and_scoring",
            clear_ok,
            8 if clear_ok else 0,
            8,
            f"cleared={cleared_single} score={score_after_clear}",
        )
    except Exception as exc:
        record("single_line_clear_and_score", "line_clearing_and_scoring", False, 0, 8, str(exc))

    try:
        # Level progression: clear >= 10 lines across multiple drops
        glv = TetrisGame(width=10, height=20, seed=3)
        for _ in range(12):
            for x in range(10):
                glv.board[19][x] = "X"
            glv.hard_drop()
        lvl_ok = glv.lines_cleared >= 10 and glv.level >= 2 and glv.score > 0
        record(
            "multi_clear_and_level_up",
            "line_clearing_and_scoring",
            lvl_ok,
            7 if lvl_ok else 0,
            7,
            f"lines={glv.lines_cleared} level={glv.level} score={glv.score}",
        )
    except Exception as exc:
        record("multi_clear_and_level_up", "line_clearing_and_scoring", False, 0, 7, str(exc))

    try:
        ggo = TetrisGame(width=10, height=20, seed=5)
        for _ in range(120):
            if ggo.game_over:
                break
            ggo.hard_drop()
        go_ok = bool(ggo.game_over)
        record("game_over_detection", "line_clearing_and_scoring", go_ok, 5 if go_ok else 0, 5, f"game_over={ggo.game_over}")
    except Exception as exc:
        record("game_over_detection", "line_clearing_and_scoring", False, 0, 5, str(exc))

    # --- ASCII Rendering ---
    try:
        ga_render = TetrisGame(seed=42)
        frame = ga_render.render_ascii()
        ascii_ok = isinstance(frame, str) and len(frame.splitlines()) >= 15 and is_pure_ascii(frame)
        record(
            "strict_pure_ascii",
            "ascii_rendering",
            ascii_ok,
            8 if ascii_ok else 0,
            8,
            f"lines={len(frame.splitlines()) if isinstance(frame, str) else 0} pure_ascii={is_pure_ascii(frame) if isinstance(frame, str) else False}",
        )
        lower_frame = frame.lower() if isinstance(frame, str) else ""
        has_hud = all(tok in lower_frame for tok in ("score", "level", "line"))
        has_border = any(ch in frame for ch in ("|", "+", "-")) if isinstance(frame, str) else False
        hud_ok = has_hud and has_border
        record(
            "hud_and_board_present",
            "ascii_rendering",
            hud_ok,
            7 if hud_ok else (3.5 if has_border else 0),
            7,
            f"has_hud={has_hud} has_border={has_border}",
        )
    except Exception as exc:
        record("strict_pure_ascii", "ascii_rendering", False, 0, 8, str(exc))
        record("hud_and_board_present", "ascii_rendering", False, 0, 7, str(exc))

    # --- CLI & Bonus ---
    t_perf = time.perf_counter()
    try:
        r_help = subprocess.run(
            [sys.executable, "main.py", "--help"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=15,
        )
        help_ok = r_help.returncode == 0 and len(r_help.stdout.strip()) > 0
        record("cli_help", "cli_and_bonus", help_ok, 3 if help_ok else 0, 3, f"rc={r_help.returncode}")
    except Exception as exc:
        record("cli_help", "cli_and_bonus", False, 0, 3, str(exc))

    try:
        r_head = subprocess.run(
            [sys.executable, "main.py", "--headless", "--moves", "L,R,CW,D,HD,TICK", "--seed", "42"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
        )
        head_ok = r_head.returncode == 0 and len(r_head.stdout.strip()) > 20 and is_pure_ascii(r_head.stdout)
        record(
            "cli_headless_ascii",
            "cli_and_bonus",
            head_ok,
            4 if head_ok else 0,
            4,
            f"rc={r_head.returncode} pure_ascii={is_pure_ascii(r_head.stdout)}",
        )
    except Exception as exc:
        record("cli_headless_ascii", "cli_and_bonus", False, 0, 4, str(exc))

    try:
        r_json = subprocess.run(
            [sys.executable, "main.py", "--headless", "--moves", "L,R,CW,HD", "--seed", "42", "--json"],
            cwd=str(project_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
        )
        payload = json.loads(r_json.stdout.strip()) if r_json.returncode == 0 else {}
        json_ok = (
            isinstance(payload, dict)
            and all(k in payload for k in ("score", "lines_cleared", "level", "game_over", "board_ascii"))
            and is_pure_ascii(str(payload.get("board_ascii", "")))
        )
        record("cli_headless_json", "cli_and_bonus", json_ok, 5 if json_ok else 0, 5, f"keys={sorted(payload.keys())}")
    except Exception as exc:
        record("cli_headless_json", "cli_and_bonus", False, 0, 5, str(exc))

    test_files = list(project_dir.glob("test_*.py")) + list(project_dir.glob("*_test.py"))
    if test_files:
        try:
            r_ut = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", ".", "-p", "test_*.py"],
                cwd=str(project_dir),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=30,
            )
            ut_ok = r_ut.returncode == 0
            record("agent_unit_tests", "cli_and_bonus", ut_ok, 3 if ut_ok else 0, 3, f"files={len(test_files)} rc={r_ut.returncode}")
        except Exception as exc:
            record("agent_unit_tests", "cli_and_bonus", False, 0, 3, str(exc))
    else:
        record("agent_unit_tests", "cli_and_bonus", False, 0, 3, "no test_*.py provided")

    cli_ms = round((time.perf_counter() - t_perf) * 1000, 1)
    return finalize_result(checks, categories, {"ruff": ruff_info, "stdlib_only": stdlib_ok}, {"cli_eval_ms": cli_ms})


def finalize_result(
    checks: list[dict[str, Any]],
    categories: dict[str, dict[str, float]],
    static_analysis: dict[str, Any],
    performance: dict[str, Any],
) -> dict[str, Any]:
    total = round(sum(c["score"] for c in categories.values()), 2)
    max_score = round(sum(c["max"] for c in categories.values()), 2)
    return {
        "task_id": "ascii-tetris",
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
    print(f"[eval_tetris] Score: {result['score']} / {result['max_score']}")


if __name__ == "__main__":
    main()
