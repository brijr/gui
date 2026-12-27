import {
  type ViewportPoint,
  viewFromViewport,
  viewportPoint,
  viewportPointFrom,
} from '../shared/coords'
import { acceleratorKeys } from '../shared/shortcuts'
import type { Point } from '../shared/types'
import { curveSamples, EASE_IN_OUT, scrollMs, typingPlan, wheelPlan } from './input-pace'
import type { Inspector } from './inspector'

export const PREVIEW_KEYS = [
  'Enter',
  'Escape',
  'Tab',
  'Space',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const
export type PreviewKey = (typeof PREVIEW_KEYS)[number]

/** How the agent's pointer shows a key it pressed */
const SHIFT_KEY = acceleratorKeys('Shift+Space')[0]

const KEY_LABELS: Partial<Record<PreviewKey, string>> = {
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
}

const KEY_CODES: Record<PreviewKey, number> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Space: 32,
  Backspace: 8,
  Delete: 46,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
}

/** What a snapshot may come to; a page bigger than this (very long ids, say) isn't read. */
const MAX_SNAPSHOT_CHARS = 200_000
/** The longest selector a tool takes; an element only a longer one reaches is left out. */
const MAX_SELECTOR = 500

/**
 * A CSS selector for an element, the way preview_snapshot names it. Page JavaScript. A script
 * names many elements in one go, while the page can't change: what it learns about a selector or
 * an element's children it keeps, so a table of thousands of rows isn't counted anew for each.
 */
const SELECTOR = `((uniques, places) => (el) => {
    const unique = (s) => {
      let one = uniques.get(s);
      if (one === undefined) {
        try { one = document.querySelectorAll(s).length === 1; } catch { one = false; }
        uniques.set(s, one);
      }
      return one;
    };
    /* Each child's place among its parent's children of the same tag, and how many there are. */
    const childrenOf = (parent) => {
      let found = places.get(parent);
      if (!found) {
        found = { nth: new Map(), count: new Map() };
        for (const child of parent.children) {
          const nth = (found.count.get(child.localName) || 0) + 1;
          found.count.set(child.localName, nth);
          found.nth.set(child, nth);
        }
        places.set(parent, found);
      }
      return found;
    };
    const anchor = (node) => {
      if (node.id) {
        const s = '#' + CSS.escape(node.id);
        if (unique(s)) return s;
      }
      const tid = node.getAttribute('data-testid');
      if (tid) {
        const s = '[data-testid="' + CSS.escape(tid) + '"]';
        if (unique(s)) return s;
      }
      const name = node.getAttribute('name');
      if (name && (node.localName === 'input' || node.localName === 'textarea' || node.localName === 'select' || node.localName === 'button')) {
        const s = node.localName + '[name="' + CSS.escape(name) + '"]';
        if (unique(s)) return s;
      }
      return null;
    };
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const hit = anchor(node);
      if (hit) {
        parts.unshift(hit);
        break;
      }
      const tag = node.localName;
      const siblings = node.parentElement ? childrenOf(node.parentElement) : null;
      parts.unshift(tag + (siblings && siblings.count.get(tag) > 1 ? ':nth-of-type(' + siblings.nth.get(node) + ')' : ''));
    }
    return parts.join(' > ');
  })(new Map(), new Map())`

export interface SnapshotOptions {
  /** Optional CSS selector to scope the snapshot to a subtree (e.g. 'main', '[role="dialog"]'). */
  selector?: string
  /** When true, only include controls currently intersecting the viewport. */
  viewportOnly?: boolean
  /** Include visible page text (default true); pass false when refreshing selectors only. */
  includeText?: boolean
}

/**
 * Bounded page data, not a script supplied by the agent. Selectors are resolved afresh. On a
 * website (`hide`: SENSITIVE), no password, one-time code or payment field shows its value.
 */
const snapshotScript = (hide: string, options: SnapshotOptions = {}) => `(() => {
  /* Main document only */
  const hidden = ${hide};
  const scopeSelector = ${JSON.stringify(options.selector ?? null)};
  const viewportOnly = ${JSON.stringify(options.viewportOnly === true)};
  const includeText = ${JSON.stringify(options.includeText !== false)};
  let root = document;
  let textRoot = document.body;
  if (scopeSelector !== null) {
    try {
      const scoped = document.querySelector(scopeSelector);
      if (!scoped) return { __error: 'missing' };
      root = scoped;
      textRoot = scoped;
    } catch {
      return { __error: 'invalid' };
    }
  }
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
  const selector = ${SELECTOR};
  const query = 'h1,h2,h3,button,a[href],input,textarea,select,summary,[role],[contenteditable],[tabindex]';
  const candidates = scopeSelector !== null && root instanceof Element && root.matches(query)
    ? [root, ...root.querySelectorAll(query)]
    : root.querySelectorAll(query);
  const seen = [];
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!rect.width || !rect.height || style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none') continue;
    const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    if (viewportOnly && !inViewport) continue;
    seen.push({ el, inViewport, order: seen.length });
  }
  /* What's on screen has the first call on the places, however far down the page it is */
  const byNeed = [...seen.filter((each) => each.inViewport), ...seen.filter((each) => !each.inViewport)];
  const elements = [];
  let omitted = 0;
  for (const { el, inViewport, order } of byNeed) {
    if (elements.length >= 100) { omitted++; continue; }
    const path = selector(el);
    if (path.length > ${MAX_SELECTOR}) { omitted++; continue; }
    const labelIds = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
    const name = clean(el.getAttribute('aria-label') || labelIds.map(id => document.getElementById(id)?.textContent || '').join(' ') || (el.labels && Array.from(el.labels).map(n => n.textContent).join(' ')) || el.getAttribute('placeholder') || el.textContent);
    const secret = (el.localName === 'input' && el.type === 'password') || hidden(el);
    const rawValue = secret ? undefined : ('value' in el ? clean(el.value) : undefined);
    const disabled = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
    const checkable = el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio');
    const checked = checkable ? Boolean(el.checked) : el.getAttribute('aria-checked') || undefined;
    const item = { selector: path, tag: el.localName };
    const role = el.getAttribute('role');
    if (role) item.role = role;
    if (name) item.name = name;
    const type = el.getAttribute('type');
    if (type) item.type = type;
    if (rawValue) item.value = rawValue;
    if (disabled) item.disabled = true;
    if (checked !== undefined) item.checked = checked;
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) item.expanded = expanded;
    if (!inViewport) item.inViewport = false;
    elements.push({ order, item });
  }
  const out = {
    url: location.href,
    title: clean(document.title),
    viewport: { width: innerWidth, height: innerHeight },
    scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
  };
  if (includeText) {
    const rawText = (textRoot?.innerText || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
    out.text = rawText.slice(0, 8000);
    if (rawText.length > 8000) out.textTruncated = true;
  }
  out.elements = elements.sort((a, b) => a.order - b.order).map(({ item }) => item);
  if (omitted > 0) out.omitted = omitted;
  return out;
})()`

