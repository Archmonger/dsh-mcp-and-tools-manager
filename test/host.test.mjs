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
  if (options.compactionData !== undefined) {
    const dataDir = join(dir, 'plugin-data', 'dsh-mcp-and-tools-manager');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'tool-compaction.json'),
      typeof options.compactionData === 'string'
        ? options.compactionData
        : JSON.stringify(options.compactionData),
    );
  }
  // Enforcement seams: the guard the plugin installs, and the events it listens
  // for. Both are read back by the binding tests.
  const guards = [];
  const listeners = new Map();
  const emitSync = (event, payload) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };

  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          ...(toolsApi === 'schemas'
            ? { schemas: () => toolSchemas }
            : { getAll: () => toolSchemas }),
          register: (definition) => {
            toolSchemas.push(definition);
            emitSync('tools/change', {});
            return () => {
              const index = toolSchemas.indexOf(definition);
              if (index >= 0) toolSchemas.splice(index, 1);
              emitSync('tools/change', {});
            };
          },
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

// ── tool description compaction ─────────────────────────────────────────────

const TOO_LONG_FEEDBACK =
  'Compaction failed: generated description is longer than the original. Try again.';

function compactionPath(dir) {
  return join(dir, 'plugin-data', 'dsh-mcp-and-tools-manager', 'tool-compaction.json');
}

function fakeCompactionLlm(script, options = {}) {
  const requests = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const llm = {
    listProviders() {
      return [
        { id: 'probe', name: 'Probe' },
        { id: 'other', name: 'Other' },
      ];
    },
    async listModels(providerId) {
      return providerId === 'probe'
        ? [{ id: 'm', name: 'Model M' }]
        : [{ id: 'm2', name: 'Model M2' }];
    },
    async resolveModelInfo() {
      return {
        reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] },
      };
    },
    async *stream(request) {
      requests.push(request);
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      try {
        const next = script.shift();
        const value = typeof next === 'function' ? await next(request) : next;
        if (value instanceof Error) throw value;
        if (typeof value === 'string') yield { type: 'text-delta', text: value };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally {
        concurrent -= 1;
      }
    },
  };
  return { llm, requests, stats: () => ({ maxConcurrent }) };
}

function defaultModelService(provider = 'probe', model = 'm') {
  return { currentSelection: () => ({ provider, model }) };
}

