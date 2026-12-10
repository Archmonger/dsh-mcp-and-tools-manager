/**
 * Behavioural tests for the conversation tools sidebar.
 *
 * The other client suite inspects the bundle's source text and its registration
 * wiring. That cannot catch a control whose click handler toggles the wrong
 * tool, or a checkbox whose handler reads the state it just replaced — the two
 * bugs this panel shipped with. This suite runs the real bundle factory, mounts
 * ConversationToolsPanel through a small React-hooks runtime, and drives it the
 * way a browser does: a change event on a checkbox, a click on a button, a
 * resolved fetch. It asserts on the rendered tree and on the requests the panel
 * sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, '..', 'lib', 'client.js');
const NS = 'dsh-mcp-and-tools-manager';

/** A translator shaped like the shell's: keys resolve to readable English. */
function makeT() {
  const labels = {
    ctxRatio: (vars) => `${vars.enabled} of ${vars.total} tools`,
    ctxUnsaved: () => 'Unsaved changes',
    ctxApplyDefaults: () => 'Apply defaults',
    ctxApplyDefaultsHint: () => 'Reset to defaults',
    ctxEnableAll: () => 'Enable all',
    ctxSave: () => 'Save',
    ctxSaving: () => 'Saving…',
    ctxEmpty: () => 'No MCP servers added yet.',
    ctxLoadFailed: () => 'Failed to load',
    ctxRetry: () => 'Retry',
    ctxLoading: () => 'Loading…',
    ctxToggleTool: (vars) => `Toggle ${vars.name}`,
    ctxBuiltin: () => 'Built-in',
    ctxGloballyOff: () => 'Off globally',
    ctxServerOff: () => 'Off for this conversation',
    ctxDefaultOff: () => 'Off by default',
    ctxNoTools: () => 'No tools',
    toggleAll: () => 'Toggle all',
    toggleAllLabel: (vars) => `Toggle all tools for ${vars.name}`,
  };
  return (key, vars) => (labels[key] ? labels[key](vars || {}) : key);
}

const reactRuntime = { current: null };

function sameDeps(a, b) {
  return Boolean(a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i])));
}

const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  },
  useState(initial) {
    const runtime = reactRuntime.current;
    if (!runtime) throw new Error('useState outside a render');
    const index = runtime.hookIndex++;
    if (!(index in runtime.hooks)) {
      runtime.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
    }
    const slot = runtime.hooks[index];
    const set = (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) {
        slot.value = value;
        runtime.pending = true;
      }
    };
    return [slot.value, set];
  },
  useEffect(fn, deps) {
    const runtime = reactRuntime.current;
    if (!runtime) throw new Error('useEffect outside a render');
    const index = runtime.hookIndex++;
    const slot = runtime.hooks[index] || (runtime.hooks[index] = { deps: undefined });
    if (!sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      runtime.effects.push(fn);
    }
  },
  useCallback(fn, deps) {
    const runtime = reactRuntime.current;
    if (!runtime) throw new Error('useCallback outside a render');
    const index = runtime.hookIndex++;
    const slot = runtime.hooks[index] || (runtime.hooks[index] = { deps: undefined, fn });
    if (!sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      slot.fn = fn;
    }
    return slot.fn;
  },
  useRef(initial) {
    const runtime = reactRuntime.current;
    if (!runtime) throw new Error('useRef outside a render');
    const index = runtime.hookIndex++;
    if (!(index in runtime.hooks)) runtime.hooks[index] = { current: initial };
    return runtime.hooks[index];
  },
};

class PanelRenderer {
  constructor(component, props) {
    this.component = component;
    this.props = props;
    this.hooks = [];
    this.effects = [];
    this.pending = false;
    this.tree = null;
  }
  render() {
    reactRuntime.current = this;
    this.hookIndex = 0;
    this.effects = [];
    this.tree = this.component(this.props);
    reactRuntime.current = null;
    return this.tree;
  }
  flush() {
    for (let i = 0; i < 100; i += 1) {
      this.pending = false;
      this.render();
      const effects = this.effects;
      this.effects = [];
      for (const fn of effects) fn();
      if (!this.pending) return this.tree;
    }
    throw new Error('the panel did not settle');
  }
}

function flatten(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  flatten(node.children, out);
  return out;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!node || typeof node !== 'object') return '';
  return (node.children || []).map(textOf).join('');
}

function findAll(node, predicate) {
  return flatten(node).filter(predicate);
}

