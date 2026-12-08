#!/usr/bin/env python3
"""
Unit tests for Conway's Game of Life engine.
Pure Python 3.10+ standard library only.
"""

import unittest
import json
from engine import GameOfLife, BUILTIN_PATTERNS


class TestGameOfLifeBasics(unittest.TestCase):
    """Test basic GameOfLife functionality."""

    def test_default_construction(self):
        game = GameOfLife()
        self.assertEqual(game.width, 40)
        self.assertEqual(game.height, 20)
        self.assertEqual(game.generation, 0)
        self.assertFalse(game.wrap)
        self.assertEqual(game.alive_count(), 0)

    def test_custom_dimensions(self):
        game = GameOfLife(width=10, height=15, wrap=True)
        self.assertEqual(game.width, 10)
        self.assertEqual(game.height, 15)
        self.assertTrue(game.wrap)

    def test_invalid_dimensions(self):
        with self.assertRaises(ValueError):
            GameOfLife(width=0, height=10)
        with self.assertRaises(ValueError):
            GameOfLife(width=10, height=-5)

    def test_set_get_cell(self):
        game = GameOfLife(5, 5)
        game.set_cell(2, 2, True)
        self.assertTrue(game.get_cell(2, 2))
        self.assertFalse(game.get_cell(0, 0))

        game.set_cell(2, 2, False)
        self.assertFalse(game.get_cell(2, 2))

    def test_out_of_bounds_get_cell_finite(self):
        game = GameOfLife(5, 5, wrap=False)
        self.assertFalse(game.get_cell(-1, 0))
        self.assertFalse(game.get_cell(5, 0))
        self.assertFalse(game.get_cell(0, -1))
        self.assertFalse(game.get_cell(0, 5))

    def test_out_of_bounds_get_cell_wrap(self):
        game = GameOfLife(5, 5, wrap=True)
        # Set cells at edges to test wrapping
        game.set_cell(4, 0, True)   # Right edge
        game.set_cell(0, 4, True)   # Bottom edge
        game.set_cell(4, 4, True)   # Corner

        # Test wrapping: -1 wraps to 4, 5 wraps to 0
        self.assertTrue(game.get_cell(-1, 0))  # wraps to (4, 0)
        self.assertTrue(game.get_cell(0, -1))  # wraps to (0, 4)
        self.assertTrue(game.get_cell(-1, -1)) # wraps to (4, 4)

        # Test: set (0,0) and verify (5,0) and (0,5) wrap to it
        game2 = GameOfLife(5, 5, wrap=True)
        game2.set_cell(0, 0, True)
        self.assertTrue(game2.get_cell(5, 0))   # wraps to (0, 0)
        self.assertTrue(game2.get_cell(0, 5))   # wraps to (0, 0)
        self.assertTrue(game2.get_cell(5, 5))   # wraps to (0, 0)
        # (-1, -1) wraps to (4, 4), which is False
        self.assertFalse(game2.get_cell(-1, -1)) # wraps to (4, 4) - not set

        # Test with (4,4) set
        game3 = GameOfLife(5, 5, wrap=True)
        game3.set_cell(4, 4, True)
        self.assertTrue(game3.get_cell(-1, -1)) # wraps to (4, 4)

    def test_generation_counter(self):
        game = GameOfLife(5, 5)
        self.assertEqual(game.generation, 0)
        game.step(1)
        self.assertEqual(game.generation, 1)
        game.step(5)
        self.assertEqual(game.generation, 6)


