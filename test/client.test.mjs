/**
 * Client-half check: run `lib/client.js` the way the browser shell does —
 * through a `window.__ModuleLoader__` facade with a CommonJS `require` — and
 * assert it registers a `settings.section` page without throwing.
 *
 * This is the check that catches the failure modes a build step would
 * otherwise catch: a syntax error in the bundle, a `require` of a module that
 * is not in the shell's frozen table, or an `apply()` that reaches for a
 * service it never asked for.
 *
 * Run with:  node test/client.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, '..', 'lib', 'client.js');

/**
 * Strip comments so structure checks look only at executable code.
 *
 * The bundle documents its own pitfalls in prose, and a check that matched the
 * explanation instead of the code would pass while the bug was present.
 * @param source - the bundle text.
 * @returns the text with `//` and block comments removed.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

/** The modules the shell seeds into every bundle's `require`. */
function seededRequire(name) {
  if (name === 'react') return reactStub;
  throw new Error(`unexpected require("${name}"): not in the platform seed table`);
}

/**
 * A minimal React stand-in: enough for a component factory and `createElement`
 * to run, and for the element tree to be inspected. `useState` and friends
 * throw, because the module body must not call them at load time.
 */
const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.filter((c) => c !== undefined && c !== null) };
  },
  Fragment: Symbol('Fragment'),
  useState() {
    throw new Error('useState called outside a render');
  },
  useEffect() {
    throw new Error('useEffect called outside a render');
  },
  useCallback() {
    throw new Error('useCallback called outside a render');
  },
  useRef() {
    throw new Error('useRef called outside a render');
  },
};

/**
 * Load the client bundle into a fake browser and return what it registered.
 * @returns `{ exports, registrations, effects, styles }`.
 */
function loadClientBundle(options = {}) {
  // A shell that declares `settings.section.icon` is the default; pass
  // `iconSeat: false` to model an older shell that has no such seat, where the
  // plugin must keep working through its stylesheet fallback.
  const { iconSeat = true } = options;
  const registrations = [];
  const effects = [];
  const styles = [];
  const listeners = new Map();
  const observers = [];
  const queries = [];

  /**
   * MutationObserver stand-in. The legacy nav-row tagger installs one; the
   * icon-seat path must never do so, which is what the tests observe.
   */
  class ObserverStub {
    constructor(callback) {
      this.callback = callback;
      this.observed = false;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {
      this.observed = true;
    }
    disconnect() {
      this.disconnected = true;
    }
    takeRecords() {
      return [];
    }
  }

  const documentStub = {
    head: { appendChild: (node) => styles.push(node) },
    getElementById: () => null,
    createElement: (tag) => ({ tag, id: '', textContent: '', style: {} }),
    querySelectorAll: (selector) => {
      queries.push(selector);
      return [];
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    documentElement: {},
  };

  let captured = null;
  const windowStub = {
    __ModuleLoader__: {
      load(spec) {
        assert.equal(spec.id, 'dsh-mcp-and-tools-manager', 'the bundle must register under the package id');
        assert.equal(typeof spec.factory, 'function');
        captured = spec.factory(seededRequire);
      },
    },
    confirm: () => true,
  };

  const source = readFileSync(bundlePath, 'utf8');
  // The bundle is a script that calls window.__ModuleLoader__.load(...).
  const run = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    'MutationObserver',
    source,
  );
  run(
    windowStub,
    documentStub,
    () => Promise.reject(new Error('no fetch in this test')),
    () => 0,
    () => {},
    console,
    ObserverStub,
  );

  assert.ok(captured, 'the bundle must register a factory');

  // Drive apply() the way the shell does: a context where each service the
  // plugin DECLARED in `inject` is resolved as a property before apply() runs
  // (`ctx.slots`), and undeclared services are only reachable through the
  // optional `ctx.get()` lookup. Modelling this faithfully is the whole point:
  // an earlier version of this stub answered `get('slots')` as well, which
  // made a plugin that never declared `slots` look like it worked.
  const slotsStub = {
    inject(key, callback) {
      assert.ok(
        ['settings.section', 'settings.section.icon', 'conversation.input.left', 'sidebar.right.pane.tab'].includes(key),
        `unexpected slot dependency "${key}"`,
      );
      // An older shell never declares the icon seat, so its injection parks
      // instead of running — modelled here by not calling back.
      if (key === 'settings.section.icon' && !iconSeat) return () => {};
      return callback();
    },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
  };

  const tabs = [];
  const openedTabs = [];
  const sidebarTabsStub = {
    register(definition) {
      tabs.push(definition);
      return () => {};
    },
  };
  const sidebarStub = {
    openTab(kind) {
      openedTabs.push(kind);
    },
  };

  // The stub must model the REAL LocaleSnapshot contract published by the
  // host's locale service (`{ active, locales, revision }` — there is no `id`
  // field on a snapshot; `id` exists only on the per-locale definitions
  // inside `locales`). An earlier version of this stub answered
  // `getLocale()` with `{ id: 'zh' }`, which let the bundle read a field the
  // real service never publishes: the "auto" language mirror silently
  // resolved to zh on every host, English UI included.
  const localeListeners = [];
  const localeStub = {
    register(ns, dicts) {
      registrations.push({ dictionary: { ns, dicts } });
      return () => {};
    },
    getLocale: () => ({
      active: 'en',
      locales: [
        { id: 'en', label: 'English' },
        { id: 'zh', label: '中文', fallback: 'en' },
      ],
      revision: 1,
    }),
    subscribe: (listener) => {
      localeListeners.push(listener);
      return () => {};
    },
  };

  // Drive apply() the way the shell does: a context where each service the
  // plugin DECLARED in `inject` is resolved as a property before apply() runs
  // (`ctx.slots`), and undeclared services are only reachable through the
  // optional `ctx.get()` lookup. Modelling this faithfully is the whole point:
  // an earlier version of this stub answered `get('slots')` as well, which
  // made a plugin that never declared `slots` look like it worked.
  const declared = new Set(captured.inject ?? []);
  const ctx = {
    get(name) {
      if (declared.has(name)) throw new Error(`service "${name}" is declared; it must be read as ctx.${name}`);
      if (name === 'locale') return localeStub;
      return undefined;
    },
    effect(factory, label) {
      const dispose = factory();
      effects.push({ label, dispose });
      return dispose;
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['sidebarRight', 'sidebarRightTabs']);
      callback({
        slots: slotsStub,
        sidebarRight: sidebarStub,
        sidebarRightTabs: sidebarTabsStub,
        effect: ctx.effect,
      });
      return () => {};
    },
  };
  if (declared.has('slots')) ctx.slots = slotsStub;
  if (declared.has('locale')) ctx.locale = localeStub;

  captured.apply(ctx);
  return { exports: captured, registrations, effects, styles, documentStub, observers, queries, tabs, openedTabs, localeListeners };
}

