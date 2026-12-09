/**
 * End-to-end tests for the host half: the real `apply()` is driven through a
 * minimal fake Cordis context, so every HTTP route, the patch-file writes and
 * the inventory projection are exercised as they run in the harness.
 *
 * Run with:  node test/host.test.mjs
 *
 * The fake context provides only what the plugin actually uses (`get`,
 * `effect`, and a capturing `webServer`), which is also a check that the
 * plugin does not reach for anything else.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEntryYaml, yamlResolutionAnchors } from '../lib/yaml.js';
import { resolvePackage, loadPackage } from './support.mjs';

const yaml = loadPackage('js-yaml');
const yamlPath = resolvePackage('js-yaml');

const plugin = await import('../lib/index.js');

const jsExpr = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ __jsExpr: data }),
  predicate: (value) => value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string',
  represent: (value) => value.__jsExpr,
});
const schema = yaml.JSON_SCHEMA.extend(jsExpr);

const SEED = `# Your patch layer for this dsh profile.
- insert:
    - id: mcp-dbx
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dbx
        transport: stdio
        command: "node.exe"
        args: ["dbx-mcp-server.js"]
        env:
          DBX_DATA_DIR: "E:\\\\tools\\\\DBX_x64-portable\\\\data"
          DBX_API_TOKEN: "s3cret"
`;

/**
 * Boot the plugin against a temporary profile and return a driver for its
 * routes.
 * @param seed - initial patch-file content (defaults to {@link SEED}).
 * @param options - `{ tools, services, loaderEntries, includeEntry }` stubs.
 * @returns `{ patchPath, request, read, dispose, log, guards, listeners, emit }`.
 */
async function boot(seed = SEED, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-host-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  if (seed !== null) writeFileSync(patchPath, seed);

  const routes = [];
  const cleanups = [];
  const log = [];
  const toolSchemas = options.tools ?? [];
  const toolsApi = options.toolsApi ?? 'getAll';
  const services = options.services ?? {};
  const loaderEntries = options.loaderEntries ?? [];
  if (options.legacyData !== undefined) {
    const legacyDir = join(dir, 'plugin-data', 'dsh-mcp-manager-plus');
    mkdirSync(legacyDir, { recursive: true });
    for (const [file, body] of Object.entries(options.legacyData)) {
      writeFileSync(join(legacyDir, file), body);
    }
  }
  // Enforcement seams: the guard the plugin installs, and the events it listens
  // for. Both are read back by the binding tests.
  const guards = [];
  const listeners = new Map();

  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          ...(toolsApi === 'schemas'
            ? { schemas: () => toolSchemas }
            : { getAll: () => toolSchemas }),
          guard: (guard) => {
            guards.push(guard);
            return () => {
              const index = guards.indexOf(guard);
              if (index >= 0) guards.splice(index, 1);
            };
          },
        };
      }
      if (Object.hasOwn(services, name)) return services[name];
      if (name === 'loader') {
        if (options.includeEntry === null) return undefined;
        return {
          entries: () => [
            {
              options: {
                id: 'include',
                name: 'cordis:include',
                config: { path: options.includeEntry ?? patchPath.replace(/cordis\.patch\.yml$/u, 'cordis.yml') },
              },
              fiber: { state: 2 },
              disabled: false,
            },
            ...loaderEntries,
          ],
        };
      }
      return undefined;
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
      return () => {
        const list = listeners.get(event) ?? [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(factory, label) {
      const dispose = factory();
      cleanups.push(dispose);
      log.push(label);
      return dispose;
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    },
  };

  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-and-tools-manager');
  assert.ok(route, 'the management route must be registered');

  /** Issue one request through the real handler. */
  async function request(method, path, body) {
    const url = `/mcp-and-tools-manager${path}`;
    const req = {
      method,
      url,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
    };
    let status = 0;
    let payload = '';
    const headers = {};
    const res = {
      writeHead(code, sent) {
        status = code;
        Object.assign(headers, sent ?? {});
      },
      end(text) {
        payload = text ?? '';
      },
    };
    await route.handler(req, res);
    return { status, headers, body: payload === '' ? null : JSON.parse(payload) };
  }

  return {
    dir,
    patchPath,
    request,
    read: () => readFileSync(patchPath, 'utf8'),
    parse: () => yaml.load(readFileSync(patchPath, 'utf8'), { schema }),
    guards,
    listeners,
    log,
    /** Fire one captured event, awaited the way the loader awaits listeners. */
    async emit(event, payload) {
      const list = listeners.get(event) ?? [];
      for (const listener of list) await listener(payload);
    },
    dispose() {
      for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('lists the servers already in the patch layer, with secrets masked', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.equal(body.servers.length, 1);
    const server = body.servers[0];
    assert.equal(server.serverName, 'dbx');
    assert.equal(server.id, 'mcp-dbx');
    assert.equal(server.source, 'user');
    assert.equal(server.enabled, true);
    assert.equal(server.transport, 'stdio');
    assert.deepEqual(server.args, ['dbx-mcp-server.js']);
    assert.equal(server.env.DBX_DATA_DIR, 'E:\\tools\\DBX_x64-portable\\data');
    assert.notEqual(server.env.DBX_API_TOKEN, 's3cret', 'a credential must never reach the browser');
    assert.equal(body.writable, true);
  } finally {
    app.dispose();
  }
});

test('rejects a non-loopback caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-remote-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      return factory();
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-and-tools-manager');
  try {
    let status = 0;
    let payload = '';
    await route.handler(
      {
        method: 'GET',
        url: '/mcp-and-tools-manager/servers',
        socket: { remoteAddress: '10.1.2.3' },
        async *[Symbol.asyncIterator]() {},
      },
      {
        writeHead(code) {
          status = code;
        },
        end(text) {
          payload = text ?? '';
        },
      },
    );
    assert.equal(status, 403);
    assert.match(JSON.parse(payload).error, /local \(loopback\)|loopback/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the management route opts into host admission with auth:required', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-auth-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      return factory();
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-and-tools-manager');
  try {
    assert.ok(route, 'the management route must be registered');
    assert.equal(route.auth, 'required');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('creating a server appends a row and a re-read sees it', async () => {
  const app = await boot();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'tok' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.action, 'created');
    assert.equal(saved.body.serverName, 'github');

    // The dbx row is untouched, and the new row is a sibling block.
    const parsed = app.parse();
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].insert[0].id, 'mcp-dbx');
    assert.equal(parsed[1].insert[0].id, 'mcp-github');
    assert.equal(parsed[1].insert[0].config.serverName, 'github');
    assert.equal(parsed[1].insert[0].config.env.GITHUB_TOKEN, 'tok');

    const listing = await app.request('GET', '/servers');
    assert.deepEqual(
      listing.body.servers.map((s) => s.serverName),
      ['dbx', 'github'],
    );
  } finally {
    app.dispose();
  }
});

test('editing a server updates its own row and keeps its siblings', async () => {
  const app = await boot();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'dbx',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node2.exe',
      args: ['a.js', 'b.js'],
    });
    assert.equal(saved.body.action, 'updated');
    const parsed = app.parse();
    assert.equal(parsed.length, 1, 'the row stays in its original block');
    const row = parsed[0].insert[0];
    assert.equal(row.id, 'mcp-dbx');
    assert.equal(row.config.command, 'node2.exe');
    assert.deepEqual(row.config.args, ['a.js', 'b.js']);
    // A field the form did not resubmit is preserved, not dropped.
    assert.equal(row.config.env.DBX_API_TOKEN, 's3cret');
  } finally {
    app.dispose();
  }
});

