/**
 * dsh-mcp-and-tools-manager — host half.
 *
 * Serves a small loopback HTTP API over the harness web server so the browser
 * settings page ("MCP and Tools") can list, add, edit, enable/disable, restart and
 * delete MCP servers.
 *
 * Durability and live effect are the same mechanism. The profile's user patch
 * layer (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`) is the durable
 * record, and the profile runs with `patchReload: live`, so the loader
 * re-composes the tree about a second after the file changes. This plugin
 * therefore never mutates the running loader tree for a configuration change:
 * it writes the file and reports the live state the loader converges to (which
 * the browser half polls for, briefly, after a write).
 *
 * Safety rules:
 * - The management API is registered with `auth: 'required'`, so the harness
 *   web server's admission control (since 0.2.2-rc.2) rejects unauthenticated
 *   callers before the handler runs; the loopback check below is defense in
 *   depth, not the only gate.
 * - Only loopback requests are answered.
 * - A write is refused unless the resulting document still parses as a
 *   top-level YAML array of loader patch rows, so a bad edit can never brick
 *   the next boot.
 * - Credential-shaped config values (`KEY|PASSWORD|SECRET|TOKEN|AUTHORIZATION`)
 *   are masked on read and restored from the previous value when written back
 *   unchanged.
 *
 * @module dsh-mcp-and-tools-manager
 */

import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import {
  MCP_CLIENT_PACKAGE,
  ROW_ID_PREFIX,
  appendBlock,
  dropDisabledOverrides,
  dropOverrides,
  emitDisabledBlock,
  emitInsertBlock,
  insertedIds,
  joinTopLevel,
  readDocument,
  readPatchText,
  removeRowFromBlock,
  updateRowInBlock,
  validateDocument,
} from './patch.js';
import { parseMcpConfig } from './import.js';
import { resolveEntryYaml, yamlResolutionAnchors } from './yaml.js';

/** Route prefix for this plugin's API. */
const API_PREFIX = '/mcp-and-tools-manager';
/** How long a listing may be reused, in ms. */
const CACHE_TTL_MS = 300;
/** Config keys whose values never travel to the browser in the clear. */
const SECRET_KEY_RE = /KEY|PASSWORD|SECRET|TOKEN|AUTHORIZATION|AUTH[-_]?TOKEN/i;
/** The mask the browser receives and may echo back unchanged. */
const SECRET_MASK = '••••••••';
/** Package id; also the directory name under the profile's `plugin-data`. */
const PLUGIN_ID = 'dsh-mcp-and-tools-manager';
/** Previous package id, kept so existing plugin data survives the rename. */
const LEGACY_PLUGIN_ID = 'dsh-mcp-manager-plus';
/** File name of the durable project-binding table. */
const BINDINGS_FILE = 'bindings.json';
/** How long a binding read may be reused, in ms. */
const BINDINGS_TTL_MS = 1000;
/** File name of the durable per-conversation tool table. */
const CONVERSATIONS_FILE = 'conversation-tools.json';
/** How long a conversation read may be reused, in ms. */
const CONVERSATIONS_TTL_MS = 1000;
/** File name of the durable default-off tool table. */
const TOOL_DEFAULTS_FILE = 'tool-defaults.json';
/** How long a tool-default read may be reused, in ms. */
const TOOL_DEFAULTS_TTL_MS = 1000;
/** File name of the durable tool-description compaction table. */
const TOOL_COMPACTION_FILE = 'tool-compaction.json';
/** How long a tool-compaction read may be reused, in ms. */
const TOOL_COMPACTION_TTL_MS = 1000;
/** Marker placed in front of every compacted description. */
const COMPACTED_PREFIX = 'COMPACTED: ';
/** Default number of simultaneous compaction model streams in one pass. */
const DEFAULT_COMPACTION_MAX_CONCURRENT = 4;
/** Upper bound accepted for the compaction concurrency setting. */
const MAX_COMPACTION_MAX_CONCURRENT = 16;
/** Descriptions shorter than this many characters are skipped by compaction. */
const DEFAULT_COMPACTION_MIN_CHARS = 50;
/** The on-demand full-description tool registered when any compaction exists. */
const UNCOMPACT_DESCRIPTION_NAME = 'uncompact_description';
/** Prefix of an MCP server prompt section supplied by the harness MCP client. */
const MCP_SERVER_SECTION_PREFIX = 'mcp:';
/** Header that the harness MCP client puts in front of server instructions. */
function mcpServerSectionHeader(serverName) {
  return `### MCP server: ${serverName}\n\n`;
}
/** Non-enumerable tag holding a live tool definition's true original description. */
const ORIGINAL_DESCRIPTION = Symbol.for('dsh-mcp-and-tools-manager.original-description');

/**
 * Read a live tool definition's true original description, even after this
 * plugin replaced its `description` with a compacted one.
 * @param schema - a registered tool definition or schema projection.
 * @returns the original description text.
 */
function originalDescriptionOf(schema) {
  if (schema !== null && typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, ORIGINAL_DESCRIPTION)) {
    const original = schema[ORIGINAL_DESCRIPTION];
    if (typeof original === 'string') return original;
  }
  return typeof schema?.description === 'string' ? schema.description : '';
}
/** How long one compaction model request may take, in ms. */
const COMPACTION_TIMEOUT_MS = 120_000;
/** The bridge's namespace prefix on every MCP tool name. */
const MCP_TOOL_PREFIX = 'mcp__';
/** The synthetic row that groups tools from outside MCP servers. */
const HARNESS_SERVER_NAME = 'deepseek-harness';
/** Config keys this plugin models explicitly; every other key passes through. */
const STRUCTURED_KEYS = new Set([
  'serverName',
  'transport',
  'command',
  'args',
  'env',
  'cwd',
  'url',
  'headers',
]);

/**
 * Built-in harness tool providers that present an MCP-shaped tool set. They
 * are shown read-only so the page accounts for every tool source, matching the
 * "Built-in" row a user sees beside their own servers.
 */
const BUILTIN_PROVIDERS = [
  { service: 'computerUse', serverName: 'computer-use', label: 'Computer Use' },
  { service: 'browserUse', serverName: 'browser-use', label: 'Browser Use' },
];

// ── response language ───────────────────────────────────────────────────────

/**
 * User-facing host strings. Both tables carry the same English strings: this
 * fork is English-only, and the `zh` table remains as the fallback for
 * requests without a `?lang=en` parameter. `{name}`-style placeholders are
 * filled by `tr`.
 */
const MSGS = {
  zh: {
    loopbackOnly: 'Only local (loopback) requests are allowed',
    unknownRoute: 'Unknown endpoint {route}',
    bodyTooLarge: 'Request body too large',
    badJson: 'Request body is not valid JSON: {detail}',
    rowMissingId: 'Missing row id',
    builtinMissingId: 'Built-in row has no id and cannot be toggled',
    nameRequired: 'Server name must not be empty',
    nameInvalid: 'Server name may only contain letters, digits, underscores and hyphens, 1–32 characters',
    writeCancelled: '{reason} (write cancelled)',
    editTargetMissing: 'Server to edit not found: {name}',
    nameTaken: 'Server name {name} already exists',
    idTaken: 'Row id {id} is already taken; choose another server name',
    removeTargetMissing: 'Managed row {id} not found (bundle-provided servers cannot be deleted, only disabled)',
    restartTargetMissing: 'Server not found: {id}',
    restartDisabled: 'Server {name} is disabled; enable it first',
    restartUnmounted: 'Server {name} is not mounted and cannot be restarted',
    restartUnsupported: 'The current loader does not support in-place restarts; restart the dsh process',
    restarted: 'Restarted {name}',
    noServerName: 'Row {id} lacks config.serverName; skipped from management',
    builtinSuffix: ' (built-in)',
    importNone: 'No servers could be imported: {detail}',
    importRecognized: 'Recognized {source} configuration',
    importCreated: 'Added {names}',
    importUpdated: 'Updated {names}',
    importSkipped: 'Skipped {names}',
    importUnnamed: 'Unnamed',
    editSingleOnly: 'Edit mode saves one server at a time, but the configuration contains {count}: {names}',
    noServerEntries: 'No MCP server entries found in the configuration',
    importEditUpdated: 'Recognized {source} configuration; updated {name}',
    renamedFrom: ' (renamed from {name})',
    yamlDegraded:
      'The js-yaml in use ({source}) does not support the !!js custom type; a compatible parser is active and the panel stays fully usable',
    bindSaved: 'Auto-enable rules saved: {name}',
    bindCleared: 'Auto-enable rules cleared: {name}; it follows the normal defaults again',
    bindUnknownServer: 'Server not found: {name}',
    bindPathsAbsolute: 'A workspace path must be absolute: {path}',
    conversationSessionRequired: 'A session id is required',
    conversationSessionInvalid: 'Invalid session id',
    conversationNoChange: 'Specify a server, a tool, or reset',
    conversationUnknownServer: 'Server not found: {name}',
    conversationUnknownTool: 'Tool not found: {name}',
    conversationBuiltinServer: 'Built-in tool providers can only be disabled per tool',
    conversationDeniedServer:
      'Server "{server}" is disabled for this conversation. Enable it from the tools control in the chat input.',
    conversationDeniedTool:
      'Tool "{tool}" is disabled for this conversation. Enable it from the tools control in the chat input.',
    toolDefaultNoChange: 'Specify a tool and an enabled flag',
    toolDefaultUnknownTool: 'Tool not found: {name}',
    toolDefaultUnknownServer: 'Server not found: {name}',
    toolDefaultDenied:
      'Tool "{tool}" is off by default. Turn it on for this conversation from the tools control in the chat input, or change its default under Settings → MCP and Tools.',
    projectDefaultDenied:
      'Tool "{tool}" is off by default for this workspace. Turn it on for this conversation from the tools control in the chat input, or change the auto-enable rules under Settings → MCP and Tools.',
  },
  en: {
    loopbackOnly: 'Only local (loopback) requests are allowed',
    unknownRoute: 'Unknown endpoint {route}',
    bodyTooLarge: 'Request body too large',
    badJson: 'Request body is not valid JSON: {detail}',
    rowMissingId: 'Missing row id',
    builtinMissingId: 'Built-in row has no id and cannot be toggled',
    nameRequired: 'Server name must not be empty',
    nameInvalid: 'Server name may only contain letters, digits, underscores and hyphens, 1–32 characters',
    writeCancelled: '{reason} (write cancelled)',
    editTargetMissing: 'Server to edit not found: {name}',
    nameTaken: 'Server name {name} already exists',
    idTaken: 'Row id {id} is already taken; choose another server name',
    removeTargetMissing: 'Managed row {id} not found (bundle-provided servers cannot be deleted, only disabled)',
    restartTargetMissing: 'Server not found: {id}',
    restartDisabled: 'Server {name} is disabled; enable it first',
    restartUnmounted: 'Server {name} is not mounted and cannot be restarted',
    restartUnsupported: 'The current loader does not support in-place restarts; restart the dsh process',
    restarted: 'Restarted {name}',
    noServerName: 'Row {id} lacks config.serverName; skipped from management',
    builtinSuffix: ' (built-in)',
    importNone: 'No servers could be imported: {detail}',
    importRecognized: 'Recognized {source} configuration',
    importCreated: 'Added {names}',
    importUpdated: 'Updated {names}',
    importSkipped: 'Skipped {names}',
    importUnnamed: 'Unnamed',
    editSingleOnly: 'Edit mode saves one server at a time, but the configuration contains {count}: {names}',
    noServerEntries: 'No MCP server entries found in the configuration',
    importEditUpdated: 'Recognized {source} configuration; updated {name}',
    renamedFrom: ' (renamed from {name})',
    yamlDegraded:
      'The js-yaml in use ({source}) does not support the !!js custom type; a compatible parser is active and the panel stays fully usable',
    bindSaved: 'Auto-enable rules saved: {name}',
    bindCleared: 'Auto-enable rules cleared: {name}; it follows the normal defaults again',
    bindUnknownServer: 'Server not found: {name}',
    bindPathsAbsolute: 'A workspace path must be absolute: {path}',
    conversationSessionRequired: 'A session id is required',
    conversationSessionInvalid: 'Invalid session id',
    conversationNoChange: 'Specify a server, a tool, or reset',
    conversationUnknownServer: 'Server not found: {name}',
    conversationUnknownTool: 'Tool not found: {name}',
    conversationBuiltinServer: 'Built-in tool providers can only be disabled per tool',
    conversationDeniedServer:
      'Server "{server}" is disabled for this conversation. Enable it from the tools control in the chat input.',
    conversationDeniedTool:
      'Tool "{tool}" is disabled for this conversation. Enable it from the tools control in the chat input.',
    toolDefaultNoChange: 'Specify a tool and an enabled flag',
    toolDefaultUnknownTool: 'Tool not found: {name}',
    toolDefaultUnknownServer: 'Server not found: {name}',
    toolDefaultDenied:
      'Tool "{tool}" is off by default. Turn it on for this conversation from the tools control in the chat input, or change its default under Settings → MCP and Tools.',
    projectDefaultDenied:
      'Tool "{tool}" is off by default for this workspace. Turn it on for this conversation from the tools control in the chat input, or change the auto-enable rules under Settings → MCP and Tools.',
  },
};

/**
 * Translate one message key for a request's language.
 * @param lang - `'en'` or anything else (both tables are English).
 * @param key - a `MSGS` key; an unknown key falls back to the key itself.
 * @param params - placeholder values for `{name}` slots.
 */
function tr(lang, key, params) {
  const table = lang === 'en' ? MSGS.en : MSGS.zh;
  let text = table[key] !== undefined ? table[key] : key;
  if (params !== undefined) {
    text = text.replace(/\{(\w+)\}/gu, (match, name) =>
      params[name] !== undefined ? String(params[name]) : match,
    );
  }
  return text;
}

/** The language a request asked for; `'en'` or the default `'zh'` table. */
function requestLang(url) {
  return url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
}

/** Join a display list with commas. */
function joinList(lang, names) {
  return names.join(', ');
}

/**
 * Load `js-yaml` with the entry-list dialect — a `!!js` tag carrying an
 * expression node — which is exactly the dialect the loader's include plugin
 * parses.
 *
 * Resolution is anchored deliberately. This package is installed into a
 * profile, and `js-yaml` reaches it hoisted at the profile root; a plain
 * `import('js-yaml')` also works there, but a linked or nested install can put
 * the plugin somewhere that walk does not reach. So the profile directory is
 * tried first — that is where the loader's own include plugin resolves it from
 * — with a normal import as the fallback.
 *
 * A copy that cannot register the `!!js` type no longer takes the page down
 * with it: it is skipped in favour of the plugin's own pinned copy, and when
 * no copy at all can carry the tag the module is adapted instead of rejected.
 * See `./yaml.js` for both defences.
 *
 * @param ctx - host context, used to anchor resolution at the profile directory.
 * @returns `{ yaml, schema, degraded, source, raw }` — the module plus a
 *   schema able to round-trip `!!js` scalars.
 */
async function loadYaml(ctx) {
  const { profileDir } = resolvePatchPath(ctx);
  return resolveEntryYaml(
    yamlResolutionAnchors(profileDir, { home: dshHome(), profile: argvProfile() ?? 'web' }),
  );
}

/** The harness home, honouring a `DSH_HOME` override. */
function dshHome() {
  const override = process.env.DSH_HOME;
  return override && override.trim() !== '' ? override : join(homedir(), '.dsh');
}

/** The profile this process booted, from `--profile <name>` when present. */
function argvProfile() {
  const argv = process.argv;
  const flag = argv.indexOf('--profile');
  if (flag !== -1 && flag + 1 < argv.length && !argv[flag + 1].startsWith('-')) return argv[flag + 1];
  return undefined;
}

/**
 * Resolve the user patch file. The authoritative answer is the
 * `cordis:include` entry the loader actually read — a host that owns the
 * profile directory, such as DSH Desktop, may place it elsewhere — with the
 * conventional path as the fallback.
 * @param ctx - host context holding the loader.
 * @returns `{ patchPath, profileDir }`.
 */
function resolvePatchPath(ctx) {
  const loader = ctx.get('loader');
  if (loader !== undefined && typeof loader.entries === 'function') {
    for (const entry of loader.entries()) {
      const options = entry.options ?? {};
      if (options.name !== 'cordis:include') continue;
      const config = options.config;
      if (config === null || typeof config !== 'object') continue;
      const path = config.path;
      if (typeof path !== 'string' || !path.includes('cordis.yml')) continue;
      const patchPath = fromFileUrl(path).replace(/cordis\.yml$/u, 'cordis.patch.yml');
      return { patchPath, profileDir: dirname(patchPath) };
    }
  }
  const profileDir = join(dshHome(), 'profiles', argvProfile() ?? 'web');
  return { patchPath: join(profileDir, 'cordis.patch.yml'), profileDir };
}

/**
 * Resolve a `file://` URL to a native path; a plain path is returned untouched.
 *
 * `new URL(value).pathname` keeps percent-encoding, which is what broke DSH
 * Desktop: it hands over the include path as a file URL, so an install
 * directory containing a space arrived as `DeepSeek%20Harness`, named a file
 * that does not exist, and the writability probe below then reported the patch
 * file as read-only. `fileURLToPath` decodes `%20` (and every other escape)
 * and normalizes the Windows drive-letter slash and UNC hosts.
 * @param value - a `file://` URL or a native path.
 * @returns the native path.
 */
