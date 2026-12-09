import { dotPalette, paintDotTide, startupDotOpacity, tideAt, tideFrameInterval } from './material.js';

const options = new URLSearchParams(location.search);
const root = document.documentElement;
const surface = document.querySelector('.startup');
const dots = document.querySelector('.startup-dots');
const canvas = dots.querySelector('canvas');
const identity = document.querySelector('.startup-identity');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const forcedColors = matchMedia('(forced-colors: active)');
const english = options.get('lang') === 'en';
root.lang = english ? 'en' : 'zh-CN';
root.dataset.theme = options.get('theme') === 'dark' ? 'dark' : 'light';
if (options.get('motion') === 'reduced') root.dataset.motion = 'reduced';
if (english) surface.querySelector('[role=status]').textContent = 'Preparing your workspace';

const context = canvas.getContext('2d');
const palette = { ...dotPalette(getComputedStyle(root)), opacity: startupDotOpacity };
const epoch = Number(options.get('epoch')) || Date.now();
const caption = Number(options.get('caption')) || 0;
root.style.setProperty('--caption-offset', caption + 'px');
let frame = 0;
let previous = -Infinity;
let handoff = null;
let finished = false;

function draw() {
  frame = requestAnimationFrame(draw);
  const now = Date.now();
  if (now - previous < tideFrameInterval - 3) return;
  previous = now;
  const { left, top, width, height } = canvas.getBoundingClientRect();
  paintDotTide(canvas, { left, top, width, height },
    tideAt(now, epoch, innerWidth, innerHeight, handoff), palette);
}

function syncAnimation() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  const active = Boolean(context && !finished && !document.hidden && !reducedMotion.matches
    && !forcedColors.matches && root.dataset.motion !== 'reduced');
  if (finished) return;
  dots.toggleAttribute('data-active', active);
  canvas.hidden = !active;
  if (active) {
    previous = -Infinity;
    draw();
  }
}

for (const media of [reducedMotion, forcedColors]) media.addEventListener('change', syncAnimation);
window.addEventListener('resize', syncAnimation);
document.addEventListener('visibilitychange', syncAnimation);
syncAnimation();

// Called by the local carrier when the workspace has restored and painted.
window.finishStartup = async (landing) => {
  handoff = landing;
  surface.setAttribute('data-leaving', '');
  const startsAt = handoff && new Promise(resolve => setTimeout(resolve, Math.max(0, handoff.at - Date.now())));
  await Promise.allSettled([startsAt, ...identity.getAnimations().map(animation => animation.finished)]);
  surface.setAttribute('data-finished', '');
  await Promise.all(surface.getAnimations().map(animation => animation.finished));
  finished = true;
  syncAnimation();
};
