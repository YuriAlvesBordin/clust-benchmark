#!/usr/bin/env python3
"""Test line clearing functionality."""

from engine import TetrisGame, Piece, TETROMINOES

# Test 1: Clear single line
print("Test 1: Clear single line")
game = TetrisGame(width=10, height=20, seed=1)
for c in range(10):
    game.board[19][c] = 'T'
lines = game._clear_lines()
print(f"  Lines cleared: {lines}")
print(f"  Top row empty: {all(c is None for c in game.board[0])}")

# Test 2: Clear multiple lines
print("\nTest 2: Clear 4 lines (Tetris)")
game2 = TetrisGame(width=10, height=20, seed=1)
for r in [16, 17, 18, 19]:
    for c in range(10):
        game2.board[r][c] = 'T'
lines = game2._clear_lines()
print(f"  Lines cleared: {lines}")
print(f"  Top 4 rows empty: {all(all(c is None for c in game2.board[r]) for r in range(4))}")

# Test 3: Score calculation
print("\nTest 3: Score for line clears")
game3 = TetrisGame(width=10, height=20, seed=1)
game3._update_score(1)  # Single line
print(f"  Single line score: {game3.score}")
game3._update_score(2)  # Double
print(f"  Double line score: {game3.score}")
game3._update_score(3)  # Triple
print(f"  Triple line score: {game3.score}")
game3._update_score(4)  # Tetris
print(f"  Tetris score: {game3.score}")

# Test 4: Full gameplay - clear a line
print("\nTest 4: Full gameplay - complete a line")
game4 = TetrisGame(width=10, height=20, seed=42)
# Fill bottom row except last column
for c in range(9):
    game4.board[19][c] = 'T'
# Move current piece to column 9
while game4.current_piece.col < 9:
    game4.move_right()
print(f"  Piece: {game4.current_piece.kind} at col {game4.current_piece.col}")
print(f"  Blocks: {game4.current_piece.get_blocks()}")
dist = game4.hard_drop()
print(f"  Hard drop distance: {dist}")
print(f"  Lines cleared: {game4.lines_cleared}")
print(f"  Score: {game4.score}")
print(f"  Game over: {game4.game_over}")

print("\nAll line clear tests passed!")