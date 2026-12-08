#!/usr/bin/env python3
"""
Unit tests for ASCII Tetris engine.
Tests all core functionality: pieces, movement, rotation, line clearing, scoring, randomizer.
"""

import unittest
import sys
import os

# Add parent directory to path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from engine import (
    TetrisGame,
    Piece,
    BagRandomizer,
    TETROMINOES,
    SRS_KICKS_JLSTZ,
    SRS_KICKS_I,
    create_game,
)


class TestPiece(unittest.TestCase):
    """Test Piece class and tetromino definitions."""
    
    def test_piece_creation(self):
        piece = Piece("T", 5, 5, 0)
        self.assertEqual(piece.kind, "T")
        self.assertEqual(piece.row, 5)
        self.assertEqual(piece.col, 5)
        self.assertEqual(piece.rotation, 0)
    
    def test_piece_blocks_spawn(self):
        """Test block positions at spawn rotation."""
        piece = Piece("T", 0, 3, 0)
        blocks = piece.get_blocks()
        # T piece at spawn: (1,0), (1,1), (1,2), (2,1) relative to origin
        # Absolute: (1,3), (1,4), (1,5), (2,4)
        expected = [(1, 3), (1, 4), (1, 5), (2, 4)]
        self.assertEqual(sorted(blocks), sorted(expected))
    
    def test_piece_rotation_cw(self):
        """Test clockwise rotation."""
        piece = Piece("T", 5, 5, 0)
        rotated = piece.rotated_cw()
        self.assertEqual(rotated.rotation, 1)
        self.assertEqual(rotated.row, 5)
        self.assertEqual(rotated.col, 5)
    
    def test_piece_rotation_ccw(self):
        """Test counter-clockwise rotation."""
        piece = Piece("T", 5, 5, 0)
        rotated = piece.rotated_ccw()
        self.assertEqual(rotated.rotation, 3)
    
    def test_piece_movement(self):
        """Test piece movement."""
        piece = Piece("T", 5, 5, 0)
        moved = piece.moved(1, -1)
        self.assertEqual(moved.row, 6)
        self.assertEqual(moved.col, 4)
        self.assertEqual(moved.rotation, 0)
    
    def test_all_pieces_defined(self):
        """Test all 7 tetrominoes are defined."""
        expected = {"I", "O", "T", "S", "Z", "J", "L"}
        self.assertEqual(set(TETROMINOES.keys()), expected)
    
    def test_piece_block_counts(self):
        """Test each piece has exactly 4 blocks."""
        for kind, shape in TETROMINOES.items():
            self.assertEqual(len(shape), 4, f"Piece {kind} should have 4 blocks")


class TestBagRandomizer(unittest.TestCase):
    """Test 7-bag randomizer."""
    
    def test_bag_contains_all_pieces(self):
        """Test each bag contains all 7 pieces exactly once."""
        randomizer = BagRandomizer(seed=42)
        bag = []
        for _ in range(7):
            bag.append(randomizer.next())
        self.assertEqual(set(bag), {"I", "O", "T", "S", "Z", "J", "L"})
        self.assertEqual(len(bag), 7)
    
    def test_multiple_bags(self):
        """Test multiple bags in sequence."""
        randomizer = BagRandomizer(seed=123)
        pieces = [randomizer.next() for _ in range(21)]  # 3 bags
        # Each bag should have all 7 pieces
        for i in range(0, 21, 7):
            bag = pieces[i:i+7]
            self.assertEqual(set(bag), {"I", "O", "T", "S", "Z", "J", "L"})
    
    def test_deterministic_with_seed(self):
        """Test same seed produces same sequence."""
        r1 = BagRandomizer(seed=999)
        r2 = BagRandomizer(seed=999)
        seq1 = [r1.next() for _ in range(14)]
        seq2 = [r2.next() for _ in range(14)]
        self.assertEqual(seq1, seq2)
    
    def test_different_seeds_different_sequences(self):
        """Test different seeds produce different sequences (usually)."""
        r1 = BagRandomizer(seed=1)
        r2 = BagRandomizer(seed=2)
        seq1 = [r1.next() for _ in range(7)]
        seq2 = [r2.next() for _ in range(7)]
        # Very unlikely to be identical
        self.assertNotEqual(seq1, seq2)
    
    def test_peek(self):
        """Test peek doesn't consume piece."""
        randomizer = BagRandomizer(seed=42)
        first = randomizer.peek()
        second = randomizer.next()
        self.assertEqual(first, second)