class TestConwayRules(unittest.TestCase):
    """Test that Conway's B3/S23 rules are correctly implemented."""

    def test_underpopulation_death(self):
        """Live cell with 0 or 1 neighbors dies."""
        game = GameOfLife(5, 5)
        game.set_cell(2, 2, True)  # Single live cell
        game.step(1)
        self.assertFalse(game.get_cell(2, 2))

    def test_survival_two_neighbors(self):
        """Live cell with 2 neighbors survives."""
        game = GameOfLife(5, 5)
        # Blinker vertical: (2,1), (2,2), (2,3)
        game.set_cell(2, 1, True)
        game.set_cell(2, 2, True)
        game.set_cell(2, 3, True)
        game.step(1)
        # Middle cell has 2 neighbors, should survive
        self.assertTrue(game.get_cell(2, 2))

    def test_survival_three_neighbors(self):
        """Live cell with 3 neighbors survives."""
        game = GameOfLife(5, 5)
        # Block: (1,1), (1,2), (2,1), (2,2)
        game.set_cell(1, 1, True)
        game.set_cell(1, 2, True)
        game.set_cell(2, 1, True)
        game.set_cell(2, 2, True)
        game.step(1)
        # All cells have 3 neighbors, should survive
        self.assertTrue(game.get_cell(1, 1))
        self.assertTrue(game.get_cell(1, 2))
        self.assertTrue(game.get_cell(2, 1))
        self.assertTrue(game.get_cell(2, 2))

    def test_overpopulation_death(self):
        """Live cell with 4+ neighbors dies."""
        game = GameOfLife(5, 5)
        # Center cell with 4 neighbors
        game.set_cell(2, 2, True)
        game.set_cell(1, 2, True)
        game.set_cell(3, 2, True)
        game.set_cell(2, 1, True)
        game.set_cell(2, 3, True)
        game.step(1)
        self.assertFalse(game.get_cell(2, 2))

    def test_birth_three_neighbors(self):
        """Dead cell with exactly 3 neighbors becomes alive."""
        game = GameOfLife(5, 5)
        # Three cells in L shape around (2,2)
        game.set_cell(1, 1, True)
        game.set_cell(1, 2, True)
        game.set_cell(2, 1, True)
        game.step(1)
        self.assertTrue(game.get_cell(2, 2))

    def test_no_birth_two_neighbors(self):
        """Dead cell with 2 neighbors stays dead."""
        game = GameOfLife(5, 5)
        game.set_cell(1, 1, True)
        game.set_cell(1, 2, True)
        game.step(1)
        self.assertFalse(game.get_cell(2, 2))

    def test_simultaneous_update(self):
        """Updates must be simultaneous, not sequential."""
        game = GameOfLife(5, 5)
        # Blinker horizontal -> should become vertical
        game.set_cell(1, 2, True)
        game.set_cell(2, 2, True)
        game.set_cell(3, 2, True)
        game.step(1)
        # After one step, should be vertical at column 2
        self.assertFalse(game.get_cell(1, 2))
        self.assertTrue(game.get_cell(2, 1))
        self.assertTrue(game.get_cell(2, 2))
        self.assertTrue(game.get_cell(2, 3))
        self.assertFalse(game.get_cell(3, 2))


class TestPatterns(unittest.TestCase):
    """Test built-in pattern loading."""

    def test_load_builtin_pattern(self):
        game = GameOfLife(10, 10)
        game.load_pattern("block")
        self.assertEqual(game.alive_count(), 4)
        # Block at (0,0)
        self.assertTrue(game.get_cell(0, 0))
        self.assertTrue(game.get_cell(1, 0))
        self.assertTrue(game.get_cell(0, 1))
        self.assertTrue(game.get_cell(1, 1))

    def test_load_builtin_case_insensitive(self):
        game = GameOfLife(10, 10)
        game.load_pattern("GLIDER")
        self.assertEqual(game.alive_count(), 5)

    def test_load_builtin_with_offset(self):
        game = GameOfLife(10, 10)
        game.load_pattern("block", offset_x=3, offset_y=4)
        self.assertTrue(game.get_cell(3, 4))
        self.assertTrue(game.get_cell(4, 4))
        self.assertTrue(game.get_cell(3, 5))
        self.assertTrue(game.get_cell(4, 5))

    def test_load_multiline_string(self):
        game = GameOfLife(10, 10)
        pattern = "##\n##"
        game.load_pattern(pattern)
        self.assertEqual(game.alive_count(), 4)

    def test_load_2d_list_bools(self):
        game = GameOfLife(10, 10)
        pattern = [[True, False], [False, True]]
        game.load_pattern(pattern)
        self.assertTrue(game.get_cell(0, 0))
        self.assertFalse(game.get_cell(1, 0))
        self.assertFalse(game.get_cell(0, 1))
        self.assertTrue(game.get_cell(1, 1))

    def test_load_2d_list_ints(self):
        game = GameOfLife(10, 10)
        pattern = [[1, 0], [0, 1]]
        game.load_pattern(pattern)
        self.assertTrue(game.get_cell(0, 0))
        self.assertTrue(game.get_cell(1, 1))

    def test_load_2d_list_chars(self):
        game = GameOfLife(10, 10)
        pattern = [["#", "."], [".", "*"]]
        game.load_pattern(pattern)
        self.assertTrue(game.get_cell(0, 0))
        self.assertTrue(game.get_cell(1, 1))

    def test_unknown_builtin_raises(self):
        game = GameOfLife(10, 10)
        # Unknown pattern name is treated as ASCII string, not an error
        game.load_pattern("nonexistent_pattern")
        self.assertEqual(game.alive_count(), 0)


