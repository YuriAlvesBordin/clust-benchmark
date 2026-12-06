# Task: Interactive Liquid Simulator in HTML + CSS (+ Vanilla JS)

Build a visually polished, physically responsive, **interactive 2D Liquid Simulator** web application inside the current working directory.

## Constraints
- **Zero external dependencies**: No CDNs, no external Google Fonts, no external scripts, no npm build step. Must work 100% offline from a static local HTTP server.
- Create at least:
  - `index.html`: Semantic HTML5 entry point.
  - `styles.css`: Modern CSS3 styling (custom properties, responsive layout, clean typography, dark or translucent fluid aesthetic, mobile-friendly).
  - Optional: `app.js` / `sim.js` (vanilla JavaScript; or inline `<script>` if clean, though separate JS module/file is encouraged).

## Simulation & Visual Requirements
1. **Prominent Simulation Viewport**:
   - Render a real-time interactive 2D liquid simulation using `<canvas>` (or SVG/DOM fluid renderer) with a rendered size of at least `400x300` px on desktop (`1280x800`) and responsive sizing on mobile (`390x844`) with **zero horizontal overflow** (`scrollWidth <= innerWidth`).
   - Show rich visual fluid behavior: gravity, pouring/splashing, surface/wave or particle/metaball cohesion, container wall collisions, viscosity damping, and pointer/mouse drag interaction (clicking or dragging inside the viewport pours liquid or injects velocity/waves).
   - Start with an appealing initial state (some liquid already present or continuously pouring/animating smoothly via `requestAnimationFrame`).

2. **Required Interactive Controls** (exact `data-control` attributes for automated grading):
   - `<button data-control="toggle-play">...</button>`: Pause / Resume simulation loop.
   - `<button data-control="reset">...</button>`: Reset liquid simulation to initial state.
   - `<button data-control="pour">...</button>`: Pour / spawn a fresh burst of liquid into the container.
   - `<input type="range" data-control="gravity" ...>`: Adjust gravity strength in real time.
   - `<input type="range" data-control="viscosity" ...>`: Adjust liquid viscosity / damping in real time.
   - Ensure every control has an accessible label (`<label>` or `aria-label` or clear button text).

3. **Recommended Bonus Features**:
   - Preset mode selector (`[data-control="preset"]`, e.g., Waterfall, Dam Break, Zero-G, Slosh Tank)
   - Shake / wave impulse button (`[data-control="shake"]`)
   - Color/dye selector or speed/particle-size visual polish
   - Live status readouts such as `[data-metric="fps"]` and `[data-metric="particles"]`
   - Optional inspection hook `window.__LIQUID_SIM__ = { getState() { return { playing, particleCount, gravity, viscosity, tick }; } }`

Make sure there are zero runtime console errors, zero uncaught page errors, and crisp visual contrast on both desktop and mobile viewports.
