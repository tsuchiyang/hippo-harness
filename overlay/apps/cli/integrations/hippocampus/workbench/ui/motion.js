/**
 * Hippo Motion System — purposeful, interruptible, reduced-motion-safe primitives.
 * Includes staggered startup choreography, multi-layer Auto <-> Pro parallax scroll transitions,
 * and shared-layout FLIP transitions. Zero fake streaming or blocking transitions.
 */

const activeAnimations = new WeakMap();
const reducedQuery = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');

export const MOTION_CURVES = {
  expoOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
  snappyOut: 'cubic-bezier(0.22, 1, 0.36, 1)',
  gentleInOut: 'cubic-bezier(0.4, 0, 0.2, 1)',
  springSettle: 'cubic-bezier(0.18, 0.89, 0.32, 1.04)',
};

export const MOTION_DURATIONS = {
  micro: 110,
  fast: 160,
  base: 240,
  shell: 440,
  flip: 280,
};

const PRESETS = {
  mode: {
    frames: [
      { opacity: 0.76, transform: 'scale(0.95)' },
      { opacity: 1, transform: 'scale(1)' },
    ],
    duration: MOTION_DURATIONS.fast,
    easing: MOTION_CURVES.springSettle,
  },
  dock: {
    frames: [
      { opacity: 0.45, transform: 'translate3d(16px, 0, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    duration: MOTION_DURATIONS.base,
    easing: MOTION_CURVES.expoOut,
  },
  'dock-bottom': {
    frames: [
      { opacity: 0.45, transform: 'translate3d(0, 14px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    duration: MOTION_DURATIONS.base,
    easing: MOTION_CURVES.expoOut,
  },
  'dock-left': {
    frames: [
      { opacity: 0.5, transform: 'translate3d(-14px, 0, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    duration: MOTION_DURATIONS.fast,
    easing: MOTION_CURVES.expoOut,
  },
  'pro-bar': {
    frames: [
      { opacity: 0.45, transform: 'translate3d(0, -10px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    duration: MOTION_DURATIONS.base,
    easing: MOTION_CURVES.snappyOut,
  },
  state: {
    frames: [
      { opacity: 0.55 },
      { opacity: 1 },
    ],
    duration: MOTION_DURATIONS.micro,
    easing: MOTION_CURVES.gentleInOut,
  },
  conversation: {
    frames: [
      { opacity: 0.5, transform: 'translate3d(0, 10px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    duration: MOTION_DURATIONS.base,
    easing: MOTION_CURVES.expoOut,
  },
  card: {
    frames: [
      { opacity: 0.5, transform: 'translate3d(0, 6px, 0) scale(0.988)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ],
    duration: MOTION_DURATIONS.fast,
    easing: MOTION_CURVES.expoOut,
  },
};

export function motionEnabled() {
  return !document.hidden
    && document.documentElement.dataset.motion !== 'reduced'
    && !reducedQuery.matches;
}

export function cancelMotion(node) {
  if (!node) return;
  const running = activeAnimations.get(node);
  if (running) {
    running.cancel();
    activeAnimations.delete(node);
  }
}

function runKeyframes(node, frames, options) {
  if (!node || typeof node.animate !== 'function' || !motionEnabled()) return null;
  cancelMotion(node);
  const anim = node.animate(frames, { fill: 'backwards', ...options });
  activeAnimations.set(node, anim);
  const cleanup = () => {
    if (activeAnimations.get(node) === anim) activeAnimations.delete(node);
  };
  void anim.finished.then(cleanup, cleanup);
  return anim;
}

export function animateMotion(node, kind) {
  if (!node || typeof node.animate !== 'function') return null;
  cancelMotion(node);
  if (!motionEnabled()) return null;
  const preset = PRESETS[kind];
  if (!preset) return null;
  return runKeyframes(node, preset.frames, {
    duration: preset.duration,
    easing: preset.easing,
    fill: 'none',
  });
}

/**
 * Shared-layout vertical FLIP transition (e.g., Welcome centered composer -> docked thread composer).
 * Keeps focus, selection, and scroll unaffected; cancels cleanly on rapid state change.
 */
export function flipVertical(node, fromTop) {
  if (!node || !Number.isFinite(fromTop) || !motionEnabled() || typeof node.animate !== 'function') return null;
  cancelMotion(node);
  const toTop = node.getBoundingClientRect().top;
  const deltaY = fromTop - toTop;
  if (Math.abs(deltaY) < 12 || Math.abs(deltaY) > innerHeight) return null;
  const clamped = Math.max(-420, Math.min(420, deltaY));
  return runKeyframes(
    node,
    [
      { transform: `translate3d(0, ${clamped}px, 0)` },
      { transform: 'translate3d(0, 0, 0)' },
    ],
    {
      duration: MOTION_DURATIONS.flip,
      easing: MOTION_CURVES.expoOut,
      fill: 'none',
    },
  );
}

/**
 * Staggered editorial startup choreography when Hippo opens (lightweight fade on workspace switch).
 */
export function choreographStartup(isWorkspaceSwitch = false) {
  if (!motionEnabled()) return;
  const workbench = document.getElementById('workbench');
  if (!workbench || workbench.hidden) return;

  if (isWorkspaceSwitch) {
    runKeyframes(
      workbench,
      [
        { opacity: 0.45, transform: 'translate3d(0, 4px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 200, easing: MOTION_CURVES.snappyOut },
    );
    return;
  }

  const pro = document.documentElement.hasAttribute('data-professional');
  const archive = document.querySelector('.archive');
  const masthead = document.querySelector('.masthead');
  const heading = document.querySelector('.desk:not(.has-thread) #title');
  const subtitle = document.querySelector('.desk:not(.has-thread) #auto-hero-subtitle');
  const sheet = document.querySelector('#composer .sheet');
  const scene = document.getElementById('scene-actions');

  if (pro) {
    runKeyframes(document.getElementById('pro-command-bar'), [
      { opacity: 0, transform: 'translate3d(0, -14px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 300, easing: MOTION_CURVES.expoOut });
    runKeyframes(document.getElementById('pro-activity-rail'), [
      { opacity: 0, transform: 'translate3d(-18px, 0, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 340, delay: 30, easing: MOTION_CURVES.expoOut });
    runKeyframes(document.getElementById('pro-status-bar'), [
      { opacity: 0, transform: 'translate3d(0, 12px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 320, delay: 50, easing: MOTION_CURVES.expoOut });
  }

  if (archive && !document.body.classList.contains('sidebar-toggled')) {
    runKeyframes(archive, [
      { opacity: 0, transform: 'translate3d(-14px, 0, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 360, delay: pro ? 45 : 0, easing: MOTION_CURVES.expoOut });
  }
  if (masthead) {
    runKeyframes(masthead, [
      { opacity: 0, transform: 'translate3d(0, -8px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 320, delay: 40, easing: MOTION_CURVES.expoOut });
  }
  if (heading) {
    runKeyframes(heading, [
      { opacity: 0, transform: 'translate3d(0, 18px, 0) scale(0.985)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ], { duration: 420, delay: 75, easing: MOTION_CURVES.expoOut });
  }
  if (subtitle && !subtitle.hidden) {
    runKeyframes(subtitle, [
      { opacity: 0, transform: 'translate3d(0, 12px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 380, delay: 120, easing: MOTION_CURVES.expoOut });
  }
  if (sheet) {
    runKeyframes(sheet, [
      { opacity: 0, transform: 'translate3d(0, 24px, 0) scale(0.982)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ], { duration: 460, delay: 135, easing: MOTION_CURVES.expoOut });
  }
  if (scene && !scene.hidden) {
    runKeyframes(scene, [
      { opacity: 0, transform: 'translate3d(0, 12px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 360, delay: 195, easing: MOTION_CURVES.expoOut });
  }
}

let modeTimer = 0;

/**
 * Multi-layer parallax depth & scroll transition between Hippo Auto and Hippo Pro.
 * Far (stage/composer), mid (navigator/masthead), and near (Pro rails/bars/inspector)
 * layers travel at staggered parallax velocities without DOM teardown or state loss.
 */
export function choreographModeSwitch(isPro) {
  const root = document.documentElement;
  clearTimeout(modeTimer);
  if (!motionEnabled()) {
    delete root.dataset.modeTransition;
    return;
  }
  root.dataset.modeTransition = isPro ? 'to-pro' : 'to-auto';

  const archive = document.querySelector('.archive');
  const masthead = document.querySelector('.masthead');
  const desk = document.querySelector('.desk');
  const sheet = document.querySelector('#composer .sheet');
  const peerSpace = document.getElementById('peer-space');
  const activeStage = peerSpace && !peerSpace.hidden ? peerSpace : desk;

  if (isPro) {
    // Near foreground chrome snaps in swiftly from perimeter edges
    runKeyframes(document.getElementById('pro-command-bar'), [
      { opacity: 0.2, transform: 'translate3d(0, -26px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 310, easing: MOTION_CURVES.expoOut });

    runKeyframes(document.getElementById('pro-activity-rail'), [
      { opacity: 0.15, transform: 'translate3d(-38px, 0, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 340, delay: 18, easing: MOTION_CURVES.expoOut });

    runKeyframes(document.getElementById('pro-status-bar'), [
      { opacity: 0.15, transform: 'translate3d(0, 22px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 330, delay: 32, easing: MOTION_CURVES.expoOut });

    // Mid-layer navigator & stage chrome parallax slide
    if (archive && !document.body.classList.contains('sidebar-toggled')) {
      runKeyframes(archive, [
        { opacity: 0.65, transform: 'translate3d(-24px, 0, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 360, delay: 25, easing: MOTION_CURVES.expoOut });
    }
    if (masthead) {
      runKeyframes(masthead, [
        { opacity: 0.55, transform: 'translate3d(18px, -12px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 340, delay: 28, easing: MOTION_CURVES.expoOut });
    }
    const stageBar = document.getElementById('pro-stage-bar');
    if (stageBar && (!peerSpace || peerSpace.hidden)) {
      runKeyframes(stageBar, [
        { opacity: 0.35, transform: 'translate3d(26px, -14px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 360, delay: 42, easing: MOTION_CURVES.expoOut });
    }

    // Far-layer stage & composer parallax settle (slower, deeper travel)
    if (activeStage) {
      runKeyframes(activeStage, [
        { opacity: 0.62, transform: 'translate3d(34px, 22px, 0) scale(0.985)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ], { duration: 430, delay: 35, easing: MOTION_CURVES.expoOut });
    }
    if (sheet && activeStage === desk) {
      runKeyframes(sheet, [
        { opacity: 0.72, transform: 'translate3d(16px, 28px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 450, delay: 55, easing: MOTION_CURVES.expoOut });
    }

    const inspector = document.getElementById('inspector');
    if (inspector && !inspector.hidden) {
      runKeyframes(inspector, [
        { opacity: 0.25, transform: 'translate3d(46px, 0, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 400, delay: 55, easing: MOTION_CURVES.expoOut });
    }
    const bottomDock = document.getElementById('pro-bottom-dock');
    if (bottomDock && !bottomDock.hidden) {
      runKeyframes(bottomDock, [
        { opacity: 0.3, transform: 'translate3d(0, 32px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 380, delay: 60, easing: MOTION_CURVES.expoOut });
    }
  } else {
    // Pro -> Auto: reverse parallax — calm canvas expands forward & settles center
    if (archive && !document.body.classList.contains('sidebar-toggled')) {
      runKeyframes(archive, [
        { opacity: 0.72, transform: 'translate3d(-16px, 0, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 320, easing: MOTION_CURVES.expoOut });
    }
    if (masthead) {
      runKeyframes(masthead, [
        { opacity: 0.65, transform: 'translate3d(-14px, -10px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ], { duration: 310, delay: 15, easing: MOTION_CURVES.expoOut });
    }
    if (activeStage) {
      runKeyframes(activeStage, [
        { opacity: 0.62, transform: 'translate3d(-28px, 22px, 0) scale(0.98)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ], { duration: 410, delay: 20, easing: MOTION_CURVES.expoOut });
    }
    if (sheet && activeStage === desk) {
      runKeyframes(sheet, [
        { opacity: 0.68, transform: 'translate3d(-12px, 30px, 0) scale(0.984)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ], { duration: 450, delay: 45, easing: MOTION_CURVES.expoOut });
    }
  }

  modeTimer = setTimeout(() => {
    delete root.dataset.modeTransition;
  }, MOTION_DURATIONS.shell + 80);
}