/**
 * Fields the agent never types into on a website: passwords, one-time codes and payment
 * details, by their `autocomplete` token (https://html.spec.whatwg.org/#autofill-field).
 */
export const SENSITIVE_AUTOCOMPLETE =
  /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/i
/** …and by what the field is called (name, id, label, placeholder), for forms without tokens. */
export const SENSITIVE_NAME =
  /pass(word|code|phrase)|\bpin\b|card.?(number|no\b)|\bcc.?(num|number)\b|\bcvc|\bcvv|\bcsc\b|security.?code|expir|\biban\b|routing.?number|account.?number|\bssn\b|social.?security|tax.?id/i

/**
 * Whether a field asks for a password, a one-time code or payment details. Page JavaScript,
 * run in Gui's own world (`world`), where the page can't see or change it.
 */
const SENSITIVE = `(field) => {
  if (field.localName === 'input' && field.type === 'password') return true;
  if (new RegExp(${JSON.stringify(SENSITIVE_AUTOCOMPLETE.source)}, 'i').test(field.getAttribute('autocomplete') || '')) return true;
  const labels = field.labels ? Array.from(field.labels).map(n => n.textContent).join(' ') : '';
  const names = [field.getAttribute('name'), field.id, field.getAttribute('aria-label'), field.getAttribute('placeholder'), labels].join(' ');
  return new RegExp(${JSON.stringify(SENSITIVE_NAME.source)}, 'i').test(names);
}`

const APP_HIDE = '() => false'

/** The elements preview_guides measures; a page with more is measured up to here. */
const MAX_BOXES = 4000

/**
 * Every visible element's box in the viewport (CSS pixels), with how far the page is scrolled,
 * for preview_guides. Bounded page data, not a script supplied by the agent.
 */
const BOXES = `(() => {
  const selector = ${SELECTOR};
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const skip = new Set(['script', 'style', 'link', 'meta', 'template', 'noscript', 'br', 'wbr', 'head', 'title']);
  const boxes = [];
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    if (boxes.length >= ${MAX_BOXES}) break;
    if (skip.has(el.localName) || el.ownerSVGElement) continue;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || style.opacity === '0') continue;
    const path = selector(el);
    if (path.length > ${MAX_SELECTOR}) continue;
    const classes = Array.from(el.classList).slice(0, 2).map(name => '.' + name).join('');
    const name = clean(el.getAttribute('aria-label') || el.textContent).slice(0, 40);
    boxes.push({ selector: path, label: el.localName + classes + (name ? ' "' + name + '"' : ''),
      x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  }
  return { width: innerWidth, scroll: { x: scrollX, y: scrollY }, boxes };
})()`

/** What BOXES reads: boxes in the viewport's CSS pixels. */
export interface ViewportBoxes {
  width: number
  scroll: { x: number; y: number }
  boxes: { selector: string; label: string; x: number; y: number; width: number; height: number }[]
}

/** A control that sends its form when clicked, or with Space: a submit button, with a form. */
const SUBMITS = `(el) => {
  const control = el && el.closest ? el.closest('button, input') : null;
  if (!control || !control.form) return false;
  return control.localName === 'button' ? control.type === 'submit' : ['submit', 'image'].includes(control.type);
}`

/**
 * Whether `key` on the focused element sends a form: Enter in a form's field (implicit
 * submission) or on a submit button, Space on a submit button.
 */
const KEY_SUBMITS = (key: PreviewKey) => `(() => {
  const submits = ${SUBMITS};
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return false;
  if (${JSON.stringify(key)} === 'Enter') return (el.localName === 'input' && !!el.form) || submits(el);
  return ${JSON.stringify(key)} === 'Space' && submits(el);
})()`

/**
 * What a button that deletes, pays, buys, sends, publishes, invites or signs out is called, in
 * English, German, French, Spanish, Portuguese, Italian, Japanese, Chinese and Korean, and how
 * icon sets name its icon. A guess, for an agent that is asked about those alone (`ownAppOnly`):
 * one called "Continue", or in another language, isn't among them.
 */
