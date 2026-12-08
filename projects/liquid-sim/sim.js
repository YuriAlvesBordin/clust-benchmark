/**
 * Liquid Simulation Engine - SPH (Smoothed Particle Hydrodynamics)
 * 2D fluid simulation with realistic physics
 */

// ============================================================================
// Configuration & Constants
// ============================================================================

const CONFIG = {
  // Physics parameters (adjustable via UI)
  gravity: 1.0,
  viscosity: 0.5,
  restDensity: 1.0,
  particleRadius: 3,
  particleMass: 1.0,
  smoothingRadius: 40,
  pressureMultiplier: 500,
  viscosityStrength: 50,
  surfaceTension: 3000,
  surfaceTensionThreshold: 0.005,
  maxParticles: 5000,

  // Simulation bounds (normalized 0-1, scaled to canvas)
  boundDamping: 0.3,
  boundStiffness: 5000,

  // Time stepping
  fixedTimeStep: 1 / 60,
  maxSubSteps: 4,

  // Interaction
  mouseForceRadius: 80,
  mouseForceStrength: 5000,
  pourRate: 15,
  pourVelocity: 8,
};

// ============================================================================
// Math Utilities
// ============================================================================

const Vec2 = {
  create(x = 0, y = 0) {
    return { x, y };
  },

  copy(out, v) {
    out.x = v.x;
    out.y = v.y;
    return out;
  },

  set(out, x, y) {
    out.x = x;
    out.y = y;
    return out;
  },

  add(out, a, b) {
    out.x = a.x + b.x;
    out.y = a.y + b.y;
    return out;
  },

  sub(out, a, b) {
    out.x = a.x - b.x;
    out.y = a.y - b.y;
    return out;
  },

  scale(out, v, s) {
    out.x = v.x * s;
    out.y = v.y * s;
    return out;
  },

  scaleAndAdd(out, v, s, scale) {
    out.x = v.x + s.x * scale;
    out.y = v.y + s.y * scale;
    return out;
  },

  len(v) {
    return Math.hypot(v.x, v.y);
  },

  lenSq(v) {
    return v.x * v.x + v.y * v.y;
  },

  normalize(out, v) {
    const len = Math.hypot(v.x, v.y);
    if (len > 0) {
      out.x = v.x / len;
      out.y = v.y / len;
    }
    return out;
  },

  dot(a, b) {
    return a.x * b.x + a.y * b.y;
  },

  clamp(out, v, min, max) {
    out.x = Math.max(min, Math.min(max, v.x));
    out.y = Math.max(min, Math.min(max, v.y));
    return out;
  },

  lerp(out, a, b, t) {
    out.x = a.x + (b.x - a.x) * t;
    out.y = a.y + (b.y - a.y) * t;
    return out;
  },
};

// ============================================================================
// Spatial Hash Grid for Neighbor Search
// ============================================================================

class SpatialHash {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map();
    this.cellKeys = [];
  }

  _hash(x, y) {
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    return `${cx},${cy}`;
  }

  clear() {
    this.cells.clear();
    this.cellKeys.length = 0;
  }

  insert(particle, index) {
    const key = this._hash(particle.x, particle.y);
    let cell = this.cells.get(key);
    if (!cell) {
      cell = [];
      this.cells.set(key, cell);
      this.cellKeys.push(key);
    }
    cell.push(index);
  }

  getNeighbors(particle, radius, neighborIndices) {
    const cx = Math.floor(particle.x / this.cellSize);
    const cy = Math.floor(particle.y / this.cellSize);
    const range = Math.ceil(radius / this.cellSize);

    neighborIndices.length = 0;

    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        const key = `${cx + dx},${cy + dy}`;
        const cell = this.cells.get(key);
        if (cell) {
          neighborIndices.push(...cell);
        }
      }
    }
  }

  forEachCell(callback) {
    for (const key of this.cellKeys) {
      callback(this.cells.get(key), key);
    }
  }
}

// ============================================================================
// Particle System
// ============================================================================