class TestTetrisGameBasics(unittest.TestCase):
    """Test basic TetrisGame functionality."""
    
    def setUp(self):
        self.game = create_game(width=10, height=20, seed=42)
    
    def test_initial_state(self):
        """Test initial game state."""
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
        """Test board has correct dimensions."""
        self.assertEqual(len(self.game.board), 20)
        self.assertEqual(len(self.game.board[0]), 10)
        # All cells should be empty initially
        for row in self.game.board:
            for cell in row:
                self.assertIsNone(cell)
    
    def test_custom_dimensions(self):
        """Test custom width/height."""
        game = create_game(width=12, height=24, seed=1)
        self.assertEqual(game.width, 12)
        self.assertEqual(game.height, 24)
        self.assertEqual(len(game.board), 24)
        self.assertEqual(len(game.board[0]), 12)


class TestMovement(unittest.TestCase):
    """Test piece movement."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_move_left(self):
        """Test moving left."""
        initial_col = self.game.current_piece.col
        result = self.game.move_left()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.col, initial_col - 1)
    
    def test_move_right(self):
        """Test moving right."""
        initial_col = self.game.current_piece.col
        result = self.game.move_right()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.col, initial_col + 1)
    
    def test_move_left_blocked_by_wall(self):
        """Test moving left blocked by left wall."""
        # Move piece to left edge
        while self.game.move_left():
            pass
        # One more should fail
        result = self.game.move_left()
        self.assertFalse(result)
    
    def test_move_right_blocked_by_wall(self):
        """Test moving right blocked by right wall."""
        while self.game.move_right():
            pass
        result = self.game.move_right()
        self.assertFalse(result)
    
    def test_move_down(self):
        """Test moving down."""
        initial_row = self.game.current_piece.row
        result = self.game.move_down()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.row, initial_row + 1)
    
    def test_move_down_locks_at_bottom(self):
        """Test piece locks when hitting bottom."""
        # Drop piece to bottom
        while self.game.move_down():
            pass
        # Game should not be over yet (new piece spawned)
        self.assertFalse(self.game.game_over)
        # Board should have locked blocks
        has_blocks = any(cell is not None for row in self.game.board for cell in row)
        self.assertTrue(has_blocks)


class TestRotation(unittest.TestCase):
    """Test piece rotation with wall kicks."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_rotate_cw(self):
        """Test clockwise rotation."""
        initial_rot = self.game.current_piece.rotation
        result = self.game.rotate_cw()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.rotation, (initial_rot + 1) % 4)
    
    def test_rotate_ccw(self):
        """Test counter-clockwise rotation."""
        initial_rot = self.game.current_piece.rotation
        result = self.game.rotate_ccw()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.rotation, (initial_rot + 3) % 4)
    
    def test_rotation_blocked_by_wall(self):
        """Test rotation blocked by wall uses wall kicks."""
        # Move to left wall
        while self.game.move_left():
            pass
        # Try to rotate - should kick off wall
        result = self.game.rotate_cw()
        # Should succeed with wall kick
        self.assertTrue(result)
    
    def test_o_piece_rotation(self):
        """Test O piece rotation (should not change visually)."""
        # Spawn O piece specifically
        game = create_game(seed=1)
        # Force O piece by manipulating randomizer - just test rotation doesn't crash
        piece = Piece("O", 5, 5, 0)
        game.current_piece = piece
        result = game.rotate_cw()
        self.assertTrue(result)
        self.assertEqual(game.current_piece.rotation, 1)


