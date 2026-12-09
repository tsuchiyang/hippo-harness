import { createGlass, engine, renderLensMap } from './vendor/liquid-glass.js';
import { animateMotion } from './motion.js';

const surfaces = {
  control: { radius: 16, refraction: 3, bezel: 0.44, blur: 0.35, specular: 0.19 },
  composer: { radius: 16, refraction: 5.5, bezel: 0.42, blur: 0.35, specular: 0.30 },
  sidebar: { radius: 9, refraction: 10.5, bezel: 0.72, invert: true, specular: 0 },
};

const reducedEffects = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active), (prefers-contrast: more)');
let themeReveal;
let pendingThemeToggle;

function appearanceMotion() {
  return !document.hidden && document.documentElement.dataset.motion !== 'reduced' && !reducedEffects.matches;
}

export function revealTheme(trigger, apply) {
  if (themeReveal) {
    // A pair of clicks during the reveal leaves the same theme selected.
    pendingThemeToggle = pendingThemeToggle ? undefined : apply;
    return;
  }
  if (!appearanceMotion()) {
    apply();
    return;
  }

  const root = document.documentElement;
  const bounds = trigger.getBoundingClientRect();
  const x = bounds.left + bounds.width / 2;
  const y = bounds.top + bounds.height / 2;
  const edge = 148;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)) + edge;
  const wasDark = root.dataset.theme === 'dark';
  const previous = getComputedStyle(root).getPropertyValue('--bg').trim();
  const washAlpha = wasDark ? 48 : 34;
  const crestAlpha = wasDark ? 24 : 18;

  // Spin & settle the theme glyph cleanly
  const icon = trigger.querySelector('.glyph');
  icon?.animate(
    [
      { transform: 'rotate(0deg) scale(0.86)' },
      { transform: 'rotate(180deg) scale(1.06)', offset: 0.65 },
      { transform: 'rotate(180deg) scale(1)' },
    ],
    { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
  );

  // Smooth CSS token interpolation alongside a soft optical radial wave (zero full-page snapshot crash risk)
  root.dataset.themeTransitioning = 'true';
  const wash = document.createElement('div');
  wash.className = 'theme-reveal-wash';
  wash.setAttribute('aria-hidden', 'true');
  wash.style.setProperty('--theme-reveal-origin', `${x}px ${y}px`);
  wash.style.setProperty('--theme-reveal-edge', edge + 'px');
  wash.style.setProperty('--theme-reveal-tint', `color-mix(in srgb, ${previous} ${washAlpha}%, transparent)`);
  wash.style.setProperty('--theme-reveal-crest', `color-mix(in srgb, ${wasDark ? '#ffffff' : '#18181b'} ${crestAlpha}%, transparent)`);
  apply();
  document.body.append(wash);
  const animation = wash.animate(
    [
      { '--theme-reveal-radius': '0px', opacity: 1 },
      { '--theme-reveal-radius': Math.round(radius * 0.72) + 'px', opacity: 0.92, offset: 0.68 },
      { '--theme-reveal-radius': radius + 'px', opacity: 0 },
    ],
    {
      duration: 460,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'both',
    },
  );
  themeReveal = animation;
  const clear = () => {
    wash.remove();
    delete root.dataset.themeTransitioning;
    themeReveal = undefined;
    const toggle = pendingThemeToggle;
    pendingThemeToggle = undefined;
    toggle?.();
  };
  void animation.finished.then(clear, clear);
}

const tideDuration = 820;
export const startupDotOpacity = .20;
export const tideFrameInterval = 1000 / 60;
const smooth = value => {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
};

function dotGrid(style) {
  return {
    pitch: parseFloat(style.getPropertyValue('--dot-size')),
    radius: parseFloat(style.getPropertyValue('--dot-radius')),
    softness: parseFloat(style.getPropertyValue('--dot-softness')),
    left: parseFloat(style.getPropertyValue('--dot-x')),
    top: parseFloat(style.getPropertyValue('--dot-y')),
  };
}

export function dotPalette(style) {
  return { grid: dotGrid(style), rgb: style.getPropertyValue('--dot-rgb').trim(),
    opacity: parseFloat(style.getPropertyValue('--dot-alpha')) };
}