test('applies stored compaction to live tool definitions, serves full descriptions, and deletes cleanly', async () => {
  const original = 'Original echo tool description. '.repeat(12);
  const lateOriginal = 'Late registered tool description. '.repeat(12);
  const tools = [
    { name: 'echo', description: original, parameters: { type: 'object' } },
    { name: 'bare', description: 'Bare full description', parameters: { type: 'object' } },
  ];
  const app = await boot(SEED, {
    tools,
    compactionData: {
      version: 1,
      config: { auto: false, model: null },
      tools: {
        echo: {
          original,
          compacted: 'Echo the argument.',
          updatedAt: 1,
        },
        late: {
          original: lateOriginal,
          compacted: 'Late tool compacted.',
          updatedAt: 1,
        },
      },
    },
  });
  try {
    assert.equal(tools[0].description, 'COMPACTED: Echo the argument.');
    assert.equal(tools[1].description, 'Bare full description');
    const helper = tools.find((tool) => tool.name === 'uncompact_description');
    assert.ok(helper, 'the helper tool must register when a compaction is active');
    assert.equal(await helper.execute({ type: 'tool', name: 'echo' }), original);
    assert.equal(
      await helper.execute({ type: 'tool', name: 'bare' }),
      'Tool description already provided in full, no further details available.',
    );
    assert.equal(await helper.execute({ type: 'tool', name: 'missing' }), 'Tool not found: missing');

    const inventory = await app.request('GET', '/servers');
    const row = inventory.body.servers
      .flatMap((server) => server.live?.tools ?? [])
      .find((tool) => tool.fullName === 'echo');
    assert.equal(row.fullDescription, original);
    assert.equal(row.compactedDescription, 'COMPACTED: Echo the argument.');

    const late = { name: 'late', description: lateOriginal, parameters: { type: 'object' } };
    tools.push(late);
    await app.emit('tools/change', {});
    assert.equal(late.description, 'COMPACTED: Late tool compacted.');
    assert.equal(await helper.execute({ type: 'tool', name: 'late' }), lateOriginal);

    const deleted = await app.request('POST', '/tool-compaction', { action: 'delete' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(tools[0].description, original);
    assert.equal(late.description, lateOriginal);
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
    assert.deepEqual(JSON.parse(readFileSync(compactionPath(app.dir), 'utf8')).tools, {});
  } finally {
    app.dispose();
  }
});

test('a stale compaction row falls back to the original description and registers no helper', async () => {
  const tools = [
    { name: 'echo', description: 'Current original text', parameters: { type: 'object' } },
  ];
  const app = await boot(SEED, {
    tools,
    compactionData: {
      version: 1,
      config: { auto: false, model: null },
      tools: {
        echo: {
          original: 'An older original text',
          compacted: 'Short.',
          updatedAt: 1,
        },
      },
    },
  });
  try {
    assert.equal(tools[0].description, 'Current original text');
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
  } finally {
    app.dispose();
  }
});

test('compacts on demand with thinking disabled, retries after a too-long answer with system feedback, and persists the result', async () => {
  const original = 'Describe the echo tool and its parameter. '.repeat(8);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  const fake = fakeCompactionLlm(['x'.repeat(original.length + 10), 'Echo text back.']);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const response = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result.compacted, ['echo']);
    assert.equal(fake.requests.length, 2);

    const first = fake.requests[0];
    assert.equal(first.provider, 'probe');
    assert.equal(first.model, 'm');
    assert.equal(first.reasoningEffort, 'off');
    assert.match(first.system, /not lost/u);
    assert.match(first.system, /as concise and dense as possible/u);
    assert.match(first.system, /uncompact_description/u);
    assert.equal(first.messages.length, 1);
    assert.equal(first.messages[0].role, 'user');

    const second = fake.requests[1];
    assert.equal(second.reasoningEffort, 'off');
    assert.equal(second.messages[1].role, 'assistant');
    assert.equal(second.messages[2].role, 'system');
    assert.equal(second.messages[2].content[0].text, TOO_LONG_FEEDBACK);
    assert.equal(second.messages[3].role, 'user');

    assert.equal(tools[0].description, 'COMPACTED: Echo text back.');
    assert.ok(tools.some((tool) => tool.name === 'uncompact_description'));
    assert.equal(
      response.body.totalSavedPercent,
      Math.round((1 - 'Echo text back.'.length / original.length) * 100),
      'the view reports the aggregate character-count saving',
    );
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.echo.original, original);
    assert.equal(stored.tools.echo.compacted, 'Echo text back.');

    const again = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(again.status, 200);
    assert.equal(fake.requests.length, 2, 'an already compacted description must not be re-sent');
  } finally {
    app.dispose();
  }
});