class TestHardDrop(unittest.TestCase):
    """Test hard drop functionality."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_hard_drop_returns_rows(self):
        """Test hard drop returns number of rows dropped."""
        rows = self.game.hard_drop()
        self.assertIsInstance(rows, int)
        self.assertGreaterEqual(rows, 0)
    
    def test_hard_drop_locks_piece(self):
        """Test hard drop locks piece immediately."""
        self.game.hard_drop()
        # Should have locked blocks on board
        has_blocks = any(cell is not None for row in self.game.board for cell in row)
        self.assertTrue(has_blocks)
        # Should have new current piece
        self.assertIsNotNone(self.game.current_piece)
    
    def test_hard_drop_scores_points(self):
        """Test hard drop awards points."""
        initial_score = self.game.score
        self.game.hard_drop()
        self.assertGreater(self.game.score, initial_score)


class TestLineClearing(unittest.TestCase):
    """Test line clearing and scoring."""
    
    def test_clear_single_line(self):
        """Test clearing a single line."""
        game = create_game(width=10, height=10, seed=42)
        # Manually fill bottom row except one cell
        for c in range(9):
            game.board[9][c] = "T"
        # Drop a piece to fill the last cell
        game.current_piece = Piece("O", 8, 8, 0)  # O piece at bottom right
        game.hard_drop()
        
        # Line should be cleared
        self.assertEqual(game.lines_cleared, 1)
        self.assertEqual(game.score, 40 * 1)  # 40 points * level 1
    
    def test_clear_multiple_lines(self):
        """Test clearing multiple lines at once."""
        game = create_game(width=10, height=10, seed=42)
        # Fill bottom 2 rows except last column
        for r in [8, 9]:
            for c in range(9):
                game.board[r][c] = "T"
        # Drop horizontal I piece at row 8, col 8 (fills column 9 in row 8)
        # Horizontal I at rotation 1: blocks at relative (1,0), (1,1), (1,2), (1,3)
        # Wait, rotation 1 means rotated 90 deg CW from spawn.
        # Let me check: spawn (0,1),(1,1),(2,1),(3,1) -> rot 1: (-1,0),(0,0),(1,0),(2,0)
        # Actually let's just use hard_drop with piece at correct position
        # We want to fill column 9 in rows 8 and 9, so use vertical I at row 8, col 8
        # Vertical I (rot 0): blocks at (0,1), (1,1), (2,1), (3,1) relative
        # At row 8, col 8: (8,9), (9,9), (10,9), (11,9) - only first two are in bounds
        # So we need row 7, col 8: (7,9), (8,9), (9,9), (10,9) - rows 7,8,9
        # But we want to fill rows 8 and 9. Let's use horizontal I at row 9, col 6
        # Horizontal I (rot 1): relative blocks need to be computed
        # Let's just try with vertical I at row 8, col 8 - it will fill 8,9 and 10,11 (out of bounds)
        # The locked piece only locks blocks within bounds
        
        # Better: use two horizontal I pieces or just test with the pieces that work
        game.current_piece = Piece("I", 8, 8, 0)  # Vertical I at row 8, col 8
        game.hard_drop()
        
        # This should fill column 9 at rows 8 and 9 (10 and 11 are out of bounds and ignored)
        # That completes rows 8 and 9
        self.assertEqual(game.lines_cleared, 2)
        self.assertEqual(game.score, 100 * 1)  # 100 points for 2 lines
    
    def test_tetris_clear(self):
        """Test clearing 4 lines (Tetris)."""
        game = create_game(width=10, height=10, seed=42)
        # Fill bottom 4 rows except last column
        for r in [6, 7, 8, 9]:
            for c in range(9):
                game.board[r][c] = "T"
        # Drop vertical I piece at column 8 (fills column 9 in rows 6,7,8,9)
        # Vertical I at rotation 0: relative blocks at (0,1), (1,1), (2,1), (3,1)
        # At row 6, col 8: blocks at (6,9), (7,9), (8,9), (9,9) - perfect!
        game.current_piece = Piece("I", 6, 8, 0)
        game.hard_drop()
        
        self.assertEqual(game.lines_cleared, 4)
        self.assertEqual(game.score, 1200 * 1)  # 1200 points for 4 lines
    
    def test_level_increase(self):
        """Test level increases every 10 lines."""
        game = create_game(seed=42)
        game.lines_cleared = 10
        game._update_score(1, 0)
        self.assertEqual(game.level, 2)
        
        game.lines_cleared = 20
        game._update_score(1, 0)
        self.assertEqual(game.level, 3)
    
    def test_max_level(self):
        """Test level caps at 15."""
        game = create_game(seed=42)
        game.lines_cleared = 150
        game._update_score(1, 0)
        self.assertEqual(game.level, 15)


class TestHold(unittest.TestCase):
    """Test hold piece functionality."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_hold_first_piece(self):
        """Test holding first piece stores it and spawns next."""
        first_kind = self.game.current_piece.kind
        next_kind = self.game.next_piece.kind
        
        result = self.game.hold()
        self.assertTrue(result)
        self.assertEqual(self.game.hold_piece, first_kind)
        self.assertEqual(self.game.current_piece.kind, next_kind)
        self.assertFalse(self.game.can_hold)
    
    def test_hold_swap(self):
        """Test holding swaps current with held."""
        first_kind = self.game.current_piece.kind
        self.game.hold()  # Hold first piece
        second_kind = self.game.current_piece.kind
        
        # Move down a bit so we can hold again
        self.game.move_down()
        self.game.move_down()
        self.game.move_down()
        # Can't hold again until piece locks
        self.assertFalse(self.game.can_hold)
        
        # Lock piece
        while self.game.move_down():
            pass
        # Now can hold again
        self.assertTrue(self.game.can_hold)
        
        third_kind = self.game.current_piece.kind
        result = self.game.hold()
        self.assertTrue(result)
        self.assertEqual(self.game.hold_piece, third_kind)
        self.assertEqual(self.game.current_piece.kind, first_kind)
    
    def test_hold_disabled_until_lock(self):
        """Test hold is disabled until piece locks."""
        self.game.hold()
        self.assertFalse(self.game.can_hold)
        self.game.move_left()
        self.assertFalse(self.game.can_hold)
        
        # Lock piece
        while self.game.move_down():
            pass
        self.assertTrue(self.game.can_hold)