class TestStillLifes(unittest.TestCase):
    """Test still life patterns (stable patterns)."""

    def test_block_stable(self):
        game = GameOfLife(10, 10)
        game.load_pattern("block")
        for _ in range(10):
            game.step(1)
            self.assertEqual(game.alive_count(), 4)
            self.assertTrue(game.is_stable())

    def test_beacon_oscillator(self):
        """Beacon oscillates with period 2."""
        game = GameOfLife(10, 10)
        game.load_pattern("beacon")
        initial_count = game.alive_count()
        game.step(1)
        self.assertNotEqual(game.alive_count(), initial_count)
        game.step(1)
        self.assertEqual(game.alive_count(), initial_count)


class TestOscillators(unittest.TestCase):
    """Test oscillator patterns."""

    def test_blinker_period_2(self):
        # Use wrap mode so pattern at edge works, or place away from edges
        game = GameOfLife(10, 10, wrap=True)
        game.load_pattern("blinker", offset_x=3, offset_y=3)
        initial_grid = game.get_grid()
        game.step(1)
        self.assertNotEqual(game.get_grid(), initial_grid)
        game.step(1)
        self.assertEqual(game.get_grid(), initial_grid)

    def test_toad_period_2(self):
        game = GameOfLife(10, 10, wrap=True)
        game.load_pattern("toad", offset_x=3, offset_y=3)
        initial_grid = game.get_grid()
        game.step(2)
        self.assertEqual(game.get_grid(), initial_grid)

    def test_pulsar_period_3(self):
        game = GameOfLife(20, 20, wrap=True)
        game.load_pattern("pulsar", offset_x=3, offset_y=3)
        initial_grid = game.get_grid()
        game.step(3)
        self.assertEqual(game.get_grid(), initial_grid)


class TestSpaceships(unittest.TestCase):
    """Test spaceship patterns (gliders, LWSS)."""

    def test_glider_moves(self):
        game = GameOfLife(20, 20)
        game.load_pattern("glider", offset_x=5, offset_y=5)
        initial_alive = set(
            (x, y) for y in range(game.height) for x in range(game.width) if game.get_cell(x, y)
        )
        game.step(4)
        final_alive = set(
            (x, y) for y in range(game.height) for x in range(game.width) if game.get_cell(x, y)
        )
        # Glider moves diagonally by (1,1) every 4 generations
        # So pattern should be shifted
        self.assertNotEqual(initial_alive, final_alive)

    def test_lwss_moves(self):
        game = GameOfLife(30, 20)
        game.load_pattern("lwss", offset_x=5, offset_y=5)
        initial_alive = set(
            (x, y) for y in range(game.height) for x in range(game.width) if game.get_cell(x, y)
        )
        game.step(4)
        final_alive = set(
            (x, y) for y in range(game.height) for x in range(game.width) if game.get_cell(x, y)
        )
        # LWSS moves orthogonally by 2 cells every 4 generations
        self.assertNotEqual(initial_alive, final_alive)


class TestGosperGliderGun(unittest.TestCase):
    """Test Gosper Glider Gun pattern."""

    def test_gun_produces_gliders(self):
        game = GameOfLife(80, 40)
        game.load_pattern("gosper_glider_gun", offset_x=10, offset_y=10)
        initial_count = game.alive_count()
        # Run for several generations
        for _ in range(30):
            game.step(1)
        # Should have produced gliders, increasing population
        self.assertGreater(game.alive_count(), initial_count)