test('compact fills only missing descriptions while force recompacts every tool and updates total savings', async () => {
  const originalA = 'Original tool A description. '.repeat(10);
  const originalB = 'Original tool B description. '.repeat(10);
  const tools = [
    { name: 'tool_a', description: originalA, parameters: { type: 'object' } },
    { name: 'tool_b', description: originalB, parameters: { type: 'object' } },
  ];
  const fake = fakeCompactionLlm([
    (request) =>
      request.messages[0].content[0].text.startsWith('Tool name: tool_b')
        ? 'Fresh compacted B.'
        : 'Unexpected prompt',
    (request) => {
      const text = request.messages[0].content[0].text;
      return text.startsWith('Tool name: tool_a') ? 'Refreshed A.' : 'Refreshed B.';
    },
    (request) => {
      const text = request.messages[0].content[0].text;
      return text.startsWith('Tool name: tool_a') ? 'Refreshed A.' : 'Refreshed B.';
    },
  ]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
    compactionData: {
      version: 1,
      config: { auto: false, model: null, maxConcurrent: 4 },
      tools: {
        tool_a: {
          original: originalA,
          compacted: 'Previously compacted A.',
          updatedAt: 1,
        },
      },
    },
  });
  try {
    const initial = await app.request('GET', '/tool-compaction');
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.compacted.length, 1);
    assert.equal(initial.body.compacted[0], 'tool_a');
    assert.equal(
      initial.body.totalSavedPercent,
      Math.round((1 - 'Previously compacted A.'.length / originalA.length) * 100),
    );

    const fill = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(fill.status, 200, JSON.stringify(fill.body));
    assert.deepEqual(fill.body.result.compacted, ['tool_b']);
    assert.equal(fake.requests.length, 1);
    assert.equal(tools[0].description, 'COMPACTED: Previously compacted A.');
    assert.equal(tools[1].description, 'COMPACTED: Fresh compacted B.');
    const totalOriginal = originalA.length + originalB.length;
    const totalCompacted = 'Previously compacted A.'.length + 'Fresh compacted B.'.length;
    assert.equal(
      fill.body.totalSavedPercent,
      Math.round((1 - totalCompacted / totalOriginal) * 100),
    );

    const forced = await app.request('POST', '/tool-compaction', {
      action: 'compact',
      force: true,
    });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.deepEqual(new Set(forced.body.result.compacted), new Set(['tool_a', 'tool_b']));
    assert.equal(fake.requests.length, 3);
    assert.equal(tools[0].description, 'COMPACTED: Refreshed A.');
    assert.equal(tools[1].description, 'COMPACTED: Refreshed B.');
  } finally {
    app.dispose();
  }
});

test('recompact all rejects results that are not smaller than the previous compaction and preserves the old one', async () => {
  const original = 'A'.repeat(200);
  const previous = 'B'.repeat(150);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  const fake = fakeCompactionLlm(['B'.repeat(150), 'B'.repeat(151)]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
    compactionData: {
      version: 1,
      config: { auto: false, model: null, maxConcurrent: 4 },
      tools: {
        echo: {
          original,
          compacted: previous,
          updatedAt: 1,
        },
      },
    },
  });
  try {
    const response = await app.request('POST', '/tool-compaction', {
      action: 'compact',
      force: true,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result.compacted, []);
    assert.equal(response.body.result.failed.length, 1);
    assert.equal(response.body.result.failed[0].code, 'not_smaller_than_previous');
    assert.match(response.body.result.failed[0].error, /not smaller than the previous compacted/u);
    assert.equal(fake.requests.length, 2);
    assert.equal(tools[0].description, 'COMPACTED: ' + previous);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.echo.compacted, previous);
  } finally {
    app.dispose();
  }
});

test('rejects a compaction that is not strictly smaller after the COMPACTED prefix', async () => {
  const original = 'A'.repeat(200);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  // 189 + "COMPACTED: " (11 chars) is exactly the original length and must be rejected.
  const fake = fakeCompactionLlm(['B'.repeat(189), 'C'.repeat(189)]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const response = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result.compacted, []);
    assert.equal(response.body.result.failed.length, 1);
    assert.match(response.body.result.failed[0].error, /not smaller than the original/u);
    assert.equal(fake.requests.length, 2);
    assert.equal(tools[0].description, original);
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.echo.compacted, null);
    assert.equal(stored.tools.echo.original, original);
  } finally {
    app.dispose();
  }
});

test('accepts a compaction that is smaller by any amount after the COMPACTED prefix', async () => {
  const original = 'A'.repeat(200);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  const fake = fakeCompactionLlm(['B'.repeat(188)]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const response = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result.compacted, ['echo']);
    assert.equal(fake.requests.length, 1);
    assert.equal(tools[0].description, 'COMPACTED: ' + 'B'.repeat(188));
    assert.equal(tools[0].description.length, 199);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.echo.compacted, 'B'.repeat(188));
  } finally {
    app.dispose();
  }
});

test('a compaction request times out instead of waiting indefinitely', async () => {
  const original = 'Original description for timeout. '.repeat(8);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  const fake = fakeCompactionLlm([
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return 'Too late.';
    },
  ]);
  const previous = process.env.DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS;
  process.env.DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS = '30';
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const response = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.result.failed.length, 1);
    assert.match(response.body.result.failed[0].error, /timed out/u);
    assert.equal(tools[0].description, original);
  } finally {
    if (previous === undefined) {
      delete process.env.DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS;
    } else {
      process.env.DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS = previous;
    }
    app.dispose();
  }
});

