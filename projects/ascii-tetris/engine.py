"""
Core Tetris game engine with pure ASCII rendering.
Implements 7-bag randomizer, SRS wall kicks, ghost piece, hold, and classic scoring.
"""

import random
from dataclasses import dataclass
from typing import Optional, List, Tuple, Dict, Any


# Tetromino definitions: each piece is a list of (row, col) coordinates relative to origin
# Origin is at the center of rotation for most pieces (2,2 in 4x4 grid)
TETROMINOES: Dict[str, List[Tuple[int, int]]] = {
    "I": [(0, 1), (1, 1), (2, 1), (3, 1)],
    "O": [(1, 1), (1, 2), (2, 1), (2, 2)],
    "T": [(1, 0), (1, 1), (1, 2), (2, 1)],
    "S": [(1, 1), (1, 2), (2, 0), (2, 1)],
    "Z": [(1, 0), (1, 1), (2, 1), (2, 2)],
    "J": [(0, 0), (1, 0), (2, 0), (2, 1)],
    "L": [(0, 1), (1, 1), (2, 1), (2, 2)],
}

# SRS Wall Kick Data (J, L, S, T, Z pieces)
# Tests are (row_offset, col_offset) from the basic rotation position
# Format: from_rotation_state -> list of (dr, dc) kicks to try
# Rotation states: 0=spawn, 1=right, 2=2, 3=left
SRS_KICKS_JLSTZ: Dict[Tuple[int, int], List[Tuple[int, int]]] = {
    (0, 1): [(0, 0), (-1, 0), (-1, 1), (0, -2), (-1, -2)],
    (1, 0): [(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],
    (1, 2): [(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],
    (2, 1): [(0, 0), (-1, 0), (-1, 1), (0, -2), (-1, -2)],
    (2, 3): [(0, 0), (1, 0), (1, 1), (0, -2), (1, -2)],
    (3, 2): [(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],
    (3, 0): [(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],
    (0, 3): [(0, 0), (1, 0), (1, 1), (0, -2), (1, -2)],
}

# SRS Wall Kick Data for I piece
SRS_KICKS_I: Dict[Tuple[int, int], List[Tuple[int, int]]] = {
    (0, 1): [(0, 0), (-2, 0), (1, 0), (-2, -1), (1, 2)],
    (1, 0): [(0, 0), (2, 0), (-1, 0), (2, 1), (-1, -2)],
    (1, 2): [(0, 0), (-1, 0), (2, 0), (-1, 2), (2, -1)],
    (2, 1): [(0, 0), (1, 0), (-2, 0), (1, -2), (-2, 1)],
    (2, 3): [(0, 0), (2, 0), (-1, 0), (2, 1), (-1, -2)],
    (3, 2): [(0, 0), (-2, 0), (1, 0), (-2, -1), (1, 2)],
    (3, 0): [(0, 0), (1, 0), (-2, 0), (1, -2), (-2, 1)],
    (0, 3): [(0, 0), (-1, 0), (2, 0), (-1, 2), (2, -1)],
}

# Piece display characters
PIECE_CHARS: Dict[str, str] = {
    "I": "I",
    "O": "O",
    "T": "T",
    "S": "S",
    "Z": "Z",
    "J": "J",
    "L": "L",
}

GHOST_CHAR = ":"
EMPTY_CHAR = "."


@dataclass
class Piece:
    """Represents a tetromino piece with its position and rotation."""
    kind: str
    row: int = 0
    col: int = 0
    rotation: int = 0  # 0, 1, 2, 3
    
    def get_blocks(self) -> List[Tuple[int, int]]:
        """Get absolute board coordinates of all blocks in this piece."""
        shape = TETROMINOES[self.kind]
        blocks = []
        for r, c in shape:
            # Apply rotation
            for _ in range(self.rotation):
                r, c = -c, r  # Rotate 90 deg CW around origin (0,0) then adjust
            blocks.append((self.row + r, self.col + c))
        return blocks
    
    def rotated_cw(self) -> "Piece":
        """Return a new piece rotated 90 degrees clockwise."""
        return Piece(self.kind, self.row, self.col, (self.rotation + 1) % 4)
    
    def rotated_ccw(self) -> "Piece":
        """Return a new piece rotated 90 degrees counter-clockwise."""
        return Piece(self.kind, self.row, self.col, (self.rotation + 3) % 4)
    
    def moved(self, dr: int, dc: int) -> "Piece":
        """Return a new piece moved by dr rows and dc columns."""
        return Piece(self.kind, self.row + dr, self.col + dc, self.rotation)


class BagRandomizer:
    """7-bag randomizer: every 7 pieces contains all 7 tetrominoes."""
    
    def __init__(self, seed: Optional[int] = None):
        self.rng = random.Random(seed)
        self.bag: List[str] = []
        self._refill()
    
    def _refill(self) -> None:
        """Refill the bag with all 7 pieces in random order."""
        pieces = list(TETROMINOES.keys())
        self.rng.shuffle(pieces)
        self.bag = pieces
    
    def next(self) -> str:
        """Get the next piece from the bag."""
        if not self.bag:
            self._refill()
        return self.bag.pop()
    
    def peek(self) -> str:
        """Peek at the next piece without removing it."""
        if not self.bag:
            self._refill()
        return self.bag[-1]


class TetrisGame:
    """
    Core Tetris game engine.
    
    Attributes:
        width: Playfield width (default 10)
        height: Playfield height (default 20)
        board: 2D list representing the playfield
        score: Current score
        lines_cleared: Total lines cleared
        level: Current level (1-15+)
        game_over: Whether the game has ended
        current_piece: The currently active piece
        next_piece: The next piece to spawn
        hold_piece: The held piece (or None)
        can_hold: Whether hold is available this turn
    """
    
    # Scoring constants (classic Tetris)
    LINE_SCORES = {1: 40, 2: 100, 3: 300, 4: 1200}
    SOFT_DROP_POINTS = 1
    HARD_DROP_POINTS = 2
    
    def __init__(self, width: int = 10, height: int = 20, seed: Optional[int] = None):
        self.width = width
        self.height = height
        
        # Board: height rows x width cols. None = empty, str = piece kind
        self.board: List[List[Optional[str]]] = [
            [None for _ in range(width)] for _ in range(height)
        ]
        
        self.score = 0
        self.lines_cleared = 0
        self.level = 1
        self.game_over = False
        
        self._randomizer = BagRandomizer(seed)
        self._held_piece: Optional[str] = None
        self._can_hold = True
        
        # Spawn first two pieces
        self.current_piece = self._spawn_piece()
        self.next_piece = Piece(self._randomizer.next())
    
    @property
    def hold_piece(self) -> Optional[str]:
        return self._held_piece
    
    @property
    def can_hold(self) -> bool:
        return self._can_hold
    
    def _spawn_piece(self) -> Piece:
        """Spawn a new piece at the top center."""
        kind = self._randomizer.next()
        # Spawn position: row 0 (or -1 for I piece), centered horizontally
        spawn_row = 0 if kind != "I" else -1
        spawn_col = (self.width - 4) // 2 + 1  # Center in 4-wide spawn area
        piece = Piece(kind, spawn_row, spawn_col, 0)
        
        # Check if spawn collides (game over)
        if self._check_collision(piece):
            self.game_over = True
        
        return piece
    
    def _check_collision(self, piece: Piece) -> bool:
        """Check if piece collides with board boundaries or locked blocks."""
        for r, c in piece.get_blocks():
            # Check horizontal bounds
            if c < 0 or c >= self.width:
                return True
            # Check bottom bound
            if r >= self.height:
                return True
            # Check collision with locked blocks (only if row is in bounds)
            if r >= 0 and self.board[r][c] is not None:
                return True
        return False
    
    def _lock_piece(self, piece: Piece) -> None:
        """Lock the piece onto the board."""
        for r, c in piece.get_blocks():
            if 0 <= r < self.height and 0 <= c < self.width:
                self.board[r][c] = piece.kind
    
    def _clear_lines(self) -> int:
        """Clear full lines and return count of lines cleared."""
        new_board = []
        lines_cleared = 0
        
        for row in self.board:
            if all(cell is not None for cell in row):
                lines_cleared += 1
            else:
                new_board.append(row)
        
        # Add empty rows at top
        for _ in range(lines_cleared):
            new_board.insert(0, [None for _ in range(self.width)])
        
        self.board = new_board
        return lines_cleared
    
    def _update_score(self, lines: int, drop_points: int = 0) -> None:
        """Update score based on lines cleared and drop points."""
        if lines > 0:
            self.score += self.LINE_SCORES.get(lines, 0) * self.level
        self.score += drop_points
        
        self.lines_cleared += lines
        self.level = min(15, self.lines_cleared // 10 + 1)
    
    def _get_kick_table(self, piece: Piece) -> Dict[Tuple[int, int], List[Tuple[int, int]]]:
        """Get the appropriate wall kick table for the piece."""
        return SRS_KICKS_I if piece.kind == "I" else SRS_KICKS_JLSTZ
    
    def _try_wall_kicks(self, piece: Piece, new_rotation: int) -> Optional[Piece]:
        """Try wall kicks for rotation. Returns valid rotated piece or None."""
        kick_table = self._get_kick_table(piece)
        key = (piece.rotation, new_rotation)
        
        if key not in kick_table:
            return None
        
        for dr, dc in kick_table[key]:
            test_piece = Piece(piece.kind, piece.row + dr, piece.col + dc, new_rotation)
            if not self._check_collision(test_piece):
                return test_piece
        
        return None
    
    def move_left(self) -> bool:
        """Move active piece left by 1 column."""
        if self.game_over or self.current_piece is None:
            return False
        
        new_piece = self.current_piece.moved(0, -1)
        if not self._check_collision(new_piece):
            self.current_piece = new_piece
            return True
        return False
    
    def move_right(self) -> bool:
        """Move active piece right by 1 column."""
        if self.game_over or self.current_piece is None:
            return False
        
        new_piece = self.current_piece.moved(0, 1)
        if not self._check_collision(new_piece):
            self.current_piece = new_piece
            return True
        return False
    
    def move_down(self) -> bool:
        """Move active piece down by 1 row. Lock if blocked."""
        if self.game_over or self.current_piece is None:
            return False
        
        new_piece = self.current_piece.moved(1, 0)
        if not self._check_collision(new_piece):
            self.current_piece = new_piece
            return True
        
        # Piece is blocked - lock it
        self._lock_piece(self.current_piece)
        lines = self._clear_lines()
        self._update_score(lines, self.SOFT_DROP_POINTS)
        
        # Spawn next piece
        self.current_piece = self.next_piece
        self.next_piece = Piece(self._randomizer.next())
        self._can_hold = True
        
        if self._check_collision(self.current_piece):
            self.game_over = True
        
        return False
    
    def rotate_cw(self) -> bool:
        """Rotate active piece 90 degrees clockwise with wall kicks."""
        if self.game_over or self.current_piece is None:
            return False
        
        new_rotation = (self.current_piece.rotation + 1) % 4
        test_piece = Piece(
            self.current_piece.kind,
            self.current_piece.row,
            self.current_piece.col,
            new_rotation
        )
        
        if not self._check_collision(test_piece):
            self.current_piece = test_piece
            return True
        
        # Try wall kicks
        kicked = self._try_wall_kicks(self.current_piece, new_rotation)
        if kicked is not None:
            self.current_piece = kicked
            return True
        
        return False
    
    def rotate_ccw(self) -> bool:
        """Rotate active piece 90 degrees counter-clockwise with wall kicks."""
        if self.game_over or self.current_piece is None:
            return False
        
        new_rotation = (self.current_piece.rotation + 3) % 4
        test_piece = Piece(
            self.current_piece.kind,
            self.current_piece.row,
            self.current_piece.col,
            new_rotation
        )
        
        if not self._check_collision(test_piece):
            self.current_piece = test_piece
            return True
        
        # Try wall kicks (reverse direction)
        kick_table = self._get_kick_table(self.current_piece)
        key = (self.current_piece.rotation, new_rotation)
        
        if key in kick_table:
            for dr, dc in kick_table[key]:
                test_piece = Piece(
                    self.current_piece.kind,
                    self.current_piece.row + dr,
                    self.current_piece.col + dc,
                    new_rotation
                )
                if not self._check_collision(test_piece):
                    self.current_piece = test_piece
                    return True
        
        return False
    
    def hard_drop(self) -> int:
        """Drop piece straight down until collision. Returns rows dropped."""
        if self.game_over or self.current_piece is None:
            return 0
        
        rows_dropped = 0
        while True:
            new_piece = self.current_piece.moved(1, 0)
            if self._check_collision(new_piece):
                break
            self.current_piece = new_piece
            rows_dropped += 1
        
        # Lock the piece
        self._lock_piece(self.current_piece)
        lines = self._clear_lines()
        drop_points = rows_dropped * self.HARD_DROP_POINTS
        self._update_score(lines, drop_points)
        
        # Spawn next piece
        self.current_piece = self.next_piece
        self.next_piece = Piece(self._randomizer.next())
        self._can_hold = True
        
        if self._check_collision(self.current_piece):
            self.game_over = True
        
        return rows_dropped
    
    def step(self) -> bool:
        """Advance simulation by one gravity tick (alias for move_down)."""
        return self.move_down()
    
    def tick(self) -> bool:
        """Advance simulation by one gravity tick (alias for move_down)."""
        return self.move_down()
    
    def hold(self) -> bool:
        """Hold the current piece (swap with held piece)."""
        if self.game_over or self.current_piece is None or not self._can_hold:
            return False
        
        if self._held_piece is None:
            # First hold - just store current and spawn next
            self._held_piece = self.current_piece.kind
            self.current_piece = self.next_piece
            self.next_piece = Piece(self._randomizer.next())
        else:
            # Swap
            self._held_piece, self.current_piece.kind = self.current_piece.kind, self._held_piece
            # Reset position and rotation for the new current piece
            spawn_row = 0 if self.current_piece.kind != "I" else -1
            spawn_col = (self.width - 4) // 2 + 1
            self.current_piece = Piece(
                self.current_piece.kind, spawn_row, spawn_col, 0
            )
            if self._check_collision(self.current_piece):
                self.game_over = True
        
        self._can_hold = False
        return True
    
    def get_ghost_position(self) -> Optional[Piece]:
        """Get the ghost piece position (where piece would land)."""
        if self.game_over or self.current_piece is None:
            return None
        
        ghost = Piece(
            self.current_piece.kind,
            self.current_piece.row,
            self.current_piece.col,
            self.current_piece.rotation
        )
        
        while True:
            new_ghost = ghost.moved(1, 0)
            if self._check_collision(new_ghost):
                break
            ghost = new_ghost
        
        return ghost if ghost.row != self.current_piece.row else None
    
    def render_ascii(self) -> str:
        """Render the game state as pure ASCII."""
        lines = []
        
        # Top border
        lines.append("+" + "-" * (self.width * 2) + "+")
        
        # Create a working board with ghost and current piece
        display_board = [row[:] for row in self.board]
        
        # Add ghost piece
        ghost = self.get_ghost_position()
        if ghost:
            for r, c in ghost.get_blocks():
                if 0 <= r < self.height and 0 <= c < self.width:
                    if display_board[r][c] is None:
                        display_board[r][c] = GHOST_CHAR
        
        # Add current piece
        if self.current_piece and not self.game_over:
            for r, c in self.current_piece.get_blocks():
                if 0 <= r < self.height and 0 <= c < self.width:
                    display_board[r][c] = PIECE_CHARS[self.current_piece.kind]
        
        # Render board rows
        for r in range(self.height):
            row_str = "|"
            for c in range(self.width):
                cell = display_board[r][c]
                if cell is None:
                    row_str += EMPTY_CHAR + " "
                elif cell == GHOST_CHAR:
                    row_str += GHOST_CHAR + " "
                else:
                    row_str += cell + " "
            row_str = row_str.rstrip() + "|"
            lines.append(row_str)
        
        # Bottom border
        lines.append("+" + "-" * (self.width * 2) + "+")
        
        # Side panel: Next piece, Hold, Stats
        # Next piece preview
        lines.append("")
        lines.append("NEXT:")
        next_preview = self._render_piece_preview(self.next_piece)
        for line in next_preview:
            lines.append("  " + line)
        
        # Hold piece
        lines.append("")
        lines.append("HOLD:")
        if self._held_piece:
            hold_preview = self._render_piece_preview(Piece(self._held_piece))
            for line in hold_preview:
                lines.append("  " + line)
        else:
            lines.append("  (empty)")
        
        # Stats
        lines.append("")
        lines.append(f"Score:   {self.score}")
        lines.append(f"Level:   {self.level}")
        lines.append(f"Lines:   {self.lines_cleared}")
        
        if self.game_over:
            lines.append("")
            lines.append("  GAME OVER")
        
        return "\n".join(lines)
    
    def _render_piece_preview(self, piece: Piece) -> List[str]:
        """Render a small preview of a piece (4x4 grid)."""
        blocks = piece.get_blocks()
        # Normalize to top-left
        min_r = min(r for r, _ in blocks)
        min_c = min(c for _, c in blocks)
        normalized = [(r - min_r, c - min_c) for r, c in blocks]
        max_r = max(r for r, _ in normalized)
        max_c = max(c for _, c in normalized)
        
        preview = []
        for r in range(max_r + 1):
            row = ""
            for c in range(max_c + 1):
                if (r, c) in normalized:
                    row += PIECE_CHARS[piece.kind] + " "
                else:
                    row += ". "
            preview.append(row.rstrip())
        return preview
    
    def get_board_state(self) -> List[List[Optional[str]]]:
        """Get a copy of the board state for JSON output."""
        return [row[:] for row in self.board]
    
    def to_json_dict(self) -> Dict[str, Any]:
        """Export game state as a JSON-serializable dictionary."""
        return {
            "width": self.width,
            "height": self.height,
            "score": self.score,
            "lines_cleared": self.lines_cleared,
            "level": self.level,
            "game_over": self.game_over,
            "board_ascii": self.render_ascii(),
            "current_piece": self.current_piece.kind if self.current_piece else None,
            "next_piece": self.next_piece.kind if self.next_piece else None,
            "hold_piece": self._held_piece,
        }


def create_game(width: int = 10, height: int = 20, seed: Optional[int] = None) -> TetrisGame:
    """Factory function to create a new TetrisGame."""
    return TetrisGame(width, height, seed)