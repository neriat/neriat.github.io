/**
 * The typewriter: strikes a letter's characters one at a time at a fixed typing line, while
 * native scrolling feeds the paper.
 *
 * Contract: initTypewriter(root, options?) -> { destroy() }
 *
 * Markup it expects (built at compile time, so the letter is complete without JS):
 * - root (the sheet) holds `[data-passage]` blocks in order; every character of the letter is a
 *   `.c` span, inside `.w` word spans that never break. Overstrike characters carry `.x`.
 * - `html.tw` (set by an inline head script when motion is allowed) hides every `.c` that lacks
 *   `.on`. The engine adds `.on` as it strikes; it never changes layout.
 * - `[data-machine]` is the fixed typewriter; its top edge is the typing line.
 *   `[data-guide]` (type guide) and `[data-basket]` follow the carriage through `--gx` on the machine.
 * - The engine mirrors its state on `<html data-tw="...">`: loading, typing, feeding, waiting
 *   (for the visitor to feed the next passage), paused (paper rolled back), done, static.
 *
 * How it runs
 * - Progress is one number: `typed`, the count of struck characters (a prefix in DOM order).
 *   Geometry (visual lines and their baselines) is measured from character rects after the
 *   fonts load and again after a resize, so a resize never loses progress.
 * - One setTimeout chain. Each tick strikes (or feeds) once and schedules the next; while
 *   waiting for the visitor nothing is scheduled, and scroll, focus or visibility wakes it.
 *   Nothing runs while the tab is hidden.
 * - A passage starts when its first line reaches the typing line. At a line end the carriage
 *   returns and the paper feeds by the exact distance to the next baseline (`scrollBy`,
 *   smooth). If untyped lines have been scrolled above the typing line, the pace scales with
 *   the backlog (one line behind: about 3x; more than a screen: struck within ~400ms). There is
 *   no auto feed while a backlog exists or within 1.2 s of the visitor's own scrolling, and any
 *   scroll the engine did not start counts as the visitor's.
 */