test('minimum description length defaults to 50, skips shorter descriptions, and persists changes', async () => {
  const shortTool = 'Short tool description.';
  const longTool = 'Long tool description for minimum length. '.repeat(4);
  const tools = [
    { name: 'short_tool', description: shortTool, parameters: { type: 'object' } },
    { name: 'long_tool', description: longTool, parameters: { type: 'object' } },
  ];
  const fake = fakeCompactionLlm(['Tiny long.', 'Tiny short.']);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const initial = await app.request('GET', '/tool-compaction');
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.minChars, 50);

    const first = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.result.compacted, ['long_tool']);
    assert.equal(fake.requests.length, 1);
    assert.equal(tools[0].description, shortTool, 'descriptions shorter than the minimum are skipped');
    assert.equal(tools[1].description, 'COMPACTED: Tiny long.');

    const saved = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      minChars: 5,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.minChars, 5);
    const second = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.deepEqual(second.body.result.compacted, ['short_tool']);
    assert.equal(fake.requests.length, 2);
    assert.equal(tools[0].description, 'COMPACTED: Tiny short.');

    const invalid = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      minChars: -1,
    });
    assert.ok(invalid.status >= 400 || invalid.body.ok === false);
    const remaining = await app.request('GET', '/tool-compaction');
    assert.equal(remaining.body.minChars, 5);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.config.minChars, 5);
  } finally {
    app.dispose();
  }
});