function fromFileUrl(value) {
  if (!value.startsWith('file://')) return value;
  try {
    return fileURLToPath(value);
  } catch {
    // A malformed URL falls through to the manual parse.
  }
  try {
    const path = decodeURIComponent(new URL(value).pathname);
    // Windows file URLs carry a leading slash before the drive letter.
    return /^\/[A-Za-z]:/u.test(path) ? path.slice(1) : path;
  } catch {
    return value.replace(/^file:\/\//u, '');
  }
}

// ── secret handling ─────────────────────────────────────────────────────────

/** Mask credential-shaped values in a shallow string map. */
function maskMap(map) {
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return {};
  const masked = {};
  for (const [key, value] of Object.entries(map)) {
    masked[key] =
      SECRET_KEY_RE.test(key) && typeof value === 'string' && value !== '' ? SECRET_MASK : value;
  }
  return masked;
}

/** Restore masked values from the previous map so an untouched field round-trips. */
function unmaskMap(next, previous) {
  if (next === null || typeof next !== 'object' || Array.isArray(next)) return {};
  const restored = {};
  for (const [key, value] of Object.entries(next)) {
    const before = previous !== null && typeof previous === 'object' ? previous[key] : undefined;
    restored[key] = value === SECRET_MASK && typeof before === 'string' ? before : value;
  }
  return restored;
}

// ── project bindings ────────────────────────────────────────────────────────

/**
 * Read an environment override, accepting the pre-rename variable name too.
 * @param primary - current variable name.
 * @param legacy - previous variable name.
 * @returns the non-empty value, or `undefined`.
 */
function envOverride(primary, legacy) {
  const value = process.env[primary] ?? process.env[legacy];
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

/**
 * Copy the pre-rename plugin-data files into the new directory once. The
 * rename changed the package id, which is also the data directory name; without
 * this, existing project bindings, conversation switches and tool defaults
 * would silently disappear after upgrading.
 * @param ctx - host context.
 */
function migrateLegacyPluginData(ctx) {
  let profileDir;
  try {
    ({ profileDir } = resolvePatchPath(ctx));
  } catch {
    return;
  }
  const current = join(profileDir, 'plugin-data', PLUGIN_ID);
  const legacy = join(profileDir, 'plugin-data', LEGACY_PLUGIN_ID);
  if (existsSync(current) || !existsSync(legacy)) return;
  try {
    mkdirSync(current, { recursive: true });
    for (const file of [BINDINGS_FILE, CONVERSATIONS_FILE, TOOL_DEFAULTS_FILE]) {
      const from = join(legacy, file);
      if (existsSync(from)) copyFileSync(from, join(current, file));
    }
  } catch (error) {
    console.warn('[dsh-mcp-and-tools-manager] could not migrate plugin data:', error);
  }
}

/**
 * Where the durable project-binding table lives.
 *
 * Binding state is deliberately NOT the profile patch layer. That layer
 * composes the running tree, so writing a binding into it would remount every
 * MCP connection on every binding edit; bindings are ordinary plugin data,
 * stored beside the patch file, and they take effect in the running process the
 * moment they are written.
 *
 * `DSH_MCP_AND_TOOLS_MANAGER_BINDINGS` overrides the location (tests, unusual installs).
 * @param ctx - host context.
 * @returns an absolute path.
 */
function resolveBindingsPath(ctx) {
  const override = envOverride('DSH_MCP_AND_TOOLS_MANAGER_BINDINGS', 'DSH_MCP_MANAGER_BINDINGS');
  if (override !== undefined && override.trim() !== '') return override;
  const { profileDir } = resolvePatchPath(ctx);
  return join(profileDir, 'plugin-data', PLUGIN_ID, BINDINGS_FILE);
}

/**
 * The comparison key for a directory: separators normalized, trailing
 * separators dropped, and case-folded on Windows, whose filesystem is
 * case-insensitive. A leading `~` expands to the home directory.
 * @param value - a path.
 * @returns the key, or `''` for an empty path.
 */
function pathKey(value) {
  let text = String(value ?? '').trim();
  if (text === '') return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = join(homedir(), text.slice(1));
  }
  const trimmed = text.replace(/[\\/]+$/u, '').replace(/\\/gu, '/');
  if (trimmed === '') return '/';
  const windowsLike = /^[A-Za-z]:\//u.test(trimmed) || trimmed.startsWith('//');
  return process.platform === 'win32' || windowsLike ? trimmed.toLowerCase() : trimmed;
}

/** One path segment against a glob segment: `*` any run, `?` one character. */
function segmentMatches(pattern, value) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
  }
  return new RegExp(`${source}$`, 'u').test(value);
}

/** Whole-segment matching, with `**` consuming zero or more segments. */
function segmentsMatch(pattern, candidate) {
  let p = 0;
  let c = 0;
  while (p < pattern.length) {
    if (pattern[p] === '**') {
      if (p === pattern.length - 1) return true;
      for (let skip = c; skip <= candidate.length; skip += 1) {
        if (segmentsMatch(pattern.slice(p + 1), candidate.slice(skip))) return true;
      }
      return false;
    }
    if (c >= candidate.length) return false;
    if (!segmentMatches(pattern[p], candidate[c])) return false;
    p += 1;
    c += 1;
  }
  return c === candidate.length;
}

/**
 * Whether a session directory is one of the bound project directories or lives
 * inside one. The bound entry may be a glob: `*` and `?` stay within one path
 * segment, while `**` spans any number of segments.
 * @param candidate - the session's effective directory.
 * @param root - a bound project path or glob.
 * @returns true when the directory is covered by the binding.
 */
function isWithin(candidate, root) {
  const a = pathKey(candidate);
  const b = pathKey(root);
  if (a === '' || b === '') return false;
  if (b === '/') return true;
  const pattern = b.split('/');
  const segments = a.split('/');
  for (let length = 1; length <= segments.length; length += 1) {
    if (segmentsMatch(pattern, segments.slice(0, length))) return true;
  }
  return false;
}

/**
 * Accept a submitted project path or glob. A relative path is refused rather
 * than quietly stored: it could never match a session directory, so the binding
 * would look configured while doing nothing.
 * @param value - the submitted path.
 * @returns the trimmed path, or null when it is not absolute.
 */
function normalizeBindingPath(value) {
  const text = String(value ?? '').trim();
  if (text === '') return null;
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) return text;
  const windowsAbsolute = /^[A-Za-z]:[\\/]/u.test(text) || text.startsWith('\\\\');
  return isAbsolute(text) || windowsAbsolute ? text : null;
}

/**
 * Normalize a parsed binding table. Both the canonical shape
 * (`{ version, servers: { name: { paths: [...] } } }`) and a hand-written
 * shorthand (`{ name: ["C:\\dir"] }`) are accepted, and anything unusable is
 * dropped rather than throwing.
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, servers }`.
 */
function normalizeBindingPathList(raw) {
  const paths = [];
  for (const item of raw) {
    const accepted = typeof item === 'string' ? normalizeBindingPath(item) : null;
    if (accepted === null) continue;
    if (paths.some((existing) => pathKey(existing) === pathKey(accepted))) continue;
    paths.push(accepted);
  }
  return paths;
}

/**
 * Normalize a parsed binding table. Both the canonical shape
 * (`{ version, servers: { name: { paths: [...], disabledPaths: [...] } } }`) and
 * a hand-written shorthand (`{ name: ["C:\\dir"] }`) are accepted, and anything
 * unusable is dropped rather than throwing.
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, servers }`.
 */
function normalizeBindings(parsed) {
  const servers = {};
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, servers };
  }
  const source =
    parsed.servers !== null && typeof parsed.servers === 'object' ? parsed.servers : parsed;
  for (const [name, entry] of Object.entries(source)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) continue;
    let rawPaths;
    let rawDisabled;
    if (Array.isArray(entry)) {
      rawPaths = entry;
      rawDisabled = [];
    } else if (entry !== null && typeof entry === 'object') {
      rawPaths = Array.isArray(entry.paths) ? entry.paths : [];
      rawDisabled = Array.isArray(entry.disabledPaths) ? entry.disabledPaths : [];
    } else {
      continue;
    }
    const paths = normalizeBindingPathList(rawPaths);
    const disabledPaths = normalizeBindingPathList(rawDisabled);
    if (paths.length === 0 && disabledPaths.length === 0) continue;
    servers[name] = { paths, disabledPaths };
  }
  return { version: 1, servers };
}

/** Last binding snapshot; invalidated on write and refreshed when the file changes. */
let bindingsCache = null;

/**
 * Read the binding table, tolerating a missing or damaged file.
 *
 * A damaged table reads as "no bindings" — the pre-feature behaviour — so a bad
 * edit can never make a user's MCP servers unusable everywhere.
 * @param ctx - host context.
 * @returns `{ version: 1, servers }`.
 */
function readBindings(ctx) {
  const path = resolveBindingsPath(ctx);
  const now = Date.now();
  let stamp = -1;
  try {
    stamp = statSync(path).mtimeMs;
  } catch {
    stamp = -1;
  }
  if (
    bindingsCache !== null &&
    bindingsCache.path === path &&
    bindingsCache.stamp === stamp &&
    now - bindingsCache.at < BINDINGS_TTL_MS
  ) {
    return bindingsCache.value;
  }
  let value = { version: 1, servers: {} };
  if (stamp !== -1) {
    try {
      value = normalizeBindings(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      value = { version: 1, servers: {} };
    }
  }
  bindingsCache = { path, stamp, at: now, value };
  return value;
}

/**
 * Replace the binding table atomically, with sorted keys so the file diffs
 * cleanly.
 * @param ctx - host context.
 * @param servers - the `servers` map to persist.
 * @returns the absolute path written.
 */
function writeBindings(ctx, servers) {
  const path = resolveBindingsPath(ctx);
  const sorted = {};
  for (const name of Object.keys(servers).sort()) sorted[name] = servers[name];
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, servers: sorted }, null, 2)}\n`);
  renameSync(temp, path);
  bindingsCache = null;
  return path;
}

/**
 * The active binding for one server.
 * @param table - a table from {@link readBindings}.
 * @param serverName - the server namespace.
 * @returns the binding, or null when the server is global.
 */
function bindingOf(table, serverName) {
  const entry = table.servers[serverName];
  if (entry === undefined || entry === null || typeof entry !== 'object') return null;
  const paths = Array.isArray(entry.paths) ? entry.paths : [];
  const disabledPaths = Array.isArray(entry.disabledPaths) ? entry.disabledPaths : [];
  if (paths.length === 0 && disabledPaths.length === 0) return null;
  return entry;
}

/**
 * How a binding treats one server in a directory. An enable path wins over a
 * disable path when both match.
 * @param table - a table from {@link readBindings}.
 * @param serverName - the server namespace.
 * @param cwd - the session directory.
 * @returns `'on'`, `'off'`, or null when no path matches.
 */
function bindingModeForCwd(table, serverName, cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const binding = bindingOf(table, serverName);
  if (binding === null) return null;
  const paths = Array.isArray(binding.paths) ? binding.paths : [];
  if (paths.some((root) => isWithin(cwd, root))) return 'on';
  const disabledPaths = Array.isArray(binding.disabledPaths) ? binding.disabledPaths : [];
  if (disabledPaths.some((root) => isWithin(cwd, root))) return 'off';
  return null;
}

/**
 * Where the durable per-conversation tool table lives.
 *
 * Like project bindings, this is plugin data rather than the profile patch
 * layer: changing which tools one conversation may call must not remount the
 * MCP servers. `DSH_MCP_AND_TOOLS_MANAGER_CONVERSATIONS` overrides the location for
 * tests and unusual installs.
 * @param ctx - host context.
 * @returns an absolute path.
 */
function resolveConversationsPath(ctx) {
  const override = envOverride('DSH_MCP_AND_TOOLS_MANAGER_CONVERSATIONS', 'DSH_MCP_MANAGER_CONVERSATIONS');
  if (override !== undefined && override.trim() !== '') return override;
  const { profileDir } = resolvePatchPath(ctx);
  return join(profileDir, 'plugin-data', PLUGIN_ID, CONVERSATIONS_FILE);
}

/**
 * Accept a session id used as a conversation key.
 * @param value - the submitted id.
 * @returns the trimmed id, or null when it is unusable.
 */
function normalizeSessionId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > 200) return null;
  return /[\u0000-\u001f\u007f]/u.test(text) ? null : text;
}

/**
 * Accept a full tool name. The charset covers MCP names (`mcp__server__tool`)
 * and built-in names (`computer_use_*`) while refusing anything that could not
 * be a registered tool.
 * @param value - the submitted name.
 * @returns the trimmed name, or null when it is unusable.
 */
function normalizeConversationTool(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > 200) return null;
  return /^[A-Za-z0-9_.:-]+$/u.test(text) ? text : null;
}

/**
 * Normalize a parsed conversation table, dropping unusable entries rather than
 * throwing. A damaged file therefore reads as "nothing disabled", which is the
 * safe pre-feature behaviour.
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, sessions }`.
 */
function normalizeConversations(parsed) {
  const sessions = {};
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, sessions };
  }
  const source =
    parsed.sessions !== null && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
      ? parsed.sessions
      : parsed;
  for (const [key, entry] of Object.entries(source)) {
    const sessionId = normalizeSessionId(key);
    if (sessionId === null) continue;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const servers = [];
    const tools = [];
    const enabled = [];
    if (Array.isArray(entry.servers)) {
      for (const item of entry.servers) {
        const name = typeof item === 'string' ? item.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) continue;
        if (!servers.includes(name)) servers.push(name);
      }
    }
    if (Array.isArray(entry.tools)) {
      for (const item of entry.tools) {
        const name = normalizeConversationTool(item);
        if (name === null || tools.includes(name)) continue;
        tools.push(name);
      }
    }
    if (Array.isArray(entry.enabled)) {
      for (const item of entry.enabled) {
        const name = normalizeConversationTool(item);
        if (name === null || enabled.includes(name)) continue;
        enabled.push(name);
      }
    }
    const effectiveEnabled = enabled.filter((name) => !tools.includes(name));
    if (servers.length === 0 && tools.length === 0 && effectiveEnabled.length === 0) continue;
    sessions[sessionId] = {
      servers: servers.sort(),
      tools: tools.sort(),
      enabled: effectiveEnabled.sort(),
    };
  }
  return { version: 1, sessions };
}

/** Last conversation snapshot; invalidated on write and refreshed on file change. */
let conversationsCache = null;

/**
 * Read the per-conversation table, tolerating a missing or damaged file.
 * @param ctx - host context.
 * @returns `{ version: 1, sessions }`.
 */
function readConversations(ctx) {
  const path = resolveConversationsPath(ctx);
  const now = Date.now();
  let stamp = -1;
  try {
    stamp = statSync(path).mtimeMs;
  } catch {
    stamp = -1;
  }
  if (
    conversationsCache !== null &&
    conversationsCache.path === path &&
    conversationsCache.stamp === stamp &&
    now - conversationsCache.at < CONVERSATIONS_TTL_MS
  ) {
    return conversationsCache.value;
  }
  let value = { version: 1, sessions: {} };
  if (stamp !== -1) {
    try {
      value = normalizeConversations(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      value = { version: 1, sessions: {} };
    }
  }
  conversationsCache = { path, stamp, at: now, value };
  return value;
}

/**
 * Replace the per-conversation table atomically, with sorted keys so the file
 * diffs cleanly.
 * @param ctx - host context.
 * @param sessions - the `sessions` map to persist.
 * @returns the absolute path written.
 */
function writeConversations(ctx, sessions) {
  const path = resolveConversationsPath(ctx);
  const sorted = {};
  for (const sessionId of Object.keys(sessions).sort()) {
    const entry = sessions[sessionId];
    sorted[sessionId] = {
      servers: [...new Set(entry.servers)].sort(),
      tools: [...new Set(entry.tools)].sort(),
      enabled: [...new Set(entry.enabled)].sort(),
    };
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, sessions: sorted }, null, 2)}\n`);
  renameSync(temp, path);
  conversationsCache = null;
  return path;
}

/**
 * One conversation's disabled sets.
 * @param table - a table from {@link readConversations}.
 * @param sessionId - the conversation key.
 * @returns `{ servers, tools }`, both possibly empty.
 */
function conversationOf(table, sessionId) {
  const entry = table.sessions[sessionId];
  if (entry === undefined) return { servers: [], tools: [], enabled: [] };
  return {
    servers: [...entry.servers],
    tools: [...entry.tools],
    enabled: [...entry.enabled],
  };
}

/**
 * Where the durable default-off tool table lives.
 *
 * This is the settings page's default state, independent of any conversation:
 * a tool listed here is hidden from every agent until a conversation explicitly
 * turns it back on. `DSH_MCP_AND_TOOLS_MANAGER_TOOL_DEFAULTS` overrides the location for
 * tests and unusual installs.
 * @param ctx - host context.
 * @returns an absolute path.
 */
function resolveToolDefaultsPath(ctx) {
  const override = envOverride('DSH_MCP_AND_TOOLS_MANAGER_TOOL_DEFAULTS', 'DSH_MCP_MANAGER_TOOL_DEFAULTS');
  if (override !== undefined && override.trim() !== '') return override;
  const { profileDir } = resolvePatchPath(ctx);
  return join(profileDir, 'plugin-data', PLUGIN_ID, TOOL_DEFAULTS_FILE);
}

/**
 * Normalize a parsed default-off table, dropping unusable names rather than
 * throwing. A damaged file therefore reads as "every tool on by default".
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, tools }`.
 */
function normalizeToolDefaults(parsed) {
  const tools = [];
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, tools };
  }
  const source = Array.isArray(parsed.tools) ? parsed.tools : [];
  for (const item of source) {
    const name = normalizeConversationTool(item);
    if (name === null || tools.includes(name)) continue;
    tools.push(name);
  }
  return { version: 1, tools: tools.sort() };
}

/** Last default-off snapshot; invalidated on write and refreshed on file change. */
let toolDefaultsCache = null;

/**
 * Read the default-off table, tolerating a missing or damaged file.
 * @param ctx - host context.
 * @returns `{ version: 1, tools }`.
 */
