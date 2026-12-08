#!/usr/bin/env python3
"""
ASCII Tetris - CLI entry point.
Supports both interactive terminal play and deterministic headless execution.
"""

import sys
import argparse
import json
import time
import os
from typing import List, Optional

from engine import TetrisGame, Piece


def parse_moves(moves_str: str) -> List[str]:
    """Parse comma-separated move string into list of move tokens."""
    if not moves_str:
        return []
    return [m.strip().upper() for m in moves_str.split(",") if m.strip()]


def execute_move(game: TetrisGame, move: str) -> bool:
    """Execute a single move on the game. Returns True if move was valid."""
    move = move.upper()
    if move == "L":
        return game.move_left()
    elif move == "R":
        return game.move_right()
    elif move == "CW":
        return game.rotate_cw()
    elif move == "CCW":
        return game.rotate_ccw()
    elif move == "D":
        return game.move_down()
    elif move == "HD":
        game.hard_drop()
        return True
    elif move == "TICK":
        return game.step()
    elif move == "HOLD":
        return game.hold()
    else:
        print(f"Warning: Unknown move '{move}', skipping", file=sys.stderr)
        return False


def run_headless(game: TetrisGame, moves: List[str], json_output: bool = False) -> None:
    """Run game in headless mode with given move sequence."""
    for move in moves:
        if game.game_over:
            break
        execute_move(game, move)

    if json_output:
        result = game.to_json_dict()
        print(json.dumps(result))
    else:
        print(game.render_ascii())


def clear_screen() -> None:
    """Clear terminal screen."""
    os.system('cls' if os.name == 'nt' else 'clear')


def get_key() -> Optional[str]:
    """Get a single keypress (cross-platform). Returns None on EOF."""
    try:
        if os.name == 'nt':
            import msvcrt
            if msvcrt.kbhit():
                key = msvcrt.getch()
                if key == b'\xe0':  # Arrow key prefix
                    key = msvcrt.getch()
                    return {b'H': 'UP', b'P': 'DOWN', b'K': 'LEFT', b'M': 'RIGHT'}.get(key, None)
                return key.decode('utf-8', errors='ignore').upper()
        else:
            import termios
            import tty
            fd = sys.stdin.fileno()
            old_settings = termios.tcgetattr(fd)
            try:
                tty.setraw(fd)
                ch = sys.stdin.read(1)
                if ch == '\x1b':  # Escape sequence
                    ch2 = sys.stdin.read(1)
                    if ch2 == '[':
                        ch3 = sys.stdin.read(1)
                        return {'A': 'UP', 'B': 'DOWN', 'C': 'RIGHT', 'D': 'LEFT'}.get(ch3, None)
                return ch.upper()
            finally:
                termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)
    except (EOFError, KeyboardInterrupt):
        return None
    except Exception:
        return None
    return None


def run_interactive(game: TetrisGame, tick_rate: float = 0.5) -> None:
    """Run game in interactive terminal mode."""
    last_tick = time.time()
    tick_interval = 1.0 / max(1, game.level) * 0.5  # Base speed, decreases with level

    try:
        while not game.game_over:
            clear_screen()
            print(game.render_ascii())
            print("\nControls: Arrows/WASD=Move, UP/W=Rotate, SPACE=Hard Drop, C=Hold, Q=Quit")

            # Calculate time until next gravity tick
            now = time.time()
            time_until_tick = tick_interval - (now - last_tick)

            # Poll for input with timeout
            if time_until_tick > 0:
                # Use select for non-blocking input with timeout
                import select
                ready, _, _ = select.select([sys.stdin], [], [], min(time_until_tick, 0.1))
                if ready:
                    key = get_key()
                    if key:
                        handle_key(game, key)
            else:
                # Time for gravity tick
                game.step()
                last_tick = time.time()
                tick_interval = 1.0 / max(1, game.level) * 0.5

        # Game over screen
        clear_screen()
        print(game.render_ascii())
        print("\nGame Over! Press any key to exit...")
        get_key()

    except KeyboardInterrupt:
        print("\n\nGame interrupted.")
        sys.exit(0)


def handle_key(game: TetrisGame, key: str) -> None:
    """Handle a keypress in interactive mode."""
    key = key.upper()
    if key in ('Q', 'ESC'):
        sys.exit(0)
    elif key in ('LEFT', 'A', 'H'):
        game.move_left()
    elif key in ('RIGHT', 'D', 'L'):
        game.move_right()
    elif key in ('DOWN', 'S', 'J'):
        game.move_down()
    elif key in ('UP', 'W', 'K', 'CW'):
        game.rotate_cw()
    elif key in ('Z', 'CCW'):
        game.rotate_ccw()
    elif key in (' ', 'SPACE'):
        game.hard_drop()
    elif key in ('C', 'HOLD'):
        game.hold()
    elif key == 'P':
        # Pause - wait for another P
        print("PAUSED - Press P to continue")
        while True:
            k = get_key()
            if k and k.upper() == 'P':
                break


def main() -> int:
    parser = argparse.ArgumentParser(
        description="ASCII Tetris - Playable terminal Tetris game",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python main.py                    # Interactive mode
  python main.py --headless --moves "R,CW,D,HD" --seed 42
  python main.py --headless --moves "L,R,CW,CCW,D,HD,TICK,HOLD" --seed 123 --json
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
        help="Comma-separated move sequence for headless mode (L,R,CW,CCW,D,HD,TICK,HOLD)"
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Random seed for deterministic piece sequence"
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
        help="Base tick rate in seconds for interactive mode (default: 0.5)"
    )

    args = parser.parse_args()

    # Create game
    game = TetrisGame(width=args.width, height=args.height, seed=args.seed)

    if args.headless:
        moves = parse_moves(args.moves)
        run_headless(game, moves, json_output=args.json)
    else:
        if args.moves:
            print("Warning: --moves ignored in interactive mode", file=sys.stderr)
        run_interactive(game, tick_rate=args.tick_rate)

    return 0


if __name__ == "__main__":
    sys.exit(main())