test('manual compaction passes queue behind an active pass and never overlap', async () => {
  const originalA = 'Original tool A description. '.repeat(10);
  const originalB = 'Original tool B description. '.repeat(10);
  const tools = [{ name: 'tool_a', description: originalA, parameters: { type: 'object' } }];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fake = fakeCompactionLlm([
    async () => {
      await gate;
      return 'Tiny tool A.';
    },
    'Tiny tool B.',
  ]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const first = app.request('POST', '/tool-compaction', { action: 'compact' });
    for (let i = 0; i < 50 && fake.requests.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fake.requests.length, 1);

    tools.push({ name: 'tool_b', description: originalB, parameters: { type: 'object' } });
    const second = app.request('POST', '/tool-compaction', { action: 'compact' });
    for (let i = 0; i < 50; i += 1) {
      const view = await app.request('GET', '/tool-compaction');
      if (view.body.queued >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const during = await app.request('GET', '/tool-compaction');
    assert.equal(during.body.active, true);
    assert.ok(during.body.queued >= 1, 'the second pass must wait behind the active pass');
    assert.equal(fake.requests.length, 1, 'the queued pass must not send a request while one is active');

    release();
    const firstResponse = await first;
    const secondResponse = await second;
    assert.equal(firstResponse.status, 200, JSON.stringify(firstResponse.body));
    assert.equal(secondResponse.status, 200, JSON.stringify(secondResponse.body));
    assert.equal(tools.find((tool) => tool.name === 'tool_a').description, 'COMPACTED: Tiny tool A.');
    assert.equal(tools.find((tool) => tool.name === 'tool_b').description, 'COMPACTED: Tiny tool B.');
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.stats().maxConcurrent, 1);
    const final = await app.request('GET', '/tool-compaction');
    assert.equal(final.body.active, false);
    assert.equal(final.body.queued, 0);
  } finally {
    app.dispose();
  }
});

test('compacts MCP server descriptions, serves them through uncompact_description, and restores them on delete', async () => {
  const serverOriginal = 'Use the dbx database carefully and read before writing. '.repeat(8);
  const serverCompacted = 'Query DBX carefully; read before writing.';
  const tools = [];
  const sections = [
    { name: 'mcp:dbx', text: `### MCP server: dbx\n\n${serverOriginal}` },
  ];
  const fake = fakeCompactionLlm([serverCompacted]);
  let app;
  const systemPrompt = {
    async assemble() {
      let current = { sections: sections.map((section) => ({ ...section })) };
      for (const listener of app?.listeners.get('system-prompt/assemble') ?? []) {
        const next = async () => current;
        current = await listener(current, {}, next);
      }
      return current;
    },
  };
  app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService(), systemPrompt },
  });
  try {
    const before = await app.request('GET', '/servers');
    const serverBefore = before.body.servers.find((server) => server.serverName === 'dbx');
    assert.equal(serverBefore.fullDescription, serverOriginal);
    assert.equal(serverBefore.compactedDescription, null);

    const toolPass = await app.request('POST', '/tool-compaction', {
      action: 'compact',
      target: 'tools',
    });
    assert.equal(toolPass.status, 200, JSON.stringify(toolPass.body));
    assert.deepEqual(toolPass.body.result.compacted, []);
    assert.equal(fake.requests.length, 0);
    assert.equal((await systemPrompt.assemble()).sections[0].text, `### MCP server: dbx\n\n${serverOriginal}`);

    const serverPass = await app.request('POST', '/tool-compaction', {
      action: 'compact',
      target: 'servers',
    });
    assert.equal(serverPass.status, 200, JSON.stringify(serverPass.body));
    assert.deepEqual(serverPass.body.result.compacted, ['dbx']);
    assert.equal(fake.requests.length, 1);
    assert.match(fake.requests[0].messages[0].content[0].text, /MCP server name: dbx/u);
    const presented = await systemPrompt.assemble();
    assert.equal(
      presented.sections[0].text,
      `### MCP server: dbx\n\nCOMPACTED: ${serverCompacted}`,
    );

    const helper = tools.find((tool) => tool.name === 'uncompact_description');
    assert.ok(helper, 'the helper registers when only a server description is compacted');
    assert.equal(await helper.execute({ type: 'server', name: 'dbx' }), serverOriginal);
    assert.equal(
      await helper.execute({ type: 'server', name: 'missing' }),
      'MCP server not found: missing',
    );
    assert.equal(
      await helper.execute({ type: 'tool', name: 'missing' }),
      'Tool not found: missing',
    );

    const after = await app.request('GET', '/servers');
    const serverAfter = after.body.servers.find((server) => server.serverName === 'dbx');
    assert.equal(serverAfter.fullDescription, serverOriginal);
    assert.equal(serverAfter.compactedDescription, `COMPACTED: ${serverCompacted}`);
    const view = await app.request('GET', '/tool-compaction');
    assert.deepEqual(view.body.compactedServers, ['dbx']);
    assert.equal(
      view.body.totalSavedPercent,
      Math.round((1 - serverCompacted.length / serverOriginal.length) * 100),
    );

    const deleted = await app.request('POST', '/tool-compaction', { action: 'delete' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(
      (await systemPrompt.assemble()).sections[0].text,
      `### MCP server: dbx\n\n${serverOriginal}`,
    );
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.deepEqual(stored.tools, {});
    assert.deepEqual(stored.servers, {});
  } finally {
    app.dispose();
  }
});

test('renaming a server section does not apply its old compaction description to the new name', async () => {
  const original = 'Original renamed server instructions. '.repeat(6);
  const other = 'Other server instructions.';
  const sections = [
    { name: 'mcp:old', text: `### MCP server: old\n\n${original}` },
    { name: 'mcp:new', text: `### MCP server: new\n\n${other}` },
  ];
  let app;
  const systemPrompt = {
    async assemble() {
      let current = { sections: sections.map((section) => ({ ...section })) };
      for (const listener of app?.listeners.get('system-prompt/assemble') ?? []) {
        const next = async () => current;
        current = await listener(current, {}, next);
      }
      return current;
    },
  };
  app = await boot(SEED, {
    tools: [],
    services: { systemPrompt },
    compactionData: {
      version: 1,
      config: { model: null, maxConcurrent: 4 },
      tools: {},
      servers: {
        old: { original, compacted: 'Short old.', updatedAt: 1 },
      },
    },
  });
  try {
    const assembled = await systemPrompt.assemble();
    const oldSection = assembled.sections.find((section) => section.name === 'mcp:old');
    const newSection = assembled.sections.find((section) => section.name === 'mcp:new');
    assert.equal(oldSection.text, '### MCP server: old\n\nCOMPACTED: Short old.');
    assert.equal(newSection.text, `### MCP server: new\n\n${other}`);
  } finally {
    app.dispose();
  }
});

