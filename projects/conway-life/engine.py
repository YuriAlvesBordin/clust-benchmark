"""
Conway's Game of Life Engine

Pure Python 3.10+ standard library implementation.
High-performance cellular automaton with ASCII rendering.
"""

import json
import random
import sys
from typing import Any


# Built-in patterns
BUILTIN_PATTERNS = {
    "block": [
        "##",
        "##"
    ],
    "blinker": [
        "###"
    ],
    "toad": [
        ".###",
        "###."
    ],
    "beacon": [
        "##..",
        "##..",
        "..##",
        "..##"
    ],
    "glider": [
        ".#.",
        "..#",
        "###"
    ],
    "lwss": [
        "..##",
        "#..#",
        "#..#",
        "####"
    ],
    "pulsar": [
        "  ###   ###  ",
        "  #   # #   # ",
        "  #   # #   # ",
        "  #   # #   # ",
        "#           #   #",
        "#           #   #",
        "#           #   #",
        "#           #   #",
        "  #   # #   # ",
        "  #   # #   # ",
        "  #   # #   # ",
        "  ###   ###  "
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
        "............##......................"
    ]
}


def _parse_ascii_pattern(pattern_str: str) -> list[list[bool]]:
    """Parse an ASCII pattern string into a 2D boolean grid."""
    lines = pattern_str.strip().split('\n')
    grid = []
    alive_chars = {'#', 'O', '*', '1'}
    for line in lines:
        row = []
        for ch in line:
            if ch in alive_chars:
                row.append(True)
            elif ch in {'.', ' ', '0'}:
                row.append(False)
            else:
                # Unknown char, treat as dead
                row.append(False)
        grid.append(row)
    return grid


def _parse_2d_pattern(pattern: list) -> list[list[bool]]:
    """Parse a 2D list/tuple pattern into a 2D boolean grid."""
    grid = []
    for row in pattern:
        bool_row = []
        for cell in row:
            if isinstance(cell, bool):
                bool_row.append(cell)
            elif isinstance(cell, int):
                bool_row.append(cell != 0)
            elif isinstance(cell, str):
                bool_row.append(cell in {'#', 'O', '*', '1', 'true', 'True', '1'})
            else:
                bool_row.append(bool(cell))
        grid.append(bool_row)
    return grid


