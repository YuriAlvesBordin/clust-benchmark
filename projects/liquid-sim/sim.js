/**
 * Liquid Simulator - Particle-based 2D Fluid Simulation
 * Uses SPH (Smoothed Particle Hydrodynamics) for realistic fluid behavior
 */

// ============================================================================
// Configuration & Constants
// ============================================================================

const CONFIG = {
    // Simulation parameters
    particleRadius: 3,
    particleSpacing: 1.0,
    smoothingRadius: 40,
    targetDensity: 0.008,
    pressureMultiplier: 500,
    viscosityStrength: 0.1,
    gravity: 1.0,
    damping: 0.99,
    maxParticles: 3000,

    // Interaction
    interactionRadius: 80,
    interactionStrength: 0.5,
    pourRate: 15,
    pourVelocity: 8,

    // Rendering
    renderMode: 'metaball', // 'metaball' | 'particle' | 'circle'
    backgroundAlpha: 0.15,
    trailLength: 2,
};

// ============================================================================
// State Management
// ============================================================================

const state = {
    // Simulation state
    playing: true,
    particles: [],
    spatialHash: new Map(),
    cellSize: CONFIG.smoothingRadius,

    // Canvas & rendering
    canvas: null,
    ctx: null,
    width: 0,
    height: 0,
    dpr: 1,

    // Container bounds (in world space)
    bounds: {
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
    },

    // Interaction
    mouse: {
        x: 0,
        y: 0,
        prevX: 0,
        prevY: 0,
        down: false,
        worldX: 0,
        worldY: 0,
    },

    // Timing
    lastTime: 0,
    frameCount: 0,
    fps: 60,
    accumulator: 0,
    fixedDt: 1 / 60,
    maxSubSteps: 4,

    // UI state
    fluidColor: '#4a9eff',
    activePreset: 'waterfall',

    // Metrics
    particleCount: 0,
};

// ============================================================================
// Particle Class
// ============================================================================

class Particle {
    constructor(x, y, vx = 0, vy = 0) {
        this.x = x;
        this.y = y;
        this.vx = vx;
        this.vy = vy;
        this.ax = 0;
        this.ay = 0;
        this.density = 0;
        this.pressure = 0;
        this.neighbors = [];
        this.color = CONFIG.fluidColor || '#4a9eff';
        this.age = 0;
    }

    reset(x, y, vx = 0, vy = 0) {
        this.x = x;
        this.y = y;
        this.vx = vx;
        this.vy = vy;
        this.ax = 0;
        this.ay = 0;
        this.density = 0;
        this.pressure = 0;
        this.neighbors.length = 0;
        this.age = 0;
    }
}

// ============================================================================
// Spatial Hashing for Neighbor Search
// ============================================================================

function getCellKey(x, y, cellSize) {
    const cx = Math.floor(x / cellSize);
    const cy = Math.floor(y / cellSize);
    return `${cx},${cy}`;
}

function clearSpatialHash() {
    state.spatialHash.clear();
}

function insertParticle(particle) {
    const key = getCellKey(particle.x, particle.y, state.cellSize);
    if (!state.spatialHash.has(key)) {
        state.spatialHash.set(key, []);
    }
    state.spatialHash.get(key).push(particle);
}

function getNeighbors(particle, neighbors) {
    neighbors.length = 0;
    const cx = Math.floor(particle.x / state.cellSize);
    const cy = Math.floor(particle.y / state.cellSize);

    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const key = `${cx + dx},${cy + dy}`;
            const cell = state.spatialHash.get(key);
            if (cell) {
                for (const other of cell) {
                    if (other !== particle) {
                        neighbors.push(other);
                    }
                }
            }
        }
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
        const diff = h2 - r2;
        return (315 / (64 * Math.PI * Math.pow(h, 9))) * diff * diff * diff;
    },

    // Spiky gradient for pressure
    spikyGradient(r, h) {
        if (r >= h || r <= 0) return 0;
        const factor = -45 / (Math.PI * Math.pow(h, 6)) * Math.pow(h - r, 2);
        return factor / r;
    },

    // Viscosity kernel
    viscosity(r, h) {
        if (r >= h) return 0;
        return (45 / (Math.PI * Math.pow(h, 6))) * (h - r);
    },
};