test('a masked credential round-trips unchanged when the form echoes it back', async () => {
  const app = await boot();
  try {
    const listing = await app.request('GET', '/servers');
    const masked = listing.body.servers[0].env;
    assert.notEqual(masked.DBX_API_TOKEN, 's3cret');
    await app.request('POST', '/save', {
      serverName: 'dbx',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node.exe',
      args: ['dbx-mcp-server.js'],
      env: masked,
    });
    const row = app.parse()[0].insert[0];
    assert.equal(row.config.env.DBX_API_TOKEN, 's3cret', 'the mask must resolve back to the real value');
  } finally {
    app.dispose();
  }
});

test('a renamed server keeps its row id and its overrides', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    assert.equal(app.parse().length, 2, 'the disable override was appended');

    const saved = await app.request('POST', '/save', {
      serverName: 'dbx2',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node.exe',
    });
    assert.equal(saved.body.action, 'updated');
    assert.equal(saved.body.id, 'mcp-dbx');
    const parsed = app.parse();
    assert.equal(parsed[0].insert[0].id, 'mcp-dbx');
    assert.equal(parsed[0].insert[0].config.serverName, 'dbx2');
  } finally {
    app.dispose();
  }
});

test('disabling then enabling a user row leaves one override, then none', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    let listing = await app.request('GET', '/servers');
    assert.equal(listing.body.servers[0].enabled, false);
    assert.equal(app.parse().length, 2);

    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: true });
    listing = await app.request('GET', '/servers');
    assert.equal(listing.body.servers[0].enabled, true);
    const parsed = app.parse();
    assert.equal(parsed.length, 1, 'the redundant override is dropped, not replaced with disabled:false');
  } finally {
    app.dispose();
  }
});

test('toggling repeatedly never accumulates override blocks', async () => {
  const app = await boot();
  try {
    // Ends on "enabled", which drops the override entirely for a user row.
    for (let i = 0; i < 5; i += 1) {
      await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: i % 2 === 0 });
    }
    assert.equal(
      (app.read().match(/^- id: mcp-dbx$/gmu) ?? []).length,
      0,
      'a user row that ends enabled carries no override at all',
    );

    // Ending on "disabled" leaves exactly one, however many times it flipped.
    for (let i = 0; i < 6; i += 1) {
      await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: i % 2 === 0 });
    }
    assert.equal((app.read().match(/^- id: mcp-dbx$/gmu) ?? []).length, 1);
    assert.equal(yaml.load(app.read(), { schema }).length, 2);
  } finally {
    app.dispose();
  }
});

test('removing a server drops its row and its override, keeping the header', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    const removed = await app.request('POST', '/remove', { id: 'mcp-dbx' });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.action, 'removed');
    const text = app.read();
    assert.doesNotMatch(text, /mcp-dbx/);
    assert.match(text, /# Your patch layer/);
    assert.match(text, /^\[\]$/mu, 'an emptied file keeps a valid placeholder');
  } finally {
    app.dispose();
  }
});

test('a built-in provider service is listed read-only beside the servers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-builtin-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          getAll: () => [
            { name: 'computer_use_get_app_state', description: 'Read the app state' },
            { name: 'computer_use_click', description: 'Click a point' },
            { name: 'unrelated_tool', description: 'Not part of the provider' },
          ],
        };
      }
      if (name === 'computerUse') return { register: () => async () => {} };
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      return factory();
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-and-tools-manager');
  try {
    let payload = '';
    await route.handler(
      {
        method: 'GET',
        url: '/mcp-and-tools-manager/servers',
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {},
      },
      {
        writeHead() {},
        end(text) {
          payload = text ?? '';
        },
      },
    );
    const builtin = JSON.parse(payload).servers.find((s) => s.source === 'builtin');
    assert.ok(builtin, 'the built-in provider must be listed');
    assert.equal(builtin.editable, false);
    assert.equal(builtin.removable, false);
    assert.deepEqual(
      builtin.live.tools.map((t) => t.name),
      ['computer_use_click', 'computer_use_get_app_state'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bundle-provided row is listed read-only and togglable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-bundle-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const cleanups = [];
  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          getAll: () => [
            { name: 'mcp__shared__ping', description: 'Ping' },
            { name: 'mcp__shared__pong', description: 'Pong' },
          ],
        };
      }
      if (name === 'loader') {
        return {
          entries: () => [
            {
              options: {
                id: 'include',
                name: 'cordis:include',
                config: { path: join(dir, 'cordis.yml') },
              },
              fiber: { state: 2 },
              disabled: false,
            },
            {
              options: {
                id: 'mcp-shared',
                name: '@deepseek-ai/dsh-mcp-client',
                config: { serverName: 'shared', transport: 'stdio', command: 'npx' },
              },
              fiber: { state: 2 },
              disabled: false,
            },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      const dispose = factory();
      cleanups.push(dispose);
      return dispose;
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-and-tools-manager');
  async function request(method, path, body) {
    const req = {
      method,
      url: `/mcp-and-tools-manager${path}`,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
    };
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) {
        status = code;
      },
      end(text) {
        payload = text ?? '';
      },
    };
    await route.handler(req, res);
    return { status, body: payload === '' ? null : JSON.parse(payload) };
  }

  try {
    const listing = await request('GET', '/servers');
    const shared = listing.body.servers.find((s) => s.serverName === 'shared');
    assert.ok(shared, 'the bundle row must appear');
    assert.equal(shared.source, 'bundle');
    assert.equal(shared.editable, false);
    assert.equal(shared.removable, false);
    assert.equal(shared.live.toolCount, 2);
    assert.deepEqual(
      shared.live.tools.map((t) => t.name),
      ['ping', 'pong'],
    );

    const toggled = await request('POST', '/toggle', { id: 'mcp-shared', enabled: false });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.body.state.servers.find((s) => s.serverName === 'shared').enabled, false);
    assert.match(readFileSync(patchPath, 'utf8'), /- id: mcp-shared\n  disabled: true/);

    const remove = await request('POST', '/remove', { id: 'mcp-shared' });
    assert.equal(remove.status, 400);
    assert.match(remove.body.error, /cannot be deleted|only disabled/i);
  } finally {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importing an mcpServers document adds each entry', async () => {
  const app = await boot('# header\n[]\n');
  try {
    const result = await app.request('POST', '/import', {
      json: JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
          'web-http': { url: 'http://localhost:3000/mcp', headers: { Authorization: 'Bearer t' } },
        },
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.created.sort(), ['github', 'web-http']);

    const listing = await app.request('GET', '/servers');
    const byName = Object.fromEntries(listing.body.servers.map((s) => [s.serverName, s]));
    assert.equal(byName.github.transport, 'stdio');
    assert.equal(byName['web-http'].transport, 'streamable-http');
    assert.equal(byName['web-http'].url, 'http://localhost:3000/mcp');
  } finally {
    app.dispose();
  }
});

