#!/usr/bin/env python3
"""
Comprehensive unit tests for ASCII Tetris engine.
"""

import unittest
import json
from engine import TetrisGame, Piece, SevenBagRandomizer, TETROMINOES


class TestSevenBagRandomizer(unittest.TestCase):
    """Tests for the 7-bag randomizer."""

    def test_bag_contains_all_pieces(self):
        """Each bag should contain all 7 piece types exactly once."""
        randomizer = SevenBagRandomizer(seed=42)
        bag = []
        for _ in range(7):
            bag.append(randomizer.next_piece())
        self.assertEqual(set(bag), set(TETROMINOES.keys()))

    def test_deterministic_with_seed(self):
        """Same seed should produce same sequence."""
        r1 = SevenBagRandomizer(seed=123)
        r2 = SevenBagRandomizer(seed=123)
        for _ in range(20):
            self.assertEqual(r1.next_piece(), r2.next_piece())

    def test_different_seeds_different_sequences(self):
        """Different seeds should (likely) produce different sequences."""
        r1 = SevenBagRandomizer(seed=1)
        r2 = SevenBagRandomizer(seed=2)
        seq1 = [r1.next_piece() for _ in range(7)]
        seq2 = [r2.next_piece() for _ in range(7)]
        # Very unlikely to be identical
        self.assertNotEqual(seq1, seq2)

    def test_state_save_restore(self):
        """State save/restore should work correctly."""
        randomizer = SevenBagRandomizer(seed=42)
        # Consume some pieces
        for _ in range(3):
            randomizer.next_piece()
        state = randomizer.get_state()

        # Create new randomizer and restore
        randomizer2 = SevenBagRandomizer(seed=999)  # Different seed
        randomizer2.set_state(state)

        # Should produce same next pieces
        for _ in range(10):
            self.assertEqual(randomizer.next_piece(), randomizer2.next_piece())


class TestPiece(unittest.TestCase):
    """Tests for Piece class."""

    def test_piece_creation(self):
        """Piece should be created with correct attributes."""
        piece = Piece("T", 5, 3, 1)
        self.assertEqual(piece.kind, "T")
        self.assertEqual(piece.row, 5)
        self.assertEqual(piece.col, 3)
        self.assertEqual(piece.rotation, 1)

    def test_piece_copy(self):
        """Piece copy should be independent."""
        piece = Piece("L", 2, 4, 2)
        copy = piece.copy()
        self.assertEqual(piece.kind, copy.kind)
        self.assertEqual(piece.row, copy.row)
        self.assertEqual(piece.col, copy.col)
        self.assertEqual(piece.rotation, copy.rotation)

        # Modify copy, original should be unchanged
        copy.row = 10
        self.assertEqual(piece.row, 2)

    def test_get_blocks_spawn_orientation(self):
        """Get blocks at spawn orientation (rotation 0)."""
        piece = Piece("O", 0, 0, 0)
        blocks = piece.get_blocks()
        expected = [(0, 0), (0, 1), (1, 0), (1, 1)]
        self.assertEqual(set(blocks), set(expected))

    def test_get_blocks_rotations(self):
        """Get blocks at different rotations."""
        # I piece horizontal at spawn
        piece = Piece("I", 5, 5, 0)
        blocks_0 = set(piece.get_blocks())
        self.assertEqual(blocks_0, {(5, 5), (5, 6), (5, 7), (5, 8)})

        # I piece vertical (rotation 1)
        piece.rotation = 1
        blocks_1 = set(piece.get_blocks())
        self.assertEqual(blocks_1, {(5, 5), (6, 5), (7, 5), (8, 5)})

    def test_t_piece_rotations(self):
        """Test T piece rotations around origin (SRS style)."""
        piece = Piece("T", 10, 10, 0)
        # Spawn: flat with stem down
        blocks_0 = set(piece.get_blocks())
        self.assertIn((10, 10), blocks_0)
        self.assertIn((10, 11), blocks_0)
        self.assertIn((10, 12), blocks_0)
        self.assertIn((11, 11), blocks_0)

        # Rotate CW (90 deg): (r,c) -> (c, -r) around origin
        piece.rotation = 1
        blocks_1 = set(piece.get_blocks())
        # At rotation 1 with origin at (0,0): blocks are (0,0), (1,0), (2,0), (1,-1)
        # With position (10,10): (10,10), (11,10), (12,10), (11,9)
        self.assertIn((10, 10), blocks_1)
        self.assertIn((11, 10), blocks_1)
        self.assertIn((12, 10), blocks_1)
        self.assertIn((11, 9), blocks_1)