// ============================================================================
// Simulation Core
// ============================================================================

function createParticle(x, y, vx = 0, vy = 0) {
    if (state.particles.length < CONFIG.maxParticles) {
        const p = new Particle(x, y, vx, vy);
        p.color = state.fluidColor;
        state.particles.push(p);
        return p;
    }
    // Reuse oldest particle
    const p = state.particles[0];
    state.particles.shift();
    p.reset(x, y, vx, vy);
    p.color = state.fluidColor;
    state.particles.push(p);
    return p;
}

function spawnInitialParticles() {
    state.particles.length = 0;
    const { left, right, top, bottom } = state.bounds;
    const centerX = (left + right) * 0.5;
    const centerY = (top + bottom) * 0.5;
    const spacing = CONFIG.particleRadius * 2 * CONFIG.particleSpacing;

    // Create a pool of water at the bottom center
    const startX = centerX - 80;
    const startY = bottom - 120;
    const cols = 16;
    const rows = 12;

    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            const x = startX + col * spacing + (Math.random() - 0.5) * 2;
            const y = startY + row * spacing + (Math.random() - 0.5) * 2;
            createParticle(x, y);
        }
    }
}

function computeDensityAndPressure() {
    const h = CONFIG.smoothingRadius;
    const h2 = h * h;
    const targetDensity = CONFIG.targetDensity;
    const pressureMult = CONFIG.pressureMultiplier;

    for (const p of state.particles) {
        p.density = 0;
        getNeighbors(p, p.neighbors);

        for (const neighbor of p.neighbors) {
            const dx = neighbor.x - p.x;
            const dy = neighbor.y - p.y;
            const r2 = dx * dx + dy * dy;
            if (r2 < h2) {
                p.density += KERNEL.poly6(r2, h);
            }
        }

        // Pressure from density deviation (ideal gas law approximation)
        const densityError = p.density - targetDensity;
        p.pressure = densityError * pressureMult;
    }
}

function computeForces() {
    const h = CONFIG.smoothingRadius;
    const gravity = CONFIG.gravity * 0.5; // Scale for visual appeal
    const viscosity = CONFIG.viscosityStrength * 50;

    for (const p of state.particles) {
        let fx = 0;
        let fy = gravity; // Gravity
        const neighbors = p.neighbors;

        for (const neighbor of neighbors) {
            const dx = neighbor.x - p.x;
            const dy = neighbor.y - p.y;
            const r = Math.sqrt(dx * dx + dy * dy);

            if (r > 0 && r < h) {
                // Pressure force (symmetric)
                const pressureForce = (p.pressure + neighbor.pressure) * 0.5 * KERNEL.spikyGradient(r, h);
                fx += pressureForce * dx / r;
                fy += pressureForce * dy / r;

                // Viscosity force
                const dvx = neighbor.vx - p.vx;
                const dvy = neighbor.vy - p.vy;
                const viscosityForce = viscosity * KERNEL.viscosity(r, h);
                fx += viscosityForce * dvx;
                fy += viscosityForce * dvy;
            }
        }

        // Mouse interaction force
        if (state.mouse.down) {
            const dx = state.mouse.worldX - p.x;
            const dy = state.mouse.worldY - p.y;
            const r2 = dx * dx + dy * dy;
            const interactR2 = CONFIG.interactionRadius * CONFIG.interactionRadius;
            if (r2 < interactR2 && r2 > 0) {
                const r = Math.sqrt(r2);
                const strength = CONFIG.interactionStrength * (1 - r / CONFIG.interactionRadius);
                fx += strength * dx / r;
                fy += strength * dy / r;
            }
        }

        p.ax = fx;
        p.ay = fy;
    }
}