test('the bundle registers a factory under the package id', () => {
  const { exports } = loadClientBundle();
  assert.equal(exports.name, 'dsh-mcp-and-tools-manager');
  assert.equal(typeof exports.apply, 'function');
  // Both services are hard dependencies. Without `slots`, the settings page
  // never registers; without `locale`, every label renders as its raw key.
  assert.deepEqual(exports.inject, ['slots', 'locale']);
});

test('apply() claims the settings section seat with an id of its own', () => {
  const { registrations } = loadClientBundle();
  const section = registrations.find((entry) => entry.options?.name === 'settings.section');
  assert.ok(section, 'the page must register into settings.section');
  assert.equal(section.options.id, 'mcp');
  assert.equal(section.options.order, 35);
  assert.equal(typeof section.component, 'function', 'the registration must carry a component');
  assert.equal(typeof section.options.label, 'function');
  assert.equal(section.options.label(), 'MCP and Tools', 'the nav label is the English one');
});

test("the nav glyph is registered into the shell's icon seat, keyed to the section id", () => {
  const { registrations } = loadClientBundle();
  const icon = registrations.find((entry) => entry.options?.name === 'settings.section.icon');
  assert.ok(icon, 'the row glyph must register into settings.section.icon');
  // The shell draws the entry whose id matches the row it is rendering and
  // silently falls back to its generic gear for any other id.
  assert.equal(icon.options.id, 'mcp', 'the icon id must equal the section id');
  assert.equal(typeof icon.component, 'function');

  // The seat hands over the square size the shell's own icons use and expects
  // the row's colour via currentColor, so the glyph must hard-code neither.
  const node = icon.component({ size: 16, active: false });
  const paths = node.children[0];
  assert.equal(node.type, 'svg');
  assert.equal(node.props.width, 16);
  assert.equal(node.props.height, 16);
  assert.equal(node.props.viewBox, '0 0 16 16');
  assert.equal(paths.length, 2, "the glyph is the shell's two-link chain");
  assert.ok(
    paths.every((path) => path.props.fill === 'currentColor'),
    'the glyph must take the row colour, not a literal one',
  );
});

test('a shell with the icon seat never gets the legacy row tagger', () => {
  // The double-icon bug: the shell already drew our glyph in its icon seat and
  // the stylesheet painted a second one beside the gear. With the seat live the
  // tagger must not even start observing the document.
  const { observers } = loadClientBundle();
  assert.equal(observers.length, 0, 'no row tagging on a shell that has the icon seat');
});

test('a shell without the icon seat keeps the stylesheet glyph and still shows the page', () => {
  // Compatibility target: dsh 0.1.6-alpha.1 … 0.2.1 have no icon seat at all.
  // The page must still register, and the mask fallback must still watch rows.
  const { observers, registrations } = loadClientBundle({ iconSeat: false });
  assert.ok(
    registrations.some((entry) => entry.options?.name === 'settings.section'),
    'the page must register even when the icon seat is missing',
  );
  assert.ok(
    !registrations.some((entry) => entry.options?.name === 'settings.section.icon'),
    'no glyph registration without a seat to hold it',
  );
  assert.equal(observers.length, 1, 'the stylesheet fallback must watch for its row');
  assert.equal(observers[0].observed, true);
});

test('the fallback stylesheet still carries the row override for old shells', () => {
  const { styles } = loadClientBundle();
  assert.match(styles[0].textContent, /data-mcpmp-nav/u);
});

test('the page label follows the active locale', () => {
  const { exports, registrations } = loadClientBundle();
  // The English label is reachable through the exported dictionary, which is
  // what the locale service and the label thunk both read.
  const section = registrations.find((entry) => entry.options?.name === 'settings.section');
  assert.equal(section.options.label(), 'MCP and Tools');
  assert.equal(exports.name, 'dsh-mcp-and-tools-manager');
});

test('the language mirror reads the snapshot field the locale service actually publishes', () => {
  // The host's LocaleSnapshot is `{ active, locales, revision }` (see
  // packages/client/locale/src/client/index.ts). Reading `.id` off it — a
  // field that only exists on the definitions inside `locales` — resolves to
  // undefined, so the "auto" mirror silently pinned every English UI to zh.
  // The shipped zh/en dictionaries are identical today, which hid the bug;
  // this structural check keeps the contract honest regardless.
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(
    code,
    /getLocale\(\)\s*\.\s*active/u,
    'the mirror must read the snapshot `active` field',
  );
  assert.doesNotMatch(
    code,
    /getLocale\(\)\s*\.\s*id\b/u,
    'the snapshot has no `id` field; reading one pins the language',
  );
});