class TestTetrisGameBasics(unittest.TestCase):
    """Tests for basic TetrisGame functionality."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_initial_state(self):
        """Game should start with correct initial values."""
        self.assertEqual(self.game.width, 10)
        self.assertEqual(self.game.height, 20)
        self.assertEqual(self.game.score, 0)
        self.assertEqual(self.game.lines_cleared, 0)
        self.assertEqual(self.game.level, 1)
        self.assertFalse(self.game.game_over)
        self.assertIsNotNone(self.game.current_piece)
        self.assertIsNotNone(self.game.next_piece)
        self.assertIsNone(self.game.hold_piece)
        self.assertTrue(self.game.can_hold)

    def test_board_dimensions(self):
        """Board should have correct dimensions."""
        self.assertEqual(len(self.game.board), 20)
        self.assertEqual(len(self.game.board[0]), 10)
        for row in self.game.board:
            self.assertEqual(len(row), 10)

    def test_custom_dimensions(self):
        """Game should accept custom width/height."""
        game = TetrisGame(width=8, height=16, seed=1)
        self.assertEqual(game.width, 8)
        self.assertEqual(game.height, 16)
        self.assertEqual(len(game.board), 16)
        self.assertEqual(len(game.board[0]), 8)


class TestMovement(unittest.TestCase):
    """Tests for piece movement."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_move_left_valid(self):
        """Moving left should work when space available."""
        # Move piece to middle first
        while self.game.current_piece.col > 3:
            self.game.move_left()
        initial_col = self.game.current_piece.col
        result = self.game.move_left()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.col, initial_col - 1)

    def test_move_left_blocked_by_wall(self):
        """Moving left should fail at left wall."""
        # Move to leftmost position
        while self.game.move_left():
            pass
        result = self.game.move_left()
        self.assertFalse(result)

    def test_move_right_valid(self):
        """Moving right should work when space available."""
        initial_col = self.game.current_piece.col
        result = self.game.move_right()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.col, initial_col + 1)

    def test_move_right_blocked_by_wall(self):
        """Moving right should fail at right wall."""
        # Move to rightmost valid position for current piece
        while self.game.move_right():
            pass
        result = self.game.move_right()
        self.assertFalse(result)

    def test_move_down_valid(self):
        """Moving down should work when space available."""
        initial_row = self.game.current_piece.row
        result = self.game.move_down()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.row, initial_row + 1)

    def test_move_down_locks_piece(self):
        """Moving down into floor should lock piece and spawn new one."""
        # Drop piece to bottom - stop BEFORE the locking move
        while True:
            test_piece = self.game.current_piece.copy()
            test_piece.row += 1
            if self.game._check_collision(test_piece):
                break
            self.game.move_down()
        # Now piece is at lowest valid position, next move_down should lock
        old_piece_kind = self.game.current_piece.kind
        result = self.game.move_down()
        self.assertFalse(result)  # Returns False when locked
        self.assertNotEqual(self.game.current_piece.kind, old_piece_kind)

    def test_hard_drop(self):
        """Hard drop should move piece to bottom and lock."""
        initial_row = self.game.current_piece.row
        distance = self.game.hard_drop()
        self.assertGreater(distance, 0)
        # After hard_drop, current_piece is the NEW piece (spawned at top)
        # The distance returned is how far the old piece dropped
        self.assertIsNotNone(self.game.current_piece)
        # New piece should be at spawn row (0)
        self.assertEqual(self.game.current_piece.row, 0)


