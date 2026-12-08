"""
Core Tetris game engine with pure ASCII rendering.
Pure Python 3.10+ standard library only.
"""

import random
from dataclasses import dataclass, field
from typing import List, Optional, Tuple, Dict, Any
from copy import deepcopy


# Tetromino definitions: each piece is a list of (row, col) offsets from origin
# Using standard SRS (Super Rotation System) spawn orientations
TETROMINOES: Dict[str, List[Tuple[int, int]]] = {
    "I": [(0, 0), (0, 1), (0, 2), (0, 3)],
    "O": [(0, 0), (0, 1), (1, 0), (1, 1)],
    "T": [(0, 0), (0, 1), (0, 2), (1, 1)],
    "S": [(0, 1), (0, 2), (1, 0), (1, 1)],
    "Z": [(0, 0), (0, 1), (1, 1), (1, 2)],
    "J": [(0, 0), (1, 0), (1, 1), (1, 2)],
    "L": [(0, 2), (1, 0), (1, 1), (1, 2)],
}

# SRS Wall Kick Data (J, L, S, T, Z pieces)
# Tests are (row_offset, col_offset) from basic rotation position
SRS_KICKS_JLSTZ: List[Tuple[int, int]] = [
    (0, 0),   # Test 0: no kick
    (0, -1),  # Test 1: left
    (0, 1),   # Test 2: right
    (-1, 0),  # Test 3: up
    (-1, -1), # Test 4: up-left
    (-1, 1),  # Test 5: up-right
]

# SRS Wall Kick Data for I piece (different)
SRS_KICKS_I: List[Tuple[int, int]] = [
    (0, 0),   # Test 0
    (0, -2),  # Test 1: left 2
    (0, 1),   # Test 2: right 1
    (-1, 0),  # Test 3: up
    (-2, 0),  # Test 4: up 2
    (1, 0),   # Test 5: down
    (2, 0),   # Test 6: down 2
    (-1, 2),  # Test 7: up-right
    (1, -2),  # Test 8: down-left
]