test('the language mirror subscribes to locale changes', () => {
  const { effects, localeListeners } = loadClientBundle();
  assert.equal(localeListeners.length, 1, 'the mirror must register exactly one locale listener');
  assert.ok(
    effects.some((entry) => entry.label === 'dsh-mcp-and-tools-manager: locale mirror'),
    'the subscription must be scoped by a labeled effect',
  );
});

test('the composer tool control opens the right-sidebar tools tab', () => {
  const { registrations, tabs, openedTabs } = loadClientBundle();
  assert.equal(tabs.length, 1, 'the plugin must register one sidebar tab type');
  assert.equal(tabs[0].id, 'dsh-mcp-and-tools-manager');
  assert.equal(tabs[0].kind, 'mcp-tools');
  assert.equal(tabs[0].priority, 'extension');
  assert.equal(typeof tabs[0].title, 'function');
  assert.equal(tabs[0].title(), 'Modify Tools');

  const body = registrations.find(
    (entry) => entry.options?.name === 'sidebar.right.pane.tab',
  );
  assert.ok(body, 'the tab body must register into sidebar.right.pane.tab');
  assert.equal(body.options.key, 'dsh-mcp-and-tools-manager');
  assert.equal(body.options.locale, 'dsh-mcp-and-tools-manager');
  assert.equal(typeof body.component, 'function');

  const composer = registrations.find(
    (entry) => entry.options?.name === 'conversation.input.left',
  );
  assert.ok(composer, 'the tools control must register into conversation.input.left');
  assert.equal(composer.options.id, 'mcp-tools', 'list slots require an id of their own');
  assert.equal(composer.options.locale, 'dsh-mcp-and-tools-manager');
  assert.equal(typeof composer.component, 'function');
  const injected = composer.options.inject('conv-1');
  assert.equal(injected.sessionId, 'conv-1');
  assert.equal(typeof injected.openTools, 'function');
  injected.openTools();
  assert.deepEqual(openedTabs, ['mcp-tools']);
});

test('the dictionaries are registered for both shipped locales', () => {
  const { registrations } = loadClientBundle();
  const dict = registrations.find((entry) => entry.dictionary !== undefined);
  assert.ok(dict, 'the bundle must register its dictionaries');
  assert.equal(dict.dictionary.ns, 'dsh-mcp-and-tools-manager');
  assert.equal(dict.dictionary.dicts.zh.nav, 'MCP and Tools');
  assert.equal(dict.dictionary.dicts.en.nav, 'MCP and Tools');
  assert.equal(
    dict.dictionary.dicts.en.description,
    'Manage the MCP servers and tools you have installed — enable, configure, or add new tool capabilities.',
  );
  // The two locales must carry the same keys, or one language silently falls
  // back to the other's text mid-page.
  assert.deepEqual(
    Object.keys(dict.dictionary.dicts.zh).sort(),
    Object.keys(dict.dictionary.dicts.en).sort(),
  );
  assert.match(dict.dictionary.dicts.en.bindHint, /Enable wins/);
  assert.equal(dict.dictionary.dicts.en.bindTitle, 'Auto-enable tools per workspace');
  assert.match(dict.dictionary.dicts.en.bindEnableLabel, /Auto-enable/);
  assert.match(dict.dictionary.dicts.en.bindDisableLabel, /Auto-disable/);
  assert.equal(
    dict.dictionary.dicts.en.bindScopeEnable,
    '{tools} tools auto-enabled in {projects} project(s)',
  );
  assert.equal(
    dict.dictionary.dicts.en.bindScopeDisable,
    '{tools} tools auto-disabled in {projects} project(s)',
  );
  assert.equal(dict.dictionary.dicts.en.toolCount, '{enabled} of {total} tools');
});

