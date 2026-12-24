# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers
follow [Semantic Versioning](https://semver.org/lang/en/).

Development before 0.3.1 happened before the public repository existed, so no
history was kept.

## [Unreleased]

## [0.10.0] - 2026-12-24

### Fixed

- The "auto" language mode no longer pins the settings page to the Chinese
  dictionary on every host. The locale mirror read `id` off the host's
  `LocaleSnapshot`, but the snapshot publishes the effective locale as
  `active` (`{ active, locales, revision }`) — `id` only exists on the
  per-locale definitions inside `locales`, so the read was always `undefined`
  and resolved to `zh`. The shipped `zh`/`en` dictionaries are identical
  today, which hid the bug; the mirror now reads `snapshot.active`, and a
  regression test asserts the contract against the executable bundle.

### Added

- DSH 0.4.x support: the `engines.dsh` and `@deepseek-ai/dsh` peer dependency
  ranges now accept `0.4.0-alpha.1` up to `< 0.5.0-0`. Every host surface the
  plugin uses was verified unchanged or additive-only in 0.4.0-alpha.1 — web
  server admission control (`auth: 'required'`), loader entries and fiber
  restart, the agents service and its lifecycle events, the tools registry
  (`register`/`guard`/scoped `restrict`/`getAll`), the system prompt,
  `agentDefaultModel`, `workingDirectory`, and `llm.stream` /
  `llm.resolveModelInfo` — and every client surface (`__ModuleLoader__`, the
  `settings.section` and `settings.section.icon` slots, `locale.register`,
  client discovery, and cookie-based API admission) likewise. No code changes
  were required; the plugin's existing feature detection already covers every
  divergent shape. As on 0.3.0-rc.x, the MCP connection-status API is not
  re-exported from the client package entry in 0.4, so the live badge keeps
  using the tool-presence fallback until upstream re-exports it.

## [0.9.0] - 2026-12-24

### Added

- Description compaction now covers both tool descriptions and MCP server
  instructions. Long descriptions can be replaced with LLM-generated
  `COMPACTED:` summaries stored long-term, accepted whenever they are smaller by
  any amount than the original including the prefix. The system prompt asks for
  a concise, dense description and notes that the original can be retrieved on
  demand through `uncompact_description(type, name)`. When any tool or server
  has a stored compaction, that helper serves the full original; otherwise the
  plugin falls back to the original whenever no valid compaction exists.
- **Settings → MCP and Tools** now has a **Description compaction** panel with
  **Compact Tools** and **Compact Servers** split buttons (each offering a
  **Re-compact All** menu action), **Delete Compaction**, a
  **Compaction Model** selector (configured DSH models plus DSH default), and a
  **Max Concurrent** setting (default 4, range 1–16). The per-tool
  details view shows both descriptions (or **N/A** when none exists) with
  **Re-generate** and **Remove** actions, live progress, and a failure list with
  error codes. Requests disable thinking when possible, time out after 120
  seconds, retry once with system feedback when the output is too long, and
  passes are serialized so only one compaction pass runs at a time. A pill
  reports the aggregate space saving across compacted tools and servers.
  **Compact** actions only fill missing descriptions, and editing **Max
  Concurrent** no longer loses focus after each digit. While compaction is
  active, the compact buttons become **Stop**, which interrupts the pass (and
  clears queued passes) without removing stored compacted descriptions.
- Added a **Minimum Characters** compaction setting defaulting to 50;
  descriptions shorter than it are skipped by compaction passes.
- MCP server descriptions appear in the expanded server tool view, using the
  compacted version when available. Clicking one opens a details view with the
  full and compacted descriptions, a word-level diff, saving percentage, and
  per-server **Re-generate** / **Remove** actions.
- Automatic background compaction and its GUI toggle have been removed;
  compaction now runs only when the user starts a pass.

## [0.8.0] - 2026-12-16

### Added

- DSH 0.3.x support: the `engines.dsh` and `@deepseek-ai/dsh` peer dependency
  ranges now accept `0.3.0-rc.1` up to `< 0.4.0-0`. Every host surface the
  plugin uses was verified unchanged in 0.3.0-rc.3 — web server admission
  control, tool registry guards and agent-scoped restrictions, agent lifecycle
  events, loader entries, the sidebar and settings slots, and the client
  module loader.
- The live connection badge accepts the 0.3 bridge status export name
  (`connectionStatusIn(fiber)`) alongside the legacy `connectionStatusOf`, so
  server cards pick up the real connection state on any DSH whose
  `@deepseek-ai/dsh-mcp-client` entry exports one. Note: 0.3.0-rc.x no longer
  exports either name from the package entry — the status surface is reachable
  only through the MCP client host — so on those builds the badge falls back
  to the documented tool-presence signals (amber "May be disconnected", or
  tool count) until a future DSH release re-exports the passive status API.
- Server cards understand the new 0.3 `waiting-authorization` connection
  state: the badge reads "Authorization required" with a pending dot, and the
  grant reason gets its own tooltip (no saved authorization, expired, no
  longer matches the server, rejected, or missing the required scope).

## [0.7.9] - 2026-12-09

### Added

- The right-sidebar **Modify Tools** panel now has an **Apply defaults** action.
  It clears this conversation's server, tool and default-off overrides in one
  request and returns the panel to the defaults configured under
  Settings → MCP and Tools; other conversations are untouched. The button is
  disabled when the conversation has no overrides and no unsaved edits.

### Fixed

- Clicking a tool's on/off checkbox in the sidebar now toggles that exact tool.
  React reports a checkbox's new checked state after the browser flips it, but
  the handler inverted that value and re-applied the old state, so the control
  snapped back. The per-tool handlers were also created inside a `var` loop, so
  every handler captured the last tool in the server; each row now gets its own
  function scope. The text label points at the checkbox with `htmlFor` instead
  of wrapping it, which avoids the browser's label re-dispatch toggling it
  twice.
- A default-off tool returns to a clean state after an on/off round trip:
  disabling it clears the enabled override instead of also adding a redundant
  disabled-tools entry, so "Unsaved changes" does not appear when nothing
  changed.
- **Toggle all** follows the same rule: turning a server's tools off no longer
  records its default-off tools as disabled, so flipping an all-default-off
  server on and back off leaves the panel clean.
- The **Modify Tools** toolbar keeps the tool ratio and the action buttons on
  separate lines and right-aligns the ratio, so the "Unsaved changes" suffix no
  longer shifts the buttons around when the sidebar is narrow. The suffix now
  reads before the count (`Unsaved changes - 1 of 12 tools`).

## [0.7.8] - 2026-12-08

### Security

- The management API now registers with `auth: 'required'`, so the harness web
  server's admission control rejects unauthenticated or cross-origin callers
  before the handler runs. Previously the route was only guarded by a loopback
  address check, which a malicious web page could still reach via the browser;
  the loopback check is now defense in depth rather than the only gate.

### Changed

- Added an `engines.dsh` range (`>=0.2.2-rc.2 <0.3.0-0`). The admission control
  the route now relies on landed in `0.2.2-rc.2`; on older harnesses the
  `auth` declaration would be ignored and the route would be public again, so
  the plugin no longer claims compatibility below that version.

## [0.7.7] - 2026-12-07

### Changed

- README no longer describes the project as an English-only fork of
  `appthin/dsh-mcp-manager-plus`; the plugin has diverged from that upstream
  design.

## [0.7.6] - 2026-12-07

### Removed

- Main settings rows no longer show the **Auto-enable tools per workspace**
  strip under each server. The server header still reports how many tools are
  auto-enabled or auto-disabled across how many workspaces.

## [0.7.5] - 2026-12-06

### Changed

- Project-scope badges now include the affected tool count and read **N tools
  auto-enabled in M project(s)** and **N tools auto-disabled in M project(s)**.

## [0.7.4] - 2026-12-06

### Changed

- Renamed the project-defaults action and dialog to **Auto-enable tools per
  workspace**, with matching workspace wording in its enable/disable lists and
  status messages.
- Main settings rows now show an enabled-of-total tool count such as
  **2 of 2 tools** instead of only the total.

## [0.7.3] - 2026-12-06

### Changed

- The main settings list no longer shows an `All projects` badge on servers
  that have no project-scope override. Absence of a badge now means the server
  applies everywhere; scoped servers still show their enable/disable summary.

## [0.7.2] - 2026-12-06

### Fixed

- The `Built-in` tag in the tools sidebar no longer wraps onto two lines and
  overlaps the tool count when the sidebar is narrow. Tags are now non-shrinking
  and single-line.

## [0.7.1] - 2026-12-06

### Fixed

- Tool inventory and tool-name enforcement work again on DSH 0.2.3. That
  release removed `ToolsService.schemas()`, which the plugin used as its only
  catalog source, so every server reported zero tools and restrictions lost
  their names. The plugin now reads `tools.getAll()` when `schemas()` is
  unavailable and keeps the old path for earlier harnesses.
- `Authorization` and `Auth-Token` config values are masked on the settings
  page like other credentials, so a streamable-HTTP server's bearer token no
  longer travels to the browser in the clear.

## [0.7.0] - 2026-12-04

### Changed

- Renamed the package and plugin to `dsh-mcp-and-tools-manager`, the patch id to
  `mcp-and-tools-manager`, the HTTP prefix to `/mcp-and-tools-manager`, and the
  plugin-data directory to `plugin-data/dsh-mcp-and-tools-manager`.
- Existing `plugin-data/dsh-mcp-manager-plus` files are copied into the new
  directory on first start. The old `DSH_MCP_MANAGER_*` environment variables
  still work as fallbacks for the new `DSH_MCP_AND_TOOLS_MANAGER_*` names.

## [0.6.21] - 2026-12-04

### Fixed

- The client bundle now declares `locale` as a required service instead of
  probing it with `ctx.get()` at apply time. The dictionaries are registered
  before the settings page and the composer control render, so a desktop
  restart no longer leaves raw keys such as `ctxButton`, `ctxHint`, or
  `ctxRatio` on screen.

## [0.6.20] - 2026-12-04

### Fixed

- Project defaults now reach an existing conversation's model toolset. The
  agent-scoped restriction is tracked per session as well as per agent object,
  so a stop/start that hands out a fresh agent no longer leaves the old
  restriction behind with no way to lift it. The restriction is also reconciled
  when the Tools tab is read and when a message is claimed, before the step
  resolves its tools.

## [0.6.19] - 2026-12-04

### Added

- Project defaults now have two lists per server: **Enable by default** and
  **Disable by default**. A session inside a disable path gets every tool from
  that server turned off by default, including tools that are on in Settings.
  When a directory matches both lists, the enable list wins. Explicit
  per-conversation switches still win over both.
- The project-defaults dialog now has a separate textarea for each list, and the
  row summary reports both counts. The host validates, deduplicates and stores
  both lists atomically.

## [0.6.18] - 2026-12-04

### Changed

- Project bindings are now **project defaults** rather than a lock. A matching
  enable path turns every tool from the server on by default, including tools
  marked Off by default in Settings; sessions outside the paths keep the normal
  defaults. Bindings never hide a server.
- Project paths accept `~`, `*`, `**` and `?`; Windows drive paths and UNC paths
  are accepted on every platform.

## [0.6.17] - 2026-12-04

### Changed

- The settings description now reads "Manage the MCP servers and tools you have
  installed — enable, configure, or add new tool capabilities."
- Each sidebar server row shows an enabled-of-total ratio (for example
  `2 of 2 tools`) instead of an enabled count. Off and globally disabled rows
  keep their Off labels.

## [0.6.16] - 2026-12-04

### Changed

- The sidebar toolbar shows an enabled-of-total ratio (for example
  `70 of 102 tools`) instead of a disabled count. Pending edits append
  `· Unsaved changes`, and **Enable all** is disabled when everything is on.

## [0.6.15] - 2026-12-04

### Changed

- The main settings tab is now **MCP and Tools** (sidebar label and page title).
- **Settings → MCP and Tools** now lists the synthetic **deepseek-harness** row,
  so core harness tools and tools from other plugins can have an On/Off-by-
  default switch and the settings **Toggle All** button.

## [0.6.14] - 2026-12-04

### Added

- The composer **Modify Tools** tab now includes the synthetic
  **deepseek-harness** row for non-MCP tools, and built-in rows get the same
  **Toggle All** control as MCP servers.

## [0.6.13] - 2026-12-04

### Fixed

- Added spacing before the **Off by default** tag in the composer tool rows.

## [0.6.12] - 2026-12-04

### Changed

- The sidebar **Toggle All** button now turns every tool on or off for the
  conversation while leaving the server mounted. Turning everything off writes
  the individual tool names rather than hiding the server.

## [0.6.11] - 2026-12-04

### Changed

- Sidebar server rows show the enabled tool count, and **Toggle All** moved into
  the summary title bar beside that count.

## [0.6.10] - 2026-12-04

### Fixed

- Removed the inherited `min-height` that left a large empty band between a
  sidebar server's **Toggle All** button and its first tool row.

## [0.6.9] - 2026-12-04

### Changed

- Right-aligned the sidebar **Toggle All** button and removed its padding.

## [0.6.8] - 2026-12-04

### Added

- Settings server rows gained a **Toggle All** button that flips every tool's
  default in one request (`POST /tool-default` with `{ server, enabled }`).
- The composer sidebar replaced the per-server **Enable this server** checkbox
  with a **Toggle All** button.

## [0.6.7] - 2026-12-02

### Changed

- The settings tab is now labeled **MCP Servers** instead of **MCP**. Host
  messages that point at the page use the same name.

## [0.6.6] - 2026-12-02

### Fixed

- Settings card rows keep their symmetric padding again. The compact checkbox
  row rule used by the sidebar tools panel was unscoped and overrode every
  `.mcpmp-row`, leaving the settings rows top-aligned with no right padding.

## [0.6.5] - 2026-12-02

### Added

- Every tool row in **Settings → MCP** now has an **On by default / Off by
  default** switch. A default-off tool is hidden from every conversation and
  refused by the guard until a conversation opts back in.
- `POST /mcp-and-tools-manager/tool-default` writes one tool's default immediately;
  defaults are stored in `plugin-data/dsh-mcp-and-tools-manager/tool-defaults.json`
  (override with `DSH_MCP_AND_TOOLS_MANAGER_TOOL_DEFAULTS`).
- A conversation can turn a default-off tool back on from the **Modify Tools**
  tab. The per-conversation file gained an `enabled` list for those overrides;
  an explicit `tools` entry still wins, and **Enable all** opts every default-off
  tool in.

### Changed

- The conversation batch save accepts `disabled.enabled` alongside `servers`
  and `tools`, validating every name before a single atomic write.
- The inventory projection marks each tool with `defaultOff`, and the
  per-conversation view carries the same flag so both surfaces agree.

## [0.6.4] - 2026-12-02

### Changed

- The per-conversation tool switches are now staged locally. Nothing is written
  to the host until the **Save** button in the tab toolbar is clicked. The
  toolbar reports unsaved changes, and **Enable all** clears the draft without
  applying it.

### Added

- `POST /mcp-and-tools-manager/conversation` accepts a `disabled` object with the
  complete `servers` and `tools` sets, so one Save applies the whole draft
  atomically after validating every name.

## [0.6.3] - 2026-12-02

### Changed

- The right-sidebar tab opened by the composer **Tools** button is now labeled
  **Modify Tools**. The panel heading keeps the fuller "Tools for this
  conversation" description.

## [0.6.2] - 2026-12-02

### Changed

- The per-conversation tools panel is now a native **Tools for this
  conversation** tab in the right sidebar instead of a modal dialog. Server
  rows use native disclosure elements and individual tools use native checkbox
  rows, so the page follows the shell's sidebar styling.

### Fixed

- The **Tools** button no longer paints a background fill. The plugin's
  stylesheet is now refreshed in place when the bundle reloads, so an older
  release's CSS can no longer keep the old fill alive until a full window
  reload.
- The tools glyph is vertically centered with its label.

## [0.6.1] - 2026-12-02

### Fixed

- The **Tools** button no longer paints a background fill on hover or while the
  panel is open; it stays transparent and only shifts its text color.
- Clicking **Tools** now reliably opens the panel. The panel is a native modal
  dialog rendered in the browser's top layer, so the composer's overflow
  clipping and the app's stacking contexts can no longer hide it. The
  `react-dom` portal dependency is gone.

## [0.6.0] - 2026-12-02

### Added

- **Per-conversation tool switches**: the **Tools** button at the left of the
  chat input opens a panel for the current conversation.
  - An MCP server can be switched off as a whole, hiding every tool it currently
    exposes; individual tools can be switched off from an expanded server row.
  - Built-in providers (Computer Use, Browser Use) are listed with a
    **Built-in** tag and can be disabled per tool, never as a server.
  - **Enable all** clears the conversation's switches.
  - Other conversations keep their own settings; the MCP connection, the global
    configuration and the patch layer are untouched.
  - Disabled tools are removed from that session's tool list and a call that
    still arrives is refused with a message naming the composer control.
  - State is stored in
    `$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/conversation-tools.json`
    (override with `DSH_MCP_AND_TOOLS_MANAGER_CONVERSATIONS`); a damaged or missing file
    reads as "nothing disabled".
  - New host routes `GET /mcp-and-tools-manager/conversation?session=<id>` and
    `POST /mcp-and-tools-manager/conversation`; the browser half registers a compact
    control in the `conversation.input.left` composer seat and portals the panel
    to the document body.
  - New tests cover storage normalization, server and tool toggles, the guard
    denial, reset, validation, damaged files and the composer registration
    (151 → 160 tests).

## [0.5.2] - 2026-11-21

### Fixed

- **Rows whose connection failed outright still showed "Connected", contradicting
  "0 tools"** ([#6](https://github.com/appthin/dsh-mcp-manager-plus/issues/6)):
  the status badge used to read the Cordis fiber's lifecycle
  (`FIBER_PHASE[2] = 'active'`), which only answers "did the plugin entry mount
  successfully". The MCP child process is spawned **after** the entry loads, so a
  process that never starts, a failed handshake or a failed auth never goes back
  to change `fiber.state`, and a server like `chrome-devtools-mcp` — "Node
  version does not satisfy engines, npx exits as soon as it starts" — steadily
  showed "Connected · 0 tools" while the host side actually reported
  `server is disconnected`.
  - It now prefers `dsh-mcp-client`'s own connection state
    (`connectionStatusOf(fiber)` → `failed` / `closed` / `connecting` /
    `reconnecting` / `waiting-credentials` / `connected`), mapped to
    "Failed / Disconnected / Connecting / Reconnecting / Missing credentials /
    Connected", with the failure reason and reconnect progress as the hover
    tooltip. The status cell is stored per fiber in a `WeakMap`, so it tries, in
    order, the **bare import → the loader's internal import → each resolution
    anchor (profile, plugin directory, `app.asar/dsh`)** and uses whichever copy
    it gets; **both the old and the new generation of `dsh-mcp-client` are
    supported** (the old copy lacks this export, so it is skipped).
  - When the state cannot be read, it falls back to the tool count: **enabled +
    mounted + 0 tools** degrades to "May be disconnected" (amber dot) instead of
    claiming a connection; rows that have tools do not get this field, because
    registered tools already prove the handshake succeeded.
  - Two contradictions from the same source were fixed along the way: the
    "enabled ✓" check is no longer drawn when the connection is confirmed down
    (it used to appear next to "Failed"), and the expanded empty state, when the
    handshake is confirmed, now says "Server connected, but exposes no tools"
    instead of the vague "May be disconnected".
  - The meaning and values of `live.phase` **stay unchanged** (it still answers
    the entry-lifecycle question); the new real state lives in
    `live.connection`, so old frontends and old tests are unaffected.
  - 7 regression cases (149 → 157 tests in total): handshake failed but the fiber
    is `active`; a confirmed connection with 0 tools does not degrade; no state
    readable and 0 tools falls back; no field added when there are tools; a
    disabled row reports no connection problem; plus the client-side state
    mapping, the check-mark condition and the empty-state copy. The tests inject
    a fake bridge module through `DSH_MCP_AND_TOOLS_MANAGER_STATUS_MODULE`, so they do not
    depend on a package actually installed on the machine.
- **The row preview tool dropped the `style` object** (dev script
  `tools/preview-row.mjs` only): serializing the JSX tree skipped
  `style={{...}}` entirely, and the avatar's background colour is an inline
  style, so the preview page rendered white text on a white background and any
  contrast check done against the preview page falsely reported 1:1. Style
  objects are now written out as inline CSS, so the preview matches the real
  render.

## [0.5.0] - 2026-11-11

### Added

- **Project binding**: restrict an MCP server to specific project directories;
  other projects can neither see nor call its tools; clearing every path
  restores global availability.
  - Every row gains a "Project binding" entry (bundle-provided rows can be bound
    too, since the binding table is this plugin's own data); the dialog takes
    one absolute path per line, the list shows the current state as a chip
    ("All projects" / "Bound to N project(s)"), and expanding a server shows a
    binding summary as well; clicking an existing binding again pre-fills the
    current paths, and edits take effect as soon as they are saved;
  - New host route `POST /mcp-and-tools-manager/bind`; the inventory projection
    carries `binding: { paths, restricted }` for each server and also returns the
    binding file path `bindingsPath`;
  - Binding data is written to
    `$DSH_HOME/profiles/<profile>/plugin-data/dsh-mcp-and-tools-manager/bindings.json`
    (point it elsewhere with the `DSH_MCP_AND_TOOLS_MANAGER_BINDINGS` environment
    variable). **Deliberately not written into the patch layer**: that layer
    decides the running plugin tree, so writing bindings into it would mean
    re-orchestrating the whole tree and remounting every MCP connection on each
    edit; a binding is just this plugin's data, and an edit applies immediately
    in the running process;
  - Enforcement has two layers: a **session-scoped** `ctx.tools.restrict()`
    removes the tools from that session's visible set (so they are simply absent
    from the tool list), and a **root-scoped** `ctx.tools.guard()` blocks the call
    again — the guard runs after the extensible `tools/pre-execute` allows it, and
    no guard can turn a call another guard denied back into an allowed one, so
    even a model insisting on a tool name cannot get it executed;
  - Synced at both `agent/created` and `agent/pre-step`: new sessions,
    already-open sessions and sessions that switched working directory mid-way
    are all re-evaluated. The directory is resolved in this order:
    `workingDirectory.get(session)` → the session header's `cwd` →
    `workingDirectory.defaultDirectory`;
  - Matching rules: absolute paths only, `~` expands to the home directory,
    case-insensitive on Windows, `/` and `\` equivalent, trailing separator
    optional; the test is "is it this directory or below it", so binding
    `E:\work\alpha` does not let the name-prefix sibling `E:\work\alphabeta`
    through;
  - Deliberate boundaries (all written into the README): when the working
    directory cannot be determined nothing is blocked (better to miss a block
    than to hurt someone); a missing or damaged `bindings.json` reads as "no
    bindings", so one bad edit cannot make a server unusable in every project;
    bindings are keyed by **serverName**, independent of the patch layer's row
    `id`.
- 18 regression cases (131 → 149 tests in total). 14 for project binding: the
  inventory projection and the binding file are not created merely by reading;
  binding persisted and cleared; path normalisation and de-duplication; relative
  paths refused; unknown servers refused; guard allow/deny (including case,
  subdirectories, prefix siblings, no session, non-MCP tool names, underscored
  serverNames); per-session restriction and de-duplication at `agent/created` and
  `agent/pre-step`; active sessions re-evaluated after a binding change;
  consistent non-blocking on both sides when the directory cannot be determined;
  still usable when the binding file is damaged; and every declared effect torn
  down on dispose. 4 for icon buttons: the four actions share one constructor;
  all three label carriers present; the stylesheet really paints `data-tip` as a
  tooltip that does not take hits; user rows no longer render "Config file" and
  that dictionary entry has been deleted; binding state follows the tool count,
  and the source tag appears only on non-user rows; the card does not clip, the
  bottom corners stay round, and hover lifts it.
- Three preview scripts that render this area into static pages with the real
  components and the real stylesheet, for eyeballing: `tools/preview-row.mjs`
  (every row shape), `tools/preview-actions.mjs` (each button + 3× zoom) and
  `tools/preview-tips.mjs` (tooltip overflow and bottom corners).
- Re-took `screenshot1.jpg` / `screenshot5.jpg`; they now show the icon buttons
  and the binding state.

### Changed

- **Each row's action buttons became icon buttons**: edit, restart, delete and
  project binding now draw only icons (pencil / circular arrow / bin / locked
  folder), with the text moved into the hover tooltip. The name is written to
  `title`, `aria-label` and `data-tip` at once: `aria-label` is the accessible
  name for screen readers, `title` is the native tooltip for touch and for
  anything that ignores CSS, and `data-tip` is the tooltip the stylesheet paints
  faster and that shows up in screenshots (the native `title` waits about a
  second). The tooltip also appears on keyboard focus, and is
  `pointer-events:none`, so it never eats the hover that triggered it. Buttons
  keep their original 30×26 size (`.mcpmp-icon` fixes the width, `.mcpmp-btn-sm`
  the height), so they do not shrink just because only an icon is left.
- **The "Config file" tag at the end of the row is gone**: the user's own servers
  are the most common row, and that tag was only noise pushing useful
  information onto the second line; the server source still matters only for
  bundle rows and built-in rows, so their "Deployment" / "Built-in" tags stay.
  The freed slot now holds the **project-binding state** ("All projects" /
  "Bound to N project(s)"), turning green when bound, with the directories on
  hover; the dictionary's now-unused `sourceUser` has been deleted (both the
  Chinese and the English one).
- `inject` changed from `['webServer']` to `['webServer', 'tools']`: the guard
  and the per-session restriction are how this feature is enforced, so declaring
  them as hard dependencies makes the plugin park when `tools` is missing,
  instead of being "mounted but with no enforcer".
- README.md / README.en.md gained the "The server row" and "Project binding"
  sections, updated screenshot descriptions, and state that it is not a sandbox
  and list the deliberate boundaries above.

### Fixed

- **Hover tooltips were clipped by the card**: `.mcpmp-card` used to round its
  bottom corners with `overflow:hidden`, but the icon buttons' tooltips are drawn
  above the button, beyond the card boundary, and were cut in half. The card no
  longer clips; the bottom corners are now handled by `> *:last-child` itself;
  and the card establishes a stacking context and lifts one layer on hover, so a
  tooltip is not covered by the card above.

## [0.4.5] - 2026-11-08

### Fixed

- **In DSH 0.2.2-rc.1's settings sidebar, this row showed two icons side by side
  (the chain-link on the left, the gear on the right)**: the newer shell moved
  the nav-row icon to the `settings.section.icon` slot and wrapped the default
  gear it draws itself in `<span class="navIcon">`. So the old style fallback
  (hide `button[data-mcpmp-nav]>svg:first-child` + `::before` mask) could neither
  hide the gear nor stop drawing its own chain, and two icons sat side by side —
  exactly what the user's screenshot showed. It now **prefers registering the
  icon into that slot** (the registration id must equal the section's id `mcp`;
  the shell picks by row id and only falls back to the default gear when it finds
  nothing); when the slot exists, the whole old "mark the row + mask" chain is
  switched off, leaving only the plugin's own chain icon in the row.
- Older versions without that slot (0.1.6-alpha.1 … 0.2.1) behave as before: the
  page registers as usual, and the old fallback still takes over the row.

### Added

- Regression cases: the icon is registered into the slot when it is available
  (id matches the section, size follows the slot, colour via `currentColor`); row
  marking is no longer started when the slot is available (otherwise that would
  be the double icon again); the page still registers and the fallback is still
  observing when the slot is missing (127 → 131 tests in total).

## [0.4.4] - 2026-10-15

### Fixed

- **When the profile top level was hoisted to `js-yaml` v5, the whole page failed
  with "Load failed: yaml.Type is not a constructor"**: `loadYaml()` used the
  v3/v4 custom-type API (`new yaml.Type(...)` + `schema.extend(...)`) to carry
  the `!!js` tag, while `js-yaml` was always resolved through the profile anchor
  — once any other plugin (e.g. one declaring `js-yaml@^5`) hoisted v5 to the
  profile top level, `new yaml.Type(...)` threw, every route returned 500 and the
  panel was completely unusable (thanks to @asfre for the report and the
  diagnosis). It no longer uses "whichever resolves first"; instead the new
  `lib/yaml.js` **probes capabilities**: a copy that cannot construct a `!!js`
  type is skipped and the search continues down the anchors, so the
  `js-yaml@^4.1.0` pinned in `dependencies` takes over instead of being dragged
  down by a hoisted v5
- **There is still a fallback when no copy is compatible**: if neither the plugin
  directory nor the profile has a copy that can construct the custom type, it no
  longer throws either, but switches to a compatible parse — replace the `!!js`
  tag with a placeholder before parsing, then restore it into an expression node
  afterwards (the scan skips text inside quotes and comments, so values like
  `args: ["echo !!js x"]` and `PLAIN: "!!js not a tag"` are not mistaken for
  expressions). The panel therefore loads and manages as usual, and `!!js`
  semantics are not rewritten: the degraded parse reads exactly the same values
  as the fast path, and the bytes written back are exactly identical
- When degraded, the page's "Config tips" states the `js-yaml` actually resolved
  and the degraded status, instead of degrading silently

### Added

- `js-yaml: ^4.1.0` added to `dependencies`: the plugin ships its own known-good
  copy and no longer depends on what the profile top level hoisted; the
  resolution order is still profile-anchor-first (matching how the loader
  includes plugins), it just no longer accepts a copy that cannot carry `!!js`
- Regression suite `test/yaml.test.mjs` (11 cases): capability probing (`Type`
  throwing, missing `extend`, non-object shapes and the like), an injected loader
  verifying "an incompatible copy at the profile anchor yields to the plugin's
  usable copy", a clear error when no parsable copy exists at all, and `!!js`
  inline / block / flow styles under the degraded parse, "byte-for-byte identical
  to the fast path", and "still validates and round-trips after writing back"
- Regression case in `test/host.test.mjs`: put a "v5-shaped" (parsable, no custom
  types) `js-yaml` into a temporary profile; `GET /servers` must still return 200
  and list the seed rows, instead of the whole page becoming unusable
  (115 → 127 tests in total)

## [0.4.3] - 2026-10-09

### Fixed

- **The patch file was wrongly judged "not writable" when the install path
  contains spaces** (DSH Desktop / Windows): `fromFileUrl()` read the path with
  `new URL().pathname`, which keeps percent-encoding — DSH Desktop passes the
  include path as a `file://` URL, so `D:\DeepSeek Harness\` became
  `DeepSeek%20Harness`, pointing at a file that does not exist, and after the
  `W_OK` probe failed the page reported "The configuration file is not writable"
  and refused every save. It now uses `fileURLToPath()` (decoding `%20` and other
  escapes, and handling the Windows drive-letter leading slash and UNC hosts
  correctly), with manual parsing only as a fallback (thanks to @Lzh3070 for the
  report and the diagnosis)
- **In the dark theme the primary button was white on white, with unreadable
  text**: `.mcpmp-btn-primary` hard-coded its foreground to `#fff`, while the
  background used `--dsw-alias-brand-primary`, which flips with the theme (light
  `#0f1115`, dark `#f9fafb`), so in the dark theme it became white text on a
  near-white background. It now follows the harness's own primary-button pairing
  with `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`
  (falling back to `brand-primary` / `label-primary-inverted` / `#fff`
  respectively), and hover uses the official
  `--dsw-alias-button-primary-hover` instead of `filter:brightness(1.08)`, which
  is nearly ineffective on a near-white background (thanks to @OTH-C3 for the
  report and the diagnosis)

### Added

- Regression case: when the `file://` include path contains `%20`, `patchPath`
  must point at the real file and `writable` must be `true`; reverting
  `lib/index.js` to the old implementation reproduces the failure of that case
- Regression case: any style that writes a "fill colour that flips with the
  theme" (`brand-primary` / `button-primary-fill`) and a literal foreground into
  the same rule is judged a failure (113 → 115 tests in total)

## [0.4.2] - 2026-09-30

### Fixed

- **The `peerDependencies` version range did not hold for prereleases**: the
  range written in the previous version, `>=0.1.6-alpha.1 <0.3.0`, silently
  excluded prereleases such as `0.2.0-rc.1` and `0.2.0-rc.2` under pnpm's default
  semantics (without `includePrerelease`) — node-semver only lets through
  versions that "share `major.minor.patch` with one of the comparators in the
  range and carry a prerelease tag themselves". So when dsh-market updated on
  other machines it reported "a dependency version range declared by the plugin
  has no satisfiable version on the registry". It has been changed to explicit
  prerelease branches: `>=0.1.6-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0`, which
  satisfies `0.1.6-alpha.1` and `0.2.0-rc.x` under both pnpm's default semantics
  and the harness compatibility gate, and still rejects `0.3.0`

> Note: after 0.4.1 was published, the `registry.npmmirror.com` mirror had not
> synced to that version; the other half of the update failure was the mirror
> missing the version. This release was republished and the mirror sync was
> triggered.

## [0.4.1] - 2026-09-29

Adapted to dsh 0.2.0-rc.2 (upgraded from 0.1.6-alpha.1). The upgrade itself did
not change any interface this plugin uses, but it also raised
`@deepseek-ai/cordis-plugin-loader` from 1.0.3 to 1.0.5, which removed one
private API — hence this version.

### Fixed

- **"Restart" always failed on dsh 0.2.0-rc.2**: the old code rebuilt the row
  with the loader's private `entry._dispose()` (loader 1.0.3, shipped with
  0.1.6-alpha.1, had that method), while 1.0.5, shipped with 0.2.0-rc.2, has
  deleted it, so "Restart" always returned "The current loader does not support
  in-place restart; restart the dsh process instead". It now prefers the public
  `entry.fiber.restart()`, and keeps the `_dispose()` + `init()` branch for
  compatibility with older loaders
- **Tests no longer depend on the local profile's state**: `test/live.test.mjs`
  used to judge row enablement from the machine's real `cordis.patch.yml`, so
  after `dbx` was disabled locally two cases falsely failed the `active` /
  `failed` assertions (measured: deleting just that one disable override made
  them all pass). These two kinds of cases now run against a temporary profile
  and are no longer affected by local state

### Added

- New regression cases for the restart path: covering `fiber.restart()`,
  `_dispose()` + `init()`, a fiber already destroyed, and neither shape
  available — 4 situations in total; the `live` suite also gained "a patch-layer
  disable takes precedence over the loader entry" and "deployment-provided rows
  are still listed" (108 → 113 tests in total)
- **Plugin card metadata**: new `locale/zh.json` and `locale/en.json` (title,
  description) and `icon.svg`, plus `icon` and the `./locale/*.json` export
  declared in `package.json`. dsh 0.2.0's plugin-market card and the
  settings-page plugin list read them directly, without activating the plugin
- **`peerDependencies`**: declares `@deepseek-ai/dsh: ">=0.1.6-alpha.1 <0.3.0"`
  (`optional: true`, so it does not affect installation), letting dsh's
  compatibility gate report clearly when the runtime version does not match,
  instead of loading silently

## [0.4.0] - 2026-09-17

### Added

- **Bilingual UI (Chinese / English)**: a language switcher (Auto / Chinese /
  English) added to the page header
  - "Auto" follows the harness UI language; when the locale service is
    unreachable it probes the browser language, falling back to Chinese
  - The user's choice is persisted to localStorage and survives a refresh
- **Bilingual host-side copy**: each API request carries a `?lang=` parameter,
  and about 30 messages — server-name validation, duplicate/occupied names,
  import summary (e.g. `Recognized Codex configuration; Added github`), restart
  hints, 403/404 — follow the chosen language; without the parameter the default
  is Chinese, so the old behaviour is unchanged
- Tests: two new cases for English responses with `lang=en` and the
  default-Chinese regression (106 → 108 tests in total)

## [0.3.1] - 2026-09-17

First public release.

### Added

- **The "MCP" settings page**: a management page added to the sidebar of the
  DeepSeek Harness settings UI
  - List: shows the MCP servers from the config file, deployment built-in servers
    and built-in capabilities such as Computer Use / Browser Use
  - Expand: see every tool the server currently registers with the model, with
    descriptions
  - Enable / disable: writes a `disabled` override into the patch layer, takes
    effect hot in about 1 s, no dsh restart needed
  - Edit: **form** and **JSON** modes, switchable at any time; JSON mode opens
    pre-filled with the current configuration, changing the server name renames
    the row (keeping the row id and the enable/disable overrides); a paste
    containing multiple servers is rejected with their names listed
  - Restart: destroys and re-initialises the connection in place, for recovering
    from a dropped connection
  - Delete: removes the server and all of its override rows from the config file
- **One-click import**: paste an MCP configuration from 14 mainstream tools and
  it is recognised automatically — Claude Code, Cursor, Windsurf, Qoder, Cherry
  Studio, CodeBuddy, TRAE, ZCode, DeepSeek Harness, VS Code (`servers`), Codex
  (**TOML**), OpenCode (`mcp` + command array), Continue (array form) and Pi;
  handles TOML, JSON comments and trailing commas, `type:"sse"`, `serverUrl`,
  `http_headers` and other variations, and a single failing entry does not
  affect the whole paste
- **Sidebar icon**: the nav-row icon is swapped for the chain-link icon matching
  the shell at registration time (MutationObserver pre-marking + page-mount
  fallback), no need to open the page first
- **Security conventions**: the API answers loopback only; the whole document is
  validated before writing and invalid patch documents are refused; comments and
  unrelated entries are preserved byte for byte; credential-shaped values
  (`KEY|PASSWORD|SECRET|TOKEN`) are masked as soon as they are read;
  deployment built-in rows are read-only
- **Tests**: 7 suites, 106 cases in total (`node:test`, zero dependencies),
  covering patch-layer parsing, 14-format import, JSON editing, host routes,
  bundle loading, profile composition and read-only verification against the
  real profile; plus helper scripts for e2e import, round-trip checks and icon
  previews

[0.7.0]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.21...v0.7.0
[0.6.21]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.20...v0.6.21
[0.6.20]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.19...v0.6.20
[0.6.19]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.18...v0.6.19
[0.6.18]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.17...v0.6.18
[0.6.17]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.16...v0.6.17
[0.6.16]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.15...v0.6.16
[0.6.15]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.14...v0.6.15
[0.6.14]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.13...v0.6.14
[0.6.13]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.12...v0.6.13
[0.6.12]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.11...v0.6.12
[0.6.11]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.10...v0.6.11
[0.6.10]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.9...v0.6.10
[0.6.9]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.8...v0.6.9
[0.6.8]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.7...v0.6.8
[0.6.7]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.6...v0.6.7
[0.6.6]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.5...v0.6.6
[0.6.5]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Archmonger/dsh-mcp-and-tools-manager/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.5.0...v0.5.2
[0.5.0]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.5...v0.5.0
[0.4.5]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/appthin/dsh-mcp-manager-plus/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/appthin/dsh-mcp-manager-plus/tree/v0.3.1