class GameOfLife:
    """
    Conway's Game of Life simulator.
    
    Attributes:
        width: Grid width (default 40)
        height: Grid height (default 20)
        generation: Current generation number (starts at 0)
        wrap: Whether to use toroidal boundary conditions (default False)
    """
    
    def __init__(self, width: int = 40, height: int = 20, wrap: bool = False, seed: int | None = None):
        """
        Initialize a new Game of Life grid.
        
        Args:
            width: Grid width (default 40)
            height: Grid height (default 20)
            wrap: Use toroidal wrap-around edges (default False)
            seed: Random seed for reproducibility (default None)
        """
        if width <= 0 or height <= 0:
            raise ValueError("Width and height must be positive")
        
        self.width = width
        self.height = height
        self.wrap = wrap
        self.generation = 0
        self._rng = random.Random(seed)
        
        # Use a 1D list for better cache performance
        # grid[y * width + x] = True/False
        self._grid = [False] * (width * height)
        self._next_grid = [False] * (width * height)
        
        # Precompute neighbor offsets for faster neighbor counting
        self._neighbor_offsets = [
            -width - 1, -width, -width + 1,  # top row
            -1, +1,                          # middle row
            width - 1, width, width + 1      # bottom row
        ]
        
        # For wrap mode, precompute wrapped indices
        if wrap:
            self._wrapped_indices = self._precompute_wrapped_indices()
    
    def _precompute_wrapped_indices(self) -> list[list[int]]:
        """Precompute wrapped neighbor indices for each cell."""
        wrapped = []
        for y in range(self.height):
            for x in range(self.width):
                neighbors = []
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        if dx == 0 and dy == 0:
                            continue
                        wx = (x + dx) % self.width
                        wy = (y + dy) % self.height
                        neighbors.append(wy * self.width + wx)
                wrapped.append(neighbors)
        return wrapped
    
    def _index(self, x: int, y: int) -> int:
        """Convert (x, y) to 1D index."""
        return y * self.width + x
    
    def _in_bounds(self, x: int, y: int) -> bool:
        """Check if coordinates are in bounds."""
        return 0 <= x < self.width and 0 <= y < self.height
    
    def set_cell(self, x: int, y: int, alive: bool = True) -> None:
        """
        Set cell (x, y) alive or dead.
        
        Args:
            x: X coordinate (0 <= x < width)
            y: Y coordinate (0 <= y < height)
            alive: True for alive, False for dead
        """
        if not self._in_bounds(x, y):
            raise IndexError(f"Coordinates ({x}, {y}) out of bounds")
        self._grid[self._index(x, y)] = alive
    
    def get_cell(self, x: int, y: int) -> bool:
        """
        Get cell state at (x, y).
        
        Args:
            x: X coordinate
            y: Y coordinate
            
        Returns:
            True if alive, False if dead or out of bounds (when wrap=False)
        """
        if self.wrap:
            x = x % self.width
            y = y % self.height
            return self._grid[self._index(x, y)]
        if not self._in_bounds(x, y):
            return False
        return self._grid[self._index(x, y)]
    
    def load_pattern(self, pattern: str | list, offset_x: int = 0, offset_y: int = 0) -> None:
        """
        Load a pattern into the grid.
        
        Args:
            pattern: Either a built-in pattern name (str) or a 2D pattern (list/tuple/str)
            offset_x: X offset for pattern placement
            offset_y: Y offset for pattern placement
        """
        # Clear the grid first
        self._grid = [False] * (self.width * self.height)
        
        if isinstance(pattern, str):
            # Check if it's a built-in pattern name
            pattern_lower = pattern.lower().strip()
            if pattern_lower in BUILTIN_PATTERNS:
                pattern_grid = _parse_ascii_pattern('\n'.join(BUILTIN_PATTERNS[pattern_lower]))
            else:
                # Treat as ASCII pattern string
                pattern_grid = _parse_ascii_pattern(pattern)
        else:
            # Treat as 2D list/tuple
            pattern_grid = _parse_2d_pattern(pattern)
        
        # Place pattern at offset
        for py, row in enumerate(pattern_grid):
            for px, alive in enumerate(row):
                if alive:
                    x = offset_x + px
                    y = offset_y + py
                    if self.wrap:
                        x = x % self.width
                        y = y % self.height
                    if self._in_bounds(x, y):
                        self._grid[self._index(x, y)] = True
    
    def load_rle(self, rle_str: str, offset_x: int = 0, offset_y: int = 0) -> None:
        """
        Load an RLE (Run Length Encoded) pattern.
        
        Args:
            rle_str: RLE pattern string
            offset_x: X offset for pattern placement
            offset_y: Y offset for pattern placement
        """
        # Clear the grid first
        self._grid = [False] * (self.width * self.height)
        
        # Parse RLE
        lines = rle_str.strip().split('\n')
        pattern_lines = []
        
        for line in lines:
            line = line.strip()
            if line.startswith('#') or not line:
                continue
            if line.startswith('x ='):
                # Header line, skip
                continue
            pattern_lines.append(line)
        
        rle_data = ''.join(pattern_lines)
        if rle_data.endswith('!'):
            rle_data = rle_data[:-1]
        
        # Parse RLE data
        x, y = 0, 0
        count = ''
        
        for ch in rle_data:
            if ch.isdigit():
                count += ch
            elif ch in 'bo$':
                n = int(count) if count else 1
                if ch == 'b':
                    # Dead cells
                    x += n
                elif ch == 'o':
                    # Live cells
                    for _ in range(n):
                        gx = offset_x + x
                        gy = offset_y + y
                        if self.wrap:
                            gx = gx % self.width
                            gy = gy % self.height
                        if self._in_bounds(gx, gy):
                            self._grid[self._index(gx, gy)] = True
                        x += 1
                elif ch == '$':
                    # New line
                    y += n
                    x = 0
                count = ''
            elif ch == '!':
                break
    
    def step(self, n: int = 1) -> None:
        """
        Advance the simulation by n generations.
        
        Args:
            n: Number of generations to advance (default 1)
        """
        for _ in range(n):
            if self.wrap:
                self._step_wrap()
            else:
                self._step_finite()
            self.generation += 1
            # Swap grids
            self._grid, self._next_grid = self._next_grid, self._grid
    
    def _step_finite(self) -> None:
        """Single step with finite (dead) boundaries."""
        w, h = self.width, self.height
        grid = self._grid
        next_grid = self._next_grid
        
        # Clear next grid
        for i in range(len(next_grid)):
            next_grid[i] = False
        
        for y in range(h):
            for x in range(w):
                idx = y * w + x
                alive = grid[idx]
                
                # Count live neighbors
                count = 0
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        if dx == 0 and dy == 0:
                            continue
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < w and 0 <= ny < h:
                            if grid[ny * w + nx]:
                                count += 1
                
                # Apply Conway rules: B3/S23
                if alive:
                    next_grid[idx] = (count == 2 or count == 3)
                else:
                    next_grid[idx] = (count == 3)
    
    def _step_wrap(self) -> None:
        """Single step with toroidal wrap-around boundaries."""
        grid = self._grid
        next_grid = self._next_grid
        wrapped = self._wrapped_indices
        
        # Clear next grid
        for i in range(len(next_grid)):
            next_grid[i] = False
        
        for idx, neighbors in enumerate(wrapped):
            alive = grid[idx]
            count = 0
            for n_idx in neighbors:
                if grid[n_idx]:
                    count += 1
            
            # Apply Conway rules: B3/S23
            if alive:
                next_grid[idx] = (count == 2 or count == 3)
            else:
                next_grid[idx] = (count == 3)
    
    def alive_count(self) -> int:
        """Return total number of live cells."""
        return sum(1 for cell in self._grid if cell)
    
    def get_grid(self) -> list[list[bool]]:
        """Return a height x width 2D list of booleans (grid[y][x])."""
        grid_2d = []
        for y in range(self.height):
            row = []
            for x in range(self.width):
                row.append(self._grid[y * self.width + x])
            grid_2d.append(row)
        return grid_2d
    
    def render_ascii(self) -> str:
        """
        Return a pure-ASCII bordered representation including generation number
        and alive cell count.
        """
        lines = []
        alive = self.alive_count()
        
        # Top border
        top = '+' + '-' * self.width + '+'
        lines.append(top)
        lines.append(f'| Generation: {self.generation}  Alive: {alive} |')
        lines.append(top)
        
        # Grid rows
        for y in range(self.height):
            row = '|'
            for x in range(self.width):
                idx = y * self.width + x
                row += '#' if self._grid[idx] else ' '
            row += '|'
            lines.append(row)
        
        # Bottom border
        lines.append(top)
        
        return '\n'.join(lines)
    
    def is_extinct(self) -> bool:
        """Check if all cells are dead."""
        return self.alive_count() == 0
    
    def is_stable(self) -> bool:
        """
        Check if the pattern is stable (no changes in next generation).
        Returns True if the next generation would be identical to current.
        """
        # Create a temporary copy and step it
        w, h = self.width, self.height
        current = self._grid[:]
        
        if self.wrap:
            # Compute next state for wrap mode
            for idx, neighbors in enumerate(self._wrapped_indices):
                alive = current[idx]
                count = sum(1 for n_idx in neighbors if current[n_idx])
                if alive:
                    if not (count == 2 or count == 3):
                        return False
                else:
                    if count == 3:
                        return False
        else:
            # Compute next state for finite mode
            for y in range(h):
                for x in range(w):
                    idx = y * w + x
                    alive = current[idx]
                    count = 0
                    for dy in (-1, 0, 1):
                        for dx in (-1, 0, 1):
                            if dx == 0 and dy == 0:
                                continue
                            nx, ny = x + dx, y + dy
                            if 0 <= nx < w and 0 <= ny < h:
                                if current[ny * w + nx]:
                                    count += 1
                    if alive:
                        if not (count == 2 or count == 3):
                            return False
                    else:
                        if count == 3:
                            return False
        return True
    
    def to_json(self) -> dict:
        """Export state as JSON-serializable dictionary."""
        return {
            'generation': self.generation,
            'alive_count': self.alive_count(),
            'width': self.width,
            'height': self.height,
            'wrap': self.wrap,
            'board_ascii': self.render_ascii()
        }


def _demo():
    """Quick demonstration when run directly."""
    game = GameOfLife(40, 20)
    game.load_pattern('glider', 1, 1)
    print("Initial state:")
    print(game.render_ascii())
    print()
    
    for i in range(10):
        game.step()
        print(f"After {i+1} step(s):")
        print(game.render_ascii())
        print()


if __name__ == '__main__':
    _demo()