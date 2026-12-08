#!/usr/bin/env python3
"""
Conway's Game of Life - CLI Entry Point
Pure Python 3.10+ standard library only.
"""

from __future__ import annotations
import argparse
import json
import sys
import time
import os

from engine import GameOfLife


BUILTIN_PATTERNS = [
    "block", "blinker", "toad", "beacon", "glider",
    "lwss", "pulsar", "gosper_glider_gun"
]


def create_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Conway's Game of Life simulator",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=f"""
Built-in patterns: {", ".join(BUILTIN_PATTERNS)}

Examples:
  python main.py --headless --pattern glider --steps 50 --width 40 --height 20
  python main.py --headless --pattern random --random-density 0.3 --steps 100 --json
  python main.py --pattern pulsar --width 60 --height 40
        """,
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run in headless mode (no interactive animation)",
    )
    parser.add_argument(
        "--pattern",
        type=str,
        default="glider",
        help=f"Pattern to load (built-in name or 'random'). Built-ins: {', '.join(BUILTIN_PATTERNS)}",
    )
    parser.add_argument(
        "--random-density",
        type=float,
        default=0.3,
        help="Density for random pattern (0.0 to 1.0)",
    )
    parser.add_argument(
        "--width",
        type=int,
        default=40,
        help="Grid width (columns)",
    )
    parser.add_argument(
        "--height",
        type=int,
        default=20,
        help="Grid height (rows)",
    )
    parser.add_argument(
        "--steps",
        type=int,
        default=10,
        help="Number of generations to simulate (headless mode)",
    )
    parser.add_argument(
        "--wrap",
        action="store_true",
        help="Use toroidal (wrap-around) boundaries",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Random seed for reproducibility",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output final state as JSON (headless mode only)",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=0.1,
        help="Delay between generations in interactive mode (seconds)",
    )
    parser.add_argument(
        "--offset-x",
        type=int,
        default=0,
        help="X offset for pattern placement",
    )
    parser.add_argument(
        "--offset-y",
        type=int,
        default=0,
        help="Y offset for pattern placement",
    )
    return parser


def clear_screen() -> None:
    """Clear the terminal screen using ANSI escape codes."""
    sys.stdout.write("\033[2J\033[H")
    sys.stdout.flush()


def move_cursor_home() -> None:
    """Move cursor to home position."""
    sys.stdout.write("\033[H")
    sys.stdout.flush()


def run_headless(args: argparse.Namespace) -> int:
    """Run simulation in headless mode."""
    game = GameOfLife(args.width, args.height, args.wrap, args.seed)

    if args.pattern.lower() == "random":
        game.randomize(args.random_density)
    else:
        game.load_pattern(args.pattern, args.offset_x, args.offset_y)

    game.step(args.steps)

    if args.json:
        output = game.to_json()
        json.dump(output, sys.stdout)
        sys.stdout.write("\n")
    else:
        sys.stdout.write(game.render_ascii())
        sys.stdout.write("\n")

    return 0


def run_interactive(args: argparse.Namespace) -> int:
    """Run simulation in interactive terminal mode."""
    game = GameOfLife(args.width, args.height, args.wrap, args.seed)

    if args.pattern.lower() == "random":
        game.randomize(args.random_density)
    else:
        game.load_pattern(args.pattern, args.offset_x, args.offset_y)

    try:
        clear_screen()
        while True:
            move_cursor_home()
            sys.stdout.write(game.render_ascii())
            sys.stdout.write("\n\nPress Ctrl+C to exit")
            sys.stdout.flush()

            game.step(1)
            time.sleep(args.delay)
    except KeyboardInterrupt:
        sys.stdout.write("\n\nSimulation stopped.\n")
        sys.stdout.flush()
        return 0


def main() -> int:
    parser = create_parser()
    args = parser.parse_args()

    # Validate arguments
    if args.width <= 0 or args.height <= 0:
        parser.error("width and height must be positive")
    if args.steps < 0:
        parser.error("steps must be non-negative")
    if not 0.0 <= args.random_density <= 1.0:
        parser.error("random-density must be between 0.0 and 1.0")
    if args.delay < 0:
        parser.error("delay must be non-negative")

    if args.headless:
        return run_headless(args)
    else:
        return run_interactive(args)


if __name__ == "__main__":
    sys.exit(main())