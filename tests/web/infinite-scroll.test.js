import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const APP_URL = pathToFileURL(path.resolve('public/app.js')).href;
let importSeq = 0;

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeKit(id) {
  return { id, title: `Kit ${id}`, grade: 'HG', scale: '1/144', price_state: 'unknown' };
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

/**
 * Lightweight in-memory DOM + IntersectionObserver + fetch harness
 * sufficient to load and exercise the real `public/app.js`.
 */
async function bootApp({
  view = 'catalogue',
  initialCount = 2,
  total = 6,
  withObserver = true,
  navigationType = 'navigate',
  savedPos = null,
  fetchImpl,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const observers = [];
  const scrollCalls = [];
  const replaceStateCalls = [];
  const focusCalls = [];
  const storage = new Map();
  if (savedPos) storage.set('pos:/', JSON.stringify(savedPos));

  class FakeEl {
    constructor(tag = 'div', attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.dataset = {};
      this.children = [];
      this.hidden = false;
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.style = {
        _props: new Map(),
        setProperty(k, v) {
          this._props.set(k, String(v));
        },
        getPropertyValue(k) {
          return this._props.get(k) || '';
        },
        removeProperty(k) {
          this._props.delete(k);
        },
      };
      this.classList = {
        _set: new Set(),
        contains: (c) => this.classList._set.has(c),
        add: (c) => this.classList._set.add(c),
        remove: (c) => this.classList._set.delete(c),
        toggle: (c) => (this.classList._set.has(c) ? (this.classList._set.delete(c), false) : (this.classList._set.add(c), true)),
      };
      this._listeners = new Map();
    }
    get firstChild() {
      return this.children[0] || null;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    focus() {
      focusCalls.push(this);
    }
    contains(el) {
      return el === this;
    }
    closest(sel) {
      if (this._matches?.(sel)) return this;
      return null;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  function makeGrid(count) {
    const grid = new FakeEl('div');
    grid.children = Array.from({ length: count }, (_, i) => {
      const card = new FakeEl('article');
      card.dataset.kit = String(i + 1);
      return card;
    });
    grid.insertAdjacentHTML = (_pos, html) => {
      const matches = html.match(/<article class="card"/g) || [];
      for (const _ of matches) {
        const card = new FakeEl('article');
        const btn = new FakeEl('button');
        btn._card = card;
        card.querySelector = (sel) => (sel === 'button' ? btn : null);
        grid.children.push(card);
      }
    };
    return grid;
  }

  function makeMore(shown, tot) {
    const more = new FakeEl('p');
    more.hidden = shown >= tot;
    const span = new FakeEl('span');
    span.textContent = `${shown} sur ${tot}`;
    const btn = new FakeEl('button');
    btn._matches = (sel) => sel === '[data-act=more]';
    more._span = span;
    more._btn = btn;
    more.contains = (el) => el === more || el === btn;
    more.querySelector = (sel) => (sel === 'span' ? span : sel === 'button' ? btn : null);
    return more;
  }

  let gridEl = makeGrid(initialCount);
  let moreEl = makeMore(initialCount, total);

  const resultsEl = new FakeEl('div');
  resultsEl.querySelector = (sel) => {
    if (sel === '.grid') return gridEl;
    if (sel === '.more') return moreEl;
    if (sel === '.more span') return moreEl?._span || null;
    return null;
  };
  Object.defineProperty(resultsEl, 'innerHTML', {
    get() {
      return this._html || '';
    },
    set(html) {
      this._html = html;
      const cards = (html.match(/<article class="card"/g) || []).length;
      const hasMore = html.includes('class="more"');
      if (cards > 0 || hasMore) {
        gridEl = makeGrid(cards);
        const hidden = /<p class="more"[^>]*hidden/.test(html);
        const m = html.match(/<span>(\d+) sur (\d+)<\/span>/);
        moreEl = makeMore(cards, m ? Number(m[2]) : cards);
        moreEl.hidden = hidden;
      } else {
        gridEl = null;
        moreEl = null;
      }
    },
  });

  const bootEl = new FakeEl('script');
  bootEl.textContent = JSON.stringify({
    kits: Array.from({ length: initialCount }, (_, i) => makeKit(i + 1)),
    owned: {},
    places: [],
    copies: [],
    copyTotal: 0,
  });

  const toastEl = new FakeEl('div');
  const syncEl = new FakeEl('p');
  const stripeEl = new FakeEl('div');
  stripeEl.hidden = true;
  const countEl = new FakeEl('span');
  const chipsEl = new FakeEl('div');
  const priceErrEl = new FakeEl('p');
  const fileEl = new FakeEl('input');
  const editorEl = new FakeEl('dialog');
  const edFormEl = new FakeEl('form');
  const mainEl = new FakeEl('main');
  const nKitsEl = new FakeEl('span');

  const formEl = new FakeEl('form');
  formEl._matches = (sel) => sel === '#filters';
  formEl.elements = {
    price_min: new FakeEl('input'),
    price_max: new FakeEl('input'),
    grade: new FakeEl('input'),
    scale: new FakeEl('input'),
    franchise: new FakeEl('select'),
    series: new FakeEl('select'),
    uncertain: new FakeEl('input'),
    new: new FakeEl('input'),
    removed: new FakeEl('input'),
    q: new FakeEl('input'),
  };

  const bySelector = {
    '#boot': bootEl,
    '#toast': toastEl,
    '#sync-status': syncEl,
    '#stripe': stripeEl,
    '#results': resultsEl,
    '#count': countEl,
    '#active-chips': chipsEl,
    '#price-err': priceErrEl,
    '#file': fileEl,
    '#editor': editorEl,
    '#ed-form': edFormEl,
    '#main': mainEl,
    '#n-kits': nKitsEl,
    '#filters': formEl,
    '#lightbox': null,
  };

  const fakeDocument = {
    body: { dataset: { view } },
    documentElement: new FakeEl('html'),
    activeElement: null,
    referrer: '',
    createElement: (tag) => new FakeEl(tag),
    querySelector(sel) {
      if (sel === '#results .more') return moreEl;
      if (sel === '.grid') return gridEl;
      if (sel in bySelector) return bySelector[sel];
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  class MockIntersectionObserver {
    constructor(cb, options) {
      this.cb = cb;
      this.options = options;
      this.observed = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.observed.add(target);
    }
    unobserve(target) {
      this.observed.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
    trigger(isIntersecting) {
      if (this.disconnected || !this.observed.size) return;
      const [target] = this.observed;
      this.cb([{ isIntersecting, target }], this);
    }
  }

  class MockFormData {
    constructor(f) {
      this._entries = [];
      if (f?.elements?.q?.value) this._entries.push(['q', f.elements.q.value]);
      if (f?.elements?.grade?.value) this._entries.push(['grade', f.elements.grade.value]);
    }
    [Symbol.iterator]() {
      return this._entries[Symbol.iterator]();
    }
  }

  const savedGlobals = {
    document: globalThis.document,
    location: globalThis.location,
    history: globalThis.history,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    performance: globalThis.performance,
    scrollY: globalThis.scrollY,
    scrollTo: globalThis.scrollTo,
    matchMedia: globalThis.matchMedia,
    getComputedStyle: globalThis.getComputedStyle,
    addEventListener: globalThis.addEventListener,
    FormData: globalThis.FormData,
    fetch: globalThis.fetch,
    IntersectionObserver: globalThis.IntersectionObserver,
  };
  const hadObserver = 'IntersectionObserver' in globalThis;

  Object.assign(globalThis, {
    document: fakeDocument,
    location: { pathname: '/', search: '', origin: 'http://localhost:3000' },
    history: {
      length: 1,
      scrollRestoration: 'auto',
      replaceState: (...args) => replaceStateCalls.push(args),
      back: () => {},
    },
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    performance: { getEntriesByType: () => [{ type: navigationType }] },
    scrollY: 0,
    scrollTo: (x, y) => scrollCalls.push([x, y]),
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ gridTemplateColumns: '1fr 1fr 1fr 1fr' }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    FormData: MockFormData,
    fetch: fetchImpl || (async () => jsonResponse({ kits: [], total: 0 })),
  });

  if (withObserver) globalThis.IntersectionObserver = MockIntersectionObserver;
  else delete globalThis.IntersectionObserver;

  await import(`${APP_URL}?test=${++importSeq}`);

  const dispatchDoc = (type, target, extra = {}) => {
    const event = { target, preventDefault() {}, ...extra };
    for (const fn of docListeners.get(type) || []) fn(event);
  };

  return {
    observers,
    activeObserver: () => observers.findLast((o) => !o.disconnected) || null,
    getGrid: () => gridEl,
    getMore: () => moreEl,
    resultsEl,
    toastEl,
    formEl,
    scrollCalls,
    focusCalls,
    setActiveElement: (el) => {
      fakeDocument.activeElement = el;
    },
    clickMore: () => dispatchDoc('click', moreEl._btn),
    submitFilters: () => dispatchDoc('submit', formEl),
    cleanup() {
      for (const [k, v] of Object.entries(savedGlobals)) {
        if (k === 'IntersectionObserver' && !hadObserver) delete globalThis.IntersectionObserver;
        else globalThis[k] = v;
      }
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test('initialise IntersectionObserver avec rootMargin 400px 0px sur .more en vue catalogue', async () => {
  const ctx = await bootApp({ view: 'catalogue', initialCount: 2, total: 6 });
  try {
    assert.equal(ctx.observers.length, 1);
    assert.deepEqual(ctx.observers[0].options, { rootMargin: '400px 0px' });
    assert.equal(ctx.observers[0].observed.has(ctx.getMore()), true);
  } finally {
    ctx.cleanup();
  }
});

test('ne crée pas d’observer hors catalogue ou quand .more est déjà masqué', async () => {
  const col = await bootApp({ view: 'collection', initialCount: 2, total: 6 });
  try {
    assert.equal(col.observers.length, 0);
  } finally {
    col.cleanup();
  }

  const end = await bootApp({ view: 'catalogue', initialCount: 6, total: 6 });
  try {
    assert.equal(end.observers.length, 0);
  } finally {
    end.cleanup();
  }
});

test('déclenche le chargement automatique à l’intersection, bloque les doublons et déconnecte en fin de liste', async () => {
  const calls = [];
  const d1 = makeDeferred();
  const d2 = makeDeferred();

  const ctx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 6,
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) return d1.promise;
      return d2.promise;
    },
  });

  try {
    // Non-intersecting entry must not fetch.
    ctx.activeObserver().trigger(false);
    assert.equal(calls.length, 0);

    // First intersection starts page 2.
    ctx.activeObserver().trigger(true);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /offset=2/);
    assert.equal(ctx.resultsEl.getAttribute('aria-busy'), 'true');

    // Duplicate intersection and manual click while in flight are ignored.
    ctx.activeObserver().trigger(true);
    ctx.clickMore();
    assert.equal(calls.length, 1);

    // Resolve page 2 (4/6): cards appended, observer re-armed.
    d1.resolve(jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 6 }));
    await flush();
    assert.equal(ctx.getGrid().children.length, 4);
    assert.equal(ctx.getMore().hidden, false);
    assert.equal(ctx.getMore()._span.textContent, '4 sur 6');
    assert.ok(ctx.activeObserver(), 'observer re-armed while more items remain');

    // Second intersection loads final page (6/6): .more hidden & observer disconnected.
    ctx.activeObserver().trigger(true);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /offset=4/);
    d2.resolve(jsonResponse({ kits: [makeKit(5), makeKit(6)], total: 6 }));
    await flush();
    assert.equal(ctx.getGrid().children.length, 6);
    assert.equal(ctx.getMore().hidden, true);
    assert.equal(ctx.activeObserver(), null, 'observer disconnected at end of list');
  } finally {
    ctx.cleanup();
  }
});

test('changement de filtre réinitialise le verrou, ignore la réponse périmée et réarme l’observer', async () => {
  const calls = [];
  const staleAppend = makeDeferred();
  const freshFilter = makeDeferred();

  const ctx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 6,
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) return staleAppend.promise;
      return freshFilter.promise;
    },
  });

  try {
    // Start an infinite-scroll append.
    ctx.activeObserver().trigger(true);
    assert.equal(calls.length, 1);

    // User changes filter while append is still in flight.
    ctx.formEl.elements.grade.value = 'MG';
    ctx.submitFilters();
    assert.equal(calls.length, 2);
    assert.match(calls[1], /grade=MG/);
    assert.match(calls[1], /offset=0/);

    // Fresh filter resolves with 2 of 4 results.
    freshFilter.resolve(jsonResponse({ kits: [makeKit(10), makeKit(11)], total: 4 }));
    await flush();
    assert.equal(ctx.getGrid().children.length, 2);
    assert.equal(ctx.getMore().hidden, false);
    assert.ok(ctx.activeObserver(), 'observer re-armed on new #results');

    // Stale append resolves afterwards: must be discarded without mutating grid.
    staleAppend.resolve(jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 6 }));
    await flush();
    assert.equal(ctx.getGrid().children.length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('erreur réseau : toast affiché, cartes conservées, observer déconnecté (pas de boucle) et clic manuel opérationnel', async () => {
  let attempt = 0;
  const ctx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 6,
    fetchImpl: async () => {
      attempt++;
      if (attempt === 1) throw new TypeError('network down');
      return jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 6 });
    },
  });

  try {
    ctx.activeObserver().trigger(true);
    await flush();

    assert.equal(attempt, 1);
    assert.equal(ctx.getGrid().children.length, 2, 'existing cards stay intact');
    assert.equal(ctx.getMore().hidden, false, '.more stays visible as fallback');
    assert.match(ctx.toastEl.children[0]?.textContent || '', /Chargement impossible : serveur injoignable/);
    assert.equal(ctx.activeObserver(), null, 'observer disconnected to prevent infinite retry loop');

    // Manual fallback click retries and re-arms observer on success.
    ctx.clickMore();
    await flush();
    assert.equal(attempt, 2);
    assert.equal(ctx.getGrid().children.length, 4);
    assert.ok(ctx.activeObserver(), 'observer re-armed after successful manual retry');
  } finally {
    ctx.cleanup();
  }
});

