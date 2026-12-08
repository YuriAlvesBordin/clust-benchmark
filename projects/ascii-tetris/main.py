#!/usr/bin/env python3
"""
ASCII Tetris - CLI entry point.
Supports both interactive play and deterministic headless execution.
"""

import sys
import argparse
import json
import time
import os
from typing import List, Optional

from engine import TetrisGame, create_game


def parse_moves(moves_str: str) -> List[str]:
    """Parse comma-separated move string into list of move tokens."""
    if not moves_str:
        return []
    return [m.strip().upper() for m in moves_str.split(",") if m.strip()]


def execute_moves(game: TetrisGame, moves: List[str]) -> None:
    """Execute a sequence of moves on the game."""
    move_map = {
        "L": game.move_left,
        "R": game.move_right,
        "CW": game.rotate_cw,
        "CCW": game.rotate_ccw,
        "D": game.move_down,
        "HD": game.hard_drop,
        "TICK": game.step,
        "HOLD": game.hold,
    }
    
    for move in moves:
        if move in move_map:
            move_map[move]()
        else:
            print(f"Warning: Unknown move '{move}', skipping", file=sys.stderr)
        
        if game.game_over:
            break


def clear_screen() -> None:
    """Clear the terminal screen."""
    os.system("cls" if os.name == "nt" else "clear")


def hide_cursor() -> None:
    """Hide the terminal cursor."""
    print("\033[?25l", end="", flush=True)


def show_cursor() -> None:
    """Show the terminal cursor."""
    print("\033[?25h", end="", flush=True)


def move_cursor_home() -> None:
    """Move cursor to home position."""
    print("\033[H", end="", flush=True)


def interactive_mode(game: TetrisGame, tick_rate: float = 0.5) -> None:
    """Run interactive terminal game loop."""
    import select
    import tty
    import termios
    
    # Save terminal settings
    old_settings = termios.tcgetattr(sys.stdin)
    
    try:
        # Set raw mode
        tty.setcbreak(sys.stdin.fileno())
        hide_cursor()
        
        last_tick = time.time()
        
        while not game.game_over:
            # Render
            move_cursor_home()
            print(game.render_ascii())
            
            # Check for input (non-blocking)
            ready, _, _ = select.select([sys.stdin], [], [], 0)
            if ready:
                key = sys.stdin.read(1)
                # Handle escape sequences (arrow keys)
                if key == "\x1b":
                    next_chars = sys.stdin.read(2)
                    if next_chars == "[A":  # Up arrow
                        game.rotate_cw()
                    elif next_chars == "[B":  # Down arrow
                        game.move_down()
                    elif next_chars == "[C":  # Right arrow
                        game.move_right()
                    elif next_chars == "[D":  # Left arrow
                        game.move_left()
                elif key in ("q", "Q"):
                    break
                elif key in (" ", " "):  # Space = hard drop
                    game.hard_drop()
                elif key in ("c", "C"):  # C = hold
                    game.hold()
                elif key in ("z", "Z"):  # Z = rotate CCW
                    game.rotate_ccw()
                elif key in ("x", "X"):  # X = rotate CW
                    game.rotate_cw()
            
            # Gravity tick
            now = time.time()
            if now - last_tick >= tick_rate:
                game.step()
                last_tick = now
            
            time.sleep(0.01)
        
        # Game over screen
        move_cursor_home()
        print(game.render_ascii())
        print("\nGame Over! Press Enter to exit...")
        sys.stdin.read(1)
    
    finally:
        # Restore terminal settings
        termios.tcsetattr(sys.stdin, termios.TCSADRAIN, old_settings)
        show_cursor()


def interactive_mode_windows(game: TetrisGame, tick_rate: float = 0.5) -> None:
    """Run interactive terminal game loop on Windows."""
    import msvcrt
    
    hide_cursor()
    last_tick = time.time()
    
    try:
        while not game.game_over:
            move_cursor_home()
            print(game.render_ascii())
            
            # Check for input
            if msvcrt.kbhit():
                key = msvcrt.getch()
                if key == b"\xe0":  # Arrow key prefix
                    key = msvcrt.getch()
                    if key == b"H":  # Up
                        game.rotate_cw()
                    elif key == b"P":  # Down
                        game.move_down()
                    elif key == b"M":  # Right
                        game.move_right()
                    elif key == b"K":  # Left
                        game.move_left()
                elif key in (b"q", b"Q"):
                    break
                elif key == b" ":  # Space = hard drop
                    game.hard_drop()
                elif key in (b"c", b"C"):  # C = hold
                    game.hold()
                elif key in (b"z", b"Z"):  # Z = rotate CCW
                    game.rotate_ccw()
                elif key in (b"x", b"X"):  # X = rotate CW
                    game.rotate_cw()
            
            # Gravity tick
            now = time.time()
            if now - last_tick >= tick_rate:
                game.step()
                last_tick = now
            
            time.sleep(0.01)
        
        # Game over screen
        move_cursor_home()
        print(game.render_ascii())
        print("\nGame Over! Press any key to exit...")
        msvcrt.getch()
    
    finally:
        show_cursor()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="ASCII Tetris - Pure Python Tetris in the terminal",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python main.py                      # Interactive play
  python main.py --headless --moves "R,CW,HD" --seed 42
  python main.py --headless --moves "L,R,TICK" --seed 123 --json

Interactive Controls:
  Left/Right Arrow  - Move piece
  Up Arrow / X      - Rotate clockwise
  Z                 - Rotate counter-clockwise
  Down Arrow        - Soft drop
  Space             - Hard drop
  C                 - Hold piece
  Q                 - Quit
        """
    )
    
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run in headless mode (non-interactive)"
    )
    parser.add_argument(
        "--moves",
        type=str,
        default="",
        help="Comma-separated move sequence for headless mode"
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Random seed for deterministic gameplay"
    )
    parser.add_argument(
        "--width",
        type=int,
        default=10,
        help="Playfield width (default: 10)"
    )
    parser.add_argument(
        "--height",
        type=int,
        default=20,
        help="Playfield height (default: 20)"
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output final state as JSON (headless mode only)"
    )
    parser.add_argument(
        "--tick-rate",
        type=float,
        default=0.5,
        help="Gravity tick rate in seconds (interactive mode, default: 0.5)"
    )
    
    args = parser.parse_args()
    
    # Create game
    game = create_game(args.width, args.height, args.seed)
    
    if args.headless:
        # Headless mode: execute moves and exit
        moves = parse_moves(args.moves)
        execute_moves(game, moves)
        
        if args.json:
            # Output JSON
            result = game.to_json_dict()
            print(json.dumps(result))
        else:
            # Output final frame
            print(game.render_ascii())
        
        return 0
    else:
        # Interactive mode
        if os.name == "nt":
            interactive_mode_windows(game, args.tick_rate)
        else:
            interactive_mode(game, args.tick_rate)
        return 0


if __name__ == "__main__":
    sys.exit(main())