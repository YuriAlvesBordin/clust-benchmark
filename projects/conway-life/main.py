#!/usr/bin/env python3
"""
Conway's Game of Life - CLI Entry Point

Supports both interactive terminal simulation and deterministic headless execution.
Pure Python 3.10+ standard library only.
"""

import argparse
import json
import sys
import time
import os

from engine import GameOfLife


def clear_screen():
    """Clear the terminal screen."""
    os.system('cls' if os.name == 'nt' else 'clear')


def move_cursor_home():
    """Move cursor to home position (top-left)."""
    sys.stdout.write('\033[H')
    sys.stdout.flush()


def hide_cursor():
    """Hide the terminal cursor."""
    sys.stdout.write('\033[?25l')
    sys.stdout.flush()


def show_cursor():
    """Show the terminal cursor."""
    sys.stdout.write('\033[?25h')
    sys.stdout.flush()


def run_interactive(game: GameOfLife, delay: float = 0.1) -> None:
    """
    Run interactive animation in the terminal.
    
    Args:
        game: GameOfLife instance
        delay: Delay between generations in seconds
    """
    hide_cursor()
    try:
        while True:
            move_cursor_home()
            print(game.render_ascii())
            sys.stdout.flush()
            
            # Check for stdin input (non-blocking would be better but requires select)
            # For simplicity, we'll just sleep and allow Ctrl+C to exit
            time.sleep(delay)
            game.step()
    except KeyboardInterrupt:
        pass
    finally:
        show_cursor()
        print("\nSimulation stopped.")


def run_headless(
    pattern: str,
    width: int,
    height: int,
    steps: int,
    wrap: bool = False,
    seed: int | None = None,
    random_density: float | None = None,
    output_json: bool = False
) -> int:
    """
    Run headless simulation and output final state.
    
    Returns:
        Exit code (0 for success)
    """
    game = GameOfLife(width=width, height=height, wrap=wrap, seed=seed)
    
    if pattern == 'random' and random_density is not None:
        # Random pattern
        rng = random.Random(seed)
        for y in range(height):
            for x in range(width):
                if rng.random() < random_density:
                    game.set_cell(x, y, True)
    else:
        # Built-in pattern
        game.load_pattern(pattern)
    
    game.step(steps)
    
    if output_json:
        result = game.to_json()
        print(json.dumps(result))
    else:
        print(game.render_ascii())
    
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Conway's Game of Life simulator",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Interactive mode with glider
  python main.py --pattern glider
  
  # Headless mode: run 100 steps of glider gun, output JSON
  python main.py --headless --pattern gosper_glider_gun --width 80 --height 40 --steps 100 --json
  
  # Random pattern with 30% density
  python main.py --headless --pattern random --random-density 0.3 --width 40 --height 20 --steps 50
  
  # Toroidal (wrap) mode
  python main.py --headless --pattern pulsar --wrap --steps 10
        """
    )
    
    # Mode selection
    parser.add_argument(
        '--headless',
        action='store_true',
        help='Run in headless mode (no interactive animation)'
    )
    
    # Grid configuration
    parser.add_argument(
        '--width', '-w',
        type=int,
        default=40,
        help='Grid width (default: 40)'
    )
    parser.add_argument(
        '--height',
        type=int,
        default=20,
        help='Grid height (default: 20)'
    )
    parser.add_argument(
        '--wrap',
        action='store_true',
        help='Use toroidal wrap-around boundaries'
    )
    parser.add_argument(
        '--seed',
        type=int,
        default=None,
        help='Random seed for reproducibility'
    )
    
    # Pattern selection
    parser.add_argument(
        '--pattern', '-p',
        type=str,
        default='glider',
        help='Pattern name: block, blinker, toad, beacon, glider, lwss, pulsar, gosper_glider_gun, or random (default: glider)'
    )
    parser.add_argument(
        '--random-density',
        type=float,
        default=0.3,
        help='Density for random pattern (0.0 to 1.0, default: 0.3)'
    )
    
    # Simulation parameters
    parser.add_argument(
        '--steps', '-s',
        type=int,
        default=100,
        help='Number of generations to simulate (default: 100)'
    )
    parser.add_argument(
        '--delay', '-d',
        type=float,
        default=0.1,
        help='Delay between generations in interactive mode (seconds, default: 0.1)'
    )
    
    # Output options
    parser.add_argument(
        '--json',
        action='store_true',
        help='Output final state as JSON (headless mode only)'
    )
    
    args = parser.parse_args()
    
    # Validate arguments
    if args.width <= 0 or args.height <= 0:
        print("Error: Width and height must be positive", file=sys.stderr)
        return 1
    
    if args.steps < 0:
        print("Error: Steps must be non-negative", file=sys.stderr)
        return 1
    
    if args.random_density < 0.0 or args.random_density > 1.0:
        print("Error: Random density must be between 0.0 and 1.0", file=sys.stderr)
        return 1
    
    if args.delay < 0:
        print("Error: Delay must be non-negative", file=sys.stderr)
        return 1
    
    # Validate pattern name
    valid_patterns = {
        'block', 'blinker', 'toad', 'beacon', 'glider', 'lwss',
        'pulsar', 'gosper_glider_gun', 'random'
    }
    if args.pattern.lower() not in valid_patterns:
        print(f"Error: Unknown pattern '{args.pattern}'. Valid patterns: {', '.join(sorted(valid_patterns))}", file=sys.stderr)
        return 1
    
    if args.headless:
        return run_headless(
            pattern=args.pattern.lower(),
            width=args.width,
            height=args.height,
            steps=args.steps,
            wrap=args.wrap,
            seed=args.seed,
            random_density=args.random_density if args.pattern.lower() == 'random' else None,
            output_json=args.json
        )
    else:
        # Interactive mode
        game = GameOfLife(
            width=args.width,
            height=args.height,
            wrap=args.wrap,
            seed=args.seed
        )
        game.load_pattern(args.pattern.lower())
        run_interactive(game, delay=args.delay)
        return 0


if __name__ == '__main__':
    import random
    sys.exit(main())