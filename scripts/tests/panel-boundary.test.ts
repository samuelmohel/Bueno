/**
 * The portals render every tab inside one React tree, so an exception thrown
 * while drawing a single panel unmounts the whole application and replaces it
 * with the error page. Users read that as "the site is down".
 *
 * These checks hold two things in place: that the boundary still behaves like
 * a React error boundary, and that it is still wrapped around the panels that
 * are loaded lazily — those are the ones that can fail long after sign-in,
 * when the user is mid-task and least able to recover.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB = join(__dirname, '..', '..', 'apps', 'web', 'src');

const read = (...parts: string[]) => readFileSync(join(WEB, ...parts), 'utf8');

test('PanelBoundary behaves like a React error boundary', async () => {
  const src = read('components', 'PanelBoundary.tsx');

  assert.match(
    src,
    /static getDerivedStateFromError/,
    'without getDerivedStateFromError React will not treat this as a boundary'
  );
  assert.match(
    src,
    /componentDidCatch/,
    'the failure must still reach the console, which is the only record on a user machine'
  );
  assert.match(
    src,
    /error\.message/,
    'the panel has to show what went wrong, or it is no better than the number it replaced'
  );
  assert.match(src, /class PanelBoundary/, 'error boundaries cannot be function components');
});

test('the boundary offers a way out that is not a page reload', () => {
  const src = read('components', 'PanelBoundary.tsx');
  assert.match(src, /reset = \(\) =>/, 'the user needs to retry the panel without losing the session');
  assert.match(src, /clipboard/, 'support needs the detail without walking the user through devtools');
});

test('every lazily loaded panel is wrapped', () => {
  const portals = [
    ['portals', 'AdminPortal.tsx'],
    ['portals', 'CargoOfficerPortal.tsx'],
  ];

  // These two load as separate chunks after sign-in and were the panels that
  // took the whole portal down when they failed.
  const guarded = ['MoniyaContainerView', 'TerminalInformationView'];

  for (const parts of portals) {
    const src = read('components', ...parts);
    assert.match(
      src,
      /import \{ PanelBoundary \}/,
      `${parts.join('/')} does not import PanelBoundary`
    );

    for (const view of guarded) {
      // Find where the component is rendered as an element, not where it is
      // declared by dynamic(), and check a boundary opens before it.
      const rendered = new RegExp(`<${view}\\b`, 'g');
      const matches = [...src.matchAll(rendered)];
      assert.ok(matches.length > 0, `${parts.join('/')} never renders ${view}`);

      for (const m of matches) {
        const before = src.slice(Math.max(0, m.index! - 400), m.index!);
        assert.match(
          before,
          /<PanelBoundary\b/,
          `${view} in ${parts.join('/')} is rendered without a PanelBoundary around it`
        );
      }
    }
  }
});

test('the error page reports the error instead of inventing a status code', () => {
  const src = read('app', 'error.tsx');

  assert.ok(
    !/>\s*500\s*</.test(src),
    'the page must not show "500": nothing failed on the server, so it sends people hunting the wrong fault'
  );
  assert.match(src, /error\.message/, 'the real message is the only thing that identifies the fault');
  assert.match(src, /error\.digest/, 'the digest is what ties a report to a specific build');
  assert.match(src, /reset\(\)/, 'the user must be able to retry');
});