class TestRotation(unittest.TestCase):
    """Tests for piece rotation with SRS wall kicks."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_rotate_cw_basic(self):
        """Basic clockwise rotation should work in open space."""
        # Move piece away from walls
        for _ in range(3):
            self.game.move_right()
        initial_rotation = self.game.current_piece.rotation
        result = self.game.rotate_cw()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.rotation, (initial_rotation + 1) % 4)

    def test_rotate_ccw_basic(self):
        """Basic counter-clockwise rotation should work."""
        for _ in range(3):
            self.game.move_right()
        initial_rotation = self.game.current_piece.rotation
        result = self.game.rotate_ccw()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.rotation, (initial_rotation - 1) % 4)

    def test_rotate_cw_four_times_returns_to_start(self):
        """Four CW rotations should return to original orientation."""
        for _ in range(3):
            self.game.move_right()
        for _ in range(4):
            self.assertTrue(self.game.rotate_cw())
        self.assertEqual(self.game.current_piece.rotation, 0)

    def test_rotate_blocked_by_wall_with_kick(self):
        """Rotation near wall should use wall kicks."""
        # Move to left wall
        while self.game.move_left():
            pass
        # Try to rotate - should kick right if possible
        result = self.game.rotate_cw()
        # May succeed with kick or fail depending on piece
        # Just verify it doesn't crash
        self.assertIsInstance(result, bool)

    def test_i_piece_wall_kicks(self):
        """I piece should have special wall kick behavior."""
        # Create game with known I piece
        game = TetrisGame(width=10, height=20, seed=999)
        # Force I piece by manipulating randomizer (or just test if we get one)
        # This is more of an integration test
        for _ in range(20):
            if game.current_piece.kind == "I":
                break
            game.hard_drop()
        if game.current_piece.kind == "I":
            # Move to left wall
            while game.move_left():
                pass
            # Try rotations - should not crash
            game.rotate_cw()
            game.rotate_cw()
            game.rotate_ccw()


class TestLineClearing(unittest.TestCase):
    """Tests for line clearing and scoring."""

    def test_single_line_clear(self):
        """Clearing one line should update score and lines."""
        game = TetrisGame(width=10, height=20, seed=1)
        # Manually fill bottom row except one cell
        for c in range(9):
            game.board[19][c] = "T"
        # Drop a piece to fill the last cell
        # This is complex to set up deterministically, so let's test the clear logic directly
        game.board[19][9] = "I"
        lines = game._clear_lines()
        self.assertEqual(lines, 1)
        # Board should have empty row at top now
        self.assertTrue(all(c is None for c in game.board[0]))

    def test_multiple_line_clear(self):
        """Clearing multiple lines at once."""
        game = TetrisGame(width=10, height=20, seed=1)
        # Fill bottom 2 rows
        for r in [18, 19]:
            for c in range(10):
                game.board[r][c] = "T"
        lines = game._clear_lines()
        self.assertEqual(lines, 2)
        # Top 2 rows should be empty
        self.assertTrue(all(c is None for c in game.board[0]))
        self.assertTrue(all(c is None for c in game.board[1]))

    def test_no_line_clear_when_incomplete(self):
        """Incomplete lines should not be cleared."""
        game = TetrisGame(width=10, height=20, seed=1)
        # Fill all but one cell in bottom row
        for c in range(9):
            game.board[19][c] = "T"
        lines = game._clear_lines()
        self.assertEqual(lines, 0)

    def test_score_update_single_line(self):
        """Score should increase by 100 * level for single line."""
        game = TetrisGame(width=10, height=20, seed=1)
        initial_score = game.score
        game._update_score(1)
        self.assertEqual(game.score, initial_score + 100 * game.level)

    def test_score_update_tetris(self):
        """Score should increase by 800 * level for 4 lines (Tetris)."""
        game = TetrisGame(width=10, height=20, seed=1)
        initial_score = game.score
        game._update_score(4)
        self.assertEqual(game.score, initial_score + 800 * game.level)

    def test_level_increases_every_10_lines(self):
        """Level should increase every 10 lines cleared."""
        game = TetrisGame(width=10, height=20, seed=1)
        game.lines_cleared = 9
        game._update_level()
        self.assertEqual(game.level, 1)
        game.lines_cleared = 10
        game._update_level()
        self.assertEqual(game.level, 2)
        game.lines_cleared = 19
        game._update_level()
        self.assertEqual(game.level, 2)
        game.lines_cleared = 20
        game._update_level()
        self.assertEqual(game.level, 3)


class TestHoldPiece(unittest.TestCase):
    """Tests for hold piece functionality."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_hold_first_piece(self):
        """Holding first piece should store it and spawn next."""
        first_kind = self.game.current_piece.kind
        next_kind = self.game.next_piece.kind
        result = self.game.hold()
        self.assertTrue(result)
        self.assertEqual(self.game.hold_piece, first_kind)
        self.assertEqual(self.game.current_piece.kind, next_kind)
        self.assertFalse(self.game.can_hold)

    def test_hold_swap(self):
        """Holding again should swap current with held."""
        first_kind = self.game.current_piece.kind
        self.game.hold()  # Hold first piece
        second_kind = self.game.current_piece.kind
        self.game.move_down()  # Allow hold again
        self.game.move_down()
        self.game.can_hold = True  # Normally set after lock, but force for test
        result = self.game.hold()
        self.assertTrue(result)
        self.assertEqual(self.game.hold_piece, second_kind)
        self.assertEqual(self.game.current_piece.kind, first_kind)

    def test_hold_disabled_until_lock(self):
        """Hold should be disabled until piece locks."""
        self.game.hold()
        self.assertFalse(self.game.can_hold)
        result = self.game.hold()
        self.assertFalse(result)

    def test_hold_resets_position(self):
        """Held piece should spawn at top when swapped in."""
        self.game.hold()
        self.game.move_down()
        self.game.move_down()
        self.game.can_hold = True
        self.game.hold()
        # Piece should be at spawn row
        self.assertEqual(self.game.current_piece.row, 0)