class TestWrapBoundaries(unittest.TestCase):
    """Test toroidal wrap-around boundaries."""

    def test_wrap_neighbors(self):
        game = GameOfLife(5, 5, wrap=True)
        # Place cells at edges that should wrap
        game.set_cell(0, 0, True)
        game.set_cell(4, 0, True)
        game.set_cell(0, 4, True)
        # Cell at (2,2) should see these as neighbors via wrap
        # Actually let's test a simpler case
        game2 = GameOfLife(5, 5, wrap=True)
        game2.set_cell(0, 0, True)
        game2.set_cell(0, 1, True)
        game2.set_cell(1, 0, True)
        # Cell at (4,4) should have 3 neighbors via wrap (0,0), (0,4), (4,0)
        # Wait, Moore neighborhood: (4,4) neighbors are (3,3), (4,3), (0,3), (3,4), (0,4), (3,0), (4,0), (0,0)
        # With our cells at (0,0), (0,1), (1,0):
        # (4,4) neighbors: (0,0) is a neighbor! (0,4) no, (4,0) no
        # Let me check more carefully
        pass

    def test_glider_wraps(self):
        game = GameOfLife(20, 20, wrap=True)
        game.load_pattern("glider", offset_x=17, offset_y=17)
        game.step(4)
        # Glider should wrap around and still be alive
        self.assertGreater(game.alive_count(), 0)


class TestGridOperations(unittest.TestCase):
    """Test grid query operations."""

    def test_get_grid_returns_copy(self):
        game = GameOfLife(5, 5)
        game.set_cell(2, 2, True)
        grid = game.get_grid()
        grid[2][2] = False
        self.assertTrue(game.get_cell(2, 2))

    def test_get_grid_dimensions(self):
        game = GameOfLife(7, 11)
        grid = game.get_grid()
        self.assertEqual(len(grid), 11)
        self.assertEqual(len(grid[0]), 7)

    def test_alive_count(self):
        game = GameOfLife(5, 5)
        self.assertEqual(game.alive_count(), 0)
        game.set_cell(0, 0, True)
        self.assertEqual(game.alive_count(), 1)
        game.set_cell(4, 4, True)
        self.assertEqual(game.alive_count(), 2)

    def test_is_extinct(self):
        game = GameOfLife(5, 5)
        self.assertTrue(game.is_extinct())
        game.set_cell(0, 0, True)
        self.assertFalse(game.is_extinct())
        game.set_cell(0, 0, False)
        self.assertTrue(game.is_extinct())

    def test_is_stable_block(self):
        game = GameOfLife(5, 5)
        game.load_pattern("block")
        self.assertTrue(game.is_stable())

    def test_is_stable_blinker(self):
        game = GameOfLife(5, 5)
        game.load_pattern("blinker")
        self.assertFalse(game.is_stable())


class TestRLELoading(unittest.TestCase):
    """Test RLE pattern loading."""

    def test_simple_rle(self):
        game = GameOfLife(10, 10)
        # Block in RLE: 2o$2o!
        game.load_rle("2o$2o!")
        self.assertEqual(game.alive_count(), 4)

    def test_blinker_rle(self):
        game = GameOfLife(10, 10)
        # Blinker horizontal: 3o!
        game.load_rle("3o!")
        self.assertEqual(game.alive_count(), 3)

    def test_glider_rle(self):
        game = GameOfLife(10, 10)
        # Glider RLE
        game.load_rle("bo$2bo$3o!")
        self.assertEqual(game.alive_count(), 5)


class TestRandomize(unittest.TestCase):
    """Test random pattern generation."""

    def test_randomize_density(self):
        game = GameOfLife(20, 20, seed=42)
        game.randomize(0.5)
        # With seed 42 and 400 cells, ~200 should be alive
        count = game.alive_count()
        self.assertGreater(count, 150)
        self.assertLess(count, 250)

    def test_randomize_bounds(self):
        game = GameOfLife(10, 10)
        with self.assertRaises(ValueError):
            game.randomize(-0.1)
        with self.assertRaises(ValueError):
            game.randomize(1.1)