function integrateParticles(dt) {
    const damping = CONFIG.damping;
    const { left, right, top, bottom } = state.bounds;
    const radius = CONFIG.particleRadius;
    const restitution = 0.3;

    for (const p of state.particles) {
        // Semi-implicit Euler integration
        p.vx += p.ax * dt;
        p.vy += p.ay * dt;

        p.vx *= damping;
        p.vy *= damping;

        p.x += p.vx * dt;
        p.y += p.vy * dt;

        // Boundary collisions
        if (p.x - radius < left) {
            p.x = left + radius;
            p.vx *= -restitution;
        } else if (p.x + radius > right) {
            p.x = right - radius;
            p.vx *= -restitution;
        }

        if (p.y - radius < top) {
            p.y = top + radius;
            p.vy *= -restitution;
        } else if (p.y + radius > bottom) {
            p.y = bottom - radius;
            p.vy *= -restitution;
        }

        p.age += dt;
    }
}

function stepSimulation(dt) {
    clearSpatialHash();
    for (const p of state.particles) {
        insertParticle(p);
    }

    computeDensityAndPressure();
    computeForces();
    integrateParticles(dt);
}

// ============================================================================
// Rendering
// ============================================================================

function resizeCanvas() {
    const wrapper = document.querySelector('.canvas-wrapper');
    if (!wrapper) return;

    const rect = wrapper.getBoundingClientRect();
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.width = Math.floor(rect.width * state.dpr);
    state.height = Math.floor(rect.height * state.dpr);

    state.canvas.width = state.width;
    state.canvas.height = state.height;
    state.canvas.style.width = rect.width + 'px';
    state.canvas.style.height = rect.height + 'px';

    // Update world bounds (simulation space)
    const worldWidth = rect.width;
    const worldHeight = rect.height;
    const margin = 20;

    state.bounds.left = margin;
    state.bounds.right = worldWidth - margin;
    state.bounds.top = margin;
    state.bounds.bottom = worldHeight - margin;

    // Update cell size for spatial hash
    state.cellSize = CONFIG.smoothingRadius;
}

function worldToScreen(x, y) {
    return {
        x: x * state.dpr,
        y: y * state.dpr,
    };
}

function screenToWorld(x, y) {
    return {
        x: x / state.dpr,
        y: y / state.dpr,
    };
}

function hexToRgb(hex) {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? {
        r: parseInt(result[1], 16),
        g: parseInt(result[2], 16),
        b: parseInt(result[3], 16),
    } : { r: 74, g: 158, b: 255 };
}

function renderMetaballs() {
    const { ctx, width, height, dpr } = state;
    const radius = CONFIG.particleRadius * dpr;

    // Create offscreen canvas for metaball effect
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = width;
    tempCanvas.height = height;
    const tempCtx = tempCanvas.getContext('2d');

    // Draw particles as white circles on black background
    tempCtx.fillStyle = '#000';
    tempCtx.fillRect(0, 0, width, height);

    tempCtx.fillStyle = '#fff';
    for (const p of state.particles) {
        const sx = p.x * dpr;
        const sy = p.y * dpr;
        const r = Math.max(1, radius * 2.5);
        tempCtx.beginPath();
        tempCtx.arc(sx, sy, r, 0, Math.PI * 2);
        tempCtx.fill();
    }

    // Apply threshold and blur for metaball effect
    const imageData = tempCtx.getImageData(0, 0, width, height);
    const data = imageData.data;
    const rgb = hexToRgb(state.fluidColor);

    // Simple threshold + colorize
    for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i]; // Red channel (all channels same since white)
        if (alpha > 30) {
            const factor = Math.min(1, alpha / 200);
            data[i] = Math.round(rgb.r * factor);
            data[i + 1] = Math.round(rgb.g * factor);
            data[i + 2] = Math.round(rgb.b * factor);
            data[i + 3] = Math.round(255 * factor);
        } else {
            data[i + 3] = 0;
        }
    }

    ctx.putImageData(imageData, 0, 0);
}