// Both renderers use the same epoch and viewport coordinates during the fade.
export function tideAt(now, epoch, width, height, handoff, current = handoff) {
  const elapsed = now - epoch;
  const phase = elapsed / 1600;
  const progress = handoff ? Math.max(0, (now - handoff.at) / tideDuration) : 0;
  const travel = smooth(progress / .86);
  const idle = height * .44 + 31 * Math.sin(phase * .78);
  let center = idle;
  if (handoff) {
    const departure = (handoff.at - epoch) / 1600;
    const crest = height * .44 + 31 * Math.sin(departure * .78)
      - (handoff.x - width / 2) * .16 + 29 * Math.sin(handoff.x / 155 - departure);
    const midpoint = (handoff.top + handoff.bottom) / 2;
    // A fresh composer can sit above the idle crest. Pass it from the nearer edge.
    const landing = crest > midpoint ? handoff.top - 54 : handoff.bottom + 48;
    const currentLanding = crest > midpoint ? Math.max(0, current.top) - 54 : Math.min(height, current.bottom) + 48;
    // Start tracking composer reflow only after the shared fade has ended.
    const target = landing + (currentLanding - landing) * smooth((progress - .31) / .36);
    center += (target - idle) * travel;
  }
  return {
    settle: smooth(progress / .57),
    strength: 1 - smooth((progress - .60) / .40),
    focus: smooth((progress - .10) / .40),
    column(x) {
      const angle = x / 155 - phase;
      const crest = center - (x - width / 2) * (.16 - .09 * travel) + (29 - 11 * travel) * Math.sin(angle);
      // A shared bend keeps the swell and its ripples running along the same open fronts.
      const bend = x * .13 + 32 * Math.sin(x / 215 - elapsed * .0015)
        + 6 * Math.sin(x / 91 + elapsed * .0019);
      return {
        crest,
        swell: bend * .023 - elapsed * .0054,
        ripple: bend * .048 - elapsed * .0108,
      };
    },
  };
}

function tideDot(column, y, { strength, focus }) {
  const distance = Math.abs(y - column.crest);
  // The full surface moves at startup. The last swell carries the motion past the composer.
  const surge = 1 - smooth((distance - 20) / 112);
  const motion = strength * (1 - focus * (1 - surge));
  const swell = column.swell + y * .023;
  const ripple = column.ripple + y * .048;
  const swellHeight = Math.sin(swell), rippleHeight = Math.sin(ripple);
  return {
    x: motion * (1.35 * Math.cos(swell) + .35 * Math.cos(ripple)),
    y: motion * (5.5 * swellHeight + 1.35 * rippleHeight),
    tone: motion * (.096 * swellHeight + .018 * rippleHeight),
    lift: motion * (.42 + .30 * swellHeight + .08 * rippleHeight),
    growth: motion * (.52 + .12 * swellHeight),
  };
}

export function paintDotTide(canvas, bounds, tide, palette) {
  const { left, top, width, height } = bounds;
  if (!width || !height) return;
  const scale = Math.min(devicePixelRatio || 1, 1.75, Math.sqrt(2200000 / (width * height)));
  const pixelWidth = Math.max(1, Math.round(width * scale)), pixelHeight = Math.max(1, Math.round(height * scale));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext('2d');
  if (!context) return;
  context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  context.clearRect(0, 0, width, height);
  const { grid, rgb, opacity } = palette;
  const pitch = grid.pitch, dotX = grid.left + pitch / 2, dotY = grid.top + pitch / 2;
  const toneSteps = 60, neutralBand = 7;
  const bands = Array.from({ length: neutralBand * 2 + 1 }, () => new Path2D());
  for (let x = dotX + Math.floor((left - dotX - 8) / pitch) * pitch; x < left + width + 8; x += pitch) {
    const column = tide.column(x);
    for (let y = dotY + Math.floor((top - dotY - 8) / pitch) * pitch; y < top + height + 8; y += pitch) {
      const dot = tideDot(column, y, tide);
      const band = bands[Math.round(dot.tone * toneSteps) + neutralBand];
      const radius = grid.radius + dot.growth;
      const centerX = x - left + dot.x, centerY = y - top + dot.y;
      band.moveTo(centerX + radius, centerY);
      band.arc(centerX, centerY, radius, 0, Math.PI * 2);
    }
  }
  for (const [index, band] of bands.entries()) {
    context.fillStyle = `rgb(${rgb} / ${Math.max(0, opacity + (index - neutralBand) / toneSteps)})`;
    context.fill(band);
  }
}

