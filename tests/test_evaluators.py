"""Tests for the automated Python & Playwright CI evaluators."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EVALUATORS = ROOT / "evaluators"


def _write_good_tetris(d: Path) -> None:
    d.mkdir(parents=True, exist_ok=True)
    (d / "engine.py").write_text(
        '''"""Reference ASCII Tetris engine for evaluator tests."""
from __future__ import annotations
import random

SHAPES = {
    "I": [[(0, 1), (1, 1), (2, 1), (3, 1)], [(2, 0), (2, 1), (2, 2), (2, 3)], [(0, 2), (1, 2), (2, 2), (3, 2)], [(1, 0), (1, 1), (1, 2), (1, 3)]],
    "O": [[(1, 0), (2, 0), (1, 1), (2, 1)]] * 4,
    "T": [[(1, 0), (0, 1), (1, 1), (2, 1)], [(1, 0), (1, 1), (2, 1), (1, 2)], [(0, 1), (1, 1), (2, 1), (1, 2)], [(1, 0), (0, 1), (1, 1), (1, 2)]],
    "S": [[(1, 0), (2, 0), (0, 1), (1, 1)], [(1, 0), (1, 1), (2, 1), (2, 2)], [(1, 1), (2, 1), (0, 2), (1, 2)], [(0, 0), (0, 1), (1, 1), (1, 2)]],
    "Z": [[(0, 0), (1, 0), (1, 1), (2, 1)], [(2, 0), (1, 1), (2, 1), (1, 2)], [(0, 1), (1, 1), (1, 2), (2, 2)], [(1, 0), (0, 1), (1, 1), (0, 2)]],
    "J": [[(0, 0), (0, 1), (1, 1), (2, 1)], [(1, 0), (2, 0), (1, 1), (1, 2)], [(0, 1), (1, 1), (2, 1), (2, 2)], [(1, 0), (1, 1), (0, 2), (1, 2)]],
    "L": [[(2, 0), (0, 1), (1, 1), (2, 1)], [(1, 0), (1, 1), (1, 2), (2, 2)], [(0, 1), (1, 1), (2, 1), (0, 2)], [(0, 0), (1, 0), (1, 1), (1, 2)]],
}


class Piece:
    def __init__(self, kind: str, x: int, y: int, rot: int = 0) -> None:
        self.kind = kind
        self.x = x
        self.y = y
        self.rot = rot

    def cells(self) -> list[tuple[int, int]]:
        return [(self.x + dx, self.y + dy) for dx, dy in SHAPES[self.kind][self.rot % 4]]


class TetrisGame:
    def __init__(self, width: int = 10, height: int = 20, seed: int | None = None) -> None:
        self.width = width
        self.height = height
        self.rng = random.Random(seed)
        self.board: list[list[str | None]] = [[None for _ in range(width)] for _ in range(height)]
        self.score = 0
        self.lines_cleared = 0
        self.level = 1
        self.game_over = False
        self._bag: list[str] = []
        self.next_piece = self._make_piece(self._draw_kind())
        self.current_piece = self._make_piece(self._draw_kind())

    def _draw_kind(self) -> str:
        if not self._bag:
            self._bag = list(SHAPES.keys())
            self.rng.shuffle(self._bag)
        return self._bag.pop()

    def _make_piece(self, kind: str) -> Piece:
        return Piece(kind, (self.width - 4) // 2, 0, 0)

    def _valid(self, cells: list[tuple[int, int]]) -> bool:
        for x, y in cells:
            if x < 0 or x >= self.width or y < 0 or y >= self.height:
                return False
            if self.board[y][x] is not None:
                return False
        return True

    def move_left(self) -> bool:
        if self.game_over:
            return False
        cand = Piece(self.current_piece.kind, self.current_piece.x - 1, self.current_piece.y, self.current_piece.rot)
        if self._valid(cand.cells()):
            self.current_piece = cand
            return True
        return False

    def move_right(self) -> bool:
        if self.game_over:
            return False
        cand = Piece(self.current_piece.kind, self.current_piece.x + 1, self.current_piece.y, self.current_piece.rot)
        if self._valid(cand.cells()):
            self.current_piece = cand
            return True
        return False

    def rotate_cw(self) -> bool:
        if self.game_over:
            return False
        for dx in (0, -1, 1, -2, 2):
            cand = Piece(self.current_piece.kind, self.current_piece.x + dx, self.current_piece.y, (self.current_piece.rot + 1) % 4)
            if self._valid(cand.cells()):
                self.current_piece = cand
                return True
        return False

    def rotate_ccw(self) -> bool:
        if self.game_over:
            return False
        for dx in (0, 1, -1, 2, -2):
            cand = Piece(self.current_piece.kind, self.current_piece.x + dx, self.current_piece.y, (self.current_piece.rot - 1) % 4)
            if self._valid(cand.cells()):
                self.current_piece = cand
                return True
        return False

    def move_down(self) -> bool:
        if self.game_over:
            return False
        cand = Piece(self.current_piece.kind, self.current_piece.x, self.current_piece.y + 1, self.current_piece.rot)
        if self._valid(cand.cells()):
            self.current_piece = cand
            return True
        self._lock()
        return False

    def step(self) -> bool:
        return self.move_down()

    def tick(self) -> bool:
        return self.move_down()

    def hard_drop(self) -> int:
        if self.game_over:
            return 0
        dist = 0
        while True:
            cand = Piece(self.current_piece.kind, self.current_piece.x, self.current_piece.y + 1, self.current_piece.rot)
            if not self._valid(cand.cells()):
                break
            self.current_piece = cand
            dist += 1
        self.score += dist * 2
        self._lock()
        return dist

    def _lock(self) -> None:
        for x, y in self.current_piece.cells():
            if 0 <= y < self.height and 0 <= x < self.width:
                self.board[y][x] = self.current_piece.kind
        new_rows = [row for row in self.board if any(c is None for c in row)]
        cleared = self.height - len(new_rows)
        if cleared > 0:
            self.board = [[None for _ in range(self.width)] for _ in range(cleared)] + new_rows
            self.lines_cleared += cleared
            pts = {1: 100, 2: 300, 3: 500, 4: 800}.get(cleared, cleared * 200)
            self.score += pts * self.level
            self.level = 1 + (self.lines_cleared // 10)
        self.current_piece = self.next_piece
        self.next_piece = self._make_piece(self._draw_kind())
        if not self._valid(self.current_piece.cells()):
            self.game_over = True

    def render_ascii(self) -> str:
        active = set(self.current_piece.cells())
        lines = ["+" + "-" * (self.width * 2) + "+"]
        for y in range(self.height):
            row_chars = []
            for x in range(self.width):
                if (x, y) in active:
                    row_chars.append("[]")
                elif self.board[y][x] is not None:
                    row_chars.append("##")
                else:
                    row_chars.append(" .")
            lines.append("|" + "".join(row_chars) + "|")
        lines.append("+" + "-" * (self.width * 2) + "+")
        lines.append(f"Score: {self.score}  Level: {self.level}  Lines: {self.lines_cleared}  Next: {self.next_piece.kind}")
        if self.game_over:
            lines.append("GAME OVER")
        return "\\n".join(lines)
''',
        encoding="utf-8",
    )
    (d / "main.py").write_text(
        '''"""CLI entry point for reference ASCII Tetris."""
from __future__ import annotations
import argparse
import json
from engine import TetrisGame


def main() -> None:
    parser = argparse.ArgumentParser(description="ASCII Tetris")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--moves", default="")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    game = TetrisGame(seed=args.seed)
    for tok in [m.strip().upper() for m in args.moves.split(",") if m.strip()]:
        if tok == "L":
            game.move_left()
        elif tok == "R":
            game.move_right()
        elif tok == "CW":
            game.rotate_cw()
        elif tok == "CCW":
            game.rotate_ccw()
        elif tok == "D":
            game.move_down()
        elif tok == "HD":
            game.hard_drop()
        elif tok == "TICK":
            game.step()

    if args.json:
        print(json.dumps({
            "score": game.score,
            "lines_cleared": game.lines_cleared,
            "level": game.level,
            "game_over": game.game_over,
            "board_ascii": game.render_ascii(),
        }))
    else:
        print(game.render_ascii())


if __name__ == "__main__":
    main()
''',
        encoding="utf-8",
    )
    (d / "test_tetris.py").write_text(
        '''import unittest
from engine import TetrisGame

class TestTetris(unittest.TestCase):
    def test_determinism(self):
        self.assertEqual(TetrisGame(seed=1).render_ascii(), TetrisGame(seed=1).render_ascii())

if __name__ == "__main__":
    unittest.main()
''',
        encoding="utf-8",
    )


def _write_good_conway(d: Path) -> None:
    d.mkdir(parents=True, exist_ok=True)
    (d / "engine.py").write_text(
        '''"""Reference Conway's Game of Life engine."""