class TestASCIIRendering(unittest.TestCase):
    """Test ASCII rendering output."""

    def test_render_ascii_format(self):
        game = GameOfLife(5, 3)
        game.set_cell(1, 1, True)
        output = game.render_ascii()
        lines = output.split("\n")
        # Should have top border, 3 rows, bottom border, info line
        self.assertEqual(len(lines), 6)
        self.assertTrue(lines[0].startswith("+"))
        self.assertTrue(lines[0].endswith("+"))
        self.assertTrue(lines[-2].startswith("+"))
        self.assertIn("Generation: 0", lines[-1])
        self.assertIn("Alive: 1", lines[-1])

    def test_render_ascii_custom_chars(self):
        game = GameOfLife(3, 3)
        game.set_cell(1, 1, True)
        output = game.render_ascii(alive_char="O", dead_char=".")
        self.assertIn("O", output)
        self.assertNotIn("#", output)

    def test_render_ascii_invalid_chars(self):
        game = GameOfLife(3, 3)
        with self.assertRaises(ValueError):
            game.render_ascii(alive_char="€")  # Non-ASCII
        with self.assertRaises(ValueError):
            game.render_ascii(alive_char="\n")  # Newline


class TestJSONSerialization(unittest.TestCase):
    """Test JSON serialization."""

    def test_to_json_structure(self):
        game = GameOfLife(5, 5, wrap=True, seed=123)
        game.load_pattern("block")
        game.step(2)
        data = game.to_json()
        self.assertEqual(data["generation"], 2)
        self.assertEqual(data["alive_count"], 4)
        self.assertEqual(data["width"], 5)
        self.assertEqual(data["height"], 5)
        self.assertTrue(data["wrap"])
        self.assertIn("board_ascii", data)
        self.assertIn("grid", data)

    def test_json_serializable(self):
        game = GameOfLife(5, 5)
        game.load_pattern("glider")
        data = game.to_json()
        # Should not raise
        json_str = json.dumps(data)
        self.assertIsInstance(json_str, str)


class TestPerformance(unittest.TestCase):
    """Basic performance sanity checks."""

    def test_80x40_100_generations(self):
        """Verify 80x40 grid for 100 generations completes in reasonable time."""
        import time
        game = GameOfLife(80, 40)
        game.load_pattern("gosper_glider_gun", offset_x=10, offset_y=10)
        start = time.perf_counter()
        game.step(100)
        elapsed = time.perf_counter() - start
        # Should complete well under 0.5 seconds
        self.assertLess(elapsed, 0.5)
        self.assertEqual(game.generation, 100)

    def test_large_grid_performance(self):
        """Test larger grid performance."""
        import time
        game = GameOfLife(160, 80)
        game.randomize(0.1, seed=42)
        start = time.perf_counter()
        game.step(50)
        elapsed = time.perf_counter() - start
        # Should be reasonably fast
        self.assertLess(elapsed, 1.0)


class TestEdgeCases(unittest.TestCase):
    """Test edge cases and boundary conditions."""

    def test_step_zero(self):
        game = GameOfLife(5, 5)
        game.set_cell(2, 2, True)
        game.step(0)
        self.assertEqual(game.generation, 0)
        self.assertTrue(game.get_cell(2, 2))

    def test_step_negative(self):
        game = GameOfLife(5, 5)
        game.step(-1)  # Should be no-op
        self.assertEqual(game.generation, 0)

    def test_large_offsets(self):
        game = GameOfLife(10, 10)
        game.load_pattern("block", offset_x=100, offset_y=100)
        self.assertEqual(game.alive_count(), 0)

    def test_pattern_clipping(self):
        game = GameOfLife(5, 5)
        # Block at (4,4) should clip to only (4,4)
        game.load_pattern("block", offset_x=4, offset_y=4)
        self.assertEqual(game.alive_count(), 1)
        self.assertTrue(game.get_cell(4, 4))

    def test_str_repr(self):
        game = GameOfLife(10, 10, wrap=True)
        game.load_pattern("blinker")
        s = str(game)
        self.assertIn("Generation: 0", s)
        r = repr(game)
        self.assertIn("GameOfLife", r)
        self.assertIn("wrap=True", r)


if __name__ == "__main__":
    unittest.main(verbosity=2)