function dotCoverage(x, y, radius, softness) {
  return Math.max(0, Math.min(1, (radius + softness - Math.hypot(x, y)) / softness));
}

function refractedCoverage(dot, x, y, horizontal, rim, grid) {
  if (!dot) return 0;
  const stretch = 1 + .56 * dot.lift * rim;
  const dx = x - dot.x, dy = y - dot.y;
  return dotCoverage(horizontal ? dx / stretch : dx, horizontal ? dy : dy / stretch,
    grid.radius + dot.growth, grid.softness);
}

function dotRefraction(canvas, profile, inkToken, rimOnly = false) {
  const context = canvas.getContext('2d');
  let map, geometry, lastFrame;

  return function paint({ left, top, width, height }, style, tide = null, corner = profile.radius) {
    if (!width || !height) return;
    const scale = Math.max(1.5, Math.min(devicePixelRatio, 2));
    const ink = style.getPropertyValue(inkToken).trim();
    const nextGeometry = [width, height, scale, corner].join('/');
    const frame = [nextGeometry, left, top, ink].join('/');
    if (!tide && frame === lastFrame) return;
    if (nextGeometry !== geometry) {
      const lens = renderLensMap({ ...profile, width, height, radius: corner }, scale);
      canvas.width = lens.width;
      canvas.height = lens.height;
      map = lens.canvas.getContext('2d').getImageData(0, 0, lens.width, lens.height).data;
      geometry = nextGeometry;
    }
    lastFrame = tide ? null : frame;
    const grid = dotGrid(style);
    const { pitch, radius, softness } = grid;
    const xOrigin = left - grid.left, yOrigin = top - grid.top;
    const halfPitch = pitch / 2;
    const dotDistance = value => value - Math.floor(value / pitch) * pitch - halfPitch;
    const pixels = context.createImageData(canvas.width, canvas.height);
    const stepX = width / canvas.width, stepY = height / canvas.height;
    const middleX = Math.ceil(16 / stepX), middleY = Math.ceil(16 / stepY);
    const firstColumn = Math.floor((xOrigin - 12) / pitch), firstRow = Math.floor((yOrigin - 12) / pitch);
    const dots = tide && Array.from({ length: Math.ceil((xOrigin + width + 12) / pitch) - firstColumn + 1 }, (_, col) => {
      const column = tide.column(grid.left + (firstColumn + col) * pitch + halfPitch);
      return Array.from({ length: Math.ceil((yOrigin + height + 12) / pitch) - firstRow + 1 }, (_, row) =>
        tideDot(column, grid.top + (firstRow + row) * pitch + halfPitch, tide));
    });
    for (let row = 0; row < canvas.height; row++) {
      for (let col = 0; col < canvas.width; col++) {
        if (rimOnly && row >= middleY && row < canvas.height - middleY
            && col >= middleX && col < canvas.width - middleX) continue;
        const index = (row * canvas.width + col) * 4;
        const bend = profile.refraction * (map[index + 3] / 255) / 127;
        const worldX = xOrigin + (col + 0.5) * stepX + (map[index] - 128) * bend;
        const worldY = yOrigin + (row + 0.5) * stepY + (map[index + 1] - 128) * bend;
        const x = dotDistance(worldX), y = dotDistance(worldY);
        let coverage;
        if (dots) {
          const column = dots[Math.floor(worldX / pitch) - firstColumn];
          const cell = Math.floor(worldY / pitch) - firstRow;
          const edgeX = Math.min(col, canvas.width - 1 - col) * stepX;
          const edgeY = Math.min(row, canvas.height - 1 - row) * stepY;
          const horizontal = edgeX < edgeY, rim = smooth(1 - Math.min(edgeX, edgeY) / 16);
          coverage = refractedCoverage(column?.[cell], x, y, horizontal, rim, grid);
          if (Math.abs(y) > halfPitch - 1.5) {
            // A larger moving dot can cross the row boundary near the glass edge.
            const adjacent = Math.sign(y);
            coverage = Math.max(coverage, refractedCoverage(column?.[cell + adjacent], x, y - adjacent * pitch, horizontal, rim, grid));
          }
        } else coverage = dotCoverage(x, y, radius, softness);
        pixels.data[index + 3] = 255 * coverage;
      }
    }
    context.putImageData(pixels, 0, 0);
    context.globalCompositeOperation = 'source-in';
    context.fillStyle = ink;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.globalCompositeOperation = 'source-over';
  };
}

