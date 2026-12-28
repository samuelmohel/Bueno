/**
 * Every control a visitor can press, checked without pressing it.
 *
 * The tracking page shipped under a different product name — "CargoTrace",
 * in amber, with no Bueno logo on it — so "Track a Consignment" on the
 * landing page delivered customers to what looked like another company. The
 * 404 page said the same name. Neither was caught by a typecheck, a lint
 * rule or a build, because none of them is wrong code; they are wrong words
 * and wrong destinations, and nothing was looking at those.
 *
 * These checks look at them: the name on the page, where each link goes,
 * whether each anchor exists, whether each button does anything, and whether
 * an example reference printed on a public page can be typed in and found.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APP = join(__dirname, '..', '..', 'apps', 'web', 'src', 'app');

/** Routes the app actually serves, derived from the files rather than listed. */
function routes(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (entry === 'page.tsx') {
        const rel = relative(APP, dir).replace(/\\/g, '/');
        found.add(rel === '' ? '/' : `/${rel}`);
      }
    }
  };
  walk(APP);
  return found;
}

function pages(): { rel: string; src: string }[] {
  const out: { rel: string; src: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx$/.test(entry)) {
        out.push({
          rel: relative(APP, path).replace(/\\/g, '/'),
          src: readFileSync(path, 'utf8'),
        });
      }
    }
  };
  walk(APP);
  return out;
}

/** Strip comments, so a comment explaining a past mistake is not the mistake. */
function stripComments(src: string): string {
  return src.replace(/\{?\/\*[\s\S]*?\*\/\}?/g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const ROUTES = routes();
const PAGES = pages();

test('every internal link goes somewhere that exists', () => {
  const broken: string[] = [];

  for (const { rel, src } of PAGES) {
    const body = stripComments(src);
    for (const m of body.matchAll(/href\s*=\s*["'](\/[^"']*)["']/g)) {
      const line = body.slice(0, m.index!).split('\n').length;
      const path = m[1].split(/[?#]/)[0].replace(/\/$/, '') || '/';
      if (!ROUTES.has(path)) broken.push(`${rel}:${line} -> ${m[1]}`);
    }
  }

  assert.deepEqual(
    broken,
    [],
    'These links point at routes that do not exist:\n  ' + broken.join('\n  ')
  );
});

test('every same-page anchor has something to jump to', () => {
  const dangling: string[] = [];

  for (const { rel, src } of PAGES) {
    const body = stripComments(src);
    for (const m of body.matchAll(/href\s*=\s*["']#([^"']+)["']/g)) {
      const line = body.slice(0, m.index!).split('\n').length;
      const id = m[1];
      // The layout's skip link deliberately targets an id rendered by the
      // page below it, so it cannot be resolved within one file.
      if (rel === 'layout.tsx' && id === 'main-content') continue;
      if (!new RegExp(`id\\s*=\\s*["']${id}["']`).test(body)) {
        dangling.push(`${rel}:${line} -> #${id}`);
      }
    }
  }

  assert.deepEqual(
    dangling,
    [],
    'These anchors scroll nowhere — the id is not on the page:\n  ' + dangling.join('\n  ')
  );
});

test('every button does something when pressed', () => {
  const inert: string[] = [];

  for (const { rel, src } of PAGES) {
    const body = stripComments(src);
    for (const m of body.matchAll(/<button\b[\s\S]*?>/g)) {
      const line = body.slice(0, m.index!).split('\n').length;
      if (!/onClick|type\s*=\s*["']submit["']|form\s*=/.test(m[0])) {
        inert.push(`${rel}:${line}`);
      }
    }
  }

  assert.deepEqual(
    inert,
    [],
    'These buttons have no onClick and do not submit a form:\n  ' + inert.join('\n  ')
  );
});

test('no page introduces itself as a company we are not', () => {
  // "CargoTrace" was the wordmark on the tracker and the name in the 404
  // copy. A customer following a link from the landing page has every reason
  // to stop when the next screen belongs to somebody else.
  const FOREIGN = /CargoTrace|Cargo\s*Trace|FreightOS|TrackMate/i;
  const offenders: string[] = [];

  for (const { rel, src } of PAGES) {
    stripComments(src)
      .split('\n')
      .forEach((line, i) => {
        if (FOREIGN.test(line)) offenders.push(`${rel}:${i + 1}  ${line.trim().slice(0, 60)}`);
      });
  }

  assert.deepEqual(
    offenders,
    [],
    'These lines show a product name that is not ours:\n  ' + offenders.join('\n  ')
  );
});

test('no public page prints an example reference that cannot be looked up', () => {
  /*
   * The tracker offered "CN-2026-0451", "BU-TRK-8839" and "TRP-8841" as
   * examples. None of them is a consignment. Someone who copies the example
   * rather than reading their own waybill gets "no consignment found" and
   * concludes the tracker is broken — which is the one thing this page must
   * never do, because it is the only part of the platform a customer uses
   * without an account.
   */
  const PUBLIC = ['page.tsx', 'tracking/page.tsx', 'not-found.tsx', 'error.tsx'];
  const INVENTED = /\b(?:BU-TRK-\d+|CN-\d{4}-\d+|TRP-\d{4})\b/;
  const offenders: string[] = [];

  for (const { rel, src } of PAGES) {
    if (!PUBLIC.includes(rel)) continue;
    stripComments(src)
      .split('\n')
      .forEach((line, i) => {
        const hit = line.match(INVENTED);
        if (hit) offenders.push(`${rel}:${i + 1}  "${hit[0]}"`);
      });
  }

  assert.deepEqual(
    offenders,
    [],
    'These are printed as examples but match no record:\n  ' + offenders.join('\n  ')
  );
});

test('a public page carries our own logo, not a text wordmark', () => {
  // The tracker drew its own "CT" chip in a rounded square instead of using
  // the logo file, which is how it drifted to another name without anybody
  // noticing.
  for (const rel of ['page.tsx', 'tracking/page.tsx']) {
    const page = PAGES.find((p) => p.rel === rel);
    assert.ok(page, `${rel} is missing`);
    assert.match(
      stripComments(page!.src),
      /bueno_logo\.png/,
      `${rel} does not show the Bueno logo`
    );
  }
});