function readToolDefaults(ctx) {
  const path = resolveToolDefaultsPath(ctx);
  const now = Date.now();
  let stamp = -1;
  try {
    stamp = statSync(path).mtimeMs;
  } catch {
    stamp = -1;
  }
  if (
    toolDefaultsCache !== null &&
    toolDefaultsCache.path === path &&
    toolDefaultsCache.stamp === stamp &&
    now - toolDefaultsCache.at < TOOL_DEFAULTS_TTL_MS
  ) {
    return toolDefaultsCache.value;
  }
  let value = { version: 1, tools: [] };
  if (stamp !== -1) {
    try {
      value = normalizeToolDefaults(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      value = { version: 1, tools: [] };
    }
  }
  toolDefaultsCache = { path, stamp, at: now, value };
  return value;
}

/**
 * Replace the default-off table atomically, with sorted names so the file
 * diffs cleanly.
 * @param ctx - host context.
 * @param tools - the tool names to persist.
 * @returns the absolute path written.
 */
function writeToolDefaults(ctx, tools) {
  const path = resolveToolDefaultsPath(ctx);
  const sorted = [...new Set(tools)].sort();
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, tools: sorted }, null, 2)}\n`);
  renameSync(temp, path);
  toolDefaultsCache = null;
  return path;
}

/**
 * Where the durable tool-description compaction table lives.
 * @param ctx - host context.
 * @returns an absolute path.
 */
function resolveToolCompactionPath(ctx) {
  const override = envOverride(
    'DSH_MCP_AND_TOOLS_MANAGER_TOOL_COMPACTION',
    'DSH_MCP_MANAGER_TOOL_COMPACTION',
  );
  if (override !== undefined && override.trim() !== '') return override;
  const { profileDir } = resolvePatchPath(ctx);
  return join(profileDir, 'plugin-data', PLUGIN_ID, TOOL_COMPACTION_FILE);
}

/**
 * Normalize a parsed compaction table, dropping unusable rows rather than
 * throwing. A damaged file reads as "no compacted descriptions".
 * @param parsed - the decoded JSON value.
 * @returns `{ version: 1, config, tools, servers }`.
 */
function normalizeToolCompaction(parsed) {
  const config = {
    model: null,
    maxConcurrent: DEFAULT_COMPACTION_MAX_CONCURRENT,
    minChars: DEFAULT_COMPACTION_MIN_CHARS,
  };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, config, tools: {}, servers: {} };
  }
  if (parsed.config !== null && typeof parsed.config === 'object' && !Array.isArray(parsed.config)) {
    config.maxConcurrent = normalizeCompactionMaxConcurrent(parsed.config.maxConcurrent);
    config.minChars = normalizeCompactionMinChars(parsed.config.minChars);
    const model = parsed.config.model;
    if (
      model !== null &&
      typeof model === 'object' &&
      typeof model.provider === 'string' &&
      model.provider !== '' &&
      typeof model.model === 'string' &&
      model.model !== ''
    ) {
      config.model = { provider: model.provider, model: model.model };
    }
  }
  const normalizeEntries = (source) => {
    const entries = {};
    if (source === null || typeof source !== 'object' || Array.isArray(source)) return entries;
    for (const [name, entry] of Object.entries(source)) {
      if (name === '' || entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const original = typeof entry.original === 'string' ? entry.original : null;
      const compacted =
        typeof entry.compacted === 'string' && entry.compacted !== '' ? entry.compacted : null;
      if (original === null && compacted === null) continue;
      entries[name] = {
        original,
        compacted,
        updatedAt:
          typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : null,
      };
    }
    return entries;
  };
  return {
    version: 1,
    config,
    tools: normalizeEntries(parsed.tools),
    servers: normalizeEntries(parsed.servers),
  };
}

/** Clamp a stored max-concurrency value to a usable integer. */
function normalizeCompactionMaxConcurrent(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_COMPACTION_MAX_CONCURRENT;
  return Math.min(MAX_COMPACTION_MAX_CONCURRENT, Math.max(1, Math.trunc(parsed)));
}

/** Normalize the minimum description length setting, defaulting to 50. */
function normalizeCompactionMinChars(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_COMPACTION_MIN_CHARS;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_COMPACTION_MIN_CHARS;
  return Math.floor(parsed);
}

/** Last tool-compaction snapshot; invalidated on write and refreshed on file change. */
let toolCompactionCache = null;
/** Monotonic counter bumped whenever the compaction table changes. */
let toolCompactionRevision = 0;

/**
 * Read the tool-description compaction table, tolerating a missing or damaged
 * file.
 * @param ctx - host context.
 * @returns `{ version: 1, config, tools, servers }`.
 */
function readToolCompaction(ctx) {
  const path = resolveToolCompactionPath(ctx);
  const now = Date.now();
  let stamp = -1;
  try {
    stamp = statSync(path).mtimeMs;
  } catch {
    stamp = -1;
  }
  if (
    toolCompactionCache !== null &&
    toolCompactionCache.path === path &&
    toolCompactionCache.stamp === stamp &&
    now - toolCompactionCache.at < TOOL_COMPACTION_TTL_MS
  ) {
    return toolCompactionCache.value;
  }
  let value = {
    version: 1,
    config: {
      model: null,
      maxConcurrent: DEFAULT_COMPACTION_MAX_CONCURRENT,
      minChars: DEFAULT_COMPACTION_MIN_CHARS,
    },
    tools: {},
    servers: {},
  };
  if (stamp !== -1) {
    try {
      value = normalizeToolCompaction(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      value = {
        version: 1,
        config: {
          model: null,
          maxConcurrent: DEFAULT_COMPACTION_MAX_CONCURRENT,
          minChars: DEFAULT_COMPACTION_MIN_CHARS,
        },
        tools: {},
        servers: {},
      };
    }
  }
  toolCompactionCache = { path, stamp, at: now, value };
  return value;
}

/**
 * Replace the tool-compaction table atomically.
 * @param ctx - host context.
 * @param value - the table to persist.
 * @returns the absolute path written.
 */
function writeToolCompaction(ctx, value) {
  const path = resolveToolCompactionPath(ctx);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(
    temp,
    `${JSON.stringify(
      { version: 1, config: value.config, tools: value.tools, servers: value.servers ?? {} },
      null,
      2,
    )}\n`,
  );
  renameSync(temp, path);
  toolCompactionCache = null;
  toolCompactionRevision += 1;
  return path;
}

/** Whether a stored row is a valid compaction for this exact original text. */
function compactedDescriptionFrom(entries, name, original) {
  if (typeof original !== 'string' || original === '') return null;
  if (entries === null || typeof entries !== 'object') return null;
  const entry = Object.hasOwn(entries, name) ? entries[name] : undefined;
  if (entry === undefined) return null;
  if (entry.original !== original || typeof entry.compacted !== 'string' || entry.compacted === '') {
    return null;
  }
  return COMPACTED_PREFIX + entry.compacted;
}

/** A valid compacted tool description for this exact original text. */
function compactedDescriptionOf(table, name, original) {
  return compactedDescriptionFrom(table?.tools, name, original);
}

/** A valid compacted MCP server description for this exact original text. */
function compactedServerDescriptionOf(table, name, original) {
  return compactedDescriptionFrom(table?.servers, name, original);
}

/** The compaction state the settings page polls for progress. */
let compactionRuntime = {
  chain: Promise.resolve(),
  queued: 0,
  active: false,
  epoch: 0,
  lastError: '',
  failures: [],
  progress: null,
  controllers: new Map(),
  deletedTools: new Set(),
  deletedServers: new Set(),
  lastRunAt: null,
  reconciling: false,
};

/**
 * The conversation key for an agent. `agent.id` is the session id in current
 * harnesses; the session header is a fallback for older shapes.
 * @param agent - the agent, possibly undefined.
 * @returns the session id, or undefined.
 */
function sessionIdOfAgent(agent) {
  if (agent === null || typeof agent !== 'object') return undefined;
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id;
  const header = agent.session !== undefined ? agent.session.header : undefined;
  if (header !== undefined && typeof header.id === 'string' && header.id !== '') return header.id;
  return undefined;
}

/** Find the live agent for a session id, when one exists. */
function agentForSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  let agents;
  try {
    agents = ctx.get('agents');
  } catch {
    return undefined;
  }
  if (agents === undefined || typeof agents.list !== 'function') return undefined;
  let list;
  try {
    list = agents.list();
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  for (const agent of list) {
    if (sessionIdOfAgent(agent) === sessionId) return agent;
  }
  return undefined;
}

/**
 * How this agent's project binding treats the server: `'on'`, `'off'`, or null
 * when no path matches.
 * @param ctx - host context.
 * @param agent - the agent on whose behalf the call runs.
 * @param serverName - the server namespace.
 * @returns the mode, or null.
 */
function bindingModeForAgent(ctx, agent, serverName) {
  const table = readBindings(ctx);
  if (bindingOf(table, serverName) === null) return null;
  return bindingModeForCwd(table, serverName, cwdOfAgent(ctx, agent));
}

/** The binding mode for a session id, when the agent can be found. */
function bindingModeForSession(ctx, sessionId, serverName) {
  const agent = agentForSession(ctx, sessionId);
  if (agent === undefined) return null;
  return bindingModeForAgent(ctx, agent, serverName);
}

/**
 * The model-facing denial for a tool disabled in this conversation, if any.
 * @param ctx - host context.
 * @param agent - the agent on whose behalf the call runs.
 * @param toolName - the tool being called.
 * @returns a denial string, or undefined when the tool is allowed.
 */
function conversationDenial(ctx, agent, toolName) {
  if (typeof toolName !== 'string') return undefined;
  const defaultOff = readToolDefaults(ctx).tools.includes(toolName);
  const sessionId = sessionIdOfAgent(agent);
  if (sessionId === undefined) {
    return defaultOff ? tr('en', 'toolDefaultDenied', { tool: toolName }) : undefined;
  }
  const conversation = conversationOf(readConversations(ctx), sessionId);
  if (conversation.servers.length > 0) {
    const serverName = serverOfToolName(toolName);
    if (serverName !== undefined && conversation.servers.includes(serverName)) {
      return tr('en', 'conversationDeniedServer', { server: serverName });
    }
  }
  if (conversation.tools.includes(toolName)) {
    return tr('en', 'conversationDeniedTool', { tool: toolName });
  }
  const serverName = serverOfToolName(toolName);
  const mode = serverName === undefined ? null : bindingModeForAgent(ctx, agent, serverName);
  if (mode === 'on') return undefined;
  if (mode === 'off') {
    return conversation.enabled.includes(toolName)
      ? undefined
      : tr('en', 'projectDefaultDenied', { tool: toolName });
  }
  if (defaultOff && !conversation.enabled.includes(toolName)) {
    return tr('en', 'toolDefaultDenied', { tool: toolName });
  }
  return undefined;
}

/**
 * The server namespace a bridge tool belongs to. A `serverName` may itself
 * contain `_`, so the separating `__` is the LAST one — the bridge's own naming
 * contract.
 * @param name - a tool name.
 * @returns the server name, or undefined when this is not an MCP tool.
 */
function serverOfToolName(name) {
  if (typeof name !== 'string' || !name.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const index = rest.lastIndexOf('__');
  if (index <= 0) return undefined;
  return rest.slice(0, index);
}

/** Every registered tool name a server currently contributes. */
function toolNamesOfServer(ctx, serverName) {
  const prefix = `${MCP_TOOL_PREFIX}${serverName}__`;
  const names = [];
  for (const schema of schemasOf(ctx)) {
    const name = schema?.name;
    if (typeof name === 'string' && name.startsWith(prefix)) names.push(name);
  }
  return names;
}

/**
 * The directory a session runs in.
 *
 * `workingDirectory` is the live owner of the effective directory and is
 * preferred; the session header's original `cwd` is the fallback, and the
 * deployment default is the last resort. An undeterminable directory leaves the
 * caller unenforced, so an unknown directory never locks a user out of their
 * own servers.
 * @param ctx - host context.
 * @param agent - the agent on whose behalf a call runs.
 * @returns an absolute directory, or undefined when none can be read.
 */
function cwdOfAgent(ctx, agent) {
  const session = agent !== null && typeof agent === 'object' ? agent.session : undefined;
  let wd;
  try {
    wd = ctx.get('workingDirectory');
  } catch {
    wd = undefined;
  }
  if (wd !== undefined && session !== undefined && typeof wd.get === 'function') {
    try {
      const dir = wd.get(session);
      if (typeof dir === 'string' && dir !== '') return dir;
    } catch {
      // Fall through to the session header.
    }
  }
  const header = session !== undefined ? session.header : undefined;
  if (header !== undefined && typeof header.cwd === 'string' && header.cwd !== '') return header.cwd;
  if (wd !== undefined && typeof wd.defaultDirectory === 'string' && wd.defaultDirectory !== '') {
    return wd.defaultDirectory;
  }
  return undefined;
}

/**
 * The agent-scoped restriction last applied to each live agent.
 *
 * Keyed by session id as well as by object identity: the harness can hand out a
 * fresh agent object for the same session (for example after a stop/start),
 * and a restriction applied to the old object's scope would otherwise stay
 * behind with no disposer to lift it.
 */
const agentBindings = new WeakMap();
const sessionBindings = new Map();

/**
 * Bring one agent's tool visibility in line with the binding table and the
 * conversation's own switches.
 *
 * A restricted server's tools, plus any tool disabled for this conversation,
 * are hidden from that agent with an agent-scoped `tools.restrict()` — the only
 * context in which that call is legal. The work is skipped when nothing
 * changed, so calling it on every step is cheap. Nothing here may throw: a
 * failure inside an `agent/pre-step` listener would fail the step.
 * @param ctx - host context.
 * @param agent - the agent to bring up to date.
 */
function syncAgentBindings(ctx, agent) {
  try {
    if (agent === null || typeof agent !== 'object') return;
    const agentCtx = agent.ctx;
    if (agentCtx === undefined || agentCtx === null) return;
    let scoped;
    try {
      scoped = agentCtx.tools;
    } catch {
      scoped = undefined;
    }
    if (scoped === undefined && typeof agentCtx.get === 'function') {
      try {
        scoped = agentCtx.get('tools');
      } catch {
        scoped = undefined;
      }
    }
    if (scoped === undefined || typeof scoped.restrict !== 'function') return;

    const cwd = cwdOfAgent(ctx, agent);
    const cwdKnown = cwd !== undefined && cwd !== '';
    const table = readBindings(ctx);
    // Project defaults are an overlay, not a lock. An enable path suppresses
    // the OFF-by-default rule; a disable path turns every tool from that
    // server off by default. Enable wins when both match. Explicit
    // conversation switches still win, because they are applied below.
    const bindingModes = new Map();
    if (cwdKnown) {
      for (const serverName of Object.keys(table.servers)) {
        const mode = bindingModeForCwd(table, serverName, cwd);
        if (mode !== null) bindingModes.set(serverName, mode);
      }
    }
    const onServers = new Set();
    const offServers = new Set();
    for (const [serverName, mode] of bindingModes) {
      if (mode === 'on') onServers.add(serverName);
      else offServers.add(serverName);
    }
    const deny = [];
    // Per-conversation switches are a second, independent source of denial.
    // A disabled server hides every tool it currently contributes; a disabled
    // tool hides itself. Names that are not currently registered are skipped,
    // because `restrict()` rejects unknown names and the guard still covers a
    // tool that appears later.
    const sessionId = sessionIdOfAgent(agent);
    const knownNames = new Set(
      schemasOf(ctx)
        .map((schema) => schema?.name)
        .filter((name) => typeof name === 'string'),
    );
    const conversationEnabled = new Set();
    if (sessionId !== undefined) {
      const conversation = conversationOf(readConversations(ctx), sessionId);
      for (const serverName of conversation.servers) {
        for (const name of toolNamesOfServer(ctx, serverName)) deny.push(name);
      }
      for (const name of conversation.tools) {
        if (knownNames.has(name)) deny.push(name);
      }
      for (const name of conversation.enabled) conversationEnabled.add(name);
    }
    // A tool whose settings default is OFF stays hidden unless this conversation
    // explicitly turned it back on or a project enable path turns its server on.
    for (const name of readToolDefaults(ctx).tools) {
      if (!knownNames.has(name) || conversationEnabled.has(name)) continue;
      const serverName = serverOfToolName(name);
      if (serverName !== undefined && onServers.has(serverName)) continue;
      deny.push(name);
    }
    // A project disable path turns every tool from that server off by default,
    // including tools that are on in Settings. A conversation can still opt a
    // tool back in through its enabled list.
    for (const serverName of offServers) {
      for (const name of toolNamesOfServer(ctx, serverName)) {
        if (conversationEnabled.has(name)) continue;
        deny.push(name);
      }
    }
    const uniqueDeny = [...new Set(deny)].sort();

    const state =
      sessionId === undefined ? agentBindings.get(agent) : sessionBindings.get(sessionId);
    const signature = uniqueDeny.join('\n');
    if (state !== undefined && state.agent === agent && state.signature === signature) return;
    if (state !== undefined) {
      for (const dispose of state.disposers) {
        try {
          dispose();
        } catch {
          // A disposer that fails must not stop the new restriction.
        }
      }
    }
    const disposers = [];
    if (uniqueDeny.length > 0) {
      try {
        disposers.push(scoped.restrict({ deny: uniqueDeny }));
      } catch {
        // An empty filter, an unknown name, or a registration that vanished
        // between the listing and the call: the per-call guard still denies the
        // tool, so losing the schema filter is not a hole.
      }
    }
    const record = { agent, signature, disposers };
    if (sessionId === undefined) agentBindings.set(agent, record);
    else sessionBindings.set(sessionId, record);
  } catch {
    // Never let enforcement break a step.
  }
}

/** Bring every live agent up to date, after a binding or conversation edit. */
function syncAllAgents(ctx) {
  let agents;
  try {
    agents = ctx.get('agents');
  } catch {
    return;
  }
  if (agents === undefined || typeof agents.list !== 'function') return;
  let list;
  try {
    list = agents.list();
  } catch {
    return;
  }
  if (!Array.isArray(list)) return;
  for (const agent of list) syncAgentBindings(ctx, agent);
}

/**
 * Install tool filtering for per-conversation switches and OFF-by-default tools.
 *
 * Two independent layers, because they cover different things:
 * - a global monotonic `tools.guard`, denying a tool that is off for this
 *   conversation, or off by default when no matching project binding turns its
 *   server on. This is the hard rule, and it also covers sessions that already
 *   existed and the moment before a scope restriction is re-applied;
 * - agent-scoped `tools.restrict`, applied at `agent/created`, reconciled when
 *   the conversation tools tab is read, and re-checked at every
 *   `agent/inbox/claimed` and `agent/pre-step`, which keeps the tools out of the
 *   model's schema list in the first place. Project bindings suppress the
 *   OFF-by-default entries for sessions inside their directories.
 * @param ctx - host context.
 */
function applyProjectBindings(ctx) {
  let tools;
  try {
    tools = ctx.get('tools');
  } catch {
    tools = undefined;
  }
  if (tools !== undefined && typeof tools.guard === 'function') {
    ctx.effect(
      () =>
        tools.guard((exec) => {
          const conversation = conversationDenial(ctx, exec?.agent, exec?.name);
          if (conversation !== undefined) return conversation;
          return undefined;
        }),
      'dsh-mcp-and-tools-manager: conversation tools guard',
    );
  }
  if (typeof ctx.on !== 'function') return;
  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', (payload) => {
      syncAgentBindings(ctx, payload?.agent);
    });
    const offClaimed = ctx.on('agent/inbox/claimed', (payload) => {
      syncAgentBindings(ctx, payload?.agent);
    });
    const offStep = ctx.on('agent/pre-step', (payload, next) => {
      syncAgentBindings(ctx, payload?.agent);
      return typeof next === 'function' ? next() : undefined;
    });
    return () => {
      if (typeof offCreated === 'function') offCreated();
      if (typeof offClaimed === 'function') offClaimed();
      if (typeof offStep === 'function') offStep();
    };
  }, 'dsh-mcp-and-tools-manager: conversation tools scope');
}

// ── tool description compaction ─────────────────────────────────────────────

/** System prompt used by the compaction model call. */
const COMPACTION_SYSTEM_PROMPT = [
  'You compact descriptions for an LLM agent. The input may be a tool description or an MCP server\'s instructions.',
  '',
  'Rewrite the supplied description to be as concise and dense as possible while preserving every piece of essential information: what the tool or server offers, when to use it, required arguments and their meanings, important constraints, side effects, and safety rules. Prefer short, information-dense phrasing over filler. Preserve exact identifiers, parameter names, literal values, and formatting that carries meaning. Do not invent behavior, do not omit critical caveats, and do not add commentary.',
  '',
  'The original description is not lost. The full, uncompacted description can be retrieved on demand by any agent that sees the compacted version, through the uncompact_description tool, passing type "tool" or "server" and the exact name. You may therefore shorten aggressively, but the compacted text must remain accurate and self-sufficient for deciding whether and how to use the tool or follow the server instructions.',
  '',
  'Return only the compacted description text. Do not include a preamble, quotation marks, markdown code fences, or a "COMPACTED:" prefix.',
].join('\n');

/** The exact follow-up feedback when a compacted description is too long. */
const COMPACTION_TOO_LONG_FEEDBACK =
  'Compaction failed: generated description is longer than the original. Try again.';

/** Model request timeout, overridable for tests. */
function compactionTimeoutMs() {
  const override = envOverride(
    'DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS',
    'DSH_MCP_MANAGER_COMPACTION_TIMEOUT_MS',
  );
  if (override !== undefined) {
    const parsed = Number(override);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return COMPACTION_TIMEOUT_MS;
}

/** Every currently registered tool that participates in description compaction. */
function compactionCandidates(ctx) {
  const seen = new Set();
  const result = [];
  for (const schema of schemasOf(ctx)) {
    const name = schema?.name;
    if (typeof name !== 'string' || name === '' || name === UNCOMPACT_DESCRIPTION_NAME) continue;
    if (seen.has(name)) continue;
    const description = originalDescriptionOf(schema);
    if (description.trim() === '') continue;
    seen.add(name);
    result.push({ name, description });
  }
  return result;
}

/** Latest MCP server descriptions captured while system prompts were assembled. */
const serverDescriptionMaps = new WeakMap();

function serverDescriptionMapOf(ctx) {
  let map = serverDescriptionMaps.get(ctx);
  if (map === undefined) {
    map = new Map();
    serverDescriptionMaps.set(ctx, map);
  }
  return map;
}

/** Extract the raw MCP server instructions from one prompt section, or null. */
function parseMcpServerDescription(serverName, text) {
  if (typeof serverName !== 'string' || serverName === '' || typeof text !== 'string') return null;
  const header = mcpServerSectionHeader(serverName);
  if (!text.startsWith(header)) return null;
  const body = text.slice(header.length);
  return body.trim() === '' ? null : body;
}

/**
 * Apply stored compacted MCP server descriptions to one assembled prompt and
 * capture the original instructions for the settings view and compaction.
 */
function applyCompactedServerSections(ctx, presentation) {
  if (
    presentation === null ||
    typeof presentation !== 'object' ||
    !Array.isArray(presentation.sections)
  ) {
    return presentation;
  }
  const table = readToolCompaction(ctx);
  const map = serverDescriptionMapOf(ctx);
  let changed = false;
  const sections = presentation.sections.map((section) => {
    const name = section?.name;
    if (typeof name !== 'string' || !name.startsWith(MCP_SERVER_SECTION_PREFIX)) return section;
    const serverName = name.slice(MCP_SERVER_SECTION_PREFIX.length);
    const original = parseMcpServerDescription(serverName, section.text);
    if (original === null) return section;
    map.set(serverName, original);
    const compacted = compactedServerDescriptionOf(table, serverName, original);
    if (compacted === null) return section;
    const text = `${mcpServerSectionHeader(serverName)}${compacted}`;
    if (section.text === text) return section;
    changed = true;
    return { ...section, text };
  });
  return changed ? { ...presentation, sections } : presentation;
}

/** Read the current MCP server descriptions by assembling the prompt registry. */
async function collectServerDescriptions(ctx) {
  const map = serverDescriptionMapOf(ctx);
  const previous = new Map(map);
  let systemPrompt;
  try {
    systemPrompt = ctx.get('systemPrompt');
  } catch {
    systemPrompt = undefined;
  }
  if (systemPrompt === undefined || typeof systemPrompt.assemble !== 'function') {
    return new Map(map);
  }
  map.clear();
  try {
    const presentation = await systemPrompt.assemble({});
    if (map.size === 0 && Array.isArray(presentation?.sections)) {
      for (const section of presentation.sections) {
        const name = section?.name;
        if (typeof name !== 'string' || !name.startsWith(MCP_SERVER_SECTION_PREFIX)) continue;
        const serverName = name.slice(MCP_SERVER_SECTION_PREFIX.length);
        const original = parseMcpServerDescription(serverName, section.text);
        if (original !== null) map.set(serverName, original);
      }
    }
  } catch {
    map.clear();
    for (const [name, description] of previous) map.set(name, description);
  }
  return new Map(map);
}

/** MCP server descriptions currently exposed to the model. */
function serverCompactionCandidates(descriptions) {
  return [...descriptions.entries()]
    .filter(([name, description]) => name !== '' && typeof description === 'string' && description.trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, description]) => ({ name, description }));
}

/**
 * Remove framing a model might add despite the system prompt: surrounding
 * whitespace, a markdown fence around the whole answer, and a duplicate
 * COMPACTED prefix.
 */
function normalizeCompactedText(raw) {
  let text = String(raw ?? '').trim();
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/u.exec(text);
  if (fenced !== null) text = fenced[1].trim();
  if (text.startsWith(COMPACTED_PREFIX)) text = text.slice(COMPACTED_PREFIX.length).trim();
  return text;
}

/**
 * Run one streaming model request and return its text, enforcing a timeout.
 * Thinking is disabled whenever the selected model exposes an `off` effort.
 */
async function requestCompactionText(llm, target, options, timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timer;
  let rejectInterrupted;
  const interrupted = new Promise((_, reject) => {
    rejectInterrupted = reject;
  });
  interrupted.catch(() => {});
  const onExternalAbort = () => {
    controller.abort();
    const error = new Error('compaction request aborted');
    error.code = 'aborted';
    rejectInterrupted(error);
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error(`compaction request timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      error.code = 'timeout';
      reject(error);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    let reasoningEffort;
    if (typeof llm.resolveModelInfo === 'function') {
      try {
      const info = await Promise.race([
        llm.resolveModelInfo(target.provider, target.model, controller.signal),
        timeout,
        interrupted,
      ]);
      const efforts = info?.reasoning?.efforts;
      if (Array.isArray(efforts) && efforts.some((effort) => effort?.id === 'off')) {
        reasoningEffort = 'off';
      }
      } catch (error) {
        if (controller.signal.aborted || externalSignal?.aborted) throw error;
        // Model metadata is advisory; the request below still runs without it.
      }
    }
    const { signal: _externalSignal, ...requestOptions } = options ?? {};
    const request = {
      provider: target.provider,
      model: target.model,
      ...requestOptions,
      signal: controller.signal,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    const collect = (async () => {
      let text = '';
      const blocks = [];
      for await (const chunk of llm.stream(request)) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
          blocks.push(chunk.block.text);
        } else if (chunk?.type === 'finish') {
          const reason = chunk.reason;
          if (reason?.kind === 'error') {
            throw new Error(reason.failure?.message || 'compaction model request failed');
          }
          if (reason?.kind === 'aborted') {
            throw new Error(reason.failure?.message || 'compaction model request aborted');
          }
          if (reason?.kind === 'max-tokens') {
            throw new Error('compaction response was truncated at the token limit');
          }
          // A finish chunk is terminal; close the stream gracefully now.
          break;
        }
      }
      return blocks.length > 0 ? blocks.join('') : text;
    })();
    collect.catch(() => {});
    if (externalSignal?.aborted) throw new Error('compaction request aborted');
    return await Promise.race([collect, timeout, interrupted]);
  } finally {
    clearTimeout(timer);
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** Resolve the provider/model selected for compaction (DSH default when unset). */
function resolveCompactionTarget(ctx) {
  const table = readToolCompaction(ctx);
  if (table.config.model !== null) return table.config.model;
  const defaults = ctx.get('agentDefaultModel');
  if (defaults === undefined || typeof defaults.currentSelection !== 'function') return null;
  const selection = defaults.currentSelection();
  if (
    selection === null ||
    typeof selection !== 'object' ||
    typeof selection.provider !== 'string' ||
    selection.provider === '' ||
    typeof selection.model !== 'string' ||
    selection.model === ''
  ) {
    return null;
  }
  return { provider: selection.provider, model: selection.model };
}

/** Validate the compacted text against the original and produce the retry feedback. */
function checkCompactedLength(original, text, previousCompacted = null) {
  if (text === '') {
    return {
      ok: false,
      feedback: 'Compaction failed: generated description is empty. Try again.',
      code: 'empty',
    };
  }
  if (text.length > original.length) {
    return { ok: false, feedback: COMPACTION_TOO_LONG_FEEDBACK, code: 'too_long' };
  }
  const acceptedLength = (COMPACTED_PREFIX + text).length;
  if (acceptedLength >= original.length) {
    return {
      ok: false,
      feedback: 'Compaction failed: generated description is not smaller than the original. Try again.',
      code: 'not_smaller',
    };
  }
  if (
    typeof previousCompacted === 'string' &&
    previousCompacted !== '' &&
    acceptedLength >= (COMPACTED_PREFIX + previousCompacted).length
  ) {
    return {
      ok: false,
      feedback:
        'Compaction failed: generated description is not smaller than the previous compacted description. Try again.',
      code: 'not_smaller_than_previous',
    };
  }
  return { ok: true, text };
}

/**
 * Compact one tool or MCP server description, retrying once with the system
 * feedback when the first answer is not smaller than the original.
 * @returns `{ ok: true, compacted }` or `{ ok: false, error }`.
 */
async function compactDescription(ctx, candidate, options = {}) {
  const kind = candidate.kind === 'server' ? 'server' : 'tool';
  const name = candidate.name;
  const description = candidate.description;
  const llm = ctx.get('llm');
  if (llm === undefined || typeof llm.stream !== 'function') {
    return { ok: false, error: 'LLM service is unavailable', code: 'llm_unavailable' };
  }
  const target = resolveCompactionTarget(ctx);
  if (target === null) {
    return {
      ok: false,
      error: 'No model is configured for compaction (DSH default model is unavailable)',
      code: 'no_model',
    };
  }
  const timeoutMs = compactionTimeoutMs();
  const promptText =
    kind === 'server'
      ? `MCP server name: ${name}\n\nOriginal server description:\n${description}`
      : `Tool name: ${name}\n\nOriginal description:\n${description}`;
  const firstUser = {
    role: 'user',
    content: [{ type: 'text', text: promptText }],
  };
  const messages = [firstUser];
  let feedback = '';
  let lastCode = 'compaction_failed';
  let lastRaw = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let raw;
    try {
      raw = await requestCompactionText(
        llm,
        target,
        {
          system: COMPACTION_SYSTEM_PROMPT,
          messages: [...messages],
        },
        timeoutMs,
        options.signal,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof Error && typeof error.code === 'string' ? error.code : 'request_failed',
      };
    }
    const text = normalizeCompactedText(raw);
    lastRaw = text;
    const check = checkCompactedLength(description, text, options.previousCompacted);
    if (check.ok) return { ok: true, compacted: check.text };
    feedback = check.feedback;
    lastCode = check.code;
    if (attempt === 0) {
      // A follow-up turn: the previous attempt and the system feedback join
      // the conversation, then the user asks the model to try again.
      const assistantText = text === '' ? '(empty response)' : text;
      messages.push(
        {
          id: `description-compaction-attempt-${attempt + 1}`,
          role: 'assistant',
          content: [{ type: 'text', text: assistantText }],
          source: { kind: 'model', provider: target.provider, model: target.model },
        },
        {
          id: `description-compaction-feedback-${attempt + 1}`,
          role: 'system',
          content: [{ type: 'text', text: feedback }],
          source: { kind: 'system-prompt', sections: [] },
        },
        { role: 'user', content: [{ type: 'text', text: 'Try again.' }] },
      );
    }
  }
  return { ok: false, error: feedback || `compaction failed (length ${lastRaw.length})`, code: lastCode };
}

