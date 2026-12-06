# Task: Conway's Game of Life in Python

Build a complete, accurate, high-performance **Conway's Game of Life** simulator in pure Python inside the current working directory.

## Constraints
- **Pure Python 3.10+ standard library only**. Do **not** use `pip` or any third-party packages.
- All ASCII rendering MUST use **strict printable ASCII characters only** (`ord(c) < 128` plus `\n` newlines).
- Create at least:
  - `engine.py`: Core cellular automaton engine, preset loader, boundary handling, and pure-ASCII renderer.
  - `main.py`: CLI entry point supporting both interactive terminal simulation and deterministic headless execution.
  - Optional: helper modules and unit tests (`test_*.py` using `unittest`).

## Required `engine.py` API Contract
Expose a class `GameOfLife(width=40, height=20, wrap=False, seed=None)` with:

### Attributes / Properties
- `width` (`int`, default `40`)
- `height` (`int`, default `20`)
- `generation` (`int`, starts at `0`, increments by `1` per step)
- `wrap` (`bool`, default `False`; `False` = finite dead-border grid, `True` = toroidal wrap-around edges)

### Methods
- `set_cell(x: int, y: int, alive: bool = True) -> None`: Set cell `(x, y)` where `0 <= x < width` and `0 <= y < height`.
- `get_cell(x: int, y: int) -> bool`: Return `True` if `(x, y)` is alive, `False` if dead (or out of bounds when `wrap=False`).
- `load_pattern(pattern, offset_x: int = 0, offset_y: int = 0) -> None`:
  - If `pattern` is a `str` matching a built-in preset name (case-insensitive, e.g. `block`, `blinker`, `toad`, `beacon`, `glider`, `pulsar`, `lwss`, `gosper_glider_gun`), load that preset at `(offset_x, offset_y)`.
  - If `pattern` is a multi-line ASCII string (using `#` / `O` / `*` / `1` for alive and `.` / ` ` / `0` for dead) or a 2D list/tuple of booleans/ints/chars, load it at `(offset_x, offset_y)`.
- `step(n: int = 1) -> None`: Advance the simulation by `n` generations using **simultaneous** Conway B3/S23 updates (birth on 3 live neighbors, survival on 2 or 3 live neighbors, death otherwise).
- `alive_count() -> int`: Return total number of live cells.
- `get_grid() -> list[list[bool]]`: Return a `height` x `width` 2D list of booleans (`grid[y][x]`).
- `render_ascii() -> str`: Return a pure-ASCII bordered representation including generation number and alive cell count.

## Required `main.py` CLI Contract
- `python main.py --help` must print usage and exit with code `0`.
- `python main.py --headless --pattern <name> --width <W> --height <H> --steps <N> [--wrap] [--seed <S>] [--json]`:
  - Loads the named preset (or supports `--random <density>` when `--pattern random` is used), advances `N` steps, and exits `0` without blocking for stdin.
  - Without `--json`: prints the final `render_ascii()` output cleanly.
  - With `--json`: prints a single valid JSON object to stdout containing at least `generation`, `alive_count`, `width`, `height`, `wrap`, and `board_ascii`.
- Interactive mode (when `--headless` is omitted) should animate generations cleanly in the terminal.

## Bonus Features Encouraged
- RLE pattern parser (`load_rle(rle_str, offset_x=0, offset_y=0)`)
- Cycle/extinction/stability detection (`is_extinct()`, `is_stable()`)
- Fast sparse/bitboard or optimized neighbor counting (capable of `80x40` for `100` generations in well under 0.5s)
- Comprehensive `unittest` suite in `test_life.py` (all passing)

Verify your implementation runs cleanly with Python before finishing.