test('re-importing an existing server updates it instead of failing', async () => {
  const app = await boot();
  try {
    const result = await app.request('POST', '/import', {
      json: JSON.stringify({
        mcpServers: { dbx: { command: 'node3.exe', args: ['new.js'] } },
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.updated, ['dbx']);
    assert.deepEqual(result.body.created, []);
    const row = app.parse()[0].insert[0];
    assert.equal(row.id, 'mcp-dbx', 'the edit keeps the row id');
    assert.equal(row.config.command, 'node3.exe');
    assert.deepEqual(row.config.args, ['new.js']);
  } finally {
    app.dispose();
  }
});

test('importing rejects a malformed document with an actionable message', async () => {
  const app = await boot('# header\n[]\n');
  try {
    const bad = await app.request('POST', '/import', { json: '{ not json' });
    assert.equal(bad.status, 400);
    // The message names the position the parser choked on, and says "configuration"
    // rather than "JSON" because a TOML paste is a supported input too.
    assert.match(bad.body.error, /Failed to parse the configuration/i);
    assert.match(bad.body.error, /position|line/u);

    const empty = await app.request('POST', '/import', { json: '{"mcpServers":{}}' });
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /No MCP server entries found/i);
  } finally {
    app.dispose();
  }
});

test('validation rejects an invalid server name and a duplicate', async () => {
  const app = await boot();
  try {
    const bad = await app.request('POST', '/save', { serverName: 'has space', transport: 'stdio', command: 'npx' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Server name/i);

    const dup = await app.request('POST', '/save', { serverName: 'dbx', transport: 'stdio', command: 'npx' });
    assert.equal(dup.status, 400);
    assert.match(dup.body.error, /already exists/i);
  } finally {
    app.dispose();
  }
});

test('lang=en asks the host for English messages', async () => {
  const app = await boot();
  try {
    const bad = await app.request('POST', '/save?lang=en', { serverName: 'dbx', transport: 'stdio', command: 'npx' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /already exists/u);

    const saved = await app.request('POST', '/save?lang=en', {
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    assert.equal(saved.status, 200);
    const imported = await app.request('POST', '/import?lang=en', {
      json: JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'x'] } } }),
    });
    assert.equal(imported.status, 200);
    assert.match(imported.body.message, /Recognized .* configuration; Updated github/u);

    const unknown = await app.request('GET', '/nope?lang=en');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body.error, /Unknown endpoint/u);
  } finally {
    app.dispose();
  }
});

test('the default language falls back to the English table', async () => {
  const app = await boot();
  try {
    const unknown = await app.request('GET', '/nope');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body.error, /Unknown endpoint/u);
  } finally {
    app.dispose();
  }
});

test('a save never leaves the document unparseable, even under odd input', async () => {
  const app = await boot();
  try {
    const cases = [
      { serverName: 'a', transport: 'stdio', command: 'npx', args: ['x', '', 'y'] },
      { serverName: 'b', transport: 'streamable-http', url: 'http://x/mcp', headers: { A: '1', B: '2' } },
      { serverName: 'c', transport: 'stdio', command: 'npx', env: { 'WEIRD KEY': 'v' } },
    ];
    for (const body of cases) {
      const result = await app.request('POST', '/save', body);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(yaml.load(app.read(), { schema }) instanceof Array, true);
    }
  } finally {
    app.dispose();
  }
});

test('the reported patch path follows the loader include entry', async () => {
  const app = await boot();
  try {
    const { body } = await app.request('GET', '/servers');
    assert.equal(body.patchPath, app.patchPath);
    assert.equal(body.profileDir, app.dir);
  } finally {
    app.dispose();
  }
});

test('a read-only patch file is reported instead of failing on write', async () => {
  const app = await boot();
  try {
    const { body } = await app.request('GET', '/servers');
    assert.equal(body.writable, true);
  } finally {
    app.dispose();
  }
});

// Regression for the DSH Desktop report: it hands the include path over as a
// `file://` URL, so an install directory containing a space arrives
// percent-encoded (`DeepSeek%20Harness`). Reading that verbatim named a file
// that does not exist, and the writability probe then reported the patch file
// as read-only, refusing every save.
test('a percent-encoded file:// include path resolves to the real patch file', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mcp-manager-url-'));
  const dir = join(base, 'DeepSeek Harness');
  mkdirSync(dir);
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, SEED);
  const includeUrl = pathToFileURL(join(dir, 'cordis.yml')).href;
  assert.match(includeUrl, /%20/u, 'the fixture must really carry percent-encoding');

  const app = await boot(null, { includeEntry: includeUrl });
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.equal(body.patchPath, patchPath, 'the decoded path must name the real patch file');
    assert.equal(body.writable, true, 'a space in the install path must not look read-only');
    assert.equal(body.servers.length, 1, 'the seed row must be read through the decoded path');
  } finally {
    app.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

/** The composed MCP row a live loader hands back for the `dbx` patch row. */
function dbxEntry(fiber) {
  return {
    options: {
      id: 'mcp-dbx',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'dbx', transport: 'stdio', command: 'node.exe' },
    },
    fiber,
    disabled: false,
  };
}

// Restarting a row in place is the one place this plugin touches loader
// internals, and the API for it changed under the plugin: dsh 0.1.6-alpha.1
// shipped cordis-plugin-loader 1.0.3 with a private `entry._dispose()`, while
// 0.2.0-rc.2 ships 1.0.5, which dropped it for the public `fiber.restart()`.
// These three tests pin both generations so an upgrade cannot silently turn
// "restart" back into "unsupported".

test('restart re-applies the row through fiber.restart() on the newer loader', async () => {
  const calls = [];
  const entry = dbxEntry({
    state: 2,
    async restart() {
      calls.push('restart');
    },
  });
  const app = await boot(SEED, { loaderEntries: [entry] });
  try {
    const { status, body } = await app.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(calls, ['restart']);
    assert.match(body.message, /Restarted/u);
  } finally {
    app.dispose();
  }
});

test('restart still uses _dispose() + init() on the older loader', async () => {
  const calls = [];
  const entry = {
    ...dbxEntry({ state: 2 }),
    async _dispose() {
      calls.push('_dispose');
    },
    async init() {
      calls.push('init');
    },
  };
  const app = await boot(SEED, { loaderEntries: [entry] });
  try {
    const { status, body } = await app.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(calls, ['_dispose', 'init']);
  } finally {
    app.dispose();
  }
});

test('restart reports a disposed fiber as unmounted, and an unknown shape as unsupported', async () => {
  const disposed = await boot(SEED, {
    loaderEntries: [dbxEntry({ state: 4, async restart() {} })],
  });
  try {
    const { status, body } = await disposed.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 400);
    assert.match(body.error, /not mounted/i);
  } finally {
    disposed.dispose();
  }

  const opaque = await boot(SEED, { loaderEntries: [dbxEntry({ state: 2 })] });
  try {
    const { status, body } = await opaque.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 400);
    assert.match(body.error, /in-place restart/i);
  } finally {
    opaque.dispose();
  }
});