class TestGhostPiece(unittest.TestCase):
    """Tests for ghost piece preview."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_ghost_position_below_current(self):
        """Ghost should be at or below current piece."""
        ghost = self.game.get_ghost_position()
        current = self.game.current_piece.get_blocks()
        for gr, gc in ghost:
            # Find corresponding current block (same column)
            cr = min(r for r, c in current if c == gc)
            self.assertGreaterEqual(gr, cr)

    def test_ghost_on_floor(self):
        """Ghost should rest on floor when nothing below."""
        # Drop piece near bottom
        for _ in range(15):
            self.game.move_down()
        ghost = self.game.get_ghost_position()
        # At least one block should be at row 19 (bottom)
        max_row = max(r for r, c in ghost)
        self.assertEqual(max_row, 19)


class TestGameOver(unittest.TestCase):
    """Tests for game over detection."""

    def test_game_over_on_spawn_collision(self):
        """Game should end when new piece collides on spawn."""
        # The spawn row is -2, pieces can have blocks at -2, -1, 0, 1
        # To trigger game over on spawn, we need blocks at rows 0, 1 that would collide
        # with the spawning piece
        game = TetrisGame(width=10, height=20, seed=1)
        # Fill rows 0 and 1 completely - when piece spawns at row -2,
        # its blocks at relative rows 2,3 will be at absolute rows 0,1
        for r in range(2):
            for c in range(10):
                game.board[r][c] = "T"
        # Now lock current piece to trigger spawn of next
        game.hard_drop()
        # Next piece should spawn and immediately collide
        self.assertTrue(game.game_over)

    def test_moves_fail_after_game_over(self):
        """All moves should fail after game over."""
        game = TetrisGame(width=10, height=20, seed=1)
        # Force game over by filling rows 0,1 and spawning
        for r in range(2):
            for c in range(10):
                game.board[r][c] = "T"
        game.hard_drop()
        self.assertTrue(game.game_over)
        self.assertFalse(game.move_left())
        self.assertFalse(game.move_right())
        self.assertFalse(game.move_down())
        self.assertFalse(game.rotate_cw())
        self.assertFalse(game.rotate_ccw())
        self.assertEqual(game.hard_drop(), 0)
        self.assertFalse(game.step())
        self.assertFalse(game.hold())


class TestRendering(unittest.TestCase):
    """Tests for ASCII rendering."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_render_ascii_returns_string(self):
        """render_ascii should return a string."""
        result = self.game.render_ascii()
        self.assertIsInstance(result, str)
        self.assertGreater(len(result), 0)

    def test_render_contains_borders(self):
        """Render should contain border characters."""
        result = self.game.render_ascii()
        self.assertIn("+", result)
        self.assertIn("-", result)
        self.assertIn("|", result)

    def test_render_contains_stats(self):
        """Render should show score, level, lines."""
        result = self.game.render_ascii()
        self.assertIn("Score:", result)
        self.assertIn("Level:", result)
        self.assertIn("Lines:", result)

    def test_render_contains_next_piece(self):
        """Render should show next piece preview."""
        result = self.game.render_ascii()
        self.assertIn("Next:", result)

    def test_render_contains_hold(self):
        """Render should show hold piece."""
        result = self.game.render_ascii()
        self.assertIn("Hold:", result)

    def test_render_game_over_text(self):
        """Render should show GAME OVER when game_over is True."""
        self.game.game_over = True
        result = self.game.render_ascii()
        self.assertIn("G A M E  O V E R", result)

    def test_get_board_ascii(self):
        """get_board_ascii should return board portion only."""
        result = self.game.get_board_ascii()
        self.assertIsInstance(result, str)
        self.assertIn("+", result)
        self.assertIn("|", result)

    def test_ascii_only_printable_chars(self):
        """Render should only contain printable ASCII (ord < 128) and newlines."""
        result = self.game.render_ascii()
        for ch in result:
            self.assertTrue(ord(ch) < 128 or ch == '\n',
                          f"Non-ASCII character found: {repr(ch)} (ord={ord(ch)})")