function find(node, predicate) {
  return flatten(node).find(predicate);
}

function byClass(tree, className) {
  return findAll(tree, (node) => node.props && node.props.className === className);
}

function ratioText(tree) {
  const span = find(tree, (node) => node.props && node.props.className === 'mcpmp-panel-ratio');
  assert.ok(span, 'the toolbar must render its ratio');
  return textOf(span);
}

function button(tree, label) {
  const found = find(tree, (node) => node.type === 'button' && textOf(node) === label);
  assert.ok(found, `expected a "${label}" button`);
  return found;
}

function serverDetails(tree, displayName) {
  const found = find(
    tree,
    (node) =>
      node.type === 'details' &&
      node.props &&
      node.props.className === 'mcpmp-server' &&
      textOf(node).includes(displayName),
  );
  assert.ok(found, `expected the "${displayName}" server row`);
  return found;
}

function toolRow(tree, name) {
  const found = find(
    tree,
    (node) =>
      node.props &&
      node.props.className === 'mcpmp-row mcpmp-tool-row' &&
      textOf(node).includes(name),
  );
  assert.ok(found, `expected a tool row for "${name}"`);
  return found;
}

/** Flip a tool checkbox the way a browser change event would. */
function toggleToolRow(renderer, name, checked) {
  const row = toolRow(renderer.tree, name);
  const input = row.children[0];
  assert.equal(input.type, 'input', 'the tool row must start with its checkbox');
  input.props.onChange({ target: { checked } });
  renderer.flush();
}

function toggleAllFor(renderer, displayName) {
  const details = serverDetails(renderer.tree, displayName);
  const toggle = find(
    details,
    (node) => node.type === 'button' && textOf(node) === 'Toggle all',
  );
  assert.ok(toggle, 'the server summary must carry its Toggle all button');
  toggle.props.onClick({ preventDefault() {}, stopPropagation() {} });
  renderer.flush();
}

function fakeResponse(body) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  };
}

/** A fetch stub that records calls and answers from a queue. */
function makeFetch(responses) {
  const calls = [];
  const deferred = [];
  function fetch(url, options) {
    const call = {
      url,
      method: options && options.method ? options.method : 'GET',
      body: options && options.body ? JSON.parse(options.body) : undefined,
    };
    calls.push(call);
    const next = responses.length > 0 ? responses.shift() : { body: {} };
    if (next.deferred) {
      return new Promise((resolve) => {
        const resolveWith = (body) => resolve(fakeResponse(body));
        deferred.push(resolveWith);
        next.resolve = resolveWith;
      });
    }
    if (next.reject) return Promise.reject(next.reject);
    return Promise.resolve(fakeResponse(next.body));
  }
  fetch.calls = calls;
  fetch.deferred = deferred;
  return fetch;
}

/** Run the bundle and return the ConversationToolsPanel component. */
function loadPanel(fetchStub) {
  let captured = null;
  const windowStub = {
    __ModuleLoader__: {
      load(spec) {
        assert.equal(spec.id, NS);
        captured = spec.factory((name) => {
          if (name === 'react') return reactStub;
          throw new Error(`unexpected module "${name}"`);
        });
      },
    },
    confirm: () => true,
  };
  const documentStub = {
    head: { appendChild() {} },
    body: { appendChild() {}, querySelectorAll: () => [] },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const ObserverStub = class {
    observe() {}
    disconnect() {}
  };
  const source = readFileSync(bundlePath, 'utf8');
  new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    'MutationObserver',
    source,
  )(
    windowStub,
    documentStub,
    fetchStub,
    () => 0,
    () => {},
    console,
    ObserverStub,
  );

  const registrations = [];
  const slotsStub = {
    inject(key, callback) {
      return callback();
    },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
  };
  const sidebarTabsStub = { register: () => () => {} };
  const sidebarStub = { openTab() {} };
  const localeStub = {
    register: () => () => {},
    getLocale: () => ({ id: 'en' }),
    subscribe: () => () => {},
  };
  const ctx = {
    slots: slotsStub,
    locale: localeStub,
    effect(factory) {
      return factory();
    },
    get() {
      return undefined;
    },
    inject(deps, callback) {
      callback({
        slots: slotsStub,
        sidebarRight: sidebarStub,
        sidebarRightTabs: sidebarTabsStub,
        effect: ctx.effect,
      });
      return () => {};
    },
  };
  captured.apply(ctx);

  const entry = registrations.find(
    (item) => item.options && item.options.name === 'sidebar.right.pane.tab',
  );
  assert.ok(entry, 'the sidebar tab body must register');
  return entry.component;
}