from __future__ import annotations

PRESETS = {
    "block": ["##", "##"],
    "blinker": ["###"],
    "toad": [".###", "###."],
    "beacon": ["##..", "##..", "..##", "..##"],
    "glider": [".#.", "..#", "###"],
    "lwss": [".#..#", "#....", "#...#", "####."],
    "pulsar": [
        "..###...###..",
        ".............",
        "#....#.#....#",
        "#....#.#....#",
        "#....#.#....#",
        "..###...###..",
        ".............",
        "..###...###..",
        "#....#.#....#",
        "#....#.#....#",
        "#....#.#....#",
        ".............",
        "..###...###..",
    ],
    "gosper_glider_gun": [
        "........................#...........",
        "......................#.#...........",
        "............##......##............##",
        "...........#...#....##............##",
        "##........#.....#...##..............",
        "##........#...#.##....#.#...........",
        "..........#.....#.......#...........",
        "...........#...#....................",
        "............##......................",
    ],
}


class GameOfLife:
    def __init__(self, width: int = 40, height: int = 20, wrap: bool = False, seed: int | None = None) -> None:
        self.width = width
        self.height = height
        self.wrap = wrap
        self.generation = 0
        self.seed = seed
        self.alive: set[tuple[int, int]] = set()

    def set_cell(self, x: int, y: int, alive: bool = True) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            if alive:
                self.alive.add((x, y))
            else:
                self.alive.discard((x, y))

    def get_cell(self, x: int, y: int) -> bool:
        if self.wrap:
            return (x % self.width, y % self.height) in self.alive
        return (x, y) in self.alive

    def load_pattern(self, pattern, offset_x: int = 0, offset_y: int = 0) -> None:
        if isinstance(pattern, str):
            key = pattern.strip().lower()
            if key in PRESETS:
                rows = PRESETS[key]
            else:
                rows = pattern.splitlines()
        else:
            rows = pattern
        for dy, row in enumerate(rows):
            for dx, ch in enumerate(row):
                is_on = ch in ("#", "O", "o", "*", "1", True, 1)
                self.set_cell(offset_x + dx, offset_y + dy, is_on)

    def step(self, n: int = 1) -> None:
        w, h, wrap = self.width, self.height, self.wrap
        for _ in range(n):
            counts: dict[tuple[int, int], int] = {}
            for x, y in self.alive:
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        if dx == 0 and dy == 0:
                            continue
                        nx, ny = x + dx, y + dy
                        if wrap:
                            nx %= w
                            ny %= h
                        elif nx < 0 or nx >= w or ny < 0 or ny >= h:
                            continue
                        counts[(nx, ny)] = counts.get((nx, ny), 0) + 1
            self.alive = {
                cell for cell, cnt in counts.items()
                if cnt == 3 or (cnt == 2 and cell in self.alive)
            }
            self.generation += 1

    def alive_count(self) -> int:
        return len(self.alive)

    def get_grid(self) -> list[list[bool]]:
        return [[(x, y) in self.alive for x in range(self.width)] for y in range(self.height)]

    def is_extinct(self) -> bool:
        return len(self.alive) == 0

    def render_ascii(self) -> str:
        lines = [f"Gen: {self.generation} | Alive: {len(self.alive)}"]
        lines.append("+" + "-" * self.width + "+")
        for y in range(self.height):
            row = "".join("#" if (x, y) in self.alive else "." for x in range(self.width))
            lines.append("|" + row + "|")
        lines.append("+" + "-" * self.width + "+")
        return "\\n".join(lines)
