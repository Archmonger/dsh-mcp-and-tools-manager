# dsh-mcp-and-tools-manager

[Changelog](CHANGELOG.md)

**Install:** `dsh plugin --profile web add dsh-mcp-and-tools-manager`

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this
repository and display its plugin information.

An MCP server manager plugin for DeepSeek Harness: it adds an "MCP" page to the
settings sidebar, where you can inspect, enable/disable, edit, restart, delete
and add MCP servers — and **bind a server to specific project directories** so
that only those projects can use it.

Why this plugin exists:

- To manage MCP servers in DeepSeek Harness without ever opening a config file.
- Most MCP-related plugins on the plugin market target older DSH releases and
  simply do not work on current ones, so I had to write my own.

If this plugin stops working on a newer DSH release, please open an issue.

## UI tour

**Settings → MCP and Tools**: the server list, connection state and enable/disable toggles.
Each row's edit / restart / delete / project-default actions are icon buttons whose
labels appear on hover; the second line carries the connection state, the tool
count and the project-default state.

**Expand a server**: every tool the server currently registers with the model,
with descriptions. An expanded row also opens with a project-default summary
listing the directories where its tools are enabled or disabled by default.

**Add**: paste an MCP configuration from any tool — the format is detected
automatically (Codex's TOML and JSON-with-comments included).

**Edit · form mode**: edit field by field; switch to JSON mode at any time from
the dialog header.

**Edit · JSON mode**: opens pre-filled with the server's current configuration;
paste a whole replacement block, and renaming is just changing the name.

## Installation

**Requirements:** DSH >= 0.2.2-rc.2 and < 0.5.0 (the 0.3.x and 0.4.x series included).
The management API relies on the harness web server's admission control
(`auth: 'required'`), which landed in `0.2.2-rc.2`; older harnesses ignore it
and would leave the route public.
DSH itself needs Node.js >= 24.2.0 and Git >= 2.31.0.

### Option 1: one-click install from the plugin market

If you have [dshmarket](https://github.com/dsh-market/dsh-market) installed,
open **Settings → Plugin market**, search for `dsh-mcp-and-tools-manager`, and click
install.

### Option 2: command line

Pick any one of the three sources (`--profile web` installs into the `web`
profile; substitute your own profile name as needed):

```sh
# npm package (available once published)
dsh plugin --profile web add dsh-mcp-and-tools-manager

# GitHub repository
dsh plugin --profile web add https://github.com/Archmonger/dsh-mcp-and-tools-manager.git

# Local directory (clone this repository first; installed as a link, so edits
# take effect immediately — handy for development)
dsh plugin --profile web add <the cloned repository directory>
```

Restart dsh (or wait for the profile hot-reload); the page appears under
**Settings → MCP and Tools**.

### Verify

Open dsh web and go to **Settings → MCP and Tools** (the chain-link icon in the sidebar).
If the page does not show up, check in this order:

1. Switch to the latest Chrome/Edge — plugin bundles can fail to load on
   Chromium kernels older than 122;
2. Confirm it is installed into the profile you are actually running
   (`dsh plugin --profile web ls` lists the profile contents);
3. If the browser console shows errors, [open an issue](../../issues/new) with
   the message attached.

### Update & uninstall

```sh
dsh plugin --profile web ls                          # list installed plugins
dsh plugin --profile web add dsh-mcp-and-tools-manager    # update (re-adding installs the latest)
dsh plugin --profile web remove dsh-mcp-and-tools-manager # uninstall
```

With the plugin market installed, updates can also be done with one click on
its page. Uninstalling keeps the MCP server rows this plugin wrote into the
profile patch layer — that is your configuration data and will not be deleted.

## Features

| Capability | Description |
| --- | --- |
| List | Shows the MCP servers from the config file |
| Expand | Open a row to see every tool the server registers with the model, with descriptions |
| Enable / disable | Writes a `disabled` override into the patch layer; takes effect hot in ~1 s, no dsh restart |
| Edit | Two switchable modes: **form** (field by field) or **JSON** (one large textarea), see below |
| Restart | Destroys and re-initializes the server's connection in place (config unchanged); for recovering from dropped connections |
| Delete | Removes the server and all of its override rows from the config file |
| Icon actions | Each row's edit / restart / delete / project-default actions are **icon buttons**; hovering (or reaching them with Tab) shows the label, which is also carried in `aria-label` for screen readers |
| Add | Paste an MCP configuration from **any mainstream tool**; the format is detected, and multiple servers per paste are supported (see table below) |
| Project defaults | Enable or disable every tool from a server by default for sessions in selected project directories (globs supported). Enable wins on overlap; explicit conversation switches still win. Other projects keep the normal defaults. Takes effect on save, without touching the MCP connection (see below) |
| Per-conversation tools | In each conversation's chat input, switch off every tool on an MCP server, or an individual tool, for that conversation only, then click Save. Defaults set in Settings → MCP and Tools can be overridden per conversation; **Apply defaults** clears those overrides (see below) |
| Description compaction | Replace long tool and MCP server descriptions with model-generated `COMPACTED:` versions that are smaller than the originals, while keeping the full originals retrievable on demand through `uncompact_description` (see below) |
| Language | English only. The page, host-side messages and documentation are all in English |

## The server row

A row answers "how is this server doing right now", read left to right and top to
bottom:

```
⌄  [D]  dbx ✓
        ● Connected  25 tools  All projects
```

- **⌄** expands or collapses the server's tool list;
- the **square avatar** holds the server name's first letter, coloured from the
  name — a different name gets a different colour, which makes a long list
  scannable;
- **dbx ✓** is the server name; the check means it is enabled (it is withheld
  while the connection is known to be down — see below);
- the second line carries the **connection state** (Connected / Connecting /
  Reconnecting / Pending / Failed / Disconnected / Missing credentials / May be
  disconnected / Unloading / Disabled), the **tool count**, and the
  **project-default state** (`All projects`, or `Default-on in N project(s)`). A bound
  row paints that chip's **text** green, and hovering it lists the bound
  directories;
- the badge reports the **MCP handshake**, not "the plugin entry mounted". A
  child process that never starts, a failed handshake or a failed auth all happen
  after the entry loaded, so the entry stays `active` forever — which is how a
  row could claim "Connected · 0 tools"
  ([#6](https://github.com/appthin/dsh-mcp-manager-plus/issues/6)). The order is
  now:
  1. use the connection state from `dsh-mcp-client` when it can be read:
     `failed` → Failed, `closed` → Disconnected, `connecting` / `reconnecting` →
     Connecting / Reconnecting, `waiting-credentials` → Missing credentials,
     `waiting-authorization` → Authorization required,
     `connected` → Connected;
  2. when it cannot be read, an **enabled, mounted row exposing zero tools**
     degrades to "May be disconnected" (amber dot) instead of claiming a
     connection; a row with tools gets no such field, because registered tools
     already prove the handshake happened.

  Failure details (`spawn ENOENT` and friends) and reconnect progress go in the
  badge's hover title.
- the far right is the **enable/disable switch**, preceded by up to four icon
  buttons (which ones a row has depends on what it can do, see the table):

| Icon | Action | Notes |
| --- | --- | --- |
| Pencil | Edit | Opens the edit dialog (form / JSON modes); only on rows from the config file |
| Circular arrow | Restart | Reconnects in place, configuration unchanged; shown only while the server is mounted |
| Bin (red) | Delete | Removes the row and its override rows from the config file; only on rows from the config file |
| Folder with a lock | Project defaults | Opens the two-list project-defaults dialog; its outline turns green once paths are set. Shown whenever the row has a serverName |

The buttons are icons only, with their names in a hover tooltip. So that a mouse
is not required, the name is carried in three places: `aria-label` (the
accessible name), `title` (the native tooltip for touch and for anything that
ignores CSS), and `data-tip` (the tooltip the stylesheet paints immediately —
the native `title` waits about a second).

Deployment-provided and built-in rows cannot be edited or deleted, so they carry
only restart and project-defaults, plus a source tag at the end of the second line
(`Deployment` / `Built-in`). **Servers you added yourself no longer show a
"Config file" style tag** — that slot now holds the more useful project-default state.

## The two edit modes

When editing an existing server, the dialog header carries a **segmented
switch** (with icons and a sliding indicator, `radiogroup` semantics, arrow-key
navigable) to flip between modes at any time:

- **Form mode**: edit field by field (server name, transport, command, args,
  env, cwd, URL, headers).
- **JSON mode**: one large textarea that **opens pre-filled with the server's
  current configuration** (not an empty box or an example), so you can paste a
  whole replacement block — especially handy for configs copied from elsewhere.
  A collapsible format guide above the box lists the supported tools and their
  container keys, shared with the "Add" dialog.

Both modes write to the same row, therefore:

- **Renaming in JSON mode renames the row**: it keeps the original `id` and its
  enable/disable overrides instead of creating a duplicate;
- JSON mode supports every import format (Codex's TOML included), since format
  parsing is independent of add-vs-edit;
- A paste containing **multiple** servers is rejected with their names listed,
  avoiding the "which one actually got saved?" ambiguity;
- Switching back to form mode reads the row from disk, so half-edited JSON
  never leaks across modes.

> JSON mode exists only for **existing** servers: saving JSON means "update the
> named row", which needs a row name. New servers go through "Add", which is
> already JSON mode.

The container-key table in the format guide (`FORMAT_ROWS`) must agree with the
parser or the guide would lie — a test in `test/client.test.mjs` cross-checks
both: every key in the table must actually parse, and all 14 tool names the
parser supports must appear in the table.

## Supported import formats

Paste as-is; the plugin recognizes container keys, field names and file syntax:

| Tool | Container key | stdio | Remote | Notes |
| --- | --- | --- | --- | --- |
| Claude Code · Cursor · Windsurf · Qoder · Cherry Studio · CodeBuddy · TRAE · ZCode | `mcpServers` | `command`/`args` | `url`/`headers` | the standard format |
| DeepSeek Harness (this plugin itself) | `mcpServers` | `command`/`args` | `url`/`headers` | native format |
| VS Code | **`servers`** | `command`/`args` | `type:"http"` + `url` | different outer key |
| Codex | `mcp_servers` | `command`/`args` | `url` | **TOML**, not JSON |
| OpenCode | `mcp` | `type:"local"`, **command is an array** | `type:"remote"` + `url` | most divergent shape |
| Continue | `mcpServers` **array** | `command`/`args` | — | name lives inside each entry |
| Pi | `mcpServers` + `settings` | `command`/`args` | `transport:"streamable-http"` | `settings` is ignored |

These variations are also handled:

- **TOML input**: Codex's `config.toml` can be pasted directly (including
  nested `[…​.env]` tables and inline comments).
- **JSON comments and trailing commas**: docs for several tools carry `//`,
  `/* */` and trailing commas — all parse fine.
- **`type:"sse"`** maps onto this plugin's streamable-http transport.
- **`serverUrl`** (Windsurf's remote spelling), **`http_headers`** (Codex) and
  **command arrays** (OpenCode) are all filed correctly.
- **Unknown fields** such as `enabled`, `lifecycle` or `description` never fail
  an import; they are just not written to the config.

The import reports the detected source, e.g. `Recognized Codex configuration; added xxx`.
A single failing entry is skipped and listed with its reason, so one bad block
does not waste the whole paste.

## Where the config lives

The plugin's single source of truth is the current profile's user patch layer:

```
$DSH_HOME/profiles/<profile>/cordis.patch.yml
```

Adding an MCP server appends one loader patch entry to that file:

```yaml
- insert:
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: github
        transport: stdio
        command: npx
        args: ["-y", "@modelcontextprotocol/server-github"]
        env:
          GITHUB_TOKEN: "…"
```

Disabling writes a sibling override row instead:

```yaml
- id: mcp-github
  disabled: true
```

Because the profile runs with `patchReload: live`, the loader re-orchestrates
the plugin tree within about a second of each save, so config changes are both
**persistent and hot-effective** — the plugin never mutates the running loader
tree; it only writes the file, then the browser briefly polls to observe the
converged state.

## Project defaults

MCP servers are globally available to the whole DSH instance by default. A
project binding does **not** hide a server. Instead, it holds two lists of
project directories or globs:

- **Enable by default** — sessions whose working directory matches one of these
  directories (or lives inside one) get every tool from that server **ON by
  default**, including tools you marked **Off by default** in Settings → MCP and
  Tools.
- **Disable by default** — sessions inside one of these directories get every
  tool from that server **OFF by default**, including tools that are on in
  Settings.

If a directory matches both lists, **the enable list wins**. Explicit
per-conversation switches still win over both: a server or tool turned off in
the conversation's **Modify Tools** tab stays off, and a tool turned on there
stays on.

Click the folder-with-a-lock icon at the right of a row (its tooltip reads
"Project defaults"). The dialog has one field for each list, with one absolute
directory or glob per line:

```
Enable by default
D:\work\my-project
~/work/project-*

Disable by default
D:\work\legacy
~/work/archive
```

Once saved:

- Sessions in an **enable** directory see every tool from that server enabled by
  default; sessions in a **disable** directory see every tool disabled by
  default.
- Sessions in **other projects** keep the normal defaults: tools marked **Off by
  default** stay off unless the conversation turns them on, and tools that are
  on by default stay on.
- Sessions that are already open are re-evaluated immediately — no dsh restart,
  and the MCP connection itself is never touched;
- An existing binding can be changed at any time by clicking that icon again; the
  dialog opens pre-filled with both lists;
- Clearing **both** lists removes the binding, returning the server to the
  normal defaults everywhere.

Matching rules (`pathKey` / `isWithin` in `lib/index.js`):

- Only **absolute paths** are accepted; `~` expands to the current user's home
  directory. A relative path is refused with a reason;
- Wildcards are supported: `*` matches within one path segment, `**` matches any
  number of segments, and `?` matches one character. For example
  `/home/*/projects` covers every user's `projects` directory, and
  `/srv/**/projects` covers nested layouts;
- On Windows matching is case-insensitive, `/` and `\` are equivalent, and a
  trailing separator is optional;
- The test is "is it this directory, or below it", so binding `E:\work\alpha`
  does **not** match the name-prefix sibling `E:\work\alphabeta`. A glob such
  as `E:\work\*` does cover both.

Bindings live in **this plugin's own file**, not in the patch layer:

```
$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/bindings.json
```

(override with the `DSH_MCP_AND_TOOLS_MANAGER_BINDINGS` environment variable). Keeping them
out of the patch layer is deliberate: that layer composes the running plugin
tree, so a binding written there would remount every MCP connection on each
edit. Bindings are just plugin data, and an edit applies immediately in the
running process.

Deliberate limits, so you know what you are getting:

- **It is not a sandbox.** A binding only changes the *default* state of a
  server's tools for matching sessions. The MCP server process and its
  connection still exist (the config row remains global); explicit conversation
  switches and the settings defaults still apply everywhere else.
- **When the working directory cannot be determined, no project override is
  applied** (fail-open): the session keeps the normal defaults rather than
  being locked out of its own tools.
- **A damaged or missing `bindings.json` reads as "no bindings"**, i.e. back to
  the normal defaults everywhere — one bad edit cannot make a server unusable.
- A binding is keyed by **serverName**, independent of the row's `id` in the
  patch layer; renaming the server (a new serverName) is a different server and
  must be bound again.

## Per-conversation tools

The **Tools** button at the left of the chat input opens the **Modify Tools**
tab in the right sidebar. It lists every MCP server in the workspace and the
tools each one currently exposes, plus a synthetic **deepseek-harness** row for
tools that come from neither an MCP server nor a built-in provider:

- the toolbar above the list shows the conversation-wide ratio of enabled to
  total tools (for example `70 of 102 tools`), plus **Unsaved changes** while a
  draft is pending;
- the server header shows the enabled-to-total ratio for its tools in this
  conversation (for example `15 of 25 tools`) and carries a **Toggle All** button
  that turns every tool in that server on or off for this conversation; turning
  them all off leaves the server mounted but exposes no tools to this
  conversation, and clicking the button again turns them all back on;
- expanding a server and switching an **individual tool** off hides only that
  tool; the tool rows are native disclosure rows with checkbox controls, so they
  behave like the rest of the sidebar;
- built-in tool providers (Computer Use, Browser Use) carry a **Built-in** tag;
  they can be disabled per tool, but not as a whole server;
- the **deepseek-harness** row groups core harness tools and tools contributed
  by other plugins; the same per-tool switches and **Toggle All** button apply,
  and its tools are validated and persisted like any other conversation tool;
- a tool whose default is off starts switched off here too; turning it back on
  records a per-conversation override, and turning it off again removes that
  override;
- changes are staged locally; click **Save** to apply them to the conversation.
  **Enable all** clears every switch in the draft, and Save is still required.
- **Apply defaults** clears this conversation's overrides in one request and
  returns it to the defaults from Settings → MCP and Tools. It is disabled when
  the conversation has no overrides and no unsaved edits.

### Tool defaults

Every tool row in **Settings → MCP and Tools** carries an **On by default / Off by default**
switch. That page also lists the synthetic **deepseek-harness** row, so core
harness tools and tools from other plugins can be given a default there too. Turning it off hides that tool from every conversation and refuses calls
to it, without disabling its server. A conversation can opt back in from the
**Modify Tools** tab, as described above. The settings switch writes
immediately through `POST /mcp-and-tools-manager/tool-default`; the **Toggle All**
button in a server's tools header flips every tool default on that server in one
request (`{ server, enabled }`).

Defaults live in this plugin's data directory:

```
$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/tool-defaults.json
```

(override with `DSH_MCP_AND_TOOLS_MANAGER_TOOL_DEFAULTS`). The file lists the full tool
names that are off by default; a damaged or missing file reads as "everything on
by default". The per-conversation file keeps an `enabled` list of default-off
tools that the conversation turned back on, so the two files never need to be
rewritten together.

The settings belong to one conversation. Another conversation keeps its own
switches, and changing them never touches the MCP connection or the global
configuration. Disabled tools are filtered out of that session's tool list and
a call that still arrives is refused with a message naming the conversation
switch.

### Description compaction

**Settings → MCP and Tools** includes a **Description compaction** panel for
shortening long tool and MCP server descriptions without losing information:

- Compaction is always user-triggered; there is no automatic background pass.
  **Compact Tools** and **Compact Servers** each run an immediate pass over
  entries missing a compacted description. Their split-button menus offer
  **Re-compact All Tools** and **Re-compact All Servers**, which force every
  currently registered tool or MCP server through compaction. **Delete
  Compaction** removes all stored compacted descriptions and restores the
  originals. The panel shows a pill with the aggregate character-count saving
  across compacted tools and servers (for example, `~37% smaller (total)`).
  While a pass is active or queued, the compact buttons are replaced by
  **Stop**, which interrupts the pass (and clears queued passes) without
  deleting stored compacted descriptions.
- **Compaction Model** selects any model configured in DSH, or **DSH default**.
  Compaction requests disable thinking when the model exposes an `off` effort
  and time out after 120 seconds (`DSH_MCP_AND_TOOLS_MANAGER_COMPACTION_TIMEOUT_MS`
  overrides the timeout for tests).
- **Max Concurrent** controls how many descriptions are compacted in parallel
  within a pass (default 4, range 1–16). The panel shows live progress as each
  result is accepted, including which entries are queued/running, and lists any
  failures with their error code. Typing is kept local until the field loses
  focus or Enter is pressed, so multi-digit entry does not refresh the panel.
- **Minimum Characters** sets the minimum original description length eligible
  for compaction (default 50). Shorter tool and server descriptions are skipped
  by every compaction pass.
- Click a tool's name to replace its row with a details view showing the full
  original and the compacted description (or **N/A** when no compaction exists),
  plus **Re-generate** and **Remove** actions for that tool. Click the name again
  to collapse it. Accepted per-tool changes are reflected in the live tool list
  immediately.
- When an MCP server supplies instructions, its description appears in the
  server's expanded tool view (using the compacted version when available).
  Clicking it opens a server details view with the full and compacted
  descriptions, a word-level diff between them, a saving percentage, and
  **Re-generate** / **Remove** actions.

A compaction result is accepted whenever the stored text plus the
`COMPACTED: ` marker is smaller by any amount than the original. The system
prompt asks the model for a concise, dense description that preserves essential
information and tells it that the original is not lost because
`uncompact_description` can retrieve it.
During **Re-compact All**, a replacement must also be strictly shorter than the
entry's previous compacted description; otherwise the old compaction is kept and
the attempt is reported as a failure. When a response
is longer than the original, the model gets a follow-up turn with the feedback
`Compaction failed: generated description is longer than the original. Try again.`
Compaction passes are serialized so only one pass runs at a time; queued passes
wait for the active one, while entries inside a pass use the configured
concurrency. Deleting all compactions aborts any active pass and restores the
original descriptions. Removing one entry's compaction aborts its in-flight
request without disturbing the rest of the pass.

Compacted descriptions are stored long-term in this plugin's data directory:

```
$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/tool-compaction.json
```

(override with `DSH_MCP_AND_TOOLS_MANAGER_TOOL_COMPACTION`). A stored row is
reused only while its original description still matches; otherwise the plugin
falls back to the original unmodified description. While any tool has a valid
compacted description, or any MCP server has a stored compaction, the plugin
registers `uncompact_description(type, name)` so the model can retrieve an
original tool or server description on demand. Asking it for a tool or server
whose description was already shown in full returns
`Tool description already provided in full, no further details available.`
An unknown tool returns `Tool not found: <name>` and an unknown server returns
`MCP server not found: <name>`.

MCP server instructions are intercepted through DSH's
`system-prompt/assemble` section registry: sections named `mcp:<server>` have
their text replaced with the `COMPACTED:` version while a valid stored
compaction exists, preserving the section header. The stored file keeps tool
rows under `tools` and server rows under `servers`.

State lives beside the binding table, in this plugin's own data directory:

```
$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/conversation-tools.json
```

(override with the `DSH_MCP_AND_TOOLS_MANAGER_CONVERSATIONS` environment variable). A
damaged or missing file reads as "nothing disabled". The key is the session id,
so a subagent session has its own switches rather than inheriting the parent
conversation's.

## Security model

- **Host admission, then loopback.** The route is registered with
  `auth: 'required'`, so the harness web server's admission control rejects
  unauthenticated or cross-origin callers before the handler runs; the
  loopback check (non-loopback origins get a 403) is defense in depth, not the
  only gate.
- **Validate before writing.** Every candidate file is re-parsed as a
  top-level loader patch array; a parse failure refuses the write, so one bad
  edit cannot break the next boot.
- **Nothing outside its jurisdiction.** The file is hand-written by users:
  comments, unrelated entries and unknown fields survive a rewrite untouched —
  only the one modified block is rewritten.
- **Secrets stay local.** Values whose keys look like
  `KEY|PASSWORD|SECRET|TOKEN` are masked on read, and unmasked again when the
  browser echoes them back; real secrets never appear on the page.
- **Bundle-provided servers are read-only.** Rows contributed by the bundle
  layer can be enabled/disabled but not edited or deleted.
- **Project defaults only ever hold local data.** The binding table is served
  by the same loopback API, accepts absolute paths and globs only, and is
  re-parsed before writing; it never enters the patch layer, so editing a
  binding cannot affect how the plugin tree is composed.

## Development

```sh
node test/run.mjs          # all eight suites
```

| Suite | Coverage |
| --- | --- |
| `test/patch.test.mjs` | patch-layer segmentation, parsing, validation, generation and byte-exact round-trips |
| `test/yaml.test.mjs` | the `js-yaml` compatibility layer: capability probing, skipping an incompatible copy, and `!!js` fidelity under the degraded parser |
| `test/import.test.mjs` | config formats of 14 tools, the TOML subset, JSON comments and trailing commas |
| `test/editjson.test.mjs` | JSON-mode editing: in-place updates, renames keeping id and overrides, multi-server rejection |
| `test/host.test.mjs` | every host-side HTTP route, driving the real `apply()` through a fake Cordis context; project-default overrides, per-session tool restrictions, per-conversation switches, the synthetic harness row, global tool defaults and tool description compaction included |
| `test/client.test.mjs` | whether the shell can load the browser bundle and register the settings page, the composer tools button and the right-sidebar tools tab; the mode switch, the icon buttons' three label carriers, the settings default switches and that the card does not clip its tooltips |
| `test/compose.test.mjs` | composing a real profile from the bundle layer, confirming this plugin's rows mount |
| `test/live.test.mjs` | read-only run against the real profile, confirming live configs read correctly with secrets masked |

The tests use no test framework — just Node's built-in `node:test` — and reuse
the `js-yaml` from the profile (the same parse path as the runtime, compatibility
layer in `lib/yaml.js` included).

> One case in `test/compose.test.mjs` composes the real profile's plugin tree and
> asserts that no two bundles insert the same row id. It reads the profile on
> **this machine**, so if two installed plugins collide on an id that case fails
> — that is a problem with your profile, not a regression in this plugin, and the
> failure names the colliding id.

### Layout

| File | Purpose |
| --- | --- |
| `lib/index.js` | host side: HTTP API, inventory projection, write operations, and project-default storage plus enforcement |
| `lib/import.js` | import parsing: each tool's config format → this plugin's server shape |
| `lib/patch.js` | patch-layer read/write: segmentation, parsing, validation, generation |
| `lib/yaml.js` | `js-yaml` compatibility: capability probing, skipping an incompatible copy, and a degraded parser when no copy can carry the custom type |
| `lib/client.js` | browser side: the settings page UI (hand-written lazy-CJS bundle, no build step) |
| `cordis.patch.yml` | the bundle patch inserting this plugin into the profile's layer stack |

### Helper scripts

| Script | Purpose |
| --- | --- |
| `node tools/e2e-import.mjs` | boots a real host and POSTs each of the 14 tool formats to `/import`, then validates the written patch rows |
| `node tools/roundtrip-json.mjs` | verifies the JSON editor's pre-filled config round-trips byte-for-byte (confirming unchanged content drops no fields) |
| `node tools/check-client-bundle.mjs` | loads the client bundle the way the shell does and checks the registration result and nav-icon CSS |
| `node tools/check-segmented.mjs` | checks the segmented switch's slider geometry (inset, half-width, offset) against the track assumptions |
| `node tools/preview-edit-modes.mjs` | renders both edit-dialog modes with the real components into `edit-modes-preview.html` |
| `node tools/preview-row.mjs` | renders every shape of server row (user / bundle / builtin / disabled / bound / expanded) into `row-preview.html` |
| `node tools/preview-actions.mjs` | renders each icon button with its tooltip, one at a time and at 3×, into `actions-preview.html` |
| `node tools/preview-tips.mjs` | checks that a tooltip escapes the card, that the last button's tip stays right-aligned, and that the bottom corners survive without `overflow:hidden`, into `tips-preview.html` |
| `node tools/check-nav-icon.mjs` | checks that the nav icon's mask payload is a drawable 16×16 template |
| `node tools/gen-icon-preview.cjs` | extracts icons from the dsh web bundle into the `icon-options.html` comparison page |
| `node tools/dump-icon.cjs <IconName>` | prints an icon's SVG path for hand-written overrides |
| `node tools/verify-release.mjs [version]` | post-publish verification: the registry serves the version, a fresh install pulled its own `js-yaml`, and both halves of the "profile hoists a v5" scenario; `--sync-mirror` also waits for the npmmirror mirror |

## License

MIT