function fixture() {
  return {
    servers: [
      {
        serverName: 'alpha',
        displayName: 'Alpha',
        enabled: true,
        source: 'user',
        tools: [
          { name: 'first', fullName: 'alpha__first', description: 'The first tool' },
          { name: 'second', fullName: 'alpha__second', description: 'The second tool' },
          { name: 'off-by-default', fullName: 'alpha__off', defaultOff: true },
        ],
      },
      {
        serverName: 'builtin',
        displayName: 'Builtin',
        enabled: true,
        source: 'builtin',
        tools: [{ name: 'native', fullName: 'builtin__native' }],
      },
    ],
    disabled: { servers: [], tools: [], enabled: [] },
  };
}

function cleanFixture() {
  return {
    servers: fixture().servers,
    disabled: { servers: [], tools: [], enabled: [] },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount(payload, options = {}) {
  const fetchStub = makeFetch([{ body: payload }]);
  const component = loadPanel(fetchStub);
  const renderer = new PanelRenderer(component, {
    sessionId: 'session-1' in options ? options.sessionId : 'session-1',
    t: makeT(),
  });
  renderer.flush();
  await tick();
  renderer.flush();
  return { renderer, fetch: fetchStub };
}

test('the panel loads the conversation view and renders its servers', async () => {
  const { renderer } = await mount(fixture());
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
  assert.equal(byClass(renderer.tree, 'mcpmp-server').length, 2);
  assert.match(textOf(renderer.tree), /The first tool/);
  assert.match(textOf(renderer.tree), /Built-in/);
});

test('toggling one tool changes exactly that tool', async () => {
  const { renderer } = await mount(fixture());
  toggleToolRow(renderer, 'first', false);
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 2 of 4 tools');
  assert.equal(toolRow(renderer.tree, 'first').props['data-off'], 'true');
  assert.equal(toolRow(renderer.tree, 'second').props['data-off'], 'false');
  assert.equal(toolRow(renderer.tree, 'off-by-default').props['data-off'], 'true');
});

test('toggling a tool off and back on leaves no unsaved change', async () => {
  const { renderer } = await mount(fixture());
  toggleToolRow(renderer, 'first', false);
  assert.match(ratioText(renderer.tree), /^Unsaved changes - /);
  toggleToolRow(renderer, 'first', true);
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
  assert.equal(button(renderer.tree, 'Apply defaults').props.disabled, true);
  assert.equal(button(renderer.tree, 'Save').props.disabled, true);
});

test('a default-off tool round trip restores its canonical off state', async () => {
  const { renderer } = await mount(fixture());
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
  toggleToolRow(renderer, 'off-by-default', true);
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 4 of 4 tools');
  assert.match(ratioText(renderer.tree), /^Unsaved changes - /);
  toggleToolRow(renderer, 'off-by-default', false);
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
  assert.doesNotMatch(ratioText(renderer.tree), /Unsaved changes/);
  assert.equal(button(renderer.tree, 'Save').props.disabled, true);
});

test('Toggle all flips every tool without disabling the server row', async () => {
  const { renderer } = await mount(fixture());
  toggleAllFor(renderer, 'Alpha');
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 4 of 4 tools');
  assert.equal(serverDetails(renderer.tree, 'Alpha').props['data-off'], 'false');
  assert.equal(toolRow(renderer.tree, 'first').props['data-off'], 'false');
  assert.equal(toolRow(renderer.tree, 'off-by-default').props['data-off'], 'false');
  toggleAllFor(renderer, 'Alpha');
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 1 of 4 tools');
  assert.equal(serverDetails(renderer.tree, 'Alpha').props['data-off'], 'false');
  assert.equal(toolRow(renderer.tree, 'first').props['data-off'], 'true');
  assert.equal(toolRow(renderer.tree, 'second').props['data-off'], 'true');
  assert.equal(toolRow(renderer.tree, 'off-by-default').props['data-off'], 'true');
});

test('Apply defaults is enabled by a draft or by stored overrides', async () => {
  const clean = await mount(cleanFixture());
  assert.equal(button(clean.renderer.tree, 'Apply defaults').props.disabled, true);

  const draft = await mount(cleanFixture());
  toggleToolRow(draft.renderer, 'first', false);
  assert.equal(button(draft.renderer.tree, 'Apply defaults').props.disabled, false);

  const stored = fixture();
  stored.disabled.tools = ['alpha__first'];
  const overridden = await mount(stored);
  assert.equal(ratioText(overridden.renderer.tree), '2 of 4 tools');
  assert.equal(button(overridden.renderer.tree, 'Apply defaults').props.disabled, false);
  assert.equal(button(overridden.renderer.tree, 'Save').props.disabled, true);
});

test('Apply defaults posts a reset and adopts the returned defaults', async () => {
  const stored = fixture();
  stored.disabled.tools = ['alpha__first'];
  const fetchStub = makeFetch([{ body: stored }, { body: cleanFixture() }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();
  assert.equal(ratioText(renderer.tree), '2 of 4 tools');

  button(renderer.tree, 'Apply defaults').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();

  assert.equal(fetchStub.calls.length, 2);
  assert.equal(fetchStub.calls[1].method, 'POST');
  assert.match(fetchStub.calls[1].url, /\/mcp-and-tools-manager\/conversation\?/);
  assert.deepEqual(fetchStub.calls[1].body, { sessionId: 'session-1', reset: true });
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
  assert.equal(button(renderer.tree, 'Apply defaults').props.disabled, true);
});

test('Save posts the staged selection and adopts the response', async () => {
  const fetchStub = makeFetch([{ body: cleanFixture() }, { body: cleanFixture() }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();

  toggleToolRow(renderer, 'first', false);
  button(renderer.tree, 'Save').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();

  assert.equal(fetchStub.calls.length, 2);
  assert.equal(fetchStub.calls[1].method, 'POST');
  assert.deepEqual(fetchStub.calls[1].body, {
    sessionId: 'session-1',
    disabled: { servers: [], tools: ['alpha__first'], enabled: [] },
  });
  assert.equal(button(renderer.tree, 'Save').props.disabled, true);
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
});

test('Enable all stages every tool, including default-off overrides', async () => {
  const fetchStub = makeFetch([{ body: cleanFixture() }, { body: cleanFixture() }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();

  toggleToolRow(renderer, 'first', false);
  button(renderer.tree, 'Enable all').props.onClick();
  renderer.flush();
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 4 of 4 tools');
  assert.match(ratioText(renderer.tree), /^Unsaved changes - /);

  button(renderer.tree, 'Save').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();
  assert.deepEqual(fetchStub.calls[1].body, {
    sessionId: 'session-1',
    disabled: { servers: [], tools: [], enabled: ['alpha__off'] },
  });
});

test('an empty inventory renders the empty hint', async () => {
  const { renderer } = await mount({ servers: [], disabled: {} });
  assert.equal(ratioText(renderer.tree), '0 of 0 tools');
  assert.match(textOf(renderer.tree), /No MCP servers added yet\./);
});

test('a failed load renders the error and Retry refetches', async () => {
  const fetchStub = makeFetch([
    { reject: new Error('boom') },
    { body: fixture() },
  ]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();
  assert.match(textOf(renderer.tree), /boom/);

  button(renderer.tree, 'Retry').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();
  assert.equal(fetchStub.calls.length, 2);
  assert.equal(ratioText(renderer.tree), '3 of 4 tools');
});

test('a missing session id fails without a request', async () => {
  const fetchStub = makeFetch([]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();
  assert.equal(fetchStub.calls.length, 0);
  assert.match(textOf(renderer.tree), /Failed to load/);
});

test('the toolbar puts the unsaved prefix before the ratio', async () => {
  const { renderer } = await mount(fixture());
  toggleToolRow(renderer, 'first', false);
  const text = ratioText(renderer.tree);
  assert.match(text, /^Unsaved changes - 2 of 4 tools$/);
  assert.ok(text.indexOf('Unsaved changes') < text.indexOf('2 of 4 tools'));
});

test('a globally disabled server renders its tools off and disabled', async () => {
  const payload = fixture();
  payload.servers[0].enabled = false;
  const { renderer } = await mount(payload);
  assert.equal(ratioText(renderer.tree), '1 of 4 tools');
  assert.match(textOf(serverDetails(renderer.tree, 'Alpha')), /Off globally/);
  const input = toolRow(renderer.tree, 'first').children[0];
  assert.equal(input.props.disabled, true);
  assert.equal(input.props.checked, false);
});

test('a server override renders the server off and its tools disabled', async () => {
  const payload = fixture();
  payload.disabled.servers = ['alpha'];
  const { renderer } = await mount(payload);
  assert.equal(ratioText(renderer.tree), '1 of 4 tools');
  assert.equal(serverDetails(renderer.tree, 'Alpha').props['data-off'], 'true');
  assert.match(textOf(serverDetails(renderer.tree, 'Alpha')), /Off for this conversation/);
  assert.equal(toolRow(renderer.tree, 'first').children[0].props.disabled, true);
});

test('stored enabled overrides count a default-off tool as on', async () => {
  const payload = fixture();
  payload.disabled.enabled = ['alpha__off'];
  const { renderer } = await mount(payload);
  assert.equal(ratioText(renderer.tree), '4 of 4 tools');
  assert.equal(toolRow(renderer.tree, 'off-by-default').props['data-off'], 'false');
});

test('a server with no tools renders its note and disables Toggle all', async () => {
  const payload = {
    servers: [
      {
        serverName: 'empty',
        displayName: 'Empty',
        enabled: true,
        source: 'user',
        tools: [],
      },
    ],
    disabled: { servers: [], tools: [], enabled: [] },
  };
  const { renderer } = await mount(payload);
  assert.match(textOf(renderer.tree), /No tools/);
  const toggle = find(
    serverDetails(renderer.tree, 'Empty'),
    (node) => node.type === 'button' && textOf(node) === 'Toggle all',
  );
  assert.equal(toggle.props.disabled, true);
});

test('Toggle all round-trips a server made only of default-off tools without dirt', async () => {
  const payload = {
    servers: [
      {
        serverName: 'beta',
        displayName: 'Beta',
        enabled: true,
        source: 'user',
        tools: [
          { name: 'opt-a', fullName: 'beta__opt-a', defaultOff: true },
          { name: 'opt-b', fullName: 'beta__opt-b', defaultOff: true },
        ],
      },
    ],
    disabled: { servers: [], tools: [], enabled: [] },
  };
  const { renderer } = await mount(payload);
  assert.equal(ratioText(renderer.tree), '0 of 2 tools');
  toggleAllFor(renderer, 'Beta');
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 2 of 2 tools');
  toggleAllFor(renderer, 'Beta');
  assert.equal(ratioText(renderer.tree), '0 of 2 tools');
  assert.equal(button(renderer.tree, 'Save').props.disabled, true);
});

test('a failed Apply defaults reports the error and leaves the draft intact', async () => {
  const stored = fixture();
  stored.disabled.tools = ['alpha__first'];
  const fetchStub = makeFetch([{ body: stored }, { reject: new Error('reset failed') }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();

  button(renderer.tree, 'Apply defaults').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();

  assert.match(textOf(renderer.tree), /reset failed/);
  assert.equal(ratioText(renderer.tree), '2 of 4 tools');
  assert.equal(button(renderer.tree, 'Apply defaults').props.disabled, false);
});

test('a failed Save reports the error and keeps the draft', async () => {
  const fetchStub = makeFetch([{ body: cleanFixture() }, { reject: new Error('save failed') }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();

  toggleToolRow(renderer, 'first', false);
  button(renderer.tree, 'Save').props.onClick();
  renderer.flush();
  await tick();
  renderer.flush();

  assert.match(textOf(renderer.tree), /save failed/);
  assert.equal(ratioText(renderer.tree), 'Unsaved changes - 2 of 4 tools');
  assert.equal(button(renderer.tree, 'Save').props.disabled, false);
});

test('the controls disable themselves while a save is in flight', async () => {
  const fetchStub = makeFetch([{ body: cleanFixture() }, { deferred: true }]);
  const renderer = new PanelRenderer(loadPanel(fetchStub), { sessionId: 'session-1', t: makeT() });
  renderer.flush();
  await tick();
  renderer.flush();

  toggleToolRow(renderer, 'first', false);
  button(renderer.tree, 'Save').props.onClick();
  renderer.flush();

  const saving = button(renderer.tree, 'Saving…');
  assert.equal(saving.props.disabled, true);
  assert.equal(button(renderer.tree, 'Apply defaults').props.disabled, true);
  assert.equal(toolRow(renderer.tree, 'first').children[0].props.disabled, true);

  assert.equal(fetchStub.deferred.length, 1);
  fetchStub.deferred[0](cleanFixture());
  await tick();
  renderer.flush();
  assert.equal(button(renderer.tree, 'Save').props.disabled, true);
  assert.equal(button(renderer.tree, 'Apply defaults').props.disabled, true);
});