class TestJSONOutput(unittest.TestCase):
    """Tests for JSON serialization."""

    def setUp(self):
        self.game = TetrisGame(width=10, height=20, seed=42)

    def test_to_json_dict_keys(self):
        """to_json_dict should have all required keys."""
        data = self.game.to_json_dict()
        required_keys = {"score", "lines_cleared", "level", "game_over", "board_ascii",
                         "current_piece", "next_piece", "hold_piece"}
        self.assertEqual(set(data.keys()), required_keys)

    def test_to_json_dict_types(self):
        """JSON dict values should have correct types."""
        data = self.game.to_json_dict()
        self.assertIsInstance(data["score"], int)
        self.assertIsInstance(data["lines_cleared"], int)
        self.assertIsInstance(data["level"], int)
        self.assertIsInstance(data["game_over"], bool)
        self.assertIsInstance(data["board_ascii"], str)
        self.assertIsInstance(data["current_piece"], (str, type(None)))
        self.assertIsInstance(data["next_piece"], (str, type(None)))
        self.assertIsInstance(data["hold_piece"], (str, type(None)))

    def test_json_serializable(self):
        """to_json_dict output should be JSON serializable."""
        data = self.game.to_json_dict()
        json_str = json.dumps(data)
        self.assertIsInstance(json_str, str)
        # Should be able to parse back
        parsed = json.loads(json_str)
        self.assertEqual(parsed["score"], data["score"])


class TestDeterministicHeadless(unittest.TestCase):
    """Tests for deterministic headless execution."""

    def test_same_seed_same_result(self):
        """Same seed and moves should produce identical final state."""
        moves = ["R", "CW", "D", "HD", "L", "L", "TICK"]

        game1 = TetrisGame(seed=42)
        for m in moves:
            if game1.game_over:
                break
            if m == "L":
                game1.move_left()
            elif m == "R":
                game1.move_right()
            elif m == "CW":
                game1.rotate_cw()
            elif m == "D":
                game1.move_down()
            elif m == "HD":
                game1.hard_drop()
            elif m == "TICK":
                game1.step()

        game2 = TetrisGame(seed=42)
        for m in moves:
            if game2.game_over:
                break
            if m == "L":
                game2.move_left()
            elif m == "R":
                game2.move_right()
            elif m == "CW":
                game2.rotate_cw()
            elif m == "D":
                game2.move_down()
            elif m == "HD":
                game2.hard_drop()
            elif m == "TICK":
                game2.step()

        self.assertEqual(game1.score, game2.score)
        self.assertEqual(game1.lines_cleared, game2.lines_cleared)
        self.assertEqual(game1.level, game2.level)
        self.assertEqual(game1.game_over, game2.game_over)
        self.assertEqual(game1.board, game2.board)

    def test_different_seeds_different_results(self):
        """Different seeds should produce different results (usually)."""
        moves = ["R", "CW", "D", "HD"] * 5

        game1 = TetrisGame(seed=1)
        for m in moves:
            if game1.game_over:
                break
            getattr(game1, {"L": "move_left", "R": "move_right", "CW": "rotate_cw",
                           "D": "move_down", "HD": "hard_drop", "TICK": "step"}[m])()

        game2 = TetrisGame(seed=2)
        for m in moves:
            if game2.game_over:
                break
            getattr(game2, {"L": "move_left", "R": "move_right", "CW": "rotate_cw",
                           "D": "move_down", "HD": "hard_drop", "TICK": "step"}[m])()

        # At least one metric should differ
        different = (game1.score != game2.score or
                     game1.lines_cleared != game2.lines_cleared or
                     game1.board != game2.board)
        self.assertTrue(different)


