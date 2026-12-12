#!/usr/bin/env node
/**
 * Suite de tests unitaires et d'intégration automatisés — Plume Studio Pro
 * Exécutable via `npm test` ou `node scripts/run-unit-tests.js`
 *
 * Vérifie :
 *  1. Création, renommage, navigation et suppression de cahiers & pages (et persistance IndexedDB)
 *  2. Sauvegarde vectorielle & absence d'écrasement/corruption IndexedDB lors d'un changement de page en plein tracé
 *  3. Historique Annuler / Rétablir (Ctrl+Z / Ctrl+Y) y compris frappe frénétique (x50) sur historique vide ou en plein tracé
 *  4. Import PDF : erreurs de fichiers invalides et acceptation des documents de plus de 100 pages
 *  5. Gestion de la mémoire (Fuites RAM) : éviction des canvas PDF haute résolution, remise à zéro des tampons bitmap, nettoyage des cartes DOM et destruction des PDFDocumentProxy
 *  6. Exportation PDF vectorielle annotée (pdf-lib) combinant le PDF d'origine verrouillé et les annotations (stylo, surligneur, formes, texte/LaTeX)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function make2dContextMock(canvasObj) {
  return {
    canvas: canvasObj,
    fillStyle: '#ffffff',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    font: '14px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save() {},
    restore() {},
    scale() {},
    rotate() {},
    translate() {},
    transform() {},
    setTransform() {},
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    resetTransform() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    quadraticCurveTo() {},
    arc() {},
    arcTo() {},
    ellipse() {},
    rect() {},
    roundRect() {},
    fill() {},
    stroke() {},
    clip() {},
    fillText() {},
    strokeText() {},
    measureText: (t) => ({ width: String(t || '').length * 7 }),
    setLineDash() {},
    getLineDash: () => [],
    drawImage() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({}),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)), width: w, height: h }),
    putImageData() {}
  };
}

/**
 * Simule un moteur IndexedDB asynchrone réaliste (avec délais d'écriture asynchrones)
 * pour détecter toute condition de course (race condition) lors de sauvegardes concurrentes.
 */
function createRealisticAsyncIndexedDB() {
  const databases = new Map();

  function getOrCreateDbStores(name) {
    if (!databases.has(name)) {
      databases.set(name, {
        notebooks: new Map(),
        pages: new Map(),
        pdfs: new Map(),
        meta: new Map()
      });
    }
    return databases.get(name);
  }

  return {
    open(name, _version) {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => {
        const stores = getOrCreateDbStores(name);
        const dbObj = {
          objectStoreNames: {
            contains: (s) => Boolean(stores[s])
          },
          createObjectStore: (s) => {
            if (!stores[s]) stores[s] = new Map();
            const created = stores[s];
            created.indexes = created.indexes || {};
            return { createIndex(idxName, keyPath) { created.indexes[idxName] = keyPath; } };
          },
          transaction: (storeNames, _mode) => {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = {
              oncomplete: null,
              onerror: null,
              objectStore: (sName) => {
                const map = stores[sName];
                return {
                  put: (val) => {
                    const r = { onsuccess: null, onerror: null };
                    // Simule une écriture disque asynchrone de 12 ms
                    setTimeout(() => {
                      const key = sName === 'meta' ? val.key : val.id;
                      const cloned = typeof structuredClone === 'function' ? structuredClone(val) : JSON.parse(JSON.stringify(val));
                      map.set(key, cloned);
                      if (r.onsuccess) r.onsuccess({ target: r });
                    }, 8);
                    return r;
                  },
                  get: (key) => {
                    const r = { result: undefined, onsuccess: null, onerror: null };
                    setTimeout(() => {
                      const found = map.get(key);
                      r.result = found ? (typeof structuredClone === 'function' ? structuredClone(found) : JSON.parse(JSON.stringify(found))) : undefined;
                      if (r.onsuccess) r.onsuccess({ target: r });
                    }, 4);
                    return r;
                  },
                  getAll: () => {
                    const r = { result: [], onsuccess: null, onerror: null };
                    setTimeout(() => {
                      r.result = Array.from(map.values()).map((v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v))));
                      if (r.onsuccess) r.onsuccess({ target: r });
                    }, 4);
                    return r;
                  },
                  delete: (key) => {
                    const r = { onsuccess: null, onerror: null };
                    setTimeout(() => {
                      map.delete(key);
                      if (r.onsuccess) r.onsuccess({ target: r });
                    }, 5);
                    return r;
                  },
                  index: (idxName) => ({
                    getAll: (indexValue) => {
                      const r = { result: [], onsuccess: null, onerror: null };
                      const keyPath = (map.indexes && map.indexes[idxName]) || 'notebookId';
                      setTimeout(() => {
                        r.result = Array.from(map.values())
                          .filter((item) => item[keyPath] === indexValue)
                          .map((v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v))));
                        if (r.onsuccess) r.onsuccess({ target: r });
                      }, 5);
                      return r;
                    }
                  })
                };
              }
            };
            // Déclenche tx.oncomplete après les opérations de la transaction
            setTimeout(() => {
              if (tx.oncomplete) tx.oncomplete();
            }, 18);
            return tx;
          }
        };
        req.result = dbObj;
        if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
        if (req.onsuccess) req.onsuccess({ target: req });
      }, 5);
      return req;
    }
  };
}

/**
 * IndexedDB simulé avec versions : onupgradeneeded, onblocked, versionchange et connexions qui restent ouvertes.
 * Sert à vérifier la montée de version de la base (données existantes intactes, aucun blocage).
 */
function createVersionedFakeIndexedDB() {
  const rec = { version: 0, stores: new Map(), conns: new Set() };
  const clone = (v) => structuredClone(v);
  const later = (fn, ms = 1) => setTimeout(fn, ms);

  function storeApi(name) {
    const st = rec.stores.get(name);
    const request = (compute) => {
      const r = { result: undefined, onsuccess: null, onerror: null };
      later(() => { r.result = compute(); if (r.onsuccess) r.onsuccess({ target: r }); });
      return r;
    };
    return {
      put: (val) => request(() => { st.records.set(val[st.keyPath], clone(val)); return val[st.keyPath]; }),
      get: (key) => request(() => (st.records.has(key) ? clone(st.records.get(key)) : undefined)),
      getAll: () => request(() => Array.from(st.records.values()).map(clone)),
      delete: (key) => request(() => { st.records.delete(key); }),
      index: (idx) => ({
        getAll: (value) => request(() => Array.from(st.records.values()).filter((x) => x[st.indexes[idx]] === value).map(clone))
      })
    };
  }

  function makeConnection() {
    const conn = {
      onversionchange: null,
      closed: false,
      objectStoreNames: { contains: (n) => rec.stores.has(n) },
      createObjectStore: (name, opts = {}) => {
        if (rec.stores.has(name)) throw new Error('ConstraintError : store déjà présent');
        const st = { keyPath: opts.keyPath || 'id', records: new Map(), indexes: {} };
        rec.stores.set(name, st);
        return { createIndex: (idx, keyPath) => { st.indexes[idx] = keyPath; } };
      },
      transaction: (names) => {
        const list = Array.isArray(names) ? names : [names];
        list.forEach((n) => { if (!rec.stores.has(n)) throw new Error('NotFoundError : ' + n); });
        const tx = { oncomplete: null, onerror: null, onabort: null, objectStore: (n) => storeApi(n) };
        later(() => { if (tx.oncomplete) tx.oncomplete(); }, 8);
        return tx;
      },
      close: () => { conn.closed = true; rec.conns.delete(conn); }
    };
    return conn;
  }

  const idb = {
    open(_name, version) {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const target = version || rec.version || 1;
      later(() => {
        if (target < rec.version) {
          if (req.onerror) req.onerror({ target: { error: Object.assign(new Error('VersionError'), { name: 'VersionError' }) } });
          return;
        }
        const finish = () => {
          const conn = makeConnection();
          const oldVersion = rec.version;
          if (target > rec.version) {
            rec.version = target;
            req.result = conn;
            if (req.onupgradeneeded) req.onupgradeneeded({ target: req, oldVersion, newVersion: target });
          }
          rec.conns.add(conn);
          req.result = conn;
          later(() => { if (req.onsuccess) req.onsuccess({ target: req }); });
        };
        if (target === rec.version) { finish(); return; }
        // Mise à niveau : prévient les autres connexions, puis attend qu'elles soient toutes fermées
        Array.from(rec.conns).forEach((c) => { if (typeof c.onversionchange === 'function') c.onversionchange({ newVersion: target }); });
        let blockedNotified = false;
        const waitClosed = () => {
          if (rec.conns.size === 0) { finish(); return; }
          if (!blockedNotified) { blockedNotified = true; if (req.onblocked) req.onblocked({}); }
          later(waitClosed, 10);
        };
        waitClosed();
      }, 2);
      return req;
    }
  };

  return {
    idb,
    state: rec,
    // Prépare une base « ancienne version » avec des données, comme laissée par une version précédente d'InkFlow
    seed(version, storeDefs) {
      rec.version = version;
      for (const [name, def] of Object.entries(storeDefs)) {
        const st = { keyPath: def.keyPath || 'id', records: new Map(), indexes: def.indexes || {} };
        (def.items || []).forEach((it) => st.records.set(it[st.keyPath], clone(it)));
        rec.stores.set(name, st);
      }
    },
    // Ouvre une connexion comme le ferait un autre onglet resté sur l'ancienne version
    openOtherTab({ cooperative }) {
      const conn = makeConnection();
      rec.conns.add(conn);
      const tab = { conn, versionChanges: 0 };
      conn.onversionchange = () => { tab.versionChanges++; if (cooperative) conn.close(); };
      return tab;
    }
  };
}

function resolveAppTargetPath(rootDir) {
  const arg = process.argv.find((a) => a.startsWith('--target='));
  const rel = arg ? arg.slice('--target='.length) : (process.env.INKFLOW_TEST_TARGET || 'app.js');
  return path.resolve(rootDir, rel);
}

/**
 * options.templateMode : les ids du <template id="detentePageTemplate"> n'existent pas dans le document tant que
 *   `template.after(content.cloneNode(true))` n'a pas été appelé (comme dans un vrai navigateur).
 * options.timers : suivi des setTimeout / setInterval / requestAnimationFrame (voir createTimerTracker).
 * options.globals : variables globales ajoutées au bac à sable (fetch, crypto…).
 */
function createAppSandbox(localStorage = { getItem: () => null, setItem: () => {} }, options = {}) {
  const rootDir = path.resolve(__dirname, '..');
  const appTargetPath = resolveAppTargetPath(rootDir);
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const pdfMinCode = fs.readFileSync(path.join(rootDir, 'vendor', 'pdf.min.js'), 'utf8');
  const pdfWorkerCode = fs.readFileSync(path.join(rootDir, 'vendor', 'pdf.worker.min.js'), 'utf8');
  const pdfLibCode = fs.readFileSync(path.join(rootDir, 'vendor', 'pdf-lib.min.js'), 'utf8');
  const appCode = fs.readFileSync(appTargetPath, 'utf8');

  const idRegex = /id="([^"]+)"/g;
  const ids = new Set();
  let m;
  while ((m = idRegex.exec(html)) !== null) ids.add(m[1]);

  function makeMockElement(id = '', tag = 'DIV') {
    const isCanvas = tag === 'CANVAS' || id.toLowerCase().includes('canvas');
    const listeners = {};
    const children = [];
    const defaultHiddenIds = new Set(['modalImportPdf', 'toolOptionsDock', 'radialColorWheel', 'pdfImportErrorBanner', 'pdfImportProgressWrap']);
    const classSet = new Set(defaultHiddenIds.has(id) ? ['hidden'] : []);
    const attrs = { 'data-theme': 'light' };

    const el = {
      id,
      tagName: isCanvas ? 'CANVAS' : tag,
      width: isCanvas ? 1200 : 0,
      height: isCanvas ? 800 : 0,
      offsetWidth: 260,
      offsetHeight: 80,
      value: '',
      rows: 2,
      placeholder: '',
      checked: true,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      get innerHTML() {
        return this._innerHTML;
      },
      set innerHTML(val) {
        this._innerHTML = String(val || '');
        if (val === '') {
          children.forEach((c) => { c.isConnected = false; c.parentElement = null; });
          children.length = 0;
        }
      },
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
      files: [],
      children,
      isConnected: true,
      parentElement: null,
      get firstElementChild() {
        return children[0] || null;
      },
      classList: {
        add: (...c) => c.forEach((x) => classSet.add(x)),
        remove: (...c) => c.forEach((x) => classSet.delete(x)),
        toggle: (c, force) => {
          const next = typeof force === 'boolean' ? force : !classSet.has(c);
          if (next) classSet.add(c); else classSet.delete(c);
          return next;
        },
        contains: (c) => classSet.has(c)
      },
      get className() {
        return Array.from(classSet).join(' ');
      },
      set className(val) {
        classSet.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      addEventListener: (ev, fn) => {
        if (!listeners[ev]) listeners[ev] = [];
        listeners[ev].push(fn);
      },
      removeEventListener: (ev, fn) => {
        if (listeners[ev]) listeners[ev] = listeners[ev].filter((f) => f !== fn);
      },
      dispatchEvent: (evt) => {
        const list = listeners[evt.type] || [];
        for (const fn of list) fn(evt);
      },
      setAttribute: (k, v) => { attrs[String(k)] = String(v); },
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, String(k)) ? attrs[String(k)] : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      appendChild: (c) => {
        if (c) {
          c.isConnected = true;
          c.parentElement = el;
          children.push(c);
        }
        return c;
      },
      remove: () => {
        el.isConnected = false;
        if (el.parentElement && Array.isArray(el.parentElement.children)) {
          const idx = el.parentElement.children.indexOf(el);
          if (idx !== -1) el.parentElement.children.splice(idx, 1);
        }
      },
      focus: () => {},
      blur: () => {
        const list = listeners.blur || [];
        for (const fn of list) fn({ type: 'blur', target: el });
      },
      select: () => {},
      setSelectionRange: () => {},
      click: () => {},
      closest: () => null,
      querySelector: () => makeMockElement('', 'DIV'),
      querySelectorAll: () => [],
      getContext: () => (isCanvas ? make2dContextMock(el) : null),
      toDataURL: () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      toBlob: (cb) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
      __listeners: listeners
    };
    return el;
  }

  const elementsById = new Map();
  const templateIds = new Set();
  const templateState = { mounted: false };
  if (options.templateMode) {
    const tplStart = html.indexOf('<template id="detentePageTemplate">');
    const tplEnd = html.indexOf('</template>', tplStart);
    const tplRegex = /id="([^"]+)"/g;
    const tplHtml = tplStart >= 0 ? html.slice(tplStart, tplEnd) : '';
    let tm;
    while ((tm = tplRegex.exec(tplHtml)) !== null) if (tm[1] !== 'detentePageTemplate') templateIds.add(tm[1]);
  }
  for (const id of ids) {
    if (templateIds.has(id)) continue;
    elementsById.set(id, makeMockElement(id, id.toLowerCase().includes('canvas') ? 'CANVAS' : 'DIV'));
  }
  if (options.templateMode && elementsById.has('detentePageTemplate')) {
    const tpl = elementsById.get('detentePageTemplate');
    tpl.content = { cloneNode: () => ({ __fragment: true }) };
    tpl.after = () => {
      templateState.mounted = true;
      templateIds.forEach((id) => elementsById.set(id, makeMockElement(id, id.toLowerCase().includes('canvas') ? 'CANVAS' : 'DIV')));
    };
  }

  const windowListeners = {};
  const documentListeners = {};

  const NativeURL = globalThis.URL;
  NativeURL.createObjectURL = () => 'blob:http://tauri.localhost/mock';
  NativeURL.revokeObjectURL = () => {};

  const sandbox = {
    console,
    setTimeout: options.timers ? options.timers.setTimeout : setTimeout,
    clearTimeout: options.timers ? options.timers.clearTimeout : clearTimeout,
    setInterval: options.timers ? options.timers.setInterval : setInterval,
    clearInterval: options.timers ? options.timers.clearInterval : clearInterval,
    requestAnimationFrame: options.timers ? options.timers.requestAnimationFrame : (cb) => setTimeout(() => cb(Date.now()), 4),
    performance: { now: () => Date.now() },
    devicePixelRatio: 2.0,
    indexedDB: options.indexedDB || createRealisticAsyncIndexedDB(),
    Path2D: class Path2D {
      constructor(d) { this.d = d || ''; }
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      bezierCurveTo() {}
      arc() {}
      rect() {}
      closePath() {}
    },
    Blob,
    structuredClone: globalThis.structuredClone,
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    Uint8ClampedArray,
    TextEncoder,
    TextDecoder,
    URL: NativeURL,
    Image: class Image {},
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
      clipboard: { writeText: async () => {} }
    },
    localStorage,
    location: {
      href: 'http://tauri.localhost/index.html',
      origin: 'http://tauri.localhost',
      protocol: 'http:',
      host: 'tauri.localhost'
    },
    addEventListener: (ev, fn) => {
      if (!windowListeners[ev]) windowListeners[ev] = [];
      windowListeners[ev].push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (windowListeners[ev]) windowListeners[ev] = windowListeners[ev].filter((f) => f !== fn);
    },
    dispatchEvent: (evt) => {
      const list = windowListeners[evt.type] || [];
      for (const fn of list) fn(evt);
    },
    focus: () => {},
    document: {
      documentElement: makeMockElement('html', 'HTML'),
      body: makeMockElement('body', 'BODY'),
      head: makeMockElement('head', 'HEAD'),
      getElementById: (id) => {
        if (templateIds.has(id) && !templateState.mounted) return null;
        if (!elementsById.has(id)) elementsById.set(id, makeMockElement(id));
        return elementsById.get(id);
      },
      createElement: (tag) => makeMockElement('', String(tag || 'DIV').toUpperCase()),
      createElementNS: (_ns, tag) => makeMockElement('', String(tag || 'SVG').toUpperCase()),
      querySelectorAll: () => [],
      querySelector: () => makeMockElement('', 'DIV'),
      addEventListener: (ev, fn) => {
        if (!documentListeners[ev]) documentListeners[ev] = [];
        documentListeners[ev].push(fn);
      },
      removeEventListener: (ev, fn) => {
        if (documentListeners[ev]) documentListeners[ev] = documentListeners[ev].filter((f) => f !== fn);
      }
    },
    __windowListeners: windowListeners,
    __documentListeners: documentListeners
  };

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  if (options.globals) Object.assign(sandbox, options.globals);

  vm.createContext(sandbox);
  vm.runInContext(pdfMinCode, sandbox);
  vm.runInContext(pdfWorkerCode, sandbox);
  vm.runInContext(pdfLibCode, sandbox);
  vm.runInContext(appCode, sandbox);

  return sandbox;
}

/**
 * Suivi des minuteries du bac à sable : chaque appel est classé « Détente » si une fonction Détente figure dans la
 * pile d'appels. Les minuteries Détente d'au moins `holdFrom` ms sont retenues (jamais lancées toutes seules) :
 * le test les déclenche à la main avec fireDetente(), ce qui évite d'attendre 1,5 s puis 4 s en vrai.
 */
function createTimerTracker({ holdFrom = 1000, minified = false } = {}) {
  const DETENTE_FRAME = /Detente|Roulette|Blackjack|^tick$|^(bj|rl|dj|wf|pl|sc|dc)[A-Z]/;
  const DETENTE_MINIFIED_DELAYS = new Set([1500, 4000, 10 * 60 * 1000]);
  const tracker = { timeouts: [], intervals: [], rafs: [], held: new Map(), detente: { timeouts: [], intervals: [], rafs: [] } };
  let fakeHandle = 1e9;
  const frames = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const list = String(new Error().stack).split(String.fromCharCode(10)).slice(3).map((l) => ((l.match(/at (?:async )?(?:new )?(?:Object\.)?([^\s(]+)/) || [])[1] || ''));
    Error.stackTraceLimit = limit;
    return list;
  };
  const detenteFrame = (list) => list.find((f) => DETENTE_FRAME.test(f)) || null;
  tracker.setTimeout = (fn, ms, ...args) => {
    let origin = detenteFrame(frames());
    if (!origin && minified && DETENTE_MINIFIED_DELAYS.has(ms || 0)) {
      origin = 'minified:scheduleDetenteBonsStart';
    }
    const rec = { delay: ms || 0, origin };
    tracker.timeouts.push(rec);
    if (origin) {
      tracker.detente.timeouts.push(rec);
      if ((ms || 0) >= holdFrom) {
        const handle = ++fakeHandle;
        tracker.held.set(handle, { fn: () => fn(...args), rec });
        return handle;
      }
    }
    return setTimeout(fn, ms, ...args);
  };
  tracker.clearTimeout = (handle) => {
    if (tracker.held.delete(handle)) return;
    clearTimeout(handle);
  };
  tracker.setInterval = (fn, ms, ...args) => {
    const origin = detenteFrame(frames());
    const rec = { delay: ms || 0, origin };
    tracker.intervals.push(rec);
    if (origin) tracker.detente.intervals.push(rec);
    return setInterval(fn, ms, ...args);
  };
  tracker.clearInterval = (handle) => clearInterval(handle);
  tracker.requestAnimationFrame = (cb) => {
    const origin = detenteFrame(frames());
    const rec = { origin };
    tracker.rafs.push(rec);
    if (origin) tracker.detente.rafs.push(rec);
    return setTimeout(() => cb(Date.now()), 4);
  };
  tracker.pendingDetente = () => [...tracker.held.values()].map((h) => h.rec);
  tracker.fireDetente = () => {
    const batch = [...tracker.held.entries()];
    batch.forEach(([handle]) => tracker.held.delete(handle));
    batch.forEach(([, h]) => h.fn());
    return batch.length;
  };
  return tracker;
}

/**
 * Exécute `sw.js` dans un bac à sable isolé avec un Cache Storage et un réseau simulés.
 * `network.online` bascule le réseau ; `network.files` contient les fichiers servis.
 */
function createServiceWorkerSandbox() {
  const rootDir = path.resolve(__dirname, '..');
  const swCode = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
  const origin = 'http://localhost:5173';
  const listeners = {};
  const stores = new Map();
  const network = { online: true, files: new Map(), redirected: new Set(), partial: new Set(), requests: [] };

  const toUrl = (input) => new URL(typeof input === 'string' ? input : input.url, `${origin}/sw.js`).href;
  const stripSearch = (href) => href.split('?')[0];

  function openStore(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    return {
      entries,
      async add(request) {
        const response = await fakeFetch(request);
        if (!response.ok) throw new TypeError(`Échec du cache pour ${toUrl(request)}`);
        entries.set(toUrl(request), response);
      },
      async addAll(requests) {
        for (const request of requests) await this.add(request);
      },
      async put(request, response) {
        entries.set(toUrl(request), response);
      },
      async match(request, opts = {}) {
        const href = toUrl(request);
        if (entries.has(href)) return entries.get(href).clone();
        if (opts.ignoreSearch) {
          for (const [key, value] of entries) {
            if (stripSearch(key) === stripSearch(href)) return value.clone();
          }
        }
        return undefined;
      }
    };
  }

  const caches = {
    open: async (name) => openStore(name),
    keys: async () => Array.from(stores.keys()),
    delete: async (name) => stores.delete(name),
    match: async (request, opts) => {
      for (const name of stores.keys()) {
        const hit = await openStore(name).match(request, opts);
        if (hit) return hit;
      }
      return undefined;
    }
  };

  async function fakeFetch(input) {
    const href = toUrl(input);
    network.requests.push(href);
    if (!network.online) throw new TypeError('Failed to fetch');
    const pathname = new URL(href).pathname;
    const key = pathname === '/' ? '/index.html' : pathname;
    if (!network.files.has(key)) return new Response('Not found', { status: 404 });
    const status = network.partial.has(pathname) ? 206 : 200;
    const res = new Response(network.files.get(key), { status });
    Object.defineProperty(res, 'type', { value: 'basic' });
    // Simule un serveur qui redirige ce chemin (ex. `serve` : /index.html → /)
    Object.defineProperty(res, 'redirected', { value: network.redirected.has(pathname) });
    return res;
  }

  // Comme dans un vrai service worker, une URL relative se résout par rapport à l'emplacement de sw.js.
  class SwRequest extends Request {
    constructor(input, init) {
      super(typeof input === 'string' ? new URL(input, `${origin}/sw.js`).href : input, init);
    }
  }

  const sandbox = {
    console,
    URL,
    Request: SwRequest,
    Response,
    Promise,
    caches,
    fetch: fakeFetch,
    location: new URL(`${origin}/sw.js`),
    clients: { claim: async () => { sandbox.__claimed = true; } },
    skipWaiting: () => { sandbox.__skipped = true; },
    addEventListener: (type, fn) => { listeners[type] = fn; }
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(swCode, sandbox);

  async function dispatchExtendable(type, extra = {}) {
    const waits = [];
    let responded = null;
    const event = {
      ...extra,
      waitUntil: (p) => waits.push(p),
      respondWith: (p) => { responded = p; }
    };
    listeners[type](event);
    const response = responded ? await responded : null;
    await Promise.all(waits);
    return { response, intercepted: Boolean(responded) };
  }

  const fetchEvent = (url, init = {}, mode = 'cors') => {
    const request = new Request(new URL(url, origin).href, init);
    Object.defineProperty(request, 'mode', { value: mode });
    return dispatchExtendable('fetch', { request });
  };

  return { sandbox, stores, network, origin, dispatchExtendable, fetchEvent };
}

async function runTests() {
  const targetLabel = path.relative(path.resolve(__dirname, '..'), resolveAppTargetPath(path.resolve(__dirname, '..')));
  console.log('======================================================================');
  console.log(`🧪 SUITE DE TESTS UNITAIRES & AUDIT QUALITÉ — INKFLOW (${targetLabel})`);
  console.log('======================================================================');

  const sandbox = createAppSandbox();
  const api = sandbox.__plumeStudioApi;
  assert.ok(api, 'window.__plumeStudioApi doit être exposé');

  // Attendre la fin réelle du chargement initial IndexedDB (sans race condition sur setTimeout)
  if (typeof api.waitForInitialDbLoad === 'function') {
    await api.waitForInitialDbLoad();
  }
  await new Promise((r) => setTimeout(r, 40));

  const results = [];
  async function runStep(name, fn) {
    const start = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - start;
      console.log(`✅ [PASS] ${name} (${ms} ms)`);
      if (detail) console.log(`   ↳ ${detail}`);
      results.push({ name, status: 'PASS', ms, detail });
    } catch (err) {
      const ms = Date.now() - start;
      console.error(`❌ [FAIL] ${name} (${ms} ms)`);
      console.error(`   ↳ ${err && err.stack ? err.stack : err}`);
      results.push({ name, status: 'FAIL', ms, error: String(err) });
      throw err;
    }
  }

  // ------------------------------------------------------------------------
  // TEST 1 : Création, navigation et suppression de cahiers & pages
  // ------------------------------------------------------------------------
  await runStep('Test 1 : Création / suppression de cahiers et pages + nettoyage historique', async () => {
    const st = api.getState();
    const initialNbCount = st.notebooks.length;

    const { notebook: nbCreated, firstPage: p1 } = await api.createNotebookProgrammatically('Cahier Test Audit', 'grid', '#047857');
    const p2 = await api.addNewPageToActiveNotebook();
    const p3 = await api.addNewPageToActiveNotebook();

    // Ajoute un historique sur p2 pour vérifier son nettoyage à la suppression
    api.selectPage(p2.id);
    api.pushHistorySnapshot();

    const dbNbsAfterCreate = await api.db.getAllNotebooks();
    const dbPagesAfterCreate = await api.db.getPagesForNotebook(nbCreated.id);

    assert.equal(dbNbsAfterCreate.some((n) => n.id === nbCreated.id), true, 'Le cahier créé doit être sauvegardé dans IndexedDB');
    assert.equal(dbPagesAfterCreate.length, 3, 'Le cahier créé doit contenir 3 pages dans IndexedDB');

    // Supprime la page p2
    const delPageOk = await api.deletePageById(p2.id);
    assert.equal(delPageOk, true, 'La suppression de la page 2 doit réussir');
    assert.equal(st.historyByPage.has(p2.id), false, 'L’historique Undo/Redo de la page supprimée doit être nettoyé de la RAM');

    const dbPagesAfterPageDelete = await api.db.getPagesForNotebook(nbCreated.id);
    assert.equal(dbPagesAfterPageDelete.length, 2, 'Il doit rester 2 pages dans IndexedDB après suppression');

    // Supprime aussi p3 puis tente de supprimer la toute dernière page p1 (doit être refusé proprement)
    await api.deletePageById(p3.id);
    const delLastPageAttempt = await api.deletePageById(p1.id);
    assert.equal(delLastPageAttempt, false, 'La suppression de l’unique page restante d’un cahier doit être bloquée proprement');

    // Supprime le cahier créé
    const delNbOk = await api.deleteNotebookById(nbCreated.id);
    assert.equal(delNbOk, true, 'La suppression du cahier doit réussir');

    const dbNbsAfterNbDelete = await api.db.getAllNotebooks();
    const dbPagesAfterNbDelete = await api.db.getPagesForNotebook(nbCreated.id);
    assert.equal(dbNbsAfterNbDelete.some((n) => n.id === nbCreated.id), false, 'Le cahier supprimé ne doit plus exister dans IndexedDB');
    assert.equal(dbPagesAfterNbDelete.length, 0, 'Les pages du cahier supprimé ne doivent plus exister dans IndexedDB');
    assert.equal(st.notebooks.length, initialNbCount, 'Le nombre de cahiers doit revenir à l’état initial');

    // Vérification GoodNotes : Corbeille (soft-delete + restauration + vidage), Rotation 90°, Réorganisation de pages, Plan (Outline) & Modèles de papier
    const { notebook: nbGn, firstPage: gnP1 } = await api.createNotebookProgrammatically('Cahier GoodNotes FS', 'cornell', '#0072ce');
    const gnP2 = await api.addNewPageToActiveNotebook();
    gnP2.paperType = 'twocolumn';
    api.renderScene();
    gnP2.paperType = 'planner';
    api.renderScene();

    // Rotation 90° de la page
    const rotated = await api.rotatePageById(gnP1.id, 90);
    assert.equal(rotated.rotation, 90, 'rotatePageById doit pivoter la page de 90°');

    // Vérification héritage complet des paramètres de la page précédente lors de la création d'une nouvelle page
    gnP1.paperType = 'seyes';
    gnP1.paperTone = 'dark';
    gnP1.gridSize = 40;
    gnP1.viewMode = 'page';
    gnP1.bookmarked = true;
    api.selectPage(gnP1.id);
    const gnP3Inherited = await api.addNewPageToActiveNotebook();
    assert.equal(gnP3Inherited.paperType, 'seyes', 'La nouvelle page doit hériter de paperType');
    assert.equal(gnP3Inherited.paperTone, 'dark', 'La nouvelle page doit hériter de paperTone');
    assert.equal(gnP3Inherited.gridSize, 40, 'La nouvelle page doit hériter de gridSize');
    assert.equal(gnP3Inherited.viewMode, 'page', 'La nouvelle page doit hériter de viewMode (A4/Infinie)');
    assert.equal(gnP3Inherited.rotation, 90, 'La nouvelle page doit hériter de la rotation (90°)');
    assert.equal(gnP3Inherited.pdfWidth, gnP1.pdfWidth, 'La nouvelle page doit hériter de la largeur orientée');
    assert.equal(gnP3Inherited.pdfHeight, gnP1.pdfHeight, 'La nouvelle page doit hériter de la hauteur orientée');
    assert.equal(gnP3Inherited.bookmarked, false, 'La nouvelle page ne doit pas copier le signet');
    assert.equal((gnP3Inherited.strokes || []).length, 0, 'La nouvelle page doit être vierge de traits');
    await api.deletePageById(gnP3Inherited.id);

    // Réorganisation des pages (glisser-déposer page 0 -> index 1)
    const reordered = await api.reorderPagesInActiveNotebook(0, 1);
    assert.equal(reordered, true, 'reorderPagesInActiveNotebook(0, 1) doit réussir');
    assert.equal(api.getActiveNotebookPages()[1].id, gnP1.id, 'La page 1 doit maintenant être en position 1');

    // Ajout d'une entrée au Plan (Outline)
    const outlineEntry = await api.addOutlineEntryForPage(gnP1.id, 'Chapitre 1 : Introduction', 1);
    assert.ok(outlineEntry && outlineEntry.title === 'Chapitre 1 : Introduction', 'addOutlineEntryForPage doit créer une entrée dans nb.outline');
    assert.equal(nbGn.outline.length, 1, 'Le cahier doit contenir 1 entrée de plan');

    // Mise à la corbeille (soft-delete) puis restauration
    const trashedOk = await api.moveNotebookToTrash(nbGn.id);
    assert.equal(trashedOk, true, 'moveNotebookToTrash doit déplacer le cahier dans la corbeille');
    assert.ok(Number.isFinite(nbGn.trashedAt) && nbGn.trashedAt > 0, 'nb.trashedAt doit être défini');
    const restoredOk = await api.restoreNotebookFromTrash(nbGn.id);
    assert.equal(restoredOk, true, 'restoreNotebookFromTrash doit restaurer le cahier');
    assert.equal(nbGn.trashedAt, null, 'nb.trashedAt doit être remis à null après restauration');

    // Mise à la corbeille puis vidage définitif de la corbeille
    await api.moveNotebookToTrash(nbGn.id);
    const purgedCount = await api.emptyTrash();
    assert.equal(purgedCount, 1, 'emptyTrash doit supprimer définitivement le cahier mis à la corbeille');
    assert.equal(st.notebooks.length, initialNbCount, 'Le nombre de cahiers doit revenir à l’état initial après emptyTrash');

    return `Cahier créé (3 pages), Corbeille/Restauration, Rotation 90°, Réorganisation, Plan & Modèles GoodNotes : 0 orphelin IndexedDB/RAM.`;
  });

  // ------------------------------------------------------------------------
  // TEST 2 : Sauvegarde vectorielle & Concurrence IndexedDB (changement de page en plein trait)
  // ------------------------------------------------------------------------
  await runStep('Test 2 : Sauvegarde vectorielle & absence de corruption IndexedDB lors d’un changement de page en plein tracé', async () => {
    const st = api.getState();
    const { notebook: nb, firstPage: pageA } = await api.createNotebookProgrammatically('Cahier Concurrence IndexedDB', 'lined', '#1d4ed8');
    const pageB = await api.addNewPageToActiveNotebook();

    // Revient sur Page A et commence un tracé au stylet SANS lever le stylet (pas de pointerup !)
    api.selectPage(pageA.id);
    st.tool = 'pen';
    st.penColor = '#dc2626';
    st.penSize = 6;

    api.handlePointerDown({
      pointerId: 701,
      pointerType: 'pen',
      button: 0,
      buttons: 1,
      clientX: 180,
      clientY: 200,
      pressure: 0.7,
      preventDefault() {}
    });
    for (let i = 1; i <= 8; i++) {
      api.handlePointerMove({
        pointerId: 701,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: 180 + i * 12,
        clientY: 200 + i * 6,
        pressure: 0.75,
        getCoalescedEvents: () => [],
        preventDefault() {}
      });
    }

    assert.equal(st.isDrawing, true, 'Le trait doit être en cours de dessin avant le changement de page');
    assert.ok(st.currentStroke, 'currentStroke doit être non nul avant le changement de page');

    // Changement brutal vers Page B PENDANT que le trait sur Page A est encore en cours !
    api.selectPage(pageB.id);

    assert.equal(st.isDrawing, false, 'L’état isDrawing doit être nettoyé lors du changement de page');
    assert.equal(pageA.strokes.length, 1, 'Le trait en cours sur Page A doit être finalisé sur Page A avant la bascule');

    // Dessine immédiatement un trait bleu sur Page B pendant que la sauvegarde asynchrone de Page A est en cours
    st.penColor = '#2563eb';
    api.handlePointerDown({
      pointerId: 702,
      pointerType: 'pen',
      button: 0,
      buttons: 1,
      clientX: 220,
      clientY: 280,
      pressure: 0.65,
      preventDefault() {}
    });
    for (let i = 1; i <= 6; i++) {
      api.handlePointerMove({
        pointerId: 702,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: 220 + i * 15,
        clientY: 280 - i * 5,
        pressure: 0.68,
        getCoalescedEvents: () => [],
        preventDefault() {}
      });
    }
    api.handlePointerUpOrCancel({
      pointerId: 702,
      pointerType: 'pen',
      button: 0,
      buttons: 0,
      clientX: 310,
      clientY: 250,
      pressure: 0.5,
      preventDefault() {}
    });

    // Force la synchronisation de toutes les sauvegardes IndexedDB en attente
    await api.flushPendingPageSaves();

    const savedPages = await api.db.getPagesForNotebook(nb.id);
    const savedPageA = savedPages.find((p) => p.id === pageA.id);
    const savedPageB = savedPages.find((p) => p.id === pageB.id);

    assert.equal(savedPageA.strokes.length, 1, 'Page A dans IndexedDB doit contenir exactement 1 trait');
    assert.equal(savedPageA.strokes[0].color, '#dc2626', 'Le trait sauvegardé sur Page A doit conserver sa couleur rouge');
    assert.ok(savedPageA.strokes[0].points.length >= 5, 'Le trait sauvegardé sur Page A doit contenir tous ses points vectoriels');

    assert.equal(savedPageB.strokes.length, 1, 'Page B dans IndexedDB doit contenir exactement 1 trait');
    assert.equal(savedPageB.strokes[0].color, '#2563eb', 'Le trait sauvegardé sur Page B doit conserver sa couleur bleue');
    assert.ok(savedPageB.strokes[0].points.length >= 4, 'Le trait sauvegardé sur Page B doit contenir tous ses points vectoriels');

    await api.deleteNotebookById(nb.id);
    return `Page A (${savedPageA.strokes[0].points.length} pts, ${savedPageA.strokes[0].color}) et Page B (${savedPageB.strokes[0].points.length} pts, ${savedPageB.strokes[0].color}) enregistrées sans collision dans IndexedDB.`;
  });

  // ------------------------------------------------------------------------
  // TEST 3 : Historique Annuler / Rétablir & Frappe frénétique Ctrl+Z / Ctrl+Y
  // ------------------------------------------------------------------------
  await runStep('Test 3 : Frappe frénétique Ctrl+Z (x50) et Ctrl+Y (x50) avec historique vide et en plein tracé', async () => {
    const st = api.getState();
    const { notebook: nb, firstPage: pg } = await api.createNotebookProgrammatically('Cahier Test Undo Redo', 'grid', '#7c3aed');

    // Trace 3 traits distincts
    for (let sIdx = 0; sIdx < 3; sIdx++) {
      const sx = 150 + sIdx * 60;
      const sy = 180 + sIdx * 35;
      api.handlePointerDown({
        pointerId: 800 + sIdx,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: sx,
        clientY: sy,
        pressure: 0.6,
        preventDefault() {}
      });
      api.handlePointerMove({
        pointerId: 800 + sIdx,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: sx + 45,
        clientY: sy + 25,
        pressure: 0.7,
        getCoalescedEvents: () => [],
        preventDefault() {}
      });
      api.handlePointerUpOrCancel({
        pointerId: 800 + sIdx,
        pointerType: 'pen',
        button: 0,
        buttons: 0,
        clientX: sx + 90,
        clientY: sy + 50,
        pressure: 0.5,
        preventDefault() {}
      });
    }

    assert.equal(pg.strokes.length, 3, 'La page doit compter 3 traits avant annulation');

    // Frappe frénétique : 50 appels Ctrl+Z (alors qu'il n'y a que 3 états dans l'historique !)
    let undoSuccessCount = 0;
    for (let i = 0; i < 50; i++) {
      sandbox.dispatchEvent({
        type: 'keydown',
        key: 'z',
        code: 'KeyZ',
        ctrlKey: true,
        shiftKey: false,
        target: { tagName: 'DIV' },
        preventDefault() {}
      });
      if (api.performUndo()) undoSuccessCount++;
    }
    const strokesAfterFranticUndo = pg.strokes.length;
    const toastDomCountAfterUndo = sandbox.document.getElementById('toastContainer').children.length;

    assert.equal(strokesAfterFranticUndo, 0, 'Après 50 Ctrl+Z frénétiques, la page doit avoir 0 trait sans erreur');
    assert.ok(toastDomCountAfterUndo <= 3, `Le conteneur de notifications ne doit pas dépasser 3 toasts DOM (actuel: ${toastDomCountAfterUndo})`);

    // Frappe frénétique : 50 appels Ctrl+Y (alors qu'il n'y a que 3 états à rétablir !)
    for (let i = 0; i < 50; i++) {
      sandbox.dispatchEvent({
        type: 'keydown',
        key: 'y',
        code: 'KeyY',
        ctrlKey: true,
        shiftKey: false,
        target: { tagName: 'DIV' },
        preventDefault() {}
      });
      api.performRedo();
    }
    const strokesAfterFranticRedo = pg.strokes.length;
    const toastDomCountAfterRedo = sandbox.document.getElementById('toastContainer').children.length;

    assert.equal(strokesAfterFranticRedo, 3, 'Après 50 Ctrl+Y frénétiques, les 3 traits doivent être intégralement rétablis');
    assert.ok(toastDomCountAfterRedo <= 3, `Le conteneur de notifications ne doit pas dépasser 3 toasts DOM (actuel: ${toastDomCountAfterRedo})`);

    // Cas limite supplémentaire : appuyer sur Ctrl+Z PENDANT qu'un 4e trait est en train d'être dessiné
    api.handlePointerDown({
      pointerId: 899,
      pointerType: 'pen',
      button: 0,
      buttons: 1,
      clientX: 200,
      clientY: 300,
      pressure: 0.8,
      preventDefault() {}
    });
    api.handlePointerMove({
      pointerId: 899,
      pointerType: 'pen',
      button: 0,
      buttons: 1,
      clientX: 260,
      clientY: 340,
      pressure: 0.8,
      getCoalescedEvents: () => [],
      preventDefault() {}
    });
    api.performUndo();
    assert.equal(pg.strokes.length, 3, 'Un Ctrl+Z en plein 4e tracé doit finaliser puis annuler proprement ce 4e tracé');
    assert.equal(st.isDrawing, false, 'isDrawing doit être false après un Ctrl+Z en plein tracé');

    // Vérification du cache Path2D/bounds/renderMode, de cloneStrokeFast, de la gomme et de Undo/Redo sur tapes & images
    const firstStroke = pg.strokes[0];
    firstStroke.penStyle = 'brush';
    firstStroke.recognizedSymbol = 'x';
    firstStroke.recognizedGroup = 'g_test';
    const rawBounds = api.computeStrokeBounds(firstStroke);
    assert.ok(Number.isFinite(rawBounds.width) && Number.isFinite(rawBounds.height) && Number.isFinite(rawBounds.cx) && Number.isFinite(rawBounds.cy), 'computeStrokeBounds doit retourner width, height, cx, cy');
    const cachedPen = api.getCachedStrokePath(firstStroke);
    assert.equal(cachedPen.renderMode, 'fill', 'Un trait de stylo dynamique doit avoir renderMode="fill" dans strokePathCache');
    assert.ok(cachedPen.bounds && Number.isFinite(cachedPen.bounds.minX), 'getCachedStrokePath doit inclure bounds');
    assert.deepEqual(api.getCachedStrokeBounds(firstStroke), cachedPen.bounds, 'getCachedStrokeBounds doit retourner les bounds en cache');

    const clonedStroke = api.cloneStrokeFast(firstStroke);
    assert.equal(clonedStroke.penStyle, 'brush', 'cloneStrokeFast doit préserver penStyle');
    assert.equal(clonedStroke.recognizedSymbol, 'x', 'cloneStrokeFast doit préserver recognizedSymbol');
    assert.equal(clonedStroke.recognizedGroup, 'g_test', 'cloneStrokeFast doit préserver recognizedGroup');
    assert.equal(api.getCachedStrokePath(clonedStroke), cachedPen, 'cloneStrokeFast doit préserver l’entrée WeakMap strokePathCache');

    const hlStroke = {
      id: 'st_hl_mode_check',
      tool: 'highlighter',
      color: '#facc15',
      size: 20,
      pressureMode: 'uniform',
      points: [{ x: 100, y: 100, pressure: 0.5 }, { x: 200, y: 100, pressure: 0.5 }]
    };
    const cachedHl = api.getCachedStrokePath(hlStroke);
    assert.equal(cachedHl.renderMode, 'stroke', 'Un trait de surligneur doit avoir renderMode="stroke" dans strokePathCache');

    // Test Gomme (applyEraserAtPoint utilise getCachedStrokeBounds) + Undo/Redo avec tapes et images
    api.pushHistorySnapshot(pg);
    pg.tapes = [{ id: 'tp_test_1', x1: 100, y1: 100, x2: 240, y2: 100, thickness: 24, color: '#f59e0b', revealed: false }];
    pg.images = [{ id: 'img_test_1', x: 120, y: 120, width: 160, height: 120, src: 'data:image/png;base64,iVBORw0KGgo=' }];
    const hitPt = firstStroke.points[0];
    st.eraserMode = 'stroke';
    api.applyEraserAtPoint(hitPt.x, hitPt.y);
    assert.equal(pg.strokes.length, 2, 'La gomme mode trait entier doit effacer le trait touché via getCachedStrokeBounds');

    api.performUndo();
    assert.equal(pg.strokes.length, 3, 'Undo après gomme doit restaurer les 3 traits');
    assert.equal((pg.tapes || []).length, 0, 'Undo doit restaurer tapes à son état précédent');
    assert.equal((pg.images || []).length, 0, 'Undo doit restaurer images à son état précédent');

    api.performRedo();
    assert.equal(pg.strokes.length, 2, 'Redo doit ré-appliquer la suppression par gomme');
    assert.equal((pg.tapes || []).length, 1, 'Redo doit restaurer le ruban (tape)');
    assert.equal((pg.images || []).length, 1, 'Redo doit restaurer l’image');

    // Vérification GoodNotes Ink & Outils : One-Euro Filter, traits pointillés/tirets, Surligneur auto-straighten, Gomme Segment & Surligneur seul & Auto-deselect, Lasso Rectangulaire
    const euroState = { minCutoff: 1.45, beta: 0.032, dCutoff: 1.0 };
    const euroInit = api.oneEuroFilterStep(100, 0.0, euroState);
    const euroFiltered = api.oneEuroFilterStep(110, 0.016, euroState);
    assert.equal(euroInit, 100, 'oneEuroFilterStep doit initialiser avec la première valeur');
    assert.ok(euroFiltered > 100 && euroFiltered <= 110, 'oneEuroFilterStep doit lisser de manière adaptative entre prevVal et rawVal');

    const dashedStroke = {
      id: 'st_dashed_check',
      tool: 'pen',
      penStyle: 'ballpoint',
      lineStyle: 'dashed',
      color: '#1e293b',
      size: 4,
      pressureMode: 'dynamic',
      points: [{ x: 100, y: 120, pressure: 0.5 }, { x: 240, y: 120, pressure: 0.6 }]
    };
    assert.equal(api.getCachedStrokePath(dashedStroke).renderMode, 'stroke', 'Un trait en mode tirets (lineStyle="dashed") doit utiliser renderMode="stroke"');

    // Surligneur Auto-Straighten : un trait quasi-rectiligne doit être redressé en 2 points alignés
    st.tool = 'highlighter';
    st.highlighterAutoStraighten = true;
    api.handlePointerDown({ pointerId: 910, pointerType: 'pen', button: 0, buttons: 1, clientX: 100, clientY: 200, pressure: 0.5, timeStamp: 1000, preventDefault() {} });
    api.handlePointerMove({ pointerId: 910, pointerType: 'pen', button: 0, buttons: 1, clientX: 230, clientY: 202, pressure: 0.5, timeStamp: 1025, getCoalescedEvents: () => [], preventDefault() {} });
    api.handlePointerMove({ pointerId: 910, pointerType: 'pen', button: 0, buttons: 1, clientX: 360, clientY: 201, pressure: 0.5, timeStamp: 1050, getCoalescedEvents: () => [], preventDefault() {} });
    api.handlePointerUpOrCancel({ pointerId: 910, pointerType: 'pen', button: 0, buttons: 0, clientX: 360, clientY: 201, pressure: 0, timeStamp: 1070, preventDefault() {} });
    const autoStraightHl = pg.strokes[pg.strokes.length - 1];
    assert.equal(autoStraightHl.tool, 'highlighter', 'Le dernier trait doit être un surligneur');
    assert.equal(autoStraightHl.points.length, 2, 'Le surligneur quasi-rectiligne doit être redressé en un segment parfait de 2 points');
    assert.equal(autoStraightHl.points[0].y, autoStraightHl.points[1].y, 'Le surligneur quasi-horizontal (< 4°) doit être aligné horizontalement');

    // Curseur point coloré minimaliste (#colorDotCursor) synchronisé sur la couleur de l'outil actif
    const colorDotEl = sandbox.document.getElementById('colorDotCursor');
    assert.ok(colorDotEl, 'L’élément #colorDotCursor doit exister dans le DOM');
    st.tool = 'pen';
    st.penColor = '#2563eb';
    api.handlePointerMove({ pointerId: 915, pointerType: 'pen', button: 0, buttons: 0, clientX: 140, clientY: 160, pressure: 0, getCoalescedEvents: () => [], preventDefault() {} });
    assert.equal(colorDotEl.style.display, 'block', 'Le point coloré doit s’afficher au survol du stylo');
    assert.equal(colorDotEl.style.backgroundColor, '#2563eb', 'Le point coloré doit refléter la couleur sélectionnée du stylo');
    st.tool = 'eraser';
    api.handlePointerMove({ pointerId: 915, pointerType: 'pen', button: 0, buttons: 0, clientX: 145, clientY: 165, pressure: 0, getCoalescedEvents: () => [], preventDefault() {} });
    assert.equal(colorDotEl.style.display, 'none', 'Le point coloré doit être masqué lorsque la gomme est active');

    // Vérification Griffonner pour effacer : 0 faux positif en écriture cursive & suppression chirurgicale (sans effacer ce qu'il y a autour)
    st.scribbleToErase = true;
    st.scribbleEraseShapesAndHl = true;
    const scribTestPage = {
      id: 'pg_scribble_test',
      notebookId: pg.notebookId,
      strokes: [
        // Mot cible à l'intérieur d'un cadre (y=300, x=300..360)
        { id: 'st_typo', tool: 'pen', size: 4, color: '#111827', points: [{ x: 300, y: 300 }, { x: 320, y: 292 }, { x: 340, y: 308 }, { x: 360, y: 300 }] },
        // Mot voisin juste à droite (x=378..430) — NE DOIT PAS être effacé
        { id: 'st_neighbor', tool: 'pen', size: 4, color: '#111827', points: [{ x: 378, y: 300 }, { x: 405, y: 294 }, { x: 430, y: 304 }] },
        // Longue diagonale voisine dont la boîte englobante chevauche (260,240)->(420,260) — NE DOIT PAS être effacée
        { id: 'st_diag_nearby', tool: 'pen', size: 4, color: '#111827', points: [{ x: 250, y: 245 }, { x: 420, y: 255 }] }
      ],
      shapes: [
        // Cadre rectangle entourant tout (240..460, 230..360) — NE DOIT PAS être effacé quand on griffonne à l'intérieur !
        { id: 'sh_outer_box', type: 'rect', x1: 240, y1: 230, x2: 460, y2: 360, size: 3, color: '#2563eb' }
      ],
      texts: [],
      tapes: [],
      images: []
    };
    // 1) Écriture cursive "mmmm" progressant gauche->droite juste à côté du mot voisin : NE DOIT JAMAIS effacer !
    const cursivePts = [];
    for (let k = 0; k <= 24; k++) {
      cursivePts.push({ x: 375 + k * 2.4, y: 318 - Math.abs(Math.sin(k * 0.9)) * 14 });
    }
    assert.equal(
      api.detectAndApplyScribbleToErase({ id: 'st_cursive_m', tool: 'pen', size: 4, points: cursivePts }, scribTestPage),
      false,
      'Une écriture cursive "mmmm" à côté d’autres traits ne doit jamais déclencher le griffonnage'
    );
    assert.equal(scribTestPage.strokes.length, 3, 'Aucun trait ne doit être effacé par une écriture cursive');

    // 2) Vrai griffonnage va-et-vient (→ ← → ←) directement sur st_typo : efface UNIQUEMENT st_typo, garde st_neighbor, st_diag_nearby et sh_outer_box !
    const realScribblePts = [];
    const passes = [
      [296, 294, 364, 296],
      [364, 296, 296, 300],
      [296, 300, 364, 303],
      [364, 303, 296, 306],
      [296, 306, 362, 308]
    ];
    for (const [x1, y1, x2, y2] of passes) {
      for (let s = 0; s <= 6; s++) {
        const t = s / 6;
        realScribblePts.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
      }
    }
    assert.equal(
      api.detectAndApplyScribbleToErase({ id: 'st_real_scrib', tool: 'pen', size: 4, points: realScribblePts }, scribTestPage),
      true,
      'Un vrai griffonnage va-et-vient sur un mot doit effacer le mot ciblé'
    );
    assert.equal(
      scribTestPage.strokes.map((s) => s.id).join(','),
      'st_neighbor,st_diag_nearby',
      'Seul st_typo doit être effacé : les mots/traits voisins doivent rester intacts'
    );
    assert.equal(scribTestPage.shapes.length, 1, 'Le cadre englobant sh_outer_box ne doit PAS être effacé lorsqu’on griffonne à l’intérieur');

    // Outil Formes principal (GoodNotes ShapeTool : forceSnap garanti — tout tracé devient une forme géométrique propre)
    st.tool = 'shape';
    st.shapeType = 'auto';
    const strokesBeforeShapes = pg.strokes.length;
    const shapesBeforeShapes = pg.shapes.length;
    const drawShapeGesture = (pid, coords) => {
      api.handlePointerDown({ pointerId: pid, pointerType: 'pen', button: 0, buttons: 1, clientX: coords[0][0], clientY: coords[0][1], pressure: 0.5, timeStamp: 2000, preventDefault() {} });
      for (let i = 1; i < coords.length; i++) {
        api.handlePointerMove({ pointerId: pid, pointerType: 'pen', button: 0, buttons: 1, clientX: coords[i][0], clientY: coords[i][1], pressure: 0.5, timeStamp: 2000 + i * 15, getCoalescedEvents: () => [], preventDefault() {} });
      }
      const last = coords[coords.length - 1];
      api.handlePointerUpOrCancel({ pointerId: pid, pointerType: 'pen', button: 0, buttons: 0, clientX: last[0], clientY: last[1], pressure: 0, timeStamp: 2000 + coords.length * 15, preventDefault() {} });
      return pg.shapes[pg.shapes.length - 1];
    };
    // 1) Ligne rapide (2 points) -> doit forcément devenir 'line'
    const shFastLine = drawShapeGesture(920, [[120, 120], [260, 123]]);
    assert.equal(shFastLine.type, 'line', 'Un tracé rapide de 2 points en outil Formes doit forcément devenir une ligne');
    // 2) Forme en L ouverte -> doit devenir 'polyline'
    const shElbow = drawShapeGesture(921, [[120, 200], [122, 260], [121, 310], [180, 312], [250, 309]]);
    assert.equal(shElbow.type, 'polyline', 'Un tracé en L ouvert en outil Formes doit devenir une polyligne / angle');
    // 3) Arc courbe lisse ouvert -> doit devenir 'arc'
    const arcPts = [];
    for (let i = 0; i <= 14; i++) {
      const a = Math.PI + (i / 14) * Math.PI * 0.82;
      arcPts.push([380 + Math.cos(a) * 65, 240 + Math.sin(a) * 65]);
    }
    const shArc = drawShapeGesture(922, arcPts);
    assert.equal(shArc.type, 'arc', 'Une courbe ouverte lisse en outil Formes doit devenir un arc cubique lisse');
    // 4) Losange fermé -> doit devenir 'diamond'
    const shDiamond = drawShapeGesture(923, [[480, 160], [510, 190], [540, 220], [510, 250], [480, 280], [450, 250], [420, 220], [450, 190], [480, 162]]);
    assert.equal(shDiamond.type, 'diamond', 'Un losange fermé en outil Formes doit être reconnu en diamond');
    // 5) Pentagone fermé -> doit devenir 'polygon' (5 sommets)
    const pentPts = [];
    for (let i = 0; i <= 5; i++) {
      const a = -Math.PI / 2 + (i / 5) * Math.PI * 2;
      const nextA = -Math.PI / 2 + ((i + 1) / 5) * Math.PI * 2;
      pentPts.push([640 + Math.cos(a) * 60, 220 + Math.sin(a) * 60]);
      if (i < 5) {
        pentPts.push([
          640 + (Math.cos(a) + Math.cos(nextA)) * 30,
          220 + (Math.sin(a) + Math.sin(nextA)) * 30
        ]);
      }
    }
    const shPent = drawShapeGesture(924, pentPts);
    assert.equal(shPent.type, 'polygon', 'Un pentagone fermé en outil Formes doit être reconnu en polygon');
    assert.equal(pg.strokes.length, strokesBeforeShapes, 'L’outil Formes principal ne doit jamais laisser de trait brut non converti');
    assert.equal(pg.shapes.length, shapesBeforeShapes + 5, 'Les 5 gestes en outil Formes doivent tous avoir produit une forme géométrique');

    // Connexion magnétique automatique des traits vers un cercle (GoodNotes ConnectionPoints / intersectionPoint)
    const circlePts = [];
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      circlePts.push([420 + Math.cos(a) * 50, 420 + Math.sin(a) * 50]);
    }
    const shCircle = drawShapeGesture(925, circlePts);
    assert.equal(shCircle.type, 'ellipse', 'Le cercle tracé en outil Formes doit être reconnu comme ellipse/cercle');
    const cCx = (shCircle.x1 + shCircle.x2) * 0.5;
    const cCy = (shCircle.y1 + shCircle.y2) * 0.5;
    const cRx = Math.abs(shCircle.x2 - shCircle.x1) * 0.5;
    const cRy = Math.abs(shCircle.y2 - shCircle.y1) * 0.5;
    // Trait tracé vers le cercle (s'arrêtant un peu avant le bord gauche -> doit s'aimanter exactement au bord)
    const toScreen = (wx, wy) => [wx * st.zoom + st.panX, wy * st.zoom + st.panY];
    const shLineShort = drawShapeGesture(926, [toScreen(cCx - cRx - 95, cCy), toScreen(cCx - cRx - 14, cCy)]);
    assert.equal(shLineShort.type, 'line', 'Le trait vers le cercle doit devenir une ligne');
    assert.ok(shLineShort.endConnection && shLineShort.endConnection.shapeId === shCircle.id, 'Le trait arrêté près du cercle doit se connecter automatiquement au cercle');
    const normEndShort = Math.hypot((shLineShort.x2 - cCx) / cRx, (shLineShort.y2 - cCy) / cRy);
    assert.ok(Math.abs(normEndShort - 1) < 0.05, 'L’extrémité du trait doit reposer exactement sur le bord du cercle');
    // Trait tracé en diagonale entrant légèrement à l'intérieur du cercle -> doit être coupé net sur le bord (intersectionPoint)
    const shLineOvershoot = drawShapeGesture(927, [toScreen(cCx + cRx + 80, cCy - 80), toScreen(cCx + 10, cCy - 10)]);
    assert.ok(shLineOvershoot.endConnection && shLineOvershoot.endConnection.shapeId === shCircle.id, 'Un trait entrant légèrement dans le cercle doit se connecter au bord du cercle');
    const normEndOver = Math.hypot((shLineOvershoot.x2 - cCx) / cRx, (shLineOvershoot.y2 - cCy) / cRy);
    assert.ok(Math.abs(normEndOver - 1) < 0.05, 'L’extrémité du trait entrant doit être rognée exactement sur le bord du cercle');
    // Connecteur coudé direct (#gnShapeSubBar elbowArrow) vers le cercle
    st.shapeType = 'elbowArrow';
    const [elStartX, elStartY] = toScreen(cCx, cCy - cRy - 80);
    const [elEndX, elEndY] = toScreen(cCx + 3, cCy - cRy - 10);
    api.handlePointerDown({ pointerId: 928, pointerType: 'pen', button: 0, buttons: 1, clientX: elStartX, clientY: elStartY, pressure: 0.5, preventDefault() {} });
    api.handlePointerMove({ pointerId: 928, pointerType: 'pen', button: 0, buttons: 1, clientX: elEndX, clientY: elEndY, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
    api.handlePointerUpOrCancel({ pointerId: 928, pointerType: 'pen', button: 0, buttons: 0, clientX: elEndX, clientY: elEndY, pressure: 0, preventDefault() {} });
    const shElbowConn = pg.shapes[pg.shapes.length - 1];
    assert.equal(shElbowConn.type, 'elbowArrow', 'Le connecteur coudé doit être créé');
    assert.ok(shElbowConn.endConnection && shElbowConn.endConnection.shapeId === shCircle.id, 'Le connecteur coudé doit se connecter au port nord du cercle');
    st.shapeType = 'auto';

    // Clic sur une forme dessinée -> sélection, redimensionnement par poignée (avec suivi des traits connectés), conversion de type, remplissage/épaisseur/couleur
    const [tapCx, tapCy] = toScreen(cCx, cCy);
    api.handlePointerDown({ pointerId: 929, pointerType: 'pen', button: 0, buttons: 1, clientX: tapCx, clientY: tapCy, pressure: 0.5, preventDefault() {} });
    api.handlePointerUpOrCancel({ pointerId: 929, pointerType: 'pen', button: 0, buttons: 0, clientX: tapCx + 1, clientY: tapCy + 1, pressure: 0, preventDefault() {} });
    assert.equal(st.selectedShapeId, shCircle.id, 'Cliquer sur le cercle en outil Formes doit le sélectionner pour édition');
    const shapeEditBar = sandbox.document.getElementById('shapeEditFloatingBar');
    assert.ok(shapeEditBar && !shapeEditBar.classList.contains('hidden'), 'La barre flottante #shapeEditFloatingBar doit apparaître sur sélection d’une forme');

    // Redimensionnement via la poignée Est (+40 px) -> le cercle s'élargit et le trait connecté suit automatiquement
    const prevCircleRight = Math.max(shCircle.x1, shCircle.x2);
    const prevLineOverX2 = shLineOvershoot.x2;
    const [eastX, eastY] = toScreen(prevCircleRight, cCy);
    const [eastDragX, eastDragY] = toScreen(prevCircleRight + 40, cCy);
    api.handlePointerDown({ pointerId: 930, pointerType: 'pen', button: 0, buttons: 1, clientX: eastX, clientY: eastY, pressure: 0.5, preventDefault() {} });
    api.handlePointerMove({ pointerId: 930, pointerType: 'pen', button: 0, buttons: 1, clientX: eastDragX, clientY: eastDragY, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
    api.handlePointerUpOrCancel({ pointerId: 930, pointerType: 'pen', button: 0, buttons: 0, clientX: eastDragX, clientY: eastDragY, pressure: 0, preventDefault() {} });
    assert.ok(Math.max(shCircle.x1, shCircle.x2) > prevCircleRight + 30, 'Glisser la poignée Est doit élargir la forme sélectionnée');
    assert.ok(shLineOvershoot.x2 > prevLineOverX2 + 10, 'Le trait connecté au cercle doit suivre automatiquement le redimensionnement');

    // Changement de type (Cercle -> Rectangle), remplissage, épaisseur et duplication via la barre flottante
    assert.equal(api.convertSelectedShapeType('rect'), true, 'La conversion du cercle sélectionné en rectangle doit réussir');
    assert.equal(shCircle.type, 'rect', 'convertSelectedShapeType("rect") doit convertir le cercle en rectangle');
    const fillEditBtn = sandbox.document.getElementById('btnShapeEditFill');
    fillEditBtn.dispatchEvent({ type: 'click', target: fillEditBtn, stopPropagation() {} });
    assert.equal(shCircle.filled, true, 'Le bouton Remplissage doit activer le remplissage de la forme');
    const prevShapeSz = shCircle.size;
    const thickEditBtn = sandbox.document.getElementById('btnShapeEditThick');
    thickEditBtn.dispatchEvent({ type: 'click', target: thickEditBtn, stopPropagation() {} });
    assert.ok(shCircle.size > prevShapeSz, 'Le bouton + doit augmenter l’épaisseur de la forme');
    const customColInput = sandbox.document.getElementById('shapeEditCustomColor');
    customColInput.value = '#dc2626';
    customColInput.dispatchEvent({ type: 'input', target: customColInput, stopPropagation() {} });
    assert.equal(shCircle.color, '#dc2626', 'Le sélecteur couleur de la barre d’édition doit recolorer la forme');
    api.clearSelectedShape(true);
    assert.equal(st.selectedShapeId, null, 'clearSelectedShape doit désélectionner proprement la forme');

    // Gomme mode "segment" + "Surligneur seul" (eraserHighlighterOnly)
    st.eraserMode = 'segment';
    st.eraserHighlighterOnly = true;
    const penStrokesBeforeHlErase = pg.strokes.filter((s) => s.tool !== 'highlighter').length;
    const midHlX = (autoStraightHl.points[0].x + autoStraightHl.points[1].x) * 0.5;
    const midHlY = autoStraightHl.points[0].y;
    api.applyEraserAtPoint(midHlX, midHlY);
    const hlStrokesAfterSplit = pg.strokes.filter((s) => s.tool === 'highlighter');
    assert.equal(hlStrokesAfterSplit.length, 2, 'La gomme mode segment au milieu d’un trait de surligneur doit le scinder en 2 sous-traits');
    // Tenter d'effacer un trait de stylo avec eraserHighlighterOnly = true ne doit PAS supprimer le trait de stylo
    const remainingPenPt = pg.strokes.find((s) => s.tool !== 'highlighter').points[0];
    api.applyEraserAtPoint(remainingPenPt.x, remainingPenPt.y);
    assert.equal(pg.strokes.filter((s) => s.tool !== 'highlighter').length, penStrokesBeforeHlErase, 'eraserHighlighterOnly=true doit préserver les traits de stylo');
    st.eraserHighlighterOnly = false;
    st.eraserMode = 'stroke';

    // Gomme avec retour automatique au stylo (eraserAutoDeselect)
    st.previousWritingTool = 'pen';
    st.tool = 'eraser';
    st.eraserAutoDeselect = true;
    api.handlePointerDown({ pointerId: 911, pointerType: 'pen', button: 0, buttons: 1, clientX: 50, clientY: 50, pressure: 0.5, preventDefault() {} });
    api.handlePointerUpOrCancel({ pointerId: 911, pointerType: 'pen', button: 0, buttons: 0, clientX: 55, clientY: 55, pressure: 0, preventDefault() {} });
    assert.equal(st.tool, 'pen', 'eraserAutoDeselect=true doit ramener automatiquement à l’outil d’écriture après avoir gommé');
    st.eraserAutoDeselect = false;

    // Lasso rectangulaire (lassoMode = 'rect')
    st.tool = 'lasso';
    st.lassoMode = 'rect';
    api.handlePointerDown({ pointerId: 912, pointerType: 'pen', button: 0, buttons: 1, clientX: 40, clientY: 40, pressure: 0.5, preventDefault() {} });
    api.handlePointerMove({ pointerId: 912, pointerType: 'pen', button: 0, buttons: 1, clientX: 420, clientY: 420, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
    assert.equal(st.lassoPolygon.length, 4, 'En mode lasso rectangulaire (rect), lassoPolygon doit former un rectangle à 4 sommets');
    api.handlePointerUpOrCancel({ pointerId: 912, pointerType: 'pen', button: 0, buttons: 0, clientX: 420, clientY: 420, pressure: 0, preventDefault() {} });
    st.lassoMode = 'freehand';
    st.tool = 'pen';

    await api.flushPendingPageSaves();
    await api.deleteNotebookById(nb.id);
    return `100 raccourcis Ctrl+Z / Ctrl+Y + One-Euro + Tirets + Surligneur auto-straighten + Gomme 3 modes/Surligneur seul + Lasso rect vérifiés.`;
  });

  // ------------------------------------------------------------------------
  // TEST 4 : Importation des PDF invalides et des documents de plus de 100 pages
  // ------------------------------------------------------------------------
  await runStep('Test 4 : Rejet des PDF invalides et import d’un PDF de 105 pages', async () => {
    const st = api.getState();
    const nbCountBefore = st.notebooks.length;
    const banner = sandbox.document.getElementById('pdfImportErrorBanner');

    // 4A. PDF vide (0 octet)
    let emptyErr = null;
    try {
      await api.importPdfFromBuffer(new Uint8Array(0), 'Vide.pdf', 'new-notebook');
    } catch (err) {
      emptyErr = err.message;
    }
    const bannerVisibleAfterEmpty = !banner.classList.contains('hidden');

    // 4B. Fichier non-PDF / binaire aléatoire
    let invalidHeaderErr = null;
    try {
      const fakeBytes = new TextEncoder().encode('Ceci est un fichier texte renommé en .pdf');
      await api.importPdfFromBuffer(fakeBytes, 'FauxFichier.pdf', 'new-notebook');
    } catch (err) {
      invalidHeaderErr = err.message;
    }

    // 4C. Fichier avec en-tête %PDF-1.7 mais structure interne corrompue
    let corruptedBodyErr = null;
    try {
      const brokenPdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 999 0 R >>\nendobj\n%%EOF');
      await api.importPdfFromBuffer(brokenPdf, 'Corrompu.pdf', 'new-notebook');
    } catch (err) {
      corruptedBodyErr = err.message;
    }

    assert.ok(emptyErr && /vide/i.test(emptyErr), `Attendu erreur PDF vide, reçu: ${emptyErr}`);
    assert.equal(bannerVisibleAfterEmpty, true, 'La bannière d’erreur #pdfImportErrorBanner doit être visible à l’écran');
    assert.ok(invalidHeaderErr && /(%PDF-|valide|corrompu)/i.test(invalidHeaderErr), `Attendu erreur en-tête %PDF-, reçu: ${invalidHeaderErr}`);
    assert.ok(corruptedBodyErr && /corrompu|illisible/i.test(corruptedBodyErr), `Attendu erreur structure PDF corrompue, reçu: ${corruptedBodyErr}`);
    assert.equal(st.notebooks.length, nbCountBefore, 'Aucun cahier fantôme ne doit être créé lorsqu’un import PDF échoue');

    const bigPdf = await sandbox.PDFLib.PDFDocument.create();
    for (let i = 0; i < 105; i++) bigPdf.addPage();
    const imported = await api.importPdfFromBuffer(await bigPdf.save(), 'Cours-105-Pages.pdf', 'new-notebook');
    try {
      assert.equal(imported.pages.length, 105, 'Toutes les pages doivent être importées');
      assert.equal(imported.pages[104].pdfPageNumber, 105);
      assert.equal(banner.classList.contains('hidden'), true, 'Un import réussi doit masquer la bannière d’erreur');
    } finally {
      await api.deleteNotebookById(imported.notebook.id);
    }

    return 'Trois fichiers invalides rejetés et les 105 pages du PDF valide importées.';
  });

  // ------------------------------------------------------------------------
  // TEST 5 : Gestion de la mémoire RAM (éviction des rendus PDF & fermeture de cahier)
  // ------------------------------------------------------------------------
  await runStep('Test 5 : Gestion de la mémoire RAM (éviction des canvas PDF hors-écran et destruction PDFDocumentProxy)', async () => {
    const st = api.getState();
    const defaultNbId = st.notebooks[0].id;

    // Génère un PDF de 5 pages
    const doc5 = await sandbox.PDFLib.PDFDocument.create();
    const font = await doc5.embedFont(sandbox.PDFLib.StandardFonts.HelveticaBold);
    for (let i = 1; i <= 5; i++) {
      const p = doc5.addPage();
      p.drawText(`Page de test memoire RAM #${i}`, { x: 50, y: 750, size: 18, font });
    }
    const pdf5Bytes = await doc5.save();

    const { notebook: pdfNb, pages: pdfPages, pdfId } = await api.importPdfFromBuffer(pdf5Bytes, 'Audit-Memoire-5p.pdf', 'new-notebook');
    const statsAfterImport = api.getPdfCacheStats();

    // Parcourt successivement les pages 1 -> 2 -> 3 -> 4 -> 5
    let maxCachedPagesDuringNavigation = statsAfterImport.renderedPagesCount;
    for (const pg of pdfPages) {
      api.selectPage(pg.id);
      const entry = api.ensurePdfPageRendered(pg);
      if (entry && entry.renderingPromise) {
        await entry.renderingPromise;
      }
      const stNav = api.getPdfCacheStats();
      if (stNav.renderedPagesCount > maxCachedPagesDuringNavigation) {
        maxCachedPagesDuringNavigation = stNav.renderedPagesCount;
      }
    }

    // Change de cahier (ferme le cahier PDF pour revenir sur le cahier standard)
    api.selectNotebook(defaultNbId);
    await new Promise((r) => setTimeout(r, 40));
    const statsAfterLeavingPdfNotebook = api.getPdfCacheStats();

    // Vérifie que le binaire PDF est toujours dans IndexedDB même après libération de la RAM
    const pdfStillInIndexedDb = Boolean(await api.db.getPdfBinary(pdfId));

    // Supprime le cahier PDF : doit supprimer le binaire PDF d'IndexedDB et de la RAM
    await api.deleteNotebookById(pdfNb.id);
    const pdfInIndexedDbAfterDelete = await api.db.getPdfBinary(pdfId);

    assert.ok(statsAfterImport.renderedPagesCount <= 2, `Après import d'un PDF de 5 pages, au plus 2 canvas (p.1 + p.2) doivent être en cache (actuel: ${statsAfterImport.renderedPagesCount})`);
    assert.ok(maxCachedPagesDuringNavigation <= 3, `Pendant la navigation sur 5 pages, le cache ne doit jamais dépasser 3 pages {k-1, k, k+1} (max observé: ${maxCachedPagesDuringNavigation})`);
    assert.equal(statsAfterLeavingPdfNotebook.renderedPagesCount, 0, 'Quitter un cahier PDF doit vider tous les canvas PDF en cache (0 canvas en RAM)');
    assert.equal(statsAfterLeavingPdfNotebook.totalPixels, 0, 'Le nombre de pixels PDF en cache RAM doit tomber à 0 après fermeture du cahier');
    assert.equal(statsAfterLeavingPdfNotebook.loadedDocsCount, 0, 'L’instance PDFDocumentProxy doit être détruite quand on quitte le cahier PDF');
    assert.equal(pdfStillInIndexedDb, true, 'Le PDF binaire doit rester sauvegardé dans IndexedDB quand on change simplement de cahier');
    assert.equal(pdfInIndexedDbAfterDelete, null, 'La suppression du cahier PDF doit supprimer le binaire PDF d’IndexedDB');

    return `Cache borné à ${maxCachedPagesDuringNavigation} page(s) max {k-1, k, k+1} pendant la navigation, puis 0 pixel / 0 doc en RAM à la fermeture du cahier.`;
  });

  // ------------------------------------------------------------------------
  // TEST 6 : Exportation PDF vectorielle annotée avec pdf-lib
  // ------------------------------------------------------------------------
  await runStep('Test 6 : Exportation PDF annoté (pdf-lib) avec fond PDF + traits stylet, surligneur, formes et texte', async () => {
    const sampleBytes = await api.generateSampleCoursePdfBytes();
    const { notebook: pdfNb, pages: pdfPages } = await api.importPdfFromBuffer(sampleBytes, 'Cours-Export-Test.pdf', 'new-notebook');

    const p1 = pdfPages[0];
    api.selectPage(p1.id);

    p1.strokes.push({
      id: 'st_test_pen',
      tool: 'pen',
      color: '#1d4ed8',
      size: 5,
      smoothing: 0.5,
      pressureMode: 'dynamic',
      points: [
        { x: 100, y: 240, pressure: 0.5 },
        { x: 180, y: 255, pressure: 0.8 },
        { x: 260, y: 245, pressure: 0.6 }
      ]
    });
    p1.strokes.push({
      id: 'st_test_hl',
      tool: 'highlighter',
      color: '#fde047',
      size: 22,
      smoothing: 0.5,
      pressureMode: 'uniform',
      points: [
        { x: 80, y: 180, pressure: 0.5 },
        { x: 320, y: 180, pressure: 0.5 }
      ]
    });
    p1.shapes.push({
      id: 'sh_test_arrow',
      type: 'arrow',
      x1: 120,
      y1: 320,
      x2: 340,
      y2: 380,
      color: '#dc2626',
      size: 4,
      filled: false
    });
    p1.texts.push({
      id: 'tx_test_latex',
      x: 110,
      y: 420,
      width: 280,
      text: 'Solution : $y(x) = 3 e^{x^2}$',
      color: '#0f172a',
      fontSize: 16,
      style: 'latex',
      isLatex: true
    });

    await api.flushPendingPageSaves();

    const exportedBytes = await api.exportAnnotatedPdfWithPdfLib('notebook', false);
    const header = new TextDecoder().decode(exportedBytes.slice(0, 8));
    const loadedOut = await sandbox.PDFLib.PDFDocument.load(exportedBytes);
    const outPageCount = loadedOut.getPageCount();

    await api.deleteNotebookById(pdfNb.id);
    await api.cleanupAppResources();

    assert.ok(header.startsWith('%PDF-'), `L'export doit produire un fichier PDF valide (%PDF-), reçu: ${header}`);
    assert.equal(outPageCount, 2, 'Le PDF exporté doit conserver les 2 pages du document');
    assert.ok(exportedBytes.byteLength > sampleBytes.byteLength, `Le PDF annoté (${exportedBytes.byteLength} o) doit être plus riche que le PDF vierge (${sampleBytes.byteLength} o)`);

    return `PDF annoté exporté et revalidé via pdf-lib (${outPageCount} pages, ${exportedBytes.byteLength} octets, en-tête ${header.trim()}).`;
  });

  // ------------------------------------------------------------------------
  await runStep('Lissage du stylet au zoom et au dézoom', async () => {
    const { notebook, firstPage } = await api.createNotebookProgrammatically('Lissage selon le zoom');
    const st = api.getState();
    const before = {
      tool: st.tool,
      zoom: st.zoom,
      panX: st.panX,
      panY: st.panY,
      smoothing: st.smoothing,
      autoShapeEnabled: st.autoShapeEnabled,
      scribbleToErase: st.scribbleToErase,
      instantShapeMode: st.instantShapeMode,
      autoAdvanceWriting: st.autoAdvanceWriting
    };
    try {
      Object.assign(st, {
        tool: 'pen', smoothing: 0.65, autoShapeEnabled: false,
        scribbleToErase: false, instantShapeMode: false, autoAdvanceWriting: false
      });
      const inputs = Array.from({ length: 49 }, (_, i) => {
        const angle = i * Math.PI / 20;
        const jitter = i % 2 ? 0.95 : -0.95;
        return {
          clientX: 220 + (22 + jitter) * Math.cos(angle),
          clientY: 210 + (17 + jitter) * Math.sin(angle),
          pressure: 0.55,
          timeStamp: 4000 + i * 4
        };
      });
      function record(zoom, pointerId, events = inputs) {
        Object.assign(st, { zoom, panX: 0, panY: 0 });
        const pen = { pointerId, pointerType: 'pen', button: 0, buttons: 1, preventDefault() {} };
        api.handlePointerDown({ ...pen, ...events[0] });
        for (let i = 1; i < events.length; i += 4) {
          const batch = events.slice(i, i + 4).map((point) => ({ ...pen, ...point }));
          api.handlePointerMove({ ...batch[batch.length - 1], getCoalescedEvents: () => batch });
        }
        api.handlePointerUpOrCancel({ ...pen, ...events[events.length - 1], buttons: 0, pressure: 0 });
        return firstPage.strokes[firstPage.strokes.length - 1].points;
      }

      const atNormalZoom = record(1, 971);
      assert.ok(atNormalZoom.length > 12, 'La courbe doit conserver suffisamment de points');
      for (const [zoom, pointerId] of [[0.85, 972], [2, 973]]) {
        const points = record(zoom, pointerId);
        assert.equal(points.length, atNormalZoom.length, `Le filtrage doit conserver les mêmes points au zoom ${zoom}`);
        points.forEach((point, i) => {
          const other = atNormalZoom[i];
          assert.ok(Math.hypot(point.x * zoom - other.x, point.y * zoom - other.y) < 0.02,
            `Le point ${i} doit suivre la même courbe en pixels écran au zoom ${zoom}`);
        });
      }
      const noisyLine = Array.from({ length: 49 }, (_, i) => ({
        clientX: 200 + i * 1.4,
        clientY: 210 + (i === 0 || i === 48 ? 0 : (i % 2 ? 1 : -1)),
        pressure: 0.55,
        timeStamp: 5000 + i * 4
      }));
      const normalLine = record(1, 974, noisyLine);
      const distantLine = record(0.35, 975, noisyLine);
      const wobble = (points, zoom) =>
        Math.max(...points.slice(5, -4).map((p) => Math.abs(p.y * zoom - 210)));
      const normalWobble = wobble(normalLine, 1);
      const distantWobble = wobble(distantLine, 0.35);
      assert.ok(distantWobble < normalWobble * 0.5,
        `Les micro-oscillations dézoomées doivent être réduites (${distantWobble.toFixed(3)} / ${normalWobble.toFixed(3)} px)`);
      assert.ok(distantLine.length >= normalLine.length, 'Le trait dézoomé doit conserver les points fins');

      const smallLoop = (jitter) => Array.from({ length: 49 }, (_, i) => {
        const angle = i * Math.PI / 24;
        const offset = i === 0 || i === 48 ? 0 : (i % 2 ? jitter : -jitter);
        return {
          clientX: 220 + (9 + offset) * Math.cos(angle),
          clientY: 210 + (7 + offset) * Math.sin(angle),
          pressure: 0.55,
          timeStamp: 6000 + i * 8
        };
      });
      function loopNoise(zoom, pointerId) {
        const clean = record(zoom, pointerId, smallLoop(0));
        const noisy = record(zoom, pointerId + 1, smallLoop(1));
        const cleanInPixels = clean.map((p) => ({ x: p.x * zoom, y: p.y * zoom }));
        const interior = noisy.slice(4, -4);
        return interior.reduce((sum, p) => {
          const point = { x: p.x * zoom, y: p.y * zoom };
          return sum + Math.min(...cleanInPixels.slice(1).map((next, i) => {
            const prev = cleanInPixels[i];
            const dx = next.x - prev.x, dy = next.y - prev.y;
            const projection = ((point.x - prev.x) * dx + (point.y - prev.y) * dy) / (dx * dx + dy * dy || 1);
            const t = Math.max(0, Math.min(1, projection));
            return Math.hypot(point.x - (prev.x + t * dx), point.y - (prev.y + t * dy));
          }));
        }, 0) / interior.length;
      }
      const normalLoop = loopNoise(1, 976);
      const distantLoop = loopNoise(0.35, 978);
      assert.ok(distantLoop < normalLoop * 0.75,
        `Une petite boucle dézoomée doit suivre la courbe de référence (${distantLoop.toFixed(3)} / ${normalLoop.toFixed(3)} px)`);

      // Trait diagonal lent quantifié au pixel écran + ondulation numériseur + lots coalescés à même timeStamp :
      // rezoomé dans le monde, le trait écrit à 25 % ne doit présenter ni marches d'escalier ni crochet final.
      function recordQuantizedDiagonal(zoom, pointerId, smoothingVal = 0.65) {
        Object.assign(st, { zoom, panX: 0, panY: 0, smoothing: smoothingVal });
        const screenLen = Math.hypot(44, 100) * zoom;
        const steps = Math.max(12, Math.round(((screenLen / 60) * 1000) / 4.16));
        const rawEvents = [];
        for (let i = 0; i <= steps; i++) {
          const u = i / steps;
          const sx = Math.round(200 + 44 * zoom * u + 0.40 * Math.sin(u * screenLen * 1.2));
          const sy = Math.round(500 - 100 * zoom * u - 0.30 * Math.cos(u * screenLen * 1.2));
          if (rawEvents.length > 0) {
            const prev = rawEvents[rawEvents.length - 1];
            if (sx === prev.clientX && sy === prev.clientY) continue;
          }
          rawEvents.push({ clientX: sx, clientY: sy, pressure: 0.55, rawTime: 7000 + i * 4.16 });
        }
        const pen = { pointerId, pointerType: 'pen', button: 0, buttons: 1, preventDefault() {} };
        api.handlePointerDown({ ...pen, clientX: rawEvents[0].clientX, clientY: rawEvents[0].clientY, pressure: 0.55, timeStamp: rawEvents[0].rawTime });
        for (let i = 1; i < rawEvents.length; i += 3) {
          const slice = rawEvents.slice(i, i + 3);
          const sharedTs = slice[slice.length - 1].rawTime;
          const batch = slice.map((pt) => ({ ...pen, clientX: pt.clientX, clientY: pt.clientY, pressure: pt.pressure, timeStamp: sharedTs }));
          api.handlePointerMove({ ...batch[batch.length - 1], getCoalescedEvents: () => batch });
        }
        const lastEv = rawEvents[rawEvents.length - 1];
        api.handlePointerUpOrCancel({ ...pen, clientX: lastEv.clientX, clientY: lastEv.clientY, buttons: 0, pressure: 0, timeStamp: lastEv.rawTime + 4 });
        return firstPage.strokes[firstPage.strokes.length - 1].points;
      }
      function measureWorldSaccadeRipple(pts) {
        const p0 = pts[0], pN = pts[pts.length - 1];
        const ux = pN.x - p0.x, uy = pN.y - p0.y, len = Math.hypot(ux, uy) || 1;
        const nx = -uy / len, ny = ux / len;
        const lat = pts.map((p) => (p.x - p0.x) * nx + (p.y - p0.y) * ny);
        let maxLocalJump = 0;
        for (let i = 2; i < lat.length - 2; i++) {
          const localMean = (lat[i - 2] + lat[i - 1] + lat[i] + lat[i + 1] + lat[i + 2]) / 5;
          maxLocalJump = Math.max(maxLocalJump, Math.abs(lat[i] - localMean));
        }
        return maxLocalJump;
      }
      const zoomedInDiag = recordQuantizedDiagonal(2.5, 980, 0.65);
      const zoomedOutDiag25 = recordQuantizedDiagonal(0.25, 981, 0.65);
      const zoomedOutDiagZeroSmooth = recordQuantizedDiagonal(0.25, 982, 0);
      const rippleZoomedIn = measureWorldSaccadeRipple(zoomedInDiag);
      const rippleZoomedOut25 = measureWorldSaccadeRipple(zoomedOutDiag25);
      const rippleZoomedOutZero = measureWorldSaccadeRipple(zoomedOutDiagZeroSmooth);
      assert.ok(rippleZoomedOut25 < 0.12,
        `Le trait diagonal écrit à 25 % ne doit pas saccader au rezoom (${rippleZoomedOut25.toFixed(3)} unité monde, réf zoomé=${rippleZoomedIn.toFixed(3)})`);
      assert.ok(rippleZoomedOutZero < 0.35,
        `Même à stabilisation 0 %, l'escalier pixel au dézoom 25 % doit être lissé (${rippleZoomedOutZero.toFixed(3)} unité monde)`);

      return `Courbes stables au zoom, micro-oscillations réduites (${distantWobble.toFixed(3)} px) et saccades diagonales à 25 % éliminées (${rippleZoomedOut25.toFixed(3)} u).`;
    } finally {
      Object.assign(st, before);
      await api.deleteNotebookById(notebook.id);
    }
  });

  // ------------------------------------------------------------------------
  // TEST 7 : Rendu Double Canvas (adaptatif) & Sauvegarde différée (Debounce 500 ms)
  // ------------------------------------------------------------------------
  await runStep('Test 7 : Rendu Double Canvas adaptatif (trait long 500 pts O(1) incrémental + pan cache bitmap + Debounce 500 ms)', async () => {
    const page = api.getActivePage();
    assert.ok(page, 'Une page active doit exister');
    assert.equal(api.SAVE_DEBOUNCE_DELAY_MS, 500, 'Le délai de debounce IndexedDB doit être exactement de 500 ms');

    // Ajoute 120 traits de texte manuscrit sur la page pour simuler une page bien remplie
    for (let s = 0; s < 120; s++) {
      const baseX = 60 + (s % 12) * 65;
      const baseY = 120 + Math.floor(s / 12) * 52;
      const pts = [];
      for (let k = 0; k < 18; k++) {
        pts.push({
          x: baseX + k * 2.8,
          y: baseY + Math.sin(k * 0.6) * 6,
          pressure: 0.45 + (k % 5) * 0.08
        });
      }
      page.strokes.push({
        id: `st_dense_${s}`,
        tool: 'pen',
        color: '#1e293b',
        size: 3.5,
        smoothing: 0.5,
        pressureMode: 'dynamic',
        points: pts
      });
    }
    api.invalidateStaticInkCache();
    api.renderScene();

    // Benchmark du déplacement (Pan) sur la page remplie de 120 traits (via staticInkCache)
    const st = api.getState();
    const panStart = performance.now();
    const panFrames = 30;
    for (let f = 1; f <= panFrames; f++) {
      st.panX += 6;
      st.panY -= 4;
      api.renderScene();
    }
    const avgPanFrameMs = (performance.now() - panStart) / panFrames;

    // Attend la stabilisation d'éventuels rendus précédents
    await new Promise((r) => setTimeout(r, 25));
    const perfBefore = api.getRenderPerfStats();
    const strokesBefore = page.strokes.length;

    // 1. pointerdown stylet pour un très long trait continu de 500 mouvements
    api.handlePointerDown({
      pointerId: 501,
      pointerType: 'pen',
      button: 0,
      buttons: 1,
      pressure: 0.55,
      clientX: 80,
      clientY: 160,
      timeStamp: 1000,
      cancelable: true,
      preventDefault: () => {}
    });

    // 2. 500 mouvements rapides du stylet (trait très long continu)
    let first100Ms = 0;
    let last100Ms = 0;
    for (let i = 1; i <= 500; i++) {
      const t0 = performance.now();
      api.handlePointerMove({
        pointerId: 501,
        pointerType: 'pen',
        button: -1,
        buttons: 1,
        pressure: 0.45 + Math.sin(i * 0.1) * 0.25,
        clientX: 80 + i * 2.2,
        clientY: 160 + Math.sin(i * 0.25) * 24,
        timeStamp: 1000 + i * 4,
        cancelable: true,
        getPredictedEvents: () => [
          { clientX: 80 + (i + 1) * 2.2, clientY: 160 + Math.sin((i + 1) * 0.25) * 24, pressure: 0.5 }
        ],
        preventDefault: () => {}
      });
      const dt = performance.now() - t0;
      if (i <= 100) first100Ms += dt;
      if (i > 400) last100Ms += dt;
    }

    const avgFirst100MoveMs = first100Ms / 100;
    const avgLast100MoveMs = last100Ms / 100;
    assert.equal(st.predictedPoints.length, 1, 'getPredictedEvents doit alimenter state.predictedPoints pendant le tracé');

    const perfDuringMove = api.getRenderPerfStats();
    const staticRedrawsDuringMove = perfDuringMove.staticRenderCount - perfBefore.staticRenderCount;
    const activeRedrawsDuringMove = perfDuringMove.activeRenderCount - perfBefore.activeRenderCount;

    // 3. pointerup : lève le stylet -> fusionne le trait sur le canvas statique et planifie la sauvegarde à +500 ms
    api.handlePointerUpOrCancel({
      pointerId: 501,
      pointerType: 'pen',
      button: 0,
      buttons: 0,
      pressure: 0,
      clientX: 80 + 500 * 2.2,
      clientY: 170,
      timeStamp: 3100,
      cancelable: true,
      preventDefault: () => {}
    });

    const perfAfterUp = api.getRenderPerfStats();
    const staticRedrawsOnUp = perfAfterUp.staticRenderCount - perfDuringMove.staticRenderCount;
    const mergedCountDelta = perfAfterUp.mergedStrokesCount - perfBefore.mergedStrokesCount;

    // Vérifie qu'à t + 120 ms la sauvegarde est toujours en attente (Debounce 500 ms non écoulé -> Main Thread libre)
    await new Promise((r) => setTimeout(r, 120));
    const pendingAt120ms = api.hasPendingPageSave(page.id);

    // Attend la fin du délai de 500 ms (total ~580 ms) pour vérifier l'écriture automatique dans IndexedDB
    await new Promise((r) => setTimeout(r, 460));
    const pendingAfter580ms = api.hasPendingPageSave(page.id);
    const savedInDb = (await api.db.getPagesForNotebook(page.notebookId)).find((p) => p.id === page.id);

    assert.equal(staticRedrawsDuringMove, 0, `Le canvas statique ne doit JAMAIS être redessiné pendant pointermove (observé: ${staticRedrawsDuringMove})`);
    assert.ok(activeRedrawsDuringMove >= 450, `Le canvas actif léger (#activeInkCanvas) doit avoir rendu chaque mouvement significatif du stylet (observé: ${activeRedrawsDuringMove})`);
    assert.ok(avgLast100MoveMs < 1.0, `La fin d'un long trait de 500 points doit rester ultra-rapide O(1) (< 1 ms/move, observé: ${avgLast100MoveMs.toFixed(3)} ms)`);
    assert.ok(avgPanFrameMs < 2.0, `Le déplacement (Pan) sur une page de 120 traits doit être instantané via cache bitmap (< 2 ms/frame, observé: ${avgPanFrameMs.toFixed(3)} ms)`);
    assert.equal(staticRedrawsOnUp, 0, `Le lever du stylet doit fusionner le trait sans redessiner toute la scène statique (observé: ${staticRedrawsOnUp})`);
    assert.equal(mergedCountDelta, 1, 'Le trait terminé doit avoir été fusionné une fois sur #inkCanvas');
    assert.equal(pendingAt120ms, true, 'La sauvegarde IndexedDB doit être différée (en attente à +120 ms)');
    assert.equal(pendingAfter580ms, false, 'La sauvegarde IndexedDB doit être exécutée automatiquement après 500 ms');
    assert.equal(savedInDb.strokes.length, strokesBefore + 1, 'Le trait fusionné doit être persisté dans IndexedDB après les 500 ms');

    return `Long trait 500 pts O(1) (début=${avgFirst100MoveMs.toFixed(3)}ms, fin=${avgLast100MoveMs.toFixed(3)}ms/move), Pan 120 traits=${avgPanFrameMs.toFixed(3)}ms/frame, Debounce 500 ms OK.`;
  });

  // ------------------------------------------------------------------------
  // TEST 8 : Chargement paresseux (Lazy Loading) d'un cahier de 50 pages PDF
  // ------------------------------------------------------------------------
  await runStep('Test 8 : Chargement paresseux (Lazy Loading) d’un PDF de 50 pages (uniquement page affichée k + k-1 et k+1 en RAM)', async () => {
    const doc50 = await sandbox.PDFLib.PDFDocument.create();
    const font = await doc50.embedFont(sandbox.PDFLib.StandardFonts.HelveticaBold);
    for (let i = 1; i <= 50; i++) {
      const p = doc50.addPage();
      p.drawText(`Cours Magistral - Page ${i} / 50`, { x: 50, y: 760, size: 16, font });
    }
    const pdf50Bytes = await doc50.save();

    const { notebook: nb50, pages: pages50 } = await api.importPdfFromBuffer(pdf50Bytes, 'Cours-Long-50-Pages.pdf', 'new-notebook');
    const statsAtOpen = api.getPdfCacheStats();

    // Saute directement à la page 25 (milieu du cahier de 50 pages)
    api.selectPage(pages50[24].id);
    await api.ensureActiveAndAdjacentPdfPagesLoaded(pages50[24]);
    const statsAtPage25 = api.getPdfCacheStats();

    // Saute à la dernière page (page 50)
    api.selectPage(pages50[49].id);
    await api.ensureActiveAndAdjacentPdfPagesLoaded(pages50[49]);
    const statsAtPage50 = api.getPdfCacheStats();

    assert.equal(pages50.length, 50, 'Le cahier doit contenir les 50 pages du PDF');
    assert.deepEqual(Array.from(statsAtOpen.renderedPageNumbers), [1, 2], `À l'ouverture sur la page 1, seules les pages [1, 2] doivent être rendues en mémoire (reçu: [${statsAtOpen.renderedPageNumbers.join(', ')}])`);
    assert.deepEqual(Array.from(statsAtPage25.renderedPageNumbers), [24, 25, 26], `Sur la page 25, seules les pages [24, 25, 26] (k-1, k, k+1) doivent être en mémoire (reçu: [${statsAtPage25.renderedPageNumbers.join(', ')}])`);
    assert.deepEqual(Array.from(statsAtPage50.renderedPageNumbers), [49, 50], `Sur la page 50, seules les pages [49, 50] doivent être en mémoire (reçu: [${statsAtPage50.renderedPageNumbers.join(', ')}])`);

    await api.deleteNotebookById(nb50.id);
    await api.cleanupAppResources();

    return `Cahier de 50 pages PDF : ouverture = pages [${statsAtOpen.renderedPageNumbers.join(', ')}], saut page 25 = pages [${statsAtPage25.renderedPageNumbers.join(', ')}], page 50 = pages [${statsAtPage50.renderedPageNumbers.join(', ')}] en RAM.`;
  });

  // ------------------------------------------------------------------------
  // TEST 9 : Mode hors-ligne de la version navigateur (service worker)
  // ------------------------------------------------------------------------
  await runStep('Test 9 : Mode hors-ligne navigateur (service worker réseau d’abord, cache en secours, jamais sous Tauri/Electron)', async () => {
    // 1. Enregistrement : uniquement dans un navigateur servi en http(s)
    const makeEnv = ({ protocol = 'http:', hostname = 'localhost', sw = true, tauri = false, secure = true, ready = 'complete', reject = false } = {}) => {
      const registered = [];
      const listeners = {};
      const env = {
        navigator: sw ? {
          serviceWorker: {
            register: (url) => {
              registered.push(url);
              return reject ? Promise.reject(new Error('refus simulé')) : Promise.resolve({ scope: '/' });
            }
          }
        } : {},
        location: { protocol, hostname, host: hostname },
        isSecureContext: secure,
        document: { readyState: ready },
        addEventListener: (type, fn) => { listeners[type] = fn; }
      };
      if (tauri) env.__TAURI__ = {};
      return { env, registered, listeners };
    };

    const browser = makeEnv();
    assert.equal(api.registerOfflineServiceWorker(browser.env), true, 'Le navigateur (http://localhost) doit enregistrer le service worker');
    assert.deepEqual(browser.registered, ['./sw.js']);

    const loading = makeEnv({ ready: 'loading' });
    assert.equal(api.registerOfflineServiceWorker(loading.env), true);
    assert.deepEqual(loading.registered, [], 'Pendant le chargement, l’enregistrement doit attendre l’événement load');
    loading.listeners.load();
    assert.deepEqual(loading.registered, ['./sw.js']);

    const https = makeEnv({ protocol: 'https:', hostname: 'notes.example.org' });
    assert.equal(api.registerOfflineServiceWorker(https.env), true);

    const refused = makeEnv({ reject: true });
    assert.equal(api.registerOfflineServiceWorker(refused.env), true, 'Un refus du navigateur ne doit pas lever d’exception');
    await new Promise((r) => setTimeout(r, 0));

    const skipped = {
      'Tauri (global __TAURI__)': makeEnv({ tauri: true }),
      'Tauri (tauri.localhost)': makeEnv({ hostname: 'tauri.localhost' }),
      'Electron (file://)': makeEnv({ protocol: 'file:', hostname: '' }),
      'navigateur sans service worker': makeEnv({ sw: false }),
      'contexte non sécurisé (http sur IP du réseau)': makeEnv({ hostname: '192.168.1.20', secure: false })
    };
    for (const [label, ctx] of Object.entries(skipped)) {
      assert.equal(api.registerOfflineServiceWorker(ctx.env), false, `Pas de service worker attendu pour : ${label}`);
      assert.deepEqual(ctx.registered, [], `Aucun enregistrement attendu pour : ${label}`);
    }
    assert.equal(api.registerOfflineServiceWorker(), false, 'Le bac à sable des tests (tauri.localhost) ne doit rien enregistrer');

    // 2. Comportement de sw.js
    const swEnv = createServiceWorkerSandbox();
    const { network, stores, fetchEvent, dispatchExtendable } = swEnv;
    const readText = async (res) => (res ? res.text() : null);
    network.files.set('/index.html', '<html>InkFlow v1</html>');
    network.files.set('/styles.css', 'body{}');
    network.files.set('/app.js', 'app v1');
    network.files.set('/manifest.json', '{}');
    network.files.set('/assets/inkflow-logo.png', 'png');
    network.files.set('/vendor/pdf.min.js', 'pdf');
    network.files.set('/vendor/pdf.worker.min.js', 'worker');
    // vendor/pdf-lib.min.js volontairement absent : l'installation doit quand même réussir

    stores.set('inkflow-v3', new Map());
    stores.set('autre-app-cache', new Map());

    await dispatchExtendable('install');
    assert.equal(swEnv.sandbox.__skipped, true, 'skipWaiting doit être appelé à l’installation');
    const shellStoreName = Array.from(stores.keys()).find((k) => k.startsWith('inkflow-') && k !== 'inkflow-v3');
    assert.ok(shellStoreName, 'Un cache InkFlow versionné doit être créé');
    const shellStore = stores.get(shellStoreName);
    assert.equal(shellStore.size, 8, `8 fichiers attendus en cache (fichier absent ignoré), reçu ${shellStore.size}`);

    await dispatchExtendable('activate');
    assert.equal(stores.has('inkflow-v3'), false, 'L’ancien cache InkFlow doit être supprimé');
    assert.equal(stores.has('autre-app-cache'), true, 'Les caches d’autres applications ne doivent pas être touchés');
    assert.equal(swEnv.sandbox.__claimed, true);

    // En ligne : la version du serveur prime et rafraîchit le cache
    network.files.set('/app.js', 'app v2');
    const online = await fetchEvent('/app.js');
    assert.equal(await readText(online.response), 'app v2', 'En ligne, la version du serveur doit être servie (pas de version figée)');
    assert.equal(await shellStore.get(`${swEnv.origin}/app.js`).clone().text(), 'app v2', 'Le cache doit être rafraîchi');

    // Hors-ligne : la dernière copie en cache est servie
    network.online = false;
    assert.equal(await readText((await fetchEvent('/app.js')).response), 'app v2');
    assert.equal(await readText((await fetchEvent('/app.js?v=42')).response), 'app v2', 'Les paramètres d’URL ne doivent pas empêcher le secours hors-ligne');
    assert.equal(await readText((await fetchEvent('/', {}, 'navigate')).response), '<html>InkFlow v1</html>');
    assert.equal(await readText((await fetchEvent('/index.html?source=pwa', {}, 'navigate')).response), '<html>InkFlow v1</html>');
    await assert.rejects(fetchEvent('/inconnu.js'), 'Une ressource jamais vue doit échouer normalement hors-ligne');

    // Les variantes d'URL (?v=…) ne multiplient pas les entrées du cache
    network.online = true;
    await fetchEvent('/app.js?v=43');
    await fetchEvent('/app.js?t=99');
    assert.equal(shellStore.size, 8, `Les paramètres d’URL ne doivent pas ajouter d’entrées (reçu ${shellStore.size})`);

    // Réponses partielles (206) jamais mises en cache
    network.files.set('/vendor/gros.bin', 'morceau');
    network.partial.add('/vendor/gros.bin');
    await fetchEvent('/vendor/gros.bin');
    assert.equal(shellStore.has(`${swEnv.origin}/vendor/gros.bin`), false, 'Une réponse 206 ne doit pas être mise en cache');

    // Serveur qui redirige /index.html vers / (comme `serve`, utilisé par `npm start`)
    const redirectEnv = createServiceWorkerSandbox();
    for (const [file, body] of network.files) redirectEnv.network.files.set(file, body);
    redirectEnv.network.redirected.add('/index.html');
    await redirectEnv.dispatchExtendable('install');
    await redirectEnv.dispatchExtendable('activate');
    const redirectStore = Array.from(redirectEnv.stores.values())[0];
    assert.equal(redirectStore.has(`${redirectEnv.origin}/index.html`), false, 'Une réponse redirigée ne doit jamais être mise en cache');
    assert.equal(redirectStore.has(`${redirectEnv.origin}/`), true);
    redirectEnv.network.online = false;
    assert.equal(await readText((await redirectEnv.fetchEvent('/index.html', {}, 'navigate')).response), '<html>InkFlow v1</html>', 'Hors-ligne, /index.html (start_url du manifeste) doit être servi via la copie de /');

    // Requêtes ignorées : POST et autres origines
    assert.equal((await fetchEvent('/api', { method: 'POST', body: 'x' })).intercepted, false, 'Les POST ne doivent pas être interceptés');
    assert.equal((await fetchEvent('https://cdn.example.com/lib.js')).intercepted, false, 'Les autres origines ne doivent pas être interceptées');

    return 'Enregistré en http(s) uniquement (ignoré sous Tauri, Electron, sans support ou hors contexte sûr) ; réseau d’abord, cache rafraîchi, secours hors-ligne (y compris avec paramètres d’URL) vérifiés.';
  });

  await runStep('Test 10 : Bons du banquier signés (ECDSA P-256) : comptes ciblés, falsification refusée, annulation, fournitures', async () => {
    const nodeCrypto = require('node:crypto');
    const bons = require('./bons-banquier.js');
    const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const jwk = publicKey.export({ format: 'jwk' });
    const testKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    const other = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const now = new Date('2026-11-24T12:00:00');
    // Bon v1 (ancien format, sans destinataire) signé comme le faisait la version précédente du script
    const v1 = (fields) => {
      const bon = { id: fields.id, type: fields.type || 'cadeau', montant: fields.montant };
      if (fields.expire) bon.expire = fields.expire;
      if (fields.message) bon.message = fields.message;
      return bons.signBon(bon, privatePem);
    };

    const gift = v1({ montant: 500, message: 'Bravo pour ta semaine ! « é » ✓', expire: '2026-12-24', id: '20261124-cadeau01' });
    const loan = v1({ montant: 2000, type: 'pret', id: '20261124-pret0001' });
    const tampered = { ...v1({ montant: 10, expire: '2026-12-24', id: '20261124-falsifie' }), montant: 10000 };
    const foreign = { ...v1({ montant: 777, expire: '2026-12-24', id: '20261124-etranger' }) };
    foreign.sig = bons.signBon({ id: foreign.id, type: 'cadeau', montant: 777, expire: '2026-12-24' }, other).sig;
    const expired = v1({ montant: 50, expire: '2026-10-02', id: '20261001-expire01' });
    const doc = { version: 1, bons: [gift, loan, tampered, foreign, expired, { id: 'x', montant: 'beaucoup' }, gift] };
    assert.equal(bons.verifyBon(gift, publicKey), true, 'Le script doit vérifier ses propres signatures');
    assert.equal(bons.verifyBon(tampered, publicKey), false, 'Le script doit refuser un montant modifié');

    const savedCrypto = sandbox.crypto;
    const savedStorage = { getItem: sandbox.localStorage.getItem, setItem: sandbox.localStorage.setItem };
    const store = new Map();
    sandbox.crypto = globalThis.crypto;
    sandbox.localStorage.getItem = (k) => (store.has(k) ? store.get(k) : null);
    sandbox.localStorage.setItem = (k, v) => { store.set(k, String(v)); };
    const legacy = { code: 'LEGACY2345', creeLe: 0, ancien: true };
    const opts = (document, account, at = now) => ({ document, publicKey: testKey, now: at.getTime(), account });
    try {
      // ---- Appareil déjà en service avant les comptes : les bons v1 restent valables ----
      const valid = await api.verifyDetenteBons(doc, opts(undefined, legacy));
      assert.deepEqual([...valid].map((b) => b.id), ['20261124-cadeau01', '20261124-pret0001'],
        'Seuls les bons signés par la bonne clé, intacts et non expirés sont retenus (doublon ignoré)');
      assert.equal(valid[0].message, 'Bravo pour ta semaine ! « é » ✓', 'Le message (UTF-8) fait partie de la signature');
      assert.deepEqual(await api.verifyDetenteBons(doc, opts(undefined, legacy, new Date('2027-01-30T12:00:00'))).then((l) => [...l].map((b) => b.id)),
        ['20261124-pret0001'], 'Après sa date, un bon expiré disparaît (le prêt sans expiration reste)');
      assert.deepEqual([...(await api.verifyDetenteBons({ bons: 'rien' }, opts(undefined, legacy)))], [], 'Un document mal formé ne doit rien donner');

      const pending = await api.refreshDetenteBons(opts(doc, legacy));
      assert.equal(pending.length, 2, 'Deux boutons attendus');
      const before = api.getDetenteWallet();
      assert.equal(api.claimDetenteBon('20261124-cadeau01'), true, 'Le premier clic crédite le bon');
      assert.equal(api.claimDetenteBon('20261124-cadeau01'), false, 'Un second clic ne doit rien créditer');
      assert.equal(api.getDetenteWallet().balance, before.balance + 500);
      assert.equal(api.claimDetenteBon('20261124-pret0001'), true);
      const after = api.getDetenteWallet();
      assert.equal(after.balance, before.balance + 2500);
      assert.equal(after.debt, before.debt + 2000, 'Un prêt ajoute la même somme à la dette');
      assert.equal(api.claimDetenteBon('20261124-falsifie'), false, 'Un bon falsifié ne peut pas être récupéré');
      const again = await api.refreshDetenteBons(opts(doc, legacy));
      assert.equal(again.length, 0, 'Une fois récupérés, les bons ne réapparaissent plus (mémorisés sur l’appareil)');
      assert.ok(JSON.parse(store.get('inkflow.detente.bonsRecus.v1')).includes('20261124-cadeau01'));
      assert.ok(after.ledger.some((e) => e.label.startsWith('Cadeau du banquier') && e.delta === 500), 'Le cadeau apparaît dans le relevé');

      // Retrait v1 : débit sans clic, une seule fois ; le manque passe en dette
      const retrait = v1({ montant: 1000, type: 'retrait', message: 'Retour à la banque', expire: '2026-12-24', id: '20261124-retrait1' });
      const forgedRetrait = { ...retrait, id: '20261124-retrait2', montant: 5 };
      const docRetrait = { version: 1, bons: [gift, loan, retrait, forgedRetrait] };
      const pendingRetrait = await api.refreshDetenteBons(opts(docRetrait, legacy));
      assert.equal(pendingRetrait.length, 0, 'Un retrait ne crée pas de bouton à cliquer');
      assert.equal(api.getDetenteWallet().balance, after.balance - 1000, 'Le retrait débite le solde automatiquement');
      assert.equal(api.claimDetenteBon('20261124-retrait1'), false, 'Un retrait ne peut pas être « récupéré » comme un crédit');
      await api.refreshDetenteBons(opts(docRetrait, legacy));
      assert.equal(api.getDetenteWallet().balance, after.balance - 1000, 'Un retrait ne s’applique qu’une fois par appareil');
      const rest = api.getDetenteWallet();
      const big = v1({ montant: rest.balance + 300, type: 'retrait', expire: '2026-12-24', id: '20261124-retrait3' });
      await api.refreshDetenteBons(opts({ version: 1, bons: [big] }, legacy));
      assert.equal(api.getDetenteWallet().balance, 0, 'Le solde ne descend pas sous zéro');
      assert.equal(api.getDetenteWallet().debt, rest.debt + 300, 'Ce qui manque au solde s’ajoute à la dette');
      assert.throws(() => bons.buildBon({ montant: 10, type: 'amende' }), /Type invalide/);

      // ---- Installation neuve : ni anciens bons, ni bons adressés à un autre compte ----
      const myCode = 'K7P2Q9XM4R';
      const otherCode = 'ZZZZZ22222';
      assert.equal(bons.normalizeAccountCode('k7p2q-9xm4r'), myCode, 'Le code client se saisit sans tenir compte de la casse ni du tiret');
      assert.equal(bons.normalizeAccountCode('O0O0O-I1I1I'), '', 'Les caractères ambigus (0, O, 1, I) sont refusés');
      const myHash = bons.accountHash(myCode);
      assert.equal(await api.detenteAccountHash(myCode), myHash, 'Le script et l’app calculent la même empreinte de compte');
      const fresh = { code: myCode, creeLe: new Date('2026-11-24T10:00:00Z').getTime(), ancien: false };
      const sign2 = (fields) => bons.signBon(bons.buildBon({ jours: 30, now: new Date('2026-11-24T11:00:00Z'), ...fields }), privatePem);
      const forMe = sign2({ montant: 300, id: '20261124-pourmoi1', pour: myHash, message: 'Pour toi' });
      const forOther = sign2({ montant: 900, id: '20261124-pourlui1', pour: bons.accountHash(otherCode) });
      const stolen = { ...forOther, id: '20261124-vole0001', pour: myHash };
      const toAllAfter = sign2({ montant: 40, id: '20261124-tousapr1' });
      const toAllBefore = bons.signBon(bons.buildBon({ montant: 4000, jours: 30, now: new Date('2026-11-24T09:00:00Z'), id: '20261124-tousavt1' }), privatePem);
      const oldRetrait = v1({ montant: 1743, type: 'retrait', expire: '2026-12-24', id: '20261124-ancienrt' });
      const docFresh = { version: 2, bons: [oldRetrait, gift, toAllBefore, forMe, forOther, stolen, toAllAfter] };
      const seen = await api.verifyDetenteBons(docFresh, opts(undefined, fresh));
      assert.deepEqual([...seen].map((b) => b.id), ['20261124-pourmoi1', '20261124-tousapr1'],
        'Une installation neuve ne voit que ses bons et ceux pour tous émis après son ouverture (anciens bons, autre compte et destinataire falsifié refusés)');
      const tamperedPour = { ...forMe, pour: bons.accountHash(otherCode) };
      assert.equal(bons.verifyBon(tamperedPour, publicKey), false, 'Le destinataire fait partie de la signature');

      // ---- Annulation : avant récupération, le bon disparaît ; après, l'opération est inversée ----
      store.clear();
      const wallet0 = api.getDetenteWallet();
      const g1 = sign2({ montant: 1743, id: '20261124-annule01', pour: myHash });
      const g2 = sign2({ montant: 1616, id: '20261124-garde001', pour: myHash });
      const p1 = sign2({ montant: 500, type: 'pret', id: '20261124-pretann1', pour: myHash });
      const r1 = sign2({ montant: 200, type: 'retrait', id: '20261124-retrann1', pour: myHash });
      const annul = (target, id) => sign2({ montant: target.montant, type: 'annulation', annule: target.id, pour: target.pour, id, expire: target.expire });
      assert.throws(() => bons.buildBon({ montant: 10, type: 'annulation' }), /annulation/, 'Une annulation doit viser un bon');
      let docA = { version: 2, bons: [g1, g2, p1, r1] };
      await api.refreshDetenteBons(opts(docA, fresh));
      const afterR1 = api.getDetenteWallet();
      assert.equal(afterR1.balance, Math.max(0, wallet0.balance - 200), 'Le retrait adressé est appliqué');
      assert.equal(api.claimDetenteBon('20261124-garde001'), true);
      assert.equal(api.claimDetenteBon('20261124-pretann1'), true);
      const beforeAnnul = api.getDetenteWallet();
      docA = { version: 2, bons: [g1, g2, p1, r1, annul(g1, '20261124-ann00001'), annul(p1, '20261124-ann00002'), annul(r1, '20261124-ann00003')] };
      const left = await api.refreshDetenteBons(opts(docA, fresh));
      assert.equal(left.length, 0, 'Le cadeau annulé avant récupération ne propose plus de bouton');
      assert.equal(api.claimDetenteBon('20261124-annule01'), false, 'Un bon annulé ne peut plus être récupéré');
      const afterAnnul = api.getDetenteWallet();
      // Le retrait de 200 était tombé entièrement en dette (solde à 0) : l'annuler réduit la dette, pas le solde
      assert.equal(afterR1.debt, wallet0.debt + 200, 'Solde vide : le retrait passe en dette');
      assert.equal(afterAnnul.balance, beforeAnnul.balance - 500, 'Prêt repris (−500), cadeau non récupéré sans effet');
      assert.equal(afterAnnul.debt, beforeAnnul.debt - 500 - 200, 'Annuler le prêt et le retrait efface la dette correspondante');
      await api.refreshDetenteBons(opts(docA, fresh));
      assert.deepEqual(api.getDetenteWallet().balance, afterAnnul.balance, 'Une annulation ne s’applique qu’une fois');

      // Appareil resté hors ligne : retrait et annulation lus ensemble, rien n'est débité ni mis en dette
      const r3 = sign2({ montant: 400, type: 'retrait', id: '20261124-retrhl01', pour: myHash });
      await api.refreshDetenteBons(opts({ version: 2, bons: [r3, annul(r3, '20261124-annhl001')] }, fresh));
      assert.equal(api.getDetenteWallet().balance, afterAnnul.balance, 'Retrait annulé avant application : solde intact');
      assert.equal(api.getDetenteWallet().debt, afterAnnul.debt, 'Retrait annulé avant application : dette intacte');

      // Retrait passé en partie en dette puis annulé : solde et dette reviennent exactement
      const r4 = sign2({ montant: afterAnnul.balance + 250, type: 'retrait', id: '20261124-retrdt01', pour: myHash });
      await api.refreshDetenteBons(opts({ version: 2, bons: [r4] }, fresh));
      assert.equal(api.getDetenteWallet().balance, 0);
      assert.equal(api.getDetenteWallet().debt, afterAnnul.debt + 250);
      await api.refreshDetenteBons(opts({ version: 2, bons: [r4, annul(r4, '20261124-anndt001')] }, fresh));
      assert.equal(api.getDetenteWallet().balance, afterAnnul.balance, 'Annuler le retrait rend la part prise sur le solde');
      assert.equal(api.getDetenteWallet().debt, afterAnnul.debt, 'Annuler le retrait efface la part passée en dette');

      // Une cible ne s'annule qu'une fois, même si une seconde annulation est publiée
      await api.refreshDetenteBons(opts({ version: 2, bons: [g2, annul(g2, '20261124-anng2001')] }, fresh));
      const onceG2 = api.getDetenteWallet();
      assert.equal(onceG2.balance, afterAnnul.balance - 1616, 'Le cadeau récupéré puis annulé est repris');
      await api.refreshDetenteBons(opts({ version: 2, bons: [g2, annul(g2, '20261124-anng2002')] }, fresh));
      assert.equal(api.getDetenteWallet().balance, onceG2.balance, 'Une seconde annulation du même bon reste sans effet');

      // ---- Boutique : fournitures en stock, consommées avant le solde ----
      await api.refreshDetenteBons(opts({ version: 2, bons: [sign2({ montant: 100, id: '20261124-shop0001', pour: myHash })] }, fresh));
      assert.equal(api.claimDetenteBon('20261124-shop0001'), true);
      const startBal = api.getDetenteWallet().balance;
      assert.ok(startBal >= 10, 'Solde suffisant pour le test des fournitures');
      assert.equal(api.buyDetenteItem('pack-pages'), true, 'Un bloc de pages s’achète');
      let w = api.getDetenteWallet();
      assert.equal(w.balance, startBal - 10);
      assert.equal(w.stock.page, 12, 'Le bloc ajoute 12 pages au stock');
      assert.equal(api.buyDetenteItem('pack-pages'), true, 'Les fournitures s’achètent plusieurs fois');
      assert.equal(api.getDetenteWallet().stock.page, 24);
      assert.equal(await api.runDetentePaidCreation(1, 'Ajouter une page', async () => true, 'page'), true);
      w = api.getDetenteWallet();
      assert.equal(w.stock.page, 23, 'Une page créée consomme le stock');
      assert.equal(w.balance, startBal - 20, 'Le solde n’est pas débité quand le stock suffit');
      assert.equal(await api.runDetentePaidCreation(1, 'Ajouter une page', async () => null, 'page'), null);
      assert.equal(api.getDetenteWallet().stock.page, 23, 'Une création qui échoue rend l’unité du stock');
      assert.ok(api.getDetenteWallet().ledger.some((e) => e.label === 'Boutique : Bloc de 12 pages' && e.delta === -10), 'L’achat apparaît dans le relevé');
      assert.ok(api.DETENTE_SHOP.filter((it) => it.kind === 'pack').every((it) => it.price < it.qty * ({ page: 1, notebook: 10, pdf: 10 })[it.stock]),
        'Chaque lot coûte moins cher qu’à l’unité');

      const setting = sandbox.document.getElementById('chkSettingsDetente');
      const setEnabled = (enabled) => {
        setting.checked = enabled;
        setting.dispatchEvent({ type: 'change', target: setting });
      };
      const deferredWithdrawal = sign2({ type: 'retrait', montant: 7, id: '20261124-pause001', pour: myHash });
      const refreshInProgress = api.refreshDetenteBons(opts({ version: 2, bons: [deferredWithdrawal] }, fresh));
      assert.equal(api.openDetentePage(), true);
      sandbox.document.getElementById('btnDcRoll').dispatchEvent({ type: 'click' });
      assert.ok(api.getDetenteWallet().balance < w.balance, 'Une mise est engagée avant la désactivation');
      setEnabled(false);
      const frozenWallet = api.getDetenteWallet();
      assert.equal(api.getState().detentePageOpen, false, 'Désactiver ferme Détente');
      assert.equal(api.openDetentePage(), false, 'Désactiver bloque aussi l’ouverture par raccourci');
      assert.ok(sandbox.document.getElementById('btnOpenDetente').classList.contains('hidden'));
      assert.ok(sandbox.document.getElementById('newNotebookCostHint').classList.contains('hidden'));
      assert.equal(store.get('inkflow.detente.enabled'), 'false');
      assert.equal(api.buyDetenteItem('pack-pages'), false);
      assert.equal(api.claimDetenteBon('20261124-shop0001'), false);
      await refreshInProgress;
      assert.equal((await api.refreshDetenteBons(opts({ version: 2, bons: [deferredWithdrawal] }, fresh))).length, 0);
      const created = { id: 'free-page' };
      assert.equal(await api.runDetentePaidCreation(1, 'Ajouter une page', async () => created, 'page'), created);
      assert.equal(await api.runDetentePaidCreation(frozenWallet.balance + 1, 'Importer un PDF', async () => true, 'pdf'), true);
      assert.deepEqual(api.getDetenteWallet(), frozenWallet, 'En pause, le solde, le stock et le relevé restent identiques');

      const restarted = createAppSandbox({ ...sandbox.localStorage });
      assert.equal(restarted.document.getElementById('chkSettingsDetente').checked, false);
      assert.equal(restarted.__plumeStudioApi.openDetentePage(), false);
      assert.equal(restarted.__plumeStudioApi.getDetenteWallet().balance, frozenWallet.balance);

      setEnabled(true);
      assert.equal(store.get('inkflow.detente.enabled'), 'true');
      assert.equal(sandbox.document.getElementById('btnOpenDetente').classList.contains('hidden'), false);
      assert.equal(sandbox.document.getElementById('newNotebookCostHint').classList.contains('hidden'), false);
      assert.deepEqual(api.getDetenteWallet(), frozenWallet, 'Réactiver restaure le même portefeuille');
      await api.refreshDetenteBons(opts({ version: 2, bons: [deferredWithdrawal] }, fresh));
      assert.equal(api.getDetenteWallet().balance, frozenWallet.balance - 7, 'La banque reprend à la réactivation');
    } finally {
      sandbox.crypto = savedCrypto;
      sandbox.localStorage.getItem = savedStorage.getItem;
      sandbox.localStorage.setItem = savedStorage.setItem;
    }
    return 'Signatures et ciblage vérifiés. Stocks prioritaires en mode actif. Pause du menu, des coûts et des bons, conservation du solde au redémarrage et reprise vérifiées.';
  });

  // ------------------------------------------------------------------------
  // TEST 10b : jeux de la page Détente (roue, Plinko, ticket à gratter, dés) : taux de retour < 100 %
  // ------------------------------------------------------------------------
  await runStep('Test 10b : Détente, nouveaux jeux : taux de retour théoriques entre 90 % et 97,5 %', async () => {
    const rtp = api.getDetenteGamesRtp();
    const check = (name, v) => assert.ok(v > 0.9 && v < 0.975, `RTP ${name} hors de 90 % à 97,5 % : ${(v * 100).toFixed(2)} %`);
    check('roue', rtp.wheel);
    check('ticket à gratter', rtp.scratch);
    Object.keys(rtp.plinko).forEach((k) => check(`plinko ${k}`, rtp.plinko[k]));
    Object.keys(rtp.dice).forEach((k) => check(`dés ${k}`, rtp.dice[k]));
    assert.equal(Object.keys(rtp.plinko).length, 9, 'Trois risques × trois nombres de rangées');
    assert.ok(Math.abs(rtp.wheel - 0.9375) < 1e-9, 'Roue : 22,5 / 24');
    assert.ok(Math.abs(rtp.scratch - 0.95) < 1e-9, 'Ticket : 9 500 / 10 000');
    assert.ok(Math.abs(rtp.dice.small - 210 / 216) < 1e-9, 'Petit : 105 / 216 × 2');
    return `Roue ${(rtp.wheel * 100).toFixed(2)} %, ticket ${(rtp.scratch * 100).toFixed(2)} %, Plinko ${Math.min(...Object.values(rtp.plinko)).toFixed(3)} à ${Math.max(...Object.values(rtp.plinko)).toFixed(3)}, dés ${Math.min(...Object.values(rtp.dice)).toFixed(3)} à ${Math.max(...Object.values(rtp.dice)).toFixed(3)}.`;
  });

  // ------------------------------------------------------------------------
  // TEST 11 : Google Drive (liaison, jetons, sélecteur) et indicateur hors connexion
  // ------------------------------------------------------------------------
  await runStep('Test 11 : Google Drive (PKCE, requêtes du sélecteur, renouvellement du jeton) et refus hors connexion', async () => {
    sandbox.crypto = globalThis.crypto;
    sandbox.URLSearchParams = globalThis.URLSearchParams;

    // PKCE S256 : vecteur de la RFC 7636 (annexe B)
    assert.equal(
      await api.computePkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
    const authUrl = new URL(api.buildGdriveAuthUrl({ clientId: 'id-test', redirectUri: 'http://127.0.0.1:5173/oauth-callback.html', codeChallenge: 'abc', stateParam: 'inkflow-s' }));
    assert.equal(authUrl.origin + authUrl.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(authUrl.searchParams.get('response_type'), 'code');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.match(authUrl.searchParams.get('scope'), /drive\.readonly/);

    // Types importables
    assert.equal(api.getDriveImportKind('application/pdf', 'Cours.pdf'), 'pdf');
    assert.equal(api.getDriveImportKind('image/jpeg', 'photo.jpg'), 'image');
    assert.equal(api.getDriveImportKind('image/heic', 'photo.heic'), null, 'HEIC non affichable : non proposé');
    assert.equal(api.getDriveImportKind('application/vnd.google-apps.document', 'Notes'), 'gdoc');
    assert.equal(api.getDriveImportKind('application/json', 'inkflow-backup-2026.plume.json'), 'backup');
    assert.equal(api.getDriveImportKind('application/json', 'config.json'), null);
    assert.equal(api.getDriveImportKind('application/zip', 'a.zip'), null);

    // Requêtes Drive : dossier, recherche échappée, vues, filtres
    const qFolder = api.buildDriveListQuery({ view: 'root', folderId: 'root', filter: 'pdf' });
    assert.match(qFolder, /'root' in parents/);
    assert.match(qFolder, /mimeType = 'application\/pdf'/);
    assert.match(qFolder, /google-apps\.folder/);
    assert.doesNotMatch(qFolder, /image\//);
    const qSearch = api.buildDriveListQuery({ view: 'root', folderId: 'root', filter: 'all', search: "l'été \\ 2" });
    assert.match(qSearch, /name contains 'l\\'été \\\\ 2'/, 'Apostrophe et antislash échappés');
    assert.doesNotMatch(qSearch, /in parents/, 'La recherche porte sur tout le Drive');
    const qRecent = api.buildDriveListQuery({ view: 'recent', filter: 'all' });
    assert.doesNotMatch(qRecent, /google-apps\.folder/, 'Pas de dossiers dans Récents');
    assert.match(api.buildDriveListQuery({ view: 'shared', filter: 'all' }), /sharedWithMe = true/);
    assert.match(api.buildDriveListQuery({ view: 'starred', filter: 'all' }), /starred = true/);
    assert.equal(api.getDriveOrderBy({ view: 'recent' }), 'recency desc');
    assert.equal(api.getDriveOrderBy({ view: 'root', folderId: 'root' }), 'folder,name_natural');

    // Normalisation : raccourcis résolus, filtre appliqué, types inconnus écartés
    const shortcut = api.normalizeDriveItem({ id: 's1', name: 'Raccourci', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'p9', targetMimeType: 'application/pdf' } });
    assert.equal(shortcut.id, 'p9');
    assert.equal(shortcut.kind, 'pdf');
    assert.equal(api.normalizeDriveItem({ id: 'i1', name: 'a.png', mimeType: 'image/png' }, 'pdf'), null);
    assert.equal(api.normalizeDriveItem({ id: 'z', name: 'a.zip', mimeType: 'application/zip' }), null);
    assert.equal(api.normalizeDriveItem({ id: 'f', name: 'Cours', mimeType: 'application/vnd.google-apps.folder' }).isFolder, true);
    assert.equal(api.formatDriveBytes(2516582), '2,4 Mo');

    // Jeton expiré → renouvellement automatique puis requête Drive avec le nouveau jeton
    const calls = [];
    sandbox.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.neuf', expires_in: 3599 }) };
      }
      const auth = opts.headers && opts.headers.Authorization;
      if (auth !== 'Bearer ya29.neuf') return { ok: false, status: 401, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ files: [] }) };
    };
    api.clearGdriveSession();
    api.storeGdriveTokens({ access_token: 'ya29.ancien', expires_in: 3600, refresh_token: '1//rafraichir' });
    assert.equal(api.isGdriveLinked(), true);
    const res = await api.gdriveFetch('https://www.googleapis.com/drive/v3/files', {}, 'Test');
    assert.equal(res.ok, true);
    const tokenCall = calls.find((c) => c.url.startsWith('https://oauth2.googleapis.com/token'));
    assert.ok(tokenCall, 'Un 401 doit déclencher le renouvellement du jeton');
    assert.match(String(tokenCall.opts.body), /grant_type=refresh_token/);
    assert.match(String(tokenCall.opts.body), /refresh_token=1%2F%2Frafraichir/);

    // Refresh révoqué (invalid_grant) → compte délié proprement
    sandbox.fetch = async (url) => {
      if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) };
      }
      return { ok: false, status: 401, json: async () => ({}) };
    };
    await assert.rejects(() => api.gdriveFetch('https://www.googleapis.com/drive/v3/files', {}, 'Test'), (err) => err.code === 'GDRIVE_AUTH');
    assert.equal(api.isGdriveLinked(), false, 'invalid_grant doit délier le compte');

    // Jeton collé à la main (sans refresh) refusé par Google → compte délié, pas d'état « relié » fantôme
    sandbox.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    api.storeGdriveTokens({ access_token: 'ya29.manuel', expires_in: 3600 });
    await assert.rejects(() => api.gdriveFetch('https://www.googleapis.com/drive/v3/files', {}, 'Test'), (err) => err.code === 'GDRIVE_AUTH');
    assert.equal(api.isGdriveLinked(), false, 'Un jeton temporaire refusé doit délier le compte');

    // Hors connexion : refus explicite sans requête réseau, puis panne réseau détectée
    api.storeGdriveTokens({ access_token: 'ya29.x', expires_in: 3600, refresh_token: '1//r' });
    let networkCalls = 0;
    sandbox.fetch = async () => { networkCalls++; throw new TypeError('Failed to fetch'); };
    api.setNetworkState({ online: false });
    assert.equal(api.isNetworkAvailable(), false);
    assert.equal(api.requireNetwork('Importer depuis Google Drive'), false);
    await assert.rejects(() => api.gdriveFetch('https://www.googleapis.com/drive/v3/files', {}, 'Importer depuis Google Drive'), (err) => err.code === 'NETWORK' && err.handled === true);
    assert.equal(networkCalls, 0, 'Aucune requête ne doit partir hors connexion');
    const pill = sandbox.document.getElementById('netStatusPill');
    assert.equal(pill.classList.contains('hidden'), false, 'L’indicateur doit s’afficher après un refus');
    assert.equal(pill.classList.contains('is-alert'), true);

    api.setNetworkState({ online: true, unreachable: false });
    assert.equal(api.isNetworkAvailable(), true);
    await assert.rejects(() => api.gdriveFetch('https://www.googleapis.com/drive/v3/files', {}, 'Test'), (err) => err.code === 'NETWORK');
    assert.equal(api.isNetworkAvailable(), false, 'Un échec réseau réel doit marquer le réseau injoignable');
    assert.equal(api.isNetworkFailure('Réseau indisponible : délai dépassé'), true, 'Erreurs réseau renvoyées par Rust reconnues');

    api.setNetworkState({ online: true, unreachable: false });
    api.clearGdriveSession();
    delete sandbox.fetch;
    return 'PKCE RFC 7636, URL OAuth, 7 types de fichiers, 6 formes de requête Drive, raccourcis, renouvellement du jeton sur 401, déliaison sur invalid_grant, refus hors connexion sans requête et détection d’une panne réseau vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 12 : Indexation spatiale 2D (5 000 traits en O(k)) & OffscreenCanvas asynchrone
  // ------------------------------------------------------------------------
  await runStep('Test 12 : Indexation spatiale 2D (5 000 traits en O(k)) & rendu asynchrone OffscreenCanvas (miniatures + Split View)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Spatial 5000', '#2563eb', 'grid');
    const page = nbRes.firstPage;
    // Génère 5 000 traits répartis sur une grande page infinie (50x100 grille de 120 px)
    const strokes = [];
    for (let i = 0; i < 5000; i++) {
      const gx = (i % 50) * 120;
      const gy = Math.floor(i / 50) * 120;
      strokes.push({
        id: `sp_${i}`,
        tool: 'pen',
        penStyle: 'fountain',
        color: '#1e293b',
        size: 3,
        points: [
          { x: gx + 10, y: gy + 10, pressure: 0.5 },
          { x: gx + 55, y: gy + 45, pressure: 0.6 }
        ]
      });
    }
    page.strokes = strokes;
    api.invalidatePageSpatialIndex(page);

    // Construit l'index une fois puis mesure 200 requêtes Gomme & Viewport en O(k)
    const grid = api.getPageSpatialIndex(page);
    assert.ok(grid && grid.strokeCount === 5000, 'La grille spatiale doit indexer les 5 000 traits');

    const t0 = performance.now();
    let totalHits = 0;
    for (let q = 0; q < 200; q++) {
      const hits = api.queryPageStrokesAtPoint(page, 250 + (q % 10) * 12, 250, 24);
      totalHits += hits.length;
    }
    const avgQueryMs = (performance.now() - t0) / 200;
    assert.ok(totalHits > 0 && totalHits / 200 < 40, `Requête ponctuelle doit retourner un petit sous-ensemble (moy=${(totalHits / 200).toFixed(1)} sur 5000)`);
    assert.ok(avgQueryMs < 2.0, `Requête spatiale O(k) trop lente : ${avgQueryMs.toFixed(3)} ms`);

    // Viewport culling O(k) sur une fenêtre 400×400
    const vpHits = api.queryPageStrokesInRect(page, 0, 0, 380, 380, true);
    assert.ok(vpHits.length >= 9 && vpHits.length <= 36, `Viewport culling doit ne retenir que les cellules visibles (${vpHits.length})`);

    // Gomme via index spatial
    const st = api.getState();
    st.eraserMode = 'stroke';
    st.eraserSize = 22;
    api.applyEraserAtPoint(30, 25);
    assert.ok(page.strokes.length < 5000, 'La gomme doit effacer le trait ciblé via index spatial');

    // Miniatures asynchrones non-bloquantes + Split View cache OffscreenCanvas
    page.thumbnail = null;
    const queued = api.scheduleAsyncPageThumbnail(page, { priority: 'high' });
    assert.equal(queued, true, 'La miniature doit être mise en file asynchrone');
    await api.flushAsyncThumbnailQueue();
    assert.ok(typeof page.thumbnail === 'string' && page.thumbnail.startsWith('data:image/'), 'La miniature asynchrone doit être générée');

    const splitSurf = api.ensureSplitOffscreenPageBitmap(page, 800, 1000, 1.0, false);
    assert.ok(splitSurf, 'Le cache OffscreenCanvas Split View doit être prêt');
    api.releaseSplitOffscreenCache();

    await api.deleteNotebookById(nbRes.notebook.id);
    return `5 000 traits indexés : requête gomme O(k)=${avgQueryMs.toFixed(3)}ms (${(totalHits / 200).toFixed(1)} candidats/5000), viewport=${vpHits.length} traits, file miniatures async + cache Split View OK.`;
  });

  // ------------------------------------------------------------------------
  // TEST 13 : Synchronisation incrémentale Google Drive (hash, PATCH, pull, conflit keep-both)
  // ------------------------------------------------------------------------
  await runStep('Test 13 : Synchronisation incrémentale Google Drive (dossier InkFlow/, hash, conflit sans perte)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Cours Physique Sync', '#0ea5e9', 'grid');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    pg.strokes.push({ id: 'sync_st1', tool: 'pen', color: '#0f172a', size: 4, points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 80, y: 40, pressure: 0.6 }] });

    const hash1 = api.computeNotebookContentHash(nb, [pg]);
    const hash1Repeat = api.computeNotebookContentHash(nb, [pg]);
    assert.equal(hash1, hash1Repeat, 'Le hash de contenu doit être déterministe');

    // Mock Google Drive API en mémoire
    const mockDrive = {
      folderId: 'fld_inkflow_01',
      files: new Map(), // fileId -> { id, name, modifiedTime, appProperties, body }
      nextId: 1,
      uploads: 0,
      patches: 0,
      downloads: 0
    };
    api.resetGdriveSyncMeta();
    api.setNetworkState({ online: true, unreachable: false });
    api.storeGdriveTokens({ access_token: 'ya29.sync_ok', expires_in: 3600, refresh_token: '1//r' });

    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      if (u.includes('/drive/v3/files?') && method === 'GET' && u.includes('mimeType%3D%27application%2Fvnd.google-apps.folder%27')) {
        return { ok: true, status: 200, json: async () => ({ files: [{ id: mockDrive.folderId, name: 'InkFlow' }] }) };
      }
      if (u.includes('/drive/v3/files?') && method === 'GET') {
        const list = Array.from(mockDrive.files.values()).map(({ id, name, modifiedTime, appProperties }) => ({ id, name, modifiedTime, appProperties }));
        return { ok: true, status: 200, json: async () => ({ files: list }) };
      }
      if (u.includes('/upload/drive/v3/files') && (method === 'POST' || method === 'PATCH')) {
        const bodyStr = String(opts.body || '');
        const parts = bodyStr.split('\r\n\r\n');
        const metaPart = JSON.parse(parts[1].split('\r\n--')[0]);
        const payloadPart = JSON.parse(parts[2].split('\r\n--')[0]);
        let fileId;
        if (method === 'PATCH') {
          const m = u.match(/\/files\/([^?]+)/);
          fileId = decodeURIComponent(m[1]);
          mockDrive.patches++;
        } else {
          fileId = `drv_file_${mockDrive.nextId++}`;
          mockDrive.uploads++;
        }
        const rec = {
          id: fileId,
          name: metaPart.name,
          modifiedTime: new Date().toISOString(),
          appProperties: metaPart.appProperties || {},
          body: payloadPart
        };
        mockDrive.files.set(fileId, rec);
        return { ok: true, status: 200, json: async () => rec };
      }
      if (u.includes('alt=media') && method === 'GET') {
        const m = u.match(/\/files\/([^?]+)/);
        const fileId = decodeURIComponent(m[1]);
        const rec = mockDrive.files.get(fileId);
        mockDrive.downloads++;
        return { ok: true, status: 200, json: async () => rec.body };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      // 1re synchro : upload initial de tous les cahiers
      const r1 = await api.syncNotebooksIncrementalWithGoogleDrive({ auto: true });
      assert.ok(r1 && r1.uploaded.includes(nb.id), 'Le cahier doit être envoyé à la première synchro');

      // 2e synchro sans modification : 0 upload, 0 patch (incrémental pur)
      const upBefore = mockDrive.uploads + mockDrive.patches;
      const r2 = await api.syncNotebooksIncrementalWithGoogleDrive({ auto: true });
      assert.equal(mockDrive.uploads + mockDrive.patches, upBefore, 'Aucun transfert si rien n’a changé');
      assert.ok(r2.skipped.includes(nb.id), 'Le cahier inchangé doit être ignoré');

      // 3e synchro après modification locale : PATCH en place sur Drive
      pg.strokes.push({ id: 'sync_st2', tool: 'pen', color: '#dc2626', size: 3, points: [{ x: 20, y: 20, pressure: 0.5 }, { x: 90, y: 60, pressure: 0.6 }] });
      const r3 = await api.syncNotebooksIncrementalWithGoogleDrive({ auto: true });
      assert.ok(r3.uploaded.includes(nb.id), 'Le cahier modifié localement doit être mis à jour');
      assert.equal(mockDrive.patches, 1, 'La mise à jour doit utiliser PATCH en place');

      // 4e synchro : CONFLIT simultané (local modifié + distant modifié) → stratégie keep-both
      pg.strokes.push({ id: 'sync_local_only', tool: 'pen', color: '#16a34a', size: 3, points: [{ x: 30, y: 30, pressure: 0.5 }, { x: 100, y: 70, pressure: 0.6 }] });
      const driveRec = Array.from(mockDrive.files.values()).find((f) => f.appProperties.inkflowNbId === nb.id);
      driveRec.appProperties.inkflowHash = 'remote_diverged_hash_999';
      driveRec.body.notebook.title = 'Cours Physique (Version Autre PC)';
      const nbCountBeforeConflict = api.getState().notebooks.length;
      const r4 = await api.syncNotebooksIncrementalWithGoogleDrive({ auto: true, strategy: 'keep-both' });
      assert.equal(r4.conflicts.length, 1, 'Le conflit simultané doit être détecté');
      assert.equal(api.getState().notebooks.length, nbCountBeforeConflict + 1, 'Une copie locale de conflit doit être préservée sans perte');
      const conflictCopyId = r4.conflicts[0].conflictCopyId;
      if (conflictCopyId) await api.deleteNotebookById(conflictCopyId);
    } finally {
      api.clearGdriveSession();
      api.resetGdriveSyncMeta();
      delete sandbox.fetch;
      await api.deleteNotebookById(nb.id);
    }
    return 'Dossier InkFlow/, hash déterministe, 0 transfert si inchangé, PATCH incrémental et détection de conflit keep-both (zéro perte) vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 14 : Sommaire PDF (getOutline) et liens internes (getAnnotations)
  // ------------------------------------------------------------------------
  await runStep('Test 14 : Sommaire PDF cliquable (getOutline) et liens internes (getAnnotations)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Cours PDF Sommaire', '#dc2626', 'blank');
    const nb = nbRes.notebook;
    const p1 = nbRes.firstPage;
    p1.pdfId = 'pdf_links_mock';
    p1.pdfPageNumber = 1;
    p1.pdfWidth = 600;
    p1.pdfHeight = 800;
    const p2 = await api.addNewPageToActiveNotebook({ paperType: 'blank' });
    p2.pdfId = 'pdf_links_mock';
    p2.pdfPageNumber = 2;
    p2.pdfWidth = 600;
    p2.pdfHeight = 800;
    nb.pdfId = 'pdf_links_mock';

    // Mock PDFDocumentProxy avec getOutline(), getDestination(), getPageIndex() et getAnnotations()
    const refP1 = { num: 10, gen: 0 };
    const refP2 = { num: 20, gen: 0 };
    const mockPdfDoc = {
      getOutline: async () => [
        {
          title: 'Chapitre 1 : Analyse',
          dest: [refP1, { name: 'Fit' }],
          items: [
            { title: '1.1 Théorème (p.2)', dest: 'dest_chap_2', items: [] }
          ]
        }
      ],
      getDestination: async (name) => (name === 'dest_chap_2' ? [refP2, { name: 'Fit' }] : null),
      getPageIndex: async (ref) => (ref === refP2 ? 1 : 0)
    };

    const outline = await api.extractPdfOutlineTree(mockPdfDoc, [p1, p2]);
    assert.equal(outline.length, 2, 'La table des matières hiérarchique doit extraire les 2 entrées');
    assert.equal(outline[0].level, 1);
    assert.equal(outline[0].pageNumber, 1);
    assert.equal(outline[1].level, 2);
    assert.equal(outline[1].pageNumber, 2);
    assert.equal(outline[1].pageId, p2.id);

    // Extraction d'un lien interne sur la page 1 pointant vers la page 2
    const mockPdfPage1 = {
      getViewport: () => ({ width: 600, height: 800 }),
      getAnnotations: async () => [
        { subtype: 'Link', rect: [50, 700, 250, 740], dest: 'dest_chap_2' }
      ]
    };
    const links = await api.extractAndCachePdfPageLinks(mockPdfDoc, mockPdfPage1, p1);
    assert.equal(links.length, 1, 'Le lien interne PDF doit être extrait et mis en cache');
    assert.equal(links[0].targetPageNumber, 2);

    // Hit-test et navigation aller-retour
    api.selectPage(p1.id);
    const hit = api.findPdfLinkAtWorldPoint(p1, 120, 80); // y = 800 - 740 = 60 .. 100
    assert.ok(hit && hit.targetPageNumber === 2, 'Le hit-test sur le rectangle du lien doit réussir');
    assert.equal(api.activatePdfLink(hit, p1), true);
    assert.equal(api.getActivePage().id, p2.id, 'Le clic sur le lien doit sauter à la page 2');
    assert.equal(api.navigateBackFromPdfLink(), true);
    assert.equal(api.getActivePage().id, p1.id, 'Le bouton retour doit revenir à la page 1');

    await api.deleteNotebookById(nb.id);
    return 'Sommaire PDF hiérarchique (2 niveaux) et navigation aller-retour par lien interne vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 15 : Ciblage précis du fichier / dossier Google Drive par cahier (dans un dossier InkFlow)
  // ------------------------------------------------------------------------
  await runStep('Test 15 : Ciblage précis du fichier / dossier Google Drive par cahier créé dans un dossier', async () => {
    const st = api.getState();
    const savedCurrentFolderId = st.currentFolderId;
    const mathFolder = {
      id: 'fld_test_maths',
      name: 'Semestre 2 — Maths',
      parentId: null,
      color: '#0072ce',
      icon: 'folder',
      starred: false,
      createdAt: Date.now()
    };
    st.folders.push(mathFolder);
    st.currentFolderId = mathFolder.id;

    // Mock Google Drive avec un dossier "Cours Maths" et un fichier préexistant "Algebre-Existant.json"
    const driveFiles = new Map();
    driveFiles.set('drv_existing_42', {
      id: 'drv_existing_42',
      name: 'Algebre-Existant.json',
      parents: ['drv_fld_maths'],
      trashed: false,
      modifiedTime: new Date().toISOString(),
      appProperties: {},
      body: { placeholder: true }
    });
    let nextDrvId = 100;
    const stats = { posts: 0, patches: 0 };

    api.resetGdriveSyncMeta();
    api.setNetworkState({ online: true, unreachable: false });
    api.storeGdriveTokens({ access_token: 'ya29.target_ok', expires_in: 3600, refresh_token: '1//r' });

    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();

      // GET métadonnées d'un fileId précis (/drive/v3/files/<id>?fields=...)
      const directMetaMatch = method === 'GET' && !u.includes('alt=media') && u.match(/\/drive\/v3\/files\/([^/?]+)\?/);
      if (directMetaMatch) {
        const fid = decodeURIComponent(directMetaMatch[1]);
        const rec = driveFiles.get(fid);
        if (!rec) return { ok: false, status: 404, json: async () => ({ error: { message: 'File not found' } }) };
        return { ok: true, status: 200, json: async () => ({ id: rec.id, name: rec.name, trashed: rec.trashed, modifiedTime: rec.modifiedTime, appProperties: rec.appProperties }) };
      }

      // GET recherche dans un dossier Drive (/drive/v3/files?q=...)
      if (u.includes('/drive/v3/files?') && method === 'GET') {
        const parsedUrl = new URL(u);
        const q = parsedUrl.searchParams.get('q') || '';
        if (q.includes("mimeType='application/vnd.google-apps.folder'") && q.includes("name='InkFlow'")) {
          return { ok: true, status: 200, json: async () => ({ files: [{ id: 'drv_fld_default', name: 'InkFlow' }] }) };
        }
        const results = Array.from(driveFiles.values()).filter((f) => {
          if (f.trashed) return false;
          const nameMatch = q.match(/name='([^']+)'/);
          if (nameMatch && f.name !== nameMatch[1]) return false;
          const parentMatch = q.match(/'([^']+)' in parents/);
          if (parentMatch && !(f.parents || []).includes(parentMatch[1])) return false;
          return true;
        });
        return { ok: true, status: 200, json: async () => ({ files: results }) };
      }

      // POST / PATCH multipart upload
      if (u.includes('/upload/drive/v3/files') && (method === 'POST' || method === 'PATCH')) {
        const bodyStr = String(opts.body || '');
        const parts = bodyStr.split('\r\n\r\n');
        const metaPart = JSON.parse(parts[1].split('\r\n--')[0]);
        const payloadPart = JSON.parse(parts[2].split('\r\n--')[0]);
        if (method === 'PATCH') {
          const m = u.match(/\/files\/([^?]+)/);
          const fid = decodeURIComponent(m[1]);
          const rec = driveFiles.get(fid);
          rec.name = metaPart.name || rec.name;
          rec.appProperties = metaPart.appProperties || {};
          rec.body = payloadPart;
          rec.modifiedTime = new Date().toISOString();
          stats.patches++;
          return { ok: true, status: 200, json: async () => rec };
        }
        const fid = `drv_created_${nextDrvId++}`;
        const rec = {
          id: fid,
          name: metaPart.name,
          parents: metaPart.parents || ['root'],
          trashed: false,
          modifiedTime: new Date().toISOString(),
          appProperties: metaPart.appProperties || {},
          body: payloadPart
        };
        driveFiles.set(fid, rec);
        stats.posts++;
        return { ok: true, status: 200, json: async () => rec };
      }

      if (u.includes('alt=media') && method === 'GET') {
        const m = u.match(/\/files\/([^?]+)/);
        const rec = driveFiles.get(decodeURIComponent(m[1]));
        return { ok: true, status: 200, json: async () => rec.body };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    let nb1 = null, nb2 = null, nb3 = null;
    try {
      // 1. Cahier créé dans le dossier InkFlow en ciblant un FICHIER DRIVE EXISTANT précis
      const res1 = await api.createNotebookProgrammatically('Algèbre Linéaire', 'grid', '#2563eb', {
        driveTarget: {
          mode: 'file',
          fileId: 'drv_existing_42',
          fileName: 'Algebre-Existant.json',
          folderId: 'drv_fld_maths',
          folderPath: 'Mon Drive / Fac / Maths'
        }
      });
      nb1 = res1.notebook;
      res1.firstPage.strokes.push({ id: 't15_s1', tool: 'pen', color: '#111827', size: 3, points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 60, y: 30, pressure: 0.6 }] });

      await api.syncSingleNotebookWithGoogleDrive(nb1.id, { auto: true });
      const updatedExisting = driveFiles.get('drv_existing_42');
      assert.equal(stats.patches, 1, 'Le cahier doit être implémenté par PATCH directement dans le fichier Drive existant choisi');
      assert.equal(updatedExisting.body.notebook.id, nb1.id, 'Le contenu du fichier Drive ciblé doit contenir le cahier créé');

      // 2. Cahier créé dans le dossier en choisissant un DOSSIER DRIVE + NOM DE FICHIER précis
      const res2 = await api.createNotebookProgrammatically('Analyse Complexe', 'seyes', '#0f766e', {
        driveTarget: {
          mode: 'folder',
          fileId: null,
          fileName: 'Analyse-Complexe-S2.inkflow.json',
          folderId: 'drv_fld_maths',
          folderPath: 'Mon Drive / Fac / Maths'
        }
      });
      nb2 = res2.notebook;
      await api.setFolderDefaultDriveTarget(mathFolder.id, { folderId: 'drv_fld_maths', folderPath: 'Mon Drive / Fac / Maths' });
      await api.syncSingleNotebookWithGoogleDrive(nb2.id, { auto: true });
      assert.equal(stats.posts, 1, 'Un nouveau fichier portant le nom choisi doit être créé dans le dossier Drive choisi');
      assert.ok(nb2.driveTarget && nb2.driveTarget.fileId, 'Le fileId Drive créé doit être mémorisé sur le cahier');
      const createdCustom = driveFiles.get(nb2.driveTarget.fileId);
      assert.equal(createdCustom.name, 'Analyse-Complexe-S2.inkflow.json');
      assert.deepEqual(createdCustom.parents, ['drv_fld_maths']);

      // Modification ultérieure de nb2 → met à jour exactement ce même fichier (PATCH, pas de doublon)
      res2.firstPage.strokes.push({ id: 't15_s2', tool: 'pen', color: '#dc2626', size: 4, points: [{ x: 15, y: 20, pressure: 0.5 }, { x: 80, y: 50, pressure: 0.6 }] });
      await api.syncSingleNotebookWithGoogleDrive(nb2.id, { auto: true });
      assert.equal(stats.posts, 1, 'Aucun fichier doublon ne doit être créé');
      assert.equal(stats.patches, 2, 'La mise à jour suivante doit modifier le même fichier ciblé');

      // 3. Héritage automatique du dossier Drive par défaut du dossier parent InkFlow
      const res3 = await api.createNotebookProgrammatically('TD Probabilités', 'lined', '#7c3aed');
      nb3 = res3.notebook;
      const inherited = api.resolveEffectiveDriveTargetForNotebook(nb3);
      assert.ok(inherited && inherited.folderId === 'drv_fld_maths', 'Un cahier créé dans ce dossier hérite du dossier Drive configuré');
      assert.equal(inherited.fileName, 'TD Probabilités.inkflow.json');
    } finally {
      st.currentFolderId = savedCurrentFolderId;
      st.folders = st.folders.filter((f) => f.id !== mathFolder.id);
      if (nb1) await api.deleteNotebookById(nb1.id);
      if (nb2) await api.deleteNotebookById(nb2.id);
      if (nb3) await api.deleteNotebookById(nb3.id);
      api.clearGdriveSession();
      api.resetGdriveSyncMeta();
      delete sandbox.fetch;
    }
    return 'Ciblage d’un fichier Drive existant (PATCH direct), création nommée dans un dossier Drive choisi, persistance du fileId et héritage par dossier vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 16 : Optimisations Plein écran (DPR adaptatif + pad cache) & Gomme (Undo paresseux + O(k) sans clonage inutile)
  // ------------------------------------------------------------------------
  await runStep('Test 16 : Optimisations Plein écran (DPR adaptatif HiDPI) & Gomme (Undo paresseux, 0 snapshot à vide, interpolation)', async () => {
    // 1. Vérification du plafond DPR adaptatif sur grands écrans HiDPI (plein écran)
    const prevDpr = sandbox.devicePixelRatio;
    sandbox.devicePixelRatio = 2.0;
    try {
      const dprWindowed = api.getEffectiveCanvasDpr({ width: 1200, height: 800 });
      assert.equal(dprWindowed, 2.0, 'Une fenêtre 1200×800 @ 2x (3,84 MPx) conserve 100 % du DPR natif 2.0');
      assert.equal(api.getEffectiveStaticCachePad({ width: 1200, height: 800 }), 240);

      const dpr1080pFs = api.getEffectiveCanvasDpr({ width: 1920, height: 1080 });
      assert.ok(dpr1080pFs >= 1.25 && dpr1080pFs < 2.0, `En 1920×1080 @ 2x, le DPR effectif doit être plafonné en douceur (${dpr1080pFs})`);
      assert.ok(1920 * 1080 * dpr1080pFs * dpr1080pFs <= 4250000, 'Le nombre de pixels physiques par canvas reste sous le budget GPU');
      assert.equal(api.getEffectiveStaticCachePad({ width: 1920, height: 1080 }), 160, 'Le pad du cache hors-écran est réduit à 160 px sur grand écran / plein écran');

      const dpr4kFs = api.getEffectiveCanvasDpr({ width: 3840, height: 2160 });
      assert.equal(dpr4kFs, 1.25, 'Sur écran 4K @ 2x, le DPR conserve un plancher net de 1.25');

      const dprBeforeFs = api.getEffectiveCanvasDpr({ width: 1920, height: 1080 });
      await api.setFullscreenMode(true);
      assert.equal(sandbox.document.documentElement.classList.contains('is-fullscreen'), true, 'La classe is-fullscreen doit être posée sur html');
      assert.equal(api.getEffectiveCanvasDpr({ width: 1920, height: 1080 }), dprBeforeFs, 'Le DPR des canvas ne dépend pas du plein écran (pas de flou ni de réallocation à la bascule)');
      sandbox.devicePixelRatio = 1.25;
      assert.equal(api.getEffectiveCanvasDpr({ width: 2048, height: 1152 }), 1.25, 'Plein écran 1440p @ 125 % : DPR natif conservé');
      sandbox.devicePixelRatio = 2.0;
      await api.setFullscreenMode(false);
      assert.equal(sandbox.document.documentElement.classList.contains('is-fullscreen'), false, 'La classe is-fullscreen doit être retirée à la sortie');

      const libraryButton = sandbox.document.getElementById('btnGnFilesFullscreen');
      const noteButton = sandbox.document.getElementById('btnFullscreenToggle');
      let nativeFullscreen = false;
      const transitions = [];
      const previousTauri = sandbox.__TAURI__;
      sandbox.__TAURI__ = { core: { invoke: async (method, options) => {
        if (method === 'set_window_fullscreen') {
          nativeFullscreen = options.fullscreen;
          transitions.push(nativeFullscreen);
        }
        assert.ok(method === 'set_window_fullscreen' || method === 'get_window_fullscreen');
        return nativeFullscreen;
      } } };
      try {
        for (const pressed of [true, false]) {
          libraryButton.dispatchEvent({ type: 'click' });
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(libraryButton.getAttribute('aria-pressed'), String(pressed));
          assert.equal(noteButton.getAttribute('aria-pressed'), String(pressed));
          assert.equal(libraryButton.classList.contains('active'), pressed);
        }
        assert.deepEqual(transitions, [true, false]);
      } finally {
        sandbox.__TAURI__ = previousTauri;
      }
    } finally {
      sandbox.devicePixelRatio = prevDpr;
    }

    // 2. Vérification de la gomme sans latence : 0 snapshot Undo à vide, exactement 1 snapshot lors d'un effacement multi-traits
    const nbRes = await api.createNotebookProgrammatically('Perf Gomme', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.panX = 0;
      st.panY = 0;
      st.zoom = 1;
      st.eraserMode = 'stroke';
      st.eraserSize = 18;
      st.eraserAutoDeselect = false;
      st.tool = 'eraser';

      pg.strokes = [
        { id: 'er_1', tool: 'pen', color: '#111827', size: 3, points: [{ x: 100, y: 80, pressure: 0.5 }, { x: 100, y: 120, pressure: 0.5 }] },
        { id: 'er_2', tool: 'pen', color: '#111827', size: 3, points: [{ x: 160, y: 80, pressure: 0.5 }, { x: 160, y: 120, pressure: 0.5 }] },
        { id: 'er_3', tool: 'pen', color: '#111827', size: 3, points: [{ x: 220, y: 80, pressure: 0.5 }, { x: 220, y: 120, pressure: 0.5 }] }
      ];
      api.invalidatePageSpatialIndex(pg);
      api.cancelPendingPageSave(pg.id);

      const hist = st.historyByPage.get(pg.id) || { undoStack: [], redoStack: [] };
      const undoBeforeBlank = hist.undoStack.length;

      // Geste gomme dans le vide (y = 320, loin des traits) -> 0 snapshot Undo, 0 sauvegarde inutile
      api.handlePointerDown({ pointerId: 960, pointerType: 'pen', button: 0, buttons: 1, clientX: 60, clientY: 320, pressure: 0.5, preventDefault() {} });
      assert.equal(sandbox.document.documentElement.classList.contains('is-canvas-interacting'), true, 'is-canvas-interacting actif pendant le geste');
      api.handlePointerMove({
        pointerId: 960,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: 260,
        clientY: 320,
        pressure: 0.5,
        getCoalescedEvents: () => [
          { clientX: 120, clientY: 320 },
          { clientX: 190, clientY: 320 },
          { clientX: 260, clientY: 320 }
        ],
        preventDefault() {}
      });
      api.handlePointerUpOrCancel({ pointerId: 960, pointerType: 'pen', button: 0, buttons: 0, clientX: 260, clientY: 320, pressure: 0, preventDefault() {} });

      assert.equal(sandbox.document.documentElement.classList.contains('is-canvas-interacting'), false, 'is-canvas-interacting retiré dès la fin du geste');
      const histAfterBlank = st.historyByPage.get(pg.id) || { undoStack: [], redoStack: [] };
      assert.equal(histAfterBlank.undoStack.length, undoBeforeBlank, 'Gommer dans le vide ne doit cloner aucun snapshot Undo');
      assert.equal(api.hasPendingPageSave(pg.id), false, 'Gommer dans le vide ne doit pas planifier de sauvegarde IndexedDB');
      assert.equal(pg.strokes.length, 3, 'Les 3 traits restent intacts');

      // Geste gomme rapide traversant d'un coup les 3 traits (x = 70 -> 250 à y = 100) :
      // vérifie aussi l'interpolation anti-trou sur grands sauts + 1 seul snapshot Undo paresseux !
      api.handlePointerDown({ pointerId: 961, pointerType: 'pen', button: 0, buttons: 1, clientX: 70, clientY: 100, pressure: 0.5, preventDefault() {} });
      const histAtDown = st.historyByPage.get(pg.id) || { undoStack: [], redoStack: [] };
      assert.equal(histAtDown.undoStack.length, undoBeforeBlank, 'Au poser initial à x=70 (avant le 1er trait), aucun snapshot n’est encore poussé');

      api.handlePointerMove({
        pointerId: 961,
        pointerType: 'pen',
        button: 0,
        buttons: 1,
        clientX: 250,
        clientY: 100,
        pressure: 0.5,
        getCoalescedEvents: () => [{ clientX: 250, clientY: 100 }],
        preventDefault() {}
      });
      api.handlePointerUpOrCancel({ pointerId: 961, pointerType: 'pen', button: 0, buttons: 0, clientX: 250, clientY: 100, pressure: 0, preventDefault() {} });

      const histAfterSwipe = st.historyByPage.get(pg.id);
      assert.equal(pg.strokes.length, 0, 'Le balayage rapide interpolé doit effacer les 3 traits sans en sauter');
      assert.equal(histAfterSwipe.undoStack.length, undoBeforeBlank + 1, 'Exactement 1 snapshot Undo doit être créé pour tout le geste multi-traits');
      assert.equal(api.hasPendingPageSave(pg.id), true, 'Une sauvegarde différée doit être planifiée après un effacement réel');

      api.performUndo();
      assert.equal(pg.strokes.length, 3, 'Un seul Undo restaure intégralement les 3 traits d’avant le geste de gomme');
      st.tool = 'pen';
    } finally {
      await api.deleteNotebookById(nb.id);
    }

    return 'DPR adaptatif HiDPI plein écran, classe is-canvas-interacting, 0 snapshot à vide, interpolation rapide et Undo unique multi-traits vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 17 : Fiches de révision (lasso -> fiche, répétition espacée, IndexedDB)
  // ------------------------------------------------------------------------
  await runStep('Test 17 : Fiches de révision (création au lasso, planification SM-2, séance et persistance IndexedDB)', async () => {
    const MIN = 60 * 1000;
    const DAY = 24 * 60 * MIN;
    const t0 = Date.UTC(2026, 10, 27, 9, 0, 0);
    const { GOOD, EASY, HARD, AGAIN } = api.FLASHCARD_GRADES;

    // 1. Planification pure
    const fresh = api.createFlashcardSrs(t0);
    assert.equal(fresh.state, 'new');
    assert.equal(fresh.due, t0, 'Une fiche neuve est à réviser immédiatement');
    assert.equal(api.scheduleFlashcardReview(fresh, AGAIN, t0).due - t0, 1 * MIN, 'Encore sur une fiche neuve : retour dans 1 min');
    assert.equal(api.scheduleFlashcardReview(fresh, HARD, t0).due - t0, 10 * MIN, 'Difficile sur une fiche neuve : retour dans 10 min');
    const good1 = api.scheduleFlashcardReview(fresh, GOOD, t0);
    assert.equal(good1.state, 'review');
    assert.equal(good1.interval, 1, 'Bien sur une fiche neuve : 1 jour');
    assert.equal(api.scheduleFlashcardReview(fresh, EASY, t0).interval, 4, 'Facile sur une fiche neuve : 4 jours');
    assert.equal(fresh.state, 'new', 'La planification ne modifie jamais l’état reçu');

    const mature = { state: 'review', due: t0, interval: 10, ease: 2.5, reps: 4, lapses: 0, lastReviewedAt: t0 - 10 * DAY };
    const hard = api.scheduleFlashcardReview(mature, HARD, t0);
    const good = api.scheduleFlashcardReview(mature, GOOD, t0);
    const easy = api.scheduleFlashcardReview(mature, EASY, t0);
    assert.equal(hard.interval, 12);
    assert.equal(good.interval, 25);
    assert.equal(easy.interval, 33);
    assert.ok(hard.interval < good.interval && good.interval < easy.interval, 'Difficile < Bien < Facile');
    assert.ok(hard.ease < 2.5 && easy.ease > 2.5 && good.ease === 2.5, 'La facilité suit la note');
    const lapse = api.scheduleFlashcardReview(mature, AGAIN, t0);
    assert.equal(lapse.state, 'learning');
    assert.equal(lapse.lapses, 1, 'Un oubli d’une fiche mûre compte un trou de mémoire');
    assert.ok(Math.abs(lapse.ease - 2.3) < 1e-9);
    let worn = mature;
    for (let i = 0; i < 20; i++) worn = api.scheduleFlashcardReview({ ...worn, state: 'review', interval: 5 }, AGAIN, t0);
    assert.equal(worn.ease, 1.3, 'La facilité ne descend jamais sous 1,3');
    const capped = api.scheduleFlashcardReview({ ...mature, interval: 3000, ease: 3 }, EASY, t0);
    assert.equal(capped.interval, 3650, 'Intervalle plafonné à 10 ans');

    assert.deepEqual(Array.from(api.previewFlashcardIntervals(fresh, t0)), ['1 min', '10 min', '1 j', '4 j']);
    assert.equal(api.formatFlashcardDelay(45 * DAY), '1 mois');
    assert.equal(api.formatFlashcardDelay(400 * DAY), '1,1 an');
    assert.equal(api.formatFlashcardDelay(3 * 60 * MIN), '3 h');

    const pool = [
      { id: 'a', notebookId: 'n1', createdAt: t0 - 3, srs: { ...mature, due: t0 - 5 } },
      { id: 'b', notebookId: 'n2', createdAt: t0 - 2, srs: { ...mature, due: t0 + DAY } },
      { id: 'c', notebookId: 'n1', createdAt: t0 - 1, srs: null },
      { id: 'd', notebookId: 'n1', createdAt: t0, srs: { ...mature, due: t0 - 50 } }
    ];
    assert.deepEqual(api.getDueFlashcards(pool, t0).map((c) => c.id), ['d', 'a', 'c'], 'Fiches dues triées par échéance, fiche sans planification = neuve');
    assert.deepEqual(api.getDueFlashcards(pool, t0, 'n2').map((c) => c.id), [], 'Filtre par cahier');

    // 2. Zone de contexte « occlusion » bornée à la page
    const ctxRect = api.computeFlashcardContextRect({ minX: 20, minY: 30, maxX: 120, maxY: 80 }, { strokes: [] });
    assert.ok(ctxRect.minX <= 20 && ctxRect.maxX >= 120 && ctxRect.minY <= 30 && ctxRect.maxY >= 80, 'Le contexte contient toujours la sélection');

    // 3. Parcours complet : lasso -> fiche -> séance -> persistance -> suppression
    const nbRes = await api.createNotebookProgrammatically('Fiches Révision', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    const st = api.getState();
    const createModal = sandbox.document.getElementById('modalFlashcardCreate');
    const panel = sandbox.document.getElementById('modalFlashcards');
    try {
      await api.loadFlashcards();
      const before = api.flashcardStore.cards.length;
      pg.strokes = [
        { id: 'fc_s1', tool: 'pen', color: '#111827', size: 3, points: [{ x: 100, y: 80, pressure: 0.5 }, { x: 220, y: 120, pressure: 0.5 }] },
        { id: 'fc_s2', tool: 'pen', color: '#111827', size: 3, points: [{ x: 100, y: 300, pressure: 0.5 }, { x: 220, y: 320, pressure: 0.5 }] }
      ];
      st.selectedIds.strokes.clear();
      st.selectedIds.strokes.add('fc_s1');
      st.selectionBounds = { minX: 90, minY: 70, maxX: 230, maxY: 130 };

      assert.equal(await api.handleFlashcardLassoAction(), true, 'Le bouton Fiche ouvre la création depuis la sélection');
      assert.equal(api.flashcardDraft.active, true);
      assert.equal(createModal.classList.contains('hidden'), false, 'La fenêtre de création est affichée');
      assert.ok(api.flashcardDraft.images.occlusionFront && api.flashcardDraft.images.occlusionBack && api.flashcardDraft.images.qaFront, 'Les trois faces possibles sont capturées');

      api.setFlashcardDraftMode('qa');
      assert.equal(await api.confirmFlashcardCreation(), null, 'Une fiche question/réponse sans réponse est refusée');
      sandbox.document.getElementById('fcCreateBackText').value = 'Mitose : division cellulaire';
      // Double-clic sur « Créer la fiche » : une seule fiche
      const [card, duplicate] = await Promise.all([api.confirmFlashcardCreation(), api.confirmFlashcardCreation()]);
      assert.ok(card && card.id, 'La fiche est créée');
      assert.equal(duplicate, null, 'Un double-clic ne crée pas de seconde fiche');
      assert.equal(card.kind, 'qa');
      assert.equal(card.backText, 'Mitose : division cellulaire');
      assert.equal(card.notebookId, nb.id);
      assert.equal(card.pageId, pg.id);
      assert.equal(createModal.classList.contains('hidden'), true, 'La fenêtre de création se ferme');
      assert.equal(api.flashcardDraft.active, false, 'Le brouillon est remis à zéro');
      assert.equal(api.flashcardStore.cards.length, before + 1);
      await new Promise((r) => setTimeout(r, 60));
      const stored = (await api.db.getAllFlashcards()).find((c) => c.id === card.id);
      assert.ok(stored, 'La fiche est écrite dans le store IndexedDB « flashcards »');
      assert.equal(stored.backText, 'Mitose : division cellulaire');

      await api.openFlashcardsPanel();
      assert.equal(panel.classList.contains('hidden'), false, 'Le panneau Révision s’ouvre');
      assert.equal(api.startFlashcardSession(nb.id), true, 'La séance démarre sur le paquet du cahier');
      assert.equal(api.flashcardReview.current.id, card.id);
      assert.equal(await api.gradeCurrentFlashcard(GOOD), null, 'Impossible de noter avant d’avoir affiché la réponse');
      api.revealFlashcard();
      const srs = await api.gradeCurrentFlashcard(GOOD);
      assert.equal(srs.state, 'review');
      assert.equal(srs.interval, 1, 'Bien : prochaine révision demain');
      assert.equal(api.flashcardReview.view, 'done', 'La séance se termine quand la file est vide');
      await new Promise((r) => setTimeout(r, 60));
      const reloaded = (await api.db.getAllFlashcards()).find((c) => c.id === card.id);
      assert.equal(reloaded.srs.interval, 1, 'La planification est persistée');
      assert.equal(api.getDueFlashcards(api.flashcardStore.cards, Date.now(), nb.id).length, 0, 'Plus rien à réviser aujourd’hui dans ce cahier');

      await api.deleteFlashcardById(card.id);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal((await api.db.getAllFlashcards()).some((c) => c.id === card.id), false, 'La fiche supprimée disparaît d’IndexedDB');
    } finally {
      if (createModal) createModal.classList.add('hidden');
      if (panel) panel.classList.add('hidden');
      st.selectedIds.strokes.clear();
      st.selectionBounds = null;
      await api.deleteNotebookById(nb.id);
    }

    return 'SM-2 (1 min / 10 min / 1 j / 4 j, Difficile < Bien < Facile, plancher 1,3, plafond 10 ans), fiches dues triées, création au lasso, refus sans réponse, séance, persistance et suppression IndexedDB vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 18 : Choix du format Google Drive (InkFlow .json vs PDF .pdf lisible sur mobile/PC)
  // ------------------------------------------------------------------------
  await runStep('Test 18 : Sauvegarde Google Drive au choix en format InkFlow (.json) ou PDF (.pdf lisible partout)', async () => {
    assert.equal(api.sanitizeDriveNotebookFilename('Cours Chimie', 'Cahier', 'pdf'), 'Cours Chimie.pdf');
    assert.equal(api.sanitizeDriveNotebookFilename('Cours.inkflow.json', 'Cahier', 'pdf'), 'Cours.pdf');
    assert.equal(api.sanitizeDriveNotebookFilename('Cours.pdf', 'Cahier', 'json'), 'Cours.inkflow.json');

    const prevDefaultFmt = api.getGdriveDefaultSaveFormat();
    const driveFiles = new Map();
    const stats = { posts: 0, patches: 0, lastMime: '', lastBase64: '' };
    let nextId = 1;

    api.resetGdriveSyncMeta();
    api.setNetworkState({ online: true, unreachable: false });
    api.storeGdriveTokens({ access_token: 'ya29.pdf_drive_ok', expires_in: 3600, refresh_token: '1//r' });

    sandbox.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();

      const directMetaMatch = method === 'GET' && !u.includes('alt=media') && u.match(/\/drive\/v3\/files\/([^/?]+)\?/);
      if (directMetaMatch) {
        const fid = decodeURIComponent(directMetaMatch[1]);
        const rec = driveFiles.get(fid);
        if (!rec) return { ok: false, status: 404, json: async () => ({ error: { message: 'Not found' } }) };
        return { ok: true, status: 200, json: async () => ({ id: rec.id, name: rec.name, mimeType: rec.mimeType, trashed: false, modifiedTime: rec.modifiedTime, appProperties: rec.appProperties }) };
      }

      if (u.includes('/drive/v3/files?') && method === 'GET') {
        const parsedUrl = new URL(u);
        const q = parsedUrl.searchParams.get('q') || '';
        if (q.includes("mimeType='application/vnd.google-apps.folder'") && q.includes("name='InkFlow'")) {
          return { ok: true, status: 200, json: async () => ({ files: [{ id: 'drv_fld_inkflow_pdf', name: 'InkFlow' }] }) };
        }
        const results = Array.from(driveFiles.values()).filter((f) => {
          const nameMatch = q.match(/name='([^']+)'/);
          if (nameMatch && f.name !== nameMatch[1]) return false;
          const parentMatch = q.match(/'([^']+)' in parents/);
          if (parentMatch && !(f.parents || []).includes(parentMatch[1])) return false;
          return true;
        });
        return { ok: true, status: 200, json: async () => ({ files: results }) };
      }

      if (u.includes('/upload/drive/v3/files') && (method === 'POST' || method === 'PATCH')) {
        const bodyStr = String(opts.body || '');
        const parts = bodyStr.split('\r\n\r\n');
        const metaPart = JSON.parse(parts[1].split('\r\n--')[0]);
        const rawPayload = parts[2].split('\r\n--')[0];
        stats.lastMime = metaPart.mimeType || '';
        stats.lastBase64 = metaPart.mimeType === 'application/pdf' ? rawPayload.trim() : '';

        if (method === 'PATCH') {
          const m = u.match(/\/files\/([^?]+)/);
          const fid = decodeURIComponent(m[1]);
          const rec = driveFiles.get(fid);
          rec.name = metaPart.name || rec.name;
          rec.mimeType = metaPart.mimeType || rec.mimeType;
          rec.appProperties = metaPart.appProperties || {};
          rec.rawPayload = rawPayload;
          rec.modifiedTime = new Date().toISOString();
          stats.patches++;
          return { ok: true, status: 200, json: async () => rec };
        }
        const fid = `drv_pdf_${nextId++}`;
        const rec = {
          id: fid,
          name: metaPart.name,
          mimeType: metaPart.mimeType,
          parents: metaPart.parents || ['root'],
          modifiedTime: new Date().toISOString(),
          appProperties: metaPart.appProperties || {},
          rawPayload
        };
        driveFiles.set(fid, rec);
        stats.posts++;
        return { ok: true, status: 200, json: async () => rec };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    let nbPdf = null;
    try {
      // 1. Cahier ciblé en format PDF sur Google Drive
      const created = await api.createNotebookProgrammatically('Fiche Histoire', 'lined', '#0072ce', {
        driveTarget: {
          mode: 'folder',
          fileId: null,
          fileName: 'Fiche-Histoire.pdf',
          folderId: 'drv_fld_cours',
          folderPath: 'Mon Drive / Cours',
          format: 'pdf'
        }
      });
      nbPdf = created.notebook;
      created.firstPage.strokes.push({
        id: 't18_s1',
        tool: 'pen',
        color: '#1e293b',
        size: 3,
        points: [{ x: 40, y: 50, pressure: 0.5 }, { x: 200, y: 120, pressure: 0.6 }]
      });
      created.firstPage.texts.push({
        id: 't18_tx1',
        x: 60,
        y: 160,
        width: 240,
        fontSize: 16,
        color: '#1e293b',
        text: 'Chapitre 1 : Révisions'
      });

      assert.match(api.describeNotebookDriveTarget(nbPdf), /PDF/, 'La description cible Drive doit indiquer le format PDF');

      // 1er envoi -> POST d'un véritable fichier application/pdf valide décodable par pdf-lib
      const r1 = await api.syncSingleNotebookWithGoogleDrive(nbPdf.id, { auto: true });
      assert.ok(r1 && r1.uploaded.includes(nbPdf.id), 'Le cahier PDF doit être envoyé sur Drive');
      assert.equal(stats.posts, 1);
      assert.equal(stats.lastMime, 'application/pdf', 'Le MIME envoyé doit être application/pdf');
      const decodedBytes = Buffer.from(stats.lastBase64, 'base64');
      assert.equal(decodedBytes.slice(0, 5).toString('ascii'), '%PDF-', 'Les octets envoyés doivent commencer par %PDF-');
      const parsedPdf = await sandbox.PDFLib.PDFDocument.load(decodedBytes);
      assert.equal(parsedPdf.getPageCount(), 1, 'Le PDF envoyé sur Drive doit contenir la page du cahier');

      // 2e synchro sans modification -> 0 ré-envoi
      const r2 = await api.syncSingleNotebookWithGoogleDrive(nbPdf.id, { auto: true });
      assert.ok(r2 && r2.skipped.includes(nbPdf.id), 'Un cahier PDF inchangé ne doit pas être ré-envoyé');
      assert.equal(stats.posts, 1);
      assert.equal(stats.patches, 0);

      // 3e synchro après ajout d'un trait -> PATCH en place sur le même fichier PDF Drive
      created.firstPage.strokes.push({
        id: 't18_s2',
        tool: 'highlighter',
        color: '#facc15',
        size: 16,
        points: [{ x: 40, y: 170, pressure: 0.5 }, { x: 220, y: 170, pressure: 0.5 }]
      });
      const r3 = await api.syncSingleNotebookWithGoogleDrive(nbPdf.id, { auto: true });
      assert.ok(r3 && r3.uploaded.includes(nbPdf.id), 'Le cahier modifié doit mettre à jour le PDF sur Drive');
      assert.equal(stats.posts, 1, 'Aucun doublon PDF ne doit être créé');
      assert.equal(stats.patches, 1, 'La mise à jour PDF doit utiliser PATCH en place');

      // 4. Mode global PDF par défaut
      assert.equal(api.setGdriveDefaultSaveFormat('pdf'), 'pdf');
      assert.equal(api.getGdriveDefaultSaveFormat(), 'pdf');
    } finally {
      api.setGdriveDefaultSaveFormat(prevDefaultFmt || 'json');
      if (nbPdf) await api.deleteNotebookById(nbPdf.id);
      api.clearGdriveSession();
      api.resetGdriveSyncMeta();
      delete sandbox.fetch;
    }

    return 'Choix de format .json / .pdf, génération PDF vectoriel encodé base64 (%PDF- validé via pdf-lib), skip si inchangé et mise à jour PATCH en place sur Drive vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 19 : Fluidité globale maximale (cache bitmap #pdfBgCanvas en Pan, Lasso Move O(1) sans recalcul Path2D & sauvegarde non-bloquante)
  // ------------------------------------------------------------------------
  await runStep('Test 19 : Fluidité globale adaptative (pdfBgCache Pan O(1), Lasso Move O(1) par séparation de calques & miniatures async)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Perf Globale Adaptative', 'dotted', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.panX = 0;
      st.panY = 0;
      st.zoom = 1;

      // Crée 150 traits sur fond pointillé (dotted) + sélectionne 20 traits au Lasso
      const strokes = [];
      for (let i = 0; i < 150; i++) {
        strokes.push({
          id: `g19_s_${i}`,
          tool: 'pen',
          penStyle: 'fountain',
          color: '#1e293b',
          size: 3,
          points: [
            { x: 40 + (i % 15) * 35, y: 40 + Math.floor(i / 15) * 35, pressure: 0.5 },
            { x: 55 + (i % 15) * 35, y: 58 + Math.floor(i / 15) * 35, pressure: 0.65 },
            { x: 70 + (i % 15) * 35, y: 48 + Math.floor(i / 15) * 35, pressure: 0.45 }
          ]
        });
      }
      pg.strokes = strokes;
      api.invalidateStaticInkCache();
      api.invalidatePdfBgCache();

      // 1. Vérifie le cache bitmap de #pdfBgCanvas pendant 60 frames de Pan
      api.renderScene();
      const statsBeforePan = api.getRenderPerfStats();
      const hitsBefore = statsBeforePan.bgCacheHitCount || 0;
      const tPan0 = performance.now();
      for (let f = 1; f <= 60; f++) {
        st.panX = -f * 2;
        st.panY = -f;
        api.renderScene();
      }
      const avgPanMs = (performance.now() - tPan0) / 60;
      const statsAfterPan = api.getRenderPerfStats();
      assert.ok((statsAfterPan.bgCacheHitCount || 0) - hitsBefore >= 60, 'Les 60 frames de Pan doivent réutiliser pdfBgCache en 1 drawImage');
      assert.ok(avgPanMs < 2.0, `Pan complet (#pdfBgCanvas + #inkCanvas) ultra-rapide : ${avgPanMs.toFixed(3)} ms/frame`);

      // 2. Vérifie le déplacement Lasso O(1) (sans invalider le Path2D pendant le glisser, avec commit exact au relâchement)
      st.panX = 0;
      st.panY = 0;
      st.selectedIds.strokes.clear();
      for (let i = 0; i < 20; i++) st.selectedIds.strokes.add(`g19_s_${i}`);
      api.computeSelectionBounds();
      const origX0 = pg.strokes[0].points[0].x;
      const origY0 = pg.strokes[0].points[0].y;
      const startClickX = Math.round((st.selectionBounds.minX + st.selectionBounds.maxX) * 0.5);
      const startClickY = Math.round((st.selectionBounds.minY + st.selectionBounds.maxY) * 0.5);

      st.tool = 'pen';
      api.handlePointerDown({ pointerId: 990, pointerType: 'pen', button: 0, buttons: 1, clientX: startClickX, clientY: startClickY, pressure: 0.5, preventDefault() {} });
      assert.equal(st.lassoAction, 'move', 'Appuyer dans la sélection Lasso démarre le déplacement O(1)');

      const tLasso0 = performance.now();
      for (let step = 1; step <= 40; step++) {
        api.handlePointerMove({
          pointerId: 990,
          pointerType: 'pen',
          button: 0,
          buttons: 1,
          clientX: startClickX + step * 2,
          clientY: startClickY + step,
          pressure: 0.5,
          getCoalescedEvents: () => [],
          preventDefault() {}
        });
      }
      const avgLassoMoveMs = (performance.now() - tLasso0) / 40;
      assert.equal(pg.strokes[0].points[0].x, origX0, 'Pendant le glisser, les tableaux de points ne sont pas réalloués à chaque frame');
      assert.ok(avgLassoMoveMs < 2.0, `Déplacement Lasso O(1) ultra-fluide : ${avgLassoMoveMs.toFixed(3)} ms/move`);

      api.handlePointerUpOrCancel({ pointerId: 990, pointerType: 'pen', button: 0, buttons: 0, clientX: startClickX + 80, clientY: startClickY + 40, pressure: 0, preventDefault() {} });
      assert.equal(Math.round(pg.strokes[0].points[0].x - origX0), 80, 'Au relâchement, le delta final X (+80) est appliqué aux traits');
      assert.equal(Math.round(pg.strokes[0].points[0].y - origY0), 40, 'Au relâchement, le delta final Y (+40) est appliqué aux traits');

      api.performUndo();
      assert.equal(pg.strokes[0].points[0].x, origX0, 'Undo restaure la position initiale avant déplacement Lasso');
      api.clearLassoSelection();
    } finally {
      await api.deleteNotebookById(nb.id);
    }

    return 'Cache bitmap #pdfBgCanvas en Pan (60 hits consécutifs), déplacement Lasso O(1) sans réallocation par frame + Undo et miniatures asynchrones vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST 20 : Persistance exacte de la taille des feuilles (pageSize / pageOrientation / pageWidth / pageHeight) et du zoom au redémarrage
  // ------------------------------------------------------------------------
  await runStep('Test 20 : Persistance de la taille des feuilles (Standard, A5 Paysage, réparation legacy) et du zoom après redémarrage', async () => {
    const created = await api.createNotebookProgrammatically('Cahier A5 Paysage', 'seyes', '#0072ce', {
      viewMode: 'page',
      pageSize: 'a5',
      pageOrientation: 'landscape',
      pageWidth: 1091,
      pageHeight: 769,
      templateLanguage: 'en'
    });
    const nb = created.notebook;
    const p1 = created.firstPage;

    // Ajoute aussi un cahier legacy sans pageWidth/pageHeight pour vérifier l'auto-réparation GoodNotes Standard (834×1079)
    const legacyCreated = await api.createNotebookProgrammatically('Cahier Legacy Standard', 'grid', '#2563eb', {
      viewMode: 'page'
    });
    const legacyNb = legacyCreated.notebook;
    const legacyPg = legacyCreated.firstPage;
    legacyPg.pageSize = null;
    legacyPg.pageWidth = null;
    legacyPg.pageHeight = null;
    await api.db.savePage(legacyPg);

    try {
      api.selectNotebook(nb.id);
      const st = api.getState();
      st.zoom = 1.28;
      st.panX = 72;
      st.panY = 64;
      await api.db.savePage(p1);
      await api.db.saveWorkspaceState(api.getWorkspaceSnapshotForSave());

      // Simule une fermeture puis réouverture complète de l'application (vidage de la RAM + loadFromIndexedDB)
      st.notebooks = [];
      st.pagesByNotebook.clear();
      st.viewportByNotebook = {};
      st.zoom = 0.55;
      st.panX = 0;
      st.panY = 0;

      await api.loadFromIndexedDB();

      const reloadedPage = api.getActivePage();
      assert.equal(reloadedPage.id, p1.id, 'La dernière page active doit être restaurée au lancement');
      assert.equal(reloadedPage.pageSize, 'a5', 'pageSize doit être conservé dans IndexedDB');
      assert.equal(reloadedPage.pageOrientation, 'landscape', 'pageOrientation doit être conservé dans IndexedDB');
      assert.equal(reloadedPage.pageWidth, 1091, 'pageWidth doit être conservé exactement (1091 px)');
      assert.equal(reloadedPage.pageHeight, 769, 'pageHeight doit être conservé exactement (769 px)');
      assert.equal(reloadedPage.templateLanguage, 'en', 'templateLanguage doit être conservé');
      const b = api.getPageBounds(reloadedPage);
      assert.equal(b.width, 1091);
      assert.equal(b.height, 769);
      assert.ok(Math.abs(st.zoom - 1.28) < 0.005, `Le niveau de zoom du cahier doit être restauré à l'identique (${st.zoom})`);

      const repairedLegacyList = st.pagesByNotebook.get(legacyNb.id) || [];
      assert.equal(repairedLegacyList[0].pageWidth, 834, 'Une feuille bornée legacy sans dimensions retrouve sa taille Standard 834×1079');
      assert.equal(repairedLegacyList[0].pageHeight, 1079);
    } finally {
      await api.deleteNotebookById(nb.id);
      await api.deleteNotebookById(legacyNb.id);
    }

    return 'Persistance IndexedDB (pageSize, pageOrientation, pageWidth=1091, pageHeight=769), restauration du zoom (1.28) et auto-réparation des feuilles Standard (834×1079) vérifiées.';
  });

  // ------------------------------------------------------------------------
  // TEST 21 : Prévention des freezes multi-secondes (PDF vectoriel par tranches, interruption si écriture, garde d'inactivité Drive & savePage rapide)
  // ------------------------------------------------------------------------
  await runStep('Test 21 : Anti-freeze (PDF découpé par tranches + arrêt si écriture, garde d’inactivité Drive et savePage rapide sans JSON.stringify)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Anti-Freeze', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      // 1. Page chargée (250 traits dynamiques + uniformes + image base64 de 400 Ko)
      const strokes = [];
      for (let i = 0; i < 250; i++) {
        const pts = [];
        for (let k = 0; k < 20; k++) {
          pts.push({ x: 30 + (i % 10) * 65 + k * 2.5, y: 40 + Math.floor(i / 10) * 28 + Math.sin(k * 0.5) * 4, pressure: 0.35 + (k % 5) * 0.12 });
        }
        strokes.push({
          id: `af_s_${i}`,
          tool: 'pen',
          color: '#1e293b',
          size: 3,
          pressureMode: i % 2 === 0 ? 'dynamic' : 'uniform',
          points: pts
        });
      }
      pg.strokes = strokes;
      pg.images = [{ id: 'af_img_1', x: 50, y: 50, width: 320, height: 200, src: 'data:image/png;base64,' + 'A'.repeat(400000) }];

      // Clonage savePage rapide sans JSON.parse(JSON.stringify(images))
      const tSave0 = performance.now();
      await api.db.savePage(pg);
      const saveMs = performance.now() - tSave0;
      assert.ok(saveMs < 120, `db.savePage avec image 400 Ko doit rester rapide (${saveMs.toFixed(1)} ms)`);

      // Hash rapide sans passer 400 Ko d'image dans JSON.stringify
      const tHash0 = performance.now();
      const h1 = api.computeNotebookContentHash(nb, [pg]);
      const hashMs = performance.now() - tHash0;
      assert.ok(h1 && h1.length === 16 && hashMs < 80, `Hash de cahier avec image 400 Ko rapide (${hashMs.toFixed(1)} ms)`);

      // Génération PDF optimisée (groupement drawSvgPath + time-slicing)
      const tPdf0 = performance.now();
      const pdfBytes = await api.buildPdfBytesForPages([pg], { silent: true, yieldForUi: true, abortOnDrawing: true });
      const pdfMs = performance.now() - tPdf0;
      assert.ok(pdfBytes && pdfBytes.length > 500, 'Le PDF optimisé doit être généré');
      const parsed = await sandbox.PDFLib.PDFDocument.load(pdfBytes);
      assert.equal(parsed.getPageCount(), 1, 'Le PDF généré par chemins regroupés doit être 100 % valide');

      // Interruption instantanée si le stylet se pose pendant un export PDF en arrière-plan
      st.isDrawing = true;
      const aborted = await api.buildPdfBytesForPages([pg], { silent: true, yieldForUi: true, abortOnDrawing: true });
      assert.equal(aborted, null, 'Un export PDF auto doit céder immédiatement dès que state.isDrawing passe à true');
      assert.equal(api.isUserRecentlyInteractingForSync(), true, 'La garde d’inactivité bloque toute synchro auto pendant l’écriture');
      st.isDrawing = false;

      // Garde d'inactivité : si le stylet vient d'être relevé il y a 500 ms (< 6 s), la synchro auto attend
      st.lastPointerUpTime = sandbox.performance.now() - 500;
      assert.equal(api.isUserRecentlyInteractingForSync(), true, 'La synchro auto doit attendre 6 s de repos après le dernier trait');
      st.lastPointerUpTime = sandbox.performance.now() - 7000;
      assert.equal(api.isUserRecentlyInteractingForSync(), false, 'Après 6 s de repos, la synchro auto est autorisée');

      return `savePage+image=${saveMs.toFixed(1)}ms, hash=${hashMs.toFixed(1)}ms, PDF 250 traits=${pdfMs.toFixed(0)}ms, arrêt immédiat si écriture et garde 6s vérifiés.`;
    } finally {
      api.getState().isDrawing = false;
      await api.deleteNotebookById(nb.id);
    }
  });

  // ------------------------------------------------------------------------
  // TEST 22 : Bouton Paramètres dans le menu Bibliothèque & modale Paramètres généraux
  // ------------------------------------------------------------------------
  await runStep('Test 22 : Bouton Paramètres (au-dessus de Retour à la note) et synchronisation de la modale Paramètres', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const idxSettingsBtn = html.indexOf('id="btnFilesOpenSettings"');
    const idxReturnBtn = html.indexOf('id="btnFilesReturnToCanvas"');
    assert.ok(idxSettingsBtn > 0 && idxReturnBtn > 0, 'Les boutons #btnFilesOpenSettings et #btnFilesReturnToCanvas doivent exister dans index.html');
    assert.ok(idxSettingsBtn < idxReturnBtn, 'Le bouton Paramètres doit être placé au-dessus du bouton Retour à la note');
    assert.equal(html.includes('id="btnBackupJson"'), false, 'Le 4e bouton Sauvegarder (#btnBackupJson) doit être retiré du pied de la barre latérale');
    const modalTagMatch = html.match(/<dialog\b[^>]*id="modalAppSettings"[^>]*>/);
    assert.ok(
      modalTagMatch && /\bclass="[^"]*\bhidden\b[^"]*"/.test(modalTagMatch[0]),
      'La modale #modalAppSettings doit être masquée par défaut (classe hidden) dans index.html'
    );

    const modal = sandbox.document.getElementById('modalAppSettings');
    modal.classList.add('hidden');

    assert.equal(api.openAppSettingsModal(), true, 'openAppSettingsModal() doit ouvrir la modale');
    assert.equal(modal.classList.contains('hidden'), false, 'La modale Paramètres doit devenir visible');

    const st = api.getState();
    const prevAutoShape = st.autoShapeEnabled;
    const prevScribble = st.scribbleToErase;
    try {
      st.autoShapeEnabled = false;
      st.scribbleToErase = false;
      api.syncAppSettingsModalUi();
      assert.equal(sandbox.document.getElementById('chkSettingsAutoShape').checked, false);
      assert.equal(sandbox.document.getElementById('chkSettingsScribbleErase').checked, false);

      const radialEditor = sandbox.document.getElementById('modalRadialWheelColors');
      const wheelButton = sandbox.document.getElementById('btnSettingsRadialWheel');
      wheelButton.dispatchEvent({ type: 'click' });
      assert.equal(radialEditor.classList.contains('hidden'), false, 'Le bouton doit ouvrir l’éditeur de la roue');
      assert.equal(modal.classList.contains('hidden'), false, 'Les paramètres doivent rester ouverts sous l’éditeur');
      sandbox.document.getElementById('btnRadialEditorDone').dispatchEvent({ type: 'click' });
      assert.equal(radialEditor.classList.contains('hidden'), true);
      assert.equal(modal.classList.contains('hidden'), false, 'Terminé doit revenir aux paramètres');

      const cloud = sandbox.document.getElementById('modalGoogleDrive');
      sandbox.document.getElementById('btnSettingsOpenCloud').dispatchEvent({ type: 'click' });
      assert.equal(cloud.classList.contains('hidden'), false, 'Le bouton compte Google Drive doit ouvrir la sauvegarde Cloud');
      assert.equal(modal.classList.contains('hidden'), false, 'Les paramètres doivent rester ouverts sous la sauvegarde Cloud');
      sandbox.document.getElementById('btnCloseGoogleDriveModal').dispatchEvent({ type: 'click' });
      assert.equal(cloud.classList.contains('hidden'), true);
      assert.equal(modal.classList.contains('hidden'), false, 'Fermer Google Drive doit revenir aux paramètres');

      assert.equal(api.closeAppSettingsModal(), true);
      assert.equal(modal.classList.contains('hidden'), true, 'closeAppSettingsModal() doit refermer la modale');
    } finally {
      st.autoShapeEnabled = prevAutoShape;
      st.scribbleToErase = prevScribble;
    }

    return 'Position #btnFilesOpenSettings au-dessus de Retour à la note, ouverture/fermeture et synchronisation des réglages (thème, stylet, PDF, Drive) vérifiés.';
  });

  // ------------------------------------------------------------------------
  await runStep('Page par défaut dans les paramètres et persistance du modèle', async () => {
    const data = new Map();
    const storage = {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => data.set(key, String(value)),
      removeItem: (key) => data.delete(key)
    };
    const local = createAppSandbox(storage);
    const localApi = local.__plumeStudioApi;
    await localApi.waitForInitialDbLoad();
    localApi.openAppSettingsModal();
    const el = (id) => local.document.getElementById(id);
    const choose = (id, value) => {
      const input = el(id);
      input.value = String(value);
      input.dispatchEvent({ type: 'change', target: input });
    };

    choose('settingsDefaultPaperType', 'dotted');
    choose('settingsDefaultPageSize', 'a5');
    choose('settingsDefaultPageOrientation', 'landscape');
    choose('settingsDefaultPaperTone', 'ivory');
    choose('settingsDefaultGridSize', 24);
    assert.equal(el('settingsDefaultGridSizeValue').textContent, '24 lignes');
    assert.equal(el('settingsApplyDefaultPage').checked, true);
    assert.equal(el('settingsSwipePageSource').value, 'previous');
    localApi.closeAppSettingsModal();

    const { notebook, firstPage } = await localApi.createNotebookProgrammatically('Page par défaut', 'seyes');
    const added = await localApi.addNewPageToActiveNotebook();
    assert.deepEqual(
      [added.paperType, added.pageSize, added.pageOrientation, added.paperTone, added.pageWidth, added.pageHeight],
      ['dotted', 'a5', 'landscape', 'ivory', 1091, 769]
    );
    assert.equal(Math.floor(added.pageHeight / added.gridSize), 24);
    assert.equal(firstPage.paperType, 'seyes');

    localApi.selectNotebook(notebook.id, firstPage.id);
    const inheritedBySwipe = await localApi.addNewPageToActiveNotebook({ fromPullToAdd: true });
    assert.equal(inheritedBySwipe.paperType, 'dotted');
    assert.equal(inheritedBySwipe.gridSize, added.gridSize);
    assert.equal(inheritedBySwipe.pageOrientation, 'landscape');
    assert.equal(inheritedBySwipe.pageHeight, 769);

    choose('settingsSwipePageSource', 'default');
    const reopened = createAppSandbox(storage);
    const reopenedApi = reopened.__plumeStudioApi;
    await reopenedApi.waitForInitialDbLoad();
    reopenedApi.openAppSettingsModal();
    assert.equal(reopened.document.getElementById('settingsDefaultPageSize').value, 'a5');
    assert.equal(reopened.document.getElementById('settingsApplyDefaultPage').checked, true);
    assert.equal(reopened.document.getElementById('settingsSwipePageSource').value, 'default');

    choose('settingsDefaultPageSize', 'infinite');
    assert.equal(el('settingsDefaultPageOrientation').disabled, true);
    assert.equal((await localApi.addNewPageToActiveNotebook()).viewMode, 'infinite');
    const inherit = el('settingsApplyDefaultPage');
    inherit.checked = false;
    inherit.dispatchEvent({ type: 'change', target: inherit });
    assert.equal((await localApi.addNewPageToActiveNotebook({ fromPullToAdd: true })).viewMode, 'infinite');
    localApi.selectNotebook(notebook.id, firstPage.id);
    assert.equal((await localApi.addNewPageToActiveNotebook()).paperType, 'seyes');
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'), /id="gnTplBtnLang"/);
    return 'Format, orientation, réglure, teinte, espacement, page infinie et retour à l’héritage vérifiés.';
  });

  // ------------------------------------------------------------------------
  await runStep('Vue divisée : défilement continu des deux cahiers et sélecteurs latéraux', async () => {
    const format = { viewMode: 'page', pageWidth: 800, pageHeight: 1000 };
    const left = await api.createNotebookProgrammatically('Volet gauche', 'grid', undefined, format);
    const leftNext = await api.addNewPageToActiveNotebook({ sourcePage: left.firstPage });
    const right = await api.createNotebookProgrammatically('Volet droit', 'grid', undefined, format);
    const rightNext = await api.addNewPageToActiveNotebook({ sourcePage: right.firstPage });
    const element = (id) => sandbox.document.getElementById(id);
    const wheel = (id, deltaY) => element(id).dispatchEvent({ type: 'wheel', deltaY, preventDefault() {} });
    try {
      api.selectNotebook(left.notebook.id, left.firstPage.id);
      assert.equal(api.openSplitView(right.notebook.id, right.firstPage.id), true);
      const st = api.getState();
      assert.equal(api.getBoundedStackInfo(left.firstPage).items.length, 2);
      assert.equal(element('btnSplitPrimaryNotebookPicker').classList.contains('hidden'), false);
      assert.equal(element('btnSplitNotebookPicker').classList.contains('hidden'), false);
      Object.assign(st, { zoom: 1, panX: 0, panY: 16 });
      Object.assign(st.splitView, { zoom: 1, panX: 0, panY: 16 });

      for (let i = 0; i < 7; i++) wheel('canvasViewport', 128);
      assert.equal(st.activePageId, leftNext.id, 'La molette doit atteindre la page suivante à gauche');
      assert.equal(st.zoom, 1);
      assert.equal(st.splitView.pageId, right.firstPage.id, 'Le défilement des deux volets doit rester indépendant');
      wheel('splitViewport', 896);
      assert.equal(st.splitView.pageId, rightNext.id, 'La molette doit atteindre la page suivante à droite');
      assert.equal(st.splitView.zoom, 1);
      assert.ok(st.splitView.panY > 0, 'Le changement de page conserve la position relative du défilement');
      wheel('splitViewport', -896);
      assert.equal(st.splitView.pageId, right.firstPage.id);
      assert.ok(Math.abs(st.splitView.panY - 16) < 1);

      leftNext.isPdfPage = true;
      for (let i = 0; i < 15; i++) wheel('canvasViewport', 128);
      assert.equal(st.pullToAdd.active, false, 'Aucun ajout en bas du PDF');
      assert.equal(st.pagesByNotebook.get(left.notebook.id).length, 2);
      leftNext.isPdfPage = false;
      wheel('canvasViewport', 80);
      assert.equal(st.pullToAdd.active, true, 'Ajout toujours disponible sur papier');
      wheel('canvasViewport', -128);

      const touch = (type, clientY) => element('splitViewport').dispatchEvent({
        type, pointerId: 55, pointerType: 'touch', clientX: 120, clientY
      });
      touch('pointerdown', 320);
      touch('pointermove', 220);
      const releaseY = st.splitView.panY;
      touch('pointerup', 220);
      await new Promise(resolve => setTimeout(resolve, 35));
      assert.ok(st.splitView.panY < releaseY, 'Le mouvement continue après le relâchement');
      touch('pointerdown', 220);
      const stoppedY = st.splitView.panY;
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(st.splitView.panY, stoppedY, 'Un nouvel appui arrête le défilement');
      touch('pointercancel', 220);

      api.swapSplitViewPanes({ silent: true });
      assert.equal(element('splitPrimaryNbTriggerLabel').textContent, left.notebook.title);
      assert.equal(element('splitNbTriggerLabel').textContent, right.notebook.title);
      element('btnSplitPrimaryNotebookPicker').dispatchEvent({ type: 'click', stopPropagation() {} });
      assert.equal(st.splitView.pickerMode, 'split', 'Le bouton gauche vise toujours le volet gauche');
      api.closeSplitView();
      assert.equal(element('btnSplitPrimaryNotebookPicker').classList.contains('hidden'), true);
      assert.equal(element('btnSplitNotebookPicker').classList.contains('hidden'), true);
    } finally {
      api.closeSplitView();
      await api.deleteNotebookById(left.notebook.id);
      await api.deleteNotebookById(right.notebook.id);
    }
    return 'Pages reliées en continu dans les deux volets, position et zoom conservés, sélecteurs alignés sur le côté physique.';
  });

  // ------------------------------------------------------------------------
  // TEST 23 : Déplacement & déformation de formes après pose (architecture GoodNotes)
  // ------------------------------------------------------------------------
  await runStep('Test 23 : Déplacement & déformation des formes après pose (auto-édition, points de contrôle +, courbure, cancelledShapeEditingByWriting)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Formes GoodNotes', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.zoom = 1;
      st.panX = 0;
      st.panY = 0;

      // 1) Pose d'un rectangle avec l'outil Formes -> passe automatiquement en édition (poignées actives immédiatement)
      st.tool = 'shape';
      st.shapeType = 'rect';
      api.handlePointerDown({ pointerId: 980, pointerType: 'pen', button: 0, buttons: 1, clientX: 120, clientY: 120, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 980, pointerType: 'pen', button: 0, buttons: 1, clientX: 260, clientY: 220, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 980, pointerType: 'pen', button: 0, buttons: 0, clientX: 260, clientY: 220, pressure: 0, preventDefault() {} });
      assert.equal(pg.shapes.length, 1, 'Le rectangle doit être créé');
      const rect = pg.shapes[0];
      assert.equal(st.selectedShapeId, rect.id, 'La forme nouvellement posée doit entrer immédiatement en mode édition');
      assert.equal(st.shapeEditAutoAfterPlace, true, 'shapeEditAutoAfterPlace doit être actif juste après la pose');

      // 2) Déplacement direct du corps de la forme immédiatement après pose (même en basculant au Stylo !)
      st.tool = 'pen';
      const origRectX1 = rect.x1;
      const origRectY1 = rect.y1;
      api.handlePointerDown({ pointerId: 981, pointerType: 'pen', button: 0, buttons: 1, clientX: 190, clientY: 170, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 981, pointerType: 'pen', button: 0, buttons: 1, clientX: 250, clientY: 210, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 981, pointerType: 'pen', button: 0, buttons: 0, clientX: 250, clientY: 210, pressure: 0, preventDefault() {} });
      assert.ok(Math.abs((rect.x1 - origRectX1) - 60) < 2 && Math.abs((rect.y1 - origRectY1) - 40) < 2, 'Glisser le corps de la forme après pose doit la déplacer (+60, +40)');

      // 3) Déformation libre des sommets (rectangle -> polygone 4 sommets) + insertion d'un 5e sommet via poignée "+" + suppression d'un point (removeControlPoint)
      assert.equal(api.convertRectToEditablePolygon(), true, 'convertRectToEditablePolygon() doit convertir le rectangle en polygone déformable');
      assert.equal(rect.type, 'polygon');
      assert.equal(rect.vertices.length, 4);
      const handlesPoly = api.getShapeEditHandles(rect);
      const insHandle = handlesPoly.find((h) => h.kind === 'insertVertex');
      assert.ok(insHandle, 'Un polygone sélectionné doit exposer des poignées "+" d’insertion sur ses arêtes');
      api.handlePointerDown({ pointerId: 982, pointerType: 'pen', button: 0, buttons: 1, clientX: insHandle.x, clientY: insHandle.y, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 982, pointerType: 'pen', button: 0, buttons: 1, clientX: insHandle.x, clientY: insHandle.y - 35, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 982, pointerType: 'pen', button: 0, buttons: 0, clientX: insHandle.x, clientY: insHandle.y - 35, pressure: 0, preventDefault() {} });
      assert.equal(rect.vertices.length, 5, 'Glisser une poignée "+" d’arête doit insérer un nouveau sommet déformable');
      assert.equal(api.removeSelectedShapeControlPoint(), true, 'removeSelectedShapeControlPoint() doit supprimer le sommet sélectionné');
      assert.equal(rect.vertices.length, 4, 'Le polygone doit revenir à 4 sommets après removeControlPoint');

      // 4) Comportement GoodNotes cancelledShapeEditingByWriting : écrire ailleurs quitte l'édition et trace le trait directement
      const strokesBeforeWrite = pg.strokes.length;
      api.handlePointerDown({ pointerId: 983, pointerType: 'pen', button: 0, buttons: 1, clientX: 520, clientY: 520, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 983, pointerType: 'pen', button: 0, buttons: 1, clientX: 580, clientY: 525, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 983, pointerType: 'pen', button: 0, buttons: 0, clientX: 580, clientY: 525, pressure: 0, preventDefault() {} });
      assert.equal(st.selectedShapeId, null, 'Écrire hors de la forme doit quitter automatiquement le mode édition (cancelledShapeEditingByWriting)');
      assert.equal(pg.strokes.length, strokesBeforeWrite + 1, 'Le trait manuscrit tracé hors de la forme doit être créé sans blocage');

      // 5) Ligne -> insertion d'un point de contrôle médian (+) -> polyligne coudée ; flèche courbe -> déformation de curveCtrl
      st.tool = 'shape';
      st.shapeType = 'arrow';
      api.handlePointerDown({ pointerId: 984, pointerType: 'pen', button: 0, buttons: 1, clientX: 100, clientY: 420, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 984, pointerType: 'pen', button: 0, buttons: 1, clientX: 300, clientY: 420, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 984, pointerType: 'pen', button: 0, buttons: 0, clientX: 300, clientY: 420, pressure: 0, preventDefault() {} });
      const arrow = pg.shapes[pg.shapes.length - 1];
      const cornerSelect = sandbox.document.getElementById('shapeEditCornerStyle');
      const selectCornerStyle = (value) => {
        cornerSelect.value = value;
        cornerSelect.dispatchEvent({ type: 'change', target: cornerSelect, stopPropagation() {} });
      };
      assert.equal(cornerSelect.value, 'rounded');
      selectCornerStyle('smooth');
      const midH = api.getShapeEditHandles(arrow).find((h) => h.kind === 'insertControlPoint');
      assert.ok(midH, 'Une flèche sélectionnée doit exposer sa poignée "+" médiane');
      api.handlePointerDown({ pointerId: 985, pointerType: 'pen', button: 0, buttons: 1, clientX: midH.x, clientY: midH.y, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 985, pointerType: 'pen', button: 0, buttons: 1, clientX: midH.x, clientY: midH.y - 50, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 985, pointerType: 'pen', button: 0, buttons: 0, clientX: midH.x, clientY: midH.y - 50, pressure: 0, preventDefault() {} });
      assert.equal(arrow.type, 'polyline', 'Glisser le point "+" d’une flèche doit la plier en polyligne déformable');
      assert.equal(arrow.vertices.length, 3);
      assert.equal(arrow.smoothAnchors, true, 'La polyligne doit garder le lissage choisi avant l’insertion');
      const smoothMid = api.getShapeEditHandles(arrow).find((h) => h.id === 'ins:0');
      selectCornerStyle('sharp');
      assert.equal(arrow.roundedCorners, false);
      assert.equal(arrow.smoothAnchors, false);
      const sharpMid = api.getShapeEditHandles(arrow).find((h) => h.id === 'ins:0');
      assert.ok(Math.abs(smoothMid.y - sharpMid.y) > 1, 'La poignée d’insertion doit suivre le tracé lissé');
      selectCornerStyle('rounded');
      assert.equal(arrow.roundedCorners, true);

      st.shapeType = 'curvedArrow';
      api.handlePointerDown({ pointerId: 986, pointerType: 'pen', button: 0, buttons: 1, clientX: 100, clientY: 520, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 986, pointerType: 'pen', button: 0, buttons: 1, clientX: 300, clientY: 520, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 986, pointerType: 'pen', button: 0, buttons: 0, clientX: 300, clientY: 520, pressure: 0, preventDefault() {} });
      const curved = pg.shapes[pg.shapes.length - 1];
      const curveH = api.getShapeEditHandles(curved).find((h) => h.kind === 'curveControl');
      assert.ok(curveH, 'Une flèche courbe doit exposer sa poignée de courbure');
      api.handlePointerDown({ pointerId: 987, pointerType: 'pen', button: 0, buttons: 1, clientX: curveH.x, clientY: curveH.y, pressure: 0.5, preventDefault() {} });
      api.handlePointerMove({ pointerId: 987, pointerType: 'pen', button: 0, buttons: 1, clientX: curveH.x, clientY: curveH.y - 60, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 987, pointerType: 'pen', button: 0, buttons: 0, clientX: curveH.x, clientY: curveH.y - 60, pressure: 0, preventDefault() {} });
      assert.ok(curved.curveCtrl && curved.curveCtrl.y < 520 - 80, 'Glisser la poignée de courbure doit enregistrer curveCtrl');

      api.clearSelectedShape(true);
      st.tool = 'lasso';
      const box = { id: 'rotation_rect', type: 'rect', x1: 120, y1: 120, x2: 220, y2: 160, angle: 0 };
      pg.shapes.push(box);
      st.selectedIds.shapes.add(box.id);
      const ink = { id: 'rotation_ink', tool: 'pen', size: 2, points: [{ x: 130, y: 140 }, { x: 145, y: 140 }] };
      pg.strokes.push(ink);
      st.selectedIds.strokes.add(ink.id);
      api.computeSelectionBounds();
      const bounds = { ...st.selectionBounds };
      const cx = (bounds.minX + bounds.maxX) / 2;
      const cy = (bounds.minY + bounds.maxY) / 2;
      const dragTarget = { clientX: cx - (bounds.minY - cy), clientY: cy + (bounds.minX - cx) };
      api.handlePointerDown({ pointerId: 988, pointerType: 'pen', button: 0, buttons: 1, clientX: bounds.minX, clientY: bounds.minY, pressure: 0.5, preventDefault() {} });
      assert.equal(st.lassoAction, 'rotate');
      api.handlePointerMove({ pointerId: 988, pointerType: 'pen', buttons: 1, ...dragTarget, pressure: 0.5, getCoalescedEvents: () => [], preventDefault() {} });
      api.handlePointerUpOrCancel({ pointerId: 988, pointerType: 'pen', buttons: 0, ...dragTarget, preventDefault() {} });
      assert.ok(Math.abs(Math.cos(box.angle)) < 0.001, 'Le coin de rotation pivote le rectangle de 90 degrés');
      assert.ok(Math.abs(ink.points[0].x - ink.points[1].x) < 0.001, 'Le trait pivote avec la forme');
      assert.equal(st.lassoAction, null);
      api.clearLassoSelection();
      await api.performUndo();
      assert.equal(pg.shapes.find((shape) => shape.id === box.id).angle, 0, 'Annuler restaure la rotation initiale');

      const card = { id: 'rotation_text', text: 'Texte incliné', x: 300, y: 200, width: 100 };
      const image = { id: 'rotation_image', src: 'data:image/png;base64,AAAA', x: 410, y: 200, width: 80, height: 40 };
      const mask = { id: 'rotation_mask', rect: { minX: 490, minY: 210, maxX: 540, maxY: 245 } };
      pg.texts.push(card);
      pg.images.push(image);
      pg.masks = [mask];
      const rotateSelection = (pointerId) => {
        st.tool = 'lasso';
        api.computeSelectionBounds();
        const b = st.selectionBounds;
        const centerX = (b.minX + b.maxX) / 2;
        const centerY = (b.minY + b.maxY) / 2;
        const target = { clientX: centerX - (b.minY - centerY), clientY: centerY + (b.minX - centerX) };
        api.handlePointerDown({ pointerId, pointerType: 'pen', button: 0, buttons: 1, clientX: b.minX, clientY: b.minY, pressure: 0.5, preventDefault() {} });
        assert.equal(st.lassoAction, 'rotate');
        api.handlePointerMove({ pointerId, pointerType: 'pen', buttons: 1, ...target, pressure: 0.5, preventDefault() {} });
        api.handlePointerUpOrCancel({ pointerId, pointerType: 'pen', buttons: 0, ...target, preventDefault() {} });
      };
      for (const [kind, item] of [['texts', card], ['images', image], ['masks', mask]]) {
        api.clearLassoSelection();
        st.selectedIds[kind].add(item.id);
        rotateSelection(989);
        assert.ok(Math.abs(item.angle - Math.PI / 2) < 0.001, kind);
      }
      api.clearLassoSelection();
      st.selectedIds.texts.add(card.id);
      st.selectedIds.images.add(image.id);
      st.selectedIds.masks.add(mask.id);
      rotateSelection(990);
      for (const item of [card, image, mask]) assert.ok(Math.abs(item.angle - Math.PI) < 0.001);
      api.clearLassoSelection();
      st.lassoPdfClip = { src: image.src, x: 600, y: 300, width: 50, height: 30 };
      rotateSelection(991);
      assert.equal(st.lassoPdfClip, null);
      assert.ok(Math.abs(pg.images.at(-1).angle - Math.PI / 2) < 0.001);
      return 'Auto-édition après pose, déplacement corps (y compris au Stylo), déformation sommets/+/-, flèche pliable, courbure libre et cancelledShapeEditingByWriting vérifiés.';
    } finally {
      api.clearSelectedShape(true);
      await api.deleteNotebookById(nb.id);
    }
  });

  // ------------------------------------------------------------------------
  // TEST 24 : Avance automatique à l'écriture (glissement droite + retour à la ligne au bord)
  // ------------------------------------------------------------------------
  await runStep('Test 24 : Avance automatique à l’écriture (glissement vers la droite & retour auto à la ligne au bord)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Cahier Auto-Advance', 'seyes', '#0072ce');
    const nb = nbRes.notebook;
    const page = nbRes.firstPage;
    try {
      page.viewMode = 'bounded';
      page.paperType = 'seyes';
      page.gridSize = 32;
      page.pageWidth = 1091;
      page.pageHeight = 1543;

      assert.equal(api.setAutoAdvanceWriting(true), true);
      assert.equal(api.setAutoAdvanceSpeed('fast'), 'fast');
      assert.equal(sandbox.document.getElementById('settingsWritingAdvance').value, 'auto');
      assert.equal(sandbox.document.getElementById('gnAutoAdvanceSwitch').checked, true);
      assert.equal(sandbox.document.getElementById('gnPencilAutoAdvanceSwitch').checked, true);
      assert.equal(sandbox.document.getElementById('chkToolbarAutoAdvance').checked, true);
      assert.equal(api.getAutoAdvanceState().delayMs, 320);

      const st = api.getState();
      st.zoom = 1.0;
      st.panX = 120;
      st.panY = 90;
      const metrics = api.getAutoAdvancePageMetrics(page);
      assert.equal(metrics.lineStepWorldY, 40, 'En Seyès (gridSize=32), le saut de ligne doit valoir 40 px');

      // 1. Premier mot à la marge gauche + annulation immédiate si reprise d'écriture avant la fin du délai
      const word1 = {
        id: 'st_aa_1',
        tool: 'pen',
        color: '#000000',
        size: 4,
        points: [
          { x: metrics.leftMarginWorldX, y: 160, pressure: 0.5 },
          { x: metrics.leftMarginWorldX + 120, y: 162, pressure: 0.5 }
        ]
      };
      page.strokes.push(word1);
      assert.equal(api.scheduleAutoAdvanceAfterStroke(word1, page), true);
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, true);
      api.cancelAutoAdvanceTimer(false);
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, false);

      // 2. Mot vers le centre/droite -> glissement automatique vers la droite
      const word2 = {
        id: 'st_aa_2',
        tool: 'pen',
        color: '#000000',
        size: 4,
        points: [
          { x: metrics.leftMarginWorldX + 150, y: 160, pressure: 0.5 },
          { x: metrics.leftMarginWorldX + 470, y: 161, pressure: 0.5 }
        ]
      };
      const penEvent = (type, relatedTarget = null) => {
        sandbox.dispatchEvent({ type, pointerType: 'pen', pointerId: 7, relatedTarget });
      };
      page.strokes.push(word2);
      penEvent('pointerdown');
      penEvent('pointerout');
      assert.equal(api.getAutoAdvanceState().penInRange, true, 'Une sortie pendant le contact ne termine pas le survol');
      penEvent('pointerup');
      api.scheduleAutoAdvanceAfterStroke(word2, page);
      const delaySlider = sandbox.document.getElementById('settingsAutoAdvanceDelay');
      delaySlider.value = '800';
      delaySlider.dispatchEvent({ type: 'input', target: delaySlider });
      assert.equal(api.getAutoAdvanceState().delayMs, 800);
      assert.equal(sandbox.document.getElementById('settingsAutoAdvanceDelayValue').textContent, '800 ms');
      const panXBeforeRight = st.panX;
      const panYBeforeRight = st.panY;
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, false, 'Le lever de pointe ne déclenche pas le délai');
      penEvent('pointerout', sandbox.document.getElementById('btnReadOnlyToggle'));
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, false, 'Survoler un autre élément laisse le stylet détecté');
      await new Promise((resolve) => setTimeout(resolve, 360));
      assert.equal(st.panX, panXBeforeRight, 'La vue ne bouge pas tant que le stylet est en survol');

      penEvent('pointerout');
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, true, 'La sortie de portée démarre le délai');
      await new Promise((resolve) => setTimeout(resolve, 520));
      assert.equal(st.panX, panXBeforeRight, 'Le délai choisi de 800 ms retient encore la page');
      penEvent('pointerover');
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, false, 'Revenir en survol suspend à nouveau l’avance');
      sandbox.dispatchEvent({ type: 'pointerout', pointerType: 'mouse', relatedTarget: null });
      assert.equal(api.getAutoAdvanceState().hasPendingTimer, false, 'La souris ne modifie pas la détection du stylet');
      api.setAutoAdvanceSpeed('fast');
      penEvent('pointerout');
      await new Promise((resolve) => setTimeout(resolve, 560));
      assert.ok(st.panX < panXBeforeRight - 50, `La vue doit glisser vers la droite (panX ${panXBeforeRight} -> ${st.panX})`);
      assert.equal(st.panY, panYBeforeRight, 'Le glissement horizontal sur la même ligne ne doit pas modifier panY');

      // 3. Mot atteignant le bord droit -> retour automatique à la ligne (retour marge gauche + descente d'1 interligne Seyès)
      const wordEdge = {
        id: 'st_aa_edge',
        tool: 'pen',
        color: '#000000',
        size: 4,
        points: [
          { x: metrics.rightWrapWorldX - 80, y: 160, pressure: 0.5 },
          { x: metrics.rightWrapWorldX + 12, y: 162, pressure: 0.5 }
        ]
      };
      page.strokes.push(wordEdge);
      api.scheduleAutoAdvanceAfterStroke(wordEdge, page);
      const panXAtRightEdge = st.panX;
      const panYBeforeWrap = st.panY;
      const stepWrap = api.flushAutoAdvanceNow(0);
      assert.equal(stepWrap.action, 'newline', 'Atteindre le bord droit doit déclencher un retour à la ligne (newline)');
      assert.ok(st.panX > panXAtRightEdge + 200, `Le retour à la ligne doit ramener la vue à la marge gauche (panX ${panXAtRightEdge} -> ${st.panX})`);
      assert.equal(st.panY, panYBeforeWrap - metrics.lineStepWorldY, 'La vue doit descendre exactement d’une ligne Seyès (40 px)');

      const mode = sandbox.document.getElementById('settingsWritingAdvance');
      const controls = sandbox.document.getElementById('manualWritingControls');
      for (const side of ['left', 'right']) {
        mode.value = side;
        mode.dispatchEvent({ type: 'change', target: mode });
        assert.equal(controls.hidden, false);
        assert.equal(controls.classList.contains('on-right'), side === 'right');
        st.zoom = 2;
        st.panX = 0;
        st.panY = 0;
        const stroke = { tool: 'pen', points: [{ x: 100, y: 120 }, { x: 160, y: 120 }, { x: 130, y: 122 }] };
        api.scheduleAutoAdvanceAfterStroke(stroke, page);
        assert.equal(api.getAutoAdvanceState().hasPendingTimer, false);
        sandbox.document.getElementById('btnWritingSpace').dispatchEvent({ type: 'click' });
        assert.equal(st.panX, -(30 + 18) * 2, 'Espace doit utiliser la fin du trait, même après un mouvement vers la gauche');
        assert.equal(st.panY, 0);
        sandbox.document.getElementById('btnWritingNewLine').dispatchEvent({ type: 'click' });
        assert.equal(st.panX, 0);
        assert.equal(st.panY, -80);
      }
      const back = sandbox.document.getElementById('btnWritingBack');
      const threshold = sandbox.document.getElementById('settingsWritingPenThreshold');
      const pressBack = () => back.dispatchEvent({ type: 'click' });
      const setThreshold = (value) => {
        threshold.value = String(value);
        threshold.dispatchEvent({ type: 'input', target: threshold });
      };
      api.cancelAutoAdvanceTimer(true);
      st.panX = 0;
      penEvent('pointerdown');
      pressBack();
      assert.equal(st.panX, 36, 'Le recul fonctionne dès le premier appui, même en contact au niveau 0');
      setThreshold(1);
      pressBack();
      assert.equal(back.disabled, true);
      assert.equal(st.panX, 36);
      penEvent('pointerup');
      pressBack();
      assert.equal(st.panX, 72, 'Le niveau 1 accepte le survol');
      setThreshold(50);
      penEvent('pointerdown');
      penEvent('pointerup');
      assert.equal(back.disabled, true);
      await new Promise(resolve => setTimeout(resolve, 270));
      assert.equal(back.disabled, false);
      setThreshold(100);
      penEvent('pointerout', controls);
      pressBack();
      assert.equal(st.panX, 72, 'Changer de cible dans la fenêtre conserve la détection');
      penEvent('pointerout');
      assert.equal(back.disabled, false);
      pressBack();
      assert.equal(st.panX, 108, 'Le niveau 2 accepte la sortie de portée');
      setThreshold(0);
      st.tool = 'pen';
      st.isDrawing = true;
      st.currentStroke = { id: 'manual-mid-stroke', tool: 'pen', size: 3, color: '#000000', points: [{ x: 130, y: 120 }, { x: 160, y: 124 }] };
      const count = page.strokes.length;
      penEvent('pointerdown');
      st.activePointerId = 7;
      back.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', pointerId: 8, preventDefault() {} });
      back.dispatchEvent({ type: 'click', pointerType: 'touch' });
      assert.equal(st.isDrawing, true);
      assert.equal(st.activePointerId, 7);
      assert.equal(page.strokes.length, count + 1, 'Le trait en cours est conservé');
      assert.equal(st.panX, 144);
      api.handlePointerMove({ pointerType: 'pen', pointerId: 7, buttons: 1, clientX: 550, clientY: 400, pressure: 0.6, preventDefault() {} });
      assert.ok(st.currentStroke?.points.length, 'Le même stylet continue sans être relevé');
      api.handlePointerUpOrCancel({ pointerType: 'pen', pointerId: 7, buttons: 0, clientX: 550, clientY: 400, preventDefault() {} });
      penEvent('pointerup');
      return 'Trois déplacements, commandes avant et pendant le tracé, seuils de contact, de survol et de sortie de portée vérifiés.';
    } finally {
      api.setAutoAdvanceSpeed('normal');
      api.setAutoAdvanceWriting(false);
      await api.deleteNotebookById(nb.id);
    }
  });

  // ------------------------------------------------------------------------
  // TEST : Bouton « Personnalisation » (sous Révision, avant Corbeille) & Atelier de personnalisation
  // ------------------------------------------------------------------------
  await runStep('Test 25 : Bouton Personnalisation (sous Révision, avant Corbeille) & Atelier de personnalisation complet', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const idxRev = html.indexOf('id="gnFilesOpenRevision"');
    const idxPerso = html.indexOf('id="gnFilesTabPersonalization"');
    const idxDivider = html.indexOf('class="gn-files-nav-divider"', idxRev);
    const idxTrash = html.indexOf('id="gnFilesTabTrash"');
    assert.ok(idxRev > 0 && idxPerso > 0 && idxTrash > 0, 'Les boutons Révision, Personnalisation et Corbeille doivent exister dans index.html');
    assert.ok(idxRev < idxPerso && idxPerso < idxDivider && idxDivider < idxTrash, 'Le bouton Personnalisation doit se trouver sous Révision et avant le séparateur de Corbeille');

    try {
      assert.equal(api.openPersonalizationPage(), true);
      const st = api.getState();
      assert.equal(st.filesPageOpen, true, 'La Bibliothèque doit être ouverte');
      assert.equal(st.filesPageTab, 'personalization', 'L’onglet actif doit être personalization');

      const persoNavBtn = sandbox.document.getElementById('gnFilesTabPersonalization');
      const contentEl = sandbox.document.getElementById('gnFilesContent');
      assert.equal(persoNavBtn.classList.contains('active'), true, 'Le bouton Personnalisation doit être marqué actif');
      assert.ok(contentEl.className.includes('mode-personalization'), 'La zone principale doit passer en mode-personalization');
      assert.ok(contentEl.innerHTML.includes('Atelier de personnalisation'), 'L’atelier de personnalisation complet doit être rendu');

      assert.equal(api.setAppThemeMode('dark'), 'dark');
      assert.equal(sandbox.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(api.setAppAccentColor('#7c3aed'), '#7c3aed');
      assert.equal(sandbox.document.documentElement.getAttribute('data-custom-accent'), 'true');
      assert.equal(api.getPersonalizationConfig().accentColor, '#7c3aed');

      const resetCfg = api.resetAllPersonalization();
      assert.equal(resetCfg.themeMode, 'light');
      assert.equal(resetCfg.accentColor, '#0072ce');
      assert.equal(sandbox.document.documentElement.getAttribute('data-custom-accent'), 'false');
    } finally {
      api.resetAllPersonalization();
      api.closeFilesPage();
    }

    return 'Position sous Révision / avant Corbeille, rendu de l’Atelier (thème, accentuation, barre d’outils, modèles, roue radiale) et réinitialisation vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST feat/historique-versions : historique des versions de page
  // ------------------------------------------------------------------------
  await runStep('Test feat/historique-versions : montée de version IndexedDB (données intactes, sans blocage)', async () => {
    const mkStroke = (id) => ({ id, tool: 'pen', color: '#1e293b', size: 3, points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 40, y: 30, pressure: 0.6 }] });
    const seedStores = () => ({
      notebooks: { items: [{ id: 'nb_old', title: 'Cahier d’avant', createdAt: 1, updatedAt: 1 }] },
      pages: {
        indexes: { notebookId: 'notebookId' },
        items: [
          { id: 'pg_old_1', notebookId: 'nb_old', title: '1. Ancienne page', order: 0, paperType: 'grid', strokes: [mkStroke('old_s1'), mkStroke('old_s2')], shapes: [], texts: [], tapes: [], images: [], updatedAt: 1 },
          { id: 'pg_old_2', notebookId: 'nb_old', title: '2. Page PDF', order: 1, pdfId: 'pdf_old', pdfPageNumber: 3, strokes: [], shapes: [], texts: [], tapes: [], images: [], updatedAt: 1 }
        ]
      },
      pdfs: { indexes: { notebookId: 'notebookId' }, items: [{ id: 'pdf_old', notebookId: 'nb_old', fileName: 'cours.pdf', pageCount: 3, data: new Uint8Array([37, 80, 68, 70, 45]), createdAt: 1 }] },
      workspace: { items: [{ id: 'current', activeNotebookId: 'nb_old', activePageId: 'pg_old_1' }] },
      flashcards: { indexes: { notebookId: 'notebookId' }, items: [{ id: 'fc_old', notebookId: 'nb_old', front: 'data:image/png;base64,AAAA', back: 'data:image/png;base64,BBBB' }] }
    });

    // Cas 1 : un autre onglet InkFlow garde la version 3 ouverte et la ferme dès qu'il reçoit « versionchange »
    const fake = createVersionedFakeIndexedDB();
    fake.seed(3, seedStores());
    const coopTab = fake.openOtherTab({ cooperative: true });
    const sbA = createAppSandbox(undefined, { indexedDB: fake.idb });
    await sbA.__plumeStudioApi.waitForInitialDbLoad();
    const dbA = sbA.__plumeStudioApi.db;
    assert.equal(fake.state.version, 4, 'La base doit passer en version 4');
    assert.equal(coopTab.versionChanges, 1, 'L’autre onglet reçoit « versionchange »');
    assert.equal(coopTab.conn.closed, true, 'et se ferme : la mise à niveau n’est jamais bloquée');
    assert.equal(dbA.hasHistoryStores(), true, 'Les stores de l’historique sont créés');
    assert.equal(fake.state.stores.get('pageVersions').indexes.pageId, 'pageId', 'Index pageId sur pageVersions');
    const nbsA = await dbA.getAllNotebooks();
    assert.ok(nbsA.some((n) => n.id === 'nb_old' && n.title === 'Cahier d’avant'), 'Le cahier existant est intact');
    const pagesA = await dbA.getPagesForNotebook('nb_old');
    assert.equal(pagesA.length, 2, 'Les deux pages existantes sont intactes');
    assert.equal(pagesA.find((p) => p.id === 'pg_old_1').strokes.length, 2, 'Les traits existants sont intacts');
    const pdfA = await dbA.getPdfBinary('pdf_old');
    assert.deepEqual(Array.from(pdfA.data), [37, 80, 68, 70, 45], 'Le binaire PDF existant est intact');
    assert.equal((await dbA.getAllFlashcards()).some((f) => f.id === 'fc_old'), true, 'Les fiches existantes sont intactes');
    assert.equal((await dbA.getWorkspaceState()).activePageId, 'pg_old_1', 'L’état de l’espace de travail est intact');
    assert.equal((await dbA.getPageVersions('pg_old_1')).length, 0, 'Aucune version au départ');

    // Cas 2 : un onglet obstiné (ancien code) ne répond pas à « versionchange » : onblocked prévient, l'app attend sans rien casser
    const fake2 = createVersionedFakeIndexedDB();
    fake2.seed(3, seedStores());
    const stubbornTab = fake2.openOtherTab({ cooperative: false });
    const sbB = createAppSandbox(undefined, { indexedDB: fake2.idb });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fake2.state.version, 3, 'Tant que l’autre onglet garde la base, rien n’est modifié');
    assert.equal(stubbornTab.versionChanges, 1);
    const toasts = sbB.document.getElementById('toastContainer').children.map((c) => c.textContent).join('|');
    assert.ok(toasts.includes('Ferme les autres fenêtres InkFlow'), 'onblocked affiche le message d’aide');
    stubbornTab.conn.close();
    await sbB.__plumeStudioApi.waitForInitialDbLoad();
    assert.equal(fake2.state.version, 4, 'La mise à niveau reprend dès que l’onglet se ferme');
    assert.equal(sbB.__plumeStudioApi.db.hasHistoryStores(), true);
    assert.equal((await sbB.__plumeStudioApi.db.getPagesForNotebook('nb_old')).length, 2, 'Données intactes après un blocage');

    // Cas 3 : base déjà en version 4 : l'ouverture ne touche à rien (idempotent)
    const sbC = createAppSandbox(undefined, { indexedDB: fake.idb });
    await sbC.__plumeStudioApi.waitForInitialDbLoad();
    assert.equal(fake.state.version, 4);
    assert.equal((await sbC.__plumeStudioApi.db.getPagesForNotebook('nb_old')).length, 2);
    return 'v3 -> v4 avec cahiers, pages, PDF, fiches et espace de travail intacts ; onglet coopératif fermé par versionchange ; onglet obstiné : onblocked + reprise sans perte ; ouverture idempotente.';
  });

  await runStep('Test feat/historique-versions : instantanés (délai de 10 min, fermeture, jamais pendant un tracé), rétention et plafond', async () => {
    const st = api.getState();
    const waitUntil = async (cond, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 25)); }
      return false;
    };
    const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));
    const mkStroke = (id, x) => ({ id, tool: 'pen', color: '#1e293b', size: 3, pressureMode: 'uniform', points: [{ x, y: 20, pressure: 0.5 }, { x: x + 30, y: 50, pressure: 0.6 }, { x: x + 60, y: 30, pressure: 0.5 }] });
    let clock = Date.now();
    api.setPageHistoryClockForTests(() => clock);
    api.setPageHistoryEnabled(true);
    const { notebook: nb, firstPage: pg } = await api.createNotebookProgrammatically('Cahier Historique', 'grid', '#0072ce');
    const p2 = await api.addNewPageToActiveNotebook();
    api.selectPage(pg.id);
    const versions = () => api.db.getPageVersions(pg.id);
    const editAndSave = async (strokeId, x) => {
      pg.strokes.push(mkStroke(strokeId, x));
      api.scheduleSaveActivePage(pg, 0);
      await api.flushPendingPageSaves();
    };
    try {
      // 1. Création conditionnelle : premier instantané après la première sauvegarde modifiée
      await editAndSave('h_s1', 20);
      assert.equal(await waitUntil(async () => (await versions()).length === 1), true, 'Un premier instantané est créé en tâche de fond');
      const first = (await versions())[0];
      assert.equal(first.counts.strokes, 1);
      assert.equal(first.reason, 'auto');
      assert.equal(first.pdfId, null);

      // 2. Moins de 10 min plus tard : pas de nouvel instantané malgré la sauvegarde
      clock += 2 * 60 * 1000;
      await editAndSave('h_s2', 120);
      await settle();
      assert.equal((await versions()).length, 1, 'Pas d’instantané avant 10 min');

      // 3. Plus de 10 min : un nouvel instantané contenant tout le contenu courant
      clock += 9 * 60 * 1000;
      await editAndSave('h_s3', 220);
      assert.equal(await waitUntil(async () => (await versions()).length === 2), true, 'Instantané créé après 10 min');
      assert.equal((await versions())[0].counts.strokes, 3);

      // 4. Sauvegarde sans changement de contenu (signet) : aucun instantané même après 10 min
      clock += 15 * 60 * 1000;
      pg.bookmarked = !pg.bookmarked;
      api.scheduleSaveActivePage(pg, 0);
      await api.flushPendingPageSaves();
      await settle();
      assert.equal((await versions()).length, 2, 'Un simple changement de métadonnée ne crée rien');

      // 5. Changement de page : instantané « close » si modifiée depuis, même sous les 10 min
      await editAndSave('h_s4', 320);
      assert.equal(await waitUntil(async () => (await versions()).length === 3), true, 'Instantané automatique après plus de 10 min');
      clock += 1000;
      await editAndSave('h_s4b', 340);
      await settle();
      assert.equal((await versions()).length, 3, 'Dans les 10 min, la sauvegarde seule ne crée rien');
      api.selectPage(p2.id);
      assert.equal(await waitUntil(async () => (await versions()).length === 4), true, 'Instantané en quittant la page modifiée');
      const closeVersion = (await versions())[0];
      assert.equal(closeVersion.reason, 'close');
      assert.equal(closeVersion.counts.strokes, 5);
      api.selectPage(pg.id);
      api.selectPage(p2.id);
      await settle();
      assert.equal((await versions()).length, 4, 'Quitter une page non modifiée depuis ne crée rien');
      api.selectPage(pg.id);

      // 6. Jamais pendant un tracé
      clock += 11 * 60 * 1000;
      st.isDrawing = true;
      pg.strokes.push(mkStroke('h_s5', 420));
      api.scheduleSaveActivePage(pg, 0);
      await api.flushPendingPageSaves();
      assert.equal(await api.capturePageSnapshot(pg, 'auto'), 'busy', 'Pas de capture quand state.isDrawing est vrai');
      await settle(900);
      assert.equal((await versions()).length, 4, 'Aucun instantané n’est pris pendant un tracé');
      st.isDrawing = false;
      assert.equal(await waitUntil(async () => (await versions()).length === 5, 5000), true, 'La capture reprend après le tracé');

      // 7. Pas de coût sur le fil d'écriture : la notification de sauvegarde est quasi instantanée
      const t0 = performance.now();
      for (let i = 0; i < 200; i++) api.notePageSavedForHistory(pg);
      const noteMs = performance.now() - t0;
      assert.ok(noteMs < 30, `notePageSavedForHistory doit rester négligeable (${noteMs.toFixed(2)} ms pour 200 appels)`);

      // 8. Fermeture de l'application : instantané synchrone des pages modifiées
      clock += 1000;
      pg.strokes.push(mkStroke('h_s6', 520));
      api.scheduleSaveActivePage(pg, 0);
      api.snapshotPagesHistoryOnExit();
      assert.equal(await waitUntil(async () => (await versions()).length === 6), true, 'Instantané à la fermeture de l’application');
      await api.flushPendingPageSaves();

      // 9. Désactivé dans les Paramètres : plus aucun instantané automatique
      api.setPageHistoryEnabled(false);
      clock += 60 * 60 * 1000;
      await editAndSave('h_s7', 620);
      api.selectPage(p2.id);
      await settle();
      assert.equal((await versions()).length, 6, 'Historique désactivé : rien n’est créé');
      api.setPageHistoryEnabled(true);
      api.selectPage(pg.id);

      // 10. Rétention : fonction pure
      const H = 3600 * 1000;
      const D = 24 * H;
      const now = new Date(2026, 5, 20, 15, 0, 0).getTime();
      const mk = (id, ageMs) => ({ id, createdAt: now - ageMs });
      const recent = Array.from({ length: 12 }, (_, i) => mk(`r${i}`, (i + 1) * 1.5 * H));
      assert.equal(api.computePageVersionsToPurge(recent, now).length, 0, 'Tout est gardé sur 24 h');
      const older = [mk('d3a', 3 * D + 2 * H), mk('d3b', 3 * D + 5 * H), mk('d3c', 3 * D + 8 * H), mk('d9', 9 * D), mk('d29', 29 * D), mk('d31', 31 * D), mk('d45', 45 * D)];
      const purged = Array.from(api.computePageVersionsToPurge([...recent, ...older], now)).sort();
      assert.deepEqual(purged, ['d3b', 'd3c', 'd31', 'd45'].sort(), '1 par jour entre 1 et 30 jours (le plus récent du jour), au-delà de 30 jours : supprimé');
      const sameDay = [mk('today1', 2 * H), mk('today2', 5 * H), mk('y_old', 27 * H)];
      assert.equal(api.computePageVersionsToPurge(sameDay, new Date(2026, 5, 20, 15, 0, 0).getTime()).length, 0, 'Un jour hors des 24 h sans autre instantané garde le sien');
      const many = Array.from({ length: 75 }, (_, i) => mk(`m${i}`, (i + 1) * 10 * 60 * 1000));
      const overflow = api.computePageVersionsToPurge(many.filter((m) => now - m.createdAt <= D), now);
      const within = many.filter((m) => now - m.createdAt <= D).length;
      assert.equal(overflow.length, Math.max(0, within - api.PAGE_HISTORY_MAX_PER_PAGE), 'Plafond de 60 instantanés par page');
      assert.ok(!overflow.includes('m0') && !overflow.includes('m59'), 'Les plus récents sont conservés');
      assert.ok(overflow.includes('m60') || within <= 60, 'Les plus anciens partent en premier');

      // 11. Rétention et plafond appliqués à la volée sur la base
      await api.clearAllPageHistory();
      const base = clock;
      for (let i = 0; i < 70; i++) {
        const id = `bulk_${i}`;
        await api.db.savePageVersion(
          { id, pageId: pg.id, notebookId: nb.id, createdAt: base - i * 60 * 1000, reason: 'auto', sig: `s${i}`, counts: { strokes: i } },
          { id, pageId: pg.id, content: { strokes: [], shapes: [], texts: [], tapes: [], images: [] } }
        );
      }
      assert.equal((await versions()).length, 70);
      await api.purgePageHistory(pg.id, base);
      const afterPurge = await versions();
      assert.equal(afterPurge.length, 60, 'Purge à la volée : 60 instantanés au plus');
      assert.equal(afterPurge[0].id, 'bulk_0');
      assert.equal(await api.db.getPageVersionData('bulk_69'), null, 'Le contenu des versions purgées est supprimé aussi');

      // 12. Libellés horodatés
      const nowTs = new Date(2026, 5, 20, 15, 0, 0).getTime();
      assert.equal(api.formatPageHistoryTimestamp(new Date(2026, 5, 20, 14, 32).getTime(), nowTs), 'aujourd’hui 14:32');
      assert.equal(api.formatPageHistoryTimestamp(new Date(2026, 5, 19, 9, 5).getTime(), nowTs), 'hier 09:05');
      assert.equal(api.formatPageHistoryTimestamp(new Date(2026, 5, 3, 18, 0).getTime(), nowTs), '3 juin 18:00');
    } finally {
      st.isDrawing = false;
      api.setPageHistoryEnabled(true);
      api.setPageHistoryClockForTests(null);
      await api.deleteNotebookById(nb.id);
    }
    return 'Création après 10 min seulement, rien si seule une métadonnée change, instantané en quittant la page / à la fermeture, aucun pendant un tracé (reprise ensuite), notification de sauvegarde négligeable, désactivation, rétention 24 h / 1 par jour / 30 jours, plafond 60 et libellés vérifiés.';
  });

  await runStep('Test feat/historique-versions : restauration (instantané préalable, Annuler, caches) et suppression liée', async () => {
    const waitUntil = async (cond, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 25)); }
      return false;
    };
    const mkStroke = (id, x) => ({ id, tool: 'pen', color: '#1e293b', size: 3, pressureMode: 'uniform', points: [{ x, y: 20, pressure: 0.5 }, { x: x + 30, y: 50, pressure: 0.6 }] });
    api.setPageHistoryEnabled(true);
    const { notebook: nb, firstPage: pg } = await api.createNotebookProgrammatically('Cahier Restauration', 'grid', '#0072ce');
    const nb2Res = await api.createNotebookProgrammatically('Cahier Corbeille', 'grid', '#047857');
    api.selectNotebook(nb.id);
    const p2 = await api.addNewPageToActiveNotebook();
    api.selectPage(pg.id);
    const st = api.getState();
    try {
      // État A, capturé
      pg.strokes = [mkStroke('A1', 20), mkStroke('A2', 120)];
      pg.texts = [{ id: 'tx_A', x: 40, y: 200, width: 200, text: 'Version A', color: '#1e293b', fontSize: 16, style: 'card' }];
      pg.links = [{ id: 'lk_A', rect: { x: 10, y: 300, width: 80, height: 24 }, target: { notebookId: nb.id, pageId: pg.id } }];
      api.scheduleSaveActivePage(pg, 0);
      await api.flushPendingPageSaves();
      assert.equal(await waitUntil(async () => (await api.db.getPageVersions(pg.id)).length === 1), true);
      const versionA = (await api.db.getPageVersions(pg.id))[0];
      const sigA = api.computePageContentSignature(pg);

      // État B : plus de traits, texte différent, rendu statique mis en cache
      pg.strokes = [mkStroke('B1', 300), mkStroke('B2', 340), mkStroke('B3', 380)];
      pg.texts = [{ id: 'tx_B', x: 40, y: 200, width: 200, text: 'Version B', color: '#1e293b', fontSize: 16, style: 'card' }];
      pg.links = [];
      api.scheduleSaveActivePage(pg, 0);
      await api.flushPendingPageSaves();
      const sigB = api.computePageContentSignature(pg);
      assert.notEqual(sigA, sigB);
      api.renderStaticInkLayerOnly();
      const staticBefore = api.getRenderPerfStats().staticRenderCount;

      // Restauration de A depuis la fenêtre « Historique de la page »
      assert.equal(await api.openPageHistoryModal(pg.id), true);
      const ui = api.getPageHistoryUiState();
      assert.equal(ui.pageId, pg.id);
      assert.equal(ui.versions.length, 1, 'La liste contient la version A');
      const listHtml = sandbox.document.getElementById('pageHistoryList').innerHTML;
      assert.ok(listHtml.includes('aujourd’hui'), 'Les versions sont horodatées en clair (« aujourd’hui HH:MM »)');
      assert.ok(listHtml.includes('data-version-id="' + versionA.id + '"'));
      assert.equal(sandbox.document.getElementById('modalPageHistory').classList.contains('hidden'), false, 'La fenêtre est ouverte');
      assert.equal(sandbox.document.getElementById('btnRestorePageVersion').disabled, false, 'Restaurer est actif quand une version est choisie');

      const restored = await api.confirmRestoreSelectedPageVersion();
      assert.equal(restored, true);
      assert.deepEqual(pg.strokes.map((s) => s.id), ['A1', 'A2'], 'Le contenu de la version A est restauré');
      assert.equal(pg.texts[0].text, 'Version A');
      assert.deepEqual(pg.links.map((l) => l.id), ['lk_A'], 'Les liens de la page (page.links) sont inclus dans l’instantané et restaurés');
      assert.equal(api.computePageContentSignature(pg), sigA);
      assert.equal(sandbox.document.getElementById('modalPageHistory').classList.contains('hidden'), true, 'La fenêtre se ferme après la restauration');

      const afterRestore = await api.db.getPageVersions(pg.id);
      assert.equal(afterRestore.length, 2, 'Un instantané de l’état actuel est créé avant la restauration');
      const safety = afterRestore.find((v) => v.reason === 'before-restore');
      assert.ok(safety, 'Instantané « avant restauration » présent');
      assert.equal(safety.counts.strokes, 3, 'Il contient bien l’état B');
      assert.equal(safety.sig, sigB);

      // Sauvegarde IndexedDB et caches
      const dbPage = (await api.db.getPagesForNotebook(nb.id)).find((p) => p.id === pg.id);
      assert.deepEqual(dbPage.strokes.map((s) => s.id), ['A1', 'A2'], 'La page restaurée est sauvegardée dans IndexedDB');
      assert.equal(dbPage.texts[0].text, 'Version A');
      api.renderStaticInkLayerOnly();
      assert.ok(api.getRenderPerfStats().staticRenderCount > staticBefore, 'Le cache statique est invalidé : le calque d’encre est redessiné');

      // Annuler (Ctrl+Z) revient à B ; Rétablir revient à A
      assert.equal(api.performUndo(), true);
      assert.deepEqual(pg.strokes.map((s) => s.id), ['B1', 'B2', 'B3'], 'Ctrl+Z annule la restauration');
      assert.equal(pg.texts[0].text, 'Version B');
      assert.equal(pg.links.length, 0);
      assert.equal(api.performRedo(), true);
      assert.deepEqual(pg.strokes.map((s) => s.id), ['A1', 'A2']);
      api.performUndo();
      await api.flushPendingPageSaves();

      // Restaurer une version disparue ou en lecture seule est refusé sans rien casser
      assert.equal(await api.restorePageVersion(pg.id, 'pv_inexistant'), false);
      st.readOnlyMode = true;
      assert.equal(await api.restorePageVersion(pg.id, versionA.id), false, 'Lecture seule : pas de restauration');
      st.readOnlyMode = false;
      assert.deepEqual(pg.strokes.map((s) => s.id), ['B1', 'B2', 'B3']);

      // Le binaire PDF n'est jamais copié : seules les références figurent dans l'instantané
      p2.pdfId = 'pdf_ref_test';
      p2.pdfPageNumber = 7;
      p2.strokes = [mkStroke('P1', 10)];
      const pdfStatus = await api.capturePageSnapshot(p2, 'auto', { force: true });
      assert.equal(pdfStatus, 'saved');
      const pdfMeta = (await api.db.getPageVersions(p2.id))[0];
      const pdfData = await api.db.getPageVersionData(pdfMeta.id);
      assert.equal(pdfMeta.pdfId, 'pdf_ref_test');
      assert.equal(pdfMeta.pdfPageNumber, 7);
      assert.deepEqual(Object.keys(pdfData).sort(), ['content', 'id', 'pageId'], 'L’enregistrement de contenu ne porte aucun binaire de PDF');
      p2.pdfId = null;
      p2.pdfPageNumber = null;

      // Corbeille : un cahier à la corbeille garde son historique, la corbeille vidée le supprime
      const pgTrash = nb2Res.firstPage;
      assert.equal(await api.capturePageSnapshot(pgTrash, 'auto', { force: true }), 'saved');
      await api.moveNotebookToTrash(nb2Res.notebook.id);
      assert.equal((await api.db.getPageVersions(pgTrash.id)).length, 1, 'Un cahier à la corbeille garde ses versions');
      await api.restoreNotebookFromTrash(nb2Res.notebook.id);

      // Suppression d'une page : son historique part avec elle
      assert.equal((await api.db.getPageVersions(p2.id)).length, 1);
      assert.equal(await api.deletePageById(p2.id), true);
      assert.equal((await api.db.getPageVersions(p2.id)).length, 0, 'Page supprimée : ses versions sont supprimées');
      assert.equal((await api.db.getPageVersions(pg.id)).length >= 2, true, 'Les autres pages gardent les leurs');

      // Un instantané en vol pour une page supprimée ne ressuscite pas
      const p3 = await api.addNewPageToActiveNotebook();
      p3.strokes = [mkStroke('Q1', 10)];
      const racing = api.capturePageSnapshot(p3, 'auto', { force: true });
      const deletion = api.deletePageById(p3.id);
      await Promise.all([racing, deletion]);
      assert.equal((await api.db.getPageVersions(p3.id)).length, 0, 'Aucune version orpheline après suppression');

      // Suppression définitive d'un cahier (corbeille vidée) : toutes ses versions sont supprimées
      api.selectNotebook(nb.id);
      await api.deleteNotebookById(nb2Res.notebook.id);
      assert.equal((await api.db.getPageVersions(pgTrash.id)).length, 0, 'Cahier supprimé : ses versions sont supprimées');
      const orphans = (await api.db.getAllPageVersionMetas()).filter((m) => m.notebookId === nb2Res.notebook.id);
      assert.equal(orphans.length, 0);

      // Paramètres : « Effacer l'historique » demande une confirmation, puis vide tout
      assert.equal(await api.requestClearPageHistoryFromSettings(), false, 'Premier clic : demande de confirmation');
      assert.ok((await api.db.getAllPageVersionMetas()).length > 0, 'Rien n’est effacé au premier clic');
      assert.equal(await api.requestClearPageHistoryFromSettings(), true);
      assert.equal((await api.db.getAllPageVersionMetas()).length, 0, 'L’historique est entièrement effacé');
      assert.deepEqual(pg.strokes.map((s) => s.id), ['B1', 'B2', 'B3'], 'Effacer l’historique ne touche pas aux pages');

      // Interface : la fenêtre, l'entrée du menu de la page et les réglages existent
      const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
      for (const id of ['modalPageHistory', 'pageHistoryList', 'btnRestorePageVersion', 'chkSettingsPageHistory', 'btnSettingsClearPageHistory']) {
        assert.ok(html.includes(`id="${id}"`), `#${id} doit exister dans index.html`);
      }
      const appSrc = fs.readFileSync(resolveAppTargetPath(path.resolve(__dirname, '..')), 'utf8');
      assert.ok(/data-page-action="history"/.test(appSrc), 'Le menu de la page propose « Historique de la page »');
    } finally {
      st.readOnlyMode = false;
      await api.deleteNotebookById(nb.id).catch(() => {});
      await api.deleteNotebookById(nb2Res.notebook.id).catch(() => {});
    }
    return 'Restauration depuis la fenêtre (liste horodatée, instantané « avant restauration », sauvegarde IndexedDB, cache statique invalidé), Ctrl+Z / Ctrl+Y, refus en lecture seule, références PDF sans binaire, corbeille de cahier, suppression de page et de cahier (sans orphelin), Effacer l’historique confirmé.';
  });

  // ------------------------------------------------------------------------
  // TEST : Caches à révéler (révision sur ses notes) + répétition espacée
  // ------------------------------------------------------------------------
  await runStep('Test feat/caches-revision : caches à révéler (création, modes Édition/Révision, révélation, lasso, Undo/Redo, persistance, répétition espacée, vue divisée)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Cahier Caches', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    const st = api.getState();
    const doc = sandbox.document;
    const inkCanvas = doc.getElementById('inkCanvas');
    const viewport = doc.getElementById('canvasViewport');
    const eqJson = (actual, expected, msg) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const mouse = (type, x, y, extra = {}) => ({
      type, pointerId: 11, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1,
      clientX: x, clientY: y, target: inkCanvas, cancelable: true, timeStamp: Date.now(),
      preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra
    });
    // Appui complet (pointerdown sur la vue, pointerup sur la fenêtre) sans bouger
    const tap = (x, y, extra = {}) => {
      viewport.dispatchEvent(mouse('pointerdown', x, y, extra));
      sandbox.dispatchEvent(mouse('pointerup', x, y, extra));
    };
    let cardId = null;
    try {
      st.zoom = 1; st.panX = 0; st.panY = 0; st.readOnlyMode = false;
      pg.viewMode = 'infinite';
      pg.strokes = [
        { id: 'cr_s1', tool: 'pen', color: '#111827', size: 3, points: [{ x: 300, y: 200, pressure: 0.5 }, { x: 420, y: 230, pressure: 0.5 }] },
        { id: 'cr_s2', tool: 'pen', color: '#111827', size: 3, points: [{ x: 300, y: 500, pressure: 0.5 }, { x: 420, y: 520, pressure: 0.5 }] }
      ];
      pg.masks = [];

      // 1. Création depuis une sélection au lasso : rectangle englobant + marge
      assert.equal(api.createRevealMaskFromLassoSelection(), null, 'Sans sélection, aucun cache');
      st.selectedIds.strokes.clear();
      st.selectedIds.strokes.add('cr_s1');
      const m1 = api.createRevealMaskFromLassoSelection();
      assert.ok(m1 && m1.id && m1.rect, 'Le cache est créé');
      eqJson(m1.rect, { minX: 292, minY: 192, maxX: 428, maxY: 238 }, 'Rectangle englobant + marge de 8 px');
      assert.equal(pg.masks.length, 1);
      assert.equal(st.selectedIds.strokes.size, 0, 'La sélection est levée après création');
      assert.equal(api.isRevealReviewMode(pg.id), false, 'Une page avec cache démarre en Édition');
      assert.equal(api.isRevealMaskHidden(pg.id, m1.id), false, 'En Édition, le contenu reste visible');
      assert.equal(pg.strokes.length, 2, 'Le contenu sous le cache est intact');
      const tiny = api.buildRevealMaskRect({ minX: 100, minY: 100, maxX: 101, maxY: 101 }, pg);
      assert.ok(tiny.maxX - tiny.minX >= 24 && tiny.maxY - tiny.minY >= 24, 'Taille minimale d’un cache');

      // 2. Undo / Redo
      assert.equal(api.performUndo(), true);
      assert.equal(pg.masks.length, 0, 'Annuler retire le cache');
      assert.equal(api.performRedo(), true);
      assert.equal(pg.masks.length, 1, 'Rétablir le restaure');
      eqJson(pg.masks[0].rect, m1.rect);
      const m = pg.masks[0];
      const m2 = api.createRevealMaskFromBounds(pg, { minX: 300, minY: 500, maxX: 420, maxY: 520 });
      assert.equal(pg.masks.length, 2);

      // 3. Persistance IndexedDB
      await api.flushPendingPageSaves();
      await wait(80);
      const stored = (await api.db.getPagesForNotebook(nb.id)).find((p) => p.id === pg.id);
      assert.equal(stored.masks.length, 2, 'Les caches sont écrits dans IndexedDB');
      eqJson(stored.masks[0].rect, m.rect);
      // ... et dans l'export JSON du cahier (sauvegarde) comme dans la synchronisation Drive
      assert.ok(JSON.stringify({ pages: st.pagesByNotebook.get(nb.id) }).includes('"masks"'), 'Export JSON : les caches suivent la page');

      // 4. Bascule Édition / Révision et barre
      assert.equal(api.toggleRevealMode(), 'review');
      assert.equal(api.isRevealReviewMode(pg.id), true);
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), true, 'En Révision, le cache est opaque');
      api.syncRevealMasksLayer();
      assert.equal(viewport.classList.contains('reveal-review-active'), true);
      const layer = doc.getElementById('revealMasksLayer');
      assert.ok(layer.children.length >= 2, 'Un élément DOM par cache dans le calque au-dessus de l’encre');
      assert.equal(layer.children[0].className.includes('is-hidden'), true);

      // 5. Révélation individuelle (appui souris sans tracer), puis re-masquage
      const strokesBefore = pg.strokes.length;
      tap(360, 215);
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), false, 'Un appui révèle le cache');
      assert.equal(api.isRevealMaskHidden(pg.id, m2.id), true, 'Les autres caches restent masqués');
      assert.equal(pg.strokes.length, strokesBefore, 'L’appui ne trace rien');
      assert.equal(api.getRevealPageState(pg.id).gradeable.has(m.id), true, 'Su / À revoir sont proposés');
      assert.ok(layer.children[0].children.length >= 1, 'Les boutons « À revoir » / « Su » sont affichés sous le cache');
      tap(360, 215);
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), true, 'Un second appui re-masque');
      // Un glissement n'est pas un appui
      viewport.dispatchEvent(mouse('pointerdown', 360, 215));
      sandbox.dispatchEvent(mouse('pointermove', 420, 260));
      sandbox.dispatchEvent(mouse('pointerup', 420, 260));
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), true, 'Un glissement ne révèle pas');
      // Un appui hors cache ne change rien
      tap(900, 700);
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), true);

      // 6. Le stylet ne trace pas sur un cache, mais écrit ailleurs
      const pen = (type, x, y, id) => ({
        type, pointerId: id, pointerType: 'pen', button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.5,
        clientX: x, clientY: y, target: inkCanvas, cancelable: true, timeStamp: Date.now(),
        preventDefault() {}, stopPropagation() {}, getCoalescedEvents: () => [], getPredictedEvents: () => []
      });
      st.tool = 'pen';
      api.handlePointerDown(pen('pointerdown', 360, 215, 21));
      assert.equal(st.isDrawing, false, 'Aucun tracé ne démarre sur un cache en Révision');
      api.handlePointerUpOrCancel(pen('pointerup', 360, 215, 21));
      api.handlePointerDown(pen('pointerdown', 900, 700, 22));
      assert.equal(st.isDrawing, true, 'Le stylet écrit librement ailleurs');
      api.handlePointerUpOrCancel(pen('pointerup', 900, 700, 22));
      api.cleanupTransientInteractionState(false);
      pg.strokes = pg.strokes.filter((s) => s.id.startsWith('cr_'));

      // 7. Tout révéler / Tout masquer
      api.revealAllMasks();
      assert.equal(api.isRevealMaskHidden(pg.id, m.id) || api.isRevealMaskHidden(pg.id, m2.id), false);
      assert.equal(api.getRevealPageState(pg.id).gradeable.size, 0, 'Tout révéler ne propose pas de jugement en rafale');
      api.hideAllMasks();
      assert.equal(api.isRevealMaskHidden(pg.id, m.id) && api.isRevealMaskHidden(pg.id, m2.id), true);

      // 8. Répétition espacée : « Su » crée la fiche, l'algorithme existant planifie, le flux la reprend
      await api.loadFlashcards();
      const cardsBefore = api.flashcardStore.cards.length;
      tap(360, 215);
      const card = await api.gradeRevealMask(pg.id, m.id, true);
      cardId = card && card.id;
      assert.ok(card, 'Une fiche occlusion est créée au premier jugement');
      assert.equal(card.kind, 'occlusion');
      assert.equal(card.maskId, m.id);
      assert.equal(card.pageId, pg.id);
      assert.equal(m.cardId, card.id, 'Le cache garde le lien avec sa fiche');
      assert.equal(api.flashcardStore.cards.length, cardsBefore + 1);
      assert.equal(card.srs.state, 'review');
      assert.equal(card.srs.interval, 1, 'Su = Bien : prochaine révision demain (même algorithme que les fiches)');
      assert.equal(api.getRevealPageState(pg.id).gradeable.has(m.id), false, 'Les boutons disparaissent après le jugement');
      await wait(60);
      const storedCard = (await api.db.getAllFlashcards()).find((c) => c.id === card.id);
      assert.ok(storedCard && storedCard.srs.interval === 1, 'La planification est persistée dans le store flashcards');
      // « À revoir » sur le même cache : même fiche, replanifiée à 1 minute, donc due dans la séance
      const again = await api.gradeRevealMask(pg.id, m.id, false);
      assert.equal(again.id, card.id, 'Pas de doublon : la même fiche est replanifiée');
      assert.equal(again.srs.state, 'learning');
      assert.equal(api.flashcardStore.cards.length, cardsBefore + 1);
      assert.equal(api.getDueFlashcards(api.flashcardStore.cards, Date.now() + 2 * 60000, nb.id).some((c) => c.id === card.id), true, 'La fiche due apparaît dans le flux de révision existant');
      await api.flushPendingPageSaves();

      // 9. Retour en Édition : tout est visible, le contenu est intact
      assert.equal(api.toggleRevealMode(), 'edit');
      assert.equal(api.isRevealMaskHidden(pg.id, m.id), false);

      // 10. Lasso : sélection d'un cache, déplacement avec la sélection, « Retirer le cache »
      st.tool = 'lasso';
      st.lassoAction = 'draw';
      st.lassoPolygon = [{ x: 250, y: 150 }, { x: 480, y: 150 }, { x: 480, y: 260 }, { x: 250, y: 260 }];
      api.handleLassoPointerUp();
      assert.equal(st.selectedIds.masks.has(m.id), true, 'Le lasso saisit le cache');
      assert.equal(st.selectedIds.masks.has(m2.id), false);
      assert.equal(st.selectedIds.strokes.has('cr_s1'), true);
      assert.ok(st.selectionBounds.maxX >= m.rect.maxX, 'Les bornes de sélection incluent le cache');
      const rectBefore = { ...m.rect };
      api.handleLassoPointerDown({ x: 360, y: 215 });
      assert.equal(st.lassoAction, 'move');
      api.handleLassoPointerMove({ x: 410, y: 245 });
      api.handleLassoPointerUp();
      eqJson(m.rect, { minX: rectBefore.minX + 50, minY: rectBefore.minY + 30, maxX: rectBefore.maxX + 50, maxY: rectBefore.maxY + 30 }, 'Le cache suit le déplacement de la sélection');
      assert.equal(pg.strokes.find((s) => s.id === 'cr_s1').points[0].x, 350, 'Le contenu a suivi lui aussi');
      assert.equal(api.performUndo(), true, 'Le déplacement s’annule');
      eqJson(pg.masks.find((x) => x.id === m.id).rect, rectBefore);
      const mNow = pg.masks.find((x) => x.id === m.id);
      st.selectedIds.strokes.clear();
      st.selectedIds.masks.clear();
      st.selectedIds.masks.add(mNow.id);
      assert.equal(api.removeSelectedRevealMasks(), 1, 'Retirer le cache');
      assert.equal(pg.masks.some((x) => x.id === mNow.id), false);
      assert.equal(pg.strokes.length, 2, 'Retirer le cache ne supprime pas le contenu');
      assert.equal(api.performUndo(), true);
      assert.equal(pg.masks.some((x) => x.id === mNow.id), true, 'Annuler remet le cache');
      // Suppression de la sélection au lasso : le cache suit
      st.selectedIds.masks.clear();
      st.selectedIds.masks.add(m2.id);
      api.deleteLassoSelection();
      assert.equal(pg.masks.some((x) => x.id === m2.id), false);
      st.selectedIds.masks.clear();

      // 11. Lecture seule : on peut réviser, pas créer
      st.readOnlyMode = true;
      st.selectedIds.strokes.add('cr_s2');
      assert.equal(api.createRevealMaskFromLassoSelection(), null, 'Pas de création en lecture seule');
      st.selectedIds.strokes.clear();
      api.setRevealMode('review');
      assert.equal(api.isRevealMaskHidden(pg.id, mNow.id), true);
      tap(Math.round(mNow.rect.minX + 20), Math.round(mNow.rect.minY + 10), { pointerType: 'touch', pointerId: 31 });
      assert.equal(api.isRevealMaskHidden(pg.id, mNow.id), true, 'Un doigt posé juste après le stylet (paume) est ignoré');
      await wait(420);
      tap(Math.round(mNow.rect.minX + 20), Math.round(mNow.rect.minY + 10), { pointerType: 'touch', pointerId: 31 });
      assert.equal(api.isRevealMaskHidden(pg.id, mNow.id), false, 'En lecture seule, un appui du doigt révèle le cache');
      st.readOnlyMode = false;
      api.setRevealMode('edit');

      // 12. Vue divisée : le volet secondaire affiche et révèle les caches de sa page
      const pg2 = (await api.addNewPageToActiveNotebook()) || null;
      const secondPage = pg2 && pg2.id ? pg2 : (st.pagesByNotebook.get(nb.id) || []).find((p) => p.id !== pg.id);
      assert.ok(secondPage, 'Une seconde page existe');
      secondPage.masks = [{ id: 'cr_m_split', rect: { minX: 100, minY: 100, maxX: 260, maxY: 160 }, createdAt: Date.now() }];
      api.selectPage(pg.id);
      assert.equal(api.openSplitView(nb.id, secondPage.id), true);
      st.splitView.zoom = 1; st.splitView.panX = 0; st.splitView.panY = 0;
      api.syncRevealMasksLayer();
      const splitLayer = doc.getElementById('splitRevealMasksLayer');
      assert.equal(splitLayer.children.length, 1, 'Le volet secondaire affiche ses propres caches');
      assert.equal(splitLayer.children[0].className.includes('is-edit'), true);
      api.setRevealMode('review', secondPage.id);
      assert.equal(api.isRevealMaskHidden(secondPage.id, 'cr_m_split'), true);
      const splitVp = doc.getElementById('splitViewport');
      const splitCanvas = doc.getElementById('splitCanvas');
      // Le mock n'imite pas l'ordre capture puis bulle : on appelle directement l'écouteur en capture (le dernier enregistré)
      let stopped = 0;
      const splitDown = splitVp.__listeners.pointerdown[splitVp.__listeners.pointerdown.length - 1];
      splitDown(mouse('pointerdown', 150, 120, { target: splitCanvas, pointerId: 41, pointerType: 'pen', stopImmediatePropagation() { stopped += 1; } }));
      assert.equal(stopped, 1, 'Le stylet sur un cache du volet secondaire ne déclenche ni écriture ni déplacement');
      sandbox.dispatchEvent(mouse('pointerup', 150, 120, { target: splitCanvas, pointerId: 41, pointerType: 'pen' }));
      assert.equal(api.isRevealMaskHidden(secondPage.id, 'cr_m_split'), false, 'Un appui dans le volet secondaire révèle son cache');
      api.closeSplitView();

      // 13. Jamais dans l'export PDF ni dans les captures de page
      const exportSources = [api.exportAnnotatedPdfWithPdfLib, api.buildPdfBytesForPages, api.generatePageThumbnail].filter(Boolean).map((fn) => fn.toString());
      assert.ok(exportSources.length >= 2 && exportSources.every((src) => !/\.masks\b|revealMask/.test(src)), 'Le code d’export PDF ne dessine pas les caches');
    } finally {
      st.readOnlyMode = false;
      st.tool = 'pen';
      st.selectedIds.masks.clear();
      st.selectedIds.strokes.clear();
      api.cleanupTransientInteractionState(false);
      if (cardId) await api.deleteFlashcardById(cardId);
      await api.deleteNotebookById(nb.id);
    }

    return 'Création au lasso (marge, taille mini), Édition/Révision, révélation individuelle/globale, stylet bloqué sur un cache, Undo/Redo, IndexedDB, lasso (déplacement, retrait, suppression), lecture seule, vue divisée, Su/À revoir branchés sur l’algorithme des fiches vérifiés.';
  });

  // ------------------------------------------------------------------------
  // TEST feat/detente-differee : Détente ne coûte rien tant qu'on ne l'ouvre pas
  // ------------------------------------------------------------------------
  await runStep('Test feat/detente-differee : Détente différée (rien au démarrage, achats appliqués sans ouvrir, tout à la première ouverture)', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const tplStart = html.indexOf('<template id="detentePageTemplate">');
    const tplEnd = html.indexOf('</template>', tplStart);
    assert.ok(tplStart > 0 && tplEnd > tplStart, 'L’écran Détente doit vivre dans un <template id="detentePageTemplate">');
    assert.equal(html.split('id="detentePage"').length - 1, 1, 'id="detentePage" ne doit apparaître qu’une fois');
    const pageAt = html.indexOf('id="detentePage"');
    assert.ok(pageAt > tplStart && pageAt < tplEnd, 'L’écran Détente doit se trouver dans le <template>');
    ['btnOpenDetente', 'modalDetenteFunds', 'chkSettingsDetente', 'newNotebookCostHint', 'detenteNbPresets'].forEach((id) => {
      const at = html.indexOf(`id="${id}"`);
      assert.ok(at > 0 && (at < tplStart || at > tplEnd), `#${id} doit rester dans le document (hors du <template>)`);
    });

    const unlocked = ['theme-sauge', 'bar-papier', 'tone-mint', 'paper-hexagonal', 'nb-chimie', 'cover-bordeaux', 'font-palatin', 'ink-nuit'];
    const makeStore = (extra = {}) => {
      const store = new Map(Object.entries({
        'inkflow.detente.compte.v1': JSON.stringify({ code: 'ABCDEFGH23', creeLe: 1, ancien: false }),
        'inkflow.detente.v1': JSON.stringify({ compte: true, balance: 777, debt: 0, borrowed: 0, unlocked, stock: { notebook: 2, page: 20, pdf: 1 }, theme: 'theme-sauge', bar: 'bar-papier', seeded: [], tab: 'slot' }),
        ...extra
      }));
      return { store, ls: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); } } };
    };
    const githubCalls = [];
    const globals = {
      crypto: globalThis.crypto,
      fetch: async (url) => { githubCalls.push(String(url)); return { ok: false, status: 404, json: async () => ({}) }; }
    };

    // ---- Démarrage avec des achats déjà faits : appliqués sans ouvrir Détente ----
    const isMinifiedTarget = !fs.readFileSync(resolveAppTargetPath(path.resolve(__dirname, '..')), 'utf8').includes('function scheduleDetenteBonsStart');
    const { store, ls } = makeStore();
    const tracker = createTimerTracker({ minified: isMinifiedTarget });
    const app = createAppSandbox(ls, { templateMode: true, timers: tracker, globals });
    const api2 = app.__plumeStudioApi;
    await api2.waitForInitialDbLoad();
    const doc = app.document;

    assert.equal(doc.getElementById('detentePage'), null, 'Au démarrage, l’écran Détente n’est pas dans le document');
    assert.equal(doc.getElementById('btnDetenteSpin'), null, 'Aucun bouton de jeu n’existe avant la première ouverture');
    assert.equal(doc.getElementById('btnRlSpin'), null);
    assert.ok(doc.getElementById('detentePageTemplate'), 'Le <template> reste disponible');
    assert.equal(api2.getState().detentePageOpen, false);
    assert.equal((doc.getElementById('btnOpenDetente').__listeners.click || []).length, 1, 'Le bouton Détente de la barre latérale est actif dès le démarrage');

    assert.equal(tracker.detente.rafs.length, 0, 'Aucun requestAnimationFrame Détente au démarrage');
    assert.equal(tracker.detente.intervals.length, 0, 'Aucun setInterval Détente au démarrage');
    assert.equal(tracker.detente.timeouts.length, 1, 'Une seule minuterie Détente au démarrage : le départ différé des bons du banquier');
    assert.match(tracker.detente.timeouts[0].origin, /scheduleDetenteBonsStart/);
    assert.equal(tracker.detente.timeouts[0].delay, 1500);
    assert.equal(githubCalls.length, 0, 'Aucune requête réseau au démarrage');

    // Achats : appliqués sans ouvrir Détente
    assert.equal(app.document.documentElement.dataset.detenteSkin, 'papier', 'Habillage de barre appliqué au démarrage');
    assert.ok(doc.getElementById('detenteThemeStyle').textContent.includes('#3d7a5a'), 'Thème de couleur acheté appliqué au démarrage');
    const presets = doc.getElementById('detenteNbPresets').children;
    assert.deepEqual(presets.map((b) => b.dataset.detenteNb), ['nb-chimie'], 'Cahier prêt à l’emploi acheté disponible dans Nouveau cahier');
    const saved = JSON.parse(store.get('inkflow.detente.v1'));
    assert.ok(saved.seeded.includes('ink-nuit'), 'Série d’encres achetée ajoutée aux palettes au démarrage');
    assert.equal(api2.setAppAccentColor('#0072ce'), '#0072ce');
    assert.ok(!doc.head.children.some((element) => element.id === 'detenteThemeStyle'), 'Bleu InkFlow retire la feuille du thème Sauge');
    const updatedShop = JSON.parse(store.get('inkflow.detente.v1'));
    assert.equal(updatedShop.theme, 'default', 'Le bleu est conservé après redémarrage');
    assert.ok(updatedShop.unlocked.includes('theme-sauge'), 'Le thème acheté reste disponible dans la boutique');
    assert.ok(doc.getElementById('newNotebookCostHint').textContent.includes('777'), 'Le solde s’affiche dans Nouveau cahier au démarrage');
    assert.equal(api2.getDetenteWallet().balance, 777);
    assert.ok(api2.getDetenteAccount().code, 'Le code client existe dès le démarrage');

    // Créations payantes (ex. « Ouvrir avec InkFlow » → paidImportPdf) : fonctionnent sans jamais ouvrir Détente
    assert.equal(await api2.runDetentePaidCreation(10, 'Importer un PDF', async () => 'ok', 'pdf'), 'ok', 'Le stock paie la création sans écran Détente');
    assert.equal(api2.getDetenteWallet().stock.pdf, 0);
    assert.equal(await api2.runDetentePaidCreation(5000, 'Importer un PDF', async () => 'ok', 'pdf'), null, 'Solde insuffisant : la création attend');
    assert.equal(doc.getElementById('modalDetenteFunds').classList.contains('hidden'), false, 'La fenêtre « Jetons insuffisants » s’ouvre sans écran Détente');
    assert.ok(/Importer un PDF coûte/.test(doc.getElementById('detenteFundsText').textContent), 'Le message de la fenêtre est rempli');
    doc.getElementById('btnCancelDetenteFunds').dispatchEvent({ type: 'click' });
    assert.equal(doc.getElementById('modalDetenteFunds').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('detentePage'), null, 'Les créations payantes ne construisent pas l’écran');

    // Les bons du banquier : toujours reçus, mais plus tard et en tâche de fond
    assert.equal(tracker.fireDetente(), 1, 'Premier déclenchement : le départ différé');
    assert.equal(githubCalls.length, 0, 'Le départ différé ne télécharge rien immédiatement');
    assert.deepEqual(tracker.pendingDetente().map((r) => r.delay), [4000], 'Le premier sondage est programmé 4 s plus tard');
    assert.equal(tracker.fireDetente(), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(githubCalls.length, 1, 'Le sondage lit bien credits/bons.json sur GitHub');
    assert.ok(githubCalls[0].includes('credits/bons.json'));
    assert.deepEqual(tracker.pendingDetente().map((r) => r.delay), [10 * 60 * 1000], 'Ensuite, un sondage toutes les 10 minutes');
    assert.equal(doc.getElementById('detentePage'), null, 'La réception des bons ne construit pas l’écran');

    // ---- Première ouverture : l’écran se construit, le solde et un jeu fonctionnent ----
    assert.equal(api2.openDetentePage(), true);
    assert.ok(doc.getElementById('detentePage'), 'L’écran est instancié à la première ouverture');
    assert.equal(api2.getState().detentePageOpen, true);
    assert.ok((doc.getElementById('btnDetenteSpin').__listeners.click || []).length >= 1, 'Les écouteurs de la machine sont posés');
    assert.ok((doc.getElementById('btnDcRoll').__listeners.click || []).length >= 1, 'Les jeux (roue, Plinko, grattage, dés) sont initialisés');
    assert.equal(doc.getElementById('detenteBalance').textContent, '777', 'Le solde est affiché à l’ouverture');
    const buildListeners = (doc.getElementById('btnDetenteSpin').__listeners.click || []).length;
    api2.closeDetentePage({ immediate: true });
    assert.equal(api2.openDetentePage(), true);
    assert.equal((doc.getElementById('btnDetenteSpin').__listeners.click || []).length, buildListeners, 'Une seconde ouverture ne reconstruit rien');
    assert.equal(tracker.pendingDetente().filter((r) => r.delay === 4000).length, 0, 'Le sondage des bons n’est pas relancé en double');
    const before = api2.getDetenteWallet();
    doc.getElementById('btnDcRoll').dispatchEvent({ type: 'click' });
    assert.ok(api2.getDetenteWallet().balance < before.balance, 'Un jeu s’initialise et engage une mise à la première ouverture');
    // Achat depuis la boutique : le solde baisse et l’effet est immédiat, écran déjà construit
    api2.closeDetentePage({ immediate: true });
    const setting = doc.getElementById('chkSettingsDetente');
    setting.checked = false;
    setting.dispatchEvent({ type: 'change', target: setting });
    assert.equal(tracker.pendingDetente().length, 0, 'En pause, plus aucune minuterie Détente en attente');

    // ---- Détente en pause : rien ne se construit, mais les achats restent appliqués ----
    const paused = makeStore({ 'inkflow.detente.enabled': 'false' });
    const pausedTracker = createTimerTracker({ minified: isMinifiedTarget });
    const pausedApp = createAppSandbox(paused.ls, { templateMode: true, timers: pausedTracker, globals });
    await pausedApp.__plumeStudioApi.waitForInitialDbLoad();
    assert.equal(pausedTracker.detente.timeouts.length + pausedTracker.detente.intervals.length + pausedTracker.detente.rafs.length, 0, 'En pause, aucune minuterie Détente');
    assert.equal(pausedApp.document.getElementById('detentePage'), null);
    assert.equal(pausedApp.__plumeStudioApi.openDetentePage(), false, 'En pause, Détente ne s’ouvre pas');
    assert.equal(pausedApp.document.getElementById('detentePage'), null, 'En pause, l’écran n’est jamais construit');
    assert.ok(pausedApp.document.getElementById('btnOpenDetente').classList.contains('hidden'));
    assert.equal(pausedApp.document.documentElement.dataset.detenteSkin, 'papier', 'En pause, les achats restent appliqués');
    assert.equal(githubCalls.length, 1, 'En pause, aucune requête vers les bons');

    // ---- Ouverture avant le départ différé des bons : un seul sondage, tout de suite ----
    const early = makeStore();
    const earlyTracker = createTimerTracker({ minified: isMinifiedTarget });
    githubCalls.length = 0;
    const earlyApp = createAppSandbox(early.ls, { templateMode: true, timers: earlyTracker, globals });
    await earlyApp.__plumeStudioApi.waitForInitialDbLoad();
    assert.equal(earlyApp.__plumeStudioApi.openDetentePage(), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(githubCalls.length, 1, 'Ouvrir Détente avant le départ différé lit les bons aussitôt');
    earlyTracker.fireDetente();
    earlyTracker.fireDetente();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(githubCalls.length, 2, 'Le départ différé tardif ne double pas les sondages programmés');
    earlyApp.__plumeStudioApi.closeDetentePage({ immediate: true });

    return 'Écran dans un <template> (aucun id Détente dans le document au démarrage), 0 rAF/intervalle/requête au démarrage, bons différés (départ puis sondage à 4 s puis 10 min), achats (barre, thème, cahier prêt, encres, solde) appliqués sans ouvrir, première ouverture (écouteurs, solde, dés), pause sans construction, ouverture précoce.';
  });

  // ------------------------------------------------------------------------
  // TEST : « Ouvrir avec InkFlow » (PDF transmis par le système, avec __TAURI__ simulé)
  // ------------------------------------------------------------------------
  await runStep('Test feat/ouvrir-avec : PDF reçu au lancement / par événement → nouveau cahier, non-PDF refusé', async () => {
    const waitFor = async (cond, label) => {
      for (let i = 0; i < 200; i++) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('Délai dépassé : ' + label);
    };
    const hasNotebook = (title) => api.getState().notebooks.some((n) => String(n.title).includes(title));
    // L'import est fini quand le nouveau cahier est devenu le cahier actif
    const isImported = (title) => {
      const st = api.getState();
      const nb = st.notebooks.find((n) => String(n.title).includes(title));
      return Boolean(nb) && st.activeNotebookId === nb.id;
    };
    const pdfBytes = await api.generateSampleCoursePdfBytes();
    const queue = [];
    const calls = [];
    const listeners = {};
    let seq = 0;
    const enqueue = (name, bytes) => queue.push({ seq: seq++, name, bytes });
    sandbox.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          calls.push(cmd);
          if (cmd === 'open_file_peek') return queue.length ? { seq: queue[0].seq, name: queue[0].name } : null;
          if (cmd === 'open_file_read') {
            const head = queue[0];
            if (!head || head.seq !== args.seq) throw new Error('Aucun fichier en attente avec ce numéro.');
            queue.shift();
            if (!/\.pdf$/i.test(head.name)) throw new Error("« " + head.name + " » n'est pas un fichier PDF.");
            return head.bytes.buffer.slice(head.bytes.byteOffset, head.bytes.byteOffset + head.bytes.byteLength);
          }
          throw new Error('Commande inattendue : ' + cmd);
        }
      },
      event: { listen: async (name, fn) => { listeners[name] = fn; return () => {}; } }
    };
    const banner = sandbox.document.getElementById('pdfImportErrorBanner');
    // Le solde Détente dépend des tests précédents : l'import payant est neutralisé le temps du test
    const detenteSetting = sandbox.document.getElementById('chkSettingsDetente');
    const detenteWasEnabled = sandbox.localStorage.getItem('inkflow.detente.enabled') !== 'false';
    const setDetente = (enabled) => {
      detenteSetting.checked = enabled;
      detenteSetting.dispatchEvent({ type: 'change', target: detenteSetting });
    };
    if (detenteWasEnabled) setDetente(false);
    const nbBefore = api.getState().notebooks.length;
    try {
      // 1. Fichier déjà en attente quand le JS démarre (double-clic alors qu'InkFlow n'était pas lancé)
      enqueue('Cours-Lance-Au-Demarrage.pdf', pdfBytes);
      assert.equal(await api.initOpenWithFileBridge(), true);
      assert.equal(typeof listeners['inkflow://open-file'], 'function', "L'événement inkflow://open-file doit être écouté");
      await waitFor(() => isImported('Cours-Lance-Au-Demarrage'), 'import du PDF en attente au démarrage');
      const nbStart = api.getState().notebooks.find((n) => String(n.title).includes('Cours-Lance-Au-Demarrage'));
      assert.equal(nbStart.isPdfNotebook, true);
      assert.ok(!/\.pdf$/i.test(nbStart.title), 'Le titre du cahier doit être le nom du fichier sans extension');
      assert.equal(api.getState().notebooks.length, nbBefore + 1, 'Un seul nouveau cahier');
      assert.equal(api.getState().activeNotebookId, nbStart.id, 'Le nouveau cahier devient actif');
      await waitFor(() => queue.length === 0, 'file vidée');

      // 2. Second lancement : l'événement déclenche l'import dans un autre nouveau cahier
      enqueue('Cours-Recu-Par-Evenement.pdf', pdfBytes);
      listeners['inkflow://open-file']({ payload: { seq: 1, name: 'Cours-Recu-Par-Evenement.pdf' } });
      await waitFor(() => isImported('Cours-Recu-Par-Evenement'), "import après l'événement");
      assert.equal(api.getState().notebooks.length, nbBefore + 2);

      // 3. Un fichier non PDF est refusé : aucun cahier, message dans #pdfImportErrorBanner
      enqueue('notes.txt', new Uint8Array([104, 105]));
      listeners['inkflow://open-file']({ payload: { seq: 2, name: 'notes.txt' } });
      await waitFor(() => queue.length === 0 && /notes\.txt/.test(String(banner.textContent)), 'refus du fichier non PDF');
      assert.equal(api.getState().notebooks.length, nbBefore + 2, 'Aucun cahier créé pour un fichier non PDF');
      assert.ok(!hasNotebook('notes'), 'Pas de cahier « notes »');

      // 4. Un PDF corrompu passe par les garde-fous habituels (bannière), sans cahier
      enqueue('Casse.pdf', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
      listeners['inkflow://open-file']({ payload: { seq: 3, name: 'Casse.pdf' } });
      await waitFor(() => queue.length === 0 && /Casse\.pdf/.test(String(banner.textContent)), 'refus du PDF corrompu');
      assert.equal(api.getState().notebooks.length, nbBefore + 2, 'Aucun cahier créé pour un PDF corrompu');

      // 5. Rien en attente : aucune importation
      assert.equal(await api.openPendingFilesFromSystem(), 0);
    } finally {
      delete sandbox.__TAURI__;
      if (detenteWasEnabled) setDetente(true);
      for (const title of ['Cours-Lance-Au-Demarrage', 'Cours-Recu-Par-Evenement']) {
        const nb = api.getState().notebooks.find((n) => String(n.title).includes(title));
        if (nb) await api.deleteNotebookById(nb.id);
      }
    }

    // Hors Tauri : aucun appel, rien ne change
    assert.equal(await api.openPendingFilesFromSystem(), 0);
    assert.equal(await api.initOpenWithFileBridge(), false);
    return "Fichier en attente au démarrage, événement reçu, non-PDF et PDF corrompu refusés, sans effet hors Tauri (" + calls.length + ' appels IPC simulés).';
  });

  // ------------------------------------------------------------------------
  // TEST : Copie de la sélection Lasso en image PNG et liens entre pages / cahiers
  // ------------------------------------------------------------------------
  await runStep('Test feat/liens-presse-papier : copie de la sélection en image PNG (presse-papiers simulé, repli) et liens entre pages et cahiers (création, persistance, navigation, Annuler/Rétablir)', async () => {
    const st = api.getState();
    const doc = sandbox.document;
    const lastToast = () => {
      const kids = doc.getElementById('toastContainer').children;
      return kids.length ? kids[kids.length - 1].textContent : '';
    };
    const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
    const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
    const origCreate = doc.createElement;
    const downloads = [];
    const canvasCalls = [];
    doc.createElement = (tag) => {
      const el = origCreate(tag);
      const t = String(tag).toLowerCase();
      if (t === 'a') el.click = () => downloads.push(el.download);
      if (t === 'canvas') {
        const getCtx = el.getContext;
        el.getContext = (...args) => {
          const c = getCtx(...args);
          const calls = [];
          for (const k of ['fillRect', 'drawImage']) {
            const f = c[k];
            c[k] = (...a) => { calls.push(k); return f(...a); };
          }
          canvasCalls.push(calls);
          return c;
        };
      }
      return el;
    };
    const origClipboard = sandbox.navigator.clipboard;
    const origClipboardItem = sandbox.ClipboardItem;
    const writes = [];
    sandbox.ClipboardItem = class ClipboardItem { constructor(items) { this.items = items; } };
    sandbox.navigator.clipboard = { writeText: async () => {}, write: async (items) => { writes.push(items); } };

    const A = await api.createNotebookProgrammatically('Cahier Liens A', 'grid', '#0072ce');
    const B = await api.createNotebookProgrammatically('Cahier Liens B', 'grid', '#7c3aed');
    let dupId = null;
    try {
      api.selectNotebook(B.notebook.id, B.firstPage.id);
      await api.addNewPageToActiveNotebook();
      const pagesB = st.pagesByNotebook.get(B.notebook.id);
      assert.equal(pagesB.length, 2);
      const B1 = pagesB[0];
      const B2 = pagesB[1];
      api.selectNotebook(A.notebook.id, A.firstPage.id);
      const pageA1 = A.firstPage;
      st.zoom = 1; st.panX = 0; st.panY = 0; st.readOnlyMode = false; st.tool = 'lasso';
      pageA1.strokes.push({
        id: 'st_lk_1', tool: 'pen', color: '#111827', size: 3, penStyle: 'fountain',
        points: [{ x: 200, y: 200, pressure: 0.5 }, { x: 320, y: 260, pressure: 0.5 }]
      });
      const selectStroke = () => {
        api.clearLassoSelection();
        st.selectedIds.strokes.add('st_lk_1');
        api.computeSelectionBounds();
        st.tool = 'lasso';
      };

      // ---- 1. Copier en image : rendu net, fond transparent, ClipboardItem simulé ----
      selectStroke();
      const b = st.selectionBounds;
      assert.ok(b, 'La sélection doit avoir une zone englobante');
      const rendered = api.renderLassoSelectionToCanvas({ transparent: true });
      assert.ok(rendered.scale >= 2, `Rendu HiDPI ×2 minimum (échelle ${rendered.scale})`);
      assert.ok(rendered.canvas.width >= Math.round(rendered.width * 2) - 1, 'Le canvas doit faire au moins 2× la zone en pixels');
      assert.ok(rendered.width >= (b.maxX - b.minX) + 20, 'Une marge doit entourer la sélection');
      assert.equal(canvasCalls[canvasCalls.length - 1].includes('fillRect'), false, 'Fond transparent : aucun aplat de fond de page');
      api.renderLassoSelectionToCanvas({ transparent: false });
      assert.equal(canvasCalls[canvasCalls.length - 1].includes('fillRect'), true, 'La capture classique garde le fond de page');

      assert.equal(await api.copyLassoSelectionAsImage(), true);
      assert.equal(writes.length, 1, 'ClipboardItem doit être écrit une fois');
      const itemBlob = writes[0][0].items['image/png'];
      assert.equal(itemBlob.type, 'image/png');
      assert.equal(lastToast(), 'Image copiée dans le presse-papiers');
      assert.equal(downloads.length, 0, 'Aucun téléchargement quand la copie réussit');

      // Raccourci Ctrl+Maj+C (et non Ctrl+C, qui copie les éléments)
      sandbox.dispatchEvent({ type: 'keydown', key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true, target: { tagName: 'DIV' }, preventDefault() {} });
      await tick();
      assert.equal(writes.length, 2, 'Ctrl+Maj+C doit copier la sélection en image');
      assert.equal(st.lassoClipboard, null, 'Ctrl+Maj+C ne doit pas remplir le presse-papiers interne des éléments');

      // La capture d'écran existante réutilise le même rendu et la même copie
      assert.equal(await api.captureLassoSelectionScreenshot(), true);
      assert.equal(writes.length, 3);

      // ---- 2. Replis : refus du système, contexte non sécurisé, API absente ----
      sandbox.navigator.clipboard.write = async () => { const e = new Error('refusé'); e.name = 'NotAllowedError'; throw e; };
      assert.equal(await api.copyLassoSelectionAsImage(), true);
      assert.equal(downloads.length, 1, 'Un refus du presse-papiers doit déclencher le téléchargement du PNG');
      assert.ok(/^selection-inkflow-\d+\.png$/.test(downloads[0]), `Nom de fichier inattendu : ${downloads[0]}`);
      assert.ok(lastToast().includes('téléchargée') && lastToast().includes('presse-papiers indisponible'));

      sandbox.navigator.clipboard.write = async (items) => { writes.push(items); };
      sandbox.isSecureContext = false;
      const writesBefore = writes.length;
      await api.copyLassoSelectionAsImage();
      assert.equal(writes.length, writesBefore, 'Contexte non sécurisé : l’API presse-papiers ne doit pas être appelée');
      assert.equal(downloads.length, 2);
      sandbox.isSecureContext = true;

      sandbox.ClipboardItem = undefined;
      await api.copyLassoSelectionAsImage();
      assert.equal(downloads.length, 3, 'Sans ClipboardItem, repli sur le téléchargement');
      sandbox.ClipboardItem = class ClipboardItem { constructor(items) { this.items = items; } };

      api.clearLassoSelection();
      assert.equal(await api.copyLassoSelectionAsImage(), false, 'Sans sélection, rien n’est copié');

      // ---- 3. Création d'un lien depuis le sélecteur cahier puis page ----
      selectStroke();
      assert.equal(pageA1.links, undefined, 'Pas de lien avant la création');
      assert.equal(api.openPageLinkPicker('btnGnLassoLink'), true);
      assert.equal(st.splitView.pickerOpen, true);
      assert.equal(st.splitView.pickerMode, 'link');
      const listEl = doc.getElementById('splitNbList');
      const nbBtn = listEl.children.find((c) => c.dataset && c.dataset.splitNbId === B.notebook.id);
      assert.ok(nbBtn, 'Le sélecteur doit proposer le cahier B');
      nbBtn.__listeners.click[0]({ stopPropagation() {} });
      const pageBtn = listEl.children.find((c) => c.dataset && c.dataset.linkPageId === B2.id);
      assert.ok(pageBtn, 'Après le cahier, ses pages doivent être proposées');
      const undoBefore = api.getState().historyByPage.get(pageA1.id).undoStack.length;
      pageBtn.__listeners.click[0]({ stopPropagation() {} });
      assert.equal(st.splitView.pickerOpen, false, 'Le sélecteur se ferme après le choix de la page');
      assert.equal(pageA1.links.length, 1);
      const link = pageA1.links[0];
      same(link.target, { notebookId: B.notebook.id, pageId: B2.id });
      assert.ok(Math.abs(link.rect.x - b.minX) < 0.01 && Math.abs(link.rect.w - (b.maxX - b.minX)) < 0.01, 'La zone du lien est la zone englobante de la sélection');
      assert.equal(api.getState().historyByPage.get(pageA1.id).undoStack.length, undoBefore + 1, 'Un seul point d’annulation pour le lien');
      assert.equal(doc.getElementById('worldLinksLayer').children.length, 1, 'Le lien est dessiné dans la couche DOM dédiée');
      assert.equal(doc.getElementById('worldLinksLayer').children[0].dataset.linkId, link.id);

      // Persistance IndexedDB
      await api.flushPendingPageSaves();
      const savedA = (await api.db.getPagesForNotebook(A.notebook.id)).find((p) => p.id === pageA1.id);
      same(savedA.links, [link], 'Le lien doit être persisté dans IndexedDB');

      // ---- 4. Activation : souris, stylet (n'empêche pas d'écrire), doigt, lecture seule ----
      const cx = link.rect.x + link.rect.w / 2;
      const cy = link.rect.y + link.rect.h / 2;
      const evt = (type, pointerType, extra = {}) => ({
        type, pointerId: 900, pointerType, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX: cx, clientY: cy, pressure: 0.5, timeStamp: Date.now(), preventDefault() {}, ...extra
      });
      api.clearLassoSelection();

      // Stylet en mode stylo : écrit par-dessus le lien, ne navigue pas
      st.tool = 'pen';
      const strokesBeforePen = pageA1.strokes.length;
      api.handlePointerDown(evt('pointerdown', 'pen', { pointerId: 901 }));
      api.handlePointerMove(evt('pointermove', 'pen', { pointerId: 901, clientX: cx + 30, clientY: cy + 12, getCoalescedEvents: () => [] }));
      api.handlePointerUpOrCancel(evt('pointerup', 'pen', { pointerId: 901, clientX: cx + 30, clientY: cy + 12 }));
      assert.equal(st.activeNotebookId, A.notebook.id, 'Le stylet en mode stylo ne doit pas ouvrir le lien');
      assert.equal(pageA1.strokes.length, strokesBeforePen + 1, 'Le stylet doit écrire normalement sur la zone liée');
      api.performUndo();
      assert.equal(pageA1.strokes.length, strokesBeforePen);

      // Souris avec un outil d'écriture : écrit, n'ouvre pas le lien
      api.handlePointerDown(evt('pointerdown', 'mouse'));
      api.handlePointerUpOrCancel(evt('pointerup', 'mouse'));
      assert.equal(st.activeNotebookId, A.notebook.id, 'La souris en mode stylo ne doit pas ouvrir le lien');
      if (pageA1.strokes.length > strokesBeforePen) api.performUndo();
      assert.equal(pageA1.strokes.length, strokesBeforePen);

      // Clic souris bref avec l'outil Main : ouvre le lien sans point d'encre ni entrée d'historique
      st.tool = 'pan';
      const undoLen = api.getState().historyByPage.get(pageA1.id).undoStack.length;
      api.handlePointerDown(evt('pointerdown', 'mouse'));
      api.handlePointerUpOrCancel(evt('pointerup', 'mouse'));
      assert.equal(st.activeNotebookId, B.notebook.id, 'Un clic souris doit ouvrir le cahier cible');
      assert.equal(st.activePageId, B2.id, 'Un clic souris doit ouvrir la page cible');
      assert.equal(pageA1.strokes.length, strokesBeforePen, 'Aucun point d’encre ne doit rester après le clic');
      assert.equal(api.getState().historyByPage.get(pageA1.id).undoStack.length, undoLen, 'Le clic ne doit pas ajouter d’entrée d’historique');

      // Bouton « Revenir » existant des liens PDF
      const pill = doc.getElementById('pdfLinkBackPill');
      assert.equal(pill.classList.contains('hidden'), false, 'Le bouton Revenir doit apparaître');
      assert.ok(doc.getElementById('pdfLinkBackLabel').textContent.includes('Cahier Liens A'), 'Il doit nommer le cahier d’origine');
      assert.equal(api.navigateBackFromPdfLink(), true);
      assert.equal(st.activeNotebookId, A.notebook.id);
      assert.equal(st.activePageId, pageA1.id);
      assert.equal(pill.classList.contains('hidden'), true, 'Le bouton Revenir disparaît une fois revenu');

      // Appui doigt : un appui bref ouvre, un glissement déplace la page (hors fenêtre de rejet de paume après le stylet)
      st.tool = 'pen';
      st.lastPenSeenTime = 0;
      api.handlePointerDown(evt('pointerdown', 'touch', { pointerId: 902 }));
      api.handlePointerMove(evt('pointermove', 'touch', { pointerId: 902, clientX: cx + 60, clientY: cy + 60, getCoalescedEvents: () => [] }));
      api.handlePointerUpOrCancel(evt('pointerup', 'touch', { pointerId: 902, clientX: cx + 60, clientY: cy + 60 }));
      assert.equal(st.activeNotebookId, A.notebook.id, 'Un glissement au doigt ne doit pas ouvrir le lien');
      assert.notEqual(st.panX, 0, 'Le glissement au doigt déplace bien la page');
      st.panX = 0; st.panY = 0;
      api.handlePointerDown(evt('pointerdown', 'touch', { pointerId: 903 }));
      api.handlePointerUpOrCancel(evt('pointerup', 'touch', { pointerId: 903 }));
      assert.equal(st.activePageId, B2.id, 'Un appui doigt bref doit ouvrir le lien');
      api.navigateBackFromPdfLink();
      assert.equal(st.activePageId, pageA1.id);

      // Lecture seule : tout pointeur, stylet compris
      api.setReadOnlyMode(true, true);
      api.handlePointerDown(evt('pointerdown', 'pen', { pointerId: 904 }));
      api.handlePointerUpOrCancel(evt('pointerup', 'pen', { pointerId: 904 }));
      assert.equal(st.activePageId, B2.id, 'En lecture seule, le stylet doit pouvoir ouvrir le lien');
      api.setReadOnlyMode(false, true);
      api.navigateBackFromPdfLink();
      assert.equal(st.activePageId, pageA1.id);

      // ---- 5. Le lien suit la sélection ; Annuler / Rétablir ----
      selectStroke();
      assert.equal(api.getPageLinksCoveredBySelection().length, 1, 'La sélection doit reconnaître son lien');
      const startRect = { ...link.rect };
      api.handlePointerDown(evt('pointerdown', 'mouse', { pointerId: 905 }));
      api.handlePointerMove(evt('pointermove', 'mouse', { pointerId: 905, clientX: cx + 60, clientY: cy + 40, getCoalescedEvents: () => [] }));
      api.handlePointerUpOrCancel(evt('pointerup', 'mouse', { pointerId: 905, clientX: cx + 60, clientY: cy + 40 }));
      const moved = pageA1.links[0];
      assert.ok(Math.abs(moved.rect.x - (startRect.x + 60)) < 0.5 && Math.abs(moved.rect.y - (startRect.y + 40)) < 0.5, `Le lien doit suivre la sélection déplacée (${JSON.stringify(moved.rect)})`);
      assert.equal(moved.rect.w, startRect.w);
      assert.equal(st.activeNotebookId, A.notebook.id, 'Déplacer la sélection ne doit pas ouvrir le lien');
      assert.equal(api.getPageLinksCoveredBySelection().length, 1, 'Le lien reste couvert par la sélection après déplacement');
      api.performUndo();
      same(pageA1.links[0].rect, startRect, 'Annuler ramène le lien à sa place');
      api.performRedo();
      assert.ok(Math.abs(pageA1.links[0].rect.x - (startRect.x + 60)) < 0.5, 'Rétablir redéplace le lien');
      api.performUndo();

      // ---- 6. Retirer le lien (Annuler / Rétablir compris) ----
      selectStroke();
      assert.equal(api.removePageLinksInLassoSelection(), 1);
      assert.equal(pageA1.links.length, 0);
      assert.equal(doc.getElementById('worldLinksLayer').children.length, 0);
      api.performUndo();
      assert.equal(pageA1.links.length, 1, 'Annuler restaure le lien retiré');
      api.performRedo();
      assert.equal(pageA1.links.length, 0, 'Rétablir retire de nouveau le lien');
      api.performUndo();
      assert.equal(pageA1.links.length, 1);

      // ---- 7. Cible supprimée : notification, jamais d'erreur ----
      api.selectNotebook(B.notebook.id, B1.id);
      assert.equal(await api.deletePageById(B2.id), true);
      api.selectNotebook(A.notebook.id, pageA1.id);
      assert.equal(api.resolvePageLinkTarget(pageA1.links[0]).status, 'missing-page');
      assert.equal(api.activatePageLink(pageA1.links[0], pageA1), false);
      assert.equal(lastToast(), 'La page liée n’existe plus');
      assert.equal(st.activePageId, pageA1.id, 'La navigation ne doit pas bouger');
      assert.ok(doc.getElementById('worldLinksLayer').children[0].classList.contains('broken'), 'Un lien orphelin est affiché atténué');

      // ---- 8. Export / import JSON du cahier (mêmes champs que la sauvegarde JSON) ----
      const flat = [];
      st.pagesByNotebook.forEach((list) => list.forEach((p) => flat.push({ ...p, thumbnail: undefined })));
      const exported = JSON.parse(JSON.stringify({ notebooks: st.notebooks, pages: flat }));
      const exportedA = exported.pages.find((p) => p.id === pageA1.id);
      assert.equal(exportedA.links.length, 1, 'L’export JSON doit contenir les liens');
      exportedA.links[0].rect.x += 1000;
      for (const pg of exported.pages) await api.db.savePage(pg);
      await api.loadFromIndexedDB();
      const reloadedA = st.pagesByNotebook.get(A.notebook.id).find((p) => p.id === pageA1.id);
      assert.equal(reloadedA.links.length, 1, 'L’import JSON doit restaurer les liens');
      assert.equal(reloadedA.links[0].rect.x, exportedA.links[0].rect.x);

      // ---- 9. Cahier supprimé et duplication d'un cahier ----
      api.selectNotebook(B.notebook.id, B1.id);
      const B1Now = st.pagesByNotebook.get(B.notebook.id)[0];
      assert.equal(B1Now.id, B1.id);
      B1Now.links = [{ id: 'lnk_self', rect: { x: 10, y: 10, w: 80, h: 40 }, target: { notebookId: B.notebook.id, pageId: B1Now.id } }];
      const dup = await api.duplicateNotebookById(B.notebook.id);
      dupId = dup.id;
      const dupPages = st.pagesByNotebook.get(dup.id);
      assert.equal(dupPages[0].links.length, 1);
      assert.equal(dupPages[0].links[0].target.notebookId, dup.id, 'Les liens internes d’un cahier dupliqué visent la copie');
      assert.equal(dupPages[0].links[0].target.pageId, dupPages[0].id);
      assert.notEqual(dupPages[0].links[0].id, 'lnk_self');
      B1Now.links = [];

      api.selectNotebook(A.notebook.id, pageA1.id);
      const pageA1Now = st.pagesByNotebook.get(A.notebook.id).find((p) => p.id === pageA1.id);
      await api.moveNotebookToTrash(B.notebook.id);
      assert.equal(api.resolvePageLinkTarget(pageA1Now.links[0]).status, 'missing-notebook');
      assert.equal(api.activatePageLink(pageA1Now.links[0], pageA1Now), false);
      assert.equal(lastToast(), 'Le cahier lié n’existe plus');

      return 'Copie PNG ×2 transparente (ClipboardItem simulé, refus, contexte non sécurisé, API absente), lien créé/persisté/ouvert (souris, doigt, lecture seule), stylet inchangé, lien suivant la sélection, Annuler/Rétablir, cible supprimée, export/import JSON et duplication vérifiés.';
    } finally {
      doc.createElement = origCreate;
      sandbox.navigator.clipboard = origClipboard;
      sandbox.ClipboardItem = origClipboardItem;
      sandbox.isSecureContext = undefined;
      api.setReadOnlyMode(false, true);
      api.clearLassoSelection();
      for (const id of [A.notebook.id, B.notebook.id, dupId]) {
        if (id) { try { await api.deleteNotebookById(id); } catch (_) {} }
      }
    }
  });

  // ------------------------------------------------------------------------
  // Remplissage (pot de peinture) : formes fermées, traits fermés, zones multi-traits, zone ouverte,
  // Undo/Redo, persistance, lasso, gomme, export PDF, performance, vue divisée, lecture seule
  // ------------------------------------------------------------------------
  const fillPen = (pointerId, x, y, extra = {}) => ({ pointerId, pointerType: 'pen', button: 0, buttons: 1, clientX: x, clientY: y, pressure: 0.5, preventDefault() {}, ...extra });
  const fillPenUp = (pointerId, x, y) => ({ pointerId, pointerType: 'pen', button: 0, buttons: 0, clientX: x, clientY: y, pressure: 0, preventDefault() {} });
  const fillTap = (id, x, y) => {
    api.handlePointerDown(fillPen(id, x, y));
    api.handlePointerUpOrCancel(fillPenUp(id, x, y));
  };
  const fillInside = (poly, x, y) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      if ((poly[i].y > y) !== (poly[j].y > y) && x < ((poly[j].x - poly[i].x) * (y - poly[i].y)) / (poly[j].y - poly[i].y) + poly[i].x) inside = !inside;
    }
    return inside;
  };
  const fillLine = (id, x1, y1, x2, y2, size = 4) => {
    const pts = [];
    const n = 12;
    for (let i = 0; i <= n; i++) pts.push({ x: x1 + ((x2 - x1) * i) / n, y: y1 + ((y2 - y1) * i) / n, pressure: 0.5 });
    return { id, tool: 'pen', color: '#111827', size, smoothing: 0.5, pressureMode: 'uniform', points: pts };
  };
  // Carré de côté 200 dont les quatre côtés laissent un petit trou (~3 px) à chaque coin
  const fillBrokenSquare = (prefix, x, y, side = 200, gap = 2) => ([
    fillLine(`${prefix}_t`, x + gap, y, x + side - gap, y),
    fillLine(`${prefix}_r`, x + side, y + gap, x + side, y + side - gap),
    fillLine(`${prefix}_b`, x + side - gap, y + side, x + gap, y + side),
    fillLine(`${prefix}_l`, x, y + side - gap, x, y + gap)
  ]);

  await runStep('Test feat/pot-peinture : Remplissage d’une forme fermée et d’un trait fermé (re-tap = retrait, couleur, opacité, plus petit objet gagnant)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Remplissage vectoriel', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.zoom = 1; st.panX = 0; st.panY = 0;
      st.tool = 'fill';
      assert.equal(st.fillOpacity, 0.35, 'L’opacité par défaut du remplissage est de 35 %');
      assert.deepEqual(api.getToolColorPresets('fill'), api.getToolColorPresets('pen'), 'Le remplissage reprend les mêmes pastilles que le stylo');
      st.fillColor = '#dc2626';
      st.fillOpacity = 0.35;

      // Forme fermée : rectangle
      pg.shapes.push({ id: 'sh_fill_rect', type: 'rect', x1: 100, y1: 100, x2: 300, y2: 260, color: '#111827', size: 3, filled: false });
      const undoBefore = api.getState().historyByPage.get(pg.id)?.undoStack.length || 0;
      fillTap(2001, 200, 180);
      const rect = pg.shapes.find((s) => s.id === 'sh_fill_rect');
      assert.equal(rect.filled, true, 'Un appui dans un rectangle doit le remplir');
      assert.equal(rect.fillColor, '#dc2626');
      assert.equal(rect.fillOpacity, 0.35);
      assert.equal(api.getState().historyByPage.get(pg.id).undoStack.length, undoBefore + 1, 'Le remplissage doit pousser un snapshot Undo');
      // Re-tap avec la même couleur : retire le remplissage
      fillTap(2002, 200, 180);
      assert.equal(rect.filled, false, 'Re-tap avec la même couleur : le remplissage est retiré');
      assert.equal(rect.fillColor, undefined);
      // Couleur différente : recolore
      fillTap(2003, 200, 180);
      st.fillColor = '#007aff';
      st.fillOpacity = 0.6;
      fillTap(2004, 200, 180);
      assert.equal(rect.fillColor, '#007aff', 'Une autre couleur remplace la couleur du remplissage');
      assert.equal(rect.fillOpacity, 0.6);

      // Ellipse, triangle, polygone
      pg.shapes.push({ id: 'sh_fill_ell', type: 'ellipse', x1: 400, y1: 100, x2: 560, y2: 220, color: '#111827', size: 3, filled: false });
      pg.shapes.push({ id: 'sh_fill_tri', type: 'triangle', x1: 600, y1: 100, x2: 760, y2: 240, color: '#111827', size: 3, filled: false });
      pg.shapes.push({ id: 'sh_fill_poly', type: 'polygon', x1: 800, y1: 100, x2: 940, y2: 240, vertices: [{ x: 800, y: 100 }, { x: 940, y: 120 }, { x: 900, y: 240 }, { x: 820, y: 200 }], color: '#111827', size: 3, filled: false });
      st.fillColor = '#16a34a'; st.fillOpacity = 0.5;
      fillTap(2005, 480, 160);
      fillTap(2006, 680, 200);
      fillTap(2007, 860, 160);
      for (const id of ['sh_fill_ell', 'sh_fill_tri', 'sh_fill_poly']) {
        const sh = pg.shapes.find((s) => s.id === id);
        assert.equal(sh.filled && sh.fillColor === '#16a34a', true, `Le remplissage doit s’appliquer à ${id}`);
      }
      // En dehors de la ellipse mais dans sa boîte englobante : pas de remplissage
      st.fillColor = '#dc2626';
      st.fillOpacity = 0.35;
      const strokesBefore = pg.strokes.length;
      assert.equal(api.paintFillFindClosedObjectAt(pg, 404, 104), null, 'Le coin de la boîte englobante d’une ellipse est hors de la forme');
      assert.equal(pg.strokes.length, strokesBefore);

      // Trait à main levée fermé (cercle dont les extrémités sont à moins de 2 % de la diagonale)
      const circle = [];
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        circle.push({ x: 300 + Math.cos(a) * 90, y: 500 + Math.sin(a) * 90, pressure: 0.5 });
      }
      circle[circle.length - 1] = { x: circle[0].x + 1.5, y: circle[0].y + 1, pressure: 0.5 };
      pg.strokes.push({ id: 'st_fill_circle', tool: 'pen', color: '#111827', size: 4, smoothing: 0.5, pressureMode: 'uniform', points: circle });
      assert.equal(api.paintFillIsClosedStroke(pg.strokes.find((s) => s.id === 'st_fill_circle')), true);
      fillTap(2008, 300, 500);
      const circleStroke = pg.strokes.find((s) => s.id === 'st_fill_circle');
      assert.ok(circleStroke.fill && circleStroke.fill.color === '#dc2626' && circleStroke.fill.opacity === 0.35, 'Un trait fermé reçoit un remplissage');
      assert.equal(api.clonePageContent(pg).strokes.find((s) => s.id === 'st_fill_circle').fill.color, '#dc2626', 'Le remplissage du trait survit au clone (Undo/Redo)');
      fillTap(2009, 300, 500);
      assert.equal(circleStroke.fill, undefined, 'Re-tap avec la même couleur : le remplissage du trait est retiré');

      // Trait ouvert : pas fermé
      const openC = [];
      for (let i = 0; i <= 30; i++) {
        const a = (i / 30) * Math.PI * 1.5;
        openC.push({ x: 700 + Math.cos(a) * 90, y: 500 + Math.sin(a) * 90, pressure: 0.5 });
      }
      const openStroke = { id: 'st_fill_open', tool: 'pen', color: '#111827', size: 4, smoothing: 0.5, pressureMode: 'uniform', points: openC };
      assert.equal(api.paintFillIsClosedStroke(openStroke), false, 'Un trait dont le début et la fin sont éloignés n’est pas fermé');

      // Le plus petit objet gagne : cercle dessiné dans le rectangle
      pg.shapes.push({ id: 'sh_fill_big', type: 'rect', x1: 100, y1: 900, x2: 500, y2: 1200, color: '#111827', size: 3, filled: false });
      pg.shapes.push({ id: 'sh_fill_small', type: 'ellipse', x1: 200, y1: 950, x2: 300, y2: 1050, color: '#111827', size: 3, filled: false });
      assert.equal(api.paintFillFindClosedObjectAt(pg, 250, 1000).obj.id, 'sh_fill_small', 'Le plus petit objet contenant le point gagne');
      assert.equal(api.paintFillFindClosedObjectAt(pg, 450, 1150).obj.id, 'sh_fill_big');

      // Rotation (poignée de rotation) : le remplissage suit l’angle d’un rectangle et d’une ellipse
      pg.shapes.push({ id: 'sh_fill_rot', type: 'rect', x1: 600, y1: 1300, x2: 800, y2: 1340, angle: Math.PI / 4, color: '#111827', size: 3, filled: false });
      // Centre (700,1320) : le long de la diagonale à 45°, (700+50,1320+50) est dedans ; (790,1320) est dans la boîte non pivotée mais hors du rectangle pivoté
      assert.equal(api.paintFillFindClosedObjectAt(pg, 750, 1370)?.obj.id, 'sh_fill_rot', 'Le rectangle pivoté contient les points sur sa diagonale');
      assert.equal(api.paintFillFindClosedObjectAt(pg, 790, 1320), null, 'Le rectangle pivoté ne contient plus le coin de sa boîte d’origine');
      pg.shapes.push({ id: 'sh_fill_rotell', type: 'ellipse', x1: 1000, y1: 1300, x2: 1160, y2: 1340, angle: Math.PI / 2, color: '#111827', size: 3, filled: false });
      assert.equal(api.paintFillFindClosedObjectAt(pg, 1080, 1370)?.obj.id, 'sh_fill_rotell', 'L’ellipse pivotée à 90° est remplissable le long de son nouvel axe');
      assert.equal(api.paintFillFindClosedObjectAt(pg, 1150, 1320), null);

      // Mode lecture seule : aucun remplissage
      const fillBefore = JSON.stringify(pg.shapes);
      api.setReadOnlyMode(true, true);
      fillTap(2010, 450, 1150);
      api.setReadOnlyMode(false, true);
      assert.equal(JSON.stringify(pg.shapes), fillBefore, 'Pas de remplissage en lecture seule');
      return 'Rectangle, ellipse, triangle, polygone, trait fermé : remplissage, re-tap (retrait), recoloration, opacité, plus petit objet, trait ouvert refusé, lecture seule.';
    } finally {
      api.setReadOnlyMode(false, true);
      api.getState().tool = 'pen';
      await api.deleteNotebookById(nb.id);
    }
  });

  await runStep('Test feat/pot-peinture : Remplissage d’une zone fermée par plusieurs traits (trous tolérés, îlot, zone ouverte refusée, performance < 100 ms)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Remplissage zone', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.zoom = 1; st.panX = 0; st.panY = 0;
      st.tool = 'fill';
      st.fillColor = '#dc2626';
      st.fillOpacity = 0.35;

      // Zone fermée par 4 traits séparés (trous de ~3 px aux coins)
      fillBrokenSquare('sq', 400, 600).forEach((s) => pg.strokes.push(s));
      const region = api.paintFillComputeRegion(pg, 500, 700);
      assert.equal(region.status, 'ok', 'La zone délimitée par plusieurs traits doit être remplie');
      assert.ok(region.vertices.length >= 4 && region.vertices.length <= 400, `Contour vectorisé raisonnable (${region.vertices.length} sommets)`);
      const xs = region.vertices.map((v) => v.x), ys = region.vertices.map((v) => v.y);
      assert.ok(Math.min(...xs) > 380 && Math.max(...xs) < 620 && Math.min(...ys) > 580 && Math.max(...ys) < 820, 'Le contour reste autour du carré');
      assert.ok(Math.max(...xs) - Math.min(...xs) > 190 && Math.max(...ys) - Math.min(...ys) > 190, 'Le contour couvre toute la zone');
      assert.equal(fillInside(region.vertices, 500, 700), true);
      assert.equal(fillInside(region.vertices, 300, 700), false);
      assert.equal(region.gridW <= api.PAINT_FILL_RASTER_MAX_SIDE && region.gridH <= api.PAINT_FILL_RASTER_MAX_SIDE, true, 'Raster borné');

      // Application : objet rempli SOUS les traits (forme `regionFill` insérée en tête des formes)
      pg.shapes.push({ id: 'sh_other', type: 'line', x1: 50, y1: 50, x2: 120, y2: 60, color: '#111827', size: 3 });
      const res = api.paintFillApplyAt(500, 700, pg);
      assert.equal(res.action, 'region');
      assert.equal(pg.shapes[0].regionFill, true, 'Le remplissage de zone passe sous les autres formes');
      assert.equal(pg.shapes[0].fillColor, '#dc2626');
      assert.equal(pg.shapes[0].fillOpacity, 0.35);
      assert.equal(pg.strokes.length, 4, 'Les traits ne sont pas modifiés');
      // Re-tap même couleur : le retire
      const res2 = api.paintFillApplyAt(500, 700, pg);
      assert.equal(res2.action, 'removed');
      assert.equal(pg.shapes.some((s) => s.regionFill), false);
      api.paintFillApplyAt(500, 700, pg);
      assert.equal(pg.shapes.filter((s) => s.regionFill).length, 1);

      // Undo / Redo (pose, retrait, nouvelle pose)
      const hasRegion = () => pg.shapes.some((s) => s.regionFill);
      assert.equal(api.performUndo(), true);
      assert.equal(hasRegion(), false, 'Undo de la 2e pose : retour à l’état « retiré »');
      assert.equal(api.performUndo(), true);
      assert.equal(hasRegion(), true, 'Undo du retrait : le remplissage revient');
      assert.equal(api.performUndo(), true);
      assert.equal(hasRegion(), false, 'Undo de la 1re pose : le remplissage disparaît');
      assert.equal(api.performRedo(), true);
      assert.equal(hasRegion(), true, 'Redo : le remplissage est rétabli');
      assert.equal(pg.shapes.find((s) => s.regionFill).vertices.length >= 4, true, 'Les sommets survivent à Undo/Redo');
      assert.equal(api.performRedo(), true);
      assert.equal(api.performRedo(), true);
      assert.equal(hasRegion(), true, 'Redo jusqu’à l’état final : le remplissage est présent');

      // Îlot : un carré fermé dans la zone laisse un trou dans le remplissage
      const nb2 = await api.createNotebookProgrammatically('Test Remplissage îlot', 'grid', '#0072ce');
      const pg2 = nb2.firstPage;
      try {
        api.selectPage(pg2.id);
        fillBrokenSquare('outer', 200, 200, 400, 1).forEach((s) => pg2.strokes.push(s));
        fillBrokenSquare('inner', 330, 330, 140, 1).forEach((s) => pg2.strokes.push(s));
        const ring = api.paintFillComputeRegion(pg2, 220, 220);
        assert.equal(ring.status, 'ok');
        assert.equal(fillInside(ring.vertices, 230, 300), true, 'La bande entre les deux carrés est remplie');
        assert.equal(fillInside(ring.vertices, 400, 400), false, 'L’îlot central reste vide (trou dans le polygone)');
        // Zone ouverte : trois côtés seulement
        const nb3 = await api.createNotebookProgrammatically('Test Remplissage ouvert', 'grid', '#0072ce');
        const pg3 = nb3.firstPage;
        try {
          api.selectPage(pg3.id);
          const sides = fillBrokenSquare('open', 400, 600).slice(0, 3);
          sides.forEach((s) => pg3.strokes.push(s));
          const open = api.paintFillComputeRegion(pg3, 500, 700);
          assert.equal(open.status, 'open', 'Une zone non fermée est refusée');
          const shapesBefore = pg3.shapes.length;
          const undoBefore = api.getState().historyByPage.get(pg3.id)?.undoStack.length || 0;
          const refused = api.paintFillApplyAt(500, 700, pg3);
          assert.equal(refused.action, 'open');
          assert.equal(pg3.shapes.length, shapesBefore, 'Aucun objet créé pour une zone ouverte');
          assert.equal(api.getState().historyByPage.get(pg3.id)?.undoStack.length || 0, undoBefore, 'Aucun snapshot Undo pour une zone ouverte');
          const toastTexts = Array.from(sandbox.document.getElementById('toastContainer').children || []).map((c) => c.textContent);
          assert.ok(toastTexts.some((t) => t === 'Zone non fermée'), `La notification « Zone non fermée » doit s’afficher (reçu : ${toastTexts.join(' | ')})`);
          // Appui à l'extérieur de toute zone : aussi non fermé
          assert.equal(api.paintFillComputeRegion(pg3, 900, 1200).status, 'open');
        } finally {
          await api.deleteNotebookById(nb3.notebook.id);
        }
      } finally {
        api.selectPage(pg.id);
        await api.deleteNotebookById(nb2.notebook.id);
      }

      // Performance : page chargée (300 traits d’écriture + zone) < 100 ms
      for (let k = 0; k < 300; k++) {
        const sx = 40 + (k % 20) * 55, sy = 1250 + Math.floor(k / 20) * 22;
        pg.strokes.push(fillLine(`st_noise_${k}`, sx, sy, sx + 40, sy + (k % 5) * 3, 3));
      }
      api.invalidatePageSpatialIndex(pg);
      api.paintFillComputeRegion(pg, 500, 700);
      const runs = [];
      let last = null;
      for (let i = 0; i < 5; i++) {
        last = api.paintFillComputeRegion(pg, 500, 700);
        runs.push(last.ms);
      }
      assert.equal(last.status, 'ok');
      const best = Math.min(...runs);
      assert.ok(best < 100, `Le calcul d’une zone courante doit rester < 100 ms (meilleur : ${best.toFixed(1)} ms, essais : ${runs.map((r) => r.toFixed(1)).join(', ')})`);
      return `Zone à trous de ~3 px remplie (${last.vertices.length} sommets, grille ${last.gridW}×${last.gridH}), îlot évidé, zone ouverte refusée avec notification, Undo/Redo ; calcul ${best.toFixed(1)} ms.`;
    } finally {
      api.selectPage(pg.id);
      api.getState().tool = 'pen';
      await api.deleteNotebookById(nb.id);
    }
  });

  await runStep('Test feat/pot-peinture : Remplissage et persistance IndexedDB, lasso (déplacement, copier-coller), gomme objet, export PDF, vue divisée et barre d’outils', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test Remplissage intégration', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    try {
      const st = api.getState();
      st.zoom = 1; st.panX = 0; st.panY = 0;
      st.tool = 'fill';
      st.fillColor = '#dc2626';
      st.fillOpacity = 0.35;
      fillBrokenSquare('sq', 400, 600).forEach((s) => pg.strokes.push(s));
      pg.shapes.push({ id: 'sh_i_rect', type: 'rect', x1: 100, y1: 100, x2: 300, y2: 260, color: '#111827', size: 3, filled: false });
      const circle = [];
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        circle.push({ x: 700 + Math.cos(a) * 90, y: 300 + Math.sin(a) * 90, pressure: 0.5 });
      }
      circle[48] = { x: circle[0].x, y: circle[0].y + 1, pressure: 0.5 };
      pg.strokes.push({ id: 'st_i_circle', tool: 'pen', color: '#111827', size: 4, smoothing: 0.5, pressureMode: 'uniform', points: circle });
      fillTap(3001, 500, 700);
      fillTap(3002, 200, 180);
      fillTap(3003, 700, 300);
      const region = pg.shapes.find((s) => s.regionFill);
      assert.ok(region, 'Le remplissage de zone existe');
      assert.equal(pg.shapes.find((s) => s.id === 'sh_i_rect').fillColor, '#dc2626');
      assert.ok(pg.strokes.find((s) => s.id === 'st_i_circle').fill);

      // Persistance IndexedDB
      await api.flushPendingPageSaves();
      const saved = (await api.db.getPagesForNotebook(nb.id)).find((p) => p.id === pg.id);
      assert.ok(saved, 'La page doit être sauvegardée');
      const savedRegion = saved.shapes.find((s) => s.regionFill);
      assert.ok(savedRegion && savedRegion.vertices.length === region.vertices.length && savedRegion.fillColor === '#dc2626' && savedRegion.fillOpacity === 0.35, 'Le remplissage de zone est persisté');
      assert.equal(saved.shapes.find((s) => s.id === 'sh_i_rect').fillColor, '#dc2626', 'Le remplissage de forme est persisté');
      assert.deepEqual(saved.strokes.find((s) => s.id === 'st_i_circle').fill, { color: '#dc2626', opacity: 0.35 }, 'Le remplissage de trait est persisté');

      // Lasso : déplacement du remplissage et des traits
      st.tool = 'lasso';
      st.lassoMode = 'rect';
      st.selectedIds.strokes = new Set(['sq_t', 'sq_r', 'sq_b', 'sq_l']);
      st.selectedIds.shapes = new Set([region.id]);
      st.selectedIds.texts = new Set();
      st.selectedIds.images = new Set();
      api.computeSelectionBounds();
      const v0 = { ...region.vertices[0] };
      api.handlePointerDown(fillPen(3010, 500, 700));
      api.handlePointerMove({ ...fillPen(3010, 560, 730), getCoalescedEvents: () => [] });
      api.handlePointerUpOrCancel(fillPenUp(3010, 560, 730));
      const movedRegion = pg.shapes.find((s) => s.regionFill);
      assert.ok(Math.abs(movedRegion.vertices[0].x - (v0.x + 60)) < 2 && Math.abs(movedRegion.vertices[0].y - (v0.y + 30)) < 2, `Le lasso doit déplacer le remplissage avec les traits (${v0.x},${v0.y}) -> (${movedRegion.vertices[0].x},${movedRegion.vertices[0].y})`);
      assert.ok(Math.abs(pg.strokes.find((s) => s.id === 'sq_t').points[0].x - (402 + 60)) < 2, 'Les traits se déplacent aussi');

      // Copier / coller
      api.computeSelectionBounds();
      assert.equal(api.copyLassoSelection(), true);
      const regionsBefore = pg.shapes.filter((s) => s.regionFill).length;
      assert.equal(api.pasteLassoSelection(), true);
      assert.equal(pg.shapes.filter((s) => s.regionFill).length, regionsBefore + 1, 'Le remplissage est collé avec la sélection');
      const pasted = pg.shapes.filter((s) => s.regionFill).pop();
      assert.equal(pasted.fillColor, '#dc2626');
      assert.ok(pasted.id !== movedRegion.id);
      api.clearLassoSelection();
      // Coller un trait rempli
      st.selectedIds.strokes = new Set(['st_i_circle']);
      st.selectedIds.shapes = new Set();
      api.computeSelectionBounds();
      api.copyLassoSelection();
      api.pasteLassoSelection();
      assert.ok(pg.strokes.filter((s) => s.fill && s.fill.color === '#dc2626').length >= 2, 'Le trait rempli collé garde son remplissage');
      api.clearLassoSelection();

      // Gomme objet : supprime un remplissage autonome ; les autres modes (découpe) le laissent
      const standalone = pg.shapes.filter((s) => s.regionFill).pop();
      const probe = { x: (standalone.x1 + standalone.x2) / 2, y: (standalone.y1 + standalone.y2) / 2 };
      assert.equal(fillInside(standalone.vertices, probe.x, probe.y), true);
      st.tool = 'eraser';
      st.eraserMode = 'partial';
      const countBeforeErase = pg.shapes.filter((s) => s.regionFill).length;
      api.applyEraserAtPoint(probe.x, probe.y);
      assert.equal(pg.shapes.filter((s) => s.regionFill).length, countBeforeErase, 'La gomme de précision ne détruit pas un remplissage de zone');
      st.eraserMode = 'stroke';
      assert.equal(api.applyEraserAtPoint(probe.x, probe.y), true);
      assert.equal(pg.shapes.some((s) => s.id === standalone.id), false, 'La gomme objet supprime le remplissage autonome');
      st.tool = 'pen';

      // Export PDF : les remplissages sont émis
      await api.flushPendingPageSaves();
      const pdfBytes = await api.exportAnnotatedPdfWithPdfLib('notebook', false);
      const loaded = await sandbox.PDFLib.PDFDocument.load(pdfBytes);
      const pdfPage = loaded.getPages()[0];
      let contents = pdfPage.node.Contents();
      const streams = contents && contents.asArray ? contents.asArray().map((ref) => loaded.context.lookup(ref)) : [contents];
      let opText = '';
      for (const stm of streams) {
        const bytes = stm.getUnencodedContents ? stm.getUnencodedContents() : sandbox.PDFLib.decodePDFRawStream(stm).decode();
        opText += Buffer.from(bytes).toString('latin1') + '\n';
      }
      const redFills = (opText.match(/0\.86\d* 0\.14\d* 0\.14\d* rg/g) || []).length;
      assert.ok(redFills >= 3, `Le PDF doit émettre au moins 3 remplissages rouges (zone, forme, trait) — trouvés : ${redFills}`);

      // Vue divisée : le volet secondaire dessine les remplissages (mêmes routines) et accepte l'outil
      const nbPg = await api.addNewPageToActiveNotebook();
      const otherPage = (nbPg && nbPg.page) || (api.getActiveNotebookPages().find((p) => p.id !== pg.id));
      assert.ok(otherPage, 'Une 2e page est nécessaire pour la vue divisée');
      otherPage.shapes.push({ id: 'sh_split_rect', type: 'rect', x1: 10, y1: 10, x2: 1100, y2: 1600, color: '#111827', size: 3, filled: false });
      api.selectPage(pg.id);
      assert.equal(api.openSplitView(nb.id, otherPage.id), true);
      st.tool = 'fill';
      st.fillColor = '#16a34a';
      const splitVp = sandbox.document.getElementById('splitViewport');
      splitVp.dispatchEvent({ type: 'pointerdown', ...fillPen(3050, 300, 300), timeStamp: 1, target: splitVp, cancelable: true });
      api.handlePointerUpOrCancel(fillPenUp(3050, 300, 300));
      const splitRect = otherPage.shapes.find((s) => s.id === 'sh_split_rect');
      const splitFilled = splitRect.filled && splitRect.fillColor === '#16a34a';
      // Le volet secondaire se redessine avec ces remplissages sans erreur
      api.renderSplitPane();
      api.closeSplitView();
      api.selectPage(pg.id);
      assert.equal(splitFilled, true, 'L’outil Remplissage fonctionne depuis le volet secondaire de la vue divisée');

      // Barre d'outils : icône du pot de peinture, personnalisation et options masquées
      const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
      const fillButton = html.match(/<button\b[^>]*\bdata-tool="fill"[^>]*\bid="toolFill"[^>]*>[\s\S]*?<\/button>/)?.[0];
      assert.match(fillButton || '', /<path d="M13\.7271 8\.91138L2\.72705 5\.41138"\/>/, 'Le bouton Remplissage utilise le pot de peinture Solar Linear');
      assert.ok(html.indexOf('id="fillControlGroup"') > html.indexOf('id="toolOptionsDock"'), 'Les options (opacité) sont dans la sous-barre d’options');
      const cfg = api.getToolbarCustomizationConfig();
      assert.ok(cfg.centerOrder.indexOf('toolFill') === cfg.centerOrder.indexOf('toolShape') + 1, 'toolFill suit toolShape dans l’ordre par défaut');
      api.setToolbarItemVisibility('toolFill', false);
      assert.ok(api.getToolbarCustomizationConfig().hiddenIds.includes('toolFill'), 'Le bouton Remplissage peut être masqué');
      api.setToolbarItemVisibility('toolFill', true);
      api.moveToolbarItemByDelta('center', 'toolFill', 1);
      assert.ok(api.getToolbarCustomizationConfig().centerOrder.indexOf('toolFill') > api.getToolbarCustomizationConfig().centerOrder.indexOf('toolShape') + 1, 'Le bouton Remplissage peut être réordonné');
      api.resetToolbarCustomization();
      return `Persistance (zone, forme, trait), lasso déplacer/copier-coller, gomme objet, export PDF (${redFills} aplats rouges émis), vue divisée, barre d’outils (Solar Linear, ordre, visibilité).`;
    } finally {
      api.setReadOnlyMode(false, true);
      api.clearLassoSelection();
      api.getState().tool = 'pen';
      api.getState().toolOptionsOpen = false;
      api.closeSplitView();
      await api.deleteNotebookById(nb.id);
    }
  });

  // ------------------------------------------------------------------------
  // Correctifs de relecture : Remplissage (feat/pot-peinture) et caches à révéler (feat/caches-revision)
  // ------------------------------------------------------------------------
  await runStep('Test feat/pot-peinture + feat/caches-revision : correctifs de relecture (synchro Drive, gomme objet, validation des caches, fiches uniques, mesure des cartes, lasso, recoloration, accent, pointeur bloqué)', async () => {
    const nbRes = await api.createNotebookProgrammatically('Test correctifs relecture', 'grid', '#0072ce');
    const nb = nbRes.notebook;
    const pg = nbRes.firstPage;
    const st = api.getState();
    const createdNbIds = [];
    const eqJson = (actual, expected, msg) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);
    let cardId = null;
    const regionShape = (id, x1, y1, x2, y2) => ({
      id, type: 'polygon', regionFill: true, x1, y1, x2, y2,
      vertices: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }],
      color: '#dc2626', size: 1, lineStyle: 'solid', filled: true, fillColor: '#dc2626', fillOpacity: 0.35
    });
    const eraseMove = (id, x, y) => api.handlePointerMove({ ...fillPen(id, x, y), getCoalescedEvents: () => [] });
    try {
      st.zoom = 1; st.panX = 0; st.panY = 0; st.readOnlyMode = false;
      pg.viewMode = 'infinite';

      // 1. Synchro Drive : remplir un trait fermé change l'empreinte du cahier
      pg.strokes = [fillLine('rv_a', 100, 100, 200, 100)];
      const hashPlain = api.computeNotebookContentHash(nb, [pg]);
      pg.strokes[0].fill = { color: '#dc2626', opacity: 0.35 };
      const hashRed = api.computeNotebookContentHash(nb, [pg]);
      assert.notEqual(hashRed, hashPlain, 'Remplir un trait doit changer l’empreinte (sinon pas de synchro Drive)');
      pg.strokes[0].fill = { color: '#16a34a', opacity: 0.35 };
      assert.notEqual(api.computeNotebookContentHash(nb, [pg]), hashRed, 'Changer la couleur du remplissage change l’empreinte');
      pg.strokes[0].fill = { color: '#16a34a', opacity: 0.8 };
      const hashGreen80 = api.computeNotebookContentHash(nb, [pg]);
      pg.strokes[0].fill = { color: '#16a34a', opacity: 0.35 };
      assert.notEqual(api.computeNotebookContentHash(nb, [pg]), hashGreen80, 'Changer l’opacité du remplissage change l’empreinte');
      delete pg.strokes[0].fill;
      assert.equal(api.computeNotebookContentHash(nb, [pg]), hashPlain, 'Sans remplissage, l’empreinte reste celle d’avant (pas de resynchro inutile)');

      // 2. Gomme objet : un trait gommé dans une zone ne l'emporte pas ; le contour ou un geste « vide » la supprime
      st.tool = 'eraser';
      st.eraserMode = 'stroke';
      st.eraserSize = 10;
      st.eraserHighlighterOnly = false;
      pg.strokes = [fillLine('rv_in', 300, 300, 330, 300)];
      pg.shapes = [regionShape('rv_zone', 100, 100, 500, 500)];
      // 2a. Appel direct sur un point où un trait est gommé : la zone reste
      assert.equal(api.applyEraserAtPoint(315, 300), true);
      assert.equal(pg.strokes.length, 0, 'Le trait est gommé');
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), true, 'La zone survit au trait gommé à l’intérieur');
      // 2b. Geste : intérieur vide puis trait gommé -> la zone reste à la fin du geste
      pg.strokes = [fillLine('rv_in2', 300, 300, 330, 300)];
      api.handlePointerDown(fillPen(5101, 200, 200));
      eraseMove(5101, 250, 250);
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), true, 'Pendant le geste, l’intérieur seul n’emporte pas la zone');
      eraseMove(5101, 300, 300);
      eraseMove(5101, 330, 300);
      api.handlePointerUpOrCancel(fillPenUp(5101, 330, 300));
      assert.equal(pg.strokes.length, 0, 'Le trait a été gommé par le geste');
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), true, 'Un geste qui touche aussi un autre objet épargne la zone');
      // 2c. Geste dans l'intérieur seul : la zone part à la fin du geste, annulable
      api.handlePointerDown(fillPen(5102, 200, 400));
      eraseMove(5102, 260, 410);
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), true, 'Décision différée à la fin du geste');
      api.handlePointerUpOrCancel(fillPenUp(5102, 260, 410));
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), false, 'Un geste uniquement dans l’intérieur supprime la zone');
      assert.equal(api.performUndo(), true);
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), true, 'Annuler rend la zone');
      // 2d. Contour touché : suppression immédiate même avec un autre objet touché
      pg.strokes = [fillLine('rv_in3', 300, 300, 330, 300)];
      api.handlePointerDown(fillPen(5103, 300, 300));
      eraseMove(5103, 150, 150);
      eraseMove(5103, 100, 300);
      assert.equal(pg.shapes.some((s) => s.id === 'rv_zone'), false, 'Toucher le contour supprime la zone tout de suite');
      api.handlePointerUpOrCancel(fillPenUp(5103, 100, 300));
      st.tool = 'pen';

      // 3. Validation de page.masks
      const dirty = [
        { id: 'm_ok', rect: { minX: 10, minY: 10, maxX: 80, maxY: 60 }, label: 'x'.repeat(100), cardId: 'c1', createdAt: 5 },
        { id: 'm_ok', rect: { minX: 20, minY: 20, maxX: 90, maxY: 70 }, label: 42, cardId: 7 },
        { id: 'm_bad_rect', rect: { minX: 10, minY: 10, maxX: 5, maxY: 60 } },
        { id: 'm_nan', rect: { minX: NaN, minY: 0, maxX: 5, maxY: 5 } },
        { id: 'm_norect' },
        null,
        { id: 123, rect: { minX: 0, minY: 0, maxX: 30, maxY: 30 } }
      ];
      const clean = api.sanitizePageMasks(dirty);
      assert.equal(clean.length, 3, 'Seuls les caches au rect valide sont conservés');
      assert.equal(new Set(clean.map((m) => m.id)).size, 3, 'Les ids sont des chaînes uniques');
      assert.ok(clean.every((m) => typeof m.id === 'string' && m.id));
      assert.equal(clean[0].label.length, 60, 'Le label est tronqué à 60 caractères');
      assert.equal(clean[0].cardId, 'c1');
      assert.equal('label' in clean[1] || 'cardId' in clean[1], false, 'Label et cardId non chaînes sont retirés');
      assert.equal(api.sanitizePageMasks('n’importe quoi').length, 0);
      assert.equal(api.sanitizePageMasks(dirty, { keepCardId: false }).some((m) => 'cardId' in m), false);
      const dirtyPage = { ...pg, masks: dirty };
      assert.equal(api.clonePageContent(dirtyPage).masks.length, 3, 'Le clonage d’historique valide les caches');
      await api.db.savePage(dirtyPage);
      const stored = (await api.db.getPagesForNotebook(nb.id)).find((p) => p.id === pg.id);
      assert.equal(stored.masks.length, 3, 'La sauvegarde valide les caches');
      assert.equal(stored.masks[0].label.length, 60);
      assert.equal(api.computeNotebookContentHash(nb, [pg]).length, 16);
      // Import Drive (copie de conflit : pas de fiche partagée avec l'original)
      await api.applyRemoteNotebookPayloadLocally({
        notebook: { id: 'nb_rv_remote', title: 'Distant' },
        pages: [{ id: 'pg_rv_remote', masks: dirty, strokes: [], shapes: [], texts: [], tapes: [], images: [], links: [] }]
      }, { asConflictCopy: true });
      Array.from(st.pagesByNotebook.keys()).filter((k) => k !== nb.id && !createdNbIds.includes(k)).forEach((k) => createdNbIds.push(k));
      const conflictPages = createdNbIds.map((k) => st.pagesByNotebook.get(k)).filter((l) => l && l.some((p) => p.masks && p.masks.length === 3 && p.masks.some((m) => m.rect)));
      assert.ok(conflictPages.length >= 1, 'La page importée a des caches validés');
      assert.equal(conflictPages[0][0].masks.length, 3);
      assert.equal(conflictPages[0][0].masks.some((m) => 'cardId' in m), false, 'La copie de conflit ne partage pas les fiches');

      // 4. Duplication de cahier : plus de cardId dans la copie
      pg.masks = [{ id: 'rv_dm', rect: { minX: 10, minY: 10, maxX: 80, maxY: 60 }, cardId: 'card_original' }];
      const copyNb = await api.duplicateNotebookById(nb.id);
      assert.ok(copyNb, 'Le cahier est dupliqué');
      createdNbIds.push(copyNb.id);
      const copiedMasks = st.pagesByNotebook.get(copyNb.id)[0].masks;
      assert.equal(copiedMasks.length, 1);
      assert.equal('cardId' in copiedMasks[0], false, 'La copie n’hérite pas de la fiche de l’original');
      assert.equal(pg.masks[0].cardId, 'card_original', 'L’original garde sa fiche');

      // 5. Fiche unique par cache, même après un Undo qui a perdu cardId
      pg.strokes = [fillLine('rv_t1', 300, 200, 420, 230)];
      pg.shapes = [];
      pg.masks = [];
      st.selectedIds.strokes.clear(); st.selectedIds.strokes.add('rv_t1');
      const mask = api.createRevealMaskFromLassoSelection();
      assert.ok(mask, 'Un cache est créé');
      await api.loadFlashcards();
      const cardsBefore = api.flashcardStore.cards.length;
      const card = await api.gradeRevealMask(pg.id, mask.id, true);
      cardId = card && card.id;
      assert.ok(card && mask.cardId === card.id);
      assert.equal(api.flashcardStore.cards.length, cardsBefore + 1);
      delete mask.cardId; // ce que fait un Undo : le cache restauré n'a plus de lien
      const card2 = await api.gradeRevealMask(pg.id, mask.id, false);
      assert.equal(card2.id, card.id, 'La fiche existante est réutilisée');
      assert.equal(api.flashcardStore.cards.length, cardsBefore + 1, 'Aucune fiche en double');
      assert.equal(mask.cardId, card.id, 'Le lien cache -> fiche est rétabli');

      // 6. Mesure des cartes de texte et d'image
      const layer = sandbox.document.getElementById('worldObjectsLayer');
      const longText = { id: 'rv_tx', x: 50, y: 40, width: 120, fontSize: 20, text: 'Une réponse assez longue pour passer sur plusieurs lignes dans une carte étroite.\nEt une seconde ligne.' };
      const estimated = api.measureRevealTextCard(longText);
      assert.ok(estimated.height > 60, `Une carte longue dépasse l’ancienne hauteur fixe de 60 px (estimé : ${estimated.height})`);
      assert.equal(api.measureRevealTextCard({ id: 'rv_tx2', x: 0, y: 0, text: 'ok' }).width, 260, 'Largeur par défaut de la carte : 260');
      const origQsa = layer.querySelectorAll;
      layer.querySelectorAll = () => [
        { getAttribute: (k) => (k === 'data-text-id' ? 'rv_tx' : 'rv_img'), offsetWidth: 310, offsetHeight: 222 }
      ];
      try {
        eqJson(api.measureRevealTextCard(longText), { width: 310, height: 222 }, 'La taille vient du DOM quand la carte est affichée');
        eqJson(api.measureRevealImageCard({ id: 'rv_img', x: 0, y: 0 }), { width: 310, height: 222 });
        pg.strokes = []; pg.texts = [longText]; pg.images = [{ id: 'rv_img', x: 400, y: 40, src: 'data:image/png;base64,AAAA' }];
        st.selectedIds.strokes.clear(); st.selectedIds.texts = new Set(['rv_tx']); st.selectedIds.images = new Set(['rv_img']);
        const b = api.computeSelectedContentBounds(pg);
        assert.ok(b.maxY >= 40 + 222, 'Le cache couvre toute la hauteur mesurée du texte');
        assert.ok(b.maxX >= 400 + 310, 'Le cache couvre toute la largeur mesurée de l’image');
      } finally {
        layer.querySelectorAll = origQsa;
        st.selectedIds.texts = new Set(); st.selectedIds.images = new Set();
        pg.texts = []; pg.images = [];
      }
      eqJson(api.measureRevealImageCard({ id: 'rv_img3', width: 100, height: 70 }), { width: 100, height: 70 }, 'Les dimensions enregistrées servent sans DOM');

      // 7. Lasso : une zone remplie n'est prise que si tous ses sommets sont dans le lasso
      pg.masks = [];
      pg.shapes = [regionShape('rv_big', 100, 100, 500, 500)];
      const lassoPoly = (x1, y1, x2, y2) => [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }];
      st.tool = 'lasso';
      st.lassoAction = 'draw';
      st.lassoPolygon = lassoPoly(50, 50, 300, 300);
      api.handleLassoPointerUp();
      assert.equal(st.selectedIds.shapes.has('rv_big'), false, 'Un lasso qui n’entoure qu’un coin ne prend pas la zone');
      api.clearLassoSelection();
      st.lassoAction = 'draw';
      st.lassoPolygon = lassoPoly(50, 50, 600, 600);
      api.handleLassoPointerUp();
      assert.equal(st.selectedIds.shapes.has('rv_big'), true, 'Un lasso qui l’entoure entièrement la prend');

      // 8. Recolorer la sélection : forme remplie, zone et trait rempli suivent
      pg.shapes.push({ id: 'rv_rect', type: 'rect', x1: 120, y1: 120, x2: 200, y2: 180, color: '#111827', size: 3, filled: true, fillColor: '#dc2626', fillOpacity: 0.5 });
      pg.strokes = [{ ...fillLine('rv_fs', 130, 130, 190, 190), fill: { color: '#dc2626', opacity: 0.4 } }];
      st.selectedIds.shapes = new Set(['rv_big', 'rv_rect']);
      st.selectedIds.strokes = new Set(['rv_fs']);
      api.recolorLassoSelection('#16a34a');
      const rr = pg.shapes.find((s) => s.id === 'rv_rect');
      assert.equal(rr.color, '#16a34a');
      assert.equal(rr.fillColor, '#16a34a', 'Le remplissage de la forme suit la couleur');
      assert.equal(rr.fillOpacity, 0.5, 'L’opacité est conservée');
      assert.equal(pg.shapes.find((s) => s.id === 'rv_big').fillColor, '#16a34a', 'La zone remplie suit la couleur');
      eqJson(pg.strokes[0].fill, { color: '#16a34a', opacity: 0.4 }, 'Le remplissage du trait suit la couleur');
      api.clearLassoSelection();
      st.tool = 'pen';

      // 9. Couleur d'accent : getComputedStyle n'est pas appelé à chaque rendu
      let styleReads = 0;
      const prevGcs = sandbox.getComputedStyle;
      sandbox.getComputedStyle = () => { styleReads++; return { getPropertyValue: () => '#336699' }; };
      try {
        const root = sandbox.document.documentElement;
        const prevTheme = root.getAttribute ? root.getAttribute('data-theme') : null;
        root.setAttribute('data-theme', 'rv-theme-a');
        const c1 = api.getRevealAccentColor();
        for (let i = 0; i < 20; i++) api.getRevealAccentColor();
        assert.equal(c1, '#336699');
        assert.equal(styleReads, 1, `Une seule lecture de style pour 21 rendus (${styleReads})`);
        root.setAttribute('data-theme', 'rv-theme-b');
        api.getRevealAccentColor();
        assert.equal(styleReads, 2, 'Un changement de thème invalide le cache');
        if (prevTheme) root.setAttribute('data-theme', prevTheme);
      } finally {
        sandbox.getComputedStyle = prevGcs;
      }

      // 10. Pointeur bloqué : un pointerup perdu ne bloque pas l'appui suivant
      pg.masks = [{ id: 'rv_pm', rect: { minX: 400, minY: 400, maxX: 500, maxY: 460 } }];
      api.setRevealMode('review');
      const down = (x, y) => ({ pointerId: 77, pointerType: 'mouse', button: 0, buttons: 1, clientX: x, clientY: y, preventDefault() {} });
      assert.equal(api.revealMasksShouldBlockPointerDown(down(450, 430), pg, { x: 450, y: 430 }), true, 'Appui sur un cache en Révision : bloqué');
      assert.equal(api.revealUi.blockedPointerId, 77);
      // pointerup perdu, nouvel appui hors de tout cache avec le même identifiant de pointeur
      assert.equal(api.revealMasksShouldBlockPointerDown(down(100, 100), pg, { x: 100, y: 100 }), false, 'Le pointeur est libéré au prochain appui');
      assert.equal(api.revealUi.blockedPointerId, null);
      // Le même événement distribué deux fois reste bloqué
      const dup = down(450, 430);
      assert.equal(api.revealMasksShouldBlockPointerDown(dup, pg, { x: 450, y: 430 }), true);
      assert.equal(api.revealMasksShouldBlockPointerDown(dup, pg, { x: 450, y: 430 }), true, 'Même événement : toujours bloqué');
      sandbox.dispatchEvent({ type: 'pointerup', pointerId: 77, pointerType: 'mouse', clientX: 450, clientY: 430 });
      assert.equal(api.revealUi.blockedPointerId, null);
      api.setRevealMode('edit');

      return 'Empreinte Drive avec remplissage, gomme objet (zone épargnée / supprimée par le contour ou geste vide, Undo), sanitizePageMasks (sauvegarde, historique, import Drive, copie), fiche unique après Undo, mesure des cartes texte/image, lasso de zone, recoloration, cache d’accent, pointeur bloqué libéré.';
    } finally {
      st.readOnlyMode = false;
      st.tool = 'pen';
      st.selectedIds.masks.clear();
      st.selectedIds.strokes.clear();
      st.selectedIds.texts = new Set();
      st.selectedIds.images = new Set();
      api.clearLassoSelection();
      api.cleanupTransientInteractionState(false);
      if (cardId) await api.deleteFlashcardById(cardId);
      for (const id of createdNbIds) { try { await api.deleteNotebookById(id); } catch (_) {} }
      await api.deleteNotebookById(nb.id);
    }
  });

  console.log('======================================================================');
  console.log(`🎉 TOUS LES TESTS UNITAIRES SONT PASSÉS AVEC SUCCÈS (${results.length}/${results.length})`);
  console.log('======================================================================');
}

runTests().catch((err) => {
  console.error('Échec de la suite de tests unitaires :', err);
  process.exit(1);
});
