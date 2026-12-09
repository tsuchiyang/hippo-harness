import { t } from './locale.js';

const errors = new WeakMap();
const updateSteppers = new WeakMap();
let errorId = 0;

export function setFieldError(field, message = '', note = errors.get(field)) {
  if (!note && field.dataset.errorTarget) note = document.getElementById(field.dataset.errorTarget);
  if (!note && !message) return;
  if (!note) {
    note = document.createElement('span');
    const anchor = field.closest('[data-field-control]') ?? field.closest('label') ?? field.closest('.number-stepper') ?? field;
    anchor.after(note);
  }
  errors.set(field, note);
  if (!note.id) note.id = 'field-error-' + ++errorId;
  note.classList.add('field-error');
  note.setAttribute('role', 'alert');
  if (note.textContent !== message) note.textContent = message;
  note.hidden = !message;

  const descriptions = (field.getAttribute('aria-describedby') || '').split(/\s+/u).filter(id => id && id !== note.id);
  if (message) {
    descriptions.push(note.id);
    field.setAttribute('aria-invalid', 'true');
  } else field.removeAttribute('aria-invalid');
  if (descriptions.length) field.setAttribute('aria-describedby', descriptions.join(' '));
  else field.removeAttribute('aria-describedby');
}

function fieldMessage(field, requireValue = false) {
  if (!field.willValidate) return '';
  const { validity, type, min, max, step } = field;
  if (validity.badInput) return t('validNumber');
  if (validity.valueMissing || (requireValue && !field.value.trim())) return t(field.dataset.requiredMessage || 'required');
  if (validity.typeMismatch && type === 'url') return t('validUrl');
  if (validity.rangeUnderflow || validity.rangeOverflow) {
    if (min && max) return t('numberRange', { min, max });
    return validity.rangeUnderflow ? t('numberMinimum', { min }) : t('numberMaximum', { max });
  }
  if (validity.stepMismatch) return !step || step === '1' ? t('wholeNumber') : t('numberStep', { step });
  return validity.valid ? '' : t('invalidFieldValue');
}

function focusField(field) {
  const section = field.closest('details:not([open])');
  if (section) section.open = true;
  field.focus();
}

/** Validate inputs in settings and forms with extra required values. */
export function validateFields(fields, requireValue = false) {
  let first;
  for (const field of fields) {
    const message = fieldMessage(field, requireValue);
    setFieldError(field, message);
    if (message && !first) first = field;
  }
  if (first) focusField(first);
  return !first;
}

/** Keep native validity and submit blocking while rendering feedback in the workbench. */
export function installFieldValidation(reveal = () => {}) {
  let first;
  document.addEventListener('invalid', event => {
    event.preventDefault();
    const field = event.target;
    setFieldError(field, fieldMessage(field));
    if (first) return;
    first = field;
    // Finish collecting the form's invalid events before restoring focus.
    setTimeout(() => {
      const input = first;
      first = undefined;
      if (!input.isConnected) return;
      reveal(input);
      focusField(input);
    }, 0);
  }, true);

  for (const event of ['input', 'change']) {
    document.addEventListener(event, ({target}) => {
      if (errors.has(target)) setFieldError(target);
    });
  }
  document.addEventListener('reset', ({target:form}) => {
    queueMicrotask(() => {
      for (const field of form.elements) {
        if (errors.has(field)) setFieldError(field);
        updateSteppers.get(field)?.();
      }
    });
  });
}

export function setNumberValue(input, value) {
  input.value = value;
  if (errors.has(input)) setFieldError(input);
  updateSteppers.get(input)?.();
}