test('dégradation gracieuse sans IntersectionObserver : le bouton manuel reste fonctionnel', async () => {
  const calls = [];
  const ctx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 4,
    withObserver: false,
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 4 });
    },
  });

  try {
    assert.equal(ctx.observers.length, 0);
    ctx.clickMore();
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(ctx.getGrid().children.length, 4);
    assert.equal(ctx.getMore().hidden, true);
  } finally {
    ctx.cleanup();
  }
});

test('compatibilité position.js : attend la fin de restauration back_forward avant d’observer .more', async () => {
  const restoreDeferred = makeDeferred();
  const calls = [];
  const ctx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 10,
    navigationType: 'back_forward',
    savedPos: { loaded: 4, scrollY: 420 },
    fetchImpl: async (url) => {
      calls.push(url);
      return restoreDeferred.promise;
    },
  });

  try {
    // While restoring, no observer should trigger extra appends.
    assert.equal(calls.length, 1);
    assert.match(calls[0], /limit=2&offset=2/);

    restoreDeferred.resolve(jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 10 }));
    await flush();

    assert.equal(ctx.getGrid().children.length, 4);
    assert.deepEqual(ctx.scrollCalls.at(-1), [0, 420]);
    assert.ok(ctx.activeObserver(), 'observer armed after position restore completes');
  } finally {
    ctx.cleanup();
  }
});