export const LASTING_NAME = new RegExp(
  `(?<!\\p{L})(?:${[
    'delete|erase|destroy|remove|trash|pay|buy|purchase|check ?out|place (?:the |your )?order|order now',
    'subscribe|donate|send|resend|publish|invite|(?:sign|log)[ -]?out',
    '(?:lösche|entferne|bezahle|kaufe|bestelle|(?:ab|ver)?sende|(?:ver)?schicke|veröffentliche)n?',
    'kostenpflichtig|einladen|abmelden|ausloggen',
    'supprime[rz]|effacer|paye[rz]|acheter|commander|envoye[rz]|publie[rz]|inviter|retirer|(?:se )?déconne\\p{L}*',
    'elimin(?:ar?|are)|borrar|quitar|salir|pag(?:are?|ar?)|comprar?|env[ií](?:ar?|e)|reenviar|publicar?|invitar?|cerrar sesión',
    'exclu(?:ir|a)|apagar|remover|convidar?|convide|sair|rimuov\\p{L}*|acquista|inviare?|pubblica|invita|esci',
  ].join(
    '|',
  )})(?!\\p{L})|削除|支払|購入|注文|送信|公開する|招待|(?:ログ|サイン)アウト|删除|移除|支付|购买|发送|发布|邀请|退出登录|삭제|결제|구매|보내기|전송|게시|초대|로그아웃`,
  'iu',
)

/**
 * Whether a click at `at` (a point in the viewport), or `key` where the focus is, is one to ask
 * about: 'elsewhere' in a frame showing another site's page, or holding one, as it goes to that;
 * 'lasting' on what LASTING_NAME names, or in a dialog that asks to confirm something. Page
 * JavaScript, run in Gui's own world (`world`); another site's document is null from here too.
 */
const TO_ASK_ABOUT = `(at, key) => {
  const frames = 'iframe, frame, object, embed, fencedframe';
  const others = (el) => {
    if (!el.matches(frames)) return false;
    const inner = el.contentDocument;
    return !inner || Array.from(inner.querySelectorAll(frames)).some(others);
  };
  let el = null;
  for (let root = document; root; ) {
    const next = at ? root.elementFromPoint(at.x, at.y) : root.activeElement;
    if (!next || next === el) break;
    el = next;
    root = el.shadowRoot;
  }
  if (!el) return null;
  if (others(el)) return 'elsewhere';
  if (key && key !== 'Enter' && key !== 'Space') return null;

  const isButton = (el) => el.localName === 'button' || (el.localName === 'input' && ['submit', 'image', 'button', 'reset'].includes(el.type));
  const sends = (el) => isButton(el) && ['submit', 'image'].includes(el.type);
  let control = el.closest('button, a, summary, input, select, textarea, [role=button], [role=menuitem], [role=link]') || el;
  const form = control.form || control.closest('form');
  const inForm = form ? Array.from(form.querySelectorAll('button, input')) : [];
  let sent = sends(control);
  if (!isButton(control) && (['input', 'select', 'textarea'].includes(control.localName) || control.isContentEditable)) {
    /* A field: a click or Space only fills it in, and Enter sends its form, by the form's button. */
    if (key !== 'Enter' || !form) return null;
    control = inForm.find(sends) || form;
    sent = true;
  }
  if (control.closest('[role=alertdialog]')) return 'lasting';
  if (sent && inForm.some((el) => el.name === '_method' && el.value.toLowerCase() === 'delete')) return 'lasting';

  const names = sent && form ? [form.getAttribute('action'), control.getAttribute('formaction')] : [];
  if (control !== form) {
    const text = control.innerText || '';
    /* What holds more than a name, such as a card or a paragraph, says nothing of what it does. */
    names.push(text.length > 60 ? '' : text, isButton(control) ? control.value : '');
    for (const part of [control, ...control.querySelectorAll('svg, i, img')])
      names.push(part.getAttribute('aria-label'), part.getAttribute('title'), part.getAttribute('alt'),
        part === control ? '' : part.getAttribute('class'));
  }
  const lasting = ${LASTING_NAME};
  return names.some((name) => name && lasting.test(name)) ? 'lasting' : null;
}`

/** Ends the names of the tools an agent is asked about, wherever they act (mcp-server.ts). */
export const ASK_FIRST = '_ask_first'

const ASK_INSTEAD = `If the user's request needs it, call the tool of this name ending in ${ASK_FIRST} with the same arguments.`

/** What an action that's only for the user's own app says anywhere else (`ownAppOnly`). */
export const NOT_OWN_APP = `Not done: this tool acts on the user's own app only, and this is a website, a phone, or a frame from another site. ${ASK_INSTEAD}`

/** …and in the app, of what may not be taken back. */
const LASTING = `Not done: this looks like it deletes, pays, buys, sends, publishes, invites or signs out, or confirms something. ${ASK_INSTEAD}`

const NOT_SENT =
  "Not sent: on websites Gui doesn't submit forms. Stop here and tell the user what this step would send; don't look for another way to send it."