/**
 * Keep the `uncompact_description` helper registered exactly when an existing
 * registered tool has a valid compacted description.
 */
/**
 * Replace each live tool definition's model-facing description with its stored
 * compacted text, or restore the true original when no valid compaction
 * remains. Tagged definitions keep the original for comparisons and the
 * on-demand full-description helper.
 */
function applyCompactedDescriptions(ctx) {
  const table = readToolCompaction(ctx);
  for (const schema of schemasOf(ctx)) {
    if (schema === null || typeof schema !== 'object') continue;
    const name = schema.name;
    if (typeof name !== 'string' || name === '' || name === UNCOMPACT_DESCRIPTION_NAME) continue;
    if (typeof schema.description !== 'string') continue;
    const tagged = Object.prototype.hasOwnProperty.call(schema, ORIGINAL_DESCRIPTION);
    const original = tagged ? originalDescriptionOf(schema) : schema.description;
    const compacted = compactedDescriptionOf(table, name, original);
    try {
      if (compacted !== null) {
        if (!tagged) {
          Object.defineProperty(schema, ORIGINAL_DESCRIPTION, {
            value: original,
            enumerable: false,
            configurable: true,
            writable: true,
          });
        }
        if (schema.description !== compacted) schema.description = compacted;
      } else if (tagged) {
        if (schema.description !== original) schema.description = original;
        delete schema[ORIGINAL_DESCRIPTION];
      }
    } catch {
      // A frozen or read-only registration stays in its original form.
    }
  }
}

function reconcileUncompactDescription(ctx) {
  if (compactionRuntime.reconciling) return;
  compactionRuntime.reconciling = true;
  try {
    reconcileUncompactDescriptionInner(ctx);
  } finally {
    compactionRuntime.reconciling = false;
  }
}

function reconcileUncompactDescriptionInner(ctx) {
  const tools = ctx.get('tools');
  if (tools === undefined) return;
  applyCompactedDescriptions(ctx);
  const table = readToolCompaction(ctx);
  let needed = Object.values(table.servers).some(
    (entry) => typeof entry?.compacted === 'string' && entry.compacted !== '',
  );
  if (!needed) {
    for (const schema of schemasOf(ctx)) {
      const name = schema?.name;
      if (typeof name !== 'string' || name === '' || name === UNCOMPACT_DESCRIPTION_NAME) continue;
      if (compactedDescriptionOf(table, name, originalDescriptionOf(schema)) !== null) {
        needed = true;
        break;
      }
    }
  }
  if (needed) {
    if (compactionRuntime.fullToolDispose !== undefined) return;
    if (typeof tools.register !== 'function') return;
    try {
      const dispose = tools.register({
        name: UNCOMPACT_DESCRIPTION_NAME,
        description:
          'Retrieve the full, uncompacted description of a tool or MCP server whose description shown to you is marked "COMPACTED:". Pass type "tool" or "server" and the exact name. Call this when you need the complete details before using or judging a tool or following server instructions. If the description was already provided in full, it returns a notice that no further details are available.',
        parameters: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: ['tool', 'server'],
              description: 'Whether the compacted description belongs to a tool or an MCP server.',
            },
            name: {
              type: 'string',
              description: 'Exact name of the tool or MCP server whose full description you need.',
            },
          },
          required: ['type', 'name'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          const kind = typeof args?.type === 'string' ? args.type : '';
          const name =
            typeof args?.name === 'string'
              ? args.name
              : typeof args?.tool_name === 'string'
                ? args.tool_name
                : '';
          if (kind === 'tool') {
            const live = schemasOf(ctx).find((schema) => schema?.name === name);
            if (live === undefined) return `Tool not found: ${name}`;
            const current = readToolCompaction(ctx);
            if (compactedDescriptionOf(current, name, originalDescriptionOf(live)) !== null) {
              return originalDescriptionOf(live);
            }
            return 'Tool description already provided in full, no further details available.';
          }
          if (kind === 'server') {
            const descriptions = await collectServerDescriptions(ctx);
            const original = descriptions.get(name);
            if (original === undefined) return `MCP server not found: ${name}`;
            const current = readToolCompaction(ctx);
            if (compactedServerDescriptionOf(current, name, original) !== null) {
              return original;
            }
            return 'Server description already provided in full, no further details available.';
          }
          return `Unknown description type: ${kind}. Use "tool" or "server".`;
        },
      });
      compactionRuntime.fullToolDispose = typeof dispose === 'function' ? dispose : () => {};
    } catch {
      // A conflicting or unavailable registration must not break the plugin.
    }
    return;
  }
  const dispose = compactionRuntime.fullToolDispose;
  compactionRuntime.fullToolDispose = undefined;
  if (typeof dispose === 'function') {
    try {
      dispose();
    } catch {
      // Ignore teardown failures.
    }
  }
}

/**
 * Queue one compaction pass. Passes are strictly serialized: a new request
 * waits until the current one finishes.
 * @returns a promise resolving to the pass summary (never rejects).
 */
