const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { repoRoot } = require('../helpers/app-vm');

const i18nDir = path.join(repoRoot, 'Public/js/i18n');

// Runs core.js (and the page language's locale file) as the given page
// language, with a minimal fake document, and returns its t() function.
function loadI18n(lang = 'en') {
  const context = {
    window: {},
    document: {
      documentElement: {
        getAttribute: () => lang
      },
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({}),
      head: {
        appendChild() {}
      }
    },
    localStorage: {
      getItem: () => null,
      setItem() {}
    },
    console
  };
  context.window.window = context.window;
  vm.createContext(context);

  const files = [path.join(i18nDir, 'core.js')];
  if (lang !== 'en') files.push(path.join(i18nDir, 'locales', `${lang}.js`));
  for (const file of files) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return context.t;
}

test('a value that ends in a period absorbs the sentence period after it', () => {
  const tEl = loadI18n('el');
  assert.equal(tEl('output.moduleSize', { size: '1,52 χλστ.' }), 'Κάθε μονάδα έχει μέγεθος 1,52 χλστ.');
  assert.equal(tEl('output.widthInvalid', { min: '10 χλστ.', max: '2.000 χλστ.' }),
    'Εισαγάγετε πλάτος από 10 χλστ. έως 2.000 χλστ.');

  const tPt = loadI18n('pt');
  assert.equal(tPt('output.moduleSize', { size: '0,06 pol.' }), 'Cada módulo tem 0,06 pol.');
  assert.equal(tPt('output.moduleSize', { size: '1,5 mm' }), 'Cada módulo tem 1,5 mm.');
});

test('variables keep their text and the template keeps its other periods', () => {
  const t = loadI18n('en');
  assert.equal(t('output.moduleSize', { size: '0.06 in' }), 'Each module is 0.06 in.');
  assert.equal(t('output.moduleSize', { size: 0 }), 'Each module is 0.');
  assert.equal(t('warnings.printTooSmall', { size: '0.3 mm.' }),
    'At this print size each module is only 0.3 mm. Print it larger so phones can read it.');
  assert.equal(t('capacity.version', { version: 3, modules: 29 }), 'Version 3 · 29 × 29 modules');
});

test('counted strings use the singular variant for exactly one', () => {
  const t = loadI18n('en');
  assert.equal(t('units.modules', { count: '1' }), '1 module');
  assert.equal(t('units.modules', { count: 1 }), '1 module');
  assert.equal(t('units.modules', { count: '0' }), '0 modules');
  assert.equal(t('units.modules', { count: '0.25' }), '0.25 modules');
  assert.equal(t('units.modules', { count: '4' }), '4 modules');
  // Keys without a singular variant are unchanged.
  assert.equal(t('batch.rowsFound', { count: 1 }), 'Rows found: 1');

  const tDe = loadI18n('de');
  assert.equal(tDe('units.modules', { count: '1' }), '1 Modul');
  assert.equal(tDe('units.modules', { count: '0,5' }), '0,5 Module');

  const tFi = loadI18n('fi');
  assert.equal(tFi('units.modules', { count: '1' }), '1 moduuli');
  assert.equal(tFi('units.modules', { count: '4' }), '4 moduulia');
});

test('translatePage skips redundant DOM writes when pre-rendered text already matches', () => {
  let textWrites = 0;
  let attrWrites = 0;
  const makeNode = (attrName, attrVal, initialText, extraAttrs = {}) => ({
    _text: initialText,
    _attrs: { [attrName]: attrVal, ...extraAttrs },
    get textContent() { return this._text; },
    set textContent(v) { textWrites += 1; this._text = v; },
    getAttribute(k) { return this._attrs[k] ?? null; },
    setAttribute(k, v) { attrWrites += 1; this._attrs[k] = String(v); }
  });

  const matchingText = makeNode('data-i18n', 'actions.download', 'Download');
  const staleText = makeNode('data-i18n', 'actions.reset', 'Old reset');
  const matchingPlaceholder = makeNode('data-i18n-placeholder', 'placeholders.url', '', {
    placeholder: 'e.g., https://www.example.com'
  });

  const context = {
    window: {},
    document: {
      documentElement: { getAttribute: () => 'en' },
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll(selector) {
        if (selector === '[data-i18n]') return [matchingText, staleText];
        if (selector === '[data-i18n-placeholder]') return [matchingPlaceholder];
        return [];
      },
      createElement: () => ({}),
      head: { appendChild() {} }
    },
    localStorage: { getItem: () => null, setItem() {} },
    console
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(i18nDir, 'core.js'), 'utf8'), context);

  context.translatePage();
  assert.equal(textWrites, 1);
  assert.equal(staleText.textContent, 'Reset design');
  assert.equal(attrWrites, 0);
});

test('deferred startup in interactive readyState waits for DOMContentLoaded without injecting a duplicate locale script', async () => {
  const appendedScripts = [];
  const domReadyListeners = [];
  const context = {
    window: {},
    document: {
      readyState: 'interactive',
      documentElement: { getAttribute: () => 'fi' },
      addEventListener(type, fn) {
        if (type === 'DOMContentLoaded') domReadyListeners.push(fn);
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({}),
      head: {
        appendChild(node) {
          appendedScripts.push(node);
        }
      }
    },
    localStorage: { getItem: () => null, setItem() {} },
    console
  };
  context.window.window = context.window;
  vm.createContext(context);

  // Simulate <script defer> execution order: core.js first, then locales/fi.js, then DOMContentLoaded.
  vm.runInContext(fs.readFileSync(path.join(i18nDir, 'core.js'), 'utf8'), context);
  assert.equal(appendedScripts.length, 0);
  assert.equal(domReadyListeners.length, 1);

  vm.runInContext(fs.readFileSync(path.join(i18nDir, 'locales/fi.js'), 'utf8'), context);
  await domReadyListeners[0]();

  assert.equal(appendedScripts.length, 0);
  assert.equal(context.t('actions.download'), 'Lataa');
});