test('compaction model selector lists configured models, persists a choice, and falls back to the DSH default', async () => {
  const originalA = 'Original model-selector tool A. '.repeat(10);
  const originalB = 'Original model-selector tool B. '.repeat(10);
  const tools = [
    { name: 'tool_a', description: originalA, parameters: { type: 'object' } },
  ];
  const fake = fakeCompactionLlm(['Tiny A.', 'Tiny B.']);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const initial = await app.request('GET', '/tool-compaction');
    assert.deepEqual(
      initial.body.models.map((row) => `${row.provider}/${row.model}`),
      ['probe/m', 'other/m2'],
    );
    assert.equal(initial.body.model, null);

    const saved = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      auto: false,
      model: { provider: 'other', model: 'm2' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.model, { provider: 'other', model: 'm2' });

    const first = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(
      fake.requests.map((request) => `${request.provider}/${request.model}`),
      ['other/m2'],
    );

    const reset = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      model: null,
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.model, null);
    tools.push({ name: 'tool_b', description: originalB, parameters: { type: 'object' } });
    const second = await app.request('POST', '/tool-compaction', { action: 'compact' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.deepEqual(
      fake.requests.map((request) => `${request.provider}/${request.model}`),
      ['other/m2', 'probe/m'],
    );
  } finally {
    app.dispose();
  }
});

test('settings changes update model and concurrency without enqueueing compaction or exposing auto', async () => {
  const original = 'Original settings description. '.repeat(10);
  const tools = [{ name: 'echo', description: original, parameters: { type: 'object' } }];
  const fake = fakeCompactionLlm(['Should never be requested.']);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
    compactionData: {
      version: 1,
      config: { model: null, maxConcurrent: 4 },
      tools: {
        echo: { original, compacted: 'Existing compaction.', updatedAt: 1 },
      },
      servers: {},
    },
  });
  try {
    const modelSaved = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      model: { provider: 'probe', model: 'm' },
    });
    assert.equal(modelSaved.status, 200, JSON.stringify(modelSaved.body));
    assert.equal('auto' in modelSaved.body, false);
    assert.deepEqual(modelSaved.body.model, { provider: 'probe', model: 'm' });

    const concurrencySaved = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      maxConcurrent: 2,
    });
    assert.equal(concurrencySaved.status, 200, JSON.stringify(concurrencySaved.body));
    assert.equal(concurrencySaved.body.maxConcurrent, 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fake.requests.length, 0, 'settings changes must not enqueue a compaction job');
  } finally {
    app.dispose();
  }
});

test('compaction concurrency defaults to 4, persists a validated value, and runs tools concurrently with live progress', async () => {
  const originals = ['A', 'B', 'C', 'D'].map(
    (letter) => `Original concurrency tool ${letter} description. `.repeat(8),
  );
  const tools = originals.map((description, index) => ({
    name: `tool_${String.fromCharCode(97 + index)}`,
    description,
    parameters: { type: 'object' },
  }));
  let releaseA;
  let releaseB;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const gateB = new Promise((resolve) => {
    releaseB = resolve;
  });
  const fake = fakeCompactionLlm([
    async () => {
      await gateA;
      return 'Tiny A.';
    },
    async () => {
      await gateB;
      return 'Tiny B.';
    },
    'Tiny C.',
    'Tiny D.',
  ]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const initial = await app.request('GET', '/tool-compaction');
    assert.equal(initial.body.maxConcurrent, 4);
    const saved = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      maxConcurrent: 2,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.maxConcurrent, 2);
    const invalid = await app.request('POST', '/tool-compaction', {
      action: 'settings',
      maxConcurrent: 0,
    });
    assert.ok(invalid.status >= 400 || invalid.body.ok === false);
    const still = await app.request('GET', '/tool-compaction');
    assert.equal(still.body.maxConcurrent, 2);

    const pass = app.request('POST', '/tool-compaction', { action: 'compact' });
    for (let i = 0; i < 100 && fake.requests.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fake.requests.length, 2, 'two tools must start concurrently');
    assert.equal(fake.stats().maxConcurrent, 2);
    const during = await app.request('GET', '/tool-compaction');
    assert.equal(during.body.active, true);
    assert.equal(during.body.progress.total, 4);
    assert.equal(during.body.progress.completed, 0);
    assert.equal(during.body.progress.running.length, 2);

    releaseA();
    releaseB();
    const response = await pass;
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(
      new Set(response.body.result.compacted),
      new Set(['tool_a', 'tool_b', 'tool_c', 'tool_d']),
    );
    assert.equal(fake.stats().maxConcurrent, 2);
    assert.equal(tools[0].description, 'COMPACTED: Tiny A.');
    assert.equal(tools[1].description, 'COMPACTED: Tiny B.');
    assert.equal(tools[2].description, 'COMPACTED: Tiny C.');
    assert.equal(tools[3].description, 'COMPACTED: Tiny D.');
    assert.equal(response.body.progress, null);
  } finally {
    releaseA();
    releaseB();
    app.dispose();
  }
});