function enqueueCompaction(ctx, options = {}) {
  const epoch = compactionRuntime.epoch;
  compactionRuntime.queued += 1;
  const run = compactionRuntime.chain.then(async () => {
    compactionRuntime.queued = Math.max(0, compactionRuntime.queued - 1);
    if (epoch !== compactionRuntime.epoch) return { skipped: true };
    compactionRuntime.active = true;
    compactionRuntime.failures = [];
    compactionRuntime.lastError = '';
    try {
      return await runCompactionPass(ctx, { ...options, epoch });
    } catch (error) {
      compactionRuntime.lastError = error instanceof Error ? error.message : String(error);
      compactionRuntime.failures = [
        {
          name: options.onlyName ?? '*',
          error: compactionRuntime.lastError,
          code: error instanceof Error && typeof error.code === 'string' ? error.code : 'pass_failed',
        },
      ];
      return { skipped: false, compacted: 0, failed: 1, error: compactionRuntime.lastError };
    } finally {
      compactionRuntime.active = false;
      compactionRuntime.progress = null;
      compactionRuntime.controllers.clear();
      compactionRuntime.lastRunAt = Date.now();
    }
  });
  compactionRuntime.chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** One serialized compaction pass over current tools or MCP server descriptions. */
async function runCompactionPass(ctx, options) {
  const compacted = [];
  const failed = [];
  const target = options.target === 'servers' ? 'servers' : 'tools';
  const entriesKey = target === 'servers' ? 'servers' : 'tools';
  const deletedSet =
    target === 'servers' ? compactionRuntime.deletedServers : compactionRuntime.deletedTools;
  compactionRuntime.deletedTools.clear();
  compactionRuntime.deletedServers.clear();
  const onlyName =
    typeof options.onlyName === 'string' && options.onlyName !== ''
      ? options.onlyName
      : typeof options.onlyTool === 'string' && options.onlyTool !== ''
        ? options.onlyTool
        : undefined;
  const force = options.force === true;
  let candidates = [];
  if (target === 'servers') {
    candidates = serverCompactionCandidates(await collectServerDescriptions(ctx));
  } else {
    candidates = compactionCandidates(ctx);
  }
  const pending = [];
  const minChars = normalizeCompactionMinChars(readToolCompaction(ctx).config.minChars);
  for (const candidate of candidates) {
    if (onlyName !== undefined && candidate.name !== onlyName) continue;
    if (candidate.description.length < minChars) continue;
    const current = readToolCompaction(ctx);
    const valid = compactedDescriptionFrom(current[entriesKey], candidate.name, candidate.description) !== null;
    if (!force && valid) continue;
    pending.push(candidate);
  }
  compactionRuntime.progress = { total: pending.length, completed: 0, running: [] };
  if (pending.length === 0) {
    reconcileUncompactDescription(ctx);
    return { skipped: false, compacted, failed };
  }
  const maxConcurrent = normalizeCompactionMaxConcurrent(readToolCompaction(ctx).config.maxConcurrent);
  let nextIndex = 0;
  const work = async () => {
    while (true) {
      if (options.epoch !== compactionRuntime.epoch) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= pending.length) return;
      const candidate = pending[index];
      const runtimeKey = `${target}:${candidate.name}`;
      if (deletedSet.has(candidate.name)) continue;
      const controller = new AbortController();
      compactionRuntime.controllers.set(runtimeKey, controller);
      if (compactionRuntime.progress !== null) {
        compactionRuntime.progress.running = [
          ...compactionRuntime.progress.running,
          candidate.name,
        ];
      }
      let previousCompacted = null;
      if (force && onlyName === undefined) {
        const before = readToolCompaction(ctx);
        const beforeEntries = before[entriesKey];
        const beforeEntry = Object.hasOwn(beforeEntries, candidate.name)
          ? beforeEntries[candidate.name]
          : undefined;
        if (
          compactedDescriptionFrom(beforeEntries, candidate.name, candidate.description) !== null &&
          beforeEntry !== undefined &&
          typeof beforeEntry.compacted === 'string'
        ) {
          previousCompacted = beforeEntry.compacted;
        }
      }
      let result;
      try {
        result = await compactDescription(
          ctx,
          {
            kind: target === 'servers' ? 'server' : 'tool',
            name: candidate.name,
            description: candidate.description,
          },
          {
            signal: controller.signal,
            previousCompacted,
          },
        );
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          code:
            error instanceof Error && typeof error.code === 'string'
              ? error.code
              : 'request_failed',
        };
      } finally {
        compactionRuntime.controllers.delete(runtimeKey);
        if (compactionRuntime.progress !== null) {
          compactionRuntime.progress.running = compactionRuntime.progress.running.filter(
            (name) => name !== candidate.name,
          );
        }
      }
      if (options.epoch !== compactionRuntime.epoch || controller.signal.aborted) return;
      const next = readToolCompaction(ctx);
      const nextEntries = { ...next[entriesKey] };
      const existing = Object.hasOwn(nextEntries, candidate.name)
        ? nextEntries[candidate.name]
        : undefined;
      if (result.ok) {
        nextEntries[candidate.name] = {
          original: candidate.description,
          compacted: result.compacted,
          updatedAt: Date.now(),
        };
        compacted.push(candidate.name);
      } else {
        const preserveExisting =
          force &&
          existing !== undefined &&
          existing.original === candidate.description &&
          typeof existing.compacted === 'string' &&
          existing.compacted !== '';
        nextEntries[candidate.name] = {
          original: candidate.description,
          compacted: preserveExisting ? existing.compacted : null,
          updatedAt: Date.now(),
        };
        const failure = {
          name: candidate.name,
          error: result.error,
          code: result.code ?? 'compaction_failed',
        };
        failed.push(failure);
        compactionRuntime.failures = [
          ...compactionRuntime.failures.filter((item) => item.name !== candidate.name),
          failure,
        ];
        compactionRuntime.lastError = `${candidate.name}: ${result.error}`;
      }
      writeToolCompaction(ctx, { ...next, [entriesKey]: nextEntries });
      reconcileUncompactDescription(ctx);
      if (compactionRuntime.progress !== null) {
        compactionRuntime.progress.completed += 1;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(maxConcurrent, pending.length) }, () => work()),
  );
  reconcileUncompactDescription(ctx);
  return { skipped: false, compacted, failed };
}

/** List configured DSH models for the compaction selector. */
async function listCompactionModels(ctx) {
  const llm = ctx.get('llm');
  if (llm === undefined || typeof llm.listProviders !== 'function') return [];
  let providers;
  try {
    providers = llm.listProviders();
  } catch {
    return [];
  }
  if (!Array.isArray(providers)) return [];
  const rows = [];
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object' || typeof provider.id !== 'string') continue;
    if (typeof llm.listModels !== 'function') continue;
    let models;
    try {
      models = await llm.listModels(provider.id);
    } catch {
      continue;
    }
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue;
      rows.push({
        provider: provider.id,
        providerName: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id,
        model: model.id,
        name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
      });
    }
  }
  return rows;
}

/** The compaction state the settings page renders and polls. */
async function compactionView(ctx) {
  const table = readToolCompaction(ctx);
  const activeNames = [];
  const activeServers = [];
  let originalChars = 0;
  let compactedChars = 0;
  for (const tool of compactionCandidates(ctx)) {
    if (compactedDescriptionOf(table, tool.name, tool.description) === null) continue;
    activeNames.push(tool.name);
    originalChars += tool.description.length;
    compactedChars += table.tools[tool.name].compacted.length;
  }
  const descriptions = await collectServerDescriptions(ctx);
  for (const server of serverCompactionCandidates(descriptions)) {
    if (compactedServerDescriptionOf(table, server.name, server.description) === null) continue;
    activeServers.push(server.name);
    originalChars += server.description.length;
    compactedChars += table.servers[server.name].compacted.length;
  }
  const totalSavedPercent =
    originalChars > 0
      ? Math.max(0, Math.round((1 - compactedChars / originalChars) * 100))
      : 0;
  return {
    model: table.config.model,
    maxConcurrent: normalizeCompactionMaxConcurrent(table.config.maxConcurrent),
    minChars: normalizeCompactionMinChars(table.config.minChars),
    models: await listCompactionModels(ctx),
    compacted: activeNames,
    compactedServers: activeServers,
    totalSavedPercent,
    active: compactionRuntime.active,
    queued: compactionRuntime.queued,
    lastError: compactionRuntime.lastError,
    failures: [...compactionRuntime.failures],
    progress:
      compactionRuntime.progress === null
        ? null
        : {
            total: compactionRuntime.progress.total,
            completed: compactionRuntime.progress.completed,
            running: [...compactionRuntime.progress.running],
          },
    lastRunAt: compactionRuntime.lastRunAt,
  };
}

// ── live-state reads ────────────────────────────────────────────────────────

/** Cordis fiber states, mirrored as the readable phase the browser shows. */
const FIBER_PHASE = { 0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: null, 5: 'unloading' };
/** Cordis `FiberState.DISPOSED`: the fiber is gone and cannot be restarted. */
const FIBER_DISPOSED = 4;

/**
 * Find the live loader entry for one managed server. Matching is by package
 * plus `config.serverName` rather than by entry id, because a row inside an
 * include subtree carries a prefixed id this plugin cannot predict.
 * @param ctx - host context.
 * @param serverName - the `serverName` the row configured.
 * @returns the entry, or undefined.
 */
function findEntry(ctx, serverName) {
  const loader = ctx.get('loader');
  if (loader === undefined || typeof loader.entries !== 'function') return undefined;
  for (const entry of loader.entries()) {
    const options = entry.options ?? {};
    if (options.name !== MCP_CLIENT_PACKAGE) continue;
    const config = options.config;
    if (config === null || typeof config !== 'object') continue;
    if (config.serverName === serverName) return entry;
  }
  return undefined;
}

/** Read one entry's live phase. */
function phaseOf(entry, disabled) {
  if (disabled) return 'disabled';
  if (entry === undefined) return 'pending';
  const fiber = entry.fiber;
  if (fiber === undefined) return entry.disabled === true ? 'disabled' : 'pending';
  return FIBER_PHASE[fiber.state] ?? null;
}

/** Longest diagnostic string copied out of a live bridge status. */
const STATUS_TEXT_LIMIT = 600;
/**
 * Diagnostic override for the module that reports connection state. Set it to a
 * file path or `file:` URL to read a nonstandard bridge copy; tests use it to
 * inject a fake without requiring the real package.
 */
const STATUS_OVERRIDE_ENV = 'DSH_MCP_AND_TOOLS_MANAGER_STATUS_MODULE';
/** Previous name of the status-module override. */
const LEGACY_STATUS_OVERRIDE_ENV = 'DSH_MCP_MANAGER_STATUS_MODULE';

/**
 * Resolved status readers, one promise per host context. Resolution imports
 * code (slow, and it may legitimately fail), so a listing burst must not retry
 * it; the readers themselves are stateless probes over live fibers.
 */
const STATUS_READERS = new WeakMap();

/**
 * The connection-status export of a bridge module, or `null` when this copy
 * predates the status API. The export was renamed between bridge generations:
 * DSH ≤ 0.2 exports `connectionStatusOf`, and DSH ≥ 0.3 exports `connectionStatusIn`
 * only on builds whose entry re-exports it — 0.3.0-rc.x trimmed the entry down to
 * the client host, so those copies export neither. Same fiber-keyed contract and
 * handle shape when present; the tool-count fallback covers the rest.
 * @param mod - a module namespace.
 * @returns the function, or null.
 */
function connectionStatusFunction(mod) {
  if (mod === null || (typeof mod !== 'object' && typeof mod !== 'function')) return null;
  const names = ['connectionStatusIn', 'connectionStatusOf'];
  for (const name of names) {
    if (typeof mod[name] === 'function') return mod[name];
  }
  const fallback = mod.default;
  if (fallback !== null && typeof fallback === 'object') {
    for (const name of names) {
      if (typeof fallback[name] === 'function') return fallback[name];
    }
  }
  return null;
}

/** Bound diagnostic text: error strings can carry a whole child-process dump. */
function statusText(value) {
  const text = typeof value === 'string' ? value : value instanceof Error ? value.message : '';
  if (text === '') return '';
  return text.length > STATUS_TEXT_LIMIT ? `${text.slice(0, STATUS_TEXT_LIMIT)}…` : text;
}

/**
 * Copy a bridge status into plain data. Only known fields are copied, so a
 * future bridge state cannot smuggle an arbitrary object graph into the HTTP
 * response, and every field is validated before the browser sees it.
 * @param status - one `McpConnectionStatus` value.
 * @returns the snapshot sent as `live.connection`.
 */
function snapshotConnection(status) {
  const snapshot = { state: status.state };
  if (typeof status.toolCount === 'number' && Number.isFinite(status.toolCount)) {
    snapshot.toolCount = status.toolCount;
  }
  if (typeof status.connectedAt === 'number' && Number.isFinite(status.connectedAt)) {
    snapshot.connectedAt = status.connectedAt;
  }
  if (typeof status.attempt === 'number' && Number.isFinite(status.attempt)) {
    snapshot.attempt = status.attempt;
  }
  if (typeof status.maxAttempts === 'number' && Number.isFinite(status.maxAttempts)) {
    snapshot.maxAttempts = status.maxAttempts;
  }
  if (typeof status.nextRetryAtMs === 'number' && Number.isFinite(status.nextRetryAtMs)) {
    snapshot.nextRetryAtMs = status.nextRetryAtMs;
  }
  if (typeof status.reason === 'string' && status.reason !== '') {
    snapshot.reason = status.reason;
  }
  const lastError = statusText(status.lastError);
  if (lastError !== '') snapshot.lastError = lastError;
  if (status.result !== null && typeof status.result === 'object') {
    if (typeof status.result.closeConfirmed === 'boolean') {
      snapshot.closeConfirmed = status.result.closeConfirmed;
    }
    const cleanupError = statusText(status.result.cleanupError);
    if (cleanupError !== '') snapshot.cleanupError = cleanupError;
  }
  return snapshot;
}

/**
 * Ask every resolved bridge copy for this entry's connection status.
 *
 * The bridge keeps status cells in a `WeakMap` keyed by the live fiber, so a
 * handle exists only in the module instance that actually applied the entry.
 * Probing all copies is what makes the read independent of which copy the
 * loader picked. A fake fiber (tests) has no `ctx.fiber` and makes the probe
 * throw — that is caught and treated as "this copy does not own the entry".
 * @param entry - the live loader entry.
 * @param readers - resolved status functions (`connectionStatusIn`/`connectionStatusOf`).
 * @returns a snapshot, or null when no copy owns the entry.
 */
function connectionOf(entry, readers) {
  if (!Array.isArray(readers) || readers.length === 0) return null;
  const fiber = entry?.fiber;
  if (fiber === undefined) return null;
  for (const reader of readers) {
    let handle;
    try {
      handle = reader.statusOf(fiber);
    } catch {
      continue;
    }
    if (handle === null || typeof handle !== 'object') continue;
    if (typeof handle.current !== 'function') continue;
    let status;
    try {
      status = handle.current();
    } catch {
      continue;
    }
    if (status === null || typeof status !== 'object') continue;
    if (typeof status.state !== 'string' || status.state === '') continue;
    return snapshotConnection(status);
  }
  return null;
}

/**
 * The connection projection for one row.
 *
 * A loader phase of `active` only proves the bridge plugin mounted; the MCP
 * child process starts afterwards, so a crashed handshake leaves the fiber
 * active forever. The bridge's own status is the authoritative answer when it
 * can be read. When it cannot, a mounted, enabled server exposing zero tools is
 * reported as `unknown` rather than `connected` — the two facts contradict each
 * other, and the honest reading is that the handshake was not observed.
 * @param entry - the live loader entry, when mounted.
 * @param phase - the projected loader phase.
 * @param disabled - whether the row is disabled by the patch layer.
 * @param toolCount - registered tool count for this server.
 * @param readers - resolved bridge status readers.
 * @returns `live.connection`, or null when there is nothing to say.
 */
function liveConnectionOf(entry, phase, disabled, toolCount, readers) {
  if (disabled || phase !== 'active') return null;
  const observed = connectionOf(entry, readers);
  if (observed !== null) return observed;
  return toolCount === 0 ? { state: 'unknown' } : null;
}

/** Normalize a diagnostic override into an importable URL. */
function statusOverrideUrl(specifier) {
  // An absolute path has to win over the scheme test: on Windows `C:\bridge.mjs`
  // starts with a colon-terminated run of letters, which reads as the `c:`
  // scheme, and importing it as a URL fails rather than loading the file.
  if (isAbsolute(specifier)) return pathToFileURL(specifier).href;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(specifier)) return specifier;
  return pathToFileURL(resolvePath(process.cwd(), specifier)).href;
}

/**
 * The anchors a bridge module is resolved through, in order.
 *
 * The profile anchor is the one that matches the loader's own view; the
 * bundled Electron tree is the copy that carries the status API when the
 * profile's hoisted copy is older; the rest cover a CLI install and a linked
 * development checkout.
 * @param profileDir - the profile directory, when known.
 * @returns candidate directories.
 */