''',
        encoding="utf-8",
    )
    (d / "main.py").write_text(
        '''"""CLI entry point for reference Conway's Game of Life."""
from __future__ import annotations
import argparse
import json
from engine import GameOfLife


def main() -> None:
    parser = argparse.ArgumentParser(description="Conway Game of Life")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--pattern", default="glider")
    parser.add_argument("--width", type=int, default=20)
    parser.add_argument("--height", type=int, default=20)
    parser.add_argument("--steps", type=int, default=0)
    parser.add_argument("--wrap", action="store_true")
    parser.add_argument("--seed", type=int, default=None)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    life = GameOfLife(width=args.width, height=args.height, wrap=args.wrap, seed=args.seed)
    life.load_pattern(args.pattern, offset_x=2, offset_y=2)
    life.step(args.steps)
    if args.json:
        print(json.dumps({
            "generation": life.generation,
            "alive_count": life.alive_count(),
            "width": life.width,
            "height": life.height,
            "wrap": life.wrap,
            "board_ascii": life.render_ascii(),
        }))
    else:
        print(life.render_ascii())


if __name__ == "__main__":
    main()
''',
        encoding="utf-8",
    )


def _write_good_liquid(d: Path) -> None:
    d.mkdir(parents=True, exist_ok=True)
    (d / "index.html").write_text(
        """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Liquid Simulator</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <main class="layout">
    <canvas id="sim" width="760" height="460" aria-label="Liquid simulation viewport"></canvas>
    <section class="controls">
      <button data-control="toggle-play">Pause</button>
      <button data-control="pour">Pour</button>
      <button data-control="reset">Reset</button>
      <label for="grav">Gravity</label>
      <input id="grav" type="range" data-control="gravity" min="0" max="2" step="0.1" value="0.6">
      <label for="visc">Viscosity</label>
      <input id="visc" type="range" data-control="viscosity" min="0.8" max="0.99" step="0.01" value="0.96">
    </section>
  </main>
  <script src="app.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    (d / "styles.css").write_text(
        """:root { --bg: #081320; --fg: #e2f1ff; --accent: #38bdf8; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; }
.layout { display: grid; grid-template-columns: 1fr 260px; gap: 1rem; padding: 1rem; max-width: 1100px; margin: 0 auto; }
canvas { width: 100%; height: auto; background: #0d2137; border-radius: 12px; display: block; }
.controls { display: flex; flex-direction: column; gap: 0.75rem; }
@media (max-width: 768px) { .layout { grid-template-columns: 1fr; } }
""",
        encoding="utf-8",
    )
    (d / "app.js").write_text(
        """const canvas = document.getElementById("sim");
const ctx = canvas.getContext("2d");
let playing = true;
let gravity = 0.6;
let viscosity = 0.96;
let tick = 0;
let particles = [];

function spawn(n, cx = canvas.width * 0.5, cy = 80) {
  for (let i = 0; i < n; i++) {
    particles.push({
      x: cx + (Math.random() - 0.5) * 90,
      y: cy + (Math.random() - 0.5) * 40,
      vx: (Math.random() - 0.5) * 4,
      vy: (Math.random() - 0.5) * 2,
      r: 8 + Math.random() * 5,
    });
  }
}

function reset() {
  particles = [];
  spawn(80);
}
reset();

document.querySelector('[data-control="toggle-play"]').addEventListener("click", (e) => {
  playing = !playing;
  e.currentTarget.textContent = playing ? "Pause" : "Play";
});
document.querySelector('[data-control="pour"]').addEventListener("click", () => spawn(35, canvas.width * 0.4, 50));
document.querySelector('[data-control="reset"]').addEventListener("click", reset);
document.querySelector('[data-control="gravity"]').addEventListener("input", (e) => { gravity = parseFloat(e.target.value); });
document.querySelector('[data-control="viscosity"]').addEventListener("input", (e) => { viscosity = parseFloat(e.target.value); });

let dragging = false;
canvas.addEventListener("pointerdown", (e) => { dragging = true; const r = canvas.getBoundingClientRect(); spawn(15, (e.clientX - r.left) * (canvas.width / r.width), (e.clientY - r.top) * (canvas.height / r.height)); });
canvas.addEventListener("pointermove", (e) => { if (!dragging) return; const r = canvas.getBoundingClientRect(); spawn(6, (e.clientX - r.left) * (canvas.width / r.width), (e.clientY - r.top) * (canvas.height / r.height)); });
window.addEventListener("pointerup", () => { dragging = false; });

window.__LIQUID_SIM__ = { getState: () => ({ playing, particleCount: particles.length, gravity, viscosity, tick }) };

function frame() {
  if (playing) {
    tick++;
    for (const p of particles) {
      p.vy += gravity;
      p.vx *= viscosity;
      p.vy *= viscosity;
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < p.r) { p.x = p.r; p.vx *= -0.7; }
      if (p.x > canvas.width - p.r) { p.x = canvas.width - p.r; p.vx *= -0.7; }
      if (p.y > canvas.height - p.r) { p.y = canvas.height - p.r; p.vy *= -0.55; }
    }
  }
  ctx.fillStyle = "#0b1d30";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const p of particles) {
    ctx.fillStyle = "rgba(56, 189, 248, 0.78)";
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fill();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
""",
        encoding="utf-8",
    )


def test_evaluators_on_reference_and_buggy_fixtures(tmp_path: Path) -> None:
    tetris_dir = tmp_path / "tetris"
    _write_good_tetris(tetris_dir)
    tetris_out = tmp_path / "eval-tetris.json"
    subprocess.run(
        [sys.executable, str(EVALUATORS / "eval_tetris.py"), "--project-dir", str(tetris_dir), "--out", str(tetris_out)],
        check=True,
    )
    t_res = json.loads(tetris_out.read_text(encoding="utf-8"))
    assert t_res["score"] >= 85, t_res

    conway_dir = tmp_path / "conway"
    _write_good_conway(conway_dir)
    conway_out = tmp_path / "eval-conway.json"
    subprocess.run(
        [sys.executable, str(EVALUATORS / "eval_conway.py"), "--project-dir", str(conway_dir), "--out", str(conway_out)],
        check=True,
    )
    c_res = json.loads(conway_out.read_text(encoding="utf-8"))
    assert c_res["score"] >= 85, c_res

    liquid_dir = tmp_path / "liquid"
    _write_good_liquid(liquid_dir)
    liquid_out = tmp_path / "eval-liquid.json"
    shots_dir = tmp_path / "shots"
    subprocess.run(
        ["node", str(EVALUATORS / "eval_liquid.mjs"), "--project-dir", str(liquid_dir), "--out", str(liquid_out), "--screenshots-dir", str(shots_dir)],
        check=True,
    )
    l_res = json.loads(liquid_out.read_text(encoding="utf-8"))
    assert l_res["score"] >= 85, l_res
    assert (shots_dir / "desktop.png").is_file()
    assert (shots_dir / "mobile.png").is_file()

    # Negative test: missing files should cleanly score 0 without crashing
    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    bad_out = tmp_path / "bad.json"
    subprocess.run(
        [sys.executable, str(EVALUATORS / "eval_tetris.py"), "--project-dir", str(empty_dir), "--out", str(bad_out)],
        check=True,
    )
    assert json.loads(bad_out.read_text(encoding="utf-8"))["score"] < 20