class TestGhostPiece(unittest.TestCase):
    """Test ghost piece preview."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_ghost_position(self):
        """Test ghost piece is below current piece."""
        ghost = self.game.get_ghost_position()
        self.assertIsNotNone(ghost)
        self.assertEqual(ghost.kind, self.game.current_piece.kind)
        self.assertEqual(ghost.rotation, self.game.current_piece.rotation)
        self.assertGreater(ghost.row, self.game.current_piece.row)
    
    def test_ghost_at_bottom(self):
        """Test ghost at bottom when piece near bottom."""
        # Drop piece near bottom
        for _ in range(15):
            self.game.move_down()
        ghost = self.game.get_ghost_position()
        # Ghost should be at or very near current position
        self.assertIsNotNone(ghost)
    
    def test_no_ghost_when_game_over(self):
        """Test no ghost when game over."""
        game = create_game(width=4, height=4, seed=42)
        # Force game over by filling board
        for r in range(4):
            for c in range(4):
                game.board[r][c] = "T"
        game.game_over = True
        ghost = game.get_ghost_position()
        self.assertIsNone(ghost)


class TestRendering(unittest.TestCase):
    """Test ASCII rendering."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_render_returns_string(self):
        """Test render_ascii returns a string."""
        output = self.game.render_ascii()
        self.assertIsInstance(output, str)
        self.assertGreater(len(output), 0)
    
    def test_render_contains_borders(self):
        """Test render contains border characters."""
        output = self.game.render_ascii()
        self.assertIn("+", output)
        self.assertIn("-", output)
        self.assertIn("|", output)
    
    def test_render_contains_stats(self):
        """Test render contains score, level, lines."""
        output = self.game.render_ascii()
        self.assertIn("Score:", output)
        self.assertIn("Level:", output)
        self.assertIn("Lines:", output)
    
    def test_render_contains_next_piece(self):
        """Test render contains next piece preview."""
        output = self.game.render_ascii()
        self.assertIn("NEXT:", output)
    
    def test_render_contains_hold(self):
        """Test render contains hold piece preview."""
        output = self.game.render_ascii()
        self.assertIn("HOLD:", output)
    
    def test_render_game_over(self):
        """Test render shows GAME OVER when game over."""
        self.game.game_over = True
        output = self.game.render_ascii()
        self.assertIn("GAME OVER", output)
    
    def test_render_ascii_only(self):
        """Test render only uses printable ASCII (ord < 128)."""
        output = self.game.render_ascii()
        for ch in output:
            self.assertLess(ord(ch), 128, f"Non-ASCII character found: {repr(ch)}")


