// Browser half of dsh-mcp-and-tools-manager: the "MCP and Tools" page inside Settings.
//
// Hand-written in the lazy-CJS bundle protocol
// (`window.__ModuleLoader__.load` with a factory returning cordis-plugin
// exports), so there is no build step. Everything it needs at runtime is
// already in the shell's frozen module table: React, plus the shared UI
// packages it declares under `dsh.client.external`.
//
// The page is deliberately self-contained: it renders its own markup and CSS
// rather than depending on product-internal components, so it keeps working
// across harness versions that rearrange those components. What it does depend
// on is one stable contract — `settings.section`, the additive settings page
// seat — and the HTTP API of its own host half.
//
// The host half owns the truth (the profile's patch file). This half renders
// it, collects form input, and polls briefly after a write, because a
// configuration change reaches the loader through the profile's file watcher:
// the write returns before the MCP server has mounted, so the tool list and
// connection phase settle a moment later.
window.__ModuleLoader__.load({
  id: 'dsh-mcp-and-tools-manager',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var react = require('react');
    var h = react.createElement;
    var useState = react.useState;
    var useEffect = react.useEffect;
    var useCallback = react.useCallback;
    var useRef = react.useRef;

    var NS = 'dsh-mcp-and-tools-manager';

    /**
     * Attribute the LEGACY nav-row fallback stamps on this plugin's row.
     *
     * Only shells that predate `settings.section.icon` need it: they draw a
     * generic gear for any section id they do not know, and CSS can hide that
     * gear only if it can find the row, so the row is tagged. On a current
     * shell the icon seat owns the row and no flag is ever written (apply()
     * switches the tagger off as soon as the seat is live).
     */
    var NAV_ROW_FLAG = 'data-mcpmp-nav';

    /**
     * Whether the shell declared `settings.section.icon`.
     *
     * When it did, the registration in `apply()` puts our glyph inside the
     * shell's own icon seat: the shell then owns the row and its markup, so
     * the flag-and-mask fallback must keep quiet, or the row would carry two
     * glyphs (the one it paints and the one we painted beside the gear).
     */
    var iconSlotLive = false;

    /** The dictionary, keyed for the two locales the harness ships. */
    var DICT = {
      zh: {
        nav: 'MCP and Tools',
        title: 'MCP and Tools',
        description: 'Manage the MCP servers and tools you have installed — enable, configure, or add new tool capabilities.',
        compactionTitle: 'Description compaction',
        compactionHint:
          'Long tool and MCP server descriptions can be replaced with LLM-generated compacted versions. The original descriptions stay retrievable on demand.',
        compactTools: 'Compact Tools',
        compactServers: 'Compact Servers',
        stopCompaction: 'Stop',
        recompactAllTools: 'Re-compact All Tools',
        recompactAllServers: 'Re-compact All Servers',
        moreCompactionActions: 'More compaction actions',
        deleteCompaction: 'Delete Compaction',
        deleteCompactionConfirm: 'Delete all stored compacted tool and server descriptions?',
        compactionModel: 'Compaction Model',
        compactionModelDefault: 'DSH default',
        compactionMaxConcurrent: 'Max Concurrent',
        compactionMaxConcurrentHint: 'How many tool descriptions to compact at the same time (default 4).',
        compactionMinChars: 'Minimum Characters',
        compactionMinCharsHint: 'Descriptions shorter than this are skipped during compaction (default 50).',
        compactionRunning: 'Compacting…',
        compactionProgress: 'Compacting description {current} of {total}…',
        compactionQueued: 'Queued',
        compactionDeleted: 'Stored description compactions deleted.',
        compactionError: 'Compaction error: {message}',
        compactionFailures: 'Compaction failures',
        regenerateCompaction: 'Re-generate',
        removeCompaction: 'Remove',
        compactionSaving: '~{percent}% smaller',
        compactionTotalSaving: '~{percent}% smaller (total)',
        fullDescription: 'Full description',
        compactedDescription: 'Compacted description',
        descriptionDiff: 'Description diff',
        serverDescription: 'Server description',
        compactionNotAvailable: 'N/A',
        refresh: 'Refresh',
        add: 'Add',
        loading: 'Loading…',
        loadFailed: 'Failed to load',
        retry: 'Retry',
        empty: 'No MCP servers added yet.',
        emptyHint: 'Use “Add” to paste an MCP configuration from any tool (Claude Code, Cursor, VS Code, Codex, OpenCode, …).',
        manualTitle: 'Manual configuration',
        manualHint:
          'Paste an MCP configuration from any of these tools as-is — no rewriting: Claude Code, Cursor, VS Code, Codex, OpenCode, Continue, Pi, Cherry Studio, Windsurf, Qoder, CodeBuddy, TRAE, ZCode and DeepSeek Harness (TOML and JSON-with-comments included).',
        manualPlaceholder:
          '// Example: Claude Code / Cursor / Windsurf / Qoder etc.\n{\n  "mcpServers": {\n    "example-server": {\n      "command": "npx",\n      "args": ["-y", "mcp-server-example"]\n    }\n  }\n}\n\n// VS Code uses "servers", Codex uses TOML [mcp_servers.x],\n// OpenCode uses "mcp" with type:"local"/"remote" — paste any of them.',
        manualWarn: 'Verify the source and assess the risk before configuring.',
        editJsonTitle: 'Edit MCP server (JSON)',
        editJsonHint: 'Edit this server’s JSON configuration directly. Renaming it here renames the row, keeping its id and its enabled/disabled state; switch back to the form to review it.',
        modeLabel: 'Configuration mode',
        modeForm: 'Form',
        modeJson: 'JSON',
        formatsSummary: 'Accepts MCP configuration pasted from these tools (expand to see the container key)',
        formatsFooter: 'Different key names are understood as-is — no rewriting needed. JSON comments and trailing commas are fine too.',
        cancel: 'Cancel',
        close: 'Close',
        confirm: 'Confirm',
        saving: 'Saving…',
        edit: 'Edit',
        restart: 'Restart',
        remove: 'Delete',
        removeConfirm: 'Delete “{name}”? This removes the server from the configuration file.',
        editTitle: 'Edit MCP server',
        addTitle: 'Add MCP server',
        name: 'Server name',
        nameHint: 'Letters, digits, underscore and hyphen only, 1–32 characters. Prefixes tools as mcp__<name>__.',
        transport: 'Transport',
        transportStdio: 'STDIO (local command)',
        transportHttp: 'Streamable HTTP (remote URL)',
        command: 'Command',
        commandHint: 'For example npx, uvx, or an absolute executable path.',
        args: 'Arguments',
        argsHint: 'One argument per line.',
        env: 'Environment',
        envHint: 'One KEY=VALUE per line.',
        cwd: 'Working directory',
        cwdHint: 'Optional; inherits the current directory when empty.',
        url: 'URL',
        urlHint: 'For example http://localhost:3000/mcp',
        headers: 'Headers',
        headersHint: 'One KEY=VALUE per line.',
        toolCount: '{enabled} of {total} tools',
        phaseActive: 'Connected',
        phasePending: 'Pending',
        phaseLoading: 'Connecting',
        phaseFailed: 'Failed',
        phaseDisabled: 'Disabled',
        phaseUnloading: 'Unloading',
        phaseReconnecting: 'Reconnecting',
        phaseClosed: 'Disconnected',
        phaseCredentials: 'Missing credentials',
        phaseAuthorization: 'Authorization required',
        phaseUnverified: 'May be disconnected',
        reasonGaveUp: 'Gave up reconnecting',
        reasonReconnectDisabled: 'Automatic reconnect is off',
        reasonUnclosed: 'Previous connection was not closed',
        reasonAuthMissing: 'No saved authorization',
        reasonAuthExpired: 'Authorization expired',
        reasonAuthBinding: 'Saved authorization no longer matches the server',
        reasonAuthRejected: 'Authorization was rejected',
        reasonAuthScope: 'Authorization lacks the required scope',
        reconnectDetail: 'Reconnect attempt {attempt}/{max}',
        noToolsConnected: 'Connected, but the server exposes no tools.',
        sourceBundle: 'Deployment',
        sourceBuiltin: 'Built-in',
        notWritable: 'The configuration file is not writable, so changes cannot be saved: {path}',
        issues: 'Notes',
        saved: 'Saved',
        removed: 'Removed',
        imported: 'Imported',
        restartDone: 'Restarted {name}',
        noTools: 'No tools yet (the server may be disconnected, or exposes none).',
        expand: 'Expand',
        collapse: 'Collapse',
        langLabel: 'Language',
        langAuto: 'Auto',
        bindTitle: 'Auto-enable tools per workspace',
        bindHint:
          'Set auto-enable rules for this workspace. Sessions inside an enable path get every tool ON by default; sessions inside a disable path get every tool OFF by default. Enable wins when both match. Explicit switches in a conversation still win. Leave both lists empty to clear.',
        bindEnableLabel: 'Auto-enable in these workspace directories',
        bindDisableLabel: 'Auto-disable in these workspace directories',
        bindEnableHint: 'One absolute path or glob per line, for example ~/work/project-* or D:\\work\\my-project',
        bindDisableHint: 'One absolute path or glob per line, for example ~/work/archive or D:\\work\\legacy',
        bindScopeAll: 'All workspaces',
        bindScopeEnable: '{tools} tools auto-enabled in {projects} project(s)',
        bindScopeDisable: '{tools} tools auto-disabled in {projects} project(s)',
        bindScopeMixed: '{tools} tools auto-enabled in {on} project(s) · auto-disabled in {off} project(s)',
        bindEnableList: 'Auto-enabled',
        bindDisableList: 'Auto-disabled',
        bindSaved: 'Auto-enable rules updated',
        bindUnbound: 'Auto-enable rules cleared',
        bindNote: 'Applies immediately to running sessions — no restart needed, and the MCP connection itself is untouched.',
        bindLoadHint: 'A path may start with ~ for your home directory. * matches one path segment, ** matches any number of segments, and ? matches one character.',
        toolDefaultOn: 'On by default',
        toolDefaultOff: 'Off by default',
        toolDefaultToggle: 'Default state for {name}',
        toolDefaultsHint:
          'Tool defaults apply to every conversation. Each conversation can override them from the Tools control in the chat input.',
        ctxButton: 'Tools',
        ctxTitle: 'Tools for this conversation',
        ctxTabTitle: 'Modify Tools',
        ctxHint:
          'Turn off tools for this conversation only, then click Save. Tools marked Off by default can be turned back on here. Other conversations keep their own settings.',
        ctxLoading: 'Loading…',
        ctxLoadFailed: 'Could not load tools',
        ctxRetry: 'Retry',
        ctxClose: 'Close',
        ctxEnableAll: 'Enable all',
        ctxApplyDefaults: 'Apply defaults',
        ctxApplyDefaultsHint:
          "Clear this conversation's tool overrides and follow the defaults from MCP and Tools.",
        ctxSave: 'Save',
        ctxSaving: 'Saving…',
        ctxUnsaved: 'Unsaved changes',
        ctxEmpty: 'No MCP servers are available in this workspace.',
        ctxNoTools: 'This server exposes no tools.',
        ctxRatio: '{enabled} of {total} tools',
        ctxBuiltin: 'Built-in',
        ctxBuiltinHint: 'Built-in tools can be disabled individually.',
        ctxServerOff: 'Off',
        ctxGloballyOff: 'Disabled in MCP and Tools',
        ctxDefaultOff: 'Off by default',
        toggleAll: 'Toggle All',
        toggleAllLabel: 'Toggle all tools for {name}',
        ctxError: 'Could not update this conversation: {message}',
        ctxToggleTool: 'Enable or disable {name} for this conversation',
        ctxExpand: 'Show tools',
        ctxCollapse: 'Hide tools',
      },
      en: {
        nav: 'MCP and Tools',
        title: 'MCP and Tools',
        description: 'Manage the MCP servers and tools you have installed — enable, configure, or add new tool capabilities.',
        compactionTitle: 'Description compaction',
        compactionHint:
          'Long tool and MCP server descriptions can be replaced with LLM-generated compacted versions. The original descriptions stay retrievable on demand.',
        compactTools: 'Compact Tools',
        compactServers: 'Compact Servers',
        stopCompaction: 'Stop',
        recompactAllTools: 'Re-compact All Tools',
        recompactAllServers: 'Re-compact All Servers',
        moreCompactionActions: 'More compaction actions',
        deleteCompaction: 'Delete Compaction',
        deleteCompactionConfirm: 'Delete all stored compacted tool and server descriptions?',
        compactionModel: 'Compaction Model',
        compactionModelDefault: 'DSH default',
        compactionMaxConcurrent: 'Max Concurrent',
        compactionMaxConcurrentHint: 'How many tool descriptions to compact at the same time (default 4).',
        compactionMinChars: 'Minimum Characters',
        compactionMinCharsHint: 'Descriptions shorter than this are skipped during compaction (default 50).',
        compactionRunning: 'Compacting…',
        compactionProgress: 'Compacting description {current} of {total}…',
        compactionQueued: 'Queued',
        compactionDeleted: 'Stored description compactions deleted.',
        compactionError: 'Compaction error: {message}',
        compactionFailures: 'Compaction failures',
        regenerateCompaction: 'Re-generate',
        removeCompaction: 'Remove',
        compactionSaving: '~{percent}% smaller',
        compactionTotalSaving: '~{percent}% smaller (total)',
        fullDescription: 'Full description',
        compactedDescription: 'Compacted description',
        descriptionDiff: 'Description diff',
        serverDescription: 'Server description',
        compactionNotAvailable: 'N/A',
        refresh: 'Refresh',
        add: 'Add',
        loading: 'Loading…',
        loadFailed: 'Failed to load',
        retry: 'Retry',
        empty: 'No MCP servers added yet.',
        emptyHint: 'Use “Add” to paste an MCP configuration from any tool (Claude Code, Cursor, VS Code, Codex, OpenCode, …).',
        manualTitle: 'Manual configuration',
        manualHint:
          'Paste an MCP configuration from any of these tools as-is — no rewriting: Claude Code, Cursor, VS Code, Codex, OpenCode, Continue, Pi, Cherry Studio, Windsurf, Qoder, CodeBuddy, TRAE, ZCode and DeepSeek Harness (TOML and JSON-with-comments included).',
        manualPlaceholder:
          '// Example: Claude Code / Cursor / Windsurf / Qoder etc.\n{\n  "mcpServers": {\n    "example-server": {\n      "command": "npx",\n      "args": ["-y", "mcp-server-example"]\n    }\n  }\n}\n\n// VS Code uses "servers", Codex uses TOML [mcp_servers.x],\n// OpenCode uses "mcp" with type:"local"/"remote" — paste any of them.',
        manualWarn: 'Verify the source and assess the risk before configuring.',
        editJsonTitle: 'Edit MCP server (JSON)',
        editJsonHint: 'Edit this server’s JSON configuration directly. Renaming it here renames the row, keeping its id and its enabled/disabled state; switch back to the form to review it.',
        modeLabel: 'Configuration mode',
        modeForm: 'Form',
        modeJson: 'JSON',
        formatsSummary: 'Accepts MCP configuration pasted from these tools (expand to see the container key)',
        formatsFooter: 'Different key names are understood as-is — no rewriting needed. JSON comments and trailing commas are fine too.',
        cancel: 'Cancel',
        close: 'Close',
        confirm: 'Confirm',
        saving: 'Saving…',
        edit: 'Edit',
        restart: 'Restart',
        remove: 'Delete',
        removeConfirm: 'Delete “{name}”? This removes the server from the configuration file.',
        editTitle: 'Edit MCP server',
        addTitle: 'Add MCP server',
        name: 'Server name',
        nameHint: 'Letters, digits, underscore and hyphen only, 1–32 characters. Prefixes tools as mcp__<name>__.',
        transport: 'Transport',
        transportStdio: 'STDIO (local command)',
        transportHttp: 'Streamable HTTP (remote URL)',
        command: 'Command',
        commandHint: 'For example npx, uvx, or an absolute executable path.',
        args: 'Arguments',
        argsHint: 'One argument per line.',
        env: 'Environment',
        envHint: 'One KEY=VALUE per line.',
        cwd: 'Working directory',
        cwdHint: 'Optional; inherits the current directory when empty.',
        url: 'URL',
        urlHint: 'For example http://localhost:3000/mcp',
        headers: 'Headers',
        headersHint: 'One KEY=VALUE per line.',
        toolCount: '{enabled} of {total} tools',
        phaseActive: 'Connected',
        phasePending: 'Pending',
        phaseLoading: 'Connecting',
        phaseFailed: 'Failed',
        phaseDisabled: 'Disabled',
        phaseUnloading: 'Unloading',
        phaseReconnecting: 'Reconnecting',
        phaseClosed: 'Disconnected',
        phaseCredentials: 'Missing credentials',
        phaseAuthorization: 'Authorization required',
        phaseUnverified: 'May be disconnected',
        reasonGaveUp: 'Gave up reconnecting',
        reasonReconnectDisabled: 'Automatic reconnect is off',
        reasonUnclosed: 'Previous connection was not closed',
        reasonAuthMissing: 'No saved authorization',
        reasonAuthExpired: 'Authorization expired',
        reasonAuthBinding: 'Saved authorization no longer matches the server',
        reasonAuthRejected: 'Authorization was rejected',
        reasonAuthScope: 'Authorization lacks the required scope',
        reconnectDetail: 'Reconnect attempt {attempt}/{max}',
        noToolsConnected: 'Connected, but the server exposes no tools.',
        sourceBundle: 'Deployment',
        sourceBuiltin: 'Built-in',
        notWritable: 'The configuration file is not writable, so changes cannot be saved: {path}',
        issues: 'Notes',
        saved: 'Saved',
        removed: 'Removed',
        imported: 'Imported',
        restartDone: 'Restarted {name}',
        noTools: 'No tools yet (the server may be disconnected, or exposes none).',
        expand: 'Expand',
        collapse: 'Collapse',
        langLabel: 'Language',
        langAuto: 'Auto',
        bindTitle: 'Auto-enable tools per workspace',
        bindHint:
          'Set auto-enable rules for this workspace. Sessions inside an enable path get every tool ON by default; sessions inside a disable path get every tool OFF by default. Enable wins when both match. Explicit switches in a conversation still win. Leave both lists empty to clear.',
        bindEnableLabel: 'Auto-enable in these workspace directories',
        bindDisableLabel: 'Auto-disable in these workspace directories',
        bindEnableHint: 'One absolute path or glob per line, for example ~/work/project-* or D:\\work\\my-project',
        bindDisableHint: 'One absolute path or glob per line, for example ~/work/archive or D:\\work\\legacy',
        bindScopeAll: 'All workspaces',
        bindScopeEnable: '{tools} tools auto-enabled in {projects} project(s)',
        bindScopeDisable: '{tools} tools auto-disabled in {projects} project(s)',
        bindScopeMixed: '{tools} tools auto-enabled in {on} project(s) · auto-disabled in {off} project(s)',
        bindEnableList: 'Auto-enabled',
        bindDisableList: 'Auto-disabled',
        bindSaved: 'Auto-enable rules updated',
        bindUnbound: 'Auto-enable rules cleared',
        bindNote: 'Applies immediately to running sessions — no restart needed, and the MCP connection itself is untouched.',
        bindLoadHint: 'A path may start with ~ for your home directory. * matches one path segment, ** matches any number of segments, and ? matches one character.',
        toolDefaultOn: 'On by default',
        toolDefaultOff: 'Off by default',
        toolDefaultToggle: 'Default state for {name}',
        toolDefaultsHint:
          'Tool defaults apply to every conversation. Each conversation can override them from the Tools control in the chat input.',
        ctxButton: 'Tools',
        ctxTitle: 'Tools for this conversation',
        ctxTabTitle: 'Modify Tools',
        ctxHint:
          'Turn off tools for this conversation only, then click Save. Tools marked Off by default can be turned back on here. Other conversations keep their own settings.',
        ctxLoading: 'Loading…',
        ctxLoadFailed: 'Could not load tools',
        ctxRetry: 'Retry',
        ctxClose: 'Close',
        ctxEnableAll: 'Enable all',
        ctxApplyDefaults: 'Apply defaults',
        ctxApplyDefaultsHint:
          "Clear this conversation's tool overrides and follow the defaults from MCP and Tools.",
        ctxSave: 'Save',
        ctxSaving: 'Saving…',
        ctxUnsaved: 'Unsaved changes',
        ctxEmpty: 'No MCP servers are available in this workspace.',
        ctxNoTools: 'This server exposes no tools.',
        ctxRatio: '{enabled} of {total} tools',
        ctxBuiltin: 'Built-in',
        ctxBuiltinHint: 'Built-in tools can be disabled individually.',
        ctxServerOff: 'Off',
        ctxGloballyOff: 'Disabled in MCP and Tools',
        ctxDefaultOff: 'Off by default',
        toggleAll: 'Toggle All',
        toggleAllLabel: 'Toggle all tools for {name}',
        ctxError: 'Could not update this conversation: {message}',
        ctxToggleTool: 'Enable or disable {name} for this conversation',
        ctxExpand: 'Show tools',
        ctxCollapse: 'Hide tools',
      },
    };

    /** Translate one key, interpolating `{name}` placeholders. */
    function makeT(locale) {
      var table = DICT[locale === 'en' ? 'en' : 'zh'];
      return function t(key, params) {
        var text = table[key] !== undefined ? table[key] : DICT.zh[key] !== undefined ? DICT.zh[key] : key;
        if (params === undefined) return text;
        return text.replace(/\{(\w+)\}/g, function (match, name) {
          return params[name] !== undefined ? String(params[name]) : match;
        });
      };
    }

    // The chain-link glyph for this plugin's settings nav row.
    //
    // This is the shell's own `IconLinkOutline16` geometry, copied verbatim so
    // the row matches the rest of the sidebar's visual language. The shapes are
    // filled (not stroked) because that is how the shipped icon draws. Two
    // consumers share these paths: `NavIcon` renders them into the shell's
    // `settings.section.icon` seat on a current shell, and the legacy mask in
    // `CSS` paints them on shells that have no such seat.
    var NAV_ICON_PATHS = [
      'M9.94133 6.50173C11.3218 7.99603 11.3218 10.3011 9.94128 11.7954C9.88691 11.8542 9.82125 11.9196 9.72099 12.0198L7.75707 13.9838C7.65709 14.0838 7.592 14.1491 7.53334 14.2034C6.03906 15.5843 3.7327 15.5854 2.23827 14.2048C2.17933 14.1503 2.11374 14.0844 2.01315 13.9838C1.91318 13.8839 1.84922 13.8188 1.79495 13.7601C0.413857 12.2657 0.413909 9.95948 1.795 8.46503C1.84923 8.4064 1.91335 8.34115 2.01321 8.24129L3.79275 6.46313C3.71814 7.08101 3.75236 7.71445 3.90115 8.33518L3.00344 9.23151C2.89398 9.34097 2.8535 9.38307 2.82251 9.41658C1.93771 10.3744 1.93704 11.8514 2.82179 12.8092C2.85279 12.8427 2.89383 12.884 3.0034 12.9936C3.11272 13.1029 3.15429 13.1442 3.18777 13.1752C4.14561 14.0603 5.62381 14.0608 6.58178 13.1758C6.61532 13.1448 6.65722 13.1032 6.76685 12.9935L8.73077 11.0296C8.83999 10.9204 8.88142 10.8787 8.91238 10.8452C9.79744 9.88728 9.7969 8.40911 8.91173 7.45124C8.88074 7.41775 8.83944 7.3762 8.73011 7.26687C8.62082 7.15757 8.58061 7.11623 8.54712 7.08526C8.37347 6.92477 8.18243 6.79361 7.98088 6.69165L9.00289 5.66964C9.17506 5.78373 9.34035 5.91265 9.49663 6.05703C9.55538 6.11135 9.62026 6.17652 9.72036 6.27662C9.82094 6.3772 9.88686 6.4428 9.94133 6.50173Z',
      'M6.06816 9.49196C4.68626 7.99724 4.68667 5.68942 6.06885 4.19487C6.12268 4.13671 6.18789 4.07306 6.28706 3.9739L8.24541 2.01416C8.34478 1.91479 8.41018 1.85055 8.46845 1.79665C9.96301 0.414902 12.2689 0.414922 13.7635 1.79665C13.8217 1.85051 13.8866 1.91559 13.9858 2.01486C14.0849 2.11394 14.1502 2.17769 14.204 2.23583C15.5861 3.7304 15.5866 6.03823 14.2047 7.53291C14.1508 7.59125 14.0854 7.65638 13.9858 7.75595L12.1994 9.54098C12.2614 8.92982 12.2185 8.30587 12.0634 7.69657L12.9956 6.76573C13.1044 6.65692 13.1458 6.61529 13.1765 6.58205C14.0621 5.62404 14.0621 4.1454 13.1765 3.18738C13.1458 3.15419 13.104 3.1135 12.9956 3.00508C12.8877 2.89716 12.8471 2.85551 12.814 2.82485C11.8559 1.9389 10.376 1.93886 9.41794 2.82485C9.38479 2.85554 9.34381 2.89622 9.23564 3.00439L7.27728 4.96413C7.16875 5.07265 7.12708 5.11322 7.09636 5.14643C6.21074 6.10441 6.21153 7.58236 7.09705 8.5404C7.12775 8.57357 7.16826 8.61575 7.27659 8.72408C7.38456 8.83205 7.42647 8.87227 7.45958 8.90293C7.62849 9.0591 7.81309 9.1881 8.00856 9.28894L6.98795 10.3095C6.82111 10.1978 6.66052 10.0715 6.50872 9.93114C6.45057 9.87733 6.38547 9.81341 6.28637 9.71431C6.1871 9.61504 6.12202 9.55018 6.06816 9.49196Z',
    ];

    /** The one stylesheet the page injects, using the theme's alias tokens. */
    var CSS = [
      '.mcpmp-root{display:flex;flex-direction:column;gap:16px;padding:4px 2px 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
      '.mcpmp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}',
      '.mcpmp-head h2{margin:0 0 4px;font-size:15px;font-weight:600}',
      '.mcpmp-head p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.mcpmp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;white-space:nowrap}',
      '.mcpmp-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.mcpmp-btn:disabled{opacity:.5;cursor:not-allowed}',
      // The primary fill flips with the theme — dark in the light theme,
      // near-white in the dark one — so its label must come from the matching
      // token. A literal white was invisible on the dark theme's fill.
      '.mcpmp-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-primary-inverted,#fff))}',
      '.mcpmp-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary)))}',
      '.mcpmp-btn-danger{color:var(--dsw-alias-state-error-primary)}',
      '.mcpmp-btn-stop{background:var(--dsw-alias-state-error-primary);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-primary-inverted,#fff))}',
      '.mcpmp-btn-stop:hover:not(:disabled){background:var(--dsw-alias-state-error-primary);filter:brightness(.92)}',
      '.mcpmp-btn-sm{height:26px;padding:0 9px;font-size:12px}',
      '.mcpmp-icon{width:30px;padding:0}',
      // Row actions are icon-only, so their label has to come from somewhere
      // on hover. The shell may clip a panel, so the tip is positioned against
      // the button and allowed to escape upward; `pointer-events:none` keeps it
      // out of the hit area, or hovering the tip would hide it.
      '.mcpmp-icon[data-tip]{position:relative}',
      '.mcpmp-icon[data-tip]::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 6px);left:50%;transform:translateX(-50%) translateY(2px);padding:3px 7px;border-radius:6px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 4px 14px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:11px;line-height:1.4;font-weight:400;white-space:nowrap;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .12s ease,transform .12s ease;z-index:5}',
      '.mcpmp-icon[data-tip]:hover::after,.mcpmp-icon[data-tip]:focus-visible::after{opacity:1;visibility:visible;transform:translateX(-50%) translateY(0)}',
      // The row's last action sits next to the switch; anchoring the tip to the
      // right edge keeps it inside the card instead of hanging off it.
      '.mcpmp-row-actions{display:flex;gap:6px;flex:0 0 auto}',
      '.mcpmp-row-actions>.mcpmp-icon:last-child[data-tip]::after{left:auto;right:0;transform:translateY(2px)}',
      '.mcpmp-row-actions>.mcpmp-icon:last-child[data-tip]:hover::after,.mcpmp-row-actions>.mcpmp-icon:last-child[data-tip]:focus-visible::after{transform:translateY(0)}',
      '.mcpmp-list{display:flex;flex-direction:column;gap:8px}',
      // No `overflow:hidden` here: the row's icon buttons draw their labels as
      // ::after tips, and a clipping card would cut them off. The expanded body
      // is the only child that paints to the edge, so it carries the bottom
      // corner itself rather than being clipped by the card.
      '.mcpmp-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.mcpmp-card>*:last-child{border-bottom-left-radius:9px;border-bottom-right-radius:9px}',
      // The tip reaches above the row, so the card it belongs to must paint
      // over the card above it while one of its buttons is hovered.
      '.mcpmp-card{position:relative}',
      '.mcpmp-card:hover,.mcpmp-card:focus-within{z-index:1}',
      // The tip is drawn above the button and must survive the card's
      // neighbours, so the row itself must not clip either.
      '.mcpmp-row{display:flex;align-items:center;gap:10px;padding:10px 12px;min-height:52px;position:relative}',
      '.mcpmp-avatar{width:26px;height:26px;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff;flex:0 0 auto;text-transform:uppercase}',
      '.mcpmp-name{display:flex;align-items:center;gap:6px;font-weight:500;min-width:0}',
      '.mcpmp-name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mcpmp-meta{color:var(--dsw-alias-label-secondary);font-size:12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}',
      '.mcpmp-grow{flex:1 1 auto;min-width:0}',
      '.mcpmp-tag{display:inline-flex;align-items:center;flex:0 0 auto;white-space:nowrap;height:18px;padding:0 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.mcpmp-dot{width:6px;height:6px;border-radius:50%;display:inline-block;flex:0 0 auto;background:var(--dsw-alias-label-secondary)}',
      '.mcpmp-dot-active{background:var(--dsw-alias-state-success-primary)}',
      '.mcpmp-dot-failed{background:var(--dsw-alias-state-error-primary)}',
      '.mcpmp-dot-loading,.mcpmp-dot-pending{background:var(--dsw-alias-state-warn-primary)}',
      '.mcpmp-switch{position:relative;width:38px;height:22px;border-radius:11px;border:none;background:var(--dsw-alias-border-l2);cursor:pointer;padding:0;flex:0 0 auto;transition:background .15s ease}',
      '.mcpmp-switch[data-on="true"]{background:var(--dsw-alias-state-success-primary)}',
      '.mcpmp-switch:disabled{opacity:.5;cursor:not-allowed}',
      '.mcpmp-switch i{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s ease}',
      '.mcpmp-switch[data-on="true"] i{transform:translateX(16px)}',
      '.mcpmp-caret{width:20px;height:20px;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center;flex:0 0 auto;transition:transform .15s ease}',
      '.mcpmp-tools{border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);max-height:320px;overflow:auto}',
      '.mcpmp-tools-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-tools-hint{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.45}',
      '.mcpmp-tool{display:grid;grid-template-columns:minmax(140px,220px) 1fr auto;align-items:center;gap:12px;padding:7px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-tool:last-child{border-bottom:none}',
      '.mcpmp-tool code{font-size:12px;color:var(--dsw-alias-label-primary);word-break:break-all}',
      '.mcpmp-tool p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mcpmp-tool-click{cursor:pointer;border-radius:4px}',
      '.mcpmp-tool-click:hover{color:var(--dsw-alias-brand-primary)}',
      '.mcpmp-server-desc{display:flex;align-items:baseline;gap:10px;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-server-desc .mcpmp-tool-detail-label{flex:0 0 auto}',
      '.mcpmp-server-desc p{flex:1 1 auto;min-width:0;margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mcpmp-tool-detail{display:flex;flex-direction:column;align-items:stretch;gap:10px;padding:10px 14px;background:var(--dsw-alias-bg-layer-1)}',
      '.mcpmp-tool-detail-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.mcpmp-tool-detail-name{border:none;background:transparent;padding:0;font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;word-break:break-all}',
      '.mcpmp-tool-detail-name:hover{color:var(--dsw-alias-brand-primary)}',
      '.mcpmp-tool-detail-section{display:flex;flex-direction:column;gap:4px}',
      '.mcpmp-tool-detail-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.mcpmp-tool-detail-title{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.mcpmp-tool-detail-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.mcpmp-tool-detail-text{margin:0;white-space:pre-wrap;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.mcpmp-tool-detail-diff{margin:0;white-space:pre-wrap;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.mcpmp-diff-del{color:var(--dsw-alias-state-error-primary);text-decoration:line-through;border-radius:2px}',
      '.mcpmp-diff-ins{color:var(--dsw-alias-state-success-primary);border-radius:2px}',
      '.mcpmp-compaction{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:10px}',
      '.mcpmp-compaction-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.mcpmp-compaction-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.mcpmp-compaction-head-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.mcpmp-compaction-total{display:inline-flex;align-items:center;white-space:nowrap;height:20px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.mcpmp-compaction-hint{margin:0;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.mcpmp-compaction-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.mcpmp-compaction-row label{font-size:12px;color:var(--dsw-alias-label-primary);min-width:120px}',
      '.mcpmp-compaction-row .mcpmp-select{width:auto;min-width:220px;max-width:100%}',
      '.mcpmp-split{position:relative;display:inline-flex;align-items:stretch}',
      '.mcpmp-split-main{border-top-right-radius:0;border-bottom-right-radius:0}',
      '.mcpmp-split-toggle{width:26px;padding:0;border-top-left-radius:0;border-bottom-left-radius:0;border-left:1px solid rgba(255,255,255,.3)}',
      '.mcpmp-split-menu{position:fixed;top:0;left:0;width:max-content;min-width:140px;max-width:calc(100vw - 16px);box-sizing:border-box;display:flex;flex-direction:column;gap:2px;padding:4px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-overlay);box-shadow:0 6px 20px rgba(0,0,0,.18);z-index:1000}',
      '.mcpmp-split-menu button{border:0;border-radius:6px;padding:6px 8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '.mcpmp-split-menu button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.mcpmp-split-menu button:disabled{opacity:.5;cursor:not-allowed}',
      '.mcpmp-compaction-status{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.mcpmp-compaction-progress{font-size:11px;color:var(--dsw-alias-brand-primary)}',
      '.mcpmp-compaction-failures{display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--dsw-alias-state-error-primary)}',
      '.mcpmp-tools-empty{padding:10px 14px;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.mcpmp-tag-bound{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-state-success-primary)}',
      '.mcpmp-btn-bound{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}',
      '.mcpmp-note{padding:9px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.mcpmp-note-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.mcpmp-note-error{color:var(--dsw-alias-state-error-primary)}',
      // ── composer tool button and right-sidebar tools tab ──────────────────
      '.mcpmp-ctx-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:26px;padding:0 8px;border:0;border-radius:7px;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}',
      '.mcpmp-ctx-btn:hover,.mcpmp-ctx-btn:focus-visible,.mcpmp-ctx-btn[data-open="true"]{background:transparent!important;color:var(--dsw-alias-label-primary)}',
      '.mcpmp-ctx-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.mcpmp-ctx-btn>svg{display:block;flex:0 0 auto;width:13px;height:13px}',
      '.mcpmp-ctx-btn>span{display:block;line-height:1}',
      '.mcpmp-panel{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-primary)}',
      '.mcpmp-panel-head{padding:12px 14px 6px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.45}',
      '.mcpmp-panel-toolbar{display:flex;flex-direction:column;align-items:stretch;gap:6px;padding:0 14px 8px;color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.mcpmp-panel-ratio{text-align:right}',
      '.mcpmp-panel-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px}',
      '.mcpmp-panel-body{flex:1 1 auto;min-height:0;overflow:auto;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-panel-body>.mcpmp-note{margin:10px 14px}',
      '.mcpmp-panel-retry{margin:0 14px 10px}',
      '.mcpmp-server{border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-server:last-child{border-bottom:0}',
      '.mcpmp-server[data-off="true"] .mcpmp-server-name{color:var(--dsw-alias-label-secondary)}',
      '.mcpmp-server>summary{display:flex;align-items:center;gap:6px;padding:9px 14px;cursor:pointer;list-style:none;outline:none}',
      '.mcpmp-server>summary::-webkit-details-marker{display:none}',
      '.mcpmp-server>summary::before{content:"›";display:inline-block;width:10px;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:1;transition:transform .15s ease}',
      '.mcpmp-server[open]>summary::before{transform:rotate(90deg)}',
      '.mcpmp-server>summary:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.mcpmp-server-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.mcpmp-server-meta{color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap}',
      '.mcpmp-server-body{padding:0 14px 8px}',
      '.mcpmp-panel .mcpmp-row{display:flex;align-items:flex-start;gap:7px;padding:4px 0;min-height:0;cursor:pointer}',
      '.mcpmp-server-toggle-btn{flex:0 0 auto;height:24px;padding:0 8px}',
      '.mcpmp-row input[type="checkbox"]{flex:0 0 auto;margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary)}',
      '.mcpmp-row-label{flex:1 1 auto;min-width:0}',
      '.mcpmp-tool-row code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-primary);word-break:break-all}',
      '.mcpmp-tool-row .mcpmp-tag{margin-left:6px}',
      '.mcpmp-tool-desc{display:block;margin-top:1px;color:var(--dsw-alias-label-secondary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mcpmp-link{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
      '.mcpmp-link:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.mcpmp-link:disabled{opacity:.5;cursor:default}',
      '.mcpmp-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.32);padding:24px}',
      '.mcpmp-modal{width:min(640px,100%);max-height:86vh;display:flex;flex-direction:column;border-radius:12px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 12px 40px rgba(0,0,0,.28)}',
      '.mcpmp-modal-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-modal-head h3{margin:0;font-size:14px;font-weight:600;flex:1;min-width:0}',
      // Mode switch: a segmented control with a sliding pill. The pill is a
      // separate element so it can animate, and each option keeps its own
      // size so the labels never shift while the pill moves.
      '.mcpmp-seg{position:relative;display:inline-flex;flex:none;padding:3px;gap:0;border-radius:9px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-seg-pill{position:absolute;top:3px;bottom:3px;left:3px;width:calc((100% - 6px)/2);border-radius:6px;background:var(--dsw-alias-bg-overlay);box-shadow:0 1px 3px rgba(0,0,0,.10);transition:transform .18s cubic-bezier(.4,0,.2,1)}',
      '.mcpmp-seg[data-index="1"] .mcpmp-seg-pill{transform:translateX(100%)}',
      '.mcpmp-seg-btn{position:relative;z-index:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;flex:1;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:4px 12px;border-radius:6px;cursor:pointer;white-space:nowrap;transition:color .18s ease}',
      '.mcpmp-seg-btn:hover{color:var(--dsw-alias-label-primary)}',
      '.mcpmp-seg-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.mcpmp-seg-on,.mcpmp-seg-on:hover{color:var(--dsw-alias-label-primary);font-weight:500}',
      // Accepted paste formats: collapsed by default so the box stays the
      // focus, expanded for anyone who needs the per-tool container key.
      '.mcpmp-formats{flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px}',
      '.mcpmp-formats>summary{display:flex;align-items:center;gap:6px;padding:7px 10px;cursor:pointer;color:var(--dsw-alias-label-secondary);list-style:none}',
      '.mcpmp-formats>summary::-webkit-details-marker{display:none}',
      '.mcpmp-formats>summary:hover{color:var(--dsw-alias-label-primary)}',
      '.mcpmp-formats>summary svg{transition:transform .18s ease;flex:none}',
      '.mcpmp-formats[open]>summary svg{transform:rotate(180deg)}',
      '.mcpmp-formats[open]>summary{border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-formats-grid{display:flex;flex-direction:column;gap:1px;padding:6px 10px}',
      '.mcpmp-format{display:grid;grid-template-columns:1fr auto auto;align-items:baseline;gap:8px;padding:3px 0}',
      '.mcpmp-format-tools{color:var(--dsw-alias-label-primary);font-size:12px}',
      '.mcpmp-format code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mcpmp-format em{color:var(--dsw-alias-label-secondary);font-size:11px;font-style:normal;white-space:nowrap}',
      '.mcpmp-formats-foot{margin:0;padding:7px 10px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.mcpmp-modal-body{padding:14px 16px;overflow:auto;display:flex;flex-direction:column;gap:12px}',
      '.mcpmp-modal-body p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.mcpmp-modal-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.mcpmp-field{display:flex;flex-direction:column;gap:5px}',
      '.mcpmp-field label{font-size:12px;font-weight:500}',
      '.mcpmp-field small{color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.mcpmp-input,.mcpmp-select,.mcpmp-textarea{width:100%;box-sizing:border-box;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px;padding:7px 9px;font-family:inherit}',
      '.mcpmp-textarea{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;line-height:1.55;resize:vertical}',
      '.mcpmp-input:focus,.mcpmp-select:focus,.mcpmp-textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}',
      '@media (max-width:640px){.mcpmp-tool{grid-template-columns:1fr;gap:2px}}',
      // ── legacy settings nav row icon (shells without the icon seat) ───────
      // Before `settings.section.icon` existed, the shell drew a generic gear
      // for any section id it did not know and offered no way to supply a
      // different one. This is that workaround, kept only for those shells: a
      // row tagged with NAV_ROW_FLAG hides the gear and paints the chain-link
      // glyph in its place. The glyph rides a mask so it inherits
      // `currentColor` exactly like every other nav icon, in both themes.
      // `apply()` stops tagging rows as soon as the icon seat is live, so on a
      // current shell no row ever matches these rules.
      'button[' + NAV_ROW_FLAG + ']>svg:first-child{display:none}',
      'button[' + NAV_ROW_FLAG + ']::before{content:"";flex:none;width:16px;height:16px;background-color:currentColor;'
        + '-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;'
        + '-webkit-mask-size:16px 16px;mask-size:16px 16px;'
        + '-webkit-mask-image:url("' + navIconDataUrl() + '");mask-image:url("' + navIconDataUrl() + '")}',
    ].join('\n');

    /**
     * The nav glyph as a data-URL mask image.
     *
     * A mask (rather than a background image) is what lets the glyph take the
     * row's own text colour — including the active and hover states the shell
     * styles — without hard-coding a colour per theme.
     * @returns a `url("data:…")` value holding the link icon.
     */
    function navIconDataUrl() {
      var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none">'
        + NAV_ICON_PATHS.map(function (d) {
          return '<path d="' + d + '" fill="#000"/>';
        }).join('')
        + '</svg>';
      // encodeURIComponent keeps the payload readable and quote-safe.
      return 'data:image/svg+xml,' + encodeURIComponent(svg);
    }

    /** Insert the page stylesheet once per client module instance. */
    function installStyles() {
      var id = NS + '-styles';
      var tag = document.getElementById(id);
      if (tag === null) {
        tag = document.createElement('style');
        tag.id = id;
        document.head.appendChild(tag);
      }
      // A plugin reload leaves the previous <style> in the page. Refresh its
      // text instead of returning early, or the browser keeps rendering the
      // old release's CSS until a full window reload.
      tag.textContent = CSS;
    }

    /**
     * Render one server as the `mcpServers` JSON everyone pastes.
     *
     * The JSON editor opens on the server being edited, so the starting point
     * has to be that server's own configuration rather than an empty box or a
     * generic sample. Only the fields the server actually uses are emitted, so
     * a stdio server does not open with an empty `url` beside it.
     * @param server - one inventory row.
     * @returns pretty-printed JSON text.
     */
    function serverToJson(server) {
      var entry = {};
      if (server.transport === 'streamable-http') {
        entry.url = server.url || '';
        if (server.headers && Object.keys(server.headers).length > 0) entry.headers = server.headers;
      } else {
        entry.command = server.command || '';
        if (server.args && server.args.length > 0) entry.args = server.args;
        if (server.env && Object.keys(server.env).length > 0) entry.env = server.env;
        if (server.cwd) entry.cwd = server.cwd;
      }
      var document = { mcpServers: {} };
      document.mcpServers[server.serverName] = entry;
      return JSON.stringify(document, null, 2);
    }

    /** A stable avatar colour per server name, so rows stay recognisable. */
    function avatarColor(name) {
      var palette = ['#E8A33D', '#4C7EF3', '#3BB273', '#C4553C', '#8B5CF6', '#0EA5E9'];
      var sum = 0;
      for (var i = 0; i < name.length; i += 1) sum = (sum * 31 + name.charCodeAt(i)) % 997;
      return palette[sum % palette.length];
    }

    /** The avatar letter for a name (its first alphanumeric character). */
    function avatarLetter(name) {
      var match = /[A-Za-z0-9]/.exec(name);
      return match === null ? '?' : match[0];
    }

    /** Strip the model-facing COMPACTED marker for display in the settings UI. */
    function compactionDisplayText(description) {
      return String(description || '').replace(/^COMPACTED:\s*/u, '');
    }

    /** Rounded percentage by which the compacted text is smaller than the original. */
    function compactionSavingPercent(original, compacted) {
      var originalLength = String(original || '').length;
      var compactedLength = String(compacted || '').length;
      if (originalLength === 0 || compactedLength >= originalLength) return 0;
      return Math.max(0, Math.round((1 - compactedLength / originalLength) * 100));
    }

    /** Word-level diff segments between an original and compacted description. */
    function descriptionDiffSegments(original, compacted) {
      var before = String(original || '').split(/\s+/u).filter(Boolean);
      var after = String(compacted || '').split(/\s+/u).filter(Boolean);
      if (before.length * after.length > 640000) {
        return [
          { type: 'del', text: before.join(' ') },
          { type: 'ins', text: after.join(' ') },
        ];
      }
      var rows = new Array(before.length + 1);
      for (var i = 0; i <= before.length; i += 1) {
        rows[i] = new Uint16Array(after.length + 1);
      }
      for (var a = before.length - 1; a >= 0; a -= 1) {
        for (var b = after.length - 1; b >= 0; b -= 1) {
          rows[a][b] =
            before[a] === after[b]
              ? rows[a + 1][b + 1] + 1
              : Math.max(rows[a + 1][b], rows[a][b + 1]);
        }
      }
      var segments = [];
      function push(type, text) {
        if (text === '') return;
        var last = segments[segments.length - 1];
        if (last !== undefined && last.type === type) last.text += ' ' + text;
        else segments.push({ type: type, text: text });
      }
      var x = 0;
      var y = 0;
      while (x < before.length && y < after.length) {
        if (before[x] === after[y]) {
          push('same', before[x]);
          x += 1;
          y += 1;
        } else if (rows[x + 1][y] >= rows[x][y + 1]) {
          push('del', before[x]);
          x += 1;
        } else {
          push('ins', after[y]);
          y += 1;
        }
      }
      while (x < before.length) {
        push('del', before[x]);
        x += 1;
      }
      while (y < after.length) {
        push('ins', after[y]);
        y += 1;
      }
      return segments;
    }

    /** Split a textarea's lines into a string array, dropping empties. */
    function linesToArray(text) {
      return String(text)
        .split(/\r?\n/)
        .map(function (line) {
          return line.trim();
        })
        .filter(function (line) {
          return line !== '';
        });
    }

    /** Parse KEY=VALUE lines into a map; a line without `=` is dropped. */
    function linesToMap(text) {
      var map = {};
      linesToArray(text).forEach(function (line) {
        var index = line.indexOf('=');
        if (index <= 0) return;
        map[line.slice(0, index).trim()] = line.slice(index + 1).trim();
      });
      return map;
    }

    /** Render a map back to KEY=VALUE lines, including host-masked values. */
    function mapToLines(map) {
      if (map === null || typeof map !== 'object') return '';
      return Object.keys(map)
        .map(function (key) {
          return key + '=' + String(map[key]);
        })
        .join('\n');
    }

    /** The HTTP API prefix this plugin's host half registers. */
    var API_PREFIX = '/mcp-and-tools-manager';

    /**
     * Call the host half over its loopback HTTP API. A regular client plugin
     * talks to its host through `fetch` (the `host.call` bridge belongs to
     * dynamic Cordis Packages); the route is same-origin, so no credential or
     * proxy handling is involved.
     * @param route - API route without the prefix, e.g. `servers`.
     * @param body - JSON body; a GET is issued when it is absent.
     * @returns the decoded JSON response.
     */
    function api(route, body) {
      var isRead = body === undefined;
      // Host-side messages follow the page's effective language. Some routes
      // already carry a query string (the per-conversation view), so append
      // with `&` there instead of starting a second `?`.
      var query = (route.indexOf('?') === -1 ? '?' : '&') + 'lang=' + (localeRef.current === 'en' ? 'en' : 'zh');
      return fetch(API_PREFIX + '/' + route + query, {
        method: isRead ? 'GET' : 'POST',
        headers: isRead ? undefined : { 'content-type': 'application/json' },
        body: isRead ? undefined : JSON.stringify(body),
      }).then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (payload) {
            if (!response.ok) throw new Error(payload.error || 'HTTP ' + response.status);
            return payload;
          });
      });
    }

    // ── small presentational pieces ────────────────────────────────────────

    /** Inline SVG icon: one path, stroked in the current text colour. */
    function Icon(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        props.path,
      );
    }

    var ICON_PATH = {
      plus: h('path', { d: 'M8 3v10M3 8h10' }),
      refresh: h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5V5H11' }),
      chevron: h('path', { d: 'M4 6l4 4 4-4' }),
      close: h('path', { d: 'M4 4l8 8M12 4l-8 8' }),
      // Row-action glyphs. Each is one <path> of plain line segments so the
      // stroke width stays uniform at 14px, where a multi-shape icon turns to
      // mush.
      edit: h('path', { d: 'M10.6 2.9l2.5 2.5-8 8L2 14.2l.8-3.1 7.8-8.2z' }),
      trash: h('path', { d: 'M2.6 4.4h10.8M6.2 4.4V2.9h3.6v1.5M4.4 4.4l.6 8.7h6l.6-8.7' }),
      // Project binding: a folder (the project) with a padlock on it.
      bind: h('path', {
        d: 'M2.4 12.8V3.6h3.5l1.3 1.6h6.4v3M7.6 9.2h4.6v3.6H7.6zM8.4 9.2V8.4a1.5 1.5 0 0 1 3 0v.8',
      }),
      // Mode-switch glyphs: a form (label rows) and code brackets. Each is a
      // single <path> with several subpaths, so no React `key` is needed —
      // `key` is not forwarded to the DOM, but avoiding it keeps the elements
      // simple and the preview faithful.
      form: h('path', { d: 'M2.5 4h3M2.5 8h3M2.5 12h3M7.5 4h6M7.5 8h6M7.5 12h6' }),
      code: h('path', { d: 'M6 4L2.5 8 6 12M10 4l3.5 4L10 12' }),
      // Composer tool control: three sliders.
      tools: h('path', { d: 'M3 4h10M3 8h10M3 12h10M5.5 2v4M10.5 6v4M5.5 10v4' }),
    };

    /**
     * The settings nav-row glyph, for the shell's `settings.section.icon` seat.
     *
     * The seat hands a square size (the same 16 the shell's own nav icons use)
     * and expects back the same shape they are: one inline SVG painted in
     * `currentColor`, so the row's own active/hover colour applies without this
     * component knowing either theme. It is deliberately not tied to the page's
     * own header icon set — the row is part of the shell's sidebar.
     */
    function NavIcon(props) {
      var size = props !== null && typeof props.size === 'number' ? props.size : 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
        },
        NAV_ICON_PATHS.map(function (d, index) {
          return h('path', { key: index, d: d, fill: 'currentColor' });
        }),
      );
    }

    /**
     * Mark this plugin's own nav row so the stylesheet can swap its icon.
     *
     * The shell renders nav rows without any id or data attribute, so the row
     * cannot be selected from CSS directly. The page it renders is mounted
     * inside that very row's panel, which gives a stable way back: walk up
     * from the page element to the settings panel, then tag the nav cell whose
     * label matches this page's own nav text. Tagging (rather than an
     * `:nth-child` guess) keeps working when another plugin inserts a section
     * at a neighbouring order, and it never touches a row that is not ours.
     *
     * Only the legacy path calls this: with the icon seat live the shell draws
     * our glyph itself and tagging the row would add a second one.
     *
     * @param root - the mounted page element.
     * @returns a disposer that removes the marker.
     */
    function markNavRow(root) {
      if (iconSlotLive) return function () {};
      if (root === null || typeof root.closest !== 'function') return function () {};
      var label = makeT(localeRef.current)('nav');
      // The page is mounted inside the settings panel, so the panel is the
      // shortest scope that still contains the nav list this row belongs to.
      var panel = root.closest('[class*="panel"]');
      var scope = panel === null ? document : panel;
      var cells = scope.querySelectorAll('button[class*="navCell"]');
      var row = null;
      for (var i = 0; i < cells.length; i += 1) {
        var text = cells[i].textContent;
        if (text !== null && text.trim() === label) {
          row = cells[i];
          break;
        }
      }
      if (row === null) return function () {};
      row.setAttribute(NAV_ROW_FLAG, '');
      return function () {
        row.removeAttribute(NAV_ROW_FLAG);
      };
    }

    /**
     * Flag this plugin's nav row as soon as the shell renders it.
     *
     * markNavRow can only run once this page mounts — after the user first
     * clicks the row — so until then the row still wears the shell's default
     * gear. The shell offers no hook for "nav list rendered", so watch the
     * document instead: whenever nodes change, tag the nav cell whose label
     * matches this page's nav text. The page-level effect stays as a fallback
     * for environments without MutationObserver; here a missing flag is only
     * ever set, never removed, so mutations cannot ping-pong.
     *
     * LEGACY path only: the whole tagger switches off the moment
     * `settings.section.icon` is live. The shell then draws our glyph inside
     * its own icon seat, so a flagged row would show that glyph plus the
     * mask, i.e. a second icon — exactly the bug this guard exists to prevent.
     *
     * @returns a disposer that disconnects the observer.
     */
    function watchNavRow() {
      if (iconSlotLive) return function () {};
      if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
        return function () {};
      }
      var scheduled = false;
      function scan() {
        scheduled = false;
        if (iconSlotLive) return;
        var label = makeT(localeRef.current)('nav');
        var cells = document.querySelectorAll('button[class*="navCell"]');
        for (var i = 0; i < cells.length; i += 1) {
          var text = cells[i].textContent;
          if (text !== null && text.trim() === label && !cells[i].hasAttribute(NAV_ROW_FLAG)) {
            cells[i].setAttribute(NAV_ROW_FLAG, '');
          }
        }
      }
      function schedule() {
        if (scheduled) return;
        scheduled = true;
        setTimeout(scan, 100);
      }
      var observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      schedule();
      return function () {
        observer.disconnect();
      };
    }

    /**
     * Drop every legacy row flag.
     *
     * Called when the icon seat turns out to be live. The shell usually
     * declares it before this plugin applies, but nothing guarantees that: if
     * it declares the seat later, rows the fallback already tagged have to
     * stop painting a glyph of their own, or the row ends up with two.
     */
    function clearNavRowFlags() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
      var rows = document.querySelectorAll('button[' + NAV_ROW_FLAG + ']');
      for (var i = 0; i < rows.length; i += 1) rows[i].removeAttribute(NAV_ROW_FLAG);
    }

    /** The row switch, styled as the pill toggle the rest of the UI uses. */
    function Switch(props) {
      return h(
        'button',
        {
          type: 'button',
          className: 'mcpmp-switch',
          'data-on': props.checked ? 'true' : 'false',
          role: 'switch',
          'aria-checked': props.checked,
          'aria-label': props.label,
          disabled: props.disabled,
          onClick: props.onChange,
        },
        h('i', null),
      );
    }

    /**
     * Compact Tools control in the composer.
     *
     * The control is deliberately dumb: it only opens the right-sidebar tab
     * registered below. The tab body owns the list and the switches, so the
     * composer seat never fetches host state just to render a button.
     */
    function ConversationToolsButton(props) {
      var t = typeof props.t === 'function' ? props.t : makeT('en');
      return h(
        'button',
        {
          className: 'mcpmp-ctx-btn',
          type: 'button',
          title: t('ctxTitle'),
          'aria-label': t('ctxTitle'),
          onClick: function () {
            if (typeof props.openTools === 'function') props.openTools();
          },
        },
        h(Icon, { size: 13, path: ICON_PATH.tools }),
        h('span', null, t('ctxButton')),
      );
    }

    /**
     * Right-sidebar body for per-conversation tool switches.
     *
     * Registered into `sidebar.right.pane.tab` under the tab type's id. The
     * seat hands over the conversation id and a translator; every switch
     * writes to the host immediately and the host answers with the
     * authoritative disabled sets. Native `<details>`/`<summary>` and
     * `<input type="checkbox">` keep the page close to the rest of the shell
     * instead of recreating a modal.
     */
    function ConversationToolsPanel(props) {
      var t = typeof props.t === 'function' ? props.t : makeT('en');
      var tRef = useRef(t);
      tRef.current = t;
      var sessionId = props.sessionId;
      var [status, setStatus] = useState('loading');
      var [data, setData] = useState(null);
      var [error, setError] = useState('');
      var [draftServers, setDraftServers] = useState([]);
      var [draftTools, setDraftTools] = useState([]);
      var [draftEnabled, setDraftEnabled] = useState([]);
      var [saving, setSaving] = useState(false);

      var applyPayload = useCallback(function (payload) {
        setData(payload);
        var disabled =
          payload !== null && payload.disabled !== null && typeof payload.disabled === 'object'
            ? payload.disabled
            : {};
        setDraftServers(Array.isArray(disabled.servers) ? disabled.servers.slice() : []);
        setDraftTools(Array.isArray(disabled.tools) ? disabled.tools.slice() : []);
        setDraftEnabled(Array.isArray(disabled.enabled) ? disabled.enabled.slice() : []);
        setStatus('ready');
        setError('');
      }, []);

      var load = useCallback(
        function () {
          var id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
          if (id === '') {
            setStatus('error');
            setError(tRef.current('ctxLoadFailed'));
            return;
          }
          setStatus('loading');
          setError('');
          api('conversation?session=' + encodeURIComponent(id))
            .then(function (payload) {
              applyPayload(payload);
            })
            .catch(function (cause) {
              setError(String(cause !== null && cause !== undefined && cause.message ? cause.message : cause));
              setStatus('error');
            });
        },
        [sessionId, applyPayload],
      );

      useEffect(
        function () {
          load();
        },
        [load],
      );

      var savedDisabled =
        data !== null && data.disabled !== null && typeof data.disabled === 'object'
          ? data.disabled
          : {};
      var savedServers = Array.isArray(savedDisabled.servers) ? savedDisabled.servers : [];
      var savedTools = Array.isArray(savedDisabled.tools) ? savedDisabled.tools : [];
      var savedEnabled = Array.isArray(savedDisabled.enabled) ? savedDisabled.enabled : [];
      var servers = data !== null && Array.isArray(data.servers) ? data.servers : [];
      /** Whether one tool is effectively off in the draft. */
      function toolIsOff(serverOff, globallyOff, tool) {
        if (serverOff || globallyOff) return true;
        if (draftTools.indexOf(tool.fullName) !== -1) return true;
        return tool.defaultOff === true && draftEnabled.indexOf(tool.fullName) === -1;
      }
      /** Enabled and total tool counts across every row in the draft. */
      function toolTotals() {
        var enabled = 0;
        var total = 0;
        for (var i = 0; i < servers.length; i += 1) {
          var server = servers[i];
          var name = String(server.serverName === undefined ? '' : server.serverName);
          var serverOff = draftServers.indexOf(name) !== -1;
          var globallyOff = server.enabled === false;
          var tools = Array.isArray(server.tools) ? server.tools : [];
          total += tools.length;
          enabled += enabledToolCount(serverOff, globallyOff, tools);
        }
        return { enabled: enabled, total: total };
      }
      var totals = toolTotals();
      var enabledCount = totals.enabled;
      var totalCount = totals.total;
      var allEnabled = enabledCount === totalCount;
      var dirty =
        JSON.stringify([
          draftServers.slice().sort(),
          draftTools.slice().sort(),
          draftEnabled.slice().sort(),
        ]) !==
        JSON.stringify([
          savedServers.slice().sort(),
          savedTools.slice().sort(),
          savedEnabled.slice().sort(),
        ]);
      var hasOverrides =
        savedServers.length > 0 || savedTools.length > 0 || savedEnabled.length > 0;

      function fail(cause) {
        setError(String(cause !== null && cause !== undefined && cause.message ? cause.message : cause));
      }

      /** Flip every individual tool in a server, leaving the server mounted. */
      function toggleAllTools(server) {
        if (saving) return;
        var name = String(server.serverName === undefined ? '' : server.serverName);
        var tools = Array.isArray(server.tools) ? server.tools : [];
        if (server.enabled === false || tools.length === 0) return;
        var serverOff = draftServers.indexOf(name) !== -1;
        var allOn =
          !serverOff &&
          tools.every(function (tool) {
            return !toolIsOff(false, false, tool);
          });
        setError('');
        setDraftServers(function (previous) {
          return previous.filter(function (item) {
            return item !== name;
          });
        });
        setDraftTools(function (previous) {
          var next = previous.filter(function (item) {
            return !tools.some(function (tool) {
              return tool.fullName === item;
            });
          });
          if (allOn) {
            tools.forEach(function (tool) {
              // A default-off tool is already off when absent from `enabled`;
              // recording it in `tools` too would make a round trip look dirty
              // even though the effective state never left the defaults.
              if (tool.defaultOff !== true) next.push(tool.fullName);
            });
          }
          return next;
        });
        setDraftEnabled(function (previous) {
          var next = previous.filter(function (item) {
            return !tools.some(function (tool) {
              return tool.fullName === item;
            });
          });
          if (!allOn) {
            tools.forEach(function (tool) {
              if (tool.defaultOff === true) next.push(tool.fullName);
            });
          }
          return next;
        });
      }

      function toggleTool(fullName, enabled, defaultOff) {
        if (saving) return;
        setError('');
        setDraftTools(function (previous) {
          var next = previous.filter(function (item) {
            return item !== fullName;
          });
          // A default-off tool is off when it is absent from `enabled`; adding
          // it to `tools` as well is redundant and would leave the panel
          // "dirty" after a simple on/off round trip.
          if (!enabled && !defaultOff) next.push(fullName);
          return next;
        });
        setDraftEnabled(function (previous) {
          var next = previous.filter(function (item) {
            return item !== fullName;
          });
          if (enabled && defaultOff) next.push(fullName);
          return next;
        });
      }

      function enableAll() {
        if (saving) return;
        setError('');
        setDraftServers([]);
        setDraftTools([]);
        var overrides = [];
        for (var i = 0; i < servers.length; i += 1) {
          var tools = Array.isArray(servers[i].tools) ? servers[i].tools : [];
          for (var j = 0; j < tools.length; j += 1) {
            if (tools[j].defaultOff === true) overrides.push(tools[j].fullName);
          }
        }
        setDraftEnabled(overrides);
      }

      /** Drop this conversation's switches and follow the configured defaults. */
      function applyDefaults() {
        if (saving || (!dirty && !hasOverrides)) return;
        setSaving(true);
        setError('');
        api('conversation', { sessionId: String(sessionId), reset: true })
          .then(applyPayload, fail)
          .then(function () {
            setSaving(false);
          });
      }

      function save() {
        if (saving || !dirty) return;
        setSaving(true);
        setError('');
        api('conversation', {
          sessionId: String(sessionId),
          disabled: {
            servers: draftServers.slice(),
            tools: draftTools.slice(),
            enabled: draftEnabled.slice(),
          },
        })
          .then(applyPayload, fail)
          .then(function () {
            setSaving(false);
          });
      }

      /** How many of a server's tools are on in the current draft. */
      function enabledToolCount(serverOff, globallyOff, tools) {
        if (serverOff || globallyOff) return 0;
        var count = 0;
        for (var i = 0; i < tools.length; i += 1) {
          if (!toolIsOff(serverOff, globallyOff, tools[i])) count += 1;
        }
        return count;
      }

      function renderServer(server) {
        var name = String(server.serverName === undefined ? '' : server.serverName);
        var serverOff = draftServers.indexOf(name) !== -1;
        var globallyOff = server.enabled === false;
        var isBuiltin = server.source === 'builtin';
        var tools = Array.isArray(server.tools) ? server.tools : [];

        var enabled = enabledToolCount(serverOff, globallyOff, tools);
        var metaLabel = globallyOff
          ? t('ctxGloballyOff')
          : serverOff
            ? t('ctxServerOff')
            : t('ctxRatio', { enabled: enabled, total: tools.length });

        var children = [
          h(
            'summary',
            { className: 'mcpmp-server-summary', key: 'summary' },
            h('span', { className: 'mcpmp-server-name' }, server.displayName || name),
            isBuiltin ? h('span', { className: 'mcpmp-tag' }, t('ctxBuiltin')) : null,
            h('span', { className: 'mcpmp-server-meta' }, metaLabel),
            h(
              'button',
              {
                type: 'button',
                className: 'mcpmp-btn mcpmp-btn-sm mcpmp-server-toggle-btn',
                disabled: globallyOff || saving || tools.length === 0,
                'aria-label': t('toggleAllLabel', { name: name }),
                onClick: function (event) {
                  event.preventDefault();
                  event.stopPropagation();
                  toggleAllTools(server);
                },
              },
              t('toggleAll'),
            ),
          ),
        ];

        var body = [];
        if (tools.length === 0) {
          body.push(h('div', { className: 'mcpmp-note', key: 'no-tools' }, t('ctxNoTools')));
        } else {
          // Each row needs its own closure: with a plain `for` loop the
          // handlers below would all capture the last tool's name and toggle
          // the wrong checkbox.
          tools.forEach(function (tool, i) {
            var fullName = String(tool.fullName || tool.name || '');
            var defaultOff = tool.defaultOff === true;
            var toolOff = toolIsOff(serverOff, globallyOff, tool);
            var toolInputId = 'mcpmp-tool-' + i + '-' + fullName.replace(/[^A-Za-z0-9_-]/g, '-');
            body.push(
              h(
                'div',
                {
                  className: 'mcpmp-row mcpmp-tool-row',
                  key: fullName,
                  'data-off': toolOff ? 'true' : 'false',
                },
                h('input', {
                  id: toolInputId,
                  type: 'checkbox',
                  checked: !toolOff,
                  disabled: serverOff || globallyOff || saving,
                  'aria-label': t('ctxToggleTool', { name: tool.name || fullName }),
                  onChange: function (event) {
                    // React fires a checkbox change after the browser has
                    // already flipped it, so event.target.checked is the new
                    // enabled state. Inverting it here re-applies the old
                    // state and the control snaps back.
                    toggleTool(fullName, event.target.checked, defaultOff);
                  },
                }),
                h(
                  'label',
                  { className: 'mcpmp-row-label', htmlFor: toolInputId },
                  h('code', null, tool.name || fullName),
                  defaultOff ? h('span', { className: 'mcpmp-tag' }, t('ctxDefaultOff')) : null,
                  tool.description
                    ? h('span', { className: 'mcpmp-tool-desc' }, tool.description)
                    : null,
                ),
              ),
            );
          });
        }

        return h(
          'details',
          { className: 'mcpmp-server', key: name, 'data-off': serverOff ? 'true' : 'false' },
          children,
          h('div', { className: 'mcpmp-server-body' }, body),
        );
      }

      var body;
      if (status === 'error' && data === null) {
        body = h(
          'div',
          { className: 'mcpmp-panel-body' },
          h('div', { className: 'mcpmp-note mcpmp-note-error' }, error || t('ctxLoadFailed')),
          h(
            'div',
            { className: 'mcpmp-panel-retry' },
            h('button', { className: 'mcpmp-link', type: 'button', onClick: load }, t('ctxRetry')),
          ),
        );
      } else {
        var rows = [];
        if (error !== '') {
          rows.push(h('div', { className: 'mcpmp-note mcpmp-note-error', key: 'error' }, error));
        }
        if (status === 'loading' && data === null) {
          rows.push(h('div', { className: 'mcpmp-note', key: 'loading' }, t('ctxLoading')));
        } else if (servers.length === 0) {
          rows.push(h('div', { className: 'mcpmp-note', key: 'empty' }, t('ctxEmpty')));
        } else {
          for (var j = 0; j < servers.length; j += 1) rows.push(renderServer(servers[j]));
        }
        body = h('div', { className: 'mcpmp-panel-body' }, rows);
      }

      return h(
        'div',
        { className: 'mcpmp-panel' },
        h('div', { className: 'mcpmp-panel-head' }, h('div', null, t('ctxHint'))),
        h(
          'div',
          { className: 'mcpmp-panel-toolbar' },
          h(
            'span',
            { className: 'mcpmp-panel-ratio' },
            (dirty ? t('ctxUnsaved') + ' - ' : '') +
              t('ctxRatio', { enabled: enabledCount, total: totalCount }),
          ),
          h(
            'div',
            { className: 'mcpmp-panel-actions' },
            h(
              'button',
              {
                className: 'mcpmp-link',
                type: 'button',
                disabled: (!dirty && !hasOverrides) || saving,
                title: t('ctxApplyDefaultsHint'),
                onClick: applyDefaults,
              },
              t('ctxApplyDefaults'),
            ),
            h(
              'button',
              {
                className: 'mcpmp-link',
                type: 'button',
                disabled: allEnabled || saving,
                onClick: enableAll,
              },
              t('ctxEnableAll'),
            ),
            h(
              'button',
              {
                className: 'mcpmp-btn mcpmp-btn-sm mcpmp-btn-primary',
                type: 'button',
                disabled: !dirty || saving,
                onClick: save,
              },
              saving ? t('ctxSaving') : t('ctxSave'),
            ),
          ),
        ),
        body,
      );
    }

    function ServerCard(props) {
      var t = props.t;
      var server = props.server;
      var busy = props.busy;
      var expanded = props.expanded;
      var [detailTool, setDetailTool] = useState(null);
      var [detailServer, setDetailServer] = useState(false);
      useEffect(
        function () {
          setDetailTool(null);
          setDetailServer(false);
        },
        [server.id],
      );
      var live = server.live || {};
      var phase = live.phase || 'pending';
      var connection =
        live.connection !== null && typeof live.connection === 'object' ? live.connection : null;
      var connectionState =
        connection !== null && typeof connection.state === 'string' ? connection.state : '';
      // The bridge's own state is the truthful badge once it exists: the loader
      // phase only proves the plugin mounted, and a crashed MCP handshake leaves
      // that phase active forever. Lifecycle states still win — a disabled or
      // failed entry has no live bridge to report.
      var CONNECTION_LABEL = {
        connected: 'phaseActive',
        connecting: 'phaseLoading',
        reconnecting: 'phaseReconnecting',
        failed: 'phaseFailed',
        closed: 'phaseClosed',
        'waiting-credentials': 'phaseCredentials',
        'waiting-authorization': 'phaseAuthorization',
        unknown: 'phaseUnverified',
      };
      var CONNECTION_DOT = {
        connected: 'active',
        connecting: 'loading',
        reconnecting: 'loading',
        failed: 'failed',
        closed: 'failed',
        'waiting-credentials': 'pending',
        'waiting-authorization': 'pending',
        unknown: 'pending',
      };
      var REASON_LABEL = {
        'gave-up': t('reasonGaveUp'),
        'reconnect-disabled': t('reasonReconnectDisabled'),
        'unclosed-generation': t('reasonUnclosed'),
        missing: t('reasonAuthMissing'),
        expired: t('reasonAuthExpired'),
        binding: t('reasonAuthBinding'),
        rejected: t('reasonAuthRejected'),
        scope: t('reasonAuthScope'),
      };
      var phaseLabel;
      var dotPhase = phase;
      if (phase === 'active' && connectionState !== '') {
        phaseLabel =
          CONNECTION_LABEL[connectionState] !== undefined
            ? t(CONNECTION_LABEL[connectionState])
            : connectionState;
        dotPhase = CONNECTION_DOT[connectionState] || 'pending';
      } else {
        phaseLabel =
          {
            active: t('phaseActive'),
            loading: t('phaseLoading'),
            pending: t('phasePending'),
            failed: t('phaseFailed'),
            disabled: t('phaseDisabled'),
            unloading: t('phaseUnloading'),
          }[phase] || phase;
      }
      var statusTitle = '';
      if (connection !== null) {
        var reason =
          typeof connection.reason === 'string'
            ? REASON_LABEL[connection.reason] || connection.reason
            : '';
        statusTitle = [reason, connection.cleanupError, connection.lastError]
          .filter(function (part) {
            return typeof part === 'string' && part !== '';
          })
          .join(' · ');
        if (
          statusTitle === '' &&
          connection.state === 'reconnecting' &&
          typeof connection.attempt === 'number'
        ) {
          statusTitle = t('reconnectDetail', {
            attempt: connection.attempt,
            max: typeof connection.maxAttempts === 'number' ? connection.maxAttempts : '?',
          });
        }
      }
      // A green tick next to "Failed" is the contradiction this row used to
      // show. Keep the enabled mark only while the connection is not known to be
      // down; the switch itself still reports the configured on/off state.
      var connectionDown =
        connectionState === 'failed' ||
        connectionState === 'closed' ||
        connectionState === 'unknown';
      var showEnabledTick = server.enabled && phase !== 'failed' && !connectionDown;
      var tools = Array.isArray(live.tools) ? live.tools : [];
      var serverDescription =
        typeof server.fullDescription === 'string' ? server.fullDescription : '';
      var serverCompactedRaw =
        typeof server.compactedDescription === 'string' ? server.compactedDescription : '';
      var serverHasCompaction = serverCompactedRaw !== '';
      var serverCompactedDescription = compactionDisplayText(serverCompactedRaw);
      var serverShownDescription = serverHasCompaction
        ? serverCompactedDescription
        : serverDescription;
      var allToolsOn =
        tools.length > 0 &&
        tools.every(function (tool) {
          return tool.defaultOff !== true;
        });
      var enabledTools =
        server.enabled === false
          ? 0
          : tools.filter(function (tool) {
              return tool.defaultOff !== true;
            }).length;
      // Only non-user rows wear this tag now; a user row's origin is the
      // "config file" text this row used to spend a chip on.
      var sourceLabel =
        server.source === 'builtin' ? t('sourceBuiltin') : t('sourceBundle');
      var boundPaths =
        server.binding && Array.isArray(server.binding.paths) ? server.binding.paths : [];
      var disabledPaths =
        server.binding && Array.isArray(server.binding.disabledPaths)
          ? server.binding.disabledPaths
          : [];
      // No badge means "all projects": that is the default, so saying it on
      // every unbound row is noise. Only an actual scope override earns a chip.
      var bindingLabel = null;
      if (boundPaths.length > 0 && disabledPaths.length > 0) {
        bindingLabel = t('bindScopeMixed', {
          tools: tools.length,
          on: boundPaths.length,
          off: disabledPaths.length,
        });
      } else if (boundPaths.length > 0) {
        bindingLabel = t('bindScopeEnable', {
          tools: tools.length,
          projects: boundPaths.length,
        });
      } else if (disabledPaths.length > 0) {
        bindingLabel = t('bindScopeDisable', {
          tools: tools.length,
          projects: disabledPaths.length,
        });
      }
      var bindingTitle;
      if (boundPaths.length === 0 && disabledPaths.length === 0) {
        bindingTitle = t('bindScopeAll');
      } else {
        var parts = [];
        if (boundPaths.length > 0) {
          parts.push(t('bindEnableList') + ':\n' + boundPaths.join('\n'));
        }
        if (disabledPaths.length > 0) {
          parts.push(t('bindDisableList') + ':\n' + disabledPaths.join('\n'));
        }
        bindingTitle = parts.join('\n\n');
      }

      /**
       * One row action: an icon-only button whose label lives in `title` and
       * `aria-label`, plus a CSS tooltip of its own.
       *
       * `title` alone would be the accessible name AND the tooltip, but the
       * native tooltip waits about a second and is invisible in screenshots, so
       * the stylesheet paints one from `data-tip` on hover/focus. `title` is
       * kept as the fallback for touch and for anything that ignores CSS, and
       * `aria-label` is the accessible name — a button holding only an <svg>
       * would otherwise announce as nothing.
       */
      function actionButton(spec) {
        var label = t(spec.labelKey);
        return h(
          'button',
          {
            key: spec.key,
            type: 'button',
            className: 'mcpmp-btn mcpmp-btn-sm mcpmp-icon' +
              (spec.danger === true ? ' mcpmp-btn-danger' : '') +
              (spec.active === true ? ' mcpmp-btn-bound' : ''),
            disabled: busy,
            onClick: spec.onClick,
            title: label,
            'aria-label': label,
            'data-tip': label,
          },
          h(Icon, { path: spec.path, size: 14 }),
        );
      }

      var actions = [];
      if (server.editable) {
        actions.push(
          actionButton({ key: 'edit', labelKey: 'edit', path: ICON_PATH.edit, onClick: props.onEdit }),
        );
      }
      if (live.mounted) {
        actions.push(
          actionButton({ key: 'restart', labelKey: 'restart', path: ICON_PATH.refresh, onClick: props.onRestart }),
        );
      }
      if (server.removable) {
        actions.push(
          actionButton({
            key: 'remove',
            labelKey: 'remove',
            path: ICON_PATH.trash,
            onClick: props.onRemove,
            danger: true,
          }),
        );
      }

      // Binding is offered for every row that carries a serverName, including
      // bundle-provided ones: the binding table is this plugin's own data, so it
      // can scope a server the user must not edit or delete.
      if (server.serverName) {
        actions.push(
          actionButton({
            key: 'bind',
            labelKey: 'bindTitle',
            path: ICON_PATH.bind,
            onClick: props.onBind,
            active: boundPaths.length > 0,
          }),
        );
      }

      return h(
        'div',
        { className: 'mcpmp-card' },
        h(
          'div',
          { className: 'mcpmp-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'mcpmp-caret',
              'aria-expanded': expanded,
              'aria-label': expanded ? t('collapse') : t('expand'),
              onClick: props.onExpand,
              style: { transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)' },
            },
            h(Icon, { path: ICON_PATH.chevron, size: 13 }),
          ),
          h(
            'div',
            { className: 'mcpmp-avatar', style: { background: avatarColor(server.serverName) } },
            avatarLetter(server.serverName),
          ),
          h(
            'div',
            { className: 'mcpmp-grow' },
            h(
              'div',
              { className: 'mcpmp-name' },
              h('span', { title: server.serverName }, server.displayName || server.serverName),
              showEnabledTick ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, '✓') : null,
            ),
            h(
              'div',
              { className: 'mcpmp-meta' },
              h('span', {
                className: 'mcpmp-dot mcpmp-dot-' + dotPhase,
                title: statusTitle || undefined,
              }),
              h('span', { title: statusTitle || undefined }, phaseLabel),
              h(
                'span',
                {
                  className: 'mcpmp-tag',
                  title:
                    connectionState === 'connected' && tools.length === 0
                      ? t('noToolsConnected')
                      : undefined,
                },
                t('toolCount', { enabled: enabledTools, total: tools.length }),
              ),
              // The binding state sits where the source tag used to be. A
              // user-managed server is the overwhelmingly common row, so its
              // "config file" label was noise that pushed the useful state onto
              // a second line; where the row came from still matters for the
              // rows that are not the user's own, so those keep their tag.
              bindingLabel
                ? h(
                    'span',
                    {
                      className: 'mcpmp-tag mcpmp-tag-bound',
                      title: bindingTitle,
                    },
                    bindingLabel,
                  )
                : null,
              server.source === 'user'
                ? null
                : h('span', { className: 'mcpmp-tag' }, sourceLabel),
            ),
          ),
          actions.length > 0 ? h('div', { className: 'mcpmp-row-actions' }, actions) : null,
          h(Switch, {
            checked: server.enabled,
            disabled: busy || server.id === '',
            label: server.serverName,
            onChange: props.onToggle,
          }),
        ),
        expanded
          ? h(
              'div',
              { className: 'mcpmp-tools' },
              serverDescription !== ''
                ? detailServer
                  ? h(
                      'div',
                      { className: 'mcpmp-tool-detail' },
                      h(
                        'div',
                        { className: 'mcpmp-tool-detail-head' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'mcpmp-tool-detail-name',
                            title: server.serverName,
                            onClick: function () {
                              setDetailServer(false);
                            },
                          },
                          server.serverName,
                        ),
                        h('span', { className: 'mcpmp-tag' }, t('serverDescription')),
                      ),
                      h(
                        'div',
                        { className: 'mcpmp-tool-detail-section' },
                        h('div', { className: 'mcpmp-tool-detail-label' }, t('fullDescription')),
                        h('p', { className: 'mcpmp-tool-detail-text' }, serverDescription),
                      ),
                      h(
                        'div',
                        { className: 'mcpmp-tool-detail-section' },
                        h(
                          'div',
                          { className: 'mcpmp-tool-detail-title' },
                          h(
                            'div',
                            { className: 'mcpmp-tool-detail-label' },
                            t('compactedDescription'),
                          ),
                          h(
                            'div',
                            { className: 'mcpmp-tool-detail-actions' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'mcpmp-btn mcpmp-btn-sm',
                                disabled:
                                  props.readOnly === true ||
                                  props.compactionBusy === true ||
                                  busy,
                                onClick: function () {
                                  if (typeof props.onCompactServer === 'function') {
                                    props.onCompactServer(server);
                                  }
                                },
                              },
                              t('regenerateCompaction'),
                            ),
                            serverHasCompaction
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'mcpmp-btn mcpmp-btn-sm mcpmp-btn-danger',
                                    disabled:
                                      props.readOnly === true ||
                                      props.compactionBusy === true ||
                                      busy,
                                    onClick: function () {
                                      if (typeof props.onDeleteServerCompaction === 'function') {
                                        props.onDeleteServerCompaction(server);
                                      }
                                    },
                                  },
                                  t('removeCompaction'),
                                )
                              : null,
                          ),
                        ),
                        h(
                          'p',
                          { className: 'mcpmp-tool-detail-text' },
                          serverHasCompaction
                            ? serverCompactedDescription
                            : t('compactionNotAvailable'),
                        ),
                        serverHasCompaction
                          ? h(
                              'span',
                              { className: 'mcpmp-tag', style: { alignSelf: 'flex-start' } },
                              t('compactionSaving', {
                                percent: compactionSavingPercent(
                                  serverDescription,
                                  serverCompactedDescription,
                                ),
                              }),
                            )
                          : null,
                      ),
                      h(
                        'div',
                        { className: 'mcpmp-tool-detail-section' },
                        h('div', { className: 'mcpmp-tool-detail-label' }, t('descriptionDiff')),
                        serverHasCompaction
                          ? h(
                              'div',
                              { className: 'mcpmp-tool-detail-diff' },
                              descriptionDiffSegments(
                                serverDescription,
                                serverCompactedDescription,
                              ).map(function (segment, index) {
                                if (segment.type === 'same') {
                                  return h('span', { key: index }, segment.text + ' ');
                                }
                                return h(
                                  'span',
                                  {
                                    key: index,
                                    className:
                                      segment.type === 'del' ? 'mcpmp-diff-del' : 'mcpmp-diff-ins',
                                  },
                                  segment.text + ' ',
                                );
                              }),
                            )
                          : h(
                              'p',
                              { className: 'mcpmp-tool-detail-text' },
                              t('compactionNotAvailable'),
                            ),
                      ),
                    )
                  : h(
                      'div',
                      { className: 'mcpmp-server-desc' },
                      h('span', { className: 'mcpmp-tool-detail-label' }, t('serverDescription')),
                      h(
                        'p',
                        {
                          className: 'mcpmp-tool-click',
                          title: serverShownDescription,
                          role: 'button',
                          tabIndex: 0,
                          onClick: function () {
                            setDetailServer(true);
                          },
                          onKeyDown: function (event) {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              setDetailServer(true);
                            }
                          },
                        },
                        serverShownDescription,
                      ),
                    )
                : null,
              h(
                'div',
                { className: 'mcpmp-tools-head' },
                h('div', { className: 'mcpmp-tools-hint' }, t('toolDefaultsHint')),
                tools.length > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'mcpmp-btn mcpmp-btn-sm',
                        disabled: busy,
                        'aria-label': t('toggleAllLabel', { name: server.serverName }),
                        onClick: function () {
                          props.onToggleAll(!allToolsOn);
                        },
                      },
                      t('toggleAll'),
                    )
                  : null,
              ),
              tools.length === 0
                ? h(
                    'div',
                    { className: 'mcpmp-tools-empty' },
                    // Once the handshake is confirmed the old "may be
                    // disconnected" hint is misleading, and so is the warning
                    // tone: say plainly that the server exposes nothing.
                    connectionState === 'connected'
                      ? t('noToolsConnected')
                      : t('noTools'),
                  )
                : tools.map(function (tool) {
                    var toolKey = tool.fullName || tool.name;
                    var fullDescription = tool.fullDescription || tool.description || '';
                    var rawCompactedDescription = tool.compactedDescription || '';
                    var compactedDescription = compactionDisplayText(rawCompactedDescription);
                    var hasCompaction = rawCompactedDescription !== '';
                    var shownDescription = hasCompaction ? compactedDescription : tool.description || '';
                    var toggle = h(Switch, {
                      checked: tool.defaultOff !== true,
                      disabled: busy,
                      label: t('toolDefaultToggle', { name: tool.name || tool.fullName }),
                      onChange: function () {
                        props.onToolDefault(tool, tool.defaultOff === true);
                      },
                    });
                    if (detailTool === toolKey) {
                      return h(
                        'div',
                        { className: 'mcpmp-tool-detail', key: toolKey },
                        h(
                          'div',
                          { className: 'mcpmp-tool-detail-head' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'mcpmp-tool-detail-name',
                              title: tool.fullName,
                              onClick: function () {
                                setDetailTool(null);
                              },
                            },
                            tool.name,
                          ),
                          toggle,
                        ),
                        h(
                          'div',
                          { className: 'mcpmp-tool-detail-section' },
                          h('div', { className: 'mcpmp-tool-detail-label' }, t('fullDescription')),
                          h('p', { className: 'mcpmp-tool-detail-text' }, fullDescription),
                        ),
                        h(
                          'div',
                          { className: 'mcpmp-tool-detail-section' },
                          h(
                            'div',
                            { className: 'mcpmp-tool-detail-title' },
                            h('div', { className: 'mcpmp-tool-detail-label' }, t('compactedDescription')),
                            h(
                              'div',
                              { className: 'mcpmp-tool-detail-actions' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'mcpmp-btn mcpmp-btn-sm',
                                  disabled:
                                    props.readOnly === true || props.compactionBusy === true || busy,
                                  onClick: function () {
                                    if (typeof props.onCompactTool === 'function') {
                                      props.onCompactTool(tool);
                                    }
                                  },
                                },
                                t('regenerateCompaction'),
                              ),
                              hasCompaction
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'mcpmp-btn mcpmp-btn-sm mcpmp-btn-danger',
                                      disabled:
                                        props.readOnly === true || props.compactionBusy === true || busy,
                                      onClick: function () {
                                        if (typeof props.onDeleteToolCompaction === 'function') {
                                          props.onDeleteToolCompaction(tool);
                                        }
                                      },
                                    },
                                    t('removeCompaction'),
                                  )
                                : null,
                            ),
                          ),
                          h(
                            'p',
                            { className: 'mcpmp-tool-detail-text' },
                            hasCompaction ? compactedDescription : t('compactionNotAvailable'),
                          ),
                          hasCompaction
                            ? h(
                                'span',
                                { className: 'mcpmp-tag', style: { alignSelf: 'flex-start' } },
                                t('compactionSaving', {
                                  percent: compactionSavingPercent(fullDescription, compactedDescription),
                                }),
                              )
                            : null,
                        ),
                      );
                    }
                    return h(
                      'div',
                      { className: 'mcpmp-tool', key: toolKey },
                      h(
                        'code',
                        {
                          className: 'mcpmp-tool-click',
                          title: tool.fullName,
                          role: 'button',
                          tabIndex: 0,
                          onClick: function () {
                            setDetailTool(toolKey);
                          },
                          onKeyDown: function (event) {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              setDetailTool(toolKey);
                            }
                          },
                        },
                        tool.name,
                      ),
                      h(
                        'p',
                        {
                          className: 'mcpmp-tool-click',
                          title: shownDescription,
                          role: 'button',
                          tabIndex: 0,
                          onClick: function () {
                            setDetailTool(toolKey);
                          },
                          onKeyDown: function (event) {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              setDetailTool(toolKey);
                            }
                          },
                        },
                        shownDescription,
                      ),
                      toggle,
                    );
                  }),
            )
          : null,
      );
    }

    /**
     * A two-option segmented control.
     *
     * Used for the edit dialog's mode switch. It is a radiogroup rather than
     * two buttons so the current mode is announced correctly, and so arrow keys
     * work the way a keyboard user expects.
     */
    /**
     * The clipboard formats this box accepts, grouped by the container key a
     * user actually sees in their other tool's file. Kept in step with the
     * parser in `lib/import.js`; `test/client.test.mjs` asserts they agree.
     */
    var FORMAT_ROWS = [
      {
        tools: 'Claude Code · Cursor · Windsurf · Qoder · Cherry Studio · CodeBuddy · TRAE · ZCode',
        key: 'mcpServers',
        note: null,
      },
      { tools: 'DeepSeek Harness', key: 'mcpServers', note: null },
      { tools: 'VS Code', key: 'servers', note: null },
      { tools: 'Codex', key: 'mcp_servers', note: 'TOML' },
      { tools: 'OpenCode', key: 'mcp', note: 'type: local / remote' },
      { tools: 'Continue', key: 'mcpServers', note: 'array' },
      { tools: 'Pi', key: 'mcpServers', note: 'settings ignored' },
    ];

    /**
     * A two-option segmented switch with a sliding indicator.
     *
     * Used for the edit dialog's mode switch. It is a radiogroup rather than
     * two buttons so the current mode is announced correctly and arrow keys
     * work as a keyboard user expects; the sliding pill is a separate element
     * (not a background on the active button) so it can animate between the two
     * without either option changing size.
     */
    function Segmented(props) {
      var index = props.options.findIndex(function (option) {
        return option.value === props.value;
      });
      if (index < 0) index = 0;
      return h(
        'div',
        {
          className: 'mcpmp-seg',
          role: 'radiogroup',
          'aria-label': props.label,
          'data-index': String(index),
          'data-count': String(props.options.length),
        },
        h('span', { className: 'mcpmp-seg-pill', 'aria-hidden': 'true' }),
        props.options.map(function (option) {
          var active = option.value === props.value;
          return h(
            'button',
            {
              key: option.value,
              type: 'button',
              role: 'radio',
              'aria-checked': active,
              tabIndex: active ? 0 : -1,
              className: 'mcpmp-seg-btn' + (active ? ' mcpmp-seg-on' : ''),
              onClick: function () {
                props.onChange(option.value);
              },
              // Arrow keys move between the two options, as a radiogroup does.
              onKeyDown: function (event) {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                var step = event.key === 'ArrowRight' ? 1 : -1;
                var next = (index + step + props.options.length) % props.options.length;
                props.onChange(props.options[next].value);
              },
            },
            option.icon === undefined ? null : h(Icon, { path: option.icon, size: 13 }),
            h('span', null, option.label),
          );
        }),
      );
    }

    /** A modal shell with a title, a body and a footer. */
    function Modal(props) {
      var onClose = props.onClose;
      useEffect(
        function () {
          function onKey(event) {
            if (event.key === 'Escape') onClose();
          }
          document.addEventListener('keydown', onKey);
          return function () {
            document.removeEventListener('keydown', onKey);
          };
        },
        [onClose],
      );
      return h(
        'div',
        {
          className: 'mcpmp-overlay',
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) onClose();
          },
        },
        h(
          'div',
          { className: 'mcpmp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
          h(
            'div',
            { className: 'mcpmp-modal-head' },
            h('h3', null, props.title),
            // Optional control between the title and the close button (the
            // edit dialog puts its form/JSON switch here).
            props.headerExtra !== undefined ? props.headerExtra : null,
            h(
              'button',
              {
                type: 'button',
                className: 'mcpmp-btn mcpmp-btn-sm mcpmp-icon',
                onClick: onClose,
                'aria-label': props.closeLabel,
              },
              h(Icon, { path: ICON_PATH.close, size: 13 }),
            ),
          ),
          h('div', { className: 'mcpmp-modal-body' }, props.children),
          h('div', { className: 'mcpmp-modal-foot' }, props.footer),
        ),
      );
    }

    /**
     * Which tools' configurations this box accepts, and the one thing a user
     * needs to know about each: the container key differs, so a paste that
     * "looks wrong" usually is not.
     *
     * Rendered as a compact grid rather than a paragraph because the useful
     * information is per-tool, and a wall of names is what makes people give up
     * and hand-edit the JSON instead.
     */
    function FormatHint(props) {
      var t = props.t;
      return h(
        'details',
        { className: 'mcpmp-formats' },
        h(
          'summary',
          null,
          h(Icon, { path: ICON_PATH.chevron, size: 12 }),
          t('formatsSummary'),
        ),
        h(
          'div',
          { className: 'mcpmp-formats-grid' },
          FORMAT_ROWS.map(function (row) {
            return h(
              'div',
              { className: 'mcpmp-format', key: row.tools },
              h('span', { className: 'mcpmp-format-tools' }, row.tools),
              h('code', null, row.key),
              row.note === null ? null : h('em', null, row.note),
            );
          }),
        ),
        h('p', { className: 'mcpmp-formats-foot' }, t('formatsFooter')),
      );
    }

    /** The paste-a-configuration dialog. */
    /**
     * The raw-JSON dialog, used both to add servers and to edit one.
     *
     * Editing passes `server`, which seeds the box with that server's own
     * configuration and makes the submit an in-place update: the row keeps its
     * id and its overrides, and renaming inside the JSON renames the row rather
     * than leaving a stray copy behind.
     */
    function ManualConfigDialog(props) {
      var t = props.t;
      var editing = props.server !== null && props.server !== undefined;
      var [text, setText] = useState(function () {
        return editing ? serverToJson(props.server) : '';
      });
      var [error, setError] = useState(null);
      var [busy, setBusy] = useState(false);

      function submit() {
        if (busy) return;
        if (text.trim() === '') {
          setError(t('manualHint'));
          return;
        }
        setBusy(true);
        setError(null);
        api('import', {
          json: text,
          originalName: editing ? props.server.serverName : undefined,
        })
          .then(function (result) {
            setBusy(false);
            props.onDone(result);
          })
          .catch(function (failure) {
            setBusy(false);
            setError(String((failure && failure.message) || failure));
          });
      }

      return h(
        Modal,
        {
          title: editing ? t('editJsonTitle') : t('manualTitle'),
          closeLabel: t('close'),
          onClose: props.onClose,
          // The mirror of the form dialog's switch, so the two modes are
          // reachable from each other rather than one-way.
          headerExtra: editing
            ? h(Segmented, {
                label: t('modeLabel'),
                value: 'json',
                options: [
                  { value: 'form', label: t('modeForm'), icon: ICON_PATH.form },
                  { value: 'json', label: t('modeJson'), icon: ICON_PATH.code },
                ],
                onChange: function (mode) {
                  if (mode === 'form') props.onSwitchToForm();
                },
              })
            : undefined,
          footer: h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                gap: 12,
              },
            },
            h('span', { className: 'mcpmp-note-warn', style: { fontSize: 12 } }, '⚠ ' + t('manualWarn')),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('button', { type: 'button', className: 'mcpmp-btn', onClick: props.onClose }, t('cancel')),
              h(
                'button',
                { type: 'button', className: 'mcpmp-btn mcpmp-btn-primary', disabled: busy, onClick: submit },
                busy ? t('saving') : t('confirm'),
              ),
            ),
          ),
        },
        h('p', null, editing ? t('editJsonHint') : t('manualHint')),
        h(FormatHint, { t: t }),
        h('textarea', {
          className: 'mcpmp-textarea',
          rows: 12,
          spellCheck: false,
          'aria-label': editing ? t('editJsonTitle') : t('manualTitle'),
          value: text,
          placeholder: t('manualPlaceholder'),
          onChange: function (event) {
            setText(event.target.value);
          },
        }),
        error !== null ? h('div', { className: 'mcpmp-note mcpmp-note-error' }, error) : null,
      );
    }

    /**
     * The project-binding editor for one server.
     *
     * Paths are typed one per line rather than chosen from a directory picker:
     * a browser file picker cannot hand back an absolute path, and the directory
     * a user wants to bind is usually not one they can reach from a picker
     * anyway. The host validates every line and refuses the whole write when one
     * is relative, so a typo cannot half-apply.
     */
    function BindingDialog(props) {
      var t = props.t;
      var server = props.server;
      var existingEnable =
        server.binding && Array.isArray(server.binding.paths) ? server.binding.paths : [];
      var existingDisable =
        server.binding && Array.isArray(server.binding.disabledPaths)
          ? server.binding.disabledPaths
          : [];
      var [enableText, setEnableText] = useState(function () {
        return existingEnable.join('\n');
      });
      var [disableText, setDisableText] = useState(function () {
        return existingDisable.join('\n');
      });
      var [error, setError] = useState(null);
      var [busy, setBusy] = useState(false);

      function lines(text) {
        return text
          .split('\n')
          .map(function (line) {
            return line.trim();
          })
          .filter(function (line) {
            return line !== '';
          });
      }

      function submit() {
        if (busy) return;
        setBusy(true);
        setError(null);
        api('bind', {
          serverName: server.serverName,
          paths: lines(enableText),
          disabledPaths: lines(disableText),
        })
          .then(function (result) {
            setBusy(false);
            props.onDone(result);
          })
          .catch(function (failure) {
            setBusy(false);
            setError(String((failure && failure.message) || failure));
          });
      }

      return h(
        Modal,
        {
          title: t('bindTitle') + ' · ' + server.serverName,
          closeLabel: t('close'),
          onClose: props.onClose,
          footer: h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                gap: 12,
              },
            },
            h('span', { className: 'mcpmp-note', style: { fontSize: 11, padding: '5px 8px' } }, t('bindNote')),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('button', { type: 'button', className: 'mcpmp-btn', onClick: props.onClose }, t('cancel')),
              h(
                'button',
                { type: 'button', className: 'mcpmp-btn mcpmp-btn-primary', disabled: busy, onClick: submit },
                busy ? t('saving') : t('confirm'),
              ),
            ),
          ),
        },
        h('p', null, t('bindHint')),
        h(
          'div',
          { className: 'mcpmp-field' },
          h('label', { htmlFor: 'mcpmp-bind-enable' }, t('bindEnableLabel')),
          h('textarea', {
            id: 'mcpmp-bind-enable',
            className: 'mcpmp-textarea',
            rows: 5,
            spellCheck: false,
            value: enableText,
            placeholder: 'D:\\work\\my-project\n~/work/project-*',
            onChange: function (event) {
              setEnableText(event.target.value);
            },
          }),
          h('small', null, t('bindEnableHint') + ' ' + t('bindLoadHint')),
        ),
        h(
          'div',
          { className: 'mcpmp-field' },
          h('label', { htmlFor: 'mcpmp-bind-disable' }, t('bindDisableLabel')),
          h('textarea', {
            id: 'mcpmp-bind-disable',
            className: 'mcpmp-textarea',
            rows: 5,
            spellCheck: false,
            value: disableText,
            placeholder: 'D:\\work\\legacy\n~/work/archive',
            onChange: function (event) {
              setDisableText(event.target.value);
            },
          }),
          h('small', null, t('bindDisableHint') + ' ' + t('bindLoadHint')),
        ),
        error !== null ? h('div', { className: 'mcpmp-note mcpmp-note-error' }, error) : null,
      );
    }

    /** The add/edit form for one server. */
    function ServerFormDialog(props) {
      var t = props.t;
      var editing = props.server !== null && props.server !== undefined;
      var server = props.server || {};
      var [form, setForm] = useState(function () {
        return {
          serverName: server.serverName || '',
          transport: server.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
          command: server.command || '',
          args: (server.args || []).join('\n'),
          env: mapToLines(server.env),
          cwd: server.cwd || '',
          url: server.url || '',
          headers: mapToLines(server.headers),
        };
      });
      var [error, setError] = useState(null);
      var [busy, setBusy] = useState(false);

      function field(key) {
        return function (event) {
          var value = event.target.value;
          setForm(function (previous) {
            var next = Object.assign({}, previous);
            next[key] = value;
            return next;
          });
        };
      }

      function submit() {
        if (busy) return;
        setBusy(true);
        setError(null);
        var http = form.transport === 'streamable-http';
        // `originalName` is sent only for an edit: it is what distinguishes
        // updating an existing row from creating one, and an accidental value
        // on a create would be rejected as an unknown server.
        api('save', {
          serverName: form.serverName,
          originalName: editing ? server.serverName : undefined,
          transport: form.transport,
          command: http ? '' : form.command,
          args: http ? [] : linesToArray(form.args),
          env: http ? {} : linesToMap(form.env),
          cwd: http ? '' : form.cwd,
          url: http ? form.url : '',
          headers: http ? linesToMap(form.headers) : {},
        })
          .then(function (result) {
            setBusy(false);
            props.onDone(result);
          })
          .catch(function (failure) {
            setBusy(false);
            setError(String((failure && failure.message) || failure));
          });
      }

      function textField(key, label, hint, extra) {
        return h(
          'div',
          { className: 'mcpmp-field' },
          h('label', null, label),
          h(
            'input',
            Object.assign(
              {
                className: 'mcpmp-input',
                value: form[key],
                onChange: field(key),
                spellCheck: false,
                'aria-label': label,
              },
              extra || {},
            ),
          ),
          hint ? h('small', null, hint) : null,
        );
      }

      function areaField(key, label, hint) {
        return h(
          'div',
          { className: 'mcpmp-field' },
          h('label', null, label),
          h('textarea', {
            className: 'mcpmp-textarea',
            rows: 4,
            spellCheck: false,
            'aria-label': label,
            value: form[key],
            onChange: field(key),
          }),
          hint ? h('small', null, hint) : null,
        );
      }

      var http = form.transport === 'streamable-http';
      return h(
        Modal,
        {
          title: editing ? t('editTitle') : t('addTitle'),
          closeLabel: t('close'),
          onClose: props.onClose,
          // Only an existing server can be reopened as JSON: the JSON editor
          // updates one named row, so it needs a row to name.
          headerExtra: editing
            ? h(Segmented, {
                label: t('modeLabel'),
                value: 'form',
                options: [
                  { value: 'form', label: t('modeForm'), icon: ICON_PATH.form },
                  { value: 'json', label: t('modeJson'), icon: ICON_PATH.code },
                ],
                onChange: function (mode) {
                  if (mode === 'json') props.onSwitchToJson();
                },
              })
            : undefined,
          footer: h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, width: '100%' } },
            h('button', { type: 'button', className: 'mcpmp-btn', onClick: props.onClose }, t('cancel')),
            h(
              'button',
              { type: 'button', className: 'mcpmp-btn mcpmp-btn-primary', disabled: busy, onClick: submit },
              busy ? t('saving') : t('confirm'),
            ),
          ),
        },
        h(
          'div',
          { className: 'mcpmp-field' },
          h('label', null, t('name')),
          h('input', {
            className: 'mcpmp-input',
            value: form.serverName,
            spellCheck: false,
            disabled: editing,
            'aria-label': t('name'),
            onChange: field('serverName'),
            placeholder: 'my-server',
          }),
          h('small', null, t('nameHint')),
        ),
        h(
          'div',
          { className: 'mcpmp-field' },
          h('label', null, t('transport')),
          h(
            'select',
            {
              className: 'mcpmp-select',
              value: form.transport,
              'aria-label': t('transport'),
              onChange: field('transport'),
            },
            h('option', { value: 'stdio' }, t('transportStdio')),
            h('option', { value: 'streamable-http' }, t('transportHttp')),
          ),
        ),
        http
          ? h(
              react.Fragment,
              null,
              textField('url', t('url'), t('urlHint'), { placeholder: 'http://localhost:3000/mcp' }),
              areaField('headers', t('headers'), t('headersHint')),
            )
          : h(
              react.Fragment,
              null,
              textField('command', t('command'), t('commandHint'), { placeholder: 'npx' }),
              areaField('args', t('args'), t('argsHint')),
              areaField('env', t('env'), t('envHint')),
              textField('cwd', t('cwd'), t('cwdHint')),
            ),
        error !== null ? h('div', { className: 'mcpmp-note mcpmp-note-error' }, error) : null,
      );
    }

    /**
     * Language preference plumbing.
     *
     * The page supports three modes: "auto" (follow the harness locale, falling
     * back to the browser's language when the locale service is unreachable)
     * or a pinned language. The choice persists in localStorage so it survives
     * reloads. `localeRef.current` always holds the EFFECTIVE language; the
     * nav-row watcher and every API call read it.
     */
    var LANG_KEY = 'dsh-mcp-and-tools-manager:lang';
    var LANG_MODES = ['auto', 'zh', 'en'];

    /** The persisted preference, defaulting to "auto". */
    function readLangPref() {
      try {
        var stored = localStorage.getItem(LANG_KEY);
        return LANG_MODES.indexOf(stored) !== -1 ? stored : 'auto';
      } catch (error) {
        return 'auto';
      }
    }

    /** Persist a preference; a failing store only loses persistence. */
    function writeLangPref(mode) {
      try {
        localStorage.setItem(LANG_KEY, mode);
      } catch (error) {
        // ignore — the switch itself still works for this session
      }
    }

    /** The browser's own language, used when the locale service is absent. */
    function browserLocale() {
      try {
        var languages = navigator.languages || [navigator.language];
        for (var i = 0; i < languages.length; i += 1) {
          var code = typeof languages[i] === 'string' ? languages[i].slice(0, 2).toLowerCase() : '';
          if (code === 'zh') return 'zh';
          if (code === 'en') return 'en';
        }
      } catch (error) {
        // fall through
      }
      return 'zh';
    }

    var langPrefRef = { current: readLangPref() };
    /**
     * The harness locale as reported by the locale service, when reachable —
     * the resolution of "auto" prefers it over the browser guess.
     */
    var shellLocaleRef = { current: null };
    var localeRef = {
      current: langPrefRef.current === 'auto' ? browserLocale() : langPrefRef.current,
    };

    /** The settings page itself. */
    function McpManagerPage() {
      // locale drives re-renders; localeRef mirrors it for non-React readers
      // (nav-row matching, api()).
      var [locale, setLocaleState] = useState(localeRef.current);
      var t = makeT(locale);
      var [state, setState] = useState({ status: 'loading', data: null, error: null });
      var [busyId, setBusyId] = useState(null);
      var [expanded, setExpanded] = useState({});
      var [dialog, setDialog] = useState(null);
      var [notice, setNotice] = useState(null);
      var [compaction, setCompaction] = useState(null);
      var [compactionBusy, setCompactionBusy] = useState(false);
      var [compactMenu, setCompactMenu] = useState(null);
      var [compactMenuPosition, setCompactMenuPosition] = useState(null);
      var [maxConcurrentDraft, setMaxConcurrentDraft] = useState(null);
      var [minCharsDraft, setMinCharsDraft] = useState(null);
      var settleTimer = useRef(null);
      var pageRef = useRef(null);
      var compactMenuRefs = useRef({});
      var compactMenuPanelRef = useRef(null);

      // Legacy paths only — with `settings.section.icon` live the glyph is
      // registered at apply() time and the row needs no tagging. watchNavRow
      // already keeps the row flagged from registration time, so this is a
      // fallback for environments where the observer is unavailable; both are
      // no-ops once the icon seat is live.
      useEffect(function () {
        return markNavRow(pageRef.current);
      }, []);

      /** Fetch the inventory, optionally keeping the current view while it loads. */
      var load = useCallback(function (quiet) {
        if (!quiet) setState({ status: 'loading', data: null, error: null });
        return api('servers')
          .then(function (data) {
            setState({ status: 'ready', data: data, error: null });
            return data;
          })
          .catch(function (failure) {
            setState({ status: 'error', data: null, error: String((failure && failure.message) || failure) });
          });
      }, []);

      useEffect(
        function () {
          load(false);
          return function () {
            if (settleTimer.current !== null) clearTimeout(settleTimer.current);
          };
        },
        [load],
      );

      var loadCompaction = useCallback(function () {
        return api('tool-compaction')
          .then(function (next) {
            setCompaction(next);
            return next;
          })
          .catch(function () {
            return null;
          });
      }, []);

      useEffect(
        function () {
          loadCompaction();
        },
        [loadCompaction],
      );

      var serverMaxConcurrent = compaction === null ? null : compaction.maxConcurrent;
      var serverMinChars = compaction === null ? null : compaction.minChars;
      var compactionInProgress =
        compaction !== null &&
        (compaction.active === true || (typeof compaction.queued === 'number' && compaction.queued > 0));
      useEffect(
        function () {
          if (serverMaxConcurrent === null || serverMaxConcurrent === undefined) return;
          setMaxConcurrentDraft(function (previous) {
            return previous === null ? String(serverMaxConcurrent) : previous;
          });
        },
        [serverMaxConcurrent],
      );
      useEffect(
        function () {
          if (serverMinChars === null || serverMinChars === undefined) return;
          setMinCharsDraft(function (previous) {
            return previous === null ? String(serverMinChars) : previous;
          });
        },
        [serverMinChars],
      );
      useEffect(
        function () {
          if (compactionInProgress) setCompactMenu(null);
        },
        [compactionInProgress],
      );
      useEffect(
        function () {
          if (compactMenu === null) return undefined;
          function closeOnOutsideClick(event) {
            var root = compactMenuRefs.current[compactMenu];
            if (root !== null && root !== undefined && !root.contains(event.target)) {
              setCompactMenu(null);
            }
          }
          document.addEventListener('mousedown', closeOnOutsideClick);
          return function () {
            document.removeEventListener('mousedown', closeOnOutsideClick);
          };
        },
        [compactMenu],
      );
      useEffect(
        function () {
          if (compactMenu === null) {
            setCompactMenuPosition(null);
            return undefined;
          }
          function positionMenu() {
            var split = compactMenuRefs.current[compactMenu];
            var menu = compactMenuPanelRef.current;
            if (split === null || split === undefined || menu === null) return;
            var anchor = split.querySelector('.mcpmp-split-toggle') || split;
            var buttonRect = anchor.getBoundingClientRect();
            var menuRect = menu.getBoundingClientRect();
            var viewportWidth =
              document.documentElement.clientWidth || window.innerWidth || 0;
            var viewportHeight =
              document.documentElement.clientHeight || window.innerHeight || 0;
            var gap = 4;
            var margin = 8;
            var menuWidth = menuRect.width || 160;
            var menuHeight = menuRect.height || 0;
            var left = buttonRect.right - menuWidth;
            if (left < margin) left = margin;
            if (left + menuWidth > viewportWidth - margin) {
              left = Math.max(margin, viewportWidth - margin - menuWidth);
            }
            var top = buttonRect.bottom + gap;
            if (
              top + menuHeight > viewportHeight - margin &&
              buttonRect.top - gap - menuHeight >= margin
            ) {
              top = buttonRect.top - gap - menuHeight;
            }
            if (top + menuHeight > viewportHeight - margin) {
              top = Math.max(margin, viewportHeight - margin - menuHeight);
            }
            setCompactMenuPosition(function (previous) {
              var next = { left: Math.round(left), top: Math.round(top) };
              if (
                previous !== null &&
                previous.left === next.left &&
                previous.top === next.top
              ) {
                return previous;
              }
              return next;
            });
          }
          positionMenu();
          window.addEventListener('resize', positionMenu);
          window.addEventListener('scroll', positionMenu, true);
          return function () {
            window.removeEventListener('resize', positionMenu);
            window.removeEventListener('scroll', positionMenu, true);
          };
        },
        [compactMenu],
      );

      useEffect(
        function () {
          if (
            compaction === null ||
            (!compaction.active && !(compaction.queued > 0) && !compactionBusy)
          ) {
            return undefined;
          }
          var timer = setTimeout(function () {
            loadCompaction();
            load(true);
          }, 500);
          return function () {
            clearTimeout(timer);
          };
        },
        [compaction, compactionBusy, loadCompaction, load],
      );

      function runCompaction(body, successMessage) {
        setCompactionBusy(true);
        return api('tool-compaction', body)
          .then(function (next) {
            setCompaction(next);
            if (successMessage !== undefined) setNotice(successMessage);
            return next;
          })
          .catch(function (failure) {
            setNotice(String((failure && failure.message) || failure));
            return null;
          })
          .then(function (result) {
            setCompactionBusy(false);
            loadCompaction();
            load(true);
            return result;
          });
      }

      function commitMaxConcurrent() {
        if (compaction === null) return;
        var previous =
          typeof compaction.maxConcurrent === 'number' ? compaction.maxConcurrent : 4;
        var raw = maxConcurrentDraft === null ? String(previous) : String(maxConcurrentDraft);
        var value = parseInt(raw, 10);
        if (!isFinite(value) || value < 1) {
          setMaxConcurrentDraft(String(previous));
          return;
        }
        value = Math.min(16, Math.floor(value));
        setMaxConcurrentDraft(String(value));
        if (value === previous) return;
        runCompaction({ action: 'settings', maxConcurrent: value }).then(function (next) {
          if (next === null) {
            setMaxConcurrentDraft(String(previous));
          } else {
            setMaxConcurrentDraft(String(next.maxConcurrent));
          }
        });
      }

      function commitMinChars() {
        if (compaction === null) return;
        var previous =
          typeof compaction.minChars === 'number' ? compaction.minChars : 50;
        var raw = minCharsDraft === null ? String(previous) : String(minCharsDraft);
        var value = parseInt(raw, 10);
        if (!isFinite(value) || value < 0) {
          setMinCharsDraft(String(previous));
          return;
        }
        value = Math.floor(value);
        setMinCharsDraft(String(value));
        if (value === previous) return;
        runCompaction({ action: 'settings', minChars: value }).then(function (next) {
          if (next === null) {
            setMinCharsDraft(String(previous));
          } else {
            setMinCharsDraft(String(next.minChars));
          }
        });
      }

      /**
       * After a write, the loader converges on its own schedule (the profile's
       * file watcher), so poll a few times rather than reporting a tool list
       * that is still one generation stale.
       */
      function settle() {
        if (settleTimer.current !== null) clearTimeout(settleTimer.current);
        var attempts = 0;
        function tick() {
          attempts += 1;
          load(true).then(function () {
            if (attempts < 5) settleTimer.current = setTimeout(tick, 450);
            else settleTimer.current = null;
          });
        }
        settleTimer.current = setTimeout(tick, 350);
      }

      /**
       * Switch the page language. "auto" resolves to the harness locale when
       * the locale service reported one, else the browser's language. The
       * choice persists and re-renders the whole page; api() picks the change
       * up for host-side messages on the next request.
       */
      function setLang(mode) {
        writeLangPref(mode);
        langPrefRef.current = mode;
        var next =
          mode === 'auto'
            ? shellLocaleRef.current !== null
              ? shellLocaleRef.current
              : browserLocale()
            : mode;
        localeRef.current = next;
        setLocaleState(next);
      }

      /** Run one mutation, folding the returned state back into the page. */
      function run(id, promise, successMessage) {
        setBusyId(id);
        return promise
          .then(function (result) {
            setBusyId(null);
            if (result && result.state) setState({ status: 'ready', data: result.state, error: null });
            if (successMessage !== undefined) setNotice(successMessage);
            settle();
            return result;
          })
          .catch(function (failure) {
            setBusyId(null);
            setNotice(String((failure && failure.message) || failure));
            return null;
          });
      }

      var data = state.data;
      var servers = data !== null && Array.isArray(data.servers) ? data.servers : [];
      var issues = data !== null && Array.isArray(data.issues) ? data.issues : [];
      var readOnly = data !== null && data.writable === false;

      var compactionPanel = null;
      if (compaction !== null) {
        var modelRows = Array.isArray(compaction.models) ? compaction.models : [];
        var currentModelValue =
          compaction.model !== null && typeof compaction.model === 'object'
            ? String(compaction.model.provider) + '::' + String(compaction.model.model)
            : '';
        var modelOptions = [
          h('option', { key: '__default__', value: '' }, t('compactionModelDefault')),
        ];
        var progress = compaction.progress;
        var progressLabel = null;
        if (compaction.active || compaction.queued > 0) {
          if (
            compaction.active &&
            progress !== null &&
            typeof progress === 'object' &&
            progress.total > 0
          ) {
            var currentTool = Math.min(progress.total, (progress.completed || 0) + 1);
            progressLabel = t('compactionProgress', {
              current: currentTool,
              total: progress.total,
            });
          } else {
            progressLabel = compaction.active ? t('compactionRunning') : t('compactionQueued');
          }
        }
        var hasCurrentModel = currentModelValue === '';
        modelRows.forEach(function (row) {
          var value = String(row.provider) + '::' + String(row.model);
          if (value === currentModelValue) hasCurrentModel = true;
          modelOptions.push(
            h('option', { key: value, value: value }, String(row.providerName) + ' · ' + String(row.name)),
          );
        });
        if (!hasCurrentModel) {
          modelOptions.push(
            h(
              'option',
              { key: currentModelValue, value: currentModelValue },
              String(compaction.model.provider) + ' · ' + String(compaction.model.model),
            ),
          );
        }
        function renderSplitButton(key, labelKey, recompactKey) {
          var open = compactMenu === key;
          return h(
            'div',
            {
              className: 'mcpmp-split',
              key: key,
              ref: function (element) {
                if (element === null) delete compactMenuRefs.current[key];
                else compactMenuRefs.current[key] = element;
              },
            },
            h(
              'button',
              {
                type: 'button',
                className:
                  'mcpmp-btn mcpmp-btn-primary mcpmp-btn-sm mcpmp-split-main',
                disabled: compactionBusy || readOnly,
                onClick: function () {
                  setCompactMenu(null);
                  runCompaction({ action: 'compact', target: key });
                },
              },
              t(labelKey),
            ),
            h(
              'button',
              {
                type: 'button',
                className:
                  'mcpmp-btn mcpmp-btn-primary mcpmp-btn-sm mcpmp-split-toggle',
                disabled: compactionBusy || readOnly,
                title: t('moreCompactionActions'),
                'aria-label': t('moreCompactionActions'),
                'aria-haspopup': 'menu',
                'aria-expanded': open,
                onClick: function () {
                  setCompactMenu(function (current) {
                    return current === key ? null : key;
                  });
                },
              },
              h(Icon, { path: ICON_PATH.chevron, size: 12 }),
            ),
            open
              ? h(
                  'div',
                  {
                    className: 'mcpmp-split-menu',
                    role: 'menu',
                    ref: compactMenuPanelRef,
                    style:
                      compactMenuPosition === null
                        ? {
                            position: 'fixed',
                            left: 0,
                            top: 0,
                            visibility: 'hidden',
                          }
                        : {
                            position: 'fixed',
                            left: compactMenuPosition.left,
                            top: compactMenuPosition.top,
                          },
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'menuitem',
                      disabled: compactionBusy || readOnly,
                      onClick: function () {
                        setCompactMenu(null);
                        runCompaction({ action: 'compact', target: key, force: true });
                      },
                    },
                    t(recompactKey),
                  ),
                )
              : null,
          );
        }
        compactionPanel = h(
          'div',
          { className: 'mcpmp-compaction' },
          h(
            'div',
            { className: 'mcpmp-compaction-head' },
            h(
              'div',
              { className: 'mcpmp-compaction-head-left' },
              h('div', { className: 'mcpmp-compaction-title' }, t('compactionTitle')),
              h(
                'span',
                { className: 'mcpmp-compaction-total' },
                t('compactionTotalSaving', {
                  percent:
                    typeof compaction.totalSavedPercent === 'number'
                      ? compaction.totalSavedPercent
                      : 0,
                }),
              ),
            ),
            progressLabel !== null
              ? h(
                  'span',
                  { className: 'mcpmp-compaction-progress' },
                  progressLabel,
                )
              : null,
          ),
          h('p', { className: 'mcpmp-compaction-hint' }, t('compactionHint')),
          h(
            'div',
            { className: 'mcpmp-compaction-row' },
            h('label', null, t('compactionModel')),
            h(
              'select',
              {
                className: 'mcpmp-select',
                value: currentModelValue,
                disabled: compactionBusy || readOnly,
                'aria-label': t('compactionModel'),
                onChange: function (event) {
                  var value = String(event.target.value || '');
                  var model = null;
                  if (value !== '') {
                    var separator = value.indexOf('::');
                    if (separator > 0) {
                      model = {
                        provider: value.slice(0, separator),
                        model: value.slice(separator + 2),
                      };
                    }
                  }
                  runCompaction({ action: 'settings', model: model });
                },
              },
              modelOptions,
            ),
          ),
          h(
            'div',
            { className: 'mcpmp-compaction-row' },
            h('label', { title: t('compactionMaxConcurrentHint') }, t('compactionMaxConcurrent')),
            h('input', {
              type: 'number',
              className: 'mcpmp-input',
              style: { width: 84 },
              min: 1,
              max: 16,
              step: 1,
              value:
                maxConcurrentDraft !== null
                  ? maxConcurrentDraft
                  : String(
                      typeof compaction.maxConcurrent === 'number'
                        ? compaction.maxConcurrent
                        : 4,
                    ),
              disabled: compactionBusy || readOnly,
              title: t('compactionMaxConcurrentHint'),
              'aria-label': t('compactionMaxConcurrent'),
              onChange: function (event) {
                setMaxConcurrentDraft(event.target.value);
              },
              onBlur: commitMaxConcurrent,
              onKeyDown: function (event) {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              },
            }),
          ),
          h(
            'div',
            { className: 'mcpmp-compaction-row' },
            h('label', { title: t('compactionMinCharsHint') }, t('compactionMinChars')),
            h('input', {
              type: 'number',
              className: 'mcpmp-input',
              style: { width: 84 },
              min: 0,
              step: 1,
              value:
                minCharsDraft !== null
                  ? minCharsDraft
                  : String(
                      typeof compaction.minChars === 'number'
                        ? compaction.minChars
                        : 50,
                    ),
              disabled: compactionBusy || readOnly,
              title: t('compactionMinCharsHint'),
              'aria-label': t('compactionMinChars'),
              onChange: function (event) {
                setMinCharsDraft(event.target.value);
              },
              onBlur: commitMinChars,
              onKeyDown: function (event) {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              },
            }),
          ),
          h(
            'div',
            { className: 'mcpmp-compaction-row' },
            compactionInProgress
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'mcpmp-btn mcpmp-btn-stop mcpmp-btn-sm',
                    disabled: readOnly,
                    onClick: function () {
                      setCompactMenu(null);
                      runCompaction({ action: 'stop' });
                    },
                  },
                  t('stopCompaction'),
                )
              : [
                  renderSplitButton('tools', 'compactTools', 'recompactAllTools'),
                  renderSplitButton('servers', 'compactServers', 'recompactAllServers'),
                ],
            h(
              'button',
              {
                type: 'button',
                className: 'mcpmp-btn mcpmp-btn-sm',
                disabled: compactionBusy || readOnly,
                onClick: function () {
                  if (!window.confirm(t('deleteCompactionConfirm'))) return;
                  setCompactMenu(null);
                  runCompaction({ action: 'delete' }, t('compactionDeleted'));
                },
              },
              t('deleteCompaction'),
            ),
          ),
          Array.isArray(compaction.failures) && compaction.failures.length > 0
            ? h(
                'div',
                { className: 'mcpmp-compaction-failures' },
                h('div', { style: { fontWeight: 600 } }, t('compactionFailures')),
                compaction.failures.map(function (failure, index) {
                  return h(
                    'div',
                    { key: index },
                    (failure.name ? String(failure.name) + ': ' : '') +
                      (failure.code ? '[' + String(failure.code) + '] ' : '') +
                      String(failure.error || ''),
                  );
                }),
              )
            : compaction.lastError
              ? h(
                  'div',
                  { className: 'mcpmp-compaction-failures' },
                  t('compactionError', { message: compaction.lastError }),
                )
              : null,
        );
      }

      var transfer = null;
      if (state.status === 'loading') {
        transfer = h('div', { className: 'mcpmp-note' }, t('loading'));
      } else if (state.status === 'error') {
        transfer = h(
          'div',
          { className: 'mcpmp-note mcpmp-note-error' },
          t('loadFailed') + ': ' + state.error,
          ' ',
          h(
            'button',
            {
              type: 'button',
              className: 'mcpmp-btn mcpmp-btn-sm',
              onClick: function () {
                load(false);
              },
            },
            t('retry'),
          ),
        );
      } else if (servers.length === 0) {
        transfer = h(
          'div',
          { className: 'mcpmp-note' },
          h('div', null, t('empty')),
          h('div', { style: { marginTop: 2 } }, t('emptyHint')),
        );
      } else {
        transfer = h(
          'div',
          { className: 'mcpmp-list' },
          servers.map(function (server) {
            return h(ServerCard, {
              key: server.id + ':' + server.serverName,
              t: t,
              server: server,
              busy: busyId === server.id,
              expanded: expanded[server.serverName] === true,
              readOnly: readOnly,
              compactionBusy: compactionBusy,
              onCompactTool: function (tool) {
                runCompaction({ action: 'compact-item', target: 'tools', name: tool.fullName });
              },
              onDeleteToolCompaction: function (tool) {
                runCompaction({ action: 'delete-item', target: 'tools', name: tool.fullName });
              },
              onCompactServer: function (item) {
                runCompaction({ action: 'compact-item', target: 'servers', name: item.serverName });
              },
              onDeleteServerCompaction: function (item) {
                runCompaction({ action: 'delete-item', target: 'servers', name: item.serverName });
              },
              onExpand: function () {
                setExpanded(function (previous) {
                  var next = Object.assign({}, previous);
                  next[server.serverName] = !(previous[server.serverName] === true);
                  return next;
                });
              },
              onToggle: function () {
                run(server.id, api('toggle', { id: server.id, enabled: !server.enabled, source: server.source }));
              },
              onToolDefault: function (tool, enabled) {
                run(server.id, api('tool-default', { tool: tool.fullName, enabled: enabled }));
              },
              onToggleAll: function (enabled) {
                run(server.id, api('tool-default', { server: server.serverName, enabled: enabled }));
              },
              onRestart: function () {
                run(server.id, api('restart', { id: server.id }), t('restartDone', { name: server.serverName }));
              },
              onRemove: function () {
                if (!window.confirm(t('removeConfirm', { name: server.serverName }))) return;
                run(server.id, api('remove', { id: server.id }), t('removed') + ': ' + server.serverName);
              },
              onEdit: function () {
                setDialog({ kind: 'form', server: server });
              },
              onBind: function () {
                setDialog({ kind: 'bind', server: server });
              },
            });
          }),
        );
      }

      return h(
        'div',
        { className: 'mcpmp-root', ref: pageRef },
        h(
          'div',
          { className: 'mcpmp-head' },
          h('div', null, h('h2', null, t('title')), h('p', null, t('description'))),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h(
              'button',
              {
                type: 'button',
                className: 'mcpmp-btn mcpmp-btn-sm mcpmp-icon',
                title: t('refresh'),
                'aria-label': t('refresh'),
                disabled: state.status === 'loading',
                onClick: function () {
                  api('refresh', {}).then(function (next) {
                    setState({ status: 'ready', data: next, error: null });
                  });
                },
              },
              h(Icon, { path: ICON_PATH.refresh, size: 14 }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'mcpmp-btn mcpmp-btn-primary',
                disabled: readOnly,
                onClick: function () {
                  setDialog({ kind: 'manual' });
                },
              },
              h(Icon, { path: ICON_PATH.plus, size: 13 }),
              t('add'),
            ),
          ),
        ),

        readOnly
          ? h('div', { className: 'mcpmp-note mcpmp-note-warn' }, t('notWritable', { path: data.patchPath }))
          : null,

        issues.length > 0
          ? h(
              'div',
              { className: 'mcpmp-note mcpmp-note-warn' },
              h('div', { style: { fontWeight: 500, marginBottom: 4 } }, t('issues')),
              issues.map(function (issue, index) {
                return h('div', { key: index }, '• ' + issue);
              }),
            )
          : null,

        compactionPanel,

        notice !== null
          ? h(
              'div',
              {
                className: 'mcpmp-note',
                style: { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center' },
              },
              h('span', null, notice),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mcpmp-btn mcpmp-btn-sm',
                  onClick: function () {
                    setNotice(null);
                  },
                },
                t('close'),
              ),
            )
          : null,

        transfer,

        dialog !== null && dialog.kind === 'manual'
          ? h(ManualConfigDialog, {
              t: t,
              server: dialog.server,
              onClose: function () {
                setDialog(null);
              },
              onDone: function (result) {
                setDialog(null);
                setNotice(t('imported') + ': ' + (result.message || ''));
                settle();
              },
              // Switching back keeps the same server, so the form reopens
              // seeded from the row as it is on disk rather than from whatever
              // was half-typed in the JSON box.
              onSwitchToForm: dialog.server
                ? function () {
                    var server = dialog.server;
                    setDialog({ kind: 'form', server: server });
                  }
                : undefined,
            })
          : null,

        dialog !== null && dialog.kind === 'form'
          ? h(ServerFormDialog, {
              t: t,
              server: dialog.server,
              onClose: function () {
                setDialog(null);
              },
              onDone: function (result) {
                setDialog(null);
                if (result && result.state) setState({ status: 'ready', data: result.state, error: null });
                setNotice(t('saved') + ': ' + (result.serverName || ''));
                settle();
              },
              onSwitchToJson: dialog.server
                ? function () {
                    var server = dialog.server;
                    setDialog({ kind: 'manual', server: server });
                  }
                : undefined,
            })
          : null,

        // Binding never touches the loader tree, so the state the host returns
        // is already final — no `settle()` poll is needed here.
        dialog !== null && dialog.kind === 'bind'
          ? h(BindingDialog, {
              t: t,
              server: dialog.server,
              onClose: function () {
                setDialog(null);
              },
              onDone: function (result) {
                setDialog(null);
                if (result && result.state) setState({ status: 'ready', data: result.state, error: null });
                setNotice(
                  (result && result.action === 'cleared' ? t('bindUnbound') : t('bindSaved')) +
                    ': ' +
                    ((result && result.serverName) || ''),
                );
              },
            })
          : null,
      );
    }

    exports.name = 'dsh-mcp-and-tools-manager';
    // Both services must be DECLARED, not merely looked up. A declared
    // service is resolved before apply() runs and parks the plugin until its
    // provider exists; `ctx.get('slots')` with an empty inject list resolves
    // to `undefined` even while the service is live, so the page would never
    // register. `locale` is equally required: labels render through the
    // registered dictionary, and an early `ctx.get('locale')` lookup can
    // return `undefined`, leaving raw keys such as `ctxButton` on screen.
    exports.inject = ['slots', 'locale'];

    exports.apply = function apply(ctx) {
      installStyles();

      var locale = ctx.locale;
      if (locale !== undefined && typeof locale.register === 'function') {
        ctx.effect(
          function () {
            return locale.register(NS, { zh: DICT.zh, en: DICT.en });
          },
          'dsh-mcp-and-tools-manager: dictionaries',
        );
        // Track the active locale so "auto" mode follows the UI language. A
        // pinned language ignores the harness locale entirely. The snapshot is
        // `{ active, locales, revision }` — `active` is the locale id; the
        // per-locale definitions inside `locales` carry `id`, the snapshot
        // itself does not.
        try {
          var read = function () {
            var id = locale.getLocale().active === 'en' ? 'en' : 'zh';
            shellLocaleRef.current = id;
            if (langPrefRef.current === 'auto') localeRef.current = id;
          };
          read();
          ctx.effect(function () {
            return locale.subscribe(read);
          }, 'dsh-mcp-and-tools-manager: locale mirror');
        } catch (error) {
          console.warn('[dsh-mcp-and-tools-manager] locale mirror skipped:', error);
        }
      }

      // `slots` is declared in `inject`, so it is present by the time apply()
      // runs. A registration failure is reported by throwing: a settings page
      // that silently never appears is the one failure mode this plugin must
      // not have.
      var slots = ctx.slots;
      if (slots === undefined) {
        throw new Error(
          '[dsh-mcp-and-tools-manager] the slots service is unavailable, so the settings page cannot be registered',
        );
      }
      ctx.effect(function () {
        return slots.inject('settings.section', function () {
          return slots.register(
            {
              name: 'settings.section',
              id: 'mcp',
              order: 35,
              label: function () {
                return makeT(localeRef.current)('nav');
              },
            },
            McpManagerPage,
          );
        });
      }, 'dsh-mcp-and-tools-manager: settings section');

      // Preferred path: the shell's own icon seat for a settings section.
      // `id` must equal the section id registered above — the shell draws the
      // entry whose id matches the row it is rendering and falls back to its
      // generic gear when none does. This seat only exists on shells that
      // declare it, hence the stylesheet fallback below.
      try {
        ctx.effect(function () {
          return slots.inject('settings.section.icon', function () {
            iconSlotLive = true;
            // The seat took over the row: retire anything the legacy fallback
            // already tagged before its first render.
            clearNavRowFlags();
            return slots.register({ name: 'settings.section.icon', id: 'mcp' }, NavIcon);
          });
        }, 'dsh-mcp-and-tools-manager: settings nav icon');
      } catch (error) {
        // A shell without the seat parks the injection; one that rejects the
        // unknown key lands here. Either way the page must still register, so
        // the failure is reported and the fallback below takes the row.
        console.warn(
          '[dsh-mcp-and-tools-manager] settings.section.icon is unavailable, using the stylesheet glyph:',
          error,
        );
      }

      // Per-conversation tool control: a composer button that opens a native
      // right-sidebar tab. Both services are optional, so a shell without the
      // right sidebar keeps the settings page and simply omits the control.
      // `ctx.inject` parks this branch until both services exist.
      try {
        ctx.inject(['sidebarRight', 'sidebarRightTabs'], function (sidebar) {
          sidebar.effect(
            function () {
              return sidebar.sidebarRightTabs.register({
                id: NS,
                kind: 'mcp-tools',
                priority: 'extension',
                title: function () {
                  return makeT(localeRef.current)('ctxTabTitle');
                },
              });
            },
            'dsh-mcp-and-tools-manager: sidebar tools type',
          );

          sidebar.effect(
            function () {
              return sidebar.slots.inject('sidebar.right.pane.tab', function () {
                return sidebar.slots.register(
                  { name: 'sidebar.right.pane.tab', key: NS, locale: NS },
                  ConversationToolsPanel,
                );
              });
            },
            'dsh-mcp-and-tools-manager: sidebar tools body',
          );

          sidebar.effect(
            function () {
              return sidebar.slots.inject('conversation.input.left', function () {
                return sidebar.slots.register(
                  {
                    name: 'conversation.input.left',
                    id: 'mcp-tools',
                    order: 100,
                    locale: NS,
                    inject: function (sessionId) {
                      return {
                        sessionId: sessionId,
                        openTools: function () {
                          sidebar.sidebarRight.openTab('mcp-tools');
                        },
                      };
                    },
                  },
                  ConversationToolsButton,
                );
              });
            },
            'dsh-mcp-and-tools-manager: composer tools',
          );
        });
      } catch (error) {
        console.warn(
          '[dsh-mcp-and-tools-manager] the right sidebar is unavailable, so the per-conversation tool control was skipped:',
          error,
        );
      }

      // Legacy path, for shells that predate the icon seat: flag the row from
      // the moment the shell first renders it, so the link glyph shows before
      // the page is ever opened. No-op once `iconSlotLive` is set.
      ctx.effect(watchNavRow, 'dsh-mcp-and-tools-manager: legacy nav row icon');
    };

    return module.exports;
  },
});