/** Paint the startup tide behind a workspace while its first snapshot is pending. */
export function workspaceLoadingWave(canvas) {
  const root = document.documentElement;
  let requested = false, frame = 0, epoch, previous, palette;

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (canvas.hidden) return;
    canvas.hidden = true;
    // A hidden or cached workspace no longer needs the previous frame's bitmap.
    canvas.width = canvas.height = 0;
  }

  function draw(now) {
    if (now - previous >= tideFrameInterval - 3) {
      previous = now;
      paintDotTide(canvas, canvas.getBoundingClientRect(),
        tideAt(now, epoch, innerWidth, innerHeight), palette);
    }
    frame = requestAnimationFrame(draw);
  }

  function sync() {
    if (!requested || !appearanceMotion()) {
      stop();
      return;
    }
    palette = { ...dotPalette(getComputedStyle(root)), opacity: startupDotOpacity };
    if (frame) return;
    epoch = performance.now();
    previous = -Infinity;
    canvas.hidden = false;
    draw(epoch);
  }

  const changes = new MutationObserver(sync);
  changes.observe(root, { attributeFilter: ['data-theme', 'data-motion'] });
  reducedEffects.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', sync);
  return active => {
    if (requested === active) return;
    requested = active;
    sync();
  };
}

export function observeMaterial(preferences = {}, onChange) {
  const root = document.documentElement;
  const contrast = matchMedia('(forced-colors: active), (prefers-contrast: more)');
  const transparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  function update(next = preferences) {
    preferences = next;
    root.dataset.fontScale = next.fontScale === 'large' ? 'large' : 'standard';
    root.dataset.density = next.density === 'compact' ? 'compact' : 'comfortable';
    const solid = next.transparent === false || contrast.matches || transparency.matches;
    root.dataset.material = solid ? 'solid' : 'glass';
    root.dataset.motion = next.motion === false || motion.matches ? 'reduced' : 'normal';
    onChange?.(solid);
  }
  for (const media of [contrast, transparency, motion]) media.addEventListener('change', () => update());
  update();
  return update;
}

/** Delegate workbench micro/dock transitions to the unified motion system. */
export function motionChange(node, kind) {
  animateMotion(node, kind);
}

export function glassRows() {
  const root = document.documentElement;
  const targets = [
    '.nav-row', ':is(#history, #projects) li[data-key] > button', '.peer-card', '.peer-control',
    '.nav-button', '.task-row', '.stat', '#settings-nav [data-settings]', '#command-list [role=option]',
    '#inspect-tabs button', '.composer-menu-item', '.reply-menu-item', '.model-menu-links button', '#worker-new',
  ].join(',');
  const disabled = ':disabled, :has(> input:disabled)';
  const hover = document.createElement('span');
  hover.className = 'glass-optic row-glass-optic';
  hover.setAttribute('aria-hidden', 'true');
  const pattern = document.createElement('canvas');
  pattern.className = 'row-glass-pattern';
  hover.append(pattern);
  const paintRow = dotRefraction(pattern, surfaces.sidebar, '--row-dot-ink');
  const active = ':hover, :focus-visible, :has(> input:focus-visible)';
  let scrollFrame = 0;

  function align() {
    if (!hover.isConnected || root.dataset.material !== 'glass') return;
    const style = getComputedStyle(hover);
    pattern.hidden = style.getPropertyValue('--row-dot-ink').trim() === 'transparent';
    if (!pattern.hidden) {
      paintRow(hover.getBoundingClientRect(), style, null, parseFloat(style.borderTopLeftRadius) || surfaces.sidebar.radius);
    }
  }
  function move(event) {
    const row = event.target.closest?.(targets);
    if (!row || row.matches(disabled) || row.id === 'peer-add') return;
    if (hover.parentElement !== row) {
      hover.parentElement?.classList.remove('glass-hover-row');
      row.classList.add('glass-hover-row');
      row.prepend(hover);
    }
    align();
  }
  document.addEventListener('pointerover', move);
  document.addEventListener('focusin', move);
  document.addEventListener('scroll', ({ target }) => {
    const row = hover.parentElement;
    if (scrollFrame || !row || !target.contains(row) || !row.matches(active)) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (hover.parentElement?.matches(active)) align();
    });
  }, { capture: true, passive: true });
  window.addEventListener('resize', () => {
    if (hover.parentElement?.matches(active)) align();
  }, { passive: true });
  new MutationObserver(align).observe(root, { attributeFilter: ['data-material', 'data-theme'] });
}

