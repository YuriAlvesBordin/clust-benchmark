# Task: ASCII Tetris in Python

Build a complete, playable, well-tested **ASCII Tetris** game in pure Python inside the current working directory.

## Constraints
- **Pure Python 3.10+ standard library only** (`os`, `sys`, `random`, `time`, `json`, `argparse`, `dataclasses`, `typing`, etc.). Do **not** use `pip`, `pygame`, `curses`-only hard dependencies on Windows, or any third-party packages.
- All rendered board/frame output MUST use **strict printable ASCII characters only** (`ord(c) < 128` plus `\n` newlines). Do **not** use Unicode box-drawing characters (`┌─┐│`), block elements (`█`, `▓`), or emojis anywhere in `render_ascii()` or CLI ASCII output.
- Create at least:
  - `engine.py`: Core game state, physics, collision, line clearing, scoring, and pure-ASCII rendering.
  - `main.py`: CLI entry point supporting both interactive terminal play and deterministic headless execution.
  - Optional: helper modules and unit tests (`test_*.py` using `unittest`).

## Required `engine.py` API Contract
Expose a class `TetrisGame(width=10, height=20, seed=None)` with:

### Attributes / Properties
- `width` (`int`, default `10`)
- `height` (`int`, default `20`)
- `board` (2D list of `height` rows x `width` columns; empty cells are `None` or `""` or `"."` or `0`, occupied cells are non-empty truthy values such as the piece letter `"I"`, `"O"`, `"T"`, `"S"`, `"Z"`, `"J"`, `"L"`)
- `score` (`int`, starts at `0`)
- `lines_cleared` (`int`, starts at `0`)
- `level` (`int`, starts at `1`)
- `game_over` (`bool`, starts at `False`)
- `current_piece` (object or dict exposing `.kind` or `["kind"]` in `{"I", "O", "T", "S", "Z", "J", "L"}`)
- `next_piece` (object or dict exposing `.kind` or `["kind"]` in `{"I", "O", "T", "S", "Z", "J", "L"}`)

### Methods
- `move_left() -> bool`: Move active piece 1 column left if valid; return whether moved.
- `move_right() -> bool`: Move active piece 1 column right if valid; return whether moved.
- `move_down() -> bool`: Move active piece 1 row down if valid; if blocked, lock piece, clear full lines, update score/lines/level, and spawn next piece (setting `game_over = True` if spawn collides). Return `True` if moved down, `False` if locked or game over.
- `rotate_cw() -> bool`: Rotate active piece 90 degrees clockwise (with wall kicks if applicable). Return whether rotated.
- `rotate_ccw() -> bool`: Rotate active piece 90 degrees counter-clockwise. Return whether rotated.
- `hard_drop() -> int`: Drop active piece straight down until collision, lock it immediately, clear lines, update score/lines/level, spawn next piece, and return rows dropped (or `>= 0`).
- `step() -> bool` (and alias `tick()`): Advance simulation by one gravity tick (equivalent to `move_down()`).
- `render_ascii() -> str`: Return a pure-ASCII multi-line string showing the bordered playfield (`+`, `-`, `|`), active piece, locked blocks, next piece preview, `Score`, `Level`, `Lines`, and `GAME OVER` when `game_over` is `True`.

## Required `main.py` CLI Contract
- `python main.py --help` must print usage and exit with code `0`.
- `python main.py --headless --moves "L,R,CW,CCW,D,HD,TICK,HOLD" --seed 42 [--json]`:
  - Runs the comma-separated move sequence non-interactively without blocking for stdin or clearing the screen with infinite loops.
  - Supported move tokens (case-insensitive): `L` (left), `R` (right), `CW` (rotate_cw), `CCW` (rotate_ccw), `D` (move_down), `HD` (hard_drop), `TICK` (step), `HOLD` (optional hold).
  - Without `--json`: prints the final `render_ascii()` frame cleanly and exits `0`.
  - With `--json`: prints a single valid JSON object to stdout containing at least `score`, `lines_cleared`, `level`, `game_over`, and `board_ascii`, and exits `0`.
- Interactive mode (when `--headless` is omitted) should provide a playable ASCII terminal experience.

## Bonus Features Encouraged
- 7-bag tetromino randomizer (every 7 pieces contains all of `I, O, T, S, Z, J, L`)
- SRS-style wall kicks
- Ghost piece preview (`:` or `.` or similar pure-ASCII marker)
- Hold piece slot (`hold()`)
- Classic Tetris scoring (1/2/3/4 line clear bonuses scaled by level + soft/hard drop points)
- Comprehensive `unittest` suite in `test_tetris.py` (all passing)

Verify your implementation runs cleanly with Python before finishing.