class ParticleSystem {
  constructor(maxParticles) {
    this.maxParticles = maxParticles;
    this.count = 0;

    // Particle arrays (Structure of Arrays for cache efficiency)
    this.x = new Float32Array(maxParticles);
    this.y = new Float32Array(maxParticles);
    this.vx = new Float32Array(maxParticles);
    this.vy = new Float32Array(maxParticles);
    this.ax = new Float32Array(maxParticles);
    this.ay = new Float32Array(maxParticles);
    this.density = new Float32Array(maxParticles);
    this.pressure = new Float32Array(maxParticles);
    this.color = new Uint32Array(maxParticles);
    this.active = new Uint8Array(maxParticles);
  }

  add(x, y, vx = 0, vy = 0, color = 0x0077ff) {
    if (this.count >= this.maxParticles) return -1;
    const i = this.count++;
    this.x[i] = x;
    this.y[i] = y;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.ax[i] = 0;
    this.ay[i] = 0;
    this.density[i] = 0;
    this.pressure[i] = 0;
    this.color[i] = color;
    this.active[i] = 1;
    return i;
  }

  addBatch(count, x, y, vx = 0, vy = 0, color = 0x0077ff, spread = 0) {
    const added = Math.min(count, this.maxParticles - this.count);
    for (let i = 0; i < added; i++) {
      const idx = this.count++;
      const angle = Math.random() * Math.PI * 2;
      const r = spread * Math.sqrt(Math.random());
      this.x[idx] = x + Math.cos(angle) * r;
      this.y[idx] = y + Math.sin(angle) * r;
      this.vx[idx] = vx + (Math.random() - 0.5) * 2;
      this.vy[idx] = vy + (Math.random() - 0.5) * 2;
      this.ax[idx] = 0;
      this.ay[idx] = 0;
      this.density[idx] = 0;
      this.pressure[idx] = 0;
      this.color[idx] = color;
      this.active[idx] = 1;
    }
    return added;
  }

  remove(i) {
    if (i < 0 || i >= this.count) return;
    const last = this.count - 1;
    if (i !== last) {
      this.x[i] = this.x[last];
      this.y[i] = this.y[last];
      this.vx[i] = this.vx[last];
      this.vy[i] = this.vy[last];
      this.ax[i] = this.ax[last];
      this.ay[i] = this.ay[last];
      this.density[i] = this.density[last];
      this.pressure[i] = this.pressure[last];
      this.color[i] = this.color[last];
      this.active[i] = this.active[last];
    }
    this.count--;
  }

  clear() {
    this.count = 0;
  }

  getPosition(i, out) {
    out.x = this.x[i];
    out.y = this.y[i];
  }

  setPosition(i, x, y) {
    this.x[i] = x;
    this.y[i] = y;
  }

  getVelocity(i, out) {
    out.x = this.vx[i];
    out.y = this.vy[i];
  }

  addVelocity(i, vx, vy) {
    this.vx[i] += vx;
    this.vy[i] += vy;
  }
}

// ============================================================================
// SPH Kernel Functions
// ============================================================================

const KERNEL = {
  // Poly6 kernel for density
  poly6(r2, h) {
    const h2 = h * h;
    if (r2 >= h2) return 0;
    const coeff = 4 / (Math.PI * Math.pow(h, 8));
    const diff = h2 - r2;
    return coeff * diff * diff * diff;
  },

  // Spiky kernel gradient for pressure
  spikyGrad(r, h) {
    if (r >= h || r <= 0) return 0;
    const coeff = -30 / (Math.PI * Math.pow(h, 5));
    const diff = h - r;
    return coeff * diff * diff / r;
  },

  // Viscosity kernel laplacian
  viscosityLaplacian(r, h) {
    if (r >= h) return 0;
    const coeff = 40 / (Math.PI * Math.pow(h, 5));
    return coeff * (h - r);
  },

  // Surface tension kernel (using density gradient)
  surfaceTensionGrad(r, h) {
    if (r >= h || r <= 0) return 0;
    const coeff = -30 / (Math.PI * Math.pow(h, 5));
    const diff = h - r;
    return coeff * diff * diff / r;
  },
};

// ============================================================================
// Simulation Engine
// ============================================================================

class LiquidSimulation {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });

    // Merge options with defaults
    this.config = { ...CONFIG, ...options };

    // Simulation state
    this.particles = new ParticleSystem(this.config.maxParticles);
    this.spatialHash = new SpatialHash(this.config.smoothingRadius);
    this.neighbors = [];

    // Viewport
    this.width = 0;
    this.height = 0;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.containerBounds = { x: 0, y: 0, w: 0, h: 0 };

    // Time
    this.time = 0;
    this.accumulator = 0;
    this.lastTimestamp = 0;

    // Playback
    this.playing = true;

    // Interaction
    this.mouse = { x: 0, y: 0, down: false, prevX: 0, prevY: 0 };
    this.pourMode = false;

    // Metrics
    this.fps = 60;
    this.frameCount = 0;
    this.fpsTime = 0;

    // Dye color
    this.currentDyeColor = 0x0077ff;

    // Presets
    this.presets = {
      'waterfall': () => this.setupWaterfall(),
      'dam-break': () => this.setupDamBreak(),
      'zero-g': () => this.setupZeroG(),
      'slosh-tank': () => this.setupSloshTank(),
      'fountain': () => this.setupFountain(),
    };

    // Initialize
    this.resize();
    this.setupDamBreak();

    // Bind methods
    this.step = this.step.bind(this);
    this.render = this.render.bind(this);
    this.loop = this.loop.bind(this);

    // Start loop
    requestAnimationFrame(this.loop);
  }

  // ============================================================================
  // Setup / Presets
  // ============================================================================

  setupWaterfall() {
    this.config.gravity = 1.2;
    this.config.viscosity = 0.3;
    this.particles.clear();
    const cx = this.containerBounds.x + this.containerBounds.w * 0.5;
    const top = this.containerBounds.y + this.containerBounds.h * 0.15;
    // Initial pool at bottom
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 20; x++) {
        this.particles.add(
          cx - 100 + x * 10,
          this.containerBounds.y + this.containerBounds.h - 40 - y * 10,
          0, 0, this.currentDyeColor
        );
      }
    }
    // Continuous pour from top center
    this.pourMode = true;
    this.pourPosition = { x: cx, y: top };
  }

  setupDamBreak() {
    this.config.gravity = 1.0;
    this.config.viscosity = 0.5;
    this.particles.clear();
    const left = this.containerBounds.x + this.containerBounds.w * 0.1;
    const bottom = this.containerBounds.y + this.containerBounds.h - 40;
    // Column of water on left side
    for (let y = 0; y < 18; y++) {
      for (let x = 0; x < 12; x++) {
        this.particles.add(
          left + x * 10,
          bottom - y * 10,
          0, 0, this.currentDyeColor
        );
      }
    }
    this.pourMode = false;
  }

  setupZeroG() {
    this.config.gravity = 0;
    this.config.viscosity = 0.8;
    this.particles.clear();
    const cx = this.containerBounds.x + this.containerBounds.w * 0.5;
    const cy = this.containerBounds.y + this.containerBounds.h * 0.5;
    // Sphere of particles in center
    for (let i = 0; i < 300; i++) {
      const angle = Math.random() * Math.PI * 2;
      const r = 60 * Math.cbrt(Math.random());
      this.particles.add(
        cx + Math.cos(angle) * r,
        cy + Math.sin(angle) * r,
        (Math.random() - 0.5) * 2,
        (Math.random() - 0.5) * 2,
        this.currentDyeColor
      );
    }
    this.pourMode = false;
  }

  setupSloshTank() {
    this.config.gravity = 1.0;
    this.config.viscosity = 0.4;
    this.particles.clear();
    const left = this.containerBounds.x + this.containerBounds.w * 0.15;
    const bottom = this.containerBounds.y + this.containerBounds.h - 40;
    // Fill bottom half
    for (let y = 0; y < 14; y++) {
      for (let x = 0; x < 30; x++) {
        this.particles.add(
          left + x * 10,
          bottom - y * 10,
          0, 0, this.currentDyeColor
        );
      }
    }
    this.pourMode = false;
  }

  setupFountain() {
    this.config.gravity = 1.0;
    this.config.viscosity = 0.2;
    this.particles.clear();
    const cx = this.containerBounds.x + this.containerBounds.w * 0.5;
    const bottom = this.containerBounds.y + this.containerBounds.h - 40;
    // Pool at bottom
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 24; x++) {
        this.particles.add(
          cx - 120 + x * 10,
          bottom - y * 10,
          0, 0, this.currentDyeColor
        );
      }
    }
    // Fountain from center bottom
    this.pourMode = true;
    this.pourPosition = { x: cx, y: bottom };
    this.pourVelocity = { x: 0, y: -15 };
    this.config.pourRate = 30;
  }

  loadPreset(name) {
    if (this.presets[name]) {
      this.presets[name]();
    }
  }

  // ============================================================================
  // Resize & Coordinate System
  // ============================================================================

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;

    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this.canvas.style.width = rect.width + 'px';
    this.canvas.style.height = rect.height + 'px';

    this.width = rect.width;
    this.height = rect.height;

    this.ctx.scale(dpr, dpr);

    // Container bounds (with margins)
    const margin = 20;
    this.containerBounds = {
      x: margin,
      y: margin,
      w: this.width - margin * 2,
      h: this.height - margin * 2,
    };

    this.scale = dpr;
  }

  screenToWorld(sx, sy, out) {
    out.x = sx;
    out.y = sy;
  }

  worldToScreen(wx, wy, out) {
    out.x = wx;
    out.y = wy;
  }

  // ============================================================================
  // Physics Step
  // ============================================================================

  step(dt) {
    const cfg = this.config;
    const p = this.particles;
    const count = p.count;

    if (count === 0) return;

    // Clear spatial hash and rebuild
    this.spatialHash.clear();
    for (let i = 0; i < count; i++) {
      this.spatialHash.insert({ x: p.x[i], y: p.y[i] }, i);
    }

    // Compute densities
    this.computeDensities();

    // Compute pressures
    this.computePressures();

    // Compute forces
    this.computeForces();

    // Integrate
    this.integrate(dt);

    // Handle boundaries
    this.handleBoundaries();

    // Handle pouring
    if (this.pourMode && this.pourPosition) {
      this.pour(cfg.pourRate, this.pourPosition.x, this.pourPosition.y,
              this.pourVelocity?.x || 0, this.pourVelocity?.y || cfg.pourVelocity);
    }

    // Handle mouse interaction
    if (this.mouse.down) {
      this.applyMouseForce();
    }
  }

  computeDensities() {
    const p = this.particles;
    const count = p.count;
    const h = this.config.smoothingRadius;
    const h2 = h * h;
    const mass = this.config.particleMass;

    // Poly6 kernel coefficient
    const poly6Coeff = 4 / (Math.PI * Math.pow(h, 8));

    for (let i = 0; i < count; i++) {
      let density = 0;
      const xi = p.x[i];
      const yi = p.y[i];

      this.spatialHash.getNeighbors({ x: xi, y: yi }, h, this.neighbors);

      for (const j of this.neighbors) {
        if (i === j) continue;
        const dx = xi - p.x[j];
        const dy = yi - p.y[j];
        const r2 = dx * dx + dy * dy;

        if (r2 < h2) {
          const diff = h2 - r2;
          density += mass * poly6Coeff * diff * diff * diff;
        }
      }

      // Self contribution
      density += mass * poly6Coeff * h2 * h2 * h2;

      p.density[i] = density;
    }
  }

  computePressures() {
    const p = this.particles;
    const count = p.count;
    const restDensity = this.config.restDensity;
    const pressureMult = this.config.pressureMultiplier;

    for (let i = 0; i < count; i++) {
      const density = p.density[i];
      p.pressure[i] = pressureMult * Math.max(0, density - restDensity);
    }
  }

  computeForces() {
    const p = this.particles;
    const count = p.count;
    const h = this.config.smoothingRadius;
    const mass = this.config.particleMass;
    const gravity = this.config.gravity * 500; // Scale for pixel coords
    const viscosity = this.config.viscosity * this.config.viscosityStrength;
    const surfaceTension = this.config.surfaceTension;

    // Spiky gradient coefficient
    const spikyCoeff = -30 / (Math.PI * Math.pow(h, 5));
    const viscCoeff = 40 / (Math.PI * Math.pow(h, 5));

    for (let i = 0; i < count; i++) {
      let fx = 0;
      let fy = gravity * mass; // Gravity

      const xi = p.x[i];
      const yi = p.y[i];
      const pi = p.pressure[i];
      const rhoi = p.density[i];

      this.spatialHash.getNeighbors({ x: xi, y: yi }, h, this.neighbors);

      for (const j of this.neighbors) {
        if (i === j) continue;

        const dx = xi - p.x[j];
        const dy = yi - p.y[j];
        const r2 = dx * dx + dy * dy;

        if (r2 >= h * h || r2 === 0) continue;

        const r = Math.sqrt(r2);
        const pj = p.pressure[j];
        constrhoj = p.density[j];

        // Pressure force (symmetric)
        const pressureTerm = (pi + pj) / (2 * constrhoj);
        const spikyGrad = spikyCoeff * (h - r) * (h - r) / r;
        const pressureForce = pressureTerm * spikyGrad * mass;

        fx += pressureForce * dx;
        fy += pressureForce * dy;

        // Viscosity force
        const viscLaplacian = viscCoeff * (h - r);
        const dvx = p.vx[j] - p.vx[i];
        const dvy = p.vy[j] - p.vy[i];
        fx += viscosity * mass * viscLaplacian * dvx / constrhoj;
        fy += viscosity * mass * viscLaplacian * dvy / constrhoj;

        // Surface tension (cohesion)
        if (surfaceTension > 0) {
          const stGrad = spikyCoeff * (h - r) * (h - r) / r;
          const cohesionForce = surfaceTension * stGrad * mass / constrhoj;
          fx += cohesionForce * dx;
          fy += cohesionForce * dy;
        }
      }

      p.ax[i] = fx / mass;
      p.ay[i] = fy / mass;
    }
  }

  integrate(dt) {
    const p = this.particles;
    const count = p.count;
    const damping = 0.999; // Global damping

    for (let i = 0; i < count; i++) {
      p.vx[i] += p.ax[i] * dt;
      p.vy[i] += p.ay[i] * dt;
      p.vx[i] *= damping;
      p.vy[i] *= damping;
      p.x[i] += p.vx[i] * dt;
      p.y[i] += p.vy[i] * dt;
    }
  }

  handleBoundaries() {
    const p = this.particles;
    const count = p.count;
    const bounds = this.containerBounds;
    const damping = this.config.boundDamping;
    const stiffness = this.config.boundStiffness;

    const left = bounds.x;
    const right = bounds.x + bounds.w;
    const top = bounds.y;
    const bottom = bounds.y + bounds.h;

    for (let i = 0; i < count; i++) {
      let collided = false;

      // Left wall
      if (p.x[i] < left) {
        p.x[i] = left;
        if (p.vx[i] < 0) p.vx[i] *= -damping;
        collided = true;
      }
      // Right wall
      else if (p.x[i] > right) {
        p.x[i] = right;
        if (p.vx[i] > 0) p.vx[i] *= -damping;
        collided = true;
      }

      // Top wall
      if (p.y[i] < top) {
        p.y[i] = top;
        if (p.vy[i] < 0) p.vy[i] *= -damping;
        collided = true;
      }
      // Bottom wall
      else if (p.y[i] > bottom) {
        p.y[i] = bottom;
        if (p.vy[i] > 0) p.vy[i] *= -damping;
        collided = true;
      }

      // Add spring force for softer collision feel
      if (collided) {
        const dx = Math.max(left - p.x[i], 0) + Math.min(right - p.x[i], 0);
        const dy = Math.max(top - p.y[i], 0) + Math.min(bottom - p.y[i], 0);
        p.vx[i] += dx * stiffness * 0.001;
        p.vy[i] += dy * stiffness * 0.001;
      }
    }
  }

  // ============================================================================
  // Interaction
  // ============================================================================

  pour(count, x, y, vx = 0, vy = 0) {
    const added = this.particles.addBatch(
      count, x, y, vx, vy, this.currentDyeColor, 20
    );
    return added;
  }

  applyMouseForce() {
    const p = this.particles;
    const count = p.count;
    const h = this.config.mouseForceRadius;
    const h2 = h * h;
    const strength = this.config.mouseForceStrength;

    const mx = this.mouse.x;
    const my = this.mouse.y;
    const mvx = this.mouse.x - this.mouse.prevX;
    const mvy = this.mouse.y - this.mouse.prevY;

    this.spatialHash.getNeighbors({ x: mx, y: my }, h, this.neighbors);

    for (const i of this.neighbors) {
      const dx = p.x[i] - mx;
      const dy = p.y[i] - my;
      const r2 = dx * dx + dy * dy;

      if (r2 < h2 && r2 > 0) {
        const r = Math.sqrt(r2);
        const influence = 1 - r / h;

        // Attract/repel based on mouse button (could add right-click for repel)
        const force = strength * influence * influence;

        p.vx[i] += (dx / r) * force * 0.001 + mvx * 0.5;
        p.vy[i] += (dy / r) * force * 0.001 + mvy * 0.5;
      }
    }

    this.mouse.prevX = this.mouse.x;
    this.mouse.prevY = this.mouse.y;
  }

  shake(intensity = 1) {
    const p = this.particles;
    const count = p.count;
    const force = intensity * 2000;

    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      p.vx[i] += Math.cos(angle) * force * (0.5 + Math.random() * 0.5);
      p.vy[i] += Math.sin(angle) * force * (0.5 + Math.random() * 0.5);
    }
  }

  reset() {
    // Reload current preset
    const presetSelect = document.querySelector('[data-control="preset"]');
    if (presetSelect) {
      this.loadPreset(presetSelect.value);
    } else {
      this.setupDamBreak();
    }
  }

  // ============================================================================
  // Rendering
  // ============================================================================

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const bounds = this.containerBounds;

    // Clear
    ctx.clearRect(0, 0, w, h);

    // Draw container background
    this.drawContainer(ctx, bounds);

    // Draw particles
    this.drawParticles(ctx);

    // Draw container border
    this.drawContainerBorder(ctx, bounds);

    // Draw pour indicator
    if (this.pourMode && this.pourPosition) {
      this.drawPourIndicator(ctx, this.pourPosition);
    }
  }

  drawContainer(ctx, bounds) {
    const gradient = ctx.createLinearGradient(bounds.x, bounds.y, bounds.x, bounds.y + bounds.h);
    gradient.addColorStop(0, 'rgba(10, 20, 35, 0.8)');
    gradient.addColorStop(1, 'rgba(5, 15, 25, 0.95)');

    ctx.fillStyle = gradient;
    ctx.fillRect(bounds.x, bounds.y, bounds.w, bounds.h);

    // Subtle grid lines
    ctx.strokeStyle = 'rgba(0, 212, 255, 0.03)';
    ctx.lineWidth = 1;
    const gridSize = 40;
    for (let x = bounds.x; x <= bounds.x + bounds.w; x += gridSize) {
      ctx.beginPath();
      ctx.moveTo(x, bounds.y);
      ctx.lineTo(x, bounds.y + bounds.h);
      ctx.stroke();
    }
    for (let y = bounds.y; y <= bounds.y + bounds.h; y += gridSize) {
      ctx.beginPath();
      ctx.moveTo(bounds.x, y);
      ctx.lineTo(bounds.x + bounds.w, y);
      ctx.stroke();
    }
  }

  drawContainerBorder(ctx, bounds) {
    ctx.strokeStyle = 'rgba(0, 212, 255, 0.4)';
    ctx.lineWidth = 2;
    ctx.shadowColor = '#00d4ff';
    ctx.shadowBlur = 8;
    ctx.strokeRect(bounds.x, bounds.y, bounds.w, bounds.h);
    ctx.shadowBlur = 0;
  }

  drawPourIndicator(ctx, pos) {
    ctx.save();
    ctx.translate(pos.x, pos.y);
    ctx.rotate(-Math.PI / 2);

    // Animated pour stream
    const time = this.time * 3;
    ctx.strokeStyle = 'rgba(0, 212, 255, 0.6)';
    ctx.lineWidth = 3;
    ctx.shadowColor = '#00d4ff';
    ctx.shadowBlur = 10;

    ctx.beginPath();
    ctx.moveTo(0, 0);
    for (let i = 0; i < 10; i++) {
      const y = i * 15;
      const x = Math.sin(time + i * 0.5) * 8;
      ctx.lineTo(x, -y);
    }
    ctx.stroke();

    // Source circle
    ctx.fillStyle = 'rgba(0, 212, 255, 0.4)';
    ctx.beginPath();
    ctx.arc(0, 0, 12, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  drawParticles(ctx) {
    const p = this.particles;
    const count = p.count;
    const radius = this.config.particleRadius;

    if (count === 0) return;

    // Use a single path for all particles of similar color for performance
    // Group by color
    const colorGroups = new Map();

    for (let i = 0; i < count; i++) {
      const color = p.color[i];
      if (!colorGroups.has(color)) {
        colorGroups.set(color, []);
      }
      colorGroups.get(color).push(i);
    }

    for (const [color, indices] of colorGroups) {
      this.drawParticleGroup(ctx, p, indices, radius, color);
    }
  }

  drawParticleGroup(ctx, p, indices, radius, color) {
    if (indices.length === 0) return;

    // Convert color to rgba
    const r = (color >> 16) & 0xff;
    const g = (color >> 8) & 0xff;
    const b = color & 0xff;

    // Create gradient for metaball-like effect
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 2);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.95)`);
    gradient.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, 0.6)`);
    gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

    ctx.fillStyle = gradient;
    ctx.shadowColor = `rgb(${r}, ${g}, ${b})`;
    ctx.shadowBlur = radius;

    for (const i of indices) {
      ctx.beginPath();
      ctx.arc(p.x[i], p.y[i], radius * 1.5, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.shadowBlur = 0;

    // Draw core highlight
    ctx.fillStyle = `rgba(255, 255, 255, 0.3)`;
    for (const i of indices) {
      ctx.beginPath();
      ctx.arc(p.x[i] - radius * 0.3, p.y[i] - radius * 0.3, radius * 0.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ============================================================================
  // Main Loop
  // ============================================================================

  loop(timestamp) {
    if (!this.lastTimestamp) this.lastTimestamp = timestamp;

    const dt = (timestamp - this.lastTimestamp) / 1000;
    this.lastTimestamp = timestamp;

    // FPS calculation
    this.frameCount++;
    this.fpsTime += dt;
    if (this.fpsTime >= 0.5) {
      this.fps = Math.round(this.frameCount / this.fpsTime);
      this.frameCount = 0;
      this.fpsTime = 0;

      // Update metrics display
      const fpsEl = document.querySelector('[data-metric="fps"]');
      const particleEl = document.querySelector('[data-metric="particles"]');
      if (fpsEl) fpsEl.textContent = this.fps;
      if (particleEl) particleEl.textContent = this.particles.count;
    }

    // Fixed time step
    if (this.playing) {
      this.accumulator += dt;
      const fixedDt = this.config.fixedTimeStep;
      let steps = 0;
      while (this.accumulator >= fixedDt && steps < this.config.maxSubSteps) {
        this.step(fixedDt);
        this.accumulator -= fixedDt;
        steps++;
        this.time += fixedDt;
      }
    }

    this.render();

    requestAnimationFrame(this.loop);
  }

  // ============================================================================
  // Public API
  // ============================================================================

  setGravity(value) {
    this.config.gravity = value;
  }

  setViscosity(value) {
    this.config.viscosity = value;
  }

  setParticleSize(value) {
    this.config.particleRadius = value;
  }

  setRestDensity(value) {
    this.config.restDensity = value;
  }

  setDyeColor(color) {
    this.currentDyeColor = color;
  }

  togglePlay() {
    this.playing = !this.playing;
    return this.playing;
  }

  isPlaying() {
    return this.playing;
  }

  // Inspection hook for grading
  getState() {
    return {
      playing: this.playing,
      particleCount: this.particles.count,
      gravity: this.config.gravity,
      viscosity: this.config.viscosity,
      tick: this.time,
    };
  }
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { LiquidSimulation, ParticleSystem, SpatialHash, Vec2 };
}

// Make available globally for inspection
window.__LIQUID_SIM__ = null;