// The optic samples the compositor behind the control. Text and hit targets stay in the foreground.
export function glassSurfaces() {
  const root = document.documentElement;
  const contrast = matchMedia('(forced-colors: active), (prefers-contrast: more)');
  const lenses = new Map();
  const desk = document.querySelector('.desk');
  const spread = desk.closest('.spread');
  const peerSpace = document.querySelector('#peer-space');
  const composer = document.querySelector('#composer .glass-optic');
  const composers = new Map();
  const composerSize = new ResizeObserver(entries => {
    for (const { target } of entries) alignComposer(target);
  });
  const optics = engine === 'blink' && CSS.supports('backdrop-filter', 'url(#lens)');
  let launchTide = null;

  function paused(node) {
    return root.hasAttribute('data-window-resizing') || node.parentElement.hasAttribute('data-resizing') || (node === composer
      ? desk.hasAttribute('data-scrolling') || spread.hasAttribute('data-pane-resizing')
      : peerSpace.hasAttribute('data-scrolling'));
  }
  function syncComposer(node) {
    const defer = paused(node);
    lenses.get(node)?.update({ hidden: defer });
    if (!defer) alignComposer(node);
  }

  function mount(node) {
    if (!optics || root.dataset.material === 'solid' || lenses.has(node) || node.classList.contains('row-glass-optic')) return;
    const profile = surfaces[node.dataset.surface] ?? surfaces.control;
    const hidden = node.dataset.surface === 'composer' && paused(node);
    lenses.set(node, createGlass(node, {
      mode: 'backdrop', fit: true, hidden, chroma: 0, mapScale: 1, lightAngle: -130, ...profile,
    }));
  }

  function alignComposer(node = composer) {
    if (root.dataset.material !== 'glass' || paused(node)) return;
    const bounds = node.getBoundingClientRect();
    if (!bounds.width || !bounds.height || bounds.bottom < 0 || bounds.top > innerHeight) return;
    composers.get(node)?.(bounds, getComputedStyle(root), node === composer ? launchTide : null);
  }

  /** Mount the same lens and dot refraction used by the main input.
   * @param {HTMLElement} node Composer optic inside a connected sheet.
   * @returns {() => void} Releases the lens when the input is removed.
   */
  function mountComposer(node) {
    const sheet = node.parentElement;
    const pattern = document.createElement('canvas');
    pattern.className = 'composer-glass-pattern';
    node.append(pattern);
    composers.set(node, dotRefraction(pattern, { ...surfaces.composer, invert: true, specular: 0 }, '--dot-ink', true));
    composerSize.observe(node);
    // Stretch the last dot image during a drag and rebuild the exact optics at the final size.
    const dragState = new MutationObserver(() => syncComposer(node));
    dragState.observe(sheet, { attributeFilter: ['data-resizing'] });
    mount(node);
    alignComposer(node);
    return () => {
      dragState.disconnect();
      composerSize.unobserve(node);
      composers.delete(node);
      lenses.get(node)?.destroy();
      lenses.delete(node);
      pattern.remove();
    };
  }

  function alignComposers() {
    for (const node of composers.keys()) alignComposer(node);
  }

  function pauseForMotion(host, attribute, sync) {
    let idleTimer;
    return () => {
      if (!host.hasAttribute(attribute)) {
        host.setAttribute(attribute, '');
        sync();
      }
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        host.removeAttribute(attribute);
        sync();
      }, 120);
    };
  }
  function watchScroll(view, sync, align) {
    const pause = pauseForMotion(view, 'data-scrolling', sync);
    let last = -Infinity, frame = 0;
    view.addEventListener('scroll', () => {
      if (root.dataset.material !== 'glass') return;
      // A lone jump needs alignment, but continuous scrolling can reuse the dot texture.
      const now = performance.now();
      const moving = now - last < 80 && !launchTide && !spread.hasAttribute('data-pane-resizing')
        && !view.querySelector('.sheet[data-resizing]');
      last = now;
      if (view.hasAttribute('data-scrolling') || moving) pause();
      else if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          align();
        });
      }
    }, { passive: true });
  }

  function sweep(handoff) {
    if (document.hidden || root.dataset.motion === 'reduced' || contrast.matches) return;
    const pane = desk.parentElement, dock = desk.querySelector('.compose-dock');
    const backdrops = [pane, dock].map((surface, index) => {
      const canvas = document.createElement('canvas');
      canvas.className = index === 0 ? 'conversation-tide' : 'composer-tide';
      canvas.setAttribute('aria-hidden', 'true');
      surface.prepend(canvas);
      return canvas;
    });
    const style = getComputedStyle(root);
    const palette = dotPalette(style);
    const readingGain = parseFloat(style.getPropertyValue('--reading-dot-gain'));
    const theme = root.dataset.theme;
    let previous = -Infinity;
    root.dataset.startupTide = '';

    function advance() {
      const now = Date.now();
      if (now - handoff.at >= tideDuration || document.hidden || root.dataset.motion === 'reduced'
          || contrast.matches || root.dataset.theme !== theme) {
        delete root.dataset.startupTide;
        for (const backdrop of backdrops) backdrop.remove();
        launchTide = null;
        alignComposer();
        return;
      }
      if (now - previous >= tideFrameInterval - 3) {
        previous = now;
        const tide = tideAt(now, handoff.epoch, innerWidth, innerHeight, handoff, composer.getBoundingClientRect());
        launchTide = tide;
        const inThread = desk.classList.contains('has-thread');
        const readingOpacity = palette.opacity * (inThread ? readingGain : 1);
        for (const [index, backdrop] of backdrops.entries()) {
          if (index === 1 && !inThread) continue;
          const destination = index === 0 ? readingOpacity : palette.opacity;
          paintDotTide(backdrop, backdrop.getBoundingClientRect(), tide, {
            ...palette, opacity: startupDotOpacity + (destination - startupDotOpacity) * tide.settle,
          });
        }
        alignComposer();
      }
      requestAnimationFrame(advance);
    }
    advance();
  }

  const update = observeMaterial(undefined, solid => {
    if (solid) {
      for (const lens of lenses.values()) lens.destroy();
      lenses.clear();
      return;
    }
    for (const node of document.querySelectorAll('.glass-optic')) mount(node);
    alignComposers();
  });

  glassRows();
  const readPaneDrag = new MutationObserver(() => syncComposer(composer));
  readPaneDrag.observe(spread, { attributeFilter: ['data-pane-resizing'] });
  const pauseWindow = pauseForMotion(root, 'data-window-resizing', () => {
    for (const node of composers.keys()) syncComposer(node);
  });
  window.addEventListener('resize', () => {
    if (root.dataset.material === 'glass' && !launchTide) pauseWindow();
  }, { passive: true });
  watchScroll(desk, () => syncComposer(composer), () => alignComposer());
  watchScroll(peerSpace, () => {
    for (const node of composers.keys()) if (node !== composer) syncComposer(node);
  }, () => {
    for (const node of composers.keys()) if (node !== composer) alignComposer(node);
  });
  new MutationObserver(alignComposers).observe(root, { attributeFilter: ['data-theme'] });
  mountComposer(composer);
  return { update, sweep, mountComposer };
}