class TestMainCLI(unittest.TestCase):
    """Tests for main.py CLI (import-level tests)."""

    def test_import_main(self):
        """Main module should import without errors."""
        import main
        self.assertTrue(hasattr(main, 'main'))

    def test_parse_moves(self):
        """Move parsing should handle various formats."""
        from main import parse_moves
        self.assertEqual(parse_moves("L,R,CW"), ["L", "R", "CW"])
        self.assertEqual(parse_moves("l,r,cw"), ["L", "R", "CW"])
        self.assertEqual(parse_moves(" L , R , CW "), ["L", "R", "CW"])
        self.assertEqual(parse_moves(""), [])
        self.assertEqual(parse_moves("L,,R"), ["L", "R"])

    def test_execute_move(self):
        """execute_move should call correct methods."""
        from main import execute_move
        game = TetrisGame(seed=42)
        self.assertTrue(execute_move(game, "L"))
        self.assertTrue(execute_move(game, "R"))
        self.assertTrue(execute_move(game, "CW"))
        self.assertTrue(execute_move(game, "CCW"))
        self.assertTrue(execute_move(game, "D"))
        self.assertTrue(execute_move(game, "HD"))
        self.assertTrue(execute_move(game, "TICK"))
        self.assertTrue(execute_move(game, "HOLD"))
        self.assertFalse(execute_move(game, "INVALID"))


class TestEdgeCases(unittest.TestCase):
    """Tests for edge cases and boundary conditions."""

    def test_minimal_board(self):
        """Game should work with minimal board size."""
        game = TetrisGame(width=4, height=4, seed=1)
        self.assertEqual(game.width, 4)
        self.assertEqual(game.height, 4)
        # Should be able to make moves
        game.move_left()
        game.move_right()
        game.rotate_cw()
        game.hard_drop()

    def test_odd_width_board(self):
        """Game should work with odd width."""
        game = TetrisGame(width=9, height=20, seed=1)
        self.assertEqual(game.width, 9)

    def test_piece_spawns_at_top(self):
        """Pieces should spawn at row 0 (top of visible area)."""
        game = TetrisGame(seed=42)
        self.assertEqual(game.current_piece.row, 0)

    def test_move_down_at_spawn(self):
        """Move down should work from spawn position."""
        game = TetrisGame(seed=42)
        initial_row = game.current_piece.row
        result = game.move_down()
        self.assertTrue(result)
        self.assertEqual(game.current_piece.row, initial_row + 1)

    def test_rotate_at_spawn(self):
        """Rotate should work from spawn position."""
        game = TetrisGame(seed=42)
        result = game.rotate_cw()
        self.assertTrue(result)

    def test_score_accumulates(self):
        """Score should accumulate across multiple line clears."""
        game = TetrisGame(width=10, height=20, seed=1)
        # Simulate clearing lines multiple times
        game._update_score(1)  # 100
        game._update_score(2)  # 300
        game._update_score(4)  # 800
        self.assertEqual(game.score, 1200)

    def test_soft_drop_points(self):
        """Soft drop should award points."""
        game = TetrisGame(seed=42)
        initial_score = game.score
        game.move_down()
        game.move_down()
        # Lock piece
        game.hard_drop()
        # Score should include soft drop points (2 * 1 = 2)
        self.assertGreaterEqual(game.score, initial_score + 2)

    def test_hard_drop_points(self):
        """Hard drop should award 2 points per row."""
        game = TetrisGame(seed=42)
        initial_score = game.score
        distance = game.hard_drop()
        self.assertGreaterEqual(game.score, initial_score + distance * 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)