function statusResolutionAnchors(profileDir) {
  const anchors = [];
  const add = (value) => {
    if (typeof value === 'string' && value !== '' && !anchors.includes(value)) {
      anchors.push(value);
    }
  };
  add(profileDir);
  add(process.cwd());
  const pluginLib = dirname(fileURLToPath(import.meta.url));
  add(dirname(pluginLib));
  add(pluginLib);
  const home = dshHome();
  if (home !== '') add(join(home, 'profiles'));
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
  if (resources !== '') {
    add(join(resources, 'app.asar', 'dsh'));
    add(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-mcp-client'));
  }
  const entrypoint = process.argv[1];
  if (typeof entrypoint === 'string' && entrypoint !== '') add(dirname(entrypoint));
  return anchors;
}

/**
 * Resolve every importable copy of the MCP bridge that exposes
 * `connectionStatusIn` (DSH ≥ 0.3 builds whose entry re-exports it) or
 * `connectionStatusOf` (DSH ≤ 0.2). 0.3.0-rc.x exports neither from its entry.
 *
 * Four routes are tried because the running tree differs by deployment: a bare
 * import (a Vite-backed loader may rewrite it), the loader's own internal
 * importer (the exact module instance it applied), the profile/bundled anchors,
 * and finally nothing — in which case the tool-count fallback still keeps the
 * badge honest.
 * @param ctx - host context.
 * @param profileDir - the profile directory, when known.
 * @returns `[{ source, statusOf }]`.
 */
async function loadStatusReaders(ctx, profileDir) {
  const readers = [];
  /** @param mod - candidate module. @param source - where it came from. */
  const add = (mod, source) => {
    const fn = connectionStatusFunction(mod);
    if (fn === null) return false;
    if (readers.some((reader) => reader.statusOf === fn)) return true;
    readers.push({ source, statusOf: fn });
    return true;
  };

  // A diagnostic/test override wins outright when it works: the caller asked
  // for exactly one module, and mixing it with guessed copies would make the
  // answer non-deterministic.
  const override = process.env[STATUS_OVERRIDE_ENV] ?? process.env[LEGACY_STATUS_OVERRIDE_ENV];
  if (typeof override === 'string' && override.trim() !== '') {
    try {
      if (add(await import(statusOverrideUrl(override.trim())), 'override')) return readers;
    } catch {
      // Fall through to the normal resolution routes.
    }
  }

  try {
    add(await import(MCP_CLIENT_PACKAGE), 'bare');
  } catch {
    // Older Node resolution cannot see the profile's copy.
  }

  const loader = ctx.get('loader');
  const internal = loader?.internal;
  if (internal !== undefined && typeof internal.import === 'function') {
    const bases = new Set();
    if (typeof ctx.baseUrl === 'string' && ctx.baseUrl !== '') bases.add(ctx.baseUrl);
    if (loader !== undefined && typeof loader.entries === 'function') {
      try {
        for (const entry of loader.entries()) {
          const baseUrl = entry?.fiber?.ctx?.baseUrl;
          if (typeof baseUrl === 'string' && baseUrl !== '') bases.add(baseUrl);
        }
      } catch {
        // A loader that cannot enumerate entries still answers for itself.
      }
    }
    for (const baseUrl of bases) {
      try {
        add(await internal.import(MCP_CLIENT_PACKAGE, baseUrl, {}), `loader:${baseUrl}`);
      } catch {
        // The internal importer only accepts bases it can resolve from.
      }
    }
  }

  for (const anchor of statusResolutionAnchors(profileDir)) {
    let resolved;
    try {
      resolved = createRequire(join(anchor, 'package.json')).resolve(MCP_CLIENT_PACKAGE);
    } catch {
      continue;
    }
    try {
      add(await import(pathToFileURL(resolved).href), resolved);
    } catch {
      // Resolvable but not importable (a native-only or broken copy).
    }
  }

  return readers;
}

/**
 * Resolve (and cache) the status readers for one host context. Resolution is
 * asynchronous, so callers await this before projecting the inventory; later
 * projections reuse the same readers.
 * @param ctx - host context.
 * @param profileDir - the profile directory, when known.
 * @returns the reader list (possibly empty).
 */
function prepareStatusReaders(ctx, profileDir) {
  const cached = STATUS_READERS.get(ctx);
  if (cached !== undefined) return cached;
  const pending = loadStatusReaders(ctx, profileDir).catch(() => []);
  STATUS_READERS.set(ctx, pending);
  return pending;
}

/**
 * Every registered tool definition, defensively read.
 *
 * DSH 0.2.3 replaced `ToolsService.schemas()` with `getAll()`, which returns
 * `ToolDefinition` rows. Both expose `name` and `description`, so one reader
 * serves either API. The legacy `schemas()` path stays for older harnesses,
 * and either reader may fail without taking the inventory down.
 */
function schemasOf(ctx) {
  const tools = ctx.get('tools');
  if (tools === undefined) return [];
  if (typeof tools.schemas === 'function') {
    try {
      const schemas = tools.schemas();
      if (Array.isArray(schemas)) return schemas;
    } catch {
      // Fall through to the 0.2.3 registry API.
    }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const definitions = tools.getAll();
      if (Array.isArray(definitions)) return definitions;
    } catch {
      // An unavailable registry reads as empty; the panel still renders.
    }
  }
  return [];
}

/**
 * The MCP tools a server currently contributes. Names are
 * `mcp__<serverName>__<rawName>`; the separating `__` is the LAST one, which is
 * the bridge's own naming contract.
 * @param ctx - host context.
 * @param serverName - the server namespace.
 * @returns `{ name, fullName, description }` rows using raw tool names.
 */
function toolsOfServer(ctx, serverName) {
  const prefix = `mcp__${serverName}__`;
  const found = [];
  for (const schema of schemasOf(ctx)) {
    const name = schema?.name;
    if (typeof name !== 'string' || !name.startsWith(prefix)) continue;
    found.push({
      name: name.slice(prefix.length),
      fullName: name,
      description: originalDescriptionOf(schema),
    });
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

/**
 * Tools a built-in provider service contributes. The service owns a
 * registration surface but publishes no catalog of its own names, so the list
 * is derived from the registry by the provider's naming convention: built-in
 * tools carry no `mcp__` namespace, and the service key maps to a snake-case
 * prefix (`computerUse` → `computer_use_`). A service with no matching tools
 * reports an empty list rather than a wrong one.
 * @param ctx - host context.
 * @param key - the service key.
 * @returns tool rows.
 */
function toolsOfBuiltin(ctx, key) {
  const snake = key.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);
  const found = [];
  for (const schema of schemasOf(ctx)) {
    const name = schema?.name;
    if (typeof name !== 'string' || name.startsWith('mcp__')) continue;
    if (!name.startsWith(`${snake}_`) && !name.startsWith(`${snake}-`)) continue;
    found.push({
      name,
      fullName: name,
      description: originalDescriptionOf(schema),
    });
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

// ── inventory ───────────────────────────────────────────────────────────────

/**
 * Build the server inventory the browser renders: user-managed rows from the
 * profile patch layer, deployment-provided rows from the composed tree, and the
 * harness's built-in tool providers.
 * @param ctx - host context.
 * @param document - the parsed patch document.
 * @param lang - response language for issue strings and display labels.
 * @param statusReaders - resolved bridge status readers, when available.
 * @returns `{ servers, issues }`.
 */
function buildInventory(ctx, document, lang = 'zh', statusReaders = null, serverDescriptions = null) {
  const issues = [...document.issues];
  const servers = [];
  const claimed = new Set();
  const table = readBindings(ctx);
  const defaultOffTools = new Set(readToolDefaults(ctx).tools);
  const compactionTable = readToolCompaction(ctx);
  /** Attach the settings default to each tool row the page renders. */
  const withDefaults = (tools) =>
    tools.map((tool) => ({
      ...tool,
      defaultOff: defaultOffTools.has(tool.fullName),
      fullDescription: tool.description,
      compactedDescription: compactedDescriptionOf(compactionTable, tool.fullName, tool.description),
    }));
  /** The binding projection the page renders for one server. */
  const bindingsOf = (name) => {
    const binding = bindingOf(table, name);
    return {
      paths: binding === null || !Array.isArray(binding.paths) ? [] : [...binding.paths],
      disabledPaths:
        binding === null || !Array.isArray(binding.disabledPaths) ? [] : [...binding.disabledPaths],
      restricted: binding !== null,
    };
  };

  for (const row of document.rows) {
    const config = row.config;
    const serverName = typeof config.serverName === 'string' ? config.serverName : '';
    if (serverName === '') {
      issues.push(tr(lang, 'noServerName', { id: row.id || '(no id)' }));
      continue;
    }
    claimed.add(serverName);
    const disabled = document.overrides.disabled.get(row.id) === true;
    const entry = findEntry(ctx, serverName);
    const tools = disabled ? [] : withDefaults(toolsOfServer(ctx, serverName));
    const phase = phaseOf(entry, disabled);
    const live = {
      mounted: entry !== undefined,
      phase,
      toolCount: tools.length,
      tools,
    };
    const connection = liveConnectionOf(entry, phase, disabled, tools.length, statusReaders);
    if (connection !== null) live.connection = connection;
    servers.push({
      id: row.id,
      serverName,
      displayName: serverName,
      source: 'user',
      origin: 'patch',
      editable: true,
      removable: true,
      enabled: !disabled,
      transport: config.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
      command: typeof config.command === 'string' ? config.command : '',
      args: Array.isArray(config.args) ? config.args.filter((a) => typeof a === 'string') : [],
      env: maskMap(config.env),
      cwd: typeof config.cwd === 'string' ? config.cwd : '',
      url: typeof config.url === 'string' ? config.url : '',
      headers: maskMap(config.headers),
      binding: bindingsOf(serverName),
      live,
    });
  }

  // Deployment-provided MCP rows: composed rows the user patch layer does not
  // own. They are togglable through the patch layer — that is what the layer is
  // for — but never editable here, because their configuration belongs to a
  // bundle.
  const loader = ctx.get('loader');
  if (loader !== undefined && typeof loader.entries === 'function') {
    for (const entry of loader.entries()) {
      const options = entry.options ?? {};
      if (options.name !== MCP_CLIENT_PACKAGE) continue;
      const config = options.config;
      if (config === null || typeof config !== 'object') continue;
      const serverName = typeof config.serverName === 'string' ? config.serverName : '';
      if (serverName === '' || claimed.has(serverName)) continue;
      claimed.add(serverName);
      const id = typeof options.id === 'string' ? options.id : '';
      const off = entry.disabled === true || (id !== '' && document.overrides.disabled.get(id) === true);
      const tools = off ? [] : withDefaults(toolsOfServer(ctx, serverName));
      const phase = phaseOf(entry, off);
      const live = {
        mounted: entry.fiber !== undefined,
        phase,
        toolCount: tools.length,
        tools,
      };
      const connection = liveConnectionOf(entry, phase, off, tools.length, statusReaders);
      if (connection !== null) live.connection = connection;
      servers.push({
        id,
        serverName,
        displayName: serverName,
        source: 'bundle',
        origin: 'bundle',
        editable: false,
        removable: false,
        enabled: !off,
        transport: config.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
        command: typeof config.command === 'string' ? config.command : '',
        args: Array.isArray(config.args) ? config.args.filter((a) => typeof a === 'string') : [],
        env: maskMap(config.env),
        cwd: typeof config.cwd === 'string' ? config.cwd : '',
        url: typeof config.url === 'string' ? config.url : '',
        headers: maskMap(config.headers),
        binding: bindingsOf(serverName),
        live,
      });
    }
  }

  for (const provider of BUILTIN_PROVIDERS) {
    if (ctx.get(provider.service) === undefined) continue;
    if (claimed.has(provider.serverName)) continue;
    claimed.add(provider.serverName);
    const tools = withDefaults(toolsOfBuiltin(ctx, provider.service));
    servers.push({
      id: `builtin-${provider.serverName}`,
      serverName: provider.serverName,
      displayName: `${provider.label}${tr(lang, 'builtinSuffix')}`,
      source: 'builtin',
      origin: 'harness',
      editable: false,
      removable: false,
      enabled: true,
      transport: 'built-in',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: '',
      headers: {},
      binding: { paths: [], restricted: false },
      live: { mounted: true, phase: 'active', toolCount: tools.length, tools },
    });
  }

  const harnessTools = toolsOfHarness(ctx, servers);
  if (harnessTools.length > 0) {
    servers.push({
      id: `builtin-${HARNESS_SERVER_NAME}`,
      serverName: HARNESS_SERVER_NAME,
      displayName: HARNESS_SERVER_NAME,
      source: 'builtin',
      origin: 'harness',
      editable: false,
      removable: false,
      enabled: true,
      transport: 'built-in',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url: '',
      headers: {},
      binding: { paths: [], restricted: false },
      live: { mounted: true, phase: 'active', toolCount: harnessTools.length, tools: harnessTools },
    });
  }

  const descriptions = serverDescriptions instanceof Map ? serverDescriptions : new Map();
  for (const server of servers) {
    const description = descriptions.get(server.serverName);
    const fullDescription = typeof description === 'string' ? description : '';
    server.fullDescription = fullDescription;
    server.compactedDescription = compactedServerDescriptionOf(
      compactionTable,
      server.serverName,
      fullDescription,
    );
  }

  const order = { user: 0, bundle: 1, builtin: 2 };
  servers.sort((a, b) => {
    const bySource = (order[a.source] ?? 9) - (order[b.source] ?? 9);
    return bySource !== 0 ? bySource : a.serverName.localeCompare(b.serverName);
  });

  return { servers, issues };
}

/**
 * The compact server list the composer panel renders: identity, source and
 * current tools, without configuration or secrets.
 * @param servers - inventory rows.
 * @returns slim rows.
 */
/**
 * Tools that belong to no MCP server and no built-in provider: core harness
 * tools and tools contributed by other plugins. They are grouped into one
 * synthetic row so both the settings page and the composer can switch them.
 * @param ctx - host context.
 * @param servers - the inventory rows rendered so far.
 * @returns tool rows, sorted by name.
 */
function toolsOfHarness(ctx, servers) {
  const known = new Set();
  for (const server of servers) {
    const live = server.live !== null && typeof server.live === 'object' ? server.live : {};
    const tools = Array.isArray(live.tools) ? live.tools : [];
    for (const tool of tools) {
      if (typeof tool.fullName === 'string') known.add(tool.fullName);
    }
  }
  const builtinPrefixes = BUILTIN_PROVIDERS.map(
    (provider) => `${provider.service.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`)}_`,
  );
  const defaultOff = new Set(readToolDefaults(ctx).tools);
  const compactionTable = readToolCompaction(ctx);
  const tools = [];
  for (const schema of schemasOf(ctx)) {
    const name = schema?.name;
    if (typeof name !== 'string' || name.startsWith(MCP_TOOL_PREFIX) || known.has(name)) continue;
    if (builtinPrefixes.some((prefix) => name.startsWith(prefix))) continue;
    const description = originalDescriptionOf(schema);
    tools.push({
      name,
      fullName: name,
      description,
      defaultOff: defaultOff.has(name),
      fullDescription: description,
      compactedDescription: compactedDescriptionOf(compactionTable, name, description),
    });
  }
  tools.sort((a, b) => a.name.localeCompare(b.name));
  return tools;
}

function slimConversationServers(servers, resolveDefaultOff) {
  return servers.map((server) => {
    const live = server.live !== null && typeof server.live === 'object' ? server.live : {};
    const tools = Array.isArray(live.tools) ? live.tools : [];
    return {
      serverName: server.serverName,
      displayName: server.displayName,
      source: server.source,
      enabled: server.enabled !== false,
      tools: tools.map((tool) => ({
        name: tool.name,
        fullName: tool.fullName,
        description: tool.description,
        compactedDescription: tool.compactedDescription ?? null,
        defaultOff:
          typeof resolveDefaultOff === 'function'
            ? resolveDefaultOff(server.serverName, tool)
            : tool.defaultOff === true,
      })),
    };
  });
}

// ── config normalization ────────────────────────────────────────────────────

/**
 * Validate a server name against the bridge's own contract.
 * @param name - the submitted name.
 * @param lang - response language for the error message.
 * @returns an error message, or null when acceptable.
 */
function validateServerName(name, lang = 'zh') {
  if (typeof name !== 'string' || name.trim() === '') return tr(lang, 'nameRequired');
  if (!/^[A-Za-z0-9_-]{1,32}$/u.test(name)) {
    return tr(lang, 'nameInvalid');
  }
  return null;
}

/**
 * Normalize a submitted form into the bridge's own config key set.
 *
 * An OMITTED field is not the same as an emptied one: a caller that does not
 * send `env` at all is preserving it, while a caller that sends an empty object
 * is clearing it. That distinction is what keeps a partial update from silently
 * deleting configuration it never mentioned.
 * @param input - the submitted form.
 * @param previous - the row's existing config, when this is an edit.
 * @returns the config to write.
 */
function normalizeConfig(input, previous) {
  const config = { serverName: input.serverName };
  const http = input.transport === 'streamable-http';
  config.transport = http ? 'streamable-http' : 'stdio';
  if (http) {
    if (typeof input.url === 'string' && input.url.trim() !== '') config.url = input.url.trim();
    else if (typeof previous?.url === 'string') config.url = previous.url;
    const headers = input.headers === undefined ? previous?.headers : unmaskMap(input.headers, previous?.headers);
    if (headers !== null && typeof headers === 'object' && Object.keys(headers).length > 0) {
      config.headers = headers;
    }
  } else {
    if (typeof input.command === 'string' && input.command.trim() !== '') config.command = input.command.trim();
    else if (typeof previous?.command === 'string') config.command = previous.command;
    const args =
      input.args === undefined
        ? previous?.args
        : Array.isArray(input.args)
          ? input.args.filter((a) => typeof a === 'string' && a !== '')
          : undefined;
    if (Array.isArray(args) && args.length > 0) config.args = args;
    const env = input.env === undefined ? previous?.env : unmaskMap(input.env, previous?.env);
    if (env !== null && typeof env === 'object' && Object.keys(env).length > 0) config.env = env;
    if (typeof input.cwd === 'string' && input.cwd.trim() !== '') config.cwd = input.cwd.trim();
    else if (typeof previous?.cwd === 'string') config.cwd = previous.cwd;
  }
  // Pass through every key this form does not model, so editing a server never
  // silently drops configuration it already carried.
  if (previous !== null && typeof previous === 'object') {
    for (const [key, value] of Object.entries(previous)) {
      if (key in config || STRUCTURED_KEYS.has(key)) continue;
      config[key] = value;
    }
  }
  return config;
}

// ── writes ──────────────────────────────────────────────────────────────────

/** Serialize writes: two concurrent edits must not interleave a read-modify-write. */
let writeQueue = Promise.resolve();
function queuedWrite(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Atomically replace the patch file after validating the candidate.
 * @param patchPath - absolute path.
 * @param text - candidate document.
 * @param yaml - the `js-yaml` module.
 * @param schema - the entry-list schema.
 * @param lang - response language for the refusal message.
 */
function commit(patchPath, text, yaml, schema, lang = 'zh') {
  const invalid = validateDocument(text, yaml, schema);
  if (invalid !== null) throw new Error(tr(lang, 'writeCancelled', { reason: invalid }));
  mkdirSync(dirname(patchPath), { recursive: true });
  const temp = `${patchPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, text);
  renameSync(temp, patchPath);
}

/**
 * Insert or update one managed server in the profile patch layer.
 * @param ctx - host context.
 * @param input - the submitted form (`originalName` identifies the edited row).
 * @param lang - response language for error messages.
 * @returns `{ action, id, serverName }`.
 */
async function saveServer(ctx, input, lang = 'zh') {
  const serverName = typeof input.serverName === 'string' ? input.serverName.trim() : '';
  const invalid = validateServerName(serverName, lang);
  if (invalid !== null) throw new Error(invalid);
  const { patchPath } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);

  return queuedWrite(async () => {
    let document = readDocument(readPatchText(patchPath), yaml, schema);
    // `originalName` is what makes this an EDIT: it names the row being
    // changed, which is how a rename keeps its row id and its overrides. With
    // no `originalName` this is a CREATE, and a name already in use is an
    // error rather than a silent overwrite of someone else's server.
    const originalName = typeof input.originalName === 'string' ? input.originalName.trim() : '';
    const editing = originalName !== '';
    const existing = editing
      ? document.rows.find((row) => row.config.serverName === originalName)
      : undefined;
    if (editing && existing === undefined) {
      throw new Error(tr(lang, 'editTargetMissing', { name: originalName }));
    }
    if (!editing && document.rows.some((row) => row.config.serverName === serverName)) {
      throw new Error(tr(lang, 'nameTaken', { name: serverName }));
    }
    const config = normalizeConfig({ ...input, serverName }, existing?.config ?? null);

    if (existing !== undefined) {
      // Rewriting through the block helper keeps every sibling row in the same
      // `- insert:` block, and keeps this row's id.
      const text = updateRowInBlock(
        document.parts,
        existing,
        { id: existing.id, name: MCP_CLIENT_PACKAGE, config },
        yaml,
        schema,
      );
      commit(patchPath, text, yaml, schema, lang);
      return { action: 'updated', id: existing.id, serverName };
    }

    const id = `${ROW_ID_PREFIX}${serverName}`;
    const taken = insertedIds(document.parts, yaml, schema);
    // A name that already appears as an override target is taken too: writing
    // an insert under it would produce two rows sharing one id.
    for (const overrideId of document.overrides.items.keys()) taken.add(overrideId);
    if (taken.has(id)) throw new Error(tr(lang, 'idTaken', { id }));
    const text = appendBlock(
      document.parts,
      emitInsertBlock([{ id, name: MCP_CLIENT_PACKAGE, config }]),
    );
    commit(patchPath, text, yaml, schema, lang);
    return { action: 'created', id, serverName };
  });
}

/**
 * Enable or disable one server through the patch layer.
 *
 * The `disabled` override is the only lever a user layer has, and its meaning
 * depends on which layer wrote the row:
 * - off → append `- id` + `disabled: true`, which wins over any lower layer;
 * - on for a row this plugin inserted → drop the override (the row is on by
 *   default), because `disabled: false` would be redundant noise;
 * - on for a row a bundle inserted → write `disabled: false`, since dropping
 *   the override cannot re-enable a row a lower layer holds down.
 * @param ctx - host context.
 * @param input - `{ id, enabled, source }`.
 * @param lang - response language for error messages.
 */
async function toggleServer(ctx, input, lang = 'zh') {
  const id = typeof input.id === 'string' ? input.id : '';
  if (id === '') throw new Error(tr(lang, 'rowMissingId'));
  const enabled = input.enabled === true;
  const { patchPath } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);

  return queuedWrite(async () => {
    const document = readDocument(readPatchText(patchPath), yaml, schema);
    const ownedByPlugin = document.rows.some((row) => row.id === id);
    if (!ownedByPlugin && id === '') throw new Error(tr(lang, 'builtinMissingId'));

    const { parts } = dropDisabledOverrides(document.parts, [id], yaml, schema);
    const block = !enabled
      ? emitDisabledBlock(id, true)
      : ownedByPlugin
        ? null
        : emitDisabledBlock(id, false);
    const text = block === null ? joinTopLevel(parts) : appendBlock(parts, block);
    commit(patchPath, text, yaml, schema, lang);
    return { action: enabled ? 'enabled' : 'disabled', id };
  });
}