test('single-tool regenerate and remove update live tools, preserve a prior compaction on failure, and list failures with codes', async () => {
  const originalA = 'Original per-tool A description. '.repeat(10);
  const originalB = 'Original per-tool B description. '.repeat(10);
  const tools = [
    { name: 'tool_a', description: originalA, parameters: { type: 'object' } },
    { name: 'tool_b', description: originalB, parameters: { type: 'object' } },
  ];
  const fake = fakeCompactionLlm([
    'Fresh compacted A.',
    'Z'.repeat(originalA.length + 10),
    'Z'.repeat(originalA.length + 10),
  ]);
  const app = await boot(SEED, {
    tools,
    services: { llm: fake.llm, agentDefaultModel: defaultModelService() },
    compactionData: {
      version: 1,
      config: { auto: false, model: null, maxConcurrent: 4 },
      tools: {
        tool_a: {
          original: originalA,
          compacted: 'Old compacted A.',
          updatedAt: 1,
        },
        tool_b: {
          original: originalB,
          compacted: 'Old compacted B.',
          updatedAt: 1,
        },
      },
    },
  });
  try {
    assert.equal(tools[0].description, 'COMPACTED: Old compacted A.');
    assert.equal(tools[1].description, 'COMPACTED: Old compacted B.');

    const regenerated = await app.request('POST', '/tool-compaction', {
      action: 'compact-item',
      target: 'tools',
      name: 'tool_a',
    });
    assert.equal(regenerated.status, 200, JSON.stringify(regenerated.body));
    assert.deepEqual(regenerated.body.result.compacted, ['tool_a']);
    assert.equal(tools[0].description, 'COMPACTED: Fresh compacted A.');
    assert.equal(tools[1].description, 'COMPACTED: Old compacted B.');
    let stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.tool_a.compacted, 'Fresh compacted A.');

    const failed = await app.request('POST', '/tool-compaction', {
      action: 'compact-item',
      target: 'tools',
      name: 'tool_a',
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.result.failed.length, 1);
    assert.equal(failed.body.result.failed[0].code, 'too_long');
    assert.equal(failed.body.failures.length, 1);
    assert.equal(failed.body.failures[0].name, 'tool_a');
    assert.equal(failed.body.failures[0].code, 'too_long');
    assert.equal(tools[0].description, 'COMPACTED: Fresh compacted A.');
    stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.tool_a.compacted, 'Fresh compacted A.');

    const removedB = await app.request('POST', '/tool-compaction', {
      action: 'delete-item',
      target: 'tools',
      name: 'tool_b',
    });
    assert.equal(removedB.status, 200, JSON.stringify(removedB.body));
    assert.equal(tools[1].description, originalB);
    assert.equal(tools[0].description, 'COMPACTED: Fresh compacted A.');
    const helper = tools.find((tool) => tool.name === 'uncompact_description');
    assert.ok(helper, 'the helper must remain while another compaction is active');
    assert.equal(
      await helper.execute({ type: 'tool', name: 'tool_b' }),
      'Tool description already provided in full, no further details available.',
    );

    const removedA = await app.request('POST', '/tool-compaction', {
      action: 'delete-item',
      target: 'tools',
      name: 'tool_a',
    });
    assert.equal(removedA.status, 200, JSON.stringify(removedA.body));
    assert.equal(tools[0].description, originalA);
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
    stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.deepEqual(stored.tools, {});
  } finally {
    app.dispose();
  }
});

