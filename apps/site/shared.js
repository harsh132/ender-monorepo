// The base script of the homepage: the theme, the eye, the hidden amounts, the parts that come in,
// and the parts that a scroll moves. `window.Ender` gives the page's own script in index.html what
// it needs for its motion. build.mjs puts the eye's functions from `packages/design` at the EYE mark.
(() => {
  const E = window.ENDER;
  const page = document.querySelector('.page');
  /** The frame's own scroller, in the second form of a page. */
  const vp = document.querySelector('.vp');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EYE_COLORS = E.colors;
  const BLINK = E.blink;
  /*EYE*/
  page.classList.add('js');

  /** How much the frame makes the page smaller. 1 for the page by itself. */
  const zoom = () => (vp ? vp.getBoundingClientRect().width / vp.offsetWidth : 1);
  const viewHeight = () => (vp ? vp.clientHeight : innerHeight);
  const scrollTop = () => (vp ? vp.scrollTop : scrollY);

  // ---------- the theme: the system's, until the visitor chooses ----------
  const system = matchMedia('(prefers-color-scheme: dark)');
  let chosen = null;
  if (vp) {
    // In a frame, the page around it gives the theme: light text there is a dark theme.
    const probe = document.createElement('i');
    probe.style.color = 'var(--foreground)';
    document.body.append(probe);
    const rgb = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number);
    probe.remove();
    if (getComputedStyle(document.documentElement).getPropertyValue('--foreground').trim() && rgb) chosen = rgb[0] + rgb[1] + rgb[2] > 380 ? 'dark' : 'light';
  }
  const setTheme = () => {
    const theme = chosen ?? (system.matches ? 'dark' : 'light');
    page.dataset.theme = theme;
    const other = theme === 'dark' ? 'light' : 'dark';
    for (const img of page.querySelectorAll('img[data-shot]')) {
      const src = E.shots[img.dataset.shot]?.[img.closest('.inverse') ? other : theme];
      if (src && img.getAttribute('src') !== src) img.src = src;
    }
    if (!vp) document.documentElement.style.background = getComputedStyle(page).getPropertyValue('--bg');
    for (const b of document.querySelectorAll('[data-set-theme]')) b.setAttribute('aria-pressed', String(b.dataset.setTheme === theme));
    page.dispatchEvent(new CustomEvent('theme', { detail: theme }));
  };
  system.addEventListener('change', setTheme);

  /** Scrolls to a part of the page, below the bar. */
  const goTo = (target) => {
    const top = scrollTop() + (target.getBoundingClientRect().top - (vp ? vp.getBoundingClientRect().top : 0)) / zoom() - 84;
    (vp ?? window).scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' });
  };
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-theme-toggle],[data-set-theme]');
    if (t) {
      chosen = t.dataset.setTheme ?? (page.dataset.theme === 'dark' ? 'light' : 'dark');
      setTheme();
    }
    const a = e.target.closest('a[href^="#"]');
    if (a) {
      // A link to a part of the page scrolls there, below the bar.
      e.preventDefault();
      const target = document.getElementById(a.getAttribute('href').slice(1));
      if (target) goTo(target);
    }
  });

  // ---------- the eye ----------
  const eyes = [];
  const mountEye = (svg) => {
    const art = svg.dataset.eye === '16' ? E.eye16 : E.eye32;
    svg.setAttribute('viewBox', `0 0 ${art.size} ${art.size}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    let closure = svg.hasAttribute('data-shut') ? 1 : 0;
    let target = closure;
    let drawn = -1;
    let raf = 0;
    const draw = () => {
      const lid = Math.round((closure * art.size) / 2);
      if (lid === drawn) return;
      drawn = lid;
      svg.innerHTML = eyeRuns(art, closure).map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="1" fill="${r.color}"/>`).join('');
    };
    const move = (to, ms, then) => {
      const from = closure;
      const start = performance.now();
      cancelAnimationFrame(raf);
      const tick = (now) => {
        const k = reduce ? 1 : Math.min(1, (now - start) / ms);
        closure = from + (to - from) * k;
        draw();
        if (k < 1) raf = requestAnimationFrame(tick);
        else then?.();
      };
      raf = requestAnimationFrame(tick);
    };
    const eye = {
      svg,
      /** Shuts or opens the lids, at the blink's own speeds. */
      set(shut) {
        target = shut ? 1 : 0;
        move(target, shut ? BLINK.close : BLINK.open);
      },
      /** Puts the lids at one place: a scroll or a proof moves them. */
      at(c) {
        cancelAnimationFrame(raf);
        target = c >= 1 ? 1 : 0;
        closure = Math.min(1, Math.max(0, c));
        draw();
      },
      blink() {
        if (target === 0 && closure === 0 && !reduce) move(1, BLINK.close, () => setTimeout(() => target === 0 && move(0, BLINK.open), BLINK.hold));
      },
      get shut() {
        return target === 1;
      },
    };
    draw();
    eyes.push(eye);
    svg.eye = eye;
    return eye;
  };
  for (const svg of page.querySelectorAll('svg.eye')) mountEye(svg);
  setInterval(() => eyes.forEach((eye) => eye.svg.dataset.still === undefined && eye.blink()), BLINK.every);

  // ---------- amounts: hidden as dots, and counted up at their first show ----------
  const money = (value) => {
    const [whole, cents] = value.toFixed(2).split('.');
    return `$${Number(whole).toLocaleString('en-US').replace(/,/g, '<span class="pt">,</span>')}<span class="cents"><span class="pt">.</span>${cents}</span>`;
  };
  const showMoney = (el) => {
    el.innerHTML = page.dataset.hidden === '1' ? `<span class="mdots" aria-label="Hidden">${'<i></i>'.repeat(6)}</span>` : money(Number(el.dataset.money));
  };
  const countUp = (el, ms = 1300) => {
    const to = Number(el.dataset.money);
    const start = performance.now();
    const tick = (now) => {
      if (page.dataset.hidden === '1') return;
      const k = reduce ? 1 : Math.min(1, (now - start) / ms);
      el.innerHTML = money(to * (1 - (1 - k) ** 4));
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  const setHidden = (hidden) => {
    page.dataset.hidden = hidden ? '1' : '0';
    for (const eye of eyes) if (eye.svg.dataset.follow !== undefined) eye.set(hidden);
    for (const el of page.querySelectorAll('[data-money]')) showMoney(el);
    for (const b of page.querySelectorAll('[data-eye-toggle]')) {
      b.setAttribute('aria-pressed', String(hidden));
      b.setAttribute('aria-label', hidden ? 'Show the balances' : 'Hide the balances');
    }
    page.dispatchEvent(new CustomEvent('hidden', { detail: hidden }));
  };
  page.addEventListener('click', (e) => e.target.closest('[data-eye-toggle]') && setHidden(page.dataset.hidden !== '1'));
  for (const el of page.querySelectorAll('[data-money]')) showMoney(el);

  // ---------- parts that come in when they are in view ----------
  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('in');
        seen.unobserve(entry.target);
        entry.target.dispatchEvent(new CustomEvent('seen'));
      }
    },
    { root: vp, rootMargin: '0px 0px -10% 0px', threshold: 0.06 },
  );
  for (const el of page.querySelectorAll('.rv,[data-seen]')) seen.observe(el);

  // ---------- parts that a scroll moves: each gets --p, from 0 to 1 ----------
  // "through": from the part's top at the bottom of the view to its bottom at the top.
  // "pin": for a tall track with a part that stays: from the track's top at the top to its bottom at the bottom.
  // "exit": from the part's top at the top of the view to its bottom there.
  const scrubs = [...page.querySelectorAll('[data-scrub]')].map((el) => ({ el, fns: [] }));
  let queued = false;
  const scrub = () => {
    queued = false;
    const z = zoom();
    const vh = viewHeight();
    const top0 = vp ? vp.getBoundingClientRect().top : 0;
    page.classList.toggle('scrolled', scrollTop() > 12);
    for (const { el, fns } of scrubs) {
      const box = el.getBoundingClientRect();
      const top = (box.top - top0) / z;
      const height = box.height / z;
      const mode = el.dataset.scrub;
      const raw = mode === 'pin' ? -top / Math.max(1, height - vh) : mode === 'exit' ? -top / height : (vh - top) / (vh + height);
      const p = reduce ? (mode === 'exit' ? 0 : 1) : Math.min(1, Math.max(0, raw));
      el.style.setProperty('--p', p.toFixed(4));
      for (const fn of fns) fn(p);
    }
  };
  const queue = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(scrub);
    }
  };
  const fitView = () => {
    page.style.setProperty('--vh', `${viewHeight()}px`);
    queue();
  };
  (vp ?? window).addEventListener('scroll', queue, { passive: true });
  addEventListener('resize', fitView);

  // ---------- a line of screens that has no end ----------
  // A line (`.mq`) moves by the width of one set (`--set` in its keyframes), then it starts again. So it must
  // be wider than the page by one set or more: if not, its end shows. Each line gets the copies that it needs.
  const lines = [...page.querySelectorAll('.mq')].map((line) => ({ line, set: [...line.children] }));
  const fill = () => {
    for (const { line, set } of lines) {
      const one = (line.offsetWidth + parseFloat(getComputedStyle(line).columnGap)) / (line.children.length / set.length);
      line.style.setProperty('--set', `${one}px`);
      for (let width = line.offsetWidth; width < page.clientWidth + one; width += one) for (const el of set) line.append(el.cloneNode(true));
    }
  };
  // The page has a new width when the window has one, and when the frame changes from desktop to phone.
  if (lines.length) new ResizeObserver(fill).observe(page);

  // ---------- the frame of the second form: the page at a desktop or a phone width, made to fit ----------
  if (vp) {
    const thread = document.querySelector('.thread');
    const win = thread.querySelector('.win');
    let last = 0;
    const fit = () => {
      const phone = thread.dataset.mode === 'phone';
      const width = phone ? 390 : 1200;
      const height = phone ? 780 : 900;
      const z = Math.min(1, win.clientWidth / width);
      Object.assign(vp.style, { width: `${width}px`, height: `${height}px`, transform: `scale(${z})`, marginLeft: `${Math.max(0, (win.clientWidth - width * z) / 2)}px` });
      win.style.height = `${Math.ceil(height * z)}px`;
      for (const b of thread.querySelectorAll('button[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === thread.dataset.mode));
      fitView();
    };
    thread.addEventListener('click', (e) => {
      if (e.target.closest('[data-replay]')) return first.again();
      const b = e.target.closest('button[data-mode]');
      if (!b) return;
      thread.dataset.mode = b.dataset.mode;
      fit();
    });
    new ResizeObserver(() => {
      if (win.clientWidth === last) return;
      // A narrow place shows the phone width first.
      if (!last && win.clientWidth < 560) thread.dataset.mode = 'phone';
      last = win.clientWidth;
      fit();
    }).observe(win);
  }

  const first = { again() {} };
  window.Ender = {
    page,
    vp,
    reduce,
    eyes,
    setHidden,
    countUp,
    goTo,
    /** Calls `fn` with the progress of a part that has `data-scrub`, at each scroll. */
    onScrub(el, fn) {
      scrubs.find((s) => s.el === el)?.fns.push(fn);
      queue();
    },
    /** Starts the page's first show, when the fonts are there. `reset` puts the page back before it, for a second show. */
    ready(fn, reset) {
      first.again = () => {
        (vp ?? window).scrollTo({ top: 0, behavior: 'auto' });
        page.classList.remove('go');
        reset?.();
        setTimeout(fn, 260);
      };
      (document.fonts?.ready ?? Promise.resolve()).then(() => requestAnimationFrame(fn));
    },
    /** Shows the page's first show again. */
    again: () => first.again(),
  };
  setTheme();
  fitView();
})();
