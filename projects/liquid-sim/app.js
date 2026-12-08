/**
 * Liquid Simulator - Application Controller
 * Handles UI integration, event listeners, and control binding
 */

// Wait for DOM ready
document.addEventListener('DOMContentLoaded', () => {
  // Initialize simulation
  const canvas = document.getElementById('sim-canvas');
  if (!canvas) {
    console.error('Canvas element not found');
    return;
  }

  // Create simulation instance
  window.simulation = new LiquidSimulation(canvas);
  window.__LIQUID_SIM__ = window.simulation;

  // Bind UI controls
  bindControls(window.simulation);

  // Handle window resize
  let resizeTimeout;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
      window.simulation.resize();
    }, 100);
  }, { passive: true });

  // Handle orientation change
  window.addEventListener('orientationchange', () => {
    setTimeout(() => {
      window.simulation.resize();
    }, 200);
  });

  // Prevent context menu on canvas
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  console.log('Liquid Simulator initialized');
});

/**
 * Bind all UI controls to simulation
 */
function bindControls(sim) {
  // Play/Pause toggle
  const toggleBtn = document.querySelector('[data-control="toggle-play"]');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const playing = sim.togglePlay();
      updatePlayButton(toggleBtn, playing);
    });
  }

  // Reset
  const resetBtn = document.querySelector('[data-control="reset"]');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      sim.reset();
    });
  }

  // Pour
  const pourBtn = document.querySelector('[data-control="pour"]');
  if (pourBtn) {
    pourBtn.addEventListener('click', () => {
      const bounds = sim.containerBounds;
      const cx = bounds.x + bounds.w * 0.5;
      const top = bounds.y + bounds.h * 0.15;
      sim.pour(50, cx, top, 0, sim.config.pourVelocity);
      // Visual feedback
      pourBtn.classList.add('active');
      setTimeout(() => pourBtn.classList.remove('active'), 150);
    });
  }

  // Shake
  const shakeBtn = document.querySelector('[data-control="shake"]');
  if (shakeBtn) {
    shakeBtn.addEventListener('click', () => {
      sim.shake(1.5);
      shakeBtn.classList.add('active');
      setTimeout(() => shakeBtn.classList.remove('active'), 200);
    });
  }

  // Gravity slider
  const gravitySlider = document.querySelector('[data-control="gravity"]');
  const gravityValue = document.getElementById('gravity-value');
  if (gravitySlider && gravityValue) {
    gravitySlider.addEventListener('input', (e) => {
      const value = parseFloat(e.target.value);
      sim.setGravity(value);
      gravityValue.textContent = value.toFixed(1);
    });
  }

  // Viscosity slider
  const viscositySlider = document.querySelector('[data-control="viscosity"]');
  const viscosityValue = document.getElementById('viscosity-value');
  if (viscositySlider && viscosityValue) {
    viscositySlider.addEventListener('input', (e) => {
      const value = parseFloat(e.target.value);
      sim.setViscosity(value);
      viscosityValue.textContent = value.toFixed(2);
    });
  }

  // Particle size slider
  const particleSizeSlider = document.querySelector('[data-control="particle-size"]');
  const particleSizeValue = document.getElementById('particle-size-value');
  if (particleSizeSlider && particleSizeValue) {
    particleSizeSlider.addEventListener('input', (e) => {
      const value = parseInt(e.target.value, 10);
      sim.setParticleSize(value);
      particleSizeValue.textContent = value;
    });
  }

  // Rest density slider
  const restDensitySlider = document.querySelector('[data-control="rest-density"]');
  const restDensityValue = document.getElementById('rest-density-value');
  if (restDensitySlider && restDensityValue) {
    restDensitySlider.addEventListener('input', (e) => {
      const value = parseFloat(e.target.value);
      sim.setRestDensity(value);
      restDensityValue.textContent = value.toFixed(1);
    });
  }

  // Preset selector
  const presetSelect = document.querySelector('[data-control="preset"]');
  if (presetSelect) {
    presetSelect.addEventListener('change', (e) => {
      sim.loadPreset(e.target.value);
    });
  }

  // Dye color picker
  const dyeRadios = document.querySelectorAll('input[name="dye-color"]');
  dyeRadios.forEach(radio => {
    radio.addEventListener('change', (e) => {
      if (e.target.checked) {
        const color = parseInt(e.target.value.replace('#', ''), 16);
        sim.setDyeColor(color);
      }
    });
  });

  // Mouse/Touch interaction on canvas
  bindCanvasInteraction(sim);

  // Keyboard shortcuts
  bindKeyboardShortcuts(sim);
}

/**
 * Update play/pause button appearance
 */
function updatePlayButton(btn, playing) {
  const icon = btn.querySelector('.btn-icon');
  const text = btn.querySelector('.btn-text');

  if (playing) {
    icon.classList.remove('play-icon');
    icon.classList.add('pause-icon');
    if (text) text.textContent = 'Pause';
    btn.setAttribute('aria-label', 'Pause simulation');
  } else {
    icon.classList.remove('pause-icon');
    icon.classList.add('play-icon');
    if (text) text.textContent = 'Play';
    btn.setAttribute('aria-label', 'Resume simulation');
  }
}