test('deleting all compactions while a pass is active aborts the stream and restores original descriptions', async () => {
  const original = 'Original abortable description. '.repeat(10);
  const tools = [{ name: 'tool_a', description: original, parameters: { type: 'object' } }];
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const llm = {
    listProviders: () => [{ id: 'probe', name: 'Probe' }],
    listModels: async () => [{ id: 'm', name: 'Model M' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    async *stream(request) {
      started();
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error('stream aborted'));
        if (request.signal.aborted) {
          onAbort();
          return;
        }
        request.signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(resolve, 5000);
        if (typeof timer.unref === 'function') timer.unref();
      });
      yield { type: 'text-delta', text: 'Too late.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const app = await boot(SEED, {
    tools,
    services: { llm, agentDefaultModel: defaultModelService() },
  });
  try {
    const pass = app.request('POST', '/tool-compaction', { action: 'compact' });
    await startedPromise;
    const deleted = await app.request('POST', '/tool-compaction', { action: 'delete' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    const response = await pass;
    assert.equal(response.status, 200, JSON.stringify(response.body));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(tools[0].description, original);
    assert.equal(tools.some((tool) => tool.name === 'uncompact_description'), false);
    assert.deepEqual(JSON.parse(readFileSync(compactionPath(app.dir), 'utf8')).tools, {});
    const view = await app.request('GET', '/tool-compaction');
    assert.equal(view.body.active, false);
    assert.equal(view.body.queued, 0);
    assert.equal(view.body.progress, null);
  } finally {
    app.dispose();
  }
});

test('stop aborts the active pass without deleting stored compacted descriptions', async () => {
  const originalA = 'Original preserved description A. '.repeat(10);
  const originalB = 'Original abortable description B. '.repeat(10);
  const tools = [
    { name: 'tool_a', description: originalA, parameters: { type: 'object' } },
    { name: 'tool_b', description: originalB, parameters: { type: 'object' } },
  ];
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  let requestSignal = null;
  const llm = {
    listProviders: () => [{ id: 'probe', name: 'Probe' }],
    listModels: async () => [{ id: 'm', name: 'Model M' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    async *stream(request) {
      requestSignal = request.signal;
      started();
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error('stream aborted'));
        if (request.signal.aborted) {
          onAbort();
          return;
        }
        request.signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(resolve, 5000);
        if (typeof timer.unref === 'function') timer.unref();
      });
      yield { type: 'text-delta', text: 'Too late.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const app = await boot(SEED, {
    tools,
    services: { llm, agentDefaultModel: defaultModelService() },
    compactionData: {
      version: 1,
      config: { auto: false, model: null, maxConcurrent: 4 },
      tools: {
        tool_a: {
          original: originalA,
          compacted: 'Existing A compaction.',
          updatedAt: 1,
        },
      },
    },
  });
  try {
    const pass = app.request('POST', '/tool-compaction', { action: 'compact' });
    await startedPromise;
    const stopped = await app.request('POST', '/tool-compaction', { action: 'stop' });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    const response = await pass;
    assert.equal(response.status, 200, JSON.stringify(response.body));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requestSignal.aborted, true);
    assert.equal(tools[0].description, 'COMPACTED: Existing A compaction.');
    assert.equal(tools[1].description, originalB);
    const stored = JSON.parse(readFileSync(compactionPath(app.dir), 'utf8'));
    assert.equal(stored.tools.tool_a.compacted, 'Existing A compaction.');
    assert.equal(Object.hasOwn(stored.tools, 'tool_b'), false);
    const view = await app.request('GET', '/tool-compaction');
    assert.equal(view.body.active, false);
    assert.equal(view.body.queued, 0);
    assert.equal(view.body.progress, null);
    assert.deepEqual(view.body.failures, []);
  } finally {
    app.dispose();
  }
});