/**
 * Remove one managed server: its row inside its insert block, plus every
 * override that targeted it.
 * @param ctx - host context.
 * @param input - `{ id }`.
 * @param lang - response language for error messages.
 */
async function removeServer(ctx, input, lang = 'zh') {
  const id = typeof input.id === 'string' ? input.id : '';
  if (id === '') throw new Error(tr(lang, 'rowMissingId'));
  const { patchPath } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);

  return queuedWrite(async () => {
    let document = readDocument(readPatchText(patchPath), yaml, schema);
    const target = document.rows.find((row) => row.id === id);
    if (target === undefined) {
      throw new Error(tr(lang, 'removeTargetMissing', { id }));
    }
    // Dropping the row keeps its siblings; only an emptied block disappears.
    let text = removeRowFromBlock(document.parts, target, yaml, schema).text;
    document = readDocument(text, yaml, schema);
    text = joinTopLevel(dropOverrides(document.parts, [id], yaml, schema).parts);
    commit(patchPath, text, yaml, schema, lang);
    return { action: 'removed', id };
  });
}

/**
 * Re-run one loader entry so its plugin starts again in place — the recovery
 * path for a connection that died past its reconnect budget.
 *
 * Two loader generations are supported, because the row API changed under this
 * plugin:
 * - `@deepseek-ai/cordis-plugin-loader` 1.0.3 and older (dsh ≤ 0.1.6-alpha.x)
 *   dispose a row through the private `entry._dispose()`, which also clears the
 *   entry's fiber, so the `entry.init()` that follows mounts a fresh one.
 * - 1.0.5 and newer (dsh ≥ 0.2.0-rc.x) dropped `_dispose`; the public
 *   `entry.fiber.restart()` replaces it, disposing the running plugin and
 *   re-applying it on the same fiber.
 *
 * `entry.fiber.dispose()` + `entry.init()` is deliberately NOT the newer path:
 * `init()` does not clear `entry.fiber` there, so that pair would leave a
 * second fiber behind.
 * @param entry - the live loader entry for the server.
 * @param serverName - the server's namespace, for messages.
 * @param lang - response language for messages.
 */
async function remountEntry(entry, serverName, lang) {
  if (typeof entry._dispose === 'function' && typeof entry.init === 'function') {
    await entry._dispose();
    await entry.init();
    return;
  }
  const fiber = entry.fiber;
  if (fiber === undefined || fiber.state === FIBER_DISPOSED) {
    throw new Error(tr(lang, 'restartUnmounted', { name: serverName }));
  }
  if (typeof fiber.restart !== 'function') {
    throw new Error(tr(lang, 'restartUnsupported'));
  }
  await fiber.restart();
}

/**
 * Restart one server's live connection by disposing and re-initializing its
 * loader entry. The row's configuration is untouched, so a server whose
 * transport died — a crashed stdio child past its reconnect budget — recovers
 * without a process restart.
 * @param ctx - host context.
 * @param input - `{ id }`.
 * @param lang - response language for messages.
 * @returns a message describing what happened.
 */
async function restartServer(ctx, input, lang = 'zh') {
  const id = typeof input.id === 'string' ? input.id : '';
  if (id === '') throw new Error(tr(lang, 'rowMissingId'));
  const { patchPath, profileDir } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);
  const document = readDocument(readPatchText(patchPath), yaml, schema);
  const statusReaders = await prepareStatusReaders(ctx, profileDir);
  const inventory = buildInventory(ctx, document, lang, statusReaders);
  const server = inventory.servers.find((entry) => entry.id === id);
  if (server === undefined) throw new Error(tr(lang, 'restartTargetMissing', { id }));
  if (!server.enabled) throw new Error(tr(lang, 'restartDisabled', { name: server.serverName }));
  const entry = findEntry(ctx, server.serverName);
  if (entry === undefined) throw new Error(tr(lang, 'restartUnmounted', { name: server.serverName }));
  await remountEntry(entry, server.serverName, lang);
  return tr(lang, 'restarted', { name: server.serverName });
}

/**
 * Save one server's project defaults, or clear them.
 *
 * Each list holds project directories (absolute paths or globs). A session
 * inside an enable path gets every tool from that server ON by default; a
 * session inside a disable path gets every tool OFF by default. An enable path
 * wins when both match. Empty lists clear that side of the binding, and two
 * empty lists remove the binding entirely. The server must already exist in the
 * inventory: binding a name nothing serves would look configured and never do
 * anything.
 *
 * The write lands in the binding table, not the patch layer, so it takes effect
 * in the running process immediately — no loader generation is involved. Live
 * agents are re-synced here as well, so an open session sees the change on its
 * next step.
 * @param ctx - host context.
 * @param input - `{ serverName, paths, disabledPaths }`.
 * @param lang - response language for error messages.
 * @returns `{ action, serverName, paths, disabledPaths, message }`.
 */
async function bindServer(ctx, input, lang = 'zh') {
  const serverName = typeof input.serverName === 'string' ? input.serverName.trim() : '';
  const invalid = validateServerName(serverName, lang);
  if (invalid !== null) throw new Error(invalid);

  const { patchPath, profileDir } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);
  const document = readDocument(readPatchText(patchPath), yaml, schema);
  const statusReaders = await prepareStatusReaders(ctx, profileDir);
  const known = buildInventory(ctx, document, lang, statusReaders).servers.some(
    (server) => server.serverName === serverName,
  );
  if (!known) throw new Error(tr(lang, 'bindUnknownServer', { name: serverName }));

  const collect = (submitted) => {
    const accepted = [];
    for (const item of Array.isArray(submitted) ? submitted : []) {
      if (typeof item !== 'string' || item.trim() === '') continue;
      const path = normalizeBindingPath(item);
      if (path === null) {
        throw new Error(tr(lang, 'bindPathsAbsolute', { path: item.trim() }));
      }
      if (accepted.some((existing) => pathKey(existing) === pathKey(path))) continue;
      accepted.push(path);
    }
    return accepted;
  };
  const paths = collect(input.paths);
  const disabledPaths = collect(input.disabledPaths);

  const table = readBindings(ctx);
  const servers = { ...table.servers };
  if (paths.length === 0 && disabledPaths.length === 0) delete servers[serverName];
  else servers[serverName] = { paths, disabledPaths };
  writeBindings(ctx, servers);
  syncAllAgents(ctx);

  return {
    action: paths.length === 0 && disabledPaths.length === 0 ? 'cleared' : 'bound',
    serverName,
    paths,
    disabledPaths,
    message:
      paths.length === 0 && disabledPaths.length === 0
        ? tr(lang, 'bindCleared', { name: serverName })
        : tr(lang, 'bindSaved', { name: serverName }),
  };
}

/**
 * Import servers from a pasted configuration document. The document may come
 * from any of the tools this module's parser understands — Claude Code, Cursor,
 * VS Code, Codex, OpenCode, Continue, Pi, Cherry Studio, Windsurf, Qoder,
 * CodeBuddy, TRAE, ZCode, or this plugin's own output — because the parser
 * normalizes their dialects. See `./import.js` for the shape table.
 *
 * `input.originalName` turns this into a single-server EDIT from the JSON
 * editor: the paste is then expected to describe exactly the row named by
 * `originalName`, and renaming it there renames that row (keeping its id and
 * its overrides) instead of creating a second server beside it.
 * @param ctx - host context.
 * @param input - `{ json, originalName? }` (json may be a string or object).
 * @param lang - response language for messages.
 * @returns `{ message, created, updated }`.
 */
async function importServers(ctx, input, lang = 'zh') {
  const { servers: parsed, source } = parseMcpConfig(input.json);

  const originalName = typeof input.originalName === 'string' ? input.originalName.trim() : '';
  if (originalName !== '') return importSingleEdit(ctx, parsed, originalName, source, lang);

  // Re-importing a configuration is an ordinary way to update a server, so an
  // entry naming one that already exists is sent as an edit rather than
  // refused as a duplicate.
  const { patchPath } = resolvePatchPath(ctx);
  const { yaml, schema } = await loadYaml(ctx);
  const existing = new Set(
    readDocument(readPatchText(patchPath), yaml, schema)
      .rows.map((row) => row.config.serverName)
      .filter((name) => typeof name === 'string'),
  );

  const created = [];
  const updated = [];
  const skipped = [];
  for (const entry of parsed) {
    const serverName = entry.serverName;
    if (serverName === '') {
      skipped.push(tr(lang, 'importUnnamed'));
      continue;
    }
    // One bad entry must not abandon the rest of a paste: the others are
    // usually fine, so report the failure and keep going.
    try {
      const result = await saveServer(ctx, {
        serverName,
        originalName: existing.has(serverName) ? serverName : undefined,
        transport: entry.transport,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        cwd: entry.cwd,
        url: entry.url,
        headers: entry.headers,
      }, lang);
      (result.action === 'created' ? created : updated).push(result.serverName);
    } catch (error) {
      skipped.push(`${serverName} (${String(error?.message ?? error)})`);
    }
  }

  if (created.length === 0 && updated.length === 0) {
    throw new Error(tr(lang, 'importNone', { detail: skipped.join('; ') }));
  }

  const parts = [tr(lang, 'importRecognized', { source })];
  if (created.length > 0) parts.push(tr(lang, 'importCreated', { names: joinList(lang, created) }));
  if (updated.length > 0) parts.push(tr(lang, 'importUpdated', { names: joinList(lang, updated) }));
  if (skipped.length > 0) parts.push(tr(lang, 'importSkipped', { names: skipped.join('; ') }));
  return { message: parts.join('; '), created, updated, skipped };
}

/**
 * Apply a JSON-editor paste to exactly one existing server.
 *
 * The paste is the whole row, so it must describe one server and no more: a
 * document naming several would leave the user guessing which one won. The
 * entry's own name is what the row becomes, so renaming inside the JSON is a
 * rename of that row — `originalName` is what keeps it from turning into a new
 * server beside the old one.
 * @param ctx - host context.
 * @param parsed - servers the paste described.
 * @param originalName - the row being edited.
 * @param source - the detected dialect, for the message.
 * @param lang - response language for messages.
 * @returns `{ message, created, updated }`.
 */
async function importSingleEdit(ctx, parsed, originalName, source, lang = 'zh') {
  if (parsed.length === 0) throw new Error(tr(lang, 'noServerEntries'));
  if (parsed.length > 1) {
    const names = joinList(lang, parsed.map((entry) => entry.serverName));
    throw new Error(tr(lang, 'editSingleOnly', { count: parsed.length, names }));
  }

  const entry = parsed[0];
  const serverName = entry.serverName !== '' ? entry.serverName : originalName;
  const result = await saveServer(ctx, {
    serverName,
    originalName,
    transport: entry.transport,
    command: entry.command,
    args: entry.args,
    env: entry.env,
    cwd: entry.cwd,
    url: entry.url,
    headers: entry.headers,
  }, lang);

  const renamed = serverName !== originalName ? tr(lang, 'renamedFrom', { name: originalName }) : '';
  return {
    message: tr(lang, 'importEditUpdated', { source, name: serverName }) + renamed,
    created: [],
    updated: [serverName],
    skipped: [],
  };
}

// ── HTTP plumbing ───────────────────────────────────────────────────────────

/** Read a JSON request body with a size ceiling. */
async function readJsonBody(req, lang = 'zh', limitBytes = 512 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw new Error(tr(lang, 'bodyTooLarge'));
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(tr(lang, 'badJson', { detail: String(error?.message ?? error) }));
  }
}

/** Whether a request originated on the loopback interface. */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? '';
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('127.')
  );
}

/** Write one JSON response. */
function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

export const name = 'dsh-mcp-and-tools-manager';
// `tools` is a hard dependency, not a `ctx.get` probe: the project-binding
// guard and the agent-scoped restrictions are the whole of this plugin's
// enforcement, and a declared service parks the plugin until its provider
// exists rather than silently applying with no enforcer.
export const inject = ['webServer', 'tools'];

/**
 * Register the management API on the harness web server.
 * @param ctx - host context carrying `webServer`.
 */