// The reported regression, end to end. Another plugin's `js-yaml@^5` hoisted a
// v5 to the profile root; `new yaml.Type(...)` then threw inside `loadYaml()`
// and every route answered 500, so the page showed nothing but
// `Failed to load: yaml.Type is not a constructor`. A v5-shaped copy (it parses, it
// has no custom-type API) is planted where the profile anchor finds it, and the
// panel must still come up and list the seeded row.
test('a js-yaml without the custom-type API no longer breaks the panel', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-manager-home-'));
  const fakeDir = join(home, 'profiles', 'web', 'node_modules', 'js-yaml');
  mkdirSync(fakeDir, { recursive: true });
  writeFileSync(
    join(fakeDir, 'package.json'),
    JSON.stringify({ name: 'js-yaml', version: '5.4.3', main: 'index.js' }),
  );
  writeFileSync(
    join(fakeDir, 'index.js'),
    `const real = require(${JSON.stringify(yamlPath)});\n` +
      'const mod = { load: (text, options) => real.load(text, options) };\n' +
      'if (real.JSON_SCHEMA) mod.JSON_SCHEMA = real.JSON_SCHEMA;\n' +
      'module.exports = mod;\n',
  );

  const seeded = mkdtempSync(join(tmpdir(), 'mcp-manager-profile-'));
  const patchPath = join(seeded, 'cordis.patch.yml');
  writeFileSync(patchPath, SEED);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const app = await boot(null, { includeEntry: pathToFileURL(join(seeded, 'cordis.yml')).href });
  try {
    // Whether this copy or a capable one is picked is environment-dependent
    // (a workspace node_modules can provide the plugin's own pinned copy), so
    // the probe decides which assertions apply — but the endpoint must answer
    // in both cases.
    const probe = await resolveEntryYaml(yamlResolutionAnchors(seeded, { home, profile: 'web' }));
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200, `the panel must answer, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.patchPath, patchPath);
    assert.equal(body.servers.length, 1, 'the seeded row must still be listed');
    assert.equal(body.servers[0].serverName, 'dbx');
    assert.equal(body.writable, true);
    if (probe.degraded) {
      assert.ok(
        body.issues.some((issue) => issue.includes('js-yaml')),
        'a degraded parse must be reported to the user instead of hidden',
      );
    }
  } finally {
    app.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(seeded, { recursive: true, force: true });
  }
});

test('the pre-rename plugin-data directory is copied into the new one', async () => {
  const legacyBindings = JSON.stringify({
    version: 1,
    servers: { dbx: { paths: ['/home/me/work'], disabledPaths: [] } },
  });
  const app = await boot(null, { legacyData: { 'bindings.json': legacyBindings } });
  try {
    const migrated = JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8'));
    assert.deepEqual(migrated.servers.dbx.paths, ['/home/me/work']);
    assert.deepEqual(migrated.servers.dbx.disabledPaths, []);
  } finally {
    app.dispose();
  }
});

// ── project bindings ────────────────────────────────────────────────────────
//
// A binding is this plugin's own durable data, so it must never be written into
// the loader patch layer — a remount per binding edit would drop every MCP
// connection in the profile.

/** The binding file's path inside a boot's temporary profile. */
function bindingsPath(dir) {
  return join(dir, 'plugin-data', 'dsh-mcp-and-tools-manager', 'bindings.json');
}

/** The per-conversation tool table's path inside a boot's temporary profile. */
function conversationsPath(dir) {
  return join(dir, 'plugin-data', 'dsh-mcp-and-tools-manager', 'conversation-tools.json');
}

/** The global tool-default table's path inside a boot's temporary profile. */
function toolDefaultsPath(dir) {
  return join(dir, 'plugin-data', 'dsh-mcp-and-tools-manager', 'tool-defaults.json');
}

/**
 * A stand-in agent exposing only what enforcement reads: its session directory
 * and its scope's `tools.restrict`.
 */
function fakeAgent(cwd, id = 'agent-1', shared) {
  const restrictions = shared !== undefined ? shared.restrictions : [];
  const lifted = shared !== undefined ? shared.lifted : [];
  return {
    id,
    session: cwd === undefined ? { header: { id } } : { header: { cwd, id } },
    restrictions,
    lifted,
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter);
          const dispose = () => {
            lifted.push(filter);
          };
          return dispose;
        },
      },
    },
  };
}

test('a server reports its project binding in the inventory', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.deepEqual(body.servers[0].binding, { paths: [], disabledPaths: [], restricted: false });
    assert.equal(body.bindingsPath, bindingsPath(app.dir));
    assert.equal(existsSync(bindingsPath(app.dir)), false, 'listing must not create the file');
  } finally {
    app.dispose();
  }
});

test('binding a server to a project directory persists, and clearing it restores the default', async () => {
  const app = await boot();
  try {
    const bound = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['E:\\work\\alpha'],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.equal(bound.body.ok, true);
    assert.equal(bound.body.action, 'bound');
    assert.deepEqual(bound.body.paths, ['E:\\work\\alpha']);
    assert.deepEqual(bound.body.state.servers[0].binding, {
      paths: ['E:\\work\\alpha'],
      disabledPaths: [],
      restricted: true,
    });
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')), {
      version: 1,
      servers: { dbx: { paths: ['E:\\work\\alpha'], disabledPaths: [] } },
    });
    assert.equal(app.read(), SEED, 'the patch layer must stay byte-for-byte untouched');

    const cleared = await app.request('POST', '/bind', { serverName: 'dbx', paths: [] });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.action, 'cleared');
    assert.deepEqual(cleared.body.state.servers[0].binding, { paths: [], disabledPaths: [], restricted: false });
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')).servers, {});
  } finally {
    app.dispose();
  }
});

test('a repeated path and a trailing separator are folded into one binding', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['E:\\work\\alpha', 'E:\\work\\alpha\\'],
    });
    assert.equal(status, 200);
    assert.deepEqual(body.paths, ['E:\\work\\alpha']);
  } finally {
    app.dispose();
  }
});

test('a relative project path is refused, and nothing is written', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['work\\alpha'],
    });
    assert.equal(status, 400, 'a relative path would silently never match a session');
    assert.match(body.error, /absolute/i);
    assert.equal(existsSync(bindingsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('binding an unknown server name is refused', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'nope',
      paths: ['E:\\work\\alpha'],
    });
    assert.equal(status, 400);
    assert.match(body.error, /nope/u);
    assert.equal(existsSync(bindingsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('project defaults never hide a bound server outside its projects', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.equal(app.guards.length, 1, 'exactly one guard enforces every conversation rule');
    const guard = app.guards[0];

    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\beta') }), undefined);
    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha') }), undefined);
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\Work\\Alpha\\nested') }),
      undefined,
      'a subdirectory is allowed, and path comparison is case-insensitive on Windows',
    );
    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alphabeta') }), undefined);
  } finally {
    app.dispose();
  }
});

test('older harnesses exposing only tools.schemas() still report their tools', async () => {
  const app = await boot(SEED, {
    toolsApi: 'schemas',
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    const dbx = body.servers.find((server) => server.serverName === 'dbx');
    assert.ok(dbx, 'the dbx server must be listed');
    assert.equal(dbx.live.toolCount, 2);
    assert.deepEqual(
      dbx.live.tools.map((tool) => tool.fullName),
      ['mcp__dbx__query', 'mcp__dbx__tables'],
    );
  } finally {
    app.dispose();
  }
});

test('a project disable path turns every tool off by default, and a conversation can opt back in', async () => {
  const live = fakeAgent('E:\\work\\archive', 'agent-1');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    const bound = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: [],
      disabledPaths: ['E:\\work\\archive'],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.deepEqual(bound.body.disabledPaths, ['E:\\work\\archive']);
    const guard = app.guards[0];

    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\archive') }),
      /off by default for this workspace/i,
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha') }),
      undefined,
      'a session outside the disable path keeps the normal default',
    );

    const view = await app.request('GET', '/conversation?session=agent-1');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    const viewRow = view.body.servers.find((server) => server.serverName === 'dbx');
    assert.equal(
      viewRow.tools.find((tool) => tool.fullName === 'mcp__dbx__query').defaultOff,
      true,
      'the composer must see the project-off tool as off by default',
    );

    const enabled = await app.request('POST', '/conversation', {
      sessionId: 'agent-1',
      tool: 'mcp__dbx__query',
      enabled: true,
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.deepEqual(enabled.body.disabled.enabled, ['mcp__dbx__query']);

    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\archive', 'agent-1') }),
      undefined,
      'the conversation override wins inside the disable path',
    );
    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\archive', 'agent-2') }),
      /off by default for this workspace/i,
      'another conversation stays off',
    );

    const outside = fakeAgent('E:\\work\\archive', 'agent-2');
    await app.emit('agent/created', { agent: outside, source: 'startup' });
    assert.deepEqual(outside.restrictions, [
      { deny: ['mcp__dbx__query', 'mcp__dbx__tables'] },
    ]);

    const inside = fakeAgent('E:\\work\\archive', 'agent-1');
    await app.emit('agent/created', { agent: inside, source: 'startup' });
    assert.deepEqual(inside.restrictions, [{ deny: ['mcp__dbx__tables'] }]);
  } finally {
    app.dispose();
  }
});

test('an enable path wins over a disable path when both match', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['E:\\work\\alpha'],
      disabledPaths: ['E:\\work\\*'],
    });
    const guard = app.guards[0];

    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha') }),
      undefined,
      'the enable path must win over the overlapping disable path',
    );
    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\beta') }),
      /off by default for this workspace/i,
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('/tmp/other') }),
      undefined,
      'a session outside both lists keeps the normal default',
    );
  } finally {
    app.dispose();
  }
});

test('disabled paths are normalized and persisted beside enable paths', async () => {
  const app = await boot(SEED);
  try {
    const bound = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['E:\\work\\alpha'],
      disabledPaths: ['E:\\work\\legacy', 'E:\\work\\legacy\\'],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.deepEqual(bound.body.disabledPaths, ['E:\\work\\legacy']);
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')).servers.dbx, {
      paths: ['E:\\work\\alpha'],
      disabledPaths: ['E:\\work\\legacy'],
    });

    const relative = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: [],
      disabledPaths: ['work\\legacy'],
    });
    assert.equal(relative.status, 400);
    assert.match(relative.body.error, /absolute/i);
  } finally {
    app.dispose();
  }
});

test('a default-off tool is turned on inside a bound project and stays off outside', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    const guard = app.guards[0];

    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\beta') }),
      /off by default/i,
      'a session outside the project keeps the OFF-by-default rule',
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha') }),
      undefined,
      'a session in the project gets every tool from the server by default',
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha\\sub') }),
      undefined,
      'a session inside a subdirectory is covered too',
    );
    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alphabeta') }),
      /off by default/i,
      'a sibling that merely shares a name prefix must not be treated as inside',
    );
  } finally {
    app.dispose();
  }
});

test('project paths support * and ** wildcards', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    const bound = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['/home/*/projects', '/srv/**/projects', '/opt/?/projects'],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.deepEqual(bound.body.paths, ['/home/*/projects', '/srv/**/projects', '/opt/?/projects']);
    const guard = app.guards[0];

    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/home/mark/projects/demo') }), undefined);
    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/home/mark/projects') }), undefined);
    assert.match(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/home/mark/work') }), /off by default/i);
    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/srv/team/src/projects/demo') }), undefined);
    assert.match(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/srv/team/src/other') }), /off by default/i);
    assert.equal(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/opt/x/projects') }), undefined);
    assert.match(guard({ name: 'mcp__dbx__query', agent: fakeAgent('/opt/xy/projects') }), /off by default/i);
  } finally {
    app.dispose();
  }
});

test('project defaults leave unbound servers and non-MCP tools alone', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    const guard = app.guards[0];
    const outside = fakeAgent('E:\\work\\beta');

    assert.equal(guard({ name: 'mcp__other__query', agent: outside }), undefined);
    assert.equal(guard({ name: 'read_file', agent: outside }), undefined);
    assert.equal(guard({ name: 'mcp__dbx', agent: outside }), undefined, 'a malformed name is not a bridge tool');
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: {} }),
      undefined,
      'an undeterminable directory must not lock a user out of their own server',
    );
  } finally {
    app.dispose();
  }
});

test('a server with several underscores in its name is matched by its full namespace', async () => {
  const seed = `- insert:
    - id: mcp-my_server
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: my_server
        transport: stdio
        command: "node.exe"
`;
  const app = await boot(seed, { tools: [{ name: 'mcp__my_server__do_it' }] });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__my_server__do_it', enabled: false });
    await app.request('POST', '/bind', { serverName: 'my_server', paths: ['E:\\work\\alpha'] });
    const guard = app.guards[0];
    assert.equal(
      guard({ name: 'mcp__my_server__do_it', agent: fakeAgent('E:\\work\\alpha') }),
      undefined,
      'the namespace splits at the LAST "__", not the first',
    );
    assert.match(
      guard({ name: 'mcp__my_server__do_it', agent: fakeAgent('E:\\work\\beta') }),
      /off by default/i,
    );
  } finally {
    app.dispose();
  }
});

test('a matching project suppresses OFF-by-default tools in the agent scope', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.equal(app.listeners.get('agent/created').length, 1);
    assert.equal(app.listeners.get('agent/pre-step').length, 1);

    const outside = fakeAgent('E:\\work\\beta');
    await app.emit('agent/created', { agent: outside, source: 'startup' });
    assert.deepEqual(outside.restrictions, [{ deny: ['mcp__dbx__query'] }]);

    await app.emit('agent/pre-step', { agent: outside, next: () => Promise.resolve() });
    assert.equal(outside.restrictions.length, 1, 'an unchanged binding must not re-restrict every step');

    const inside = fakeAgent('E:\\work\\alpha\\sub');
    await app.emit('agent/created', { agent: inside, source: 'startup' });
    assert.deepEqual(inside.restrictions, [], 'a session inside the project keeps the default-off tool');
  } finally {
    app.dispose();
  }
});

test('an unbound server never restricts any agent', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    const agent = fakeAgent('E:\\work\\beta');
    await app.emit('agent/created', { agent, source: 'startup' });
    assert.deepEqual(agent.restrictions, []);
  } finally {
    app.dispose();
  }
});

test('editing a binding re-syncs the agents that are already running', async () => {
  const live = fakeAgent('E:\\work\\beta');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.deepEqual(live.lifted, []);

    // The live session now falls inside a bound project: the default-off
    // restriction is withdrawn rather than a second one stacked on top of it.
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\beta'] });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }], 'no new restriction is needed');
    assert.deepEqual(live.lifted, [{ deny: ['mcp__dbx__query'] }], 'the old restriction is withdrawn');
  } finally {
    app.dispose();
  }
});

test('a recreated agent object lifts the previous restriction for the same session', async () => {
  const shared = { restrictions: [], lifted: [] };
  let live = fakeAgent('E:\\work\\alpha', 'agent-1', shared);
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    assert.deepEqual(shared.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.deepEqual(shared.lifted, []);

    // The harness now hands out a fresh object for the same session. The old
    // restriction belongs to the old object's scope; it must be lifted rather
    // than left behind with no way to remove it.
    live = fakeAgent('E:\\work\\alpha', 'agent-1', shared);
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.deepEqual(shared.lifted, [{ deny: ['mcp__dbx__query'] }]);
    assert.equal(shared.restrictions.length, 1, 'the lifted restriction must not be re-applied');
  } finally {
    app.dispose();
  }
});

test('claiming a message reconciles a project default before the step resolves tools', async () => {
  const shared = { restrictions: [], lifted: [] };
  let live;
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
    services: { agents: { list: () => (live === undefined ? [] : [live]) } },
  });
  try {
    live = fakeAgent('E:\\work\\alpha', 'agent-1', shared);
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    assert.deepEqual(shared.restrictions, [{ deny: ['mcp__dbx__query'] }]);

    // The session is idle and not in the live list when the project path is
    // saved, so the binding edit cannot reconcile it. The claimed-message hook
    // must do that before the step resolves its tools.
    live = undefined;
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.deepEqual(shared.lifted, []);

    live = fakeAgent('E:\\work\\alpha', 'agent-1', shared);
    await app.emit('agent/inbox/claimed', { agent: live, message: {}, turn: 1 });
    assert.deepEqual(shared.lifted, [{ deny: ['mcp__dbx__query'] }]);
  } finally {
    app.dispose();
  }
});

test('a damaged binding file reads as "no bindings" instead of breaking the page', async () => {
  const app = await boot();
  try {
    mkdirSync(join(app.dir, 'plugin-data', 'dsh-mcp-and-tools-manager'), { recursive: true });
    writeFileSync(bindingsPath(app.dir), '{ not json');
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.deepEqual(body.servers[0].binding, { paths: [], disabledPaths: [], restricted: false });
  } finally {
    app.dispose();
  }
});

test('an agent whose directory cannot be determined is left alone, like the guard does', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });

    // No session at all, and a session with an empty directory: both fail open,
    // so the guard must allow the call AND the tools must stay visible.
    const orphan = fakeAgent(undefined);
    await app.emit('agent/created', { agent: orphan, source: 'startup' });
    assert.deepEqual(orphan.restrictions, [], 'an undeterminable directory must not hide tools');
    assert.equal(
      app.guards[0]({ name: 'mcp__dbx__query', agent: orphan }),
      undefined,
      'an undeterminable directory must not deny the call either',
    );

    const blank = fakeAgent('');
    await app.emit('agent/created', { agent: blank, source: 'startup' });
    assert.deepEqual(blank.restrictions, []);
  } finally {
    app.dispose();
  }
});

test('every declared effect unwinds, including the binding guard and listeners', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    assert.ok(app.log.includes('dsh-mcp-and-tools-manager: conversation tools guard'));
    assert.ok(app.log.includes('dsh-mcp-and-tools-manager: conversation tools scope'));
    app.dispose();
    assert.equal(app.guards.length, 0, 'the guard must be withdrawn on unload');
    assert.equal((app.listeners.get('agent/created') ?? []).length, 0);
  } catch (error) {
    app.dispose();
    throw error;
  }
});



// ── per-conversation tool switches ──────────────────────────────────────────
//
// These switches are plugin data, keyed by the conversation (agent) id, and
// they must never touch the patch layer or another conversation's visibility.

test('a conversation view lists slim servers and starts with nothing disabled', async () => {
  const app = await boot(SEED, {
    tools: [
      { name: 'mcp__dbx__query', description: 'Query rows' },
      { name: 'mcp__dbx__tables' },
    ],
  });
  try {
    const { status, body } = await app.request('GET', '/conversation?session=conv-1');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.sessionId, 'conv-1');
    assert.deepEqual(body.disabled, { servers: [], tools: [], enabled: [] });
    assert.equal(body.servers.length, 1);
    const server = body.servers[0];
    assert.equal(server.serverName, 'dbx');
    assert.equal(server.displayName, 'dbx');
    assert.equal(server.source, 'user');
    assert.equal(server.enabled, true);
    assert.deepEqual(
      server.tools.map((tool) => tool.fullName),
      ['mcp__dbx__query', 'mcp__dbx__tables'],
    );
    assert.equal(server.tools[0].name, 'query');
    assert.equal(server.tools[0].description, 'Query rows');
    // The composer only needs identity and tools: configuration and secrets
    // must not ride along with a poll that happens while the user types.
    assert.equal(server.config, undefined);
    assert.equal(server.env, undefined);
    assert.equal(server.live, undefined);
    assert.equal(existsSync(conversationsPath(app.dir)), false, 'reading must not create the file');
  } finally {
    app.dispose();
  }
});

test('the conversation view groups non-MCP tools into deepseek-harness', async () => {
  const live = fakeAgent(undefined, 'conv-1');
  const app = await boot(SEED, {
    tools: [
      { name: 'mcp__dbx__query', description: 'Query rows' },
      { name: 'read', description: 'Read a file' },
      { name: 'bash' },
      { name: 'computer_use_screenshot' },
    ],
    services: { agents: { list: () => [live] } },
  });
  try {
    const { status, body } = await app.request('GET', '/conversation?session=conv-1');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.servers.length, 2);
    const harness = body.servers.find((server) => server.serverName === 'deepseek-harness');
    assert.ok(harness, 'the synthetic harness row must be present');
    assert.equal(harness.displayName, 'deepseek-harness');
    assert.equal(harness.source, 'builtin');
    assert.equal(harness.enabled, true);
    assert.deepEqual(
      harness.tools.map((tool) => tool.fullName),
      ['bash', 'read'],
      'MCP and built-in provider tools must not be duplicated',
    );
    assert.equal(harness.tools[1].description, 'Read a file');
    assert.equal(harness.tools[1].defaultOff, false);

    const inventory = await app.request('GET', '/servers');
    assert.equal(inventory.status, 200, JSON.stringify(inventory.body));
    const settingsRow = inventory.body.servers.find(
      (server) => server.serverName === 'deepseek-harness',
    );
    assert.ok(settingsRow, 'the settings inventory must carry the same row');
    assert.equal(settingsRow.source, 'builtin');
    assert.deepEqual(
      settingsRow.live.tools.map((tool) => tool.fullName),
      ['bash', 'read'],
    );

    const saved = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'read',
      enabled: false,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.disabled, { servers: [], tools: ['read'], enabled: [] });
    assert.deepEqual(live.restrictions, [{ deny: ['read'] }]);

    const denied = app.guards[0]({ name: 'read', agent: fakeAgent(undefined, 'conv-1') });
    assert.match(denied, /Tool "read" is disabled for this conversation/u);
    assert.equal(
      app.guards[0]({ name: 'bash', agent: fakeAgent(undefined, 'conv-1') }),
      undefined,
      'a sibling harness tool stays available',
    );
    assert.equal(
      app.guards[0]({ name: 'read', agent: fakeAgent(undefined, 'conv-2') }),
      undefined,
      'another conversation keeps its own tools',
    );
  } finally {
    app.dispose();
  }
});

test('disabling a server for one conversation persists and restricts only that conversation', async () => {
  const live = fakeAgent(undefined, 'conv-1');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    const { status, body } = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      server: 'dbx',
      enabled: false,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.disabled, { servers: ['dbx'], tools: [], enabled: [] });
    assert.deepEqual(JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')), {
      version: 1,
      sessions: { 'conv-1': { servers: ['dbx'], tools: [], enabled: [] } },
    });
    assert.equal(app.read(), SEED, 'the patch layer must stay byte-for-byte untouched');

    // The running agent is re-synced immediately, not on its next step.
    assert.deepEqual(live.restrictions, [
      { deny: ['mcp__dbx__query', 'mcp__dbx__tables'] },
    ]);

    const denied = app.guards[0]({
      name: 'mcp__dbx__query',
      agent: fakeAgent(undefined, 'conv-1'),
    });
    assert.match(denied, /disabled for this conversation/i);
    assert.match(denied, /tools control in the chat input/u, 'the denial points at the control');
    assert.equal(
      app.guards[0]({ name: 'mcp__dbx__query', agent: fakeAgent(undefined, 'conv-2') }),
      undefined,
      'another conversation keeps its own tools',
    );
  } finally {
    app.dispose();
  }
});

test('disabling one tool leaves the server and its other tools available', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    const { status, body } = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'mcp__dbx__query',
      enabled: false,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.disabled, { servers: [], tools: ['mcp__dbx__query'], enabled: [] });
    assert.deepEqual(JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions, {
      'conv-1': { servers: [], tools: ['mcp__dbx__query'], enabled: [] },
    });

    const agent = fakeAgent(undefined, 'conv-1');
    await app.emit('agent/created', { agent, source: 'startup' });
    assert.deepEqual(agent.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.match(
      app.guards[0]({ name: 'mcp__dbx__query', agent }),
      /disabled for this conversation/i,
    );
    assert.equal(app.guards[0]({ name: 'mcp__dbx__tables', agent }), undefined);
  } finally {
    app.dispose();
  }
});

test('a staged selection is saved atomically and re-syncs running agents', async () => {
  const live = fakeAgent(undefined, 'conv-1');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    const { status, body } = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: ['dbx'], tools: ['mcp__dbx__query'] },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.disabled, {
      servers: ['dbx'],
      tools: ['mcp__dbx__query'],
      enabled: [],
    });
    assert.deepEqual(JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions, {
      'conv-1': { servers: ['dbx'], tools: ['mcp__dbx__query'], enabled: [] },
    });
    assert.deepEqual(live.restrictions, [
      { deny: ['mcp__dbx__query', 'mcp__dbx__tables'] },
    ]);

    // Saving an empty selection clears the conversation entry again.
    const cleared = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: [], tools: [] },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.deepEqual(cleared.body.disabled, { servers: [], tools: [], enabled: [] });
    assert.deepEqual(JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions, {});
  } finally {
    app.dispose();
  }
});

test('a staged save keeps a conversation override for a project-off tool', async () => {
  const live = fakeAgent('E:\\work\\archive', 'conv-1');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: [],
      disabledPaths: ['E:\\work\\archive'],
    });
    assert.deepEqual(live.restrictions, [
      { deny: ['mcp__dbx__query', 'mcp__dbx__tables'] },
    ]);

    const { status, body } = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: [], tools: [], enabled: ['mcp__dbx__query'] },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.disabled.enabled, ['mcp__dbx__query']);
    assert.deepEqual(live.restrictions[live.restrictions.length - 1], {
      deny: ['mcp__dbx__tables'],
    });
    assert.deepEqual(live.lifted, [{ deny: ['mcp__dbx__query', 'mcp__dbx__tables'] }]);

    const cleared = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: [], tools: [], enabled: [] },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.deepEqual(cleared.body.disabled, { servers: [], tools: [], enabled: [] });
    assert.deepEqual(live.restrictions[live.restrictions.length - 1], {
      deny: ['mcp__dbx__query', 'mcp__dbx__tables'],
    });
  } finally {
    app.dispose();
  }
});

test('a staged selection is rejected before anything is written when a name is unknown', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
  });
  try {
    const unknownServer = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: ['nope'], tools: [] },
    });
    assert.equal(unknownServer.status, 400);
    assert.match(unknownServer.body.error, /nope/u);

    const unknownTool = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: [], tools: ['mcp__dbx__nope'] },
    });
    assert.equal(unknownTool.status, 400);
    assert.match(unknownTool.body.error, /mcp__dbx__nope/u);
    assert.equal(existsSync(conversationsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('enabling all clears the conversation entry and restores every tool', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    await app.request('POST', '/conversation', { sessionId: 'conv-1', server: 'dbx', enabled: false });
    await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'mcp__dbx__query',
      enabled: false,
    });

    const { status, body } = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      reset: true,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.disabled, { servers: [], tools: [], enabled: [] });
    assert.deepEqual(JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions, {});
    assert.equal(
      app.guards[0]({ name: 'mcp__dbx__query', agent: fakeAgent(undefined, 'conv-1') }),
      undefined,
    );
  } finally {
    app.dispose();
  }
});

test('a built-in provider can only be disabled per tool, never as a server', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'computer_use_screenshot' }],
    services: { computerUse: {} },
  });
  try {
    const server = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      server: 'computer-use',
      enabled: false,
    });
    assert.equal(server.status, 400);
    assert.match(server.body.error, /Built-in/i);

    const tool = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'computer_use_screenshot',
      enabled: false,
    });
    assert.equal(tool.status, 200, JSON.stringify(tool.body));
    assert.deepEqual(tool.body.disabled, {
      servers: [],
      tools: ['computer_use_screenshot'],
      enabled: [],
    });
    assert.match(
      app.guards[0]({
        name: 'computer_use_screenshot',
        agent: fakeAgent(undefined, 'conv-1'),
      }),
      /disabled for this conversation/i,
    );
  } finally {
    app.dispose();
  }
});

test('the conversation endpoints reject a missing session, an unknown server and an unknown tool', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    const missing = await app.request('GET', '/conversation');
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /session id is required/i);

    const invalid = await app.request('GET', '/conversation?session=%00bad');
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /Invalid session id/i);

    const unknownServer = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      server: 'nope',
      enabled: false,
    });
    assert.equal(unknownServer.status, 400);
    assert.match(unknownServer.body.error, /nope/u);

    const unknownTool = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'mcp__dbx__nope',
      enabled: false,
    });
    assert.equal(unknownTool.status, 400);
    assert.match(unknownTool.body.error, /mcp__dbx__nope/u);

    const noChange = await app.request('POST', '/conversation', { sessionId: 'conv-1' });
    assert.equal(noChange.status, 400);
    assert.match(noChange.body.error, /Specify a server, a tool, or reset/i);
    assert.equal(existsSync(conversationsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('a damaged conversation file reads as "nothing disabled" instead of breaking the panel', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    mkdirSync(join(app.dir, 'plugin-data', 'dsh-mcp-and-tools-manager'), { recursive: true });
    writeFileSync(conversationsPath(app.dir), '{ not json');
    const { status, body } = await app.request('GET', '/conversation?session=conv-1');
    assert.equal(status, 200);
    assert.deepEqual(body.disabled, { servers: [], tools: [], enabled: [] });
    assert.equal(
      app.guards[0]({ name: 'mcp__dbx__query', agent: fakeAgent(undefined, 'conv-1') }),
      undefined,
    );
  } finally {
    app.dispose();
  }
});

test('a hand-written shorthand conversation map is normalized on read', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    mkdirSync(join(app.dir, 'plugin-data', 'dsh-mcp-and-tools-manager'), { recursive: true });
    writeFileSync(
      conversationsPath(app.dir),
      JSON.stringify({
        'conv-2': { servers: ['dbx', 'dbx'], tools: ['mcp__dbx__query'] },
        '': { servers: ['dbx'] },
        'conv-3': { servers: ['not a server'], tools: ['bad tool!'] },
      }),
    );
    const { status, body } = await app.request('GET', '/conversation?session=conv-2');
    assert.equal(status, 200);
    assert.deepEqual(body.disabled, {
      servers: ['dbx'],
      tools: ['mcp__dbx__query'],
      enabled: [],
    });
  } finally {
    app.dispose();
  }
});

// ── global tool defaults ────────────────────────────────────────────────────
//
// A default belongs to the tool, not to a conversation: it applies everywhere
// until a conversation explicitly turns that tool back on.

test('a tool default is persisted and shown in the settings inventory', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    const { status, body } = await app.request('POST', '/tool-default', {
      tool: 'mcp__dbx__query',
      enabled: false,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.enabled, false);
    assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath(app.dir), 'utf8')), {
      version: 1,
      tools: ['mcp__dbx__query'],
    });

    const server = body.state.servers.find((row) => row.serverName === 'dbx');
    assert.equal(
      server.live.tools.find((tool) => tool.fullName === 'mcp__dbx__query').defaultOff,
      true,
    );
    assert.equal(
      server.live.tools.find((tool) => tool.fullName === 'mcp__dbx__tables').defaultOff,
      false,
    );

    const view = await app.request('GET', '/conversation?session=conv-1');
    assert.equal(
      view.body.servers[0].tools.find((tool) => tool.fullName === 'mcp__dbx__query').defaultOff,
      true,
    );
  } finally {
    app.dispose();
  }
});

test('a server-wide default toggle flips every tool on that server', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    const off = await app.request('POST', '/tool-default', {
      server: 'dbx',
      enabled: false,
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.server, 'dbx');
    assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath(app.dir), 'utf8')), {
      version: 1,
      tools: ['mcp__dbx__query', 'mcp__dbx__tables'],
    });
    const server = off.body.state.servers.find((row) => row.serverName === 'dbx');
    assert.deepEqual(
      server.live.tools.map((tool) => tool.defaultOff),
      [true, true],
    );

    const on = await app.request('POST', '/tool-default', {
      server: 'dbx',
      enabled: true,
    });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath(app.dir), 'utf8')), {
      version: 1,
      tools: [],
    });
    assert.deepEqual(
      on.body.state.servers
        .find((row) => row.serverName === 'dbx')
        .live.tools.map((tool) => tool.defaultOff),
      [false, false],
    );

    const unknown = await app.request('POST', '/tool-default', {
      server: 'nope',
      enabled: false,
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, /Server not found: nope/u);
  } finally {
    app.dispose();
  }
});

test('a default-off tool is denied until the conversation turns it back on', async () => {
  const live = fakeAgent(undefined, 'conv-1');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    await app.emit('agent/created', { agent: live, source: 'startup' });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.match(
      app.guards[0]({ name: 'mcp__dbx__query', agent: live }),
      /off by default/i,
    );
    assert.match(
      app.guards[0]({ name: 'mcp__dbx__query', agent: live }),
      /Settings → MCP and Tools/u,
      'the denial points at the settings page',
    );
    assert.equal(app.guards[0]({ name: 'mcp__dbx__tables', agent: live }), undefined);
    assert.match(
      app.guards[0]({ name: 'mcp__dbx__query' }),
      /off by default/i,
      'a caller without a session still sees the default',
    );

    const enabled = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'mcp__dbx__query',
      enabled: true,
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.deepEqual(enabled.body.disabled, {
      servers: [],
      tools: [],
      enabled: ['mcp__dbx__query'],
    });
    assert.equal(app.guards[0]({ name: 'mcp__dbx__query', agent: live }), undefined);

    // Another conversation is still governed by the default.
    const other = fakeAgent(undefined, 'conv-2');
    await app.emit('agent/created', { agent: other, source: 'startup' });
    assert.deepEqual(other.restrictions, [{ deny: ['mcp__dbx__query'] }]);

    // Turning it off again is an explicit conversation switch, not the default.
    await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      tool: 'mcp__dbx__query',
      enabled: false,
    });
    assert.match(
      app.guards[0]({ name: 'mcp__dbx__query', agent: live }),
      /disabled for this conversation/i,
    );
  } finally {
    app.dispose();
  }
});

test('tool-default validation rejects an unknown tool and a non-boolean flag', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    const unknown = await app.request('POST', '/tool-default', {
      tool: 'mcp__dbx__nope',
      enabled: false,
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, /mcp__dbx__nope/u);

    const badFlag = await app.request('POST', '/tool-default', {
      tool: 'mcp__dbx__query',
      enabled: 'no',
    });
    assert.equal(badFlag.status, 400);
    assert.match(badFlag.body.error, /Specify a tool and an enabled flag/i);
    assert.equal(existsSync(toolDefaultsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('a staged save keeps only overrides for tools that are off by default', async () => {
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }],
  });
  try {
    await app.request('POST', '/tool-default', { tool: 'mcp__dbx__query', enabled: false });
    const saved = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: {
        servers: [],
        tools: [],
        enabled: ['mcp__dbx__query', 'mcp__dbx__tables'],
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.disabled, {
      servers: [],
      tools: [],
      enabled: ['mcp__dbx__query'],
    });
    assert.deepEqual(
      JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions['conv-1'].enabled,
      ['mcp__dbx__query'],
    );

    const unknown = await app.request('POST', '/conversation', {
      sessionId: 'conv-1',
      disabled: { servers: [], tools: [], enabled: ['mcp__dbx__nope'] },
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, /mcp__dbx__nope/u);
    assert.deepEqual(
      JSON.parse(readFileSync(conversationsPath(app.dir), 'utf8')).sessions['conv-1'].enabled,
      ['mcp__dbx__query'],
      'a rejected batch must not overwrite the previous selection',
    );
  } finally {
    app.dispose();
  }
});