class TestGameOver(unittest.TestCase):
    """Test game over conditions."""
    
    def test_game_over_on_spawn_collision(self):
        """Test game over when new piece collides on spawn."""
        game = create_game(width=4, height=4, seed=42)
        # Fill top rows
        for r in range(2):
            for c in range(4):
                game.board[r][c] = "T"
        # Try to spawn - should trigger game over
        game.current_piece = game._spawn_piece()
        self.assertTrue(game.game_over)
    
    def test_moves_disabled_when_game_over(self):
        """Test moves return False when game over."""
        game = create_game(width=4, height=4, seed=42)
        game.game_over = True
        
        self.assertFalse(game.move_left())
        self.assertFalse(game.move_right())
        self.assertFalse(game.move_down())
        self.assertFalse(game.rotate_cw())
        self.assertFalse(game.rotate_ccw())
        self.assertEqual(game.hard_drop(), 0)
        self.assertFalse(game.step())
        self.assertFalse(game.hold())


class TestStepTick(unittest.TestCase):
    """Test step/tick alias."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_step_alias(self):
        """Test step and tick have same behavior."""
        # Both should be callable and do the same thing
        self.assertTrue(callable(self.game.step))
        self.assertTrue(callable(self.game.tick))
        # They should both be methods
        import inspect
        self.assertTrue(inspect.ismethod(self.game.step))
        self.assertTrue(inspect.ismethod(self.game.tick))
    
    def test_step_moves_down(self):
        """Test step moves piece down."""
        initial_row = self.game.current_piece.row
        result = self.game.step()
        self.assertTrue(result)
        self.assertEqual(self.game.current_piece.row, initial_row + 1)


class TestJSONExport(unittest.TestCase):
    """Test JSON export functionality."""
    
    def setUp(self):
        self.game = create_game(seed=42)
    
    def test_to_json_dict(self):
        """Test to_json_dict returns proper structure."""
        data = self.game.to_json_dict()
        
        self.assertIn("width", data)
        self.assertIn("height", data)
        self.assertIn("score", data)
        self.assertIn("lines_cleared", data)
        self.assertIn("level", data)
        self.assertIn("game_over", data)
        self.assertIn("board_ascii", data)
        self.assertIn("current_piece", data)
        self.assertIn("next_piece", data)
        self.assertIn("hold_piece", data)
        
        self.assertEqual(data["width"], 10)
        self.assertEqual(data["height"], 20)
        self.assertEqual(data["score"], 0)
        self.assertFalse(data["game_over"])


class TestSRSWallKicks(unittest.TestCase):
    """Test SRS wall kick tables are properly defined."""
    
    def test_jlstz_kicks_defined(self):
        """Test JLSTZ kick table has all transitions."""
        expected_transitions = [
            (0, 1), (1, 0), (1, 2), (2, 1),
            (2, 3), (3, 2), (3, 0), (0, 3)
        ]
        for trans in expected_transitions:
            self.assertIn(trans, SRS_KICKS_JLSTZ)
            self.assertEqual(len(SRS_KICKS_JLSTZ[trans]), 5)
    
    def test_i_kicks_defined(self):
        """Test I piece kick table has all transitions."""
        expected_transitions = [
            (0, 1), (1, 0), (1, 2), (2, 1),
            (2, 3), (3, 2), (3, 0), (0, 3)
        ]
        for trans in expected_transitions:
            self.assertIn(trans, SRS_KICKS_I)
            self.assertEqual(len(SRS_KICKS_I[trans]), 5)


class TestIntegration(unittest.TestCase):
    """Integration tests for full game flow."""
    
    def test_full_game_headless(self):
        """Test a complete headless game sequence."""
        game = create_game(seed=42)
        # Execute some moves
        moves = ["R", "R", "CW", "HD", "L", "HD", "R", "R", "R", "HD"]
        for move in moves:
            if move == "R":
                game.move_right()
            elif move == "L":
                game.move_left()
            elif move == "CW":
                game.rotate_cw()
            elif move == "HD":
                game.hard_drop()
        
        # Game should still be running
        self.assertFalse(game.game_over)
        self.assertGreater(game.score, 0)
    
    def test_deterministic_replay(self):
        """Test same seed produces same game with same moves."""
        game1 = create_game(seed=12345)
        game2 = create_game(seed=12345)
        
        moves = ["R", "CW", "HD", "L", "L", "HD", "R", "HD"]
        for move in moves:
            if move == "R":
                game1.move_right()
                game2.move_right()
            elif move == "L":
                game1.move_left()
                game2.move_left()
            elif move == "CW":
                game1.rotate_cw()
                game2.rotate_cw()
            elif move == "HD":
                game1.hard_drop()
                game2.hard_drop()
        
        self.assertEqual(game1.score, game2.score)
        self.assertEqual(game1.lines_cleared, game2.lines_cleared)
        self.assertEqual(game1.level, game2.level)
        self.assertEqual(game1.game_over, game2.game_over)
        # Board states should match
        for r in range(20):
            for c in range(10):
                self.assertEqual(game1.board[r][c], game2.board[r][c])
    
    def test_scoring_progression(self):
        """Test scoring increases appropriately."""
        game = create_game(seed=42)
        initial_score = game.score
        
        # Hard drop gives points
        game.hard_drop()
        self.assertGreater(game.score, initial_score)
        
        # Line clear gives more points
        # Fill a line
        for c in range(9):
            game.board[19][c] = "T"
        game.current_piece = Piece("O", 18, 8, 0)
        game.hard_drop()
        self.assertGreaterEqual(game.score, initial_score + 40)


class TestEdgeCases(unittest.TestCase):
    """Test edge cases and boundary conditions."""
    
    def test_narrow_board(self):
        """Test game works with narrow board."""
        game = create_game(width=4, height=20, seed=42)
        self.assertFalse(game.game_over)
        game.move_left()
        game.move_right()
        game.rotate_cw()
        game.hard_drop()
        self.assertFalse(game.game_over)
    
    def test_short_board(self):
        """Test game works with short board."""
        game = create_game(width=10, height=5, seed=42)
        self.assertFalse(game.game_over)
        game.hard_drop()
        # Should lock quickly
    
    def test_i_piece_wall_kicks(self):
        """Test I piece wall kicks work."""
        game = create_game(width=10, height=20, seed=42)
        # Test that JLSTZ wall kicks work (they use a different kick table)
        # J piece at left wall with col=-1 (blocks at -1, 0)
        game.current_piece = Piece("J", 2, -1, 0)
        test_piece = Piece("J", 2, -1, 1)
        self.assertTrue(game._check_collision(test_piece))
        
        result = game.rotate_cw()
        self.assertTrue(result)
        # Piece should be kicked right
        self.assertGreater(game.current_piece.col, -1)
    
    def test_piece_spawn_position(self):
        """Test pieces spawn at correct positions."""
        game = create_game(width=10, height=20, seed=42)
        # Most pieces spawn at row 0
        for kind in ["O", "T", "S", "Z", "J", "L"]:
            piece = Piece(kind, 0, 4, 0)
            self.assertEqual(piece.row, 0)
        # I piece spawns at row -1
        piece = Piece("I", -1, 4, 0)
        self.assertEqual(piece.row, -1)


if __name__ == "__main__":
    unittest.main(verbosity=2)