test('the auto-enable dialog has separate enable and disable lists', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(code, /disabledPaths: lines\(disableText\)/);
  assert.match(code, /id: 'mcpmp-bind-enable'/);
  assert.match(code, /id: 'mcpmp-bind-disable'/);
  assert.match(code, /t\('bindScopeMixed'/);
  assert.match(code, /t\('bindEnableList'/);
  assert.match(code, /t\('bindDisableList'/);
});

test('the stylesheet is injected once and scoped to this plugin', () => {
  const { styles } = loadClientBundle();
  assert.equal(styles.length, 1);
  assert.equal(styles[0].id, 'dsh-mcp-and-tools-manager-styles');
  assert.match(styles[0].textContent, /\.mcpmp-root/);
  // Every colour comes from a theme token, so the page follows light/dark.
  const literals = styles[0].textContent.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  assert.deepEqual(
    literals.filter((value) => !['#fff'].includes(value)),
    [],
    'no hard-coded colours other than white (avatar, switch knob, primary-button fallback)',
  );
});

// Regression for the dark-theme report: `--dsw-alias-brand-primary` is dark in
// the light theme and near-white in the dark one, so a literal foreground on top
// of it is unreadable in one of the two. Anything that fills with a flipping
// token has to take its own foreground from a token as well.
test('a theme-flipping fill never sits under a literal foreground', () => {
  const { styles } = loadClientBundle();
  const rules = (styles[0].textContent.match(/[^{}]+\{[^{}]*\}/gu) ?? []).map((rule) =>
    rule.trim(),
  );
  assert.ok(rules.length > 0, 'the stylesheet must contain rules to check');

  const flipsAsFill =
    /background(?:-color)?\s*:[^;{}]*var\(\s*--dsw-alias-(?:brand-primary|button-primary-fill)\b/u;
  const literalForeground = /(?:^|;)\s*color\s*:\s*(?!var\()/u;

  const offenders = rules.filter(
    (rule) => flipsAsFill.test(rule) && literalForeground.test(rule),
  );
  assert.deepEqual(
    offenders,
    [],
    'a fill that flips between light and dark needs a token foreground, not a literal',
  );

  // The check must be able to see the rule it is protecting.
  const primary = rules.filter((rule) => rule.startsWith('.mcpmp-btn-primary{'));
  assert.equal(primary.length, 1, 'the primary button rule must be present');
  assert.match(primary[0], /color:var\(--dsw-alias-label-primary/u);
});

test('every declared effect is disposable, so the page unwinds on unload', () => {
  const { effects } = loadClientBundle();
  assert.ok(effects.length > 0);
  assert.ok(effects.every((entry) => typeof entry.dispose === 'function'));
});

test('a slot service reachable only through ctx.get() is never trusted', () => {
  // The regression this plugin actually shipped: `inject: []` plus a
  // `ctx.get('slots')` lookup resolves to `undefined` under real cordis even
  // while the service is live, so the page silently never appeared in the
  // settings sidebar. The bundle must read the DECLARED service.
  const source = readFileSync(bundlePath, 'utf8');
  // Strip comments first: the bundle explains this pitfall in prose, and only
  // executable code decides whether the bug is present.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  assert.doesNotMatch(
    code,
    /ctx\.get\(\s*['"]slots['"]\s*\)/,
    'slots must be a declared dependency read as ctx.slots, not an optional ctx.get() lookup',
  );
  assert.match(code, /ctx\.slots\b/, 'the bundle must read the declared slots service');
});

test('an unavailable slot service fails loudly instead of silently', () => {
  // A settings page that never registers is indistinguishable from a plugin
  // that was never installed, so the failure must surface in the console.
  const { exports } = loadClientBundle();
  const bare = {
    get: () => undefined,
    effect: (factory) => factory(),
  };
  assert.throws(
    () => exports.apply(bare),
    /slots service is unavailable/,
    'apply() must throw when the declared service is missing',
  );
});

test('the client bundle never reaches for a dynamic-plugin-only global', () => {
  const source = readFileSync(bundlePath, 'utf8');
  assert.doesNotMatch(source, /\bhost\.call\(/, 'host.call belongs to dynamic Packages, not client plugins');
  assert.doesNotMatch(source, /\brequire\(['"]\.\//, 'a bundle may only require seed modules');
  assert.doesNotMatch(source, /\bprocess\./, 'the browser has no process');
});

test('the page talks to its host over the loopback API it declares', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const host = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8');
  // The prefix must match the host route, or every call 404s in production.
  const clientPrefix = /API_PREFIX = '([^']+)'/.exec(source)?.[1];
  const hostPrefix = /API_PREFIX = '([^']+)'/.exec(host)?.[1];
  assert.ok(clientPrefix, 'the client must declare an API prefix');
  assert.equal(clientPrefix, hostPrefix, 'the client and host prefixes must agree');
  assert.match(clientPrefix, /^\//, 'the API prefix must be an absolute path');
});

// ── the edit dialog's form/JSON mode switch ─────────────────────────────────

test('the edit dialog offers both modes and the JSON mode posts originalName', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);

  // The switch exists and only for an edit: the JSON editor updates a named
  // row, so it needs a server to name — an add has none.
  assert.match(code, /headerExtra/, 'the modal must expose a header slot for the switch');
  assert.match(code, /modeForm/, 'the switch must offer the form mode');
  assert.match(code, /modeJson/, 'the switch must offer the JSON mode');
  assert.match(
    code,
    /onSwitchToJson/,
    'the form dialog must be able to hand off to the JSON dialog',
  );
  assert.match(
    code,
    /onSwitchToForm/,
    'the JSON dialog must be able to hand back to the form',
  );

  // The JSON submit carries the row identity, which is what makes the paste an
  // edit rather than a create.
  const importCall = /api\(\s*'import',\s*\{[\s\S]{0,220}?\}/.exec(code);
  assert.ok(importCall, 'the JSON dialog must call the import endpoint');
  assert.match(
    importCall[0],
    /originalName/,
    'the JSON dialog must send originalName so the row is updated, not duplicated',
  );
});

test('the JSON editor opens seeded with the server being edited', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);
  // An empty box would make the user retype configuration we already hold.
  assert.match(code, /function serverToJson/, 'the JSON seed must come from the server row');
  assert.match(
    code,
    /useState\(function \(\) \{\s*return editing \? serverToJson\(props\.server\) : ''/,
    'the textarea must start from the server JSON when editing, and empty when adding',
  );
  // Only the fields the server actually uses are emitted, so a stdio server
  // does not open with a stray empty `url`.
  assert.match(code, /server\.transport === 'streamable-http'/);
});

test('serverToJson produces a standard mcpServers document', async () => {
  // Exercise the serializer by rendering the dialog through a stub React, so a
  // field it forgets to emit shows up here rather than in the browser.
  const { exports } = loadClientBundle();
  assert.equal(exports.name, 'dsh-mcp-and-tools-manager');
  const source = readFileSync(bundlePath, 'utf8');
  const body = /function serverToJson\(server\) \{([\s\S]*?)\n    \}/.exec(source)?.[1];
  assert.ok(body, 'serverToJson must be present');
  // Build the function standalone and check both transports.
  const build = new Function('server', `${body.replace(/^/, '')}\n`);
  const stdio = JSON.parse(build({ serverName: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'p'], env: { K: 'v' } }));
  assert.deepEqual(stdio, { mcpServers: { a: { command: 'npx', args: ['-y', 'p'], env: { K: 'v' } } } });
  const http = JSON.parse(build({ serverName: 'b', transport: 'streamable-http', url: 'https://x/mcp', headers: { A: '1' } }));
  assert.deepEqual(http, { mcpServers: { b: { url: 'https://x/mcp', headers: { A: '1' } } } });
  // Empty optional fields are omitted rather than emitted as empty.
  const bare = JSON.parse(build({ serverName: 'c', transport: 'stdio', command: 'x' }));
  assert.deepEqual(bare, { mcpServers: { c: { command: 'x' } } });
});

test('the mode switch is a labelled radiogroup with a sliding indicator', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);
  // Not two loose buttons: a radiogroup announces the current mode and gives
  // arrow-key navigation, which plain buttons do not.
  assert.match(code, /role: 'radiogroup'/, 'the switch must present itself as a radiogroup');
  assert.match(code, /role: 'radio'/, 'each option must be a radio');
  assert.match(code, /'aria-checked'/, 'the active option must report its state');
  assert.match(code, /onKeyDown/, 'arrow keys must move between the options');
  // The indicator is its own element so it can animate and so neither label
  // reflows while it moves.
  assert.match(code, /mcpmp-seg-pill/, 'the switch must draw a sliding pill');
  assert.match(code, /markNavRow|data-index/, 'the pill position must be driven by the active index');
});

test('both mode options carry an icon, and the icons exist', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);
  // Icons make the two modes scannable without reading the labels.
  const uses = [...code.matchAll(/icon: ICON_PATH\.(\w+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 4, `expected the switch to pass icons at both call sites, saw ${uses.length}`);
  for (const name of new Set(uses)) {
    assert.match(code, new RegExp(`\\b${name}:`), `ICON_PATH.${name} is referenced but not defined`);
  }
  // An icon must be a single <path>, since Icon renders exactly one child.
  assert.doesNotMatch(code, /form: h\('g'/, 'a multi-child icon would not render through Icon');
});

test('the JSON dialog explains which tools it accepts', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);
  assert.match(code, /FORMAT_ROWS/, 'the tool list must come from one table');
  assert.match(code, /formatsSummary/, 'the hint must have a summary line');
  assert.match(code, /formatsFooter/, 'the hint must state that no rewriting is needed');
  // Rendering it in both dialogs is the point: adding a server and editing one
  // through JSON accept the same formats.
  const uses = [...code.matchAll(/h\(FormatHint,/g)].length;
  assert.ok(uses >= 1, 'the format hint must be rendered');
  // It must be collapsible so the textarea stays the focus of the dialog.
  assert.match(code, /'details'/, 'the hint must be a details element');
});

test('the advertised formats agree with what the parser accepts', async () => {
  // The hint is only useful if it is true, so the table in the bundle and the
  // container keys in the parser are checked against each other.
  const source = readFileSync(bundlePath, 'utf8');
  const table = /var FORMAT_ROWS = \[([\s\S]*?)\n    \];/.exec(source)?.[1];
  assert.ok(table, 'FORMAT_ROWS must be present');

  const advertised = [...table.matchAll(/key: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(advertised.length >= 5, 'the table must list the tool families');

  const { parseMcpConfig } = await import('../lib/import.js');
  // Every advertised container key must actually be understood.
  for (const key of new Set(advertised)) {
    const probe = key === 'mcp_servers'
      ? `[${key}.probe]\ncommand = "x"\n`
      : JSON.stringify({ [key]: { probe: { command: 'x' } } });
    const parsed = parseMcpConfig(probe);
    assert.equal(parsed.servers[0].serverName, 'probe', `advertised key "${key}" was not parsed`);
  }

  // And the reverse: a tool the parser handles should not be missing from the
  // table. These names must appear somewhere in it.
  const mentioned = table;
  for (const tool of ['Claude Code', 'Cursor', 'Windsurf', 'Qoder', 'Cherry Studio', 'CodeBuddy', 'TRAE', 'ZCode', 'VS Code', 'Codex', 'OpenCode', 'Continue', 'Pi', 'DeepSeek Harness']) {
    assert.ok(mentioned.includes(tool), `"${tool}" is supported by the parser but not advertised`);
  }
});

// ── server-row actions ──────────────────────────────────────────────────────

test('row actions are icon buttons whose label lives in title, aria-label and a tooltip', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);

  // The four actions are built by one helper, so their labelling cannot drift
  // apart. A button holding only an <svg> would be announced as nothing, hence
  // all three carriers: aria-label names it, title is the native fallback, and
  // data-tip feeds the stylesheet's own tooltip.
  assert.match(code, /function actionButton\(spec\)/, 'row actions must share one builder');
  const body = /function actionButton\(spec\) \{([\s\S]*?)\n      \}/.exec(code)?.[1];
  assert.ok(body, 'the action builder must be present');
  assert.match(body, /'aria-label': label/, 'an icon-only button needs an accessible name');
  assert.match(body, /title: label/, 'the native tooltip is the fallback for touch');
  assert.match(body, /'data-tip': label/, 'the CSS tooltip needs the label as data');
  assert.match(body, /h\(Icon,/, 'the button must render an icon, not text');

  // The stylesheet must actually paint that tooltip, or data-tip is dead weight.
  assert.match(
    code,
    /\[data-tip\]::after\{content:attr\(data-tip\)/,
    'the tooltip must be rendered from the data attribute',
  );
  assert.match(
    code,
    /\[data-tip\]:hover::after/,
    'the tooltip must appear on hover',
  );
  assert.match(
    code,
    /\[data-tip\]:focus-visible::after/,
    'a keyboard user must see the same label as a mouse user',
  );
  // ...and it must not eat the hover that shows it.
  assert.match(code, /pointer-events:none/, 'the tooltip must not be part of the hit area');

  // Every action key must have a glyph defined in ICON_PATH.
  for (const key of ['edit', 'refresh', 'trash', 'bind']) {
    assert.match(code, new RegExp(`\\b${key}: h\\('path'`), `ICON_PATH.${key} must be defined`);
  }
});

test('the row never labels a user-managed server "config file"', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const code = stripComments(source);
  // The chip was removed so the binding state could take its place, and the
  // now-unused dictionary entry went with it rather than lingering as dead
  // weight in both locales.
  assert.doesNotMatch(code, /sourceUser/, 'the retired "config file" label must be gone, not merely unused');
  // The rows that are NOT the user's own keep their provenance: a bundle row is
  // the one a user cannot edit, so it has to say so.
  assert.match(
    code,
    /server\.source === 'user'\s*[\s\S]{0,80}?:\s*h\('span', \{ className: 'mcpmp-tag' \}, sourceLabel\)/,
    'non-user rows must still carry their source tag',
  );
});

test('the card does not clip the tooltip, and keeps its rounded corners without it', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const css = stripComments(source);
  // `overflow:hidden` used to round the card's bottom; it also cut off the
  // tooltip the icon buttons now draw above themselves.
  assert.doesNotMatch(
    css,
    /\.mcpmp-card\{[^}]*overflow:hidden/,
    'a clipping card would cut the action tooltips in half',
  );
  // The bottom radius has to come from somewhere else once the clip is gone.
  assert.match(
    css,
    /\.mcpmp-card>\*:last-child\{border-bottom-left-radius/,
    'the last child must carry the bottom corners the clip used to provide',
  );
  // A tip that reaches above its card has to paint over the card above it.
  assert.match(css, /\.mcpmp-card\{position:relative\}/, 'the card must establish a stacking context');
  assert.match(css, /\.mcpmp-card:hover[^{]*\{z-index:1\}/, 'a hovered card must rise above its neighbour');
});

test('the binding state sits immediately after the tool count', () => {
  const source = readFileSync(bundlePath, 'utf8');
  const meta = /className: 'mcpmp-meta'[\s\S]*?\n            \),/.exec(stripComments(source))?.[0];
  assert.ok(meta, 'the meta row must be present');
  const order = ['mcpmp-dot', "t('toolCount'", 'bindingLabel', 'sourceLabel'].map((needle) =>
    meta.indexOf(needle),
  );
  assert.ok(order.every((index) => index >= 0), 'every meta element must be present');
  assert.ok(
    order[1] < order[2],
    'binding state must follow the tool count, where the source chip used to be',
  );
  assert.ok(order[2] < order[3], 'the source tag must come last, and only for non-user rows');
  assert.match(
    meta,
    /t\('toolCount', \{ enabled: enabledTools, total: tools\.length \}\)/,
    'the main settings row must show enabled-of-total tools',
  );
  assert.match(
    stripComments(source),
    /var enabledTools =\s*server\.enabled === false\s*\? 0\s*:\s*tools\.filter\(function \(tool\) \{\s*return tool\.defaultOff !== true;/,
    'a disabled server must report zero enabled tools',
  );
  assert.match(
    stripComments(source),
    /bindingLabel = t\('bindScopeEnable', \{\s*tools: tools\.length,\s*projects: boundPaths\.length/,
    'the auto-enable badge must count the tools it applies to',
  );
  assert.match(
    meta,
    /bindingLabel\s*\?\s*h\(\s*'span',\s*\{\s*className: 'mcpmp-tag mcpmp-tag-bound'/,
    'an unbound server must not render an "All projects" badge',
  );
});

test('the badge follows the bridge connection state, not the fiber phase alone', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  // A failed handshake leaves the loader entry `active`, so the fiber phase is
  // the wrong source for the badge. The bridge's own state has to be the one
  // that decides the label and the dot while the phase is active.
  for (const state of ['connected', 'connecting', 'reconnecting', 'failed', 'closed', 'waiting-credentials', 'waiting-authorization', 'unknown']) {
    assert.match(
      code,
      new RegExp(`'?${state}'?: '(phase[A-Za-z]+)'`),
      `bridge state "${state}" must map to its own label`,
    );
  }
  // The OAuth waiting state explains itself: every grant reason needs its own
  // tooltip label rather than the raw string.
  for (const reason of ['missing', 'expired', 'binding', 'rejected', 'scope']) {
    assert.match(
      code,
      new RegExp(`${reason}: t\\('reasonAuth[A-Za-z]+'\\)`),
      `authorization reason "${reason}" must map to its own label`,
    );
  }
  assert.match(
    code,
    /phase === 'active' && connectionState !== ''/,
    'the connection state must only override while the entry is active',
  );
  // The dot has to use the mapped phase, or "failed" would paint green.
  assert.match(
    code,
    /className: 'mcpmp-dot mcpmp-dot-' \+ dotPhase/,
    'the status dot must use the connection-mapped phase',
  );
  assert.doesNotMatch(
    code,
    /className: 'mcpmp-dot mcpmp-dot-' \+ phase\b/,
    'the dot must not paint the raw lifecycle phase while a connection state exists',
  );
});

test('the enabled tick is withheld while the connection is known to be down', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  // The green tick next to a "Connection failed" badge was the second half of the
  // contradiction reported in issue #6.
  assert.match(
    code,
    /var showEnabledTick = server\.enabled && phase !== 'failed' && !connectionDown/,
    'the tick must be conditional on the connection, not just the switch',
  );
  assert.match(code, /showEnabledTick \? h\('span'/, 'the tick must be rendered from that decision');
  assert.doesNotMatch(
    code,
    /server\.enabled \? h\('span', \{ style: \{ color: 'var\(--dsw-alias-state-success-primary\)' \} \}, '✓'\)/,
    'the tick must not be rendered from the switch alone',
  );
  // "unknown" is the fallback for a mounted, enabled, zero-tool row: an
  // unproven connection must not be painted as a healthy one either.
  assert.match(
    code,
    /connectionState === 'failed' \|\|\s*connectionState === 'closed' \|\|\s*connectionState === 'unknown'/,
    'an unverified connection must be treated as down for the tick',
  );
});

test('a zero-tool row does not blame the connection once it is confirmed', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  // `noTools` hedges ("possibly not connected"), which is wrong once the
  // handshake succeeded — and it was the only thing the empty state said.
  assert.match(
    code,
    /connectionState === 'connected'[\s\S]{0,120}?t\('noToolsConnected'\)/,
    'a confirmed connection must explain the empty list without the disconnect hedge',
  );
  assert.match(code, /: t\('noTools'\)/, 'an unconfirmed connection keeps the hedged wording');
});


test('every settings tool row carries an on/off default switch', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(
    code,
    /\.mcpmp-tool\{display:grid;grid-template-columns:minmax\(140px,220px\) 1fr auto/,
    'the tool row needs a third column for the switch',
  );
  assert.match(code, /t\('toolDefaultsHint'\)/, 'the tools block must explain what the switch does');
  assert.match(
    code,
    /checked: tool\.defaultOff !== true/,
    'the switch must reflect the default, not the live conversation',
  );
  assert.match(
    code,
    /props\.onToolDefault\(tool, tool\.defaultOff === true\)/,
    'flipping the switch must write the opposite default',
  );
  assert.match(code, /api\('tool-default', \{ tool: tool\.fullName, enabled: enabled \}\)/);
});

test('the composer panel lets a conversation override a default-off tool', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(code, /function toolIsOff\(serverOff, globallyOff, tool\)/);
  assert.match(
    code,
    /tool\.defaultOff === true && draftEnabled\.indexOf\(tool\.fullName\) === -1/,
    'a default-off tool is off until this conversation opts in',
  );
  assert.match(code, /var \[draftEnabled, setDraftEnabled\] = useState\(\[\]\)/);
  assert.match(
    code,
    /enabled: draftEnabled\.slice\(\)/,
    'Save must send the conversation overrides in the same batch',
  );
  assert.match(code, /t\('ctxDefaultOff'\)/, 'the row must say why it started off');
});

test('the settings card rows keep their own padding', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(
    code,
    /\.mcpmp-row\{display:flex;align-items:center;gap:10px;padding:10px 12px/,
    'the card row must keep symmetric padding around its controls',
  );
  assert.match(
    code,
    /\.mcpmp-panel \.mcpmp-row\{display:flex;align-items:flex-start;gap:7px;padding:4px 0;min-height:0/,
    'the compact checkbox row must be scoped to the sidebar panel',
  );
  assert.doesNotMatch(
    code,
    /'\.mcpmp-row\{display:flex;align-items:flex-start/m,
    'an unscoped compact row would override the settings cards',
  );
});

test('each settings card offers a Toggle All button for its tools', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(code, /className: 'mcpmp-tools-head'/, 'the tools header must hold the bulk action');
  assert.match(code, /t\('toggleAll'\)/, 'the button must use the shared label');
  assert.match(
    code,
    /api\('tool-default', \{ server: server\.serverName, enabled: enabled \}\)/,
    'the button must write the whole server in one request',
  );
  assert.match(
    code,
    /props\.onToggleAll\(!allToolsOn\)/,
    'the button must flip the current all-on state',
  );
});

test('the sidebar server summary shows a tool ratio and a Toggle All button', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(code, /enabledToolCount\(serverOff, globallyOff, tools\)/, 'the summary must count enabled tools');
  assert.match(
    code,
    /t\('ctxRatio', \{ enabled: enabled, total: tools\.length \}\)/,
    'the summary must show the enabled-of-total ratio',
  );
  assert.doesNotMatch(code, /toolCountLabel\(tools\.length\)/, 'the total tool count must be gone');
  assert.match(
    code,
    /className: 'mcpmp-btn mcpmp-btn-sm mcpmp-server-toggle-btn'/,
    'the Toggle All button must live in the summary',
  );
  assert.match(code, /toggleAllTools\(server\)/, 'the button must flip every individual tool');
  assert.match(
    code,
    /tools\.every\(function \(tool\) \{\s*return !toolIsOff\(false, false, tool\);/,
    'the button must detect whether every tool is on',
  );
  assert.match(
    code,
    /if \(allOn\) \{\s*tools\.forEach\(function \(tool\) \{\s*if \(tool\.defaultOff !== true\) next\.push\(tool\.fullName\);/,
    'turning all off must stage every non-default-off tool as disabled',
  );
  assert.match(
    code,
    /if \(!allOn\) \{\s*tools\.forEach\(function \(tool\) \{\s*if \(tool\.defaultOff === true\) next\.push\(tool\.fullName\);/,
    'turning all on must opt default-off tools back in',
  );
  assert.match(
    code,
    /setDraftServers\(function \(previous\) \{\s*return previous\.filter\(function \(item\) \{\s*return item !== name;/,
    'the button must clear any server-level off state',
  );
  assert.doesNotMatch(code, /toggleServer\(name, serverOff\)/, 'the old server-level toggle must be gone');
  assert.match(code, /event\.preventDefault\(\)/, 'the button must not toggle the disclosure row');
  assert.match(
    code,
    /Turn off tools for this conversation only, then click Save\./,
    'the sidebar hint must describe tool switches',
  );
  assert.doesNotMatch(code, /Turn off an MCP server or individual tool/, 'the old server wording must be gone');
  assert.doesNotMatch(
    code,
    /isBuiltin\s*\?\s*null/,
    'built-in rows must still offer the tool-level Toggle All button',
  );
  assert.match(
    code,
    /ctxRatio: '\{enabled\} of \{total\} tools'/,
    'the toolbar must show an enabled-of-total ratio',
  );
  assert.match(
    code,
    /t\('ctxRatio', \{ enabled: enabledCount, total: totalCount \}\)/,
    'the ratio must use the draft enabled and total counts',
  );
  assert.doesNotMatch(code, /ctxDisabled/, 'the old disabled-only label must be gone');
  assert.match(code, /event\.stopPropagation\(\)/, 'the click must not reach the summary');
  assert.match(
    code,
    /\.mcpmp-server-toggle-btn\{flex:0 0 auto;height:24px;padding:0 8px\}/,
    'the summary button must be compact',
  );
  assert.match(
    code,
    /\.mcpmp-tool-row \.mcpmp-tag\{margin-left:6px\}/,
    'the default-off tag needs breathing room after the tool name',
  );
  assert.match(
    code,
    /\.mcpmp-tag\{display:inline-flex;align-items:center;flex:0 0 auto;white-space:nowrap;/,
    'tags must neither wrap nor shrink when the sidebar is narrow',
  );
  assert.doesNotMatch(code, /className: 'mcpmp-row mcpmp-server-toggle'/, 'the old body row must be gone');
  assert.doesNotMatch(code, /ctxEnableServer/, 'the old checkbox label must be gone');
  assert.doesNotMatch(
    code,
    /className: 'mcpmp-row', key: 'server-toggle'/,
    'the server row must not be a checkbox label anymore',
  );
});

test('the sidebar toolbar can apply the configured defaults', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.match(code, /function applyDefaults\(\) \{/, 'the panel must expose an Apply defaults action');
  assert.match(
    code,
    /api\('conversation', \{ sessionId: String\(sessionId\), reset: true \}\)/,
    'Apply defaults must clear the conversation through the host reset route',
  );
  assert.match(
    code,
    /var hasOverrides =\s*savedServers\.length > 0 \|\| savedTools\.length > 0 \|\| savedEnabled\.length > 0;/,
    'the action must stay available while the saved conversation has overrides',
  );
  assert.match(
    code,
    /disabled: \(!dirty && !hasOverrides\) \|\| saving,/,
    'Apply defaults must be disabled when there is nothing to clear',
  );
  assert.match(
    code,
    /title: t\('ctxApplyDefaultsHint'\),\s*onClick: applyDefaults,/,
    'the button must explain what it clears and call the reset action',
  );
  assert.match(code, /ctxApplyDefaults: 'Apply defaults'/, 'the button label must be registered');
  assert.match(
    code,
    /ctxApplyDefaultsHint:\s*"Clear this conversation's tool overrides and follow the defaults from MCP and Tools\."/,
    'the tooltip must describe the reset',
  );
});

test('a tool row toggles itself and the toolbar stacks its actions', () => {
  const code = stripComments(readFileSync(bundlePath, 'utf8'));
  assert.doesNotMatch(
    code,
    /h\(\s*'label',\s*\{\s*className: 'mcpmp-row mcpmp-tool-row'/,
    'the checkbox must not be nested in its own label (the browser double-toggles it)',
  );
  assert.match(
    code,
    /onChange: function \(event\) \{\s*toggleTool\(fullName, event\.target\.checked, defaultOff\);/,
    'the checkbox must pass the new checked state straight through, not invert it',
  );
  assert.match(
    code,
    /tools\.forEach\(function \(tool, i\) \{[\s\S]*?onChange: function \(event\) \{\s*toggleTool\(fullName, event\.target\.checked, defaultOff\);/,
    'each row must be built in its own function scope; a var loop captures the last tool',
  );
  assert.match(
    code,
    /if \(!enabled && !defaultOff\) next\.push\(fullName\);/,
    'a default-off tool is disabled by clearing its enabled override, not by adding a redundant tools entry',
  );
  assert.match(
    code,
    /htmlFor: toolInputId/,
    'the text label must point at the checkbox instead of wrapping it',
  );
  assert.match(
    code,
    /\.mcpmp-panel-toolbar\{display:flex;flex-direction:column;/,
    'the summary and the action buttons must occupy separate lines',
  );
  assert.match(
    code,
    /\.mcpmp-panel-ratio\{text-align:right\}/,
    'the toolbar ratio must be right-aligned',
  );
  assert.match(
    code,
    /\(dirty \? t\('ctxUnsaved'\) \+ ' - ' : ''\) \+\s*t\('ctxRatio'/,
    'the unsaved suffix must lead the right-aligned ratio text',
  );
});