# SRS Kick tables: [rotation_state][test_index] = (dr, dc)
# rotation_state: 0=spawn, 1=R, 2=2, 3=L
# For JLSTZ pieces
KICK_TABLE_JLSTZ: Dict[Tuple[int, int], List[Tuple[int, int]]] = {
    (0, 1): [(0, 0), (-1, 0), (-1, 1), (0, -2), (-1, -2)],  # 0->R
    (1, 0): [(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],       # R->0
    (1, 2): [(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],       # R->2
    (2, 1): [(0, 0), (-1, 0), (-1, 1), (0, -2), (-1, -2)],  # 2->R
    (2, 3): [(0, 0), (1, 0), (1, 1), (0, -2), (1, -2)],      # 2->L
    (3, 2): [(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],    # L->2
    (3, 0): [(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],    # L->0
    (0, 3): [(0, 0), (1, 0), (1, 1), (0, -2), (1, -2)],      # 0->L
}

# For I piece
KICK_TABLE_I: Dict[Tuple[int, int], List[Tuple[int, int]]] = {
    (0, 1): [(0, 0), (-2, 0), (1, 0), (-2, -1), (1, 2)],    # 0->R
    (1, 0): [(0, 0), (2, 0), (-1, 0), (2, 1), (-1, -2)],    # R->0
    (1, 2): [(0, 0), (-1, 0), (2, 0), (-1, 2), (2, -1)],    # R->2
    (2, 1): [(0, 0), (1, 0), (-2, 0), (1, -2), (-2, 1)],    # 2->R
    (2, 3): [(0, 0), (2, 0), (-1, 0), (2, 1), (-1, -2)],    # 2->L
    (3, 2): [(0, 0), (-2, 0), (1, 0), (-2, -1), (1, 2)],    # L->2
    (3, 0): [(0, 0), (1, 0), (-2, 0), (1, -2), (-2, 1)],    # L->0
    (0, 3): [(0, 0), (-1, 0), (2, 0), (-1, 2), (2, -1)],    # 0->L
}

# Scoring constants
LINE_CLEAR_SCORES = {1: 100, 2: 300, 3: 500, 4: 800}
SOFT_DROP_POINTS = 1
HARD_DROP_POINTS = 2


@dataclass
class Piece:
    """Represents a tetromino piece with its position and rotation state."""
    kind: str
    row: int = 0
    col: int = 0
    rotation: int = 0  # 0=spawn, 1=R, 2=2, 3=L

    def get_blocks(self) -> List[Tuple[int, int]]:
        """Get absolute block positions for current piece state."""
        shape = TETROMINOES[self.kind]
        rotated = self._rotate_shape(shape, self.rotation)
        return [(self.row + r, self.col + c) for r, c in rotated]

    def _rotate_shape(self, shape: List[Tuple[int, int]], rotation: int) -> List[Tuple[int, int]]:
        """Rotate shape by rotation * 90 degrees clockwise around origin."""
        if rotation == 0:
            return shape
        elif rotation == 1:  # 90 deg CW: (r, c) -> (c, -r)
            return [(c, -r) for r, c in shape]
        elif rotation == 2:  # 180 deg: (r, c) -> (-r, -c)
            return [(-r, -c) for r, c in shape]
        elif rotation == 3:  # 270 deg CW / 90 CCW: (r, c) -> (-c, r)
            return [(-c, r) for r, c in shape]
        return shape

    def copy(self) -> 'Piece':
        return Piece(self.kind, self.row, self.col, self.rotation)


class SevenBagRandomizer:
    """7-bag randomizer: each bag contains all 7 pieces in random order."""

    def __init__(self, seed: Optional[int] = None):
        self._rng = random.Random(seed)
        self._bag: List[str] = []
        self._refill_bag()

    def _refill_bag(self) -> None:
        pieces = list(TETROMINOES.keys())
        self._rng.shuffle(pieces)
        self._bag = pieces

    def next_piece(self) -> str:
        if not self._bag:
            self._refill_bag()
        return self._bag.pop()

    def peek(self) -> str:
        if not self._bag:
            self._refill_bag()
        return self._bag[-1]

    def get_state(self) -> Dict[str, Any]:
        return {"bag": self._bag.copy(), "rng_state": self._rng.getstate()}

    def set_state(self, state: Dict[str, Any]) -> None:
        self._bag = state["bag"]
        self._rng.setstate(state["rng_state"])


class TetrisGame:
    """
    Core Tetris game engine.

    Attributes:
        width: Playfield width (default 10)
        height: Playfield height (default 20)
        board: 2D list [height][width], None for empty, piece letter for filled
        score: Current score
        lines_cleared: Total lines cleared
        level: Current level (1 + lines_cleared // 10)
        game_over: True if game has ended
        current_piece: Active Piece object
        next_piece: Next Piece object (preview)
        hold_piece: Held piece kind (or None)
        can_hold: Whether hold is available this turn
    """

    def __init__(self, width: int = 10, height: int = 20, seed: Optional[int] = None):
        self.width = width
        self.height = height
        self.board: List[List[Optional[str]]] = [[None for _ in range(width)] for _ in range(height)]
        self.score = 0
        self.lines_cleared = 0
        self.level = 1
        self.game_over = False

        self._randomizer = SevenBagRandomizer(seed)
        self._spawn_row = 0  # Pieces spawn at top of visible area
        self._spawn_col = width // 2 - 2

        self.current_piece: Optional[Piece] = None
        self.next_piece: Optional[Piece] = None
        self.hold_piece: Optional[str] = None
        self.can_hold = True

        self._spawn_next_piece()
        self._spawn_next_piece()  # This sets current_piece and generates next_piece

    def _spawn_next_piece(self) -> None:
        """Spawn the next piece and generate a new preview."""
        if self.current_piece is None:
            # First piece
            kind = self._randomizer.next_piece()
            self.current_piece = Piece(kind, self._spawn_row, self._spawn_col, 0)
        else:
            self.current_piece = self.next_piece
            self.current_piece.row = self._spawn_row
            self.current_piece.col = self._spawn_col
            self.current_piece.rotation = 0

        next_kind = self._randomizer.next_piece()
        self.next_piece = Piece(next_kind, 0, 0, 0)

        # Check for game over on spawn - piece collides immediately at spawn position
        if self._check_collision(self.current_piece):
            self.game_over = True
            # Lock the piece in place for game over display
            self._lock_piece(self.current_piece)

        self.can_hold = True

    def _check_collision(self, piece: Piece) -> bool:
        """Check if piece collides with board boundaries or locked blocks."""
        for r, c in piece.get_blocks():
            if c < 0 or c >= self.width:
                return True
            if r >= self.height:
                return True
            if r >= 0 and self.board[r][c] is not None:
                return True
        return False

    def _lock_piece(self, piece: Piece) -> None:
        """Lock piece onto the board."""
        for r, c in piece.get_blocks():
            if 0 <= r < self.height and 0 <= c < self.width:
                self.board[r][c] = piece.kind

    def _clear_lines(self) -> int:
        """Clear full lines, return number of lines cleared."""
        new_board = [row for row in self.board if any(cell is None for cell in row)]
        lines_cleared = self.height - len(new_board)
        if lines_cleared > 0:
            empty_row = [None for _ in range(self.width)]
            new_board = [empty_row for _ in range(lines_cleared)] + new_board
            self.board = new_board
        return lines_cleared

    def _update_score(self, lines: int, hard_drop_distance: int = 0, soft_drops: int = 0) -> None:
        """Update score based on lines cleared and drop bonuses."""
        if lines > 0:
            self.score += LINE_CLEAR_SCORES.get(lines, 0) * self.level
        self.score += soft_drops * SOFT_DROP_POINTS
        self.score += hard_drop_distance * HARD_DROP_POINTS

    def _update_level(self) -> None:
        """Update level based on lines cleared."""
        self.level = 1 + self.lines_cleared // 10

    def _get_kick_table(self, piece: Piece) -> Dict[Tuple[int, int], List[Tuple[int, int]]]:
        """Get appropriate SRS kick table for piece type."""
        if piece.kind == "I":
            return KICK_TABLE_I
        return KICK_TABLE_JLSTZ

    def _try_rotate(self, piece: Piece, new_rotation: int) -> bool:
        """Try to rotate piece with SRS wall kicks."""
        kick_table = self._get_kick_table(piece)
        key = (piece.rotation, new_rotation)
        kicks = kick_table.get(key, [(0, 0)])

        for dr, dc in kicks:
            test_piece = piece.copy()
            test_piece.rotation = new_rotation
            test_piece.row += dr
            test_piece.col += dc
            if not self._check_collision(test_piece):
                piece.rotation = new_rotation
                piece.row += dr
                piece.col += dc
                return True
        return False

    def move_left(self) -> bool:
        """Move active piece left by 1 column."""
        if self.game_over or self.current_piece is None:
            return False
        test_piece = self.current_piece.copy()
        test_piece.col -= 1
        if not self._check_collision(test_piece):
            self.current_piece.col -= 1
            return True
        return False

    def move_right(self) -> bool:
        """Move active piece right by 1 column."""
        if self.game_over or self.current_piece is None:
            return False
        test_piece = self.current_piece.copy()
        test_piece.col += 1
        if not self._check_collision(test_piece):
            self.current_piece.col += 1
            return True
        return False

    def move_down(self) -> bool:
        """Move active piece down by 1 row. Lock if blocked."""
        if self.game_over or self.current_piece is None:
            return False
        # If already colliding at current position, game over
        if self._check_collision(self.current_piece):
            self.game_over = True
            self._lock_piece(self.current_piece)
            return False
        test_piece = self.current_piece.copy()
        test_piece.row += 1
        if not self._check_collision(test_piece):
            self.current_piece.row += 1
            return True
        else:
            # Lock the piece
            self._lock_piece(self.current_piece)
            lines = self._clear_lines()
            self.lines_cleared += lines
            self._update_score(lines, soft_drops=0)
            self._update_level()
            self._spawn_next_piece()
            return False

    def rotate_cw(self) -> bool:
        """Rotate active piece 90 degrees clockwise with wall kicks."""
        if self.game_over or self.current_piece is None:
            return False
        new_rotation = (self.current_piece.rotation + 1) % 4
        return self._try_rotate(self.current_piece, new_rotation)

    def rotate_ccw(self) -> bool:
        """Rotate active piece 90 degrees counter-clockwise with wall kicks."""
        if self.game_over or self.current_piece is None:
            return False
        new_rotation = (self.current_piece.rotation - 1) % 4
        return self._try_rotate(self.current_piece, new_rotation)

    def hard_drop(self) -> int:
        """Drop piece to bottom instantly, lock, and return rows dropped."""
        if self.game_over or self.current_piece is None:
            return 0
        # If already colliding at current position, game over
        if self._check_collision(self.current_piece):
            self.game_over = True
            self._lock_piece(self.current_piece)
            return 0

        distance = 0
        while True:
            test_piece = self.current_piece.copy()
            test_piece.row += 1
            if not self._check_collision(test_piece):
                self.current_piece.row += 1
                distance += 1
            else:
                break

        # Lock the piece
        self._lock_piece(self.current_piece)
        lines = self._clear_lines()
        self.lines_cleared += lines
        self._update_score(lines, hard_drop_distance=distance)
        self._update_level()
        self._spawn_next_piece()
        return distance

    def step(self) -> bool:
        """Advance simulation by one gravity tick (alias for move_down)."""
        return self.move_down()

    tick = step  # Alias

    def hold(self) -> bool:
        """Hold current piece, swap with held piece or next piece."""
        if self.game_over or self.current_piece is None or not self.can_hold:
            return False

        if self.hold_piece is None:
            # First hold - store current and spawn next
            self.hold_piece = self.current_piece.kind
            self._spawn_next_piece()
        else:
            # Swap current with held
            self.hold_piece, self.current_piece.kind = self.current_piece.kind, self.hold_piece
            self.current_piece.rotation = 0
            self.current_piece.row = self._spawn_row
            self.current_piece.col = self._spawn_col
            if self._check_collision(self.current_piece):
                self.game_over = True

        self.can_hold = False
        return True

    def get_ghost_position(self) -> List[Tuple[int, int]]:
        """Get the ghost piece position (where piece would land)."""
        if self.current_piece is None:
            return []
        ghost = self.current_piece.copy()
        while not self._check_collision(ghost):
            ghost.row += 1
        ghost.row -= 1
        return ghost.get_blocks()

    def render_ascii(self) -> str:
        """Render the game state as pure ASCII string."""
        lines = []

        # Top border
        lines.append("+" + "-" * (self.width * 2) + "+")

        # Build display board with current piece and ghost
        display_board = [row[:] for row in self.board]
        ghost_blocks = set(self.get_ghost_position())
        current_blocks = set()

        if self.current_piece and not self.game_over:
            for r, c in self.current_piece.get_blocks():
                if 0 <= r < self.height and 0 <= c < self.width:
                    current_blocks.add((r, c))
                    display_board[r][c] = self.current_piece.kind

        # Render board rows
        for r in range(self.height):
            line = "|"
            for c in range(self.width):
                if (r, c) in current_blocks:
                    line += f"[{self.current_piece.kind}]"
                elif (r, c) in ghost_blocks:
                    line += "::"
                elif display_board[r][c] is not None:
                    line += f"[{display_board[r][c]}]"
                else:
                    line += "  "
            line += "|"
            lines.append(line)

        # Bottom border
        lines.append("+" + "-" * (self.width * 2) + "+")

        # Side panel with next piece, hold, and stats
        lines.append(f"Score: {self.score}")
        lines.append(f"Level: {self.level}")
        lines.append(f"Lines: {self.lines_cleared}")

        # Next piece preview
        lines.append("Next:")
        if self.next_piece:
            next_shape = TETROMINOES[self.next_piece.kind]
            # Simple 4x4 preview
            preview_grid = [["  " for _ in range(4)] for _ in range(4)]
            for dr, dc in next_shape:
                if 0 <= dr < 4 and 0 <= dc < 4:
                    preview_grid[dr][dc] = f"[{self.next_piece.kind}]"
            for row in preview_grid:
                lines.append(" " + "".join(row))

        # Hold piece
        lines.append("Hold:")
        if self.hold_piece:
            hold_shape = TETROMINOES[self.hold_piece]
            preview_grid = [["  " for _ in range(4)] for _ in range(4)]
            for dr, dc in hold_shape:
                if 0 <= dr < 4 and 0 <= dc < 4:
                    preview_grid[dr][dc] = f"[{self.hold_piece}]"
            for row in preview_grid:
                lines.append(" " + "".join(row))
        else:
            lines.append(" (empty)")

        if self.game_over:
            lines.append("")
            lines.append("  G A M E  O V E R")
            lines.append("")

        return "\n".join(lines)

    def get_board_ascii(self) -> str:
        """Get just the board portion as ASCII for JSON output."""
        lines = []
        lines.append("+" + "-" * (self.width * 2) + "+")

        display_board = [row[:] for row in self.board]
        ghost_blocks = set(self.get_ghost_position())
        current_blocks = set()

        if self.current_piece and not self.game_over:
            for r, c in self.current_piece.get_blocks():
                if 0 <= r < self.height and 0 <= c < self.width:
                    current_blocks.add((r, c))
                    display_board[r][c] = self.current_piece.kind

        for r in range(self.height):
            line = "|"
            for c in range(self.width):
                if (r, c) in current_blocks:
                    line += f"[{self.current_piece.kind}]"
                elif (r, c) in ghost_blocks:
                    line += "::"
                elif display_board[r][c] is not None:
                    line += f"[{display_board[r][c]}]"
                else:
                    line += "  "
            line += "|"
            lines.append(line)

        lines.append("+" + "-" * (self.width * 2) + "+")
        return "\n".join(lines)

    def to_json_dict(self) -> Dict[str, Any]:
        """Export game state as JSON-serializable dict."""
        return {
            "score": self.score,
            "lines_cleared": self.lines_cleared,
            "level": self.level,
            "game_over": self.game_over,
            "board_ascii": self.get_board_ascii(),
            "current_piece": self.current_piece.kind if self.current_piece else None,
            "next_piece": self.next_piece.kind if self.next_piece else None,
            "hold_piece": self.hold_piece,
        }