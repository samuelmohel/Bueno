/**
 * The browser must not call an authenticated endpoint with a bare fetch.
 *
 * THE BUG THIS EXISTS FOR
 *
 * LiveGpsMap posted every position fix with:
 *
 *   fetch('/api/gps.php', { method: 'POST', ... }).catch(() => {})
 *
 * POST /api/gps.php requires ops.loading_update, so without an Authorization
 * header the server answered 401 and discarded the fix. And because fetch
 * only rejects on a *network* failure — never on an HTTP error status — the
 * `.catch` did not run either. The escort officer's map moved across the
 * corridor while the server recorded nothing, and no error appeared anywhere
 * in the system.
 *
 * That is the worst shape a failure can take: it looks exactly like success.
 * A static check is the right guard because the runtime symptom is silence.
 *
 * apiClient.request attaches the session token and throws ApiError on a
 * non-2xx. Everything that needs a session goes through it.
 *
 *   npx tsx --test scripts/tests/client-auth-hygiene.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..', 'apps', 'web', 'src');
const API_DIR = join(__dirname, '..', '..', 'apps', 'web', 'public', 'api');

/**
 * Endpoints that are deliberately reachable without a session, because an
 * anonymous visitor has to use them.
 *
 * Adding a name here is a security decision: the endpoint must authorise
 * every request itself. All three do — client_requests.php accepts only a
 * CREATE from an anonymous caller and ignores any status in the payload,
 * public_track.php answers a reference lookup with no account data, and
 * public_pulse.php returns counts with no name, reference or position in
 * them at all.
 */
const PUBLIC_ENDPOINTS = new Set([
  'client_requests.php',
  'public_track.php',
  'public_pulse.php',
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

/** Strip comments, so a comment *describing* this bug does not trip it. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

interface Call {
  file: string;
  endpoint: string;
  line: number;
}

function rawApiCalls(): Call[] {
  const found: Call[] = [];

  for (const file of sourceFiles(SRC)) {
    const body = stripComments(readFileSync(file, 'utf8'));
    const lines = body.split('\n');

    lines.forEach((text, i) => {
      // fetch('/api/x.php'  or  fetch(`/api/x.php?...`
      const match = text.match(/fetch\(\s*['"`]\/api\/([A-Za-z0-9_.-]+\.php)/);
      if (match) {
        found.push({
          file: file.slice(SRC.length + 1).replace(/\\/g, '/'),
          endpoint: match[1],
          line: i + 1,
        });
      }
    });
  }
  return found;
}

test('no component calls an authenticated endpoint with a bare fetch', () => {
  const offenders = rawApiCalls().filter((c) => !PUBLIC_ENDPOINTS.has(c.endpoint));

  assert.deepEqual(
    offenders,
    [],
    'These bypass apiClient, so they carry no session token and ignore the ' +
      'HTTP status. Use api.get/api.post, or a StateEngine helper:\n' +
      offenders.map((o) => `  ${o.file}:${o.line} -> /api/${o.endpoint}`).join('\n')
  );
});

test('the public exemption list has not quietly grown', () => {
  /*
   * The three names above were each reviewed: they authorise anonymous
   * callers themselves and expose no account data. Nothing else may be added
   * without that same review, and this assertion is what forces it — the
   * failure message is the review request.
   *
   * public_pulse.php was added for the landing page's activity strip, which
   * until then was fabricated. The review it had to pass: it is GET-only, it
   * runs no query that can be steered from the request, and every field it
   * returns is a count or a time. It names no officer, no customer and no
   * consignment, and reports no position — each of which was considered and
   * left out, for reasons recorded at the top of the endpoint.
   *
   * Whether these endpoints behave correctly is checked where it can actually
   * be observed: api-endpoints.sh and e2e-live.php both probe them
   * unauthenticated against a running server, and section 15b asserts that
   * the pulse response carries no name, reference or position.
   */
  assert.deepEqual(
    [...PUBLIC_ENDPOINTS].sort(),
    ['client_requests.php', 'public_pulse.php', 'public_track.php'],
    'An endpoint was added to the anonymous-fetch exemption list. Confirm it ' +
      'authorises anonymous callers itself and leaks no account data, then ' +
      'update this assertion deliberately.'
  );

  for (const endpoint of PUBLIC_ENDPOINTS) {
    assert.ok(
      statSync(join(API_DIR, endpoint)).isFile(),
      `${endpoint} is exempted but no longer exists`
    );
  }
});

test('the GPS endpoints are reached through the authenticated helpers', () => {
  const map = readFileSync(join(SRC, 'components', 'LiveGpsMap.tsx'), 'utf8');

  assert.ok(
    map.includes('StateEngine.postGpsBatch'),
    'LiveGpsMap must send positions through postGpsBatch, which carries the token'
  );
  assert.ok(
    map.includes('StateEngine.getGpsTrail'),
    'LiveGpsMap must read the trail through getGpsTrail, which carries the token'
  );
});

test('a position is buffered before it is sent', () => {
  const map = stripComments(readFileSync(join(SRC, 'components', 'LiveGpsMap.tsx'), 'utf8'));

  // The buffer is what makes a coverage gap survivable. Posting directly
  // from the position handler would put the old behaviour back: a fix taken
  // with no signal is lost, and the trail draws a straight line across the
  // gap as though the train had gone somewhere it may not have gone.
  assert.ok(
    map.includes('writeBuffer(enqueue(readBuffer()'),
    'LiveGpsMap must write each kept fix to the handset buffer before sending'
  );
  assert.ok(
    map.includes('recordedAt:'),
    'a buffered fix must carry when it was taken, or a replayed backlog lands ' +
      'at its arrival time and the train appears to teleport'
  );
});

test('the corridor simulation writes nothing to the server', () => {
  const map = stripComments(
    readFileSync(join(SRC, 'components', 'LiveGpsMap.tsx'), 'utf8')
  );

  // The simulator used to POST invented fixes tagged
  // SIMULATED_RAIL_CORRIDOR_TELEMETRY and drive the real trip's status to
  // COMPLETED, which would have signed off a consignment nobody delivered.
  assert.ok(
    !map.includes('SIMULATED_RAIL_CORRIDOR_TELEMETRY'),
    'the presentation simulator is writing simulated fixes to the telemetry log again'
  );

  const sim = map.slice(map.indexOf('const startSimulation'), map.indexOf('const pauseSimulation'));
  assert.ok(sim.length > 0, 'could not locate the simulation block');
  assert.ok(
    !/StateEngine\.(updateTrip|postGpsFix)/.test(sim),
    'the presentation simulator must not write to a real consignment'
  );
});