/** The main and parallel editors use the same shortcut while the active IME owns its candidate keys. */
export function bindSendShortcut(input, shortcut, submit) {
  let composing = false;
  let confirming = false;
  let commitTimer;
  input.addEventListener('compositionstart', () => { clearTimeout(commitTimer); composing = true; confirming=false; });
  input.addEventListener('compositionend', () => {
    // Some IMEs finish the composition before dispatching the confirming Enter in this event turn.
    composing=false;confirming=true;
    commitTimer = setTimeout(() => { confirming=false; }, 0);
  });
  input.addEventListener('blur', () => { clearTimeout(commitTimer); composing=false;confirming=false; });
  input.addEventListener('keyup',event=>{if(event.key==='Enter')confirming=false;});
  input.addEventListener('keydown', event => {
    if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return;
    if(event.key!=='Enter'||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey)confirming=false;
    if(event.key!=='Enter')return;
    if(confirming){confirming=false;event.preventDefault();return;}
    if (event.shiftKey || event.altKey || (shortcut() === 'Ctrl+Enter' && !event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    if (!event.repeat) submit();
  });
}

/** Resize an editor from its top edge while keeping a docked conversation pinned. */
export function composerResize(input, { scroller, toggle, isCentered = () => false }) {
  const sheet = input.closest('.sheet');
  const grip = document.createElement('div');
  grip.className = 'composer-resizer';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'horizontal');
  grip.setAttribute('aria-label', '调整输入区高度');
  grip.setAttribute('aria-controls', input.id);
  grip.title = '向上拖动拉高，向下拖动收回';
  input.before(grip);

  let drag, frame = 0;
  function limits() {
    const { minHeight, maxHeight, lineHeight } = getComputedStyle(input);
    const min = Math.round(parseFloat(minHeight));
    return { min, max: Math.max(min, Math.round(parseFloat(maxHeight))), step: Math.round(parseFloat(lineHeight)) };
  }
  function reflect(height, { min, max }) {
    grip.setAttribute('aria-valuemin', String(min));
    grip.setAttribute('aria-valuemax', String(max));
    grip.setAttribute('aria-valuenow', String(height));
    const expanded = height > min;
    if (toggle && toggle.getAttribute('aria-expanded') !== String(expanded)) {
      const label = expanded ? '收起输入区' : '展开输入区';
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
    }
  }
  function setHeight(target, bounds) {
    const { min, max } = bounds;
    const next = Math.max(min, Math.min(max, Math.round(target)));
    const height = next === min ? '' : next + 'px';
    if (height === input.style.height) return;
    const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 2;
    input.style.height = height;
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
    reflect(next, bounds);
  }
  function updateDrag() {
    frame = 0;
    setHeight(drag.height + (drag.startY - drag.y) * drag.scale, limits());
  }
  function stopDrag(commit = false) {
    if (!drag) return;
    const { pointer } = drag;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (commit) updateDrag();
    drag = undefined;
    delete sheet.dataset.resizing;
    if (grip.hasPointerCapture(pointer)) grip.releasePointerCapture(pointer);
  }

  grip.onpointerdown = event => {
    if (drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    grip.focus({ preventScroll: true });
    drag = { pointer: event.pointerId, startY: event.clientY, y: event.clientY, height: input.offsetHeight, scale: isCentered() ? 2 : 1 };
    grip.setPointerCapture(event.pointerId);
    sheet.dataset.resizing = '';
  };
  grip.onpointermove = event => {
    if (drag?.pointer !== event.pointerId) return;
    drag.y = event.clientY;
    if (!frame) frame = requestAnimationFrame(updateDrag);
  };
  grip.onpointerup = event => {
    if (drag?.pointer !== event.pointerId) return;
    drag.y = event.clientY;
    stopDrag(true);
  };
  grip.onlostpointercapture = () => stopDrag();
  grip.onkeydown = event => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const bounds = limits();
    const height = input.offsetHeight;
    const targets = { ArrowUp: height + bounds.step, ArrowDown: height - bounds.step, Home: bounds.min, End: bounds.max };
    setHeight(targets[event.key], bounds);
  };
  toggle?.addEventListener('click', () => {
    const bounds = limits();
    setHeight(input.offsetHeight > bounds.min ? bounds.min : bounds.min + 3 * bounds.step, bounds);
  });

  const observer = new ResizeObserver(() => {
    if (grip.getClientRects().length) reflect(input.offsetHeight, limits());
  });
  observer.observe(input);
  observer.observe(scroller);
  return {
    show(visible) {
      if (!visible) {
        stopDrag();
        input.style.removeProperty('height');
      }
      grip.hidden = !visible;
    },
    dispose() {
      stopDrag();
      observer.disconnect();
    },
  };
}

/** Reuse the native number input for editable values and keyboard increments. */
export function numberStepper(input, { decrease = 'decreaseValue', increase = 'increaseValue' } = {}) {
  if (input.step === 'any') return input;
  const stepper = document.createElement('div');
  stepper.className = 'number-stepper';
  const minus = document.createElement('button');
  const plus = document.createElement('button');

  function update() {
    const disabled = input.disabled || input.readOnly;
    minus.disabled = disabled || (input.min !== '' && input.valueAsNumber <= Number(input.min));
    plus.disabled = disabled || (input.max !== '' && input.valueAsNumber >= Number(input.max));
  }
  for (const [button, text, label, method] of [[minus, '−', decrease, 'stepDown'], [plus, '+', increase, 'stepUp']]) {
    button.type = 'button';
    button.textContent = text;
    button.setAttribute('aria-label', t(label));
    button.onclick = event => {
      const previous = input.value;
      input[method]();
      if (input.value !== previous) input.dispatchEvent(new Event('input', { bubbles: true }));
      else update();
      if (event.detail || button.disabled) input.focus({ preventScroll: true });
    };
  }
  updateSteppers.set(input, update);
  input.addEventListener('input', update);
  input.addEventListener('change', update);
  input.addEventListener('focus', update);
  new MutationObserver(update).observe(input, { attributeFilter: ['disabled', 'readonly', 'min', 'max'] });
  input.before(stepper);
  stepper.append(minus, input, plus);
  update();
  return stepper;
}