const PACE = { median: 228, sigma: 0.3, min: 140, max: 420 }; // mean ≈ 240ms
const NAME_PACE = { median: 290, sigma: 0.3, min: 190, max: 560 }; // mean ≈ 320ms
const PUNCT_MS = [450, 900];
const RETURN_MS = [450, 900];
const THINK_MS = [1000, 1600];
const NOTICE_MS = [650, 950]; // the typist sees the wrong word
const XKEY_MS = [85, 140]; // x x x x, fast
const PASSAGE_END_MS = 600;
const START_MS = 700; // the first strike after load
const PASSAGE_START_MS = 350;
const HAND_QUIET_MS = 1200;
const FEED_TIMEOUT_MS = 900;
const SETTLE_MS = 120;
const RESIZE_MS = 150;
const BURST_MS = 400;
const FRAME_MS = 16;
const FONT_TIMEOUT_MS = 3000;
const PUNCT = new Set(['.', ',', ':']);
const SCROLL_KEYS = new Set([
  ' ',
  'PageDown',
  'PageUp',
  'ArrowDown',
  'ArrowUp',
  'Home',
  'End',
  'Tab',
]);

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function initTypewriter(root, options = {}) {
  const noop = { destroy() {} };
  if (!root || typeof window === 'undefined') return noop;

  const opts = { seed: 1906, ...options };
  const html = document.documentElement;
  const machine = document.querySelector('[data-machine]');
  const guide = document.querySelector('[data-guide]');
  const basket = document.querySelector('[data-basket]');
  const typebar = document.querySelector('[data-typebar]');
  const chars = Array.from(root.querySelectorAll('.c'));
  const N = chars.length;
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const rng = mulberry32(opts.seed);
  const rand = ([a, b]) => a + (b - a) * rng();

  let state = '';
  const setState = (s) => {
    if (s === state) return;
    state = s;
    html.setAttribute('data-tw', s);
  };
  setState('loading');

  /* ---------------------------------------------------------------- the letter */

  const index = new Map(chars.map((el, i) => [el, i]));
  const passages = Array.from(root.querySelectorAll('[data-passage]'));
  const P = passages.length;
  const pOf = new Int16Array(N);
  const pStart = new Int32Array(P).fill(-1);
  const pEnd = new Int32Array(P);
  const isX = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const p = passages.indexOf(chars[i].closest('[data-passage]'));
    pOf[i] = p;
    if (pStart[p] < 0) pStart[p] = i;
    pEnd[p] = i + 1;
    isX[i] = chars[i].classList.contains('x') ? 1 : 0;
  }

  // One or two thinking pauses a passage, before a word somewhere in its middle.
  const thinkAt = new Set();
  for (let p = 1; p < P; p++) {
    const starts = [];
    for (let i = pStart[p] + 1; i < pEnd[p]; i++) {
      const prev = chars[i - 1];
      if (!isX[i] && prev.classList.contains('s')) starts.push(i);
    }
    if (!starts.length) continue;
    const want = Math.min(starts.length, rng() < 0.5 ? 1 : 2);
    const lo = Math.floor(starts.length * 0.2);
    const span = Math.max(1, Math.floor(starts.length * 0.7));
    for (let k = 0; k < want; k++) thinkAt.add(starts[lo + Math.floor(rng() * span)]);
  }

  function gauss() {
    const u = 1 - rng();
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function keyMs(i) {
    const pace = pOf[i] === 0 ? NAME_PACE : PACE;
    const d = pace.median * Math.exp(pace.sigma * gauss());
    return Math.min(pace.max, Math.max(pace.min, d));
  }
  // The pause between striking `last` and striking `next`, at the slow typist's pace.
  function pauseBetween(last, next) {
    if (isX[next]) return isX[last] ? rand(XKEY_MS) : rand(NOTICE_MS);
    if (thinkAt.has(next)) return rand(THINK_MS);
    if (PUNCT.has(chars[last].textContent)) return rand(PUNCT_MS);
    return keyMs(next);
  }

  /* ---------------------------------------------------------------- static mode */

  let destroyed = false;
  let padFix = 0;
  let typeLine = 0;
  const descents = new Map();

  function descentOf(el) {
    const cs = getComputedStyle(el);
    const key = `${cs.fontFamily}|${cs.fontSize}`;
    let d = descents.get(key);
    if (d === undefined) {
      const probe = document.createElement('span');
      probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
      el.appendChild(probe);
      d = el.getBoundingClientRect().bottom - probe.getBoundingClientRect().bottom;
      probe.remove();
      descents.set(key, d);
    }
    return d;
  }
  const baselineOf = (el) => el.getBoundingClientRect().bottom - descentOf(el) + window.scrollY;

  // Trim the sheet's top padding so `el`'s baseline sits on the typing line at scroll 0.
  function fitPaper(el) {
    if (!machine || !el) return;
    typeLine = machine.getBoundingClientRect().top;
    const delta = typeLine - baselineOf(el);
    if (Math.abs(delta) > 0.25) {
      padFix = Math.round((padFix + delta) * 100) / 100;
      root.style.setProperty('--pad-fix', `${padFix}px`);
    }
  }

  const staticCleanups = [];
  function goStatic() {
    html.classList.remove('tw');
    setState('static');
    const lastOfName = N ? chars[Math.max(0, pEnd[0] - 1)] : null;
    const fit = () => fitPaper(lastOfName);
    fit();
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = setTimeout(fit, RESIZE_MS);
    };
    window.addEventListener('resize', onResize);
    staticCleanups.push(() => {
      clearTimeout(t);
      window.removeEventListener('resize', onResize);
    });
  }

  if (!N || !machine || !html.classList.contains('tw') || (mq && mq.matches)) {
    const whenFonts = document.fonts ? document.fonts.ready : Promise.resolve();
    whenFonts.then(() => {
      if (!destroyed) goStatic();
    });
    return {
      destroy() {
        destroyed = true;
        staticCleanups.forEach((f) => f());
      },
    };
  }

  /* ---------------------------------------------------------------- geometry */

  let lines = []; // { start, end, base (document y of the baseline), pitch, p }
  let lineOf = new Int32Array(N);
  let cx = new Float64Array(N); // document x of each character's centre
  let textLeft = 0;

  function measure() {
    fitPaper(chars[0]);
    typeLine = machine.getBoundingClientRect().top;
    const sx = window.scrollX;
    const rs = root.getBoundingClientRect();
    textLeft = rs.left + parseFloat(getComputedStyle(root).paddingLeft) + sx;

    lines = [];
    lineOf = new Int32Array(N);
    cx = new Float64Array(N);
    let cur = null;
    for (let i = 0; i < N; i++) {
      const r = chars[i].getBoundingClientRect();
      cx[i] = r.left + r.width / 2 + sx;
      const sameLine =
        cur &&
        pOf[i] === cur.p &&
        (r.width === 0 || isX[i] || Math.abs(r.top - cur.top) < Math.max(4, r.height * 0.5));
      if (!sameLine) {
        cur = { start: i, end: i + 1, top: r.top, p: pOf[i], base: 0, pitch: 0 };
        lines.push(cur);
      }
      cur.end = i + 1;
      lineOf[i] = lines.length - 1;
    }
    for (const L of lines) {
      let el = chars[L.start];
      for (let i = L.start; i < L.end; i++) {
        if (!chars[i].classList.contains('s')) {
          el = chars[i];
          break;
        }
      }
      L.base = baselineOf(el);
      L.pitch = parseFloat(getComputedStyle(el).lineHeight) || el.getBoundingClientRect().height;
    }
  }

  /* ---------------------------------------------------------------- the carriage */

  let gx = 0;
  function moveGuide(i, carriageReturn) {
    if (i < 0 || i >= N) return;
    const x = cx[i] - textLeft;
    const cr = !!carriageReturn || x < gx - 2;
    if (guide) guide.classList.toggle('cr', cr);
    if (basket) basket.classList.toggle('cr', cr);
    gx = x;
    machine.style.setProperty('--gx', `${x.toFixed(2)}px`);
  }

  // A tiny, fast reaction to a key: the guide dips, the nearest typebar flicks up.
  // Transform only, run on the compositor; the engine never runs under reduced motion.
  const HIT = { duration: 90, easing: 'ease-out' };
  function hit() {
    if (!guide || !guide.animate) return;
    guide.animate([{ transform: 'translateY(1px)' }, { transform: 'none' }], HIT);
    if (typebar) typebar.animate([{ transform: 'translateY(-3px)' }, { transform: 'none' }], HIT);
  }

  function strike(from, to) {
    for (let i = from; i < to; i++) chars[i].classList.add('on');
  }

  /* ---------------------------------------------------------------- the loop */

  let typed = 0;
  const started = new Uint8Array(P);
  let ready = false;
  let hidden = document.visibilityState === 'hidden';
  let timer = 0;
  let feeding = false;
  let feedFrom = 0;
  let feedStartY = 0;
  let feedLine = -1;
  let forceLine = -1;
  let lastHand = -Infinity;
  let ownUntil = 0;

  let timerAt = 0;
  let burstUntil = 0;
  function later(ms) {
    clearTimeout(timer);
    timerAt = performance.now() + Math.max(0, ms);
    timer = setTimeout(tick, Math.max(0, ms));
  }
  function wake(ms = 0) {
    if (!timer && ready && !destroyed && !hidden) later(ms);
  }

  function offsetOf(li) {
    return lines[li].base - window.scrollY - typeLine; // > 0: below the typing line
  }

  function feed(dy, li) {
    feeding = true;
    feedFrom = performance.now();
    feedStartY = window.scrollY;
    feedLine = li;
    setState('feeding');
    window.scrollBy({ top: dy, left: 0, behavior: 'smooth' });
    later(FEED_TIMEOUT_MS);
  }
  function endFeed() {
    feeding = false;
    // the paper could not move (end of the page): strike this line where it is
    if (Math.abs(window.scrollY - feedStartY) < 1) forceLine = feedLine;
  }

  function finish() {
    setState('done');
  }

  function tick() {
    timer = 0;
    if (destroyed || hidden || !ready) return;
    if (typed >= N) return finish();
    const now = performance.now();

    if (feeding) {
      if (now - feedFrom < FEED_TIMEOUT_MS) return later(FEED_TIMEOUT_MS - (now - feedFrom));
      endFeed();
    }

    const li = lineOf[typed];
    const L = lines[li];
    const p = L.p;
    const lh = L.pitch;
    const off = offsetOf(li);

    // A passage starts when its first line reaches the typing line.
    if (!started[p]) {
      if (off > lh * 0.5) {
        burstUntil = 0;
        setState('waiting');
        return; // idle until the visitor feeds the paper
      }
      started[p] = 1;
      setState('typing');
      moveGuide(typed, true);
      return later(p === 0 ? START_MS : off < -lh ? FRAME_MS : PASSAGE_START_MS);
    }

    // The line to strike is below the typing line: feed, wait for the hand, or pause.
    if (off > lh * 0.5 && li !== forceLine) {
      burstUntil = 0; // no backlog: the line to strike is below the typing line
      const prev = li > 0 ? lines[li - 1] : null;
      const atLineStart = typed === L.start && prev && prev.p === p;
      const limit = (atLineStart ? L.base - prev.base : 0) + lh * 1.05;
      if (off > limit) {
        setState('paused'); // the visitor rolled the paper back to re-read
        return;
      }
      const wait = lastHand + HAND_QUIET_MS - now;
      if (wait > 0) {
        setState('typing');
        return later(wait);
      }
      return feed(off, li);
    }
    if (li !== forceLine) forceLine = -1;

    // Strike. A backlog above the typing line speeds the typist up.
    setState('typing');
    const behind = -off / lh;
    let speed = 1;
    let n = 1;
    if (behind >= 1) {
      let backlogEnd = L.end;
      for (let k = li + 1; k < lines.length && offsetOf(k) < -lines[k].pitch * 0.5; k++) {
        backlogEnd = lines[k].end;
      }
      const backlog = backlogEnd - typed;
      speed = 1 + 2 * behind;
      // More than a screen behind: strike the whole backlog within BURST_MS.
      if (!burstUntil && -off > window.innerHeight) burstUntil = now + BURST_MS;
      if (burstUntil) {
        n = Math.ceil(backlog / Math.max(1, (burstUntil - now) / FRAME_MS));
        speed = Infinity;
      } else {
        const d = keyMs(typed) / speed;
        if (d < FRAME_MS) n = Math.ceil(FRAME_MS / d);
      }
      n = Math.max(1, Math.min(n, backlog));
    } else {
      burstUntil = 0;
    }
    if (speed === Infinity) {
      // a burst runs through passage ends: every passage above the typing line has started
      for (let q = p; q <= pOf[typed + n - 1]; q++) started[q] = 1;
    } else {
      n = Math.min(n, pEnd[p] - typed);
    }
    strike(typed, typed + n);
    typed += n;
    const last = typed - 1;
    moveGuide(last, false);
    if (n === 1 && speed <= 3 && !chars[last].classList.contains('s')) hit();

    if (typed >= N) return finish();
    if (typed === pEnd[pOf[last]]) {
      return later(speed > 1 ? FRAME_MS : PASSAGE_END_MS);
    }
    let pause;
    if (lineOf[typed] !== lineOf[last]) {
      pause = rand(RETURN_MS); // carriage return, then the line feed
      moveGuide(typed, true);
    } else {
      pause = pauseBetween(last, typed);
    }
    pause = speed === Infinity ? FRAME_MS : Math.max(FRAME_MS, pause / speed);
    later(pause);
  }

  /* ---------------------------------------------------------------- the visitor */

  const handle = () => {
    lastHand = performance.now();
    if (feeding) feeding = false; // the hand takes over the paper
  };
  const onKey = (e) => {
    if (SCROLL_KEYS.has(e.key)) handle();
  };
  const onPointerDown = (e) => {
    if (e.target === html) handle(); // the scrollbar
  };
  const onScroll = () => {
    const now = performance.now();
    if (!feeding && now > ownUntil) lastHand = now;
    if (!timer) return wake();
    // Scrolled ahead of the typist: don't sit out a long pause, catch up now.
    if (ready && !feeding && typed < N && timerAt - now > 50) {
      const li = lineOf[typed];
      if (offsetOf(li) < -lines[li].pitch) later(0);
    }
  };
  const onScrollEnd = () => {
    if (!feeding) return;
    endFeed();
    later(SETTLE_MS);
  };
  const onVisibility = () => {
    hidden = document.visibilityState === 'hidden';
    if (hidden) {
      clearTimeout(timer);
      timer = 0;
    } else {
      wake(SETTLE_MS);
    }
  };
  // A focused link that has not been typed yet is struck at once, with its passage.
  const onFocusIn = (e) => {
    if (!ready) return;
    const link = e.target.closest && e.target.closest('a');
    if (!link || !root.contains(link)) return;
    const cs = link.querySelectorAll('.c');
    if (!cs.length) return;
    const lastIdx = index.get(cs[cs.length - 1]);
    if (lastIdx === undefined || lastIdx < typed) return;
    const p = pOf[lastIdx];
    strike(typed, pEnd[p]);
    typed = pEnd[p];
    for (let q = 0; q <= p; q++) started[q] = 1;
    moveGuide(typed - 1, false);
    later(PASSAGE_END_MS);
  };
  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (destroyed) return;
      measure();
      if (typed < N && typed > 0) {
        const li = lineOf[typed];
        const p = lines[li].p;
        // mid-passage: put the line being typed back on the typing line
        if (started[p] && typed > pStart[p] && Math.abs(offsetOf(li)) > lines[li].pitch * 0.5) {
          ownUntil = performance.now() + 200;
          window.scrollTo({ top: lines[li].base - typeLine, left: 0, behavior: 'instant' });
        }
        moveGuide(lineOf[typed - 1] === li ? typed - 1 : typed, true);
      }
      if (!timer) wake(SETTLE_MS);
    }, RESIZE_MS);
  };
  const onMotionPref = () => {
    if (mq && mq.matches) {
      destroyAll();
      destroyed = false;
      goStatic();
    }
  };

  const listeners = [
    [window, 'wheel', handle, { passive: true }],
    [window, 'touchstart', handle, { passive: true }],
    [window, 'touchmove', handle, { passive: true }],
    [window, 'keydown', onKey],
    [window, 'pointerdown', onPointerDown, { passive: true }],
    [window, 'scroll', onScroll, { passive: true }],
    [window, 'scrollend', onScrollEnd, { passive: true }],
    [window, 'resize', onResize, { passive: true }],
    [document, 'visibilitychange', onVisibility],
    [root, 'focusin', onFocusIn],
  ];
  for (const [t, ev, fn, o] of listeners) t.addEventListener(ev, fn, o);
  if (mq) mq.addEventListener('change', onMotionPref);

  function destroyAll() {
    destroyed = true;
    clearTimeout(timer);
    clearTimeout(resizeTimer);
    timer = 0;
    for (const [t, ev, fn, o] of listeners) t.removeEventListener(ev, fn, o);
    if (mq) mq.removeEventListener('change', onMotionPref);
  }

  // Measure only once the faces are in, so lines and baselines are the real ones.
  const faces = ['400 1em "Special Elite"', '400 1em "Courier Prime"', '700 1em "Courier Prime"'];
  const fontsIn = document.fonts
    ? Promise.race([
        Promise.all(faces.map((f) => document.fonts.load(f))).then(() => document.fonts.ready),
        new Promise((r) => setTimeout(r, FONT_TIMEOUT_MS)),
      ])
    : Promise.resolve();
  fontsIn
    .catch(() => {})
    .then(() => {
      if (destroyed) return;
      measure();
      ready = true;
      moveGuide(0, false);
      wake(0);
    });

  return {
    destroy() {
      destroyAll();
      staticCleanups.forEach((f) => f());
      html.classList.remove('tw');
      html.removeAttribute('data-tw');
    },
  };
}