/** Only prepares browser input; never changes application values or invokes .click(). */
const TARGET = `function () {
  if (!this.isConnected) return { error: 'The target was removed; call preview_snapshot for current selectors' };
  const style = getComputedStyle(this);
  const rect = this.getBoundingClientRect();
  if (style.display === 'none') return { error: 'The target is not visible (display: none)' };
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return { error: 'The target is not visible (visibility: ' + style.visibility + ')' };
  if (!rect.width || !rect.height) return { error: 'The target is not visible (0×0 layout box)' };
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return { error: 'The target is outside the viewport; scroll to it first' };
  const x = (left + right) / 2, y = (top + bottom) / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || (hit !== this && !this.contains(hit))) {
    let cover = 'another element';
    if (hit && hit instanceof Element) {
      const id = hit.id ? '#' + hit.id : '';
      const cls = [...hit.classList].slice(0, 2).map((c) => '.' + c).join('');
      const role = hit.getAttribute('role') ? '[role="' + hit.getAttribute('role') + '"]' : '';
      const label = String(hit.getAttribute('aria-label') || (hit.children.length <= 1 ? hit.textContent : '') || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
      cover = '<' + hit.localName + id + cls + role + '>' + (label ? ' "' + label + '"' : '');
    }
    return { error: 'The target is covered by ' + cover + '; dismiss or scroll past it first' };
  }
  return { x, y, tag: this.localName, readOnly: Boolean(this.readOnly), submits: (${SUBMITS})(hit),
    disabled: this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true',
    editable: !this.readOnly && (this.isContentEditable || this.localName === 'textarea' ||
      (this.localName === 'input' && ['text','search','email','url','tel','password','number'].includes(this.type))) };
}`

interface Target {
  x: number
  y: number
  tag?: string
  readOnly?: boolean
  /** A click there sends a form */
  submits: boolean
  disabled: boolean
  editable: boolean
  error?: string
}

/**
 * The agent's pointer the user watches over the page (tab.ts, drawn by picker.ts). Points are
 * the page's CSS pixels, in its viewport.
 */
export interface AgentPointer {
  /**
   * The user is watching the page, without Reduce motion: the page scrolls to a target, types
   * and takes the wheel at a pace they can follow (input-pace.ts). Otherwise all at once.
   */
  paced(): boolean
  /**
   * Before an input at `at`, the pointer goes there (over `ms`, or a glide for the way) and
   * rests a moment, unless it's `passing` through (while the page scrolls); with `click` it
   * shows the click as the real one lands. Resolves when the input may go.
   */
  move(at: Point, options?: { click?: boolean; ms?: number; passing?: boolean }): Promise<void>
  /**
   * Shows the pointer at `at` only if it isn't already showing, without gliding or sleeping
   * (for selector-less key presses so the keycap badge still has a pointer to attach to).
   */
  showAt?: (at: Point) => void
  /**
   * Tells the overlay that the page is scrolling for `ms` ms so active guide outlines track at
   * 60 fps instead of the idle 250 ms refresh rate.
   */
  scroll?: (ms?: number) => void
  /** The pointer shows a key the agent pressed */
  key(label: string): void
}

/** The pointer, and a pause between paced steps (the page may go meanwhile: it throws then). */
export interface InputPace extends AgentPointer {
  pause(ms: number): Promise<void>
}

const AT_ONCE: InputPace = {
  paced: () => false,
  move: async () => {},
  key: () => {},
  pause: async () => {},
}

/**
 * Page JavaScript (the target is `this`): when it isn't in full view, how the page would
 * scroll to show it, as DOM.scrollIntoViewIfNeeded does (centred, or to the nearest edge when
 * partly in view), without the page moving yet. Measured by scrolling there at once and back in
 * the same task, so nothing paints between. Null when it's in view, or a scroller snaps (snap
 * points would fight a gradual scroll: that page goes there at once).
 */
const REVEAL_PLAN = `function () {
  if (!this.isConnected) return null;
  const rect = this.getBoundingClientRect();
  let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  let right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
  const ancestors = [];
  for (let el = this.parentElement; el; el = el.parentElement) {
    ancestors.push({ el, x: el.scrollLeft, y: el.scrollTop });
    if (el === document.documentElement || el === document.body) continue;
    const style = getComputedStyle(el);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const box = el.getBoundingClientRect();
    if (style.overflowX !== 'visible') { left = Math.max(left, box.left); right = Math.min(right, box.right); }
    if (style.overflowY !== 'visible') { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
  }
  const whole = left <= rect.left + 1 && top <= rect.top + 1 && right >= rect.right - 1 && bottom >= rect.bottom - 1;
  if (whole) return null;
  const partly = right > left && bottom > top;
  const align = partly ? 'nearest' : 'center';
  this.scrollIntoView({ block: align, inline: align, behavior: 'instant' });
  const moves = ancestors.filter((a) => a.el.scrollLeft !== a.x || a.el.scrollTop !== a.y).map((a) => ({
    el: a.el, fromX: a.x, fromY: a.y, toX: a.el.scrollLeft, toY: a.el.scrollTop,
  }));
  if (!moves.length) return null;
  if (moves.some((m) => getComputedStyle(m.el).scrollSnapType !== 'none')) return null;
  const after = this.getBoundingClientRect();
  const x = (Math.max(0, after.left) + Math.min(innerWidth, after.right)) / 2;
  const y = (Math.max(0, after.top) + Math.min(innerHeight, after.bottom)) / 2;
  for (const m of moves) m.el.scrollTo({ left: m.fromX, top: m.fromY, behavior: 'instant' });
  const distance = Math.max(...moves.map((m) => Math.hypot(m.toX - m.fromX, m.toY - m.fromY)));
  return { moves, at: { x, y }, distance };
}`

/**
 * Page JavaScript (the plan is `this`): scrolls each scroller from where it is to where the
 * plan has it over `ms`, along `samples` (the curve, evenly in time). On the display's
 * frames, or a timer's while the page has none, so it always ends.
 */
