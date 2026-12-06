/**
 * Shared test resolution helpers.
 *
 * The suites used to resolve runtime dependencies only through
 * `$DSH_HOME/profiles/web`, which assumed that profile hoisted every package.
 * DSH 0.2.3 no longer does that: `js-yaml` and the `@deepseek-ai/*` packages
 * now live in different profile trees (or inside the desktop app bundle), so
 * tests resolve across the anchors that actually exist, then fall back to this
 * repository's own `node_modules`.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);
const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
export const dshHome = process.env.DSH_HOME ?? join(home, '.dsh');

/** Profile roots to probe, most specific first. */
export const resolutionAnchors = [
  join(dshHome, 'profiles', 'desktop'),
  join(dshHome, 'profiles', 'web'),
  join(dshHome, 'profiles'),
  repoRoot,
];

/** Resolve a package from the first anchor that can see it. */
export function resolvePackage(specifier) {
  for (const anchor of resolutionAnchors) {
    try {
      return createRequire(join(anchor, 'package.json')).resolve(specifier);
    } catch {
      // Try the next anchor.
    }
  }
  return createRequire(join(repoRoot, 'package.json')).resolve(specifier);
}

/** Load a CommonJS package from the first anchor that can see it. */
export function loadPackage(specifier) {
  for (const anchor of resolutionAnchors) {
    try {
      return createRequire(join(anchor, 'package.json'))(specifier);
    } catch {
      // Try the next anchor.
    }
  }
  return createRequire(join(repoRoot, 'package.json'))(specifier);
}

/** Whether every package resolves somewhere the tests can reach. */
export function canResolve(...specifiers) {
  return specifiers.every((specifier) => {
    try {
      resolvePackage(specifier);
      return true;
    } catch {
      return false;
    }
  });
}