/**
 * Bind mouse and touch interaction on canvas
 */
function bindCanvasInteraction(sim) {
  const canvas = sim.canvas;
  const rect = canvas.getBoundingClientRect();

  // Mouse events
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // Only left click
    handlePointerDown(sim, e.clientX, e.clientY);
  });

  window.addEventListener('mousemove', (e) => {
    handlePointerMove(sim, e.clientX, e.clientY);
  });

  window.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    handlePointerUp(sim);
  });

  // Touch events
  canvas.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (e.touches.length > 0) {
      handlePointerDown(sim, e.touches[0].clientX, e.touches[0].clientY);
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (e.touches.length > 0) {
      handlePointerMove(sim, e.touches[0].clientX, e.touches[0].clientY);
    }
  }, { passive: false });

  canvas.addEventListener('touchend', (e) => {
    e.preventDefault();
    handlePointerUp(sim);
  }, { passive: false });

  canvas.addEventListener('touchcancel', (e) => {
    handlePointerUp(sim);
  }, { passive: false });

  // Mouse leave
  canvas.addEventListener('mouseleave', () => {
    handlePointerUp(sim);
  });
}

/**
 * Handle pointer down
 */
function handlePointerDown(sim, clientX, clientY) {
  const rect = sim.canvas.getBoundingClientRect();
  sim.mouse.x = clientX - rect.left;
  sim.mouse.y = clientY - rect.top;
  sim.mouse.prevX = sim.mouse.x;
  sim.mouse.prevY = sim.mouse.y;
  sim.mouse.down = true;
}

/**
 * Handle pointer move
 */
function handlePointerMove(sim, clientX, clientY) {
  if (!sim.mouse.down) return;
  const rect = sim.canvas.getBoundingClientRect();
  sim.mouse.x = clientX - rect.left;
  sim.mouse.y = clientY - rect.top;
}

/**
 * Handle pointer up
 */
function handlePointerUp(sim) {
  sim.mouse.down = false;
}

/**
 * Bind keyboard shortcuts
 */
function bindKeyboardShortcuts(sim) {
  document.addEventListener('keydown', (e) => {
    // Ignore if typing in input
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;

    switch (e.code) {
      case 'Space':
        e.preventDefault();
        const playing = sim.togglePlay();
        const toggleBtn = document.querySelector('[data-control="toggle-play"]');
        if (toggleBtn) updatePlayButton(toggleBtn, playing);
        break;

      case 'KeyR':
        e.preventDefault();
        sim.reset();
        break;

      case 'KeyP':
        e.preventDefault();
        const pourBtn = document.querySelector('[data-control="pour"]');
        if (pourBtn) pourBtn.click();
        break;

      case 'KeyS':
        e.preventDefault();
        const shakeBtn = document.querySelector('[data-control="shake"]');
        if (shakeBtn) shakeBtn.click();
        break;

      case 'Digit1':
      case 'Digit2':
      case 'Digit3':
      case 'Digit4':
      case 'Digit5':
        const presetSelect = document.querySelector('[data-control="preset"]');
        if (presetSelect) {
          const presets = ['waterfall', 'dam-break', 'zero-g', 'slosh-tank', 'fountain'];
          const idx = parseInt(e.code.slice(-1), 10) - 1;
          if (presets[idx]) {
            presetSelect.value = presets[idx];
            presetSelect.dispatchEvent(new Event('change'));
          }
        }
        break;

      case 'ArrowUp':
        e.preventDefault();
        adjustSlider(sim, 'gravity', 0.1);
        break;

      case 'ArrowDown':
        e.preventDefault();
        adjustSlider(sim, 'gravity', -0.1);
        break;

      case 'ArrowRight':
        e.preventDefault();
        adjustSlider(sim, 'viscosity', 0.05);
        break;

      case 'ArrowLeft':
        e.preventDefault();
        adjustSlider(sim, 'viscosity', -0.05);
        break;
    }
  });
}

/**
 * Adjust slider value via keyboard
 */
function adjustSlider(sim, controlName, delta) {
  const slider = document.querySelector(`[data-control="${controlName}"]`);
  const valueEl = document.getElementById(`${controlName}-value`);
  if (!slider || !valueEl) return;

  const step = parseFloat(slider.step) || 0.1;
  const min = parseFloat(slider.min);
  const max = parseFloat(slider.max);
  let value = parseFloat(slider.value) + delta;
  value = Math.max(min, Math.min(max, value));
  value = Math.round(value / step) * step;

  slider.value = value;
  slider.dispatchEvent(new Event('input'));
}

/**
 * Utility: Parse hex color to integer
 */
function parseHexColor(hex) {
  return parseInt(hex.replace('#', ''), 16);
}

// Export for testing
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { bindControls, parseHexColor };
}