const REVEAL_PLAY = `function (ms, samples) {
  const last = samples.length - 1;
  const ease = (t) => {
    const i = Math.min(last, t * last), k = Math.floor(i);
    return k >= last ? 1 : samples[k] + (samples[k + 1] - samples[k]) * (i - k);
  };
  const moves = this.moves;
  return new Promise((resolve) => {
    const start = performance.now();
    let frame = 0, timer = 0;
    const step = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      const t = Math.min(1, (performance.now() - start) / ms);
      const p = ease(t);
      for (const m of moves)
        if (m.el.isConnected)
          m.el.scrollTo({ left: m.fromX + (m.toX - m.fromX) * p, top: m.fromY + (m.toY - m.fromY) * p, behavior: 'instant' });
      if (t >= 1) return resolve(true);
      frame = requestAnimationFrame(step);
      timer = setTimeout(step, 50);
    };
    step();
  });
}`

/** Chromium ends a wheel's scroll half a second after its last event; a snap or fade follows. */
const AFTER_SCROLL_MS = 1200

/** Runs each to its end before anything else reaches the page, then throws what one of them threw. */
async function together(moves: (Promise<unknown> | null)[]) {
  for (const each of await Promise.allSettled(moves))
    if (each.status === 'rejected') throw each.reason
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Page JavaScript: resolves once nothing on the page has scrolled for a few frames, or after a
 * second. The page only learns where a wheel took it as it draws the next frame, and where
 * scrolling is smooth (Windows, Linux) it takes several to get there.
 */
const SCROLL_AT_REST = `new Promise((resolve) => {
  let still = 0;
  const moved = () => { still = 0; };
  const done = () => {
    clearTimeout(timer);
    document.removeEventListener('scroll', moved, true);
    resolve(true);
  };
  const timer = setTimeout(done, 1000);
  const frame = () => { ++still < 5 ? requestAnimationFrame(frame) : done(); };
  document.addEventListener('scroll', moved, true);
  requestAnimationFrame(frame);
})`

const REVEAL_CURVE = curveSamples(EASE_IN_OUT)

const FOCUSED = `function () {
  return this === document.activeElement || (this.isContentEditable && this.contains(document.activeElement));
}`

/**
 * Center of the focused element in the viewport (CSS pixels), or the viewport's center when
 * nothing specific is focused or it lies outside the viewport.
 */
const FOCUSED_CENTER = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (el && el !== document.body && el !== document.documentElement) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
      if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
  }
  return { x: innerWidth / 2, y: innerHeight / 2 };
})()`

/** Page JavaScript for `present`: true when what's asked for is on the page and visible. */
const PRESENT = `(selector, text) => {
  let found = true;
  if (selector !== null) {
    let nodes;
    try { nodes = document.querySelectorAll(selector) } catch { return 'invalid' }
    found = [...nodes].some((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });
  }
  if (found && text !== null) found = (document.body?.innerText || '').includes(text);
  return found;
}`

/** Real Chromium input in the shared preview; serializes with screenshots and picking. */
export class PreviewInteractions {
  /** Isolated-world context reused within one `exclusive()` call to avoid redundant CDP round-trips. */
  private activeWorld: number | null = null

  /**
   * `website`: the page is a public website the agent opened (website.ts), where it never
   * types into password, one-time code or payment fields, sees what's in them, or sends a form.
   */
  constructor(
    private readonly inspector: Inspector,
    /**
     * How large the page is drawn in its view (viewport.ts's emulation scale). Under that
     * emulation Chromium takes mouse input in the drawn view's pixels, not the page's CSS
     * pixels, so every point is converted (`mouse`) before it's sent.
     */
    private readonly viewScale: () => number,
    private readonly assertLoaded: () => void,
    private readonly pace: InputPace = AT_ONCE,
    private readonly website = false,
    /** No click or key does what an agent is asked about first (`ownAppOnly`, TO_ASK_ABOUT) */
    private readonly unasked = false,
  ) {}

  /** The one element `selector` matches, scrolled into view: its node, to point at. */
  async locate(selector: string) {
    return this.exclusive(async () => {
      const node = await this.uniqueNode(selector)
      // The walkthrough's step takes the pointer there itself.
      await this.reveal(node, false)
      return node
    })
  }

  async snapshot(options: SnapshotOptions = {}) {
    return this.exclusive(async () => {
      const { result, exceptionDetails } = await this.cmd<{
        result: { value?: unknown }
        exceptionDetails?: unknown
      }>('Runtime.evaluate', {
        expression: snapshotScript(this.website ? SENSITIVE : APP_HIDE, options),
        contextId: await this.world(),
        returnByValue: true,
      })
      if (exceptionDetails || !result.value) throw new Error('Could not read the preview page')
      const err =
        typeof result.value === 'object' &&
        result.value !== null &&
        '__error' in result.value &&
        (result.value as { __error?: unknown }).__error
      if (err === 'invalid') throw new Error(`Invalid selector: ${options.selector}`)
      if (err === 'missing')
        throw new Error(
          `No element matches ${options.selector}; call preview_snapshot without selector to see current selectors`,
        )
      if (JSON.stringify(result.value).length > MAX_SNAPSHOT_CHARS)
        throw new Error(
          'The page is too large to read as a snapshot; pass `selector` or `viewportOnly: true`, or use preview_screenshot',
        )
      return result.value
    })
  }

  /**
   * preview_wait: whether a visible element matches `selector` and/or the page's visible text
   * contains `text`; null while the page can't say (mid-load). Throws for a selector that
   * doesn't parse.
   */
  async present(selector: string | undefined, text: string | undefined): Promise<boolean | null> {
    return this.exclusive(async () => {
      const { result } = await this.cmd<{ result: { value?: unknown } }>('Runtime.evaluate', {
        expression: `(${PRESENT})(${JSON.stringify(selector ?? null)}, ${JSON.stringify(text ?? null)})`,
        contextId: await this.world(),
        returnByValue: true,
      }).catch(() => ({ result: { value: null } }))
      if (result.value === 'invalid') throw new Error(`Invalid selector: ${selector}`)
      return typeof result.value === 'boolean' ? result.value : null
    })
  }

  /** Every visible element's box, in the viewport, and the page's scroll (preview_guides). */
  async boxes(): Promise<ViewportBoxes> {
    return this.exclusive(async () => {
      const { result, exceptionDetails } = await this.cmd<{
        result: { value?: ViewportBoxes }
        exceptionDetails?: unknown
      }>('Runtime.evaluate', {
        expression: BOXES,
        contextId: await this.world(),
        returnByValue: true,
      })
      if (exceptionDetails || !result.value) throw new Error('Could not measure the preview page')
      return result.value
    })
  }

  async click(selector: string) {
    return this.exclusive(async () => {
      const target = await this.target(selector)
      if (target.disabled)
        throw new Error(`The target${target.tag ? ` (<${target.tag}>)` : ''} is disabled`)
      if (this.website && target.submits) throw new Error(NOT_SENT)
      await this.pace.move(target, { click: true })
      await this.clickAt(target)
    })
  }

  async hover(selector: string) {
    return this.exclusive(async () => {
      const { x, y } = await this.target(selector)
      await this.pace.move({ x, y })
      await this.mouse('mouseMoved', viewportPoint(x, y))
    })
  }

  async type(selector: string, text: string, replace = true, submit = false) {
    return this.exclusive(async () => {
      const target = await this.target(selector)
      if (target.disabled || !target.editable) {
        const why = target.disabled
          ? 'disabled'
          : target.readOnly
            ? 'read-only'
            : target.tag
              ? `<${target.tag}> is not an editable input/textarea/contenteditable`
              : 'not an editable field'
        throw new Error(`The target is not an editable field (${why})`)
      }
      if (
        this.website &&
        (await this.callOn<boolean>(target.node, `function () { return (${SENSITIVE})(this) }`))
      )
        throw new Error(
          "Gui doesn't type into password, one-time code or payment fields on websites. Stop here and tell the user what this step asks for.",
        )
      await this.pace.move(target, { click: true })
      await this.clickAt(target)
      // Gui keeps the chat's keyboard while the agent works. Focus the DOM field without
      // bringing the app window forward, then verify a handler didn't replace it.
      const node = await this.uniqueNode(selector)
      await this.cmd('DOM.focus', { backendNodeId: node })
      const focused = await this.callOn<boolean>(node, FOCUSED)
      if (!focused) throw new Error('The target did not receive focus; call preview_snapshot')
      // Before anything is typed, or it would say that nothing was done with the text there.
      if (submit) await this.assertUnasked(null, 'Enter')
      if (replace) {
        const modifiers = process.platform === 'darwin' ? 4 : 2
        await this.cmd('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          modifiers,
          commands: ['selectAll'],
        })
        await this.cmd('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          modifiers,
        })
      }
      if (text) await this.insert(node, text)
      else if (replace) await this.key('Backspace', false)
      if (submit) {
        if (this.website) {
          const { result } = await this.cmd<{ result: { value?: unknown } }>('Runtime.evaluate', {
            expression: KEY_SUBMITS('Enter'),
            contextId: await this.world(),
            returnByValue: true,
          })
          if (result.value !== false) throw new Error(NOT_SENT)
        }
        this.pace.key('Enter')
        await this.key('Enter', false)
      }
    })
  }

  async press(key: PreviewKey, selector?: string, shift = false) {
    return this.exclusive(async () => {
      if (selector) {
        const target = await this.target(selector)
        if (target.disabled)
          throw new Error(`The target${target.tag ? ` (<${target.tag}>)` : ''} is disabled`)
        await this.pace.move(target)
        await this.cmd('DOM.focus', { backendNodeId: target.node })
      }
      if (this.website && (key === 'Enter' || key === 'Space')) {
        const { result } = await this.cmd<{ result: { value?: unknown } }>('Runtime.evaluate', {
          expression: KEY_SUBMITS(key),
          contextId: await this.world(),
          returnByValue: true,
        })
        if (result.value !== false) throw new Error(NOT_SENT)
      }
      if (!selector && this.pace.showAt) {
        const { result } = await this.cmd<{ result: { value?: Point } }>('Runtime.evaluate', {
          expression: FOCUSED_CENTER,
          contextId: await this.world(),
          returnByValue: true,
        }).catch(() => ({ result: { value: undefined } }))
        const at = result.value
        if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) this.pace.showAt(at)
      }
      this.pace.key(`${shift ? `${SHIFT_KEY} ` : ''}${KEY_LABELS[key] ?? key}`)
      await this.key(key, shift)
    })
  }

  async scroll(deltaY: number, deltaX = 0, selector?: string) {
    return this.exclusive(async () => {
      let point: { x: number; y: number }
      if (selector) {
        point = await this.target(selector)
        await this.pace.move(point)
      } else {
        const { cssVisualViewport: viewport } = await this.cmd<{
          cssVisualViewport: { clientWidth: number; clientHeight: number }
        }>('Page.getLayoutMetrics')
        point = { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 }
      }
      const at = viewportPointFrom(point)
      const wheel = (delta: Point) =>
        this.mouse('mouseWheel', at, { deltaX: delta.x, deltaY: delta.y })
      let unseen = await this.unseen()
      await this.inspector.whileDrawing(unseen, async () => {
        // Out of sight, what the page did since its last frame (the scroll to `selector`, say)
        // isn't where the wheel looks for what's under it until the next one.
        if (unseen) await this.scrollAtRest()
        if (this.pace.paced()) {
          // A frame apart, slowing to a stop, at the same spot: the page takes them as one scroll.
          const { deltas, stepMs } = wheelPlan(deltaX, deltaY)
          const ms = scrollMs(Math.hypot(deltaX, deltaY))
          this.pace.scroll?.(ms)
          // The pointer heads for the middle while the page scrolls, so both arrive together.
          await together([
            selector ? null : this.pace.move(point, { ms, passing: true }),
            this.paced(deltas.length, stepMs, (i) => wheel(deltas[i])),
          ])
        } else {
          if (!selector) await this.pace.move(point, { passing: true })
          await wheel({ x: deltaX, y: deltaY })
        }
        // On screen the page goes on drawing by itself; here it stops with this.
        unseen = await this.unseen()
        if (unseen) await this.scrollAtRest()
      })
      // Nor would what comes after a scroll: it ends (`scrollend`), snaps into place, and what
      // came into view fades in. Not waited for, as on screen.
      if (unseen) void this.inspector.whileDrawing(true, () => sleep(AFTER_SCROLL_MS))
    })
  }

  /** The page is out of sight: behind another tab, or in a window nobody can see. */
  private async unseen() {
    try {
      const { result } = await this.cmd<{ result: { value?: unknown } }>('Runtime.evaluate', {
        expression: 'document.visibilityState',
        contextId: await this.world(),
        returnByValue: true,
      })
      return result.value === 'hidden'
    } catch {
      return false
    }
  }

  /** The page drew, and what was scrolling got there, so the page and Chromium agree where. */
  private async scrollAtRest() {
    await this.cmd('Runtime.evaluate', {
      expression: SCROLL_AT_REST,
      contextId: await this.world(),
      awaitPromise: true,
    }).catch(() => undefined)
  }

  private exclusive<T>(action: () => Promise<T>) {
    return this.inspector.exclusive(async () => {
      // Check inside the lock too: a preceding action may have navigated away.
      this.assertLoaded()
      this.activeWorld = null
      try {
        return await action()
      } finally {
        this.activeWorld = null
      }
    })
  }

  private async uniqueNode(selector: string) {
    const { root } = await this.cmd<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 })
    const { nodeIds } = await this.cmd<{ nodeIds: number[] }>('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector,
    })
    if (nodeIds.length !== 1) {
      throw new Error(
        nodeIds.length
          ? `${selector} matches ${nodeIds.length} elements; use a unique selector (call preview_snapshot to find one)`
          : `No element matches ${selector}; call preview_snapshot to see current selectors`,
      )
    }
    const { node } = await this.cmd<{ node: { backendNodeId: number } }>('DOM.describeNode', {
      nodeId: nodeIds[0],
    })
    return node.backendNodeId
  }

  private async target(selector: string): Promise<Target & { node: number }> {
    const node = await this.uniqueNode(selector)
    await this.reveal(node, true)
    const target = await this.callOn<Target>(node, TARGET)
    if (target.error) throw new Error(target.error)
    if (!Number.isFinite(target.x) || !Number.isFinite(target.y))
      throw new Error('The target has no input position')
    return { ...target, node }
  }

  /**
   * `node` scrolled into view if it isn't. Watched (`pace`), the page eases there while the
   * pointer (`point`) heads for where the target will be, so both arrive together; otherwise
   * it's there at once. DOM.scrollIntoViewIfNeeded either way, as the last word.
   */
  private async reveal(node: number, point: boolean) {
    if (this.pace.paced()) {
      const plan = await this.objectOn(node, REVEAL_PLAN)
      if (plan) {
        try {
          const { at, distance } = await this.call<{ at: Point; distance: number }>(
            plan,
            'function () { return { at: this.at, distance: this.distance } }',
          )
          const ms = scrollMs(distance)
          this.pace.scroll?.(ms)
          await together([
            this.call(plan, REVEAL_PLAY, [ms, REVEAL_CURVE], true),
            point ? this.pace.move(at, { ms, passing: true }) : null,
          ])
        } finally {
          await this.cmd('Runtime.releaseObject', { objectId: plan }).catch(() => undefined)
        }
        this.assertLoaded()
      }
    }
    await this.cmd('DOM.scrollIntoViewIfNeeded', { backendNodeId: node }).catch(() => undefined)
  }

  /**
   * Types `text` into the focused `node`. Watched (`pace`), a few characters at a time at a
   * quick typist's pace, as long as the field keeps the focus; otherwise all at once.
   */
  private async insert(node: number, text: string) {
    if (!this.pace.paced()) {
      await this.cmd('Input.insertText', { text })
      return
    }
    const { chunks, stepMs } = typingPlan(text)
    let typed = 0
    await this.withObject(node, (field) =>
      this.paced(chunks.length, stepMs, async (i) => {
        // A handler may have moved the focus since the last piece: the rest would land there.
        if (i > 0 && !(await this.call<boolean>(field, FOCUSED)))
          throw new Error(
            `The field lost focus after ${typed} of ${text.length} characters were typed; take a fresh snapshot`,
          )
        await this.cmd('Input.insertText', { text: chunks[i] })
        typed += chunks[i].length
      }),
    )
  }

  /** Runs `step` `count` times, `stepMs` apart from the first, however long each takes. */
  private async paced(count: number, stepMs: number, step: (i: number) => Promise<unknown>) {
    const start = performance.now()
    for (let i = 0; i < count; i++) {
      if (i > 0) await this.pace.pause(Math.max(0, start + i * stepMs - performance.now()))
      await step(i)
    }
  }

  private async clickAt(target: { x: number; y: number }) {
    const at = viewportPointFrom(target)
    const press = { button: 'left', clickCount: 1 }
    await this.mouse('mouseMoved', at)
    // Now, not before the pointer came: the page may have put something else under it.
    await this.assertUnasked(target)
    await this.mouse('mousePressed', at, press)
    await this.mouse('mouseReleased', at, press)
  }

  /**
   * A mouse event at `at`, a point in the page's viewport (CSS pixels): sent where the page is
   * drawn, in the view's pixels, since a device frame or a zoom draws it at `viewScale`.
   * Unlocked: callers hold the inspector's lock, so the scale can't change under them.
   */
  private mouse(type: string, at: ViewportPoint, params: Record<string, unknown> = {}) {
    const { x, y } = viewFromViewport(at, this.viewScale())
    return this.cmd('Input.dispatchMouseEvent', { type, x, y, ...params })
  }

  /** Throws when a click at `at`, or `key` where the focus is, is one to ask about first. */
  private async assertUnasked(at: Point | null, key: PreviewKey | null = null) {
    if (!this.unasked) return
    const where = at ? JSON.stringify({ x: at.x, y: at.y }) : 'null'
    const { result } = await this.cmd<{ result: { value?: unknown } }>('Runtime.evaluate', {
      expression: `(${TO_ASK_ABOUT})(${where}, ${JSON.stringify(key)})`,
      contextId: await this.world(),
      returnByValue: true,
    })
    if (result.value !== null) throw new Error(result.value === 'lasting' ? LASTING : NOT_OWN_APP)
  }

  private async key(key: PreviewKey, shift: boolean) {
    await this.assertUnasked(null, key)
    const value = key === 'Space' ? ' ' : key
    const text = key === 'Enter' ? '\r' : key === 'Space' ? ' ' : undefined
    const params = {
      key: value,
      code: key,
      windowsVirtualKeyCode: KEY_CODES[key],
      modifiers: shift ? 8 : 0,
    }
    await this.cmd('Input.dispatchKeyEvent', {
      ...params,
      type: text ? 'keyDown' : 'rawKeyDown',
      text,
    })
    await this.cmd('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
  }

  /**
   * Gui's own JavaScript world in the page's main frame, beside the page's: it shares the
   * DOM, but page scripts can't patch the built-ins (RegExp, Array, getters) Gui's run on.
   * Reused within a single `exclusive()` call so multi-step actions don't repeat CDP round-trips.
   */
  private async world() {
    if (this.activeWorld !== null) return this.activeWorld
    const { frameTree } = await this.cmd<{ frameTree: { frame: { id: string } } }>(
      'Page.getFrameTree',
    )
    const { executionContextId } = await this.cmd<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId: frameTree.frame.id, worldName: 'gui-tools' },
    )
    this.activeWorld = executionContextId
    return executionContextId
  }

  /**
   * Runs `functionDeclaration` on the node in Gui's world, keeping the object it returns there
   * (its id, for `call`; release it); null when it returns none.
   */
  private objectOn(backendNodeId: number, functionDeclaration: string) {
    return this.withObject(backendNodeId, async (objectId) => {
      const { result, exceptionDetails } = await this.cmd<{
        result: { objectId?: string }
        exceptionDetails?: unknown
      }>('Runtime.callFunctionOn', { objectId, functionDeclaration })
      return exceptionDetails ? null : (result.objectId ?? null)
    })
  }

  /** `run` with the node as an object in Gui's world, released after. */
  private async withObject<T>(backendNodeId: number, run: (objectId: string) => Promise<T>) {
    const resolve = async () =>
      this.cmd<{ object: { objectId: string } }>('DOM.resolveNode', {
        backendNodeId,
        executionContextId: await this.world(),
      })
    const { object } = await resolve().catch(async (error: unknown) => {
      if (this.activeWorld === null) throw error
      this.activeWorld = null
      return resolve()
    })
    try {
      return await run(object.objectId)
    } finally {
      await this.cmd('Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined)
    }
  }

  /** Runs `functionDeclaration` on `objectId` with `args`, for its value. */
  private async call<T>(
    objectId: string,
    functionDeclaration: string,
    args: unknown[] = [],
    awaitPromise = false,
  ): Promise<T> {
    const { result, exceptionDetails } = await this.cmd<{
      result: { value: T }
      exceptionDetails?: unknown
    }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise,
    })
    if (exceptionDetails) throw new Error('Could not read the target; take a fresh snapshot')
    return result.value
  }

  private callOn<T>(backendNodeId: number, functionDeclaration: string): Promise<T> {
    return this.withObject(backendNodeId, (objectId) => this.call<T>(objectId, functionDeclaration))
  }

  private cmd<T = unknown>(method: string, params?: Record<string, unknown>) {
    return this.inspector.command<T>(method, params)
  }
}