function renderParticles() {
    const { ctx, width, height, dpr } = state;
    const radius = Math.max(1, CONFIG.particleRadius * dpr);
    const rgb = hexToRgb(state.fluidColor);

    ctx.clearRect(0, 0, width, height);

    // Draw container boundary
    const { left, right, top, bottom } = state.bounds;
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = 2 * dpr;
    ctx.strokeRect(
        left * dpr, top * dpr,
        (right - left) * dpr, (bottom - top) * dpr
    );

    // Draw particles with velocity-based color variation
    for (const p of state.particles) {
        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
        const speedFactor = Math.min(1, speed / 10);
        const sx = p.x * dpr;
        const sy = p.y * dpr;

        ctx.beginPath();
        ctx.arc(sx, sy, radius, 0, Math.PI * 2);

        // Color based on velocity
        const r = Math.round(rgb.r * (1 - speedFactor * 0.3) + 255 * speedFactor * 0.3);
        const g = Math.round(rgb.g * (1 - speedFactor * 0.3) + 255 * speedFactor * 0.3);
        const b = Math.round(rgb.b * (1 - speedFactor * 0.3) + 100 * speedFactor * 0.3);
        ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
        ctx.fill();
    }
}

function render() {
    const { ctx } = state;

    // Clear with trail effect
    ctx.fillStyle = `rgba(10, 14, 20, ${CONFIG.backgroundAlpha})`;
    ctx.fillRect(0, 0, state.width, state.height);

    if (CONFIG.renderMode === 'metaball' && state.particles.length > 50) {
        renderMetaballs();
    } else {
        renderParticles();
    }
}

// ============================================================================
// Main Loop
// ============================================================================

function updateMetrics() {
    state.particleCount = state.particles.length;
    document.querySelector('[data-metric="particles"]').textContent = `Particles: ${state.particleCount}`;
    document.querySelector('[data-metric="fps"]').textContent = `FPS: ${Math.round(state.fps)}`;
}

function gameLoop(time) {
    if (!state.lastTime) state.lastTime = time;
    const delta = (time - state.lastTime) / 1000;
    state.lastTime = time;

    // FPS calculation
    state.frameCount++;
    if (state.frameCount % 30 === 0) {
        state.fps = 1 / Math.max(0.001, delta);
    }

    if (state.playing) {
        // Fixed timestep with accumulator
        state.accumulator += Math.min(delta, 0.1); // Cap large deltas
        let subSteps = 0;
        while (state.accumulator >= state.fixedDt && subSteps < state.maxSubSteps) {
            stepSimulation(state.fixedDt);
            state.accumulator -= state.fixedDt;
            subSteps++;
        }
    }

    render();
    updateMetrics();

    requestAnimationFrame(gameLoop);
}

// ============================================================================
// Interaction Handlers
// ============================================================================

function handlePointerDown(clientX, clientY) {
    const rect = state.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const world = screenToWorld(x, y);

    state.mouse.down = true;
    state.mouse.x = x;
    state.mouse.y = y;
    state.mouse.prevX = x;
    state.mouse.prevY = y;
    state.mouse.worldX = world.x;
    state.mouse.worldY = world.y;
}

function handlePointerMove(clientX, clientY) {
    const rect = state.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const world = screenToWorld(x, y);

    state.mouse.prevX = state.mouse.x;
    state.mouse.prevY = state.mouse.y;
    state.mouse.x = x;
    state.mouse.y = y;
    state.mouse.worldX = world.x;
    state.mouse.worldY = world.y;

    // Inject velocity when dragging
    if (state.mouse.down) {
        const vx = (world.x - state.mouse.prevX / state.dpr) * 20;
        const vy = (world.y - state.mouse.prevY / state.dpr) * 20;

        // Apply velocity to nearby particles
        for (const p of state.particles) {
            const dx = p.x - world.x;
            const dy = p.y - world.y;
            const r2 = dx * dx + dy * dy;
            const interactR2 = CONFIG.interactionRadius * CONFIG.interactionRadius;
            if (r2 < interactR2) {
                const influence = 1 - Math.sqrt(r2) / CONFIG.interactionRadius;
                p.vx += vx * influence * 0.3;
                p.vy += vy * influence * 0.3;
            }
        }
    }
}

function handlePointerUp() {
    state.mouse.down = false;
}

