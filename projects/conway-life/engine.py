"""
Conway's Game of Life Engine
Pure Python 3.10+ standard library only.
"""

from __future__ import annotations
import json
import random
from typing import Literal


# Built-in patterns as multi-line strings
BUILTIN_PATTERNS = {
    "block": [
        "##",
        "##",
    ],
    "blinker": [
        "###",
    ],
    "toad": [
        ".###",
        "###.",
    ],
    "beacon": [
        "##..",
        "##..",
        "..##",
        "..##",
    ],
    "glider": [
        ".#.",
        "..#",
        "###",
    ],
    "lwss": [
        "#...#",
        "....#",
        "....#",
        "####.",
    ],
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

# Character mappings for pattern parsing
ALIVE_CHARS = {"#", "O", "*", "1", "@", "X"}
DEAD_CHARS = {".", " ", "0", "-"}


class GameOfLife:
    """
    Conway's Game of Life cellular automaton engine.

    Attributes:
        width: Grid width (columns)
        height: Grid height (rows)
        generation: Current generation number (starts at 0)
        wrap: Whether to use toroidal (wrap-around) boundaries
    """

    __slots__ = ("_width", "_height", "generation", "wrap", "_grid", "_next_grid")

    def __init__(
        self,
        width: int = 40,
        height: int = 20,
        wrap: bool = False,
        seed: int | None = None,
    ) -> None:
        if width <= 0 or height <= 0:
            raise ValueError("width and height must be positive")
        self._width = width
        self._height = height
        self.generation = 0
        self.wrap = wrap
        self._grid = [[False] * width for _ in range(height)]
        self._next_grid = [[False] * width for _ in range(height)]

        if seed is not None:
            random.seed(seed)

    # --- Properties ---
    @property
    def width(self) -> int:
        return self._width

    @width.setter
    def width(self, value: int) -> None:
        if value <= 0:
            raise ValueError("width must be positive")
        self._width = value

    @property
    def height(self) -> int:
        return self._height

    @height.setter
    def height(self, value: int) -> None:
        if value <= 0:
            raise ValueError("height must be positive")
        self._height = value

    # --- Core cell access ---
    def set_cell(self, x: int, y: int, alive: bool = True) -> None:
        """Set cell (x, y) to alive/dead. Coordinates: 0 <= x < width, 0 <= y < height."""
        if 0 <= x < self.width and 0 <= y < self.height:
            self._grid[y][x] = alive

    def get_cell(self, x: int, y: int) -> bool:
        """Return True if cell (x, y) is alive. Returns False for out-of-bounds when wrap=False."""
        if self.wrap:
            x = x % self.width
            y = y % self.height
            return self._grid[y][x]
        if 0 <= x < self.width and 0 <= y < self.height:
            return self._grid[y][x]
        return False

    # --- Neighbor counting ---
    def _count_neighbors(self, x: int, y: int) -> int:
        """Count live neighbors of cell (x, y) using Moore neighborhood."""
        count = 0
        if self.wrap:
            # Toroidal: use modulo arithmetic
            for dy in (-1, 0, 1):
                ny = (y + dy) % self.height
                for dx in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    nx = (x + dx) % self.width
                    if self._grid[ny][nx]:
                        count += 1
        else:
            # Finite: bounds checking
            y_min = max(0, y - 1)
            y_max = min(self.height, y + 2)
            x_min = max(0, x - 1)
            x_max = min(self.width, x + 2)
            for ny in range(y_min, y_max):
                row = self._grid[ny]
                for nx in range(x_min, x_max):
                    if nx == x and ny == y:
                        continue
                    if row[nx]:
                        count += 1
        return count

    # --- Simulation step ---
    def step(self, n: int = 1) -> None:
        """Advance simulation by n generations using simultaneous B3/S23 updates."""
        if n <= 0:
            return
        for _ in range(n):
            # Compute next generation
            for y in range(self.height):
                next_row = self._next_grid[y]
                for x in range(self.width):
                    neighbors = self._count_neighbors(x, y)
                    alive = self._grid[y][x]
                    # B3/S23 rules
                    if alive:
                        next_row[x] = neighbors == 2 or neighbors == 3
                    else:
                        next_row[x] = neighbors == 3
            # Swap grids
            self._grid, self._next_grid = self._next_grid, self._grid
            self.generation += 1

    # --- Grid queries ---
    def alive_count(self) -> int:
        """Return total number of live cells."""
        return sum(sum(row) for row in self._grid)

    def get_grid(self) -> list[list[bool]]:
        """Return a height x width 2D list of booleans (grid[y][x])."""
        return [row[:] for row in self._grid]

    def is_extinct(self) -> bool:
        """Return True if no live cells remain."""
        return self.alive_count() == 0

    def is_stable(self) -> bool:
        """Return True if the grid is identical to the next generation (still life or extinct)."""
        # Compute next generation without advancing
        for y in range(self.height):
            for x in range(self.width):
                neighbors = self._count_neighbors(x, y)
                alive = self._grid[y][x]
                next_alive = (neighbors == 3) or (alive and neighbors == 2)
                if next_alive != alive:
                    return False
        return True

    # --- Pattern loading ---
    def load_pattern(
        self,
        pattern: str | list[list[bool | int | str]],
        offset_x: int = 0,
        offset_y: int = 0,
    ) -> None:
        """
        Load a pattern at (offset_x, offset_y).

        Args:
            pattern: Either a built-in pattern name (str), a multi-line ASCII string,
                     or a 2D list/tuple of booleans/ints/chars.
            offset_x: X offset for pattern placement
            offset_y: Y offset for pattern placement
        """
        if isinstance(pattern, str):
            # Check for built-in pattern name (case-insensitive)
            key = pattern.strip().lower()
            if key in BUILTIN_PATTERNS:
                pattern_data = BUILTIN_PATTERNS[key]
            else:
                # Treat as multi-line ASCII string
                pattern_data = pattern.strip("\n").split("\n")
        else:
            pattern_data = pattern

        # Parse pattern data
        for dy, row in enumerate(pattern_data):
            y = offset_y + dy
            if not (0 <= y < self.height):
                continue
            for dx, cell in enumerate(row):
                x = offset_x + dx
                if not (0 <= x < self.width):
                    continue
                if isinstance(cell, str):
                    self._grid[y][x] = cell in ALIVE_CHARS
                elif isinstance(cell, (bool, int)):
                    self._grid[y][x] = bool(cell)
                else:
                    self._grid[y][x] = bool(cell)

    def load_rle(self, rle_str: str, offset_x: int = 0, offset_y: int = 0) -> None:
        """
        Load a pattern from RLE (Run Length Encoded) format.

        Supports basic RLE: numbers for counts, 'b' for dead, 'o' for alive,
        '$' for newline, '!' for end. Case-insensitive.
        """
        rle_str = rle_str.strip()
        # Remove header lines starting with '#' or 'x'
        lines = [ln for ln in rle_str.split("\n") if not ln.startswith(("#", "x"))]
        rle_data = "".join(lines)

        x = offset_x
        y = offset_y
        count = 0

        for ch in rle_data:
            ch = ch.lower()
            if ch.isdigit():
                count = count * 10 + int(ch)
            elif ch == "b":
                cnt = count if count > 0 else 1
                x += cnt
                count = 0
            elif ch == "o":
                cnt = count if count > 0 else 1
                for _ in range(cnt):
                    if 0 <= x < self.width and 0 <= y < self.height:
                        self._grid[y][x] = True
                    x += 1
                count = 0
            elif ch == "$":
                cnt = count if count > 0 else 1
                y += cnt
                x = offset_x
                count = 0
            elif ch == "!":
                break

    def randomize(self, density: float = 0.3, seed: int | None = None) -> None:
        """Fill grid randomly with given density (0.0 to 1.0)."""
        if not 0.0 <= density <= 1.0:
            raise ValueError("density must be between 0.0 and 1.0")
        if seed is not None:
            random.seed(seed)
        for y in range(self.height):
            row = self._grid[y]
            for x in range(self.width):
                row[x] = random.random() < density

    # --- ASCII Rendering ---
    def render_ascii(self, alive_char: str = "#", dead_char: str = ".") -> str:
        """
        Return a pure-ASCII bordered representation with generation and alive count.
        Uses only printable ASCII (ord < 128) and newlines.
        """
        # Validate ASCII chars
        for ch in (alive_char, dead_char):
            if ord(ch) >= 128 or ch == "\n":
                raise ValueError("render characters must be printable ASCII")

        top_border = "+" + "-" * self.width + "+"
        bottom_border = "+" + "-" * self.width + "+"
        lines = [top_border]

        for y in range(self.height):
            row = self._grid[y]
            line = "|" + "".join(alive_char if cell else dead_char for cell in row) + "|"
            lines.append(line)

        lines.append(bottom_border)
        lines.append(f"Generation: {self.generation}  Alive: {self.alive_count()}  Size: {self.width}x{self.height}  Wrap: {self.wrap}")

        return "\n".join(lines)

    # --- JSON serialization ---
    def to_json(self) -> dict:
        """Return a JSON-serializable dictionary of the current state."""
        return {
            "generation": self.generation,
            "alive_count": self.alive_count(),
            "width": self.width,
            "height": self.height,
            "wrap": self.wrap,
            "board_ascii": self.render_ascii(),
            "grid": self.get_grid(),
        }

    def __str__(self) -> str:
        return self.render_ascii()

    def __repr__(self) -> str:
        return f"GameOfLife(width={self.width}, height={self.height}, generation={self.generation}, wrap={self.wrap})"


# Convenience function for quick simulations
def run_simulation(
    pattern: str = "glider",
    width: int = 40,
    height: int = 20,
    steps: int = 10,
    wrap: bool = False,
    seed: int | None = None,
) -> GameOfLife:
    """Create a GameOfLife, load pattern, run steps, and return the game."""
    game = GameOfLife(width, height, wrap, seed)
    game.load_pattern(pattern)
    game.step(steps)
    return game