export function apply(ctx) {
  migrateLegacyPluginData(ctx);

  /** Last inventory snapshot, so a burst of page loads costs one file read. */
  let cache = null;

  const listServers = async (lang = 'zh') => {
    const { patchPath, profileDir } = resolvePatchPath(ctx);
    const now = Date.now();
    if (
      cache !== null &&
      now - cache.at < CACHE_TTL_MS &&
      cache.patchPath === patchPath &&
      cache.compactionRevision === toolCompactionRevision
    ) {
      return cache.value;
    }
    const { yaml, schema, degraded, source } = await loadYaml(ctx);
    const document = readDocument(readPatchText(patchPath), yaml, schema);
    const statusReaders = await prepareStatusReaders(ctx, profileDir);
    const serverDescriptions = await collectServerDescriptions(ctx);
    const inventory = buildInventory(ctx, document, lang, statusReaders, serverDescriptions);
    // Say so rather than silently parsing with a weaker engine: the user's
    // patch file is still fully managed, but a report that mentions it saves a
    // round trip.
    if (degraded) inventory.issues.push(tr(lang, 'yamlDegraded', { source }));
    // Report writability before an edit rather than after one fails. Probing
    // the directory covers a patch file that does not exist yet; probing the
    // file covers one that a previous tool left read-only.
    let writable = true;
    try {
      if (existsSync(patchPath)) accessSync(patchPath, constants.W_OK);
      else accessSync(dirname(patchPath), constants.W_OK);
    } catch {
      writable = false;
    }
    const value = {
      patchPath,
      bindingsPath: resolveBindingsPath(ctx),
      profileDir,
      writable,
      servers: inventory.servers,
      issues: inventory.issues,
    };
    cache = { at: now, patchPath, compactionRevision: toolCompactionRevision, value };
    return value;
  };

  /** The composer panel's view of one conversation. */
  const conversationView = async (sessionId, lang) => {
    const state = await listServers(lang);
    const agent = agentForSession(ctx, sessionId);
    // Opening the tools tab is also a good moment to reconcile the live agent:
    // a project default may have changed while the session was idle, and the
    // scope restriction must be lifted before the next step resolves its tools.
    if (agent !== undefined) syncAgentBindings(ctx, agent);
    const cwd = agent === undefined ? undefined : cwdOfAgent(ctx, agent);
    const table = readBindings(ctx);
    const resolveDefaultOff = (serverName, tool) => {
      const mode = bindingModeForCwd(table, serverName, cwd);
      if (mode === 'on') return false;
      if (mode === 'off') return true;
      return tool.defaultOff === true;
    };
    return {
      sessionId,
      disabled: conversationOf(readConversations(ctx), sessionId),
      servers: slimConversationServers(state.servers, resolveDefaultOff),
    };
  };

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const lang = requestLang(url);
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: tr(lang, 'loopbackOnly') });
      return;
    }
    const route = url.pathname.slice(API_PREFIX.length);

    try {
      if (route === '/servers' && req.method === 'GET') {
        sendJson(res, 200, await listServers(lang));
        return;
      }
      if (route === '/refresh' && req.method === 'POST') {
        cache = null;
        sendJson(res, 200, await listServers(lang));
        return;
      }
      if (route === '/save' && req.method === 'POST') {
        const result = await saveServer(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, ...result, state: await listServers(lang) });
        return;
      }
      if (route === '/toggle' && req.method === 'POST') {
        const result = await toggleServer(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, ...result, state: await listServers(lang) });
        return;
      }
      if (route === '/remove' && req.method === 'POST') {
        const result = await removeServer(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, ...result, state: await listServers(lang) });
        return;
      }
      if (route === '/restart' && req.method === 'POST') {
        const message = await restartServer(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, message, state: await listServers(lang) });
        return;
      }
      if (route === '/bind' && req.method === 'POST') {
        const result = await bindServer(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, ...result, state: await listServers(lang) });
        return;
      }
      if (route === '/import' && req.method === 'POST') {
        const result = await importServers(ctx, await readJsonBody(req, lang), lang);
        cache = null;
        sendJson(res, 200, { ok: true, ...result, state: await listServers(lang) });
        return;
      }
      if (route === '/tool-compaction' && req.method === 'GET') {
        sendJson(res, 200, await compactionView(ctx));
        return;
      }
      if (route === '/tool-compaction' && req.method === 'POST') {
        const body = await readJsonBody(req, lang);
        const action = body !== null && typeof body === 'object' ? body.action : undefined;
        if (action === 'settings') {
          const next = readToolCompaction(ctx);
          const config = { ...next.config };
          if (Object.hasOwn(body, 'maxConcurrent')) {
            const parsed = typeof body.maxConcurrent === 'number' ? body.maxConcurrent : Number(body.maxConcurrent);
            if (!Number.isFinite(parsed) || parsed < 1) {
              throw new Error('Invalid compaction concurrency');
            }
            config.maxConcurrent = Math.min(MAX_COMPACTION_MAX_CONCURRENT, Math.floor(parsed));
          }
          if (Object.hasOwn(body, 'minChars')) {
            const parsed = typeof body.minChars === 'number' ? body.minChars : Number(body.minChars);
            if (!Number.isFinite(parsed) || parsed < 0) {
              throw new Error('Invalid compaction minimum characters');
            }
            config.minChars = Math.floor(parsed);
          }
          if (Object.hasOwn(body, 'model')) {
            if (body.model === null) {
              config.model = null;
            } else if (
              typeof body.model === 'object' &&
              !Array.isArray(body.model) &&
              typeof body.model.provider === 'string' &&
              body.model.provider !== '' &&
              typeof body.model.model === 'string' &&
              body.model.model !== ''
            ) {
              config.model = {
                provider: body.model.provider,
                model: body.model.model,
              };
            } else {
              throw new Error('Invalid compaction model selection');
            }
          }
          writeToolCompaction(ctx, { ...next, config });
          sendJson(res, 200, { ok: true, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'compact') {
          const target = body !== null && typeof body === 'object' && body.target === 'servers'
            ? 'servers'
            : 'tools';
          const result = await enqueueCompaction(ctx, {
            target,
            force: body !== null && typeof body === 'object' && body.force === true,
          });
          sendJson(res, 200, { ok: true, result, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'compact-tool') {
          const toolName = typeof body.tool === 'string' ? body.tool : '';
          if (toolName === '' || !compactionCandidates(ctx).some((tool) => tool.name === toolName)) {
            throw new Error('Tool not found for compaction');
          }
          const result = await enqueueCompaction(ctx, {
            target: 'tools',
            onlyName: toolName,
            force: true,
          });
          sendJson(res, 200, { ok: true, result, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'compact-item') {
          const target = body.target === 'servers' ? 'servers' : 'tools';
          const itemName = typeof body.name === 'string' ? body.name : '';
          if (itemName === '') throw new Error('Description name is required');
          if (target === 'servers') {
            const descriptions = await collectServerDescriptions(ctx);
            if (!descriptions.has(itemName)) throw new Error('Server description not found for compaction');
          } else if (!compactionCandidates(ctx).some((tool) => tool.name === itemName)) {
            throw new Error('Tool not found for compaction');
          }
          const result = await enqueueCompaction(ctx, {
            target,
            onlyName: itemName,
            force: true,
          });
          sendJson(res, 200, { ok: true, result, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'stop') {
          // Interrupt the active pass (and anything queued behind it) without
          // removing stored compacted descriptions.
          compactionRuntime.epoch += 1;
          compactionRuntime.queued = 0;
          for (const controller of compactionRuntime.controllers.values()) controller.abort();
          compactionRuntime.controllers.clear();
          compactionRuntime.deletedTools.clear();
          compactionRuntime.deletedServers.clear();
          compactionRuntime.failures = [];
          compactionRuntime.lastError = '';
          sendJson(res, 200, { ok: true, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'delete-tool') {
          const toolName = typeof body.tool === 'string' ? body.tool : '';
          if (toolName === '') throw new Error('Tool name is required');
          const controller = compactionRuntime.controllers.get(`tools:${toolName}`);
          if (controller !== undefined) controller.abort();
          compactionRuntime.deletedTools.add(toolName);
          const next = readToolCompaction(ctx);
          const nextTools = { ...next.tools };
          delete nextTools[toolName];
          writeToolCompaction(ctx, { ...next, tools: nextTools });
          reconcileUncompactDescription(ctx);
          sendJson(res, 200, { ok: true, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'delete-item') {
          const target = body.target === 'servers' ? 'servers' : 'tools';
          const itemName = typeof body.name === 'string' ? body.name : '';
          if (itemName === '') throw new Error('Description name is required');
          const controller = compactionRuntime.controllers.get(`${target}:${itemName}`);
          if (controller !== undefined) controller.abort();
          if (target === 'servers') compactionRuntime.deletedServers.add(itemName);
          else compactionRuntime.deletedTools.add(itemName);
          const next = readToolCompaction(ctx);
          const key = target === 'servers' ? 'servers' : 'tools';
          const nextEntries = { ...next[key] };
          delete nextEntries[itemName];
          writeToolCompaction(ctx, { ...next, [key]: nextEntries });
          reconcileUncompactDescription(ctx);
          sendJson(res, 200, { ok: true, ...(await compactionView(ctx)) });
          return;
        }
        if (action === 'delete') {
          compactionRuntime.epoch += 1;
          for (const controller of compactionRuntime.controllers.values()) controller.abort();
          compactionRuntime.controllers.clear();
          compactionRuntime.deletedTools.clear();
          compactionRuntime.deletedServers.clear();
          compactionRuntime.failures = [];
          const next = readToolCompaction(ctx);
          writeToolCompaction(ctx, { ...next, tools: {}, servers: {} });
          reconcileUncompactDescription(ctx);
          sendJson(res, 200, { ok: true, ...(await compactionView(ctx)) });
          return;
        }
        throw new Error('Unknown tool compaction action');
      }
      if (route === '/tool-default' && req.method === 'POST') {
        const body = await readJsonBody(req, lang);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error(tr(lang, 'toolDefaultNoChange'));
        }
        if (typeof body.enabled !== 'boolean') {
          throw new Error(tr(lang, 'toolDefaultNoChange'));
        }
        if (typeof body.server === 'string') {
          const serverName = body.server.trim();
          if (!/^[A-Za-z0-9_-]{1,32}$/u.test(serverName)) {
            throw new Error(tr(lang, 'toolDefaultUnknownServer', { name: body.server }));
          }
          const before = await listServers(lang);
          const row = before.servers.find((entry) => entry.serverName === serverName);
          if (row === undefined) {
            throw new Error(tr(lang, 'toolDefaultUnknownServer', { name: serverName }));
          }
          const tools = row.live !== undefined && Array.isArray(row.live.tools) ? row.live.tools : [];
          const next = new Set(readToolDefaults(ctx).tools);
          for (const tool of tools) {
            if (body.enabled) next.delete(tool.fullName);
            else next.add(tool.fullName);
          }
          writeToolDefaults(ctx, [...next]);
          cache = null;
          syncAllAgents(ctx);
          sendJson(res, 200, {
            ok: true,
            server: serverName,
            enabled: body.enabled,
            state: await listServers(lang),
          });
          return;
        }
        const fullName = normalizeConversationTool(body.tool);
        if (fullName === null) {
          throw new Error(tr(lang, 'toolDefaultUnknownTool', { name: String(body.tool) }));
        }
        const known = schemasOf(ctx).some((schema) => schema?.name === fullName);
        if (!known) throw new Error(tr(lang, 'toolDefaultUnknownTool', { name: fullName }));
        const next = new Set(readToolDefaults(ctx).tools);
        if (body.enabled) next.delete(fullName);
        else next.add(fullName);
        writeToolDefaults(ctx, [...next]);
        cache = null;
        syncAllAgents(ctx);
        sendJson(res, 200, {
          ok: true,
          tool: fullName,
          enabled: body.enabled,
          state: await listServers(lang),
        });
        return;
      }
      if (route === '/conversation' && req.method === 'GET') {
        const raw = url.searchParams.get('session');
        if (raw === null || raw.trim() === '') {
          sendJson(res, 400, { error: tr(lang, 'conversationSessionRequired') });
          return;
        }
        const sessionId = normalizeSessionId(raw);
        if (sessionId === null) {
          sendJson(res, 400, { error: tr(lang, 'conversationSessionInvalid') });
          return;
        }
        sendJson(res, 200, await conversationView(sessionId, lang));
        return;
      }
      if (route === '/conversation' && req.method === 'POST') {
        const body = await readJsonBody(req, lang);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error(tr(lang, 'conversationNoChange'));
        }
        const raw = body.sessionId;
        if (raw === undefined || raw === null || String(raw).trim() === '') {
          throw new Error(tr(lang, 'conversationSessionRequired'));
        }
        const sessionId = normalizeSessionId(raw);
        if (sessionId === null) throw new Error(tr(lang, 'conversationSessionInvalid'));
        const state = await listServers(lang);
        const table = readConversations(ctx);
        const sessions = { ...table.sessions };
        const conversation = conversationOf(table, sessionId);
        if (body.reset === true) {
          delete sessions[sessionId];
        } else if (typeof body.server === 'string') {
          if (typeof body.enabled !== 'boolean') throw new Error(tr(lang, 'conversationNoChange'));
          const serverName = body.server.trim();
          const row = state.servers.find((server) => server.serverName === serverName);
          if (row === undefined) {
            throw new Error(tr(lang, 'conversationUnknownServer', { name: serverName }));
          }
          if (row.source === 'builtin') throw new Error(tr(lang, 'conversationBuiltinServer'));
          if (body.enabled) {
            conversation.servers = conversation.servers.filter((name) => name !== serverName);
          } else if (!conversation.servers.includes(serverName)) {
            conversation.servers.push(serverName);
          }
          sessions[sessionId] = conversation;
        } else if (typeof body.tool === 'string') {
          if (typeof body.enabled !== 'boolean') throw new Error(tr(lang, 'conversationNoChange'));
          const fullName = normalizeConversationTool(body.tool);
          if (fullName === null) {
            throw new Error(tr(lang, 'conversationUnknownTool', { name: body.tool }));
          }
          const exists = state.servers.some((server) =>
            (Array.isArray(server.live?.tools) ? server.live.tools : []).some(
              (tool) => tool.fullName === fullName,
            ),
          );
          if (!exists) throw new Error(tr(lang, 'conversationUnknownTool', { name: fullName }));
          const serverName = serverOfToolName(fullName);
          const mode =
            serverName === undefined ? null : bindingModeForSession(ctx, sessionId, serverName);
          const defaultOff =
            mode === 'off' || (mode !== 'on' && readToolDefaults(ctx).tools.includes(fullName));
          if (body.enabled) {
            conversation.tools = conversation.tools.filter((name) => name !== fullName);
            conversation.enabled = conversation.enabled.filter((name) => name !== fullName);
            if (defaultOff) conversation.enabled.push(fullName);
          } else {
            conversation.enabled = conversation.enabled.filter((name) => name !== fullName);
            if (!conversation.tools.includes(fullName)) conversation.tools.push(fullName);
          }
          sessions[sessionId] = conversation;
        } else if (
          body.disabled !== null &&
          typeof body.disabled === 'object' &&
          !Array.isArray(body.disabled)
        ) {
          // The composer stages edits locally and saves them in one request, so
          // validate the whole selection before replacing the stored sets.
          const wantedServers = Array.isArray(body.disabled.servers)
            ? body.disabled.servers
            : [];
          const wantedTools = Array.isArray(body.disabled.tools) ? body.disabled.tools : [];
          const wantedEnabled = Array.isArray(body.disabled.enabled)
            ? body.disabled.enabled
            : [];
          const nextServers = [];
          for (const raw of wantedServers) {
            if (typeof raw !== 'string') throw new Error(tr(lang, 'conversationNoChange'));
            const serverName = raw.trim();
            const row = state.servers.find((server) => server.serverName === serverName);
            if (row === undefined) {
              throw new Error(tr(lang, 'conversationUnknownServer', { name: serverName }));
            }
            if (row.source === 'builtin') throw new Error(tr(lang, 'conversationBuiltinServer'));
            if (!nextServers.includes(serverName)) nextServers.push(serverName);
          }
          const knownTools = new Set();
          for (const server of state.servers) {
            for (const tool of Array.isArray(server.live?.tools) ? server.live.tools : []) {
              knownTools.add(tool.fullName);
            }
          }

          const nextTools = [];
          for (const raw of wantedTools) {
            if (typeof raw !== 'string') throw new Error(tr(lang, 'conversationNoChange'));
            const fullName = normalizeConversationTool(raw);
            if (fullName === null || !knownTools.has(fullName)) {
              throw new Error(tr(lang, 'conversationUnknownTool', { name: raw }));
            }
            if (!nextTools.includes(fullName)) nextTools.push(fullName);
          }
          // An enabled name is a per-conversation override of a tool whose
          // effective default is OFF, either from Settings or from a project
          // disable path. Names that are not default-off are redundant and are
          // dropped rather than stored.
          const defaultOffTools = new Set(readToolDefaults(ctx).tools);
          const isDefaultOff = (fullName) => {
            const serverName = serverOfToolName(fullName);
            const mode =
              serverName === undefined ? null : bindingModeForSession(ctx, sessionId, serverName);
            if (mode === 'on') return false;
            if (mode === 'off') return true;
            return defaultOffTools.has(fullName);
          };
          const nextEnabled = [];
          for (const raw of wantedEnabled) {
            if (typeof raw !== 'string') throw new Error(tr(lang, 'conversationNoChange'));
            const fullName = normalizeConversationTool(raw);
            if (fullName === null || !knownTools.has(fullName)) {
              throw new Error(tr(lang, 'conversationUnknownTool', { name: raw }));
            }
            if (!isDefaultOff(fullName)) continue;
            if (!nextEnabled.includes(fullName)) nextEnabled.push(fullName);
          }
          conversation.servers = nextServers.sort();
          conversation.tools = nextTools.sort();
          conversation.enabled = nextEnabled
            .filter((name) => !conversation.tools.includes(name))
            .sort();
          sessions[sessionId] = conversation;
        } else {
          throw new Error(tr(lang, 'conversationNoChange'));
        }
        if (
          conversation.servers.length === 0 &&
          conversation.tools.length === 0 &&
          conversation.enabled.length === 0
        ) {
          delete sessions[sessionId];
        }
        writeConversations(ctx, sessions);
        syncAllAgents(ctx);
        sendJson(res, 200, { ok: true, ...(await conversationView(sessionId, lang)) });
        return;
      }
      sendJson(res, 404, { error: tr(lang, 'unknownRoute', { route }) });
    } catch (error) {
      sendJson(res, 400, { error: String(error?.message ?? error) });
    }
  };

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        // `auth: 'required'` opts the management API into the harness web
        // server's admission control (default since 0.2.2-rc.2): an
        // unauthenticated or cross-origin caller is rejected before the
        // handler runs, which closes the CSRF-style hole that the loopback
        // check alone (it cannot see the request origin) left open.
        auth: 'required',
        handler,
      }),
    'dsh-mcp-and-tools-manager: management API',
  );

  applyProjectBindings(ctx);

  reconcileUncompactDescription(ctx);
  if (typeof ctx.on === 'function') {
    ctx.effect(
      () => {
        const offAssemble = ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
          const presented = await next();
          return applyCompactedServerSections(ctx, presented);
        });
        return () => {
          if (typeof offAssemble === 'function') offAssemble();
        };
      },
      'dsh-mcp-and-tools-manager: MCP server description compaction',
    );
  }
  if (typeof ctx.on === 'function') {
    ctx.effect(
      () => {
        const offToolsChange = ctx.on('tools/change', () => {
          // Registering or removing the full-description helper itself emits
          // tools/change. Never treat that internal reconciliation as a new
          // user/tool event that should trigger automatic compaction.
          if (compactionRuntime.reconciling) return;
          reconcileUncompactDescription(ctx);
        });
        return () => {
          if (typeof offToolsChange === 'function') offToolsChange();
        };
      },
      'dsh-mcp-and-tools-manager: tool compaction registry sync',
    );
  }
  ctx.effect(() => () => {
    compactionRuntime.epoch += 1;
    const dispose = compactionRuntime.fullToolDispose;
    compactionRuntime.fullToolDispose = undefined;
    if (typeof dispose === 'function') {
      try {
        dispose();
      } catch {
        // Ignore teardown failures.
      }
    }
  }, 'dsh-mcp-and-tools-manager: tool compaction lifecycle');
}

export default { name, inject, apply };