function setupInteraction() {
    const canvas = state.canvas;

    // Mouse events
    canvas.addEventListener('mousedown', (e) => handlePointerDown(e.clientX, e.clientY));
    window.addEventListener('mousemove', (e) => handlePointerMove(e.clientX, e.clientY));
    window.addEventListener('mouseup', handlePointerUp);

    // Touch events
    canvas.addEventListener('touchstart', (e) => {
        e.preventDefault();
        const touch = e.touches[0];
        handlePointerDown(touch.clientX, touch.clientY);
    }, { passive: false });

    canvas.addEventListener('touchmove', (e) => {
        e.preventDefault();
        const touch = e.touches[0];
        handlePointerMove(touch.clientX, touch.clientY);
    }, { passive: false });

    canvas.addEventListener('touchend', (e) => {
        e.preventDefault();
        handlePointerUp();
    }, { passive: false });

    // Prevent context menu
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ============================================================================
// Control Handlers
// ============================================================================

function togglePlay() {
    state.playing = !state.playing;
    const btn = document.getElementById('btn-toggle-play');
    const icon = btn.querySelector('.btn-icon');
    const text = btn.querySelector('.btn-text');
    btn.setAttribute('aria-pressed', state.playing);
    if (state.playing) {
        icon.textContent = '⏸';
        text.textContent = 'Pause';
        btn.setAttribute('aria-label', 'Pause simulation');
    } else {
        icon.textContent = '▶';
        text.textContent = 'Play';
        btn.setAttribute('aria-label', 'Resume simulation');
    }
}

function resetSimulation() {
    spawnInitialParticles();
    state.accumulator = 0;
}

function pourLiquid() {
    const { left, right, top } = state.bounds;
    const centerX = (left + right) * 0.5;
    const pourX = centerX + (Math.random() - 0.5) * 60;
    const pourY = top + 30;

    for (let i = 0; i < CONFIG.pourRate; i++) {
        const angle = -Math.PI / 2 + (Math.random() - 0.5) * 0.5;
        const speed = CONFIG.pourVelocity + Math.random() * 3;
        const vx = Math.cos(angle) * speed;
        const vy = Math.sin(angle) * speed;
        createParticle(
            pourX + (Math.random() - 0.5) * 20,
            pourY + (Math.random() - 0.5) * 10,
            vx, vy
        );
    }
}

function shakeFluid() {
    for (const p of state.particles) {
        p.vx += (Math.random() - 0.5) * 15;
        p.vy += (Math.random() - 0.5) * 15;
    }
}

function applyPreset(preset) {
    state.activePreset = preset;
    CONFIG.gravity = 1.0;
    CONFIG.viscosityStrength = 0.1;
    CONFIG.pressureMultiplier = 500;
    CONFIG.damping = 0.99;

    // Update UI
    document.getElementById('gravity').value = CONFIG.gravity;
    document.getElementById('gravity-value').textContent = CONFIG.gravity.toFixed(1);
    document.getElementById('viscosity').value = CONFIG.viscosityStrength;
    document.getElementById('viscosity-value').textContent = CONFIG.viscosityStrength.toFixed(2);

    document.querySelectorAll('.preset-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.preset === preset);
    });

    switch (preset) {
        case 'waterfall':
            CONFIG.gravity = 1.5;
            CONFIG.viscosityStrength = 0.05;
            CONFIG.pressureMultiplier = 400;
            break;
        case 'dam-break':
            CONFIG.gravity = 1.2;
            CONFIG.viscosityStrength = 0.15;
            CONFIG.pressureMultiplier = 600;
            break;
        case 'zero-g':
            CONFIG.gravity = 0;
            CONFIG.viscosityStrength = 0.02;
            CONFIG.pressureMultiplier = 300;
            CONFIG.damping = 0.995;
            break;
        case 'slosh':
            CONFIG.gravity = 0.8;
            CONFIG.viscosityStrength = 0.2;
            CONFIG.pressureMultiplier = 700;
            break;
    }

    document.getElementById('gravity').value = CONFIG.gravity;
    document.getElementById('gravity-value').textContent = CONFIG.gravity.toFixed(1);
    document.getElementById('viscosity').value = CONFIG.viscosityStrength;
    document.getElementById('viscosity-value').textContent = CONFIG.viscosityStrength.toFixed(2);

    resetSimulation();
}