test('ne vole pas le focus à la dernière page via IntersectionObserver mais le déplace si le focus est dans .more', async () => {
  // 1. Automatic intersection on the last page must not call .focus()
  const autoCtx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 4,
    fetchImpl: async () => jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 4 }),
  });

  try {
    autoCtx.setActiveElement(null);
    autoCtx.activeObserver().trigger(true);
    await flush();

    assert.equal(autoCtx.getGrid().children.length, 4);
    assert.equal(autoCtx.getMore().hidden, true);
    assert.equal(autoCtx.focusCalls.length, 0, 'auto-append on last page must not steal focus');
  } finally {
    autoCtx.cleanup();
  }

  // 2. Activating .more when focus is inside .more transfers focus to the first newly appended card
  const manualCtx = await bootApp({
    view: 'catalogue',
    initialCount: 2,
    total: 4,
    withObserver: false,
    fetchImpl: async () => jsonResponse({ kits: [makeKit(3), makeKit(4)], total: 4 }),
  });

  try {
    manualCtx.setActiveElement(manualCtx.getMore()._btn);
    manualCtx.clickMore();
    await flush();

    assert.equal(manualCtx.getGrid().children.length, 4);
    assert.equal(manualCtx.getMore().hidden, true);
    assert.equal(manualCtx.focusCalls.length, 1, 'manual .more activation with focus inside .more moves focus');
    assert.equal(manualCtx.focusCalls[0]._card, manualCtx.getGrid().children[2]);
  } finally {
    manualCtx.cleanup();
  }
});