function setGravity(value) {
    CONFIG.gravity = parseFloat(value);
    document.getElementById('gravity-value').textContent = CONFIG.gravity.toFixed(1);
    document.querySelectorAll('.preset-btn').forEach(btn => btn.classList.remove('active'));
}

function setViscosity(value) {
    CONFIG.viscosityStrength = parseFloat(value);
    document.getElementById('viscosity-value').textContent = CONFIG.viscosityStrength.toFixed(2);
    document.querySelectorAll('.preset-btn').forEach(btn => btn.classList.remove('active'));
}

function setParticleSize(value) {
    CONFIG.particleRadius = parseInt(value, 10);
    document.getElementById('particle-size-value').textContent = value;
}

function setFluidColor(color) {
    state.fluidColor = color;
    document.getElementById('fluid-color').value = color;
    document.querySelectorAll('.color-preset').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.color.toLowerCase() === color.toLowerCase());
    });
    // Update existing particles
    for (const p of state.particles) {
        p.color = color;
    }
}

function setupControls() {
    // Play/Pause
    document.getElementById('btn-toggle-play').addEventListener('click', togglePlay);

    // Reset
    document.getElementById('btn-reset').addEventListener('click', resetSimulation);

    // Pour
    document.getElementById('btn-pour').addEventListener('click', pourLiquid);

    // Shake
    document.getElementById('btn-shake').addEventListener('click', shakeFluid);

    // Sliders
    document.getElementById('gravity').addEventListener('input', (e) => setGravity(e.target.value));
    document.getElementById('viscosity').addEventListener('input', (e) => setViscosity(e.target.value));
    document.getElementById('particle-size').addEventListener('input', (e) => setParticleSize(e.target.value));

    // Presets
    document.querySelectorAll('[data-control="preset"]').forEach(btn => {
        btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });

    // Color picker
    document.getElementById('fluid-color').addEventListener('input', (e) => setFluidColor(e.target.value));
    document.querySelectorAll('.color-preset').forEach(btn => {
        btn.addEventListener('click', () => setFluidColor(btn.dataset.color));
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT') return;
        switch (e.key.toLowerCase()) {
            case ' ':
                e.preventDefault();
                togglePlay();
                break;
            case 'r':
                resetSimulation();
                break;
            case 'p':
                pourLiquid();
                break;
            case 's':
                shakeFluid();
                break;
        }
    });
}

// ============================================================================
// Inspection Hook
// ============================================================================

window.__LIQUID_SIM__ = {
    getState() {
        return {
            playing: state.playing,
            particleCount: state.particles.length,
            gravity: CONFIG.gravity,
            viscosity: CONFIG.viscosityStrength,
            tick: state.frameCount,
            bounds: { ...state.bounds },
            mouse: { ...state.mouse },
        };
    },
    getConfig() {
        return { ...CONFIG };
    },
    setConfig(cfg) {
        Object.assign(CONFIG, cfg);
    },
    pause() { state.playing = false; },
    resume() { state.playing = true; },
    reset: resetSimulation,
    pour: pourLiquid,
    shake: shakeFluid,
    applyPreset,
};

// ============================================================================
// Initialization
// ============================================================================

function init() {
    state.canvas = document.getElementById('sim-canvas');
    state.ctx = state.canvas.getContext('2d', { alpha: true, desynchronized: true });

    if (!state.ctx) {
        console.error('Failed to get canvas context');
        return;
    }

    // Initial setup
    resizeCanvas();
    spawnInitialParticles();
    setupInteraction();
    setupControls();

    // Handle resize
    let resizeTimeout;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimeout);
        resizeTimeout = setTimeout(() => {
            resizeCanvas();
        }, 100);
    });

    // Handle visibility change
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            state.lastTime = 0;
        }
    });

    // Start loop
    requestAnimationFrame(gameLoop);

    console.log('Liquid Simulator initialized');
    console.log('Inspect state: window.__LIQUID_SIM__.getState()');
}

// Start when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}