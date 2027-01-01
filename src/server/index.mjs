// Minimal JSON API over .pHive/ state, via plain node:http — no Express, no
// new runtime dependency. Plain factory function (createServer), no class
// (matches this codebase's zero-`class` convention — see
// src/router/lib/adapters/multica/backlog.mjs's header comment).
//
// Read-only, permanently: exactly 4 GET endpoints, all backed by
// ./lib/read.mjs's pure read functions. Every other method on every route
// (POST/PUT/PATCH/DELETE/etc.) gets 405 — the read-only boundary is enforced
// at the API surface itself, not left as a mere convention someone could
// "helpfully" soften later (see the story's design decision:
// .pHive/epics/p3-auriga-ui/stories/p3-read-layer-and-api.yaml).
//
// Also serves the built frontend (src/ui/'s `vite build` output, src/ui/
// dist/) as static files for every GET path that isn't under /api/* — see
// p3-frontend-scaffold-epics-list.yaml. src/ui/ is a fully isolated
// package (own package.json/build tooling); this server only ever *reads*
// its dist/ output, never imports from src/ui/ or depends on it existing
// (serveStatic degrades to a plain 404 if dist/ hasn't been built yet, so
// `node index.mjs` and the existing API tests keep working either way).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listEpics, getEpic, getStory, listActivity } from './lib/read.mjs';
import { isPathContained } from './lib/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// src/server/ -> src/ui/dist — the isolated frontend package's build output.
export const UI_DIST_DIR = path.resolve(__dirname, '..', 'ui', 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/**
 * decodeURIComponent() throws a synchronous URIError on malformed
 * percent-encoding (e.g. `%E0%A4`, an incomplete UTF-8 sequence) — and
 * node:http does NOT catch synchronous throws inside a request callback, so
 * an uncaught throw here would crash the whole process on a single bad
 * request. Every call site decodes through this helper instead of calling
 * decodeURIComponent() directly.
 * @param {string} raw
 * @returns {string|undefined} the decoded string, or undefined if `raw` is
 *   malformed (caller must check for undefined and bail out with 400).
 */
function safeDecode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The API data a client route needs on first paint, keyed by the URL the page
 * would otherwise fetch. Inlined into index.html as window.__AURIGA_PRELOAD__ so
 * the first render already has its content (no loading flash, no request
 * waterfall). Each entry is { status: 200, data } or { status: 404 }.
 * @param {string} pathname decoded request path
 */
export function preloadFor(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  const out = {};
  const put = (url, data) => { out[url] = data == null ? { status: 404 } : { status: 200, data }; };
  const enc = encodeURIComponent;
  if (parts.length === 0 || (parts.length === 1 && parts[0] === 'epics')) {
    put('/api/epics', listEpics());
  } else if (parts.length === 1 && parts[0] === 'activity') {
    put('/api/activity', listActivity());
  } else if (parts.length === 2 && parts[0] === 'epics') {
    put(`/api/epics/${enc(parts[1])}`, getEpic(parts[1]));
    put('/api/epics', listEpics()); // for the previous/next epic links
  } else if (parts.length === 4 && parts[0] === 'epics' && parts[2] === 'stories') {
    put(`/api/epics/${enc(parts[1])}/stories/${enc(parts[3])}`, getStory(parts[1], parts[3]));
  }
  return out;
}

/** JSON that is safe inside an inline <script>: no "</script>", no U+2028/9. */
export function serializePreload(preload) {
  return JSON.stringify(preload)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sendIndexHtml(res, filePath, pathname) {
  let html = fs.readFileSync(filePath, 'utf8');
  let preload = {};
  try {
    preload = preloadFor(pathname);
  } catch (e) {
    process.stderr.write(`preload failed for ${pathname}: ${e.message}\n`);
  }
  if (Object.keys(preload).length > 0) {
    html = html.replace('</head>', () => `<script>window.__AURIGA_PRELOAD__=${serializePreload(preload)}</script></head>`);
  }
  const body = Buffer.from(html);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES['.html'],
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function sendFile(res, filePath) {
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
    'Content-Length': body.length,
  });
  res.end(body);
}

/**
 * Serves one GET request from UI_DIST_DIR (src/ui/dist). A path that maps
 * to a real file under dist/ is sent as-is; anything else with no file
 * extension (e.g. a future client-side route like /epics/p2-adapter-
 * interface) falls back to dist/index.html, standard SPA-serving behavior
 * so a hard refresh on a client route doesn't 404. Guards against path
 * traversal escaping UI_DIST_DIR. Returns true if it wrote a response,
 * false if the caller should fall through to its own 404 (e.g. dist/
 * doesn't exist because the frontend hasn't been built yet). Malformed
 * percent-encoding in `pathname` (decodeURIComponent throwing) writes a 400
 * and returns true — it counts as "wrote a response" for the caller's
 * purposes, never propagates as an uncaught throw.
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname decoded-URL-free request path (url.pathname)
 * @returns {boolean}
 */
function serveStatic(res, pathname) {
  const decoded = safeDecode(pathname);
  if (decoded === undefined) {
    sendJson(res, 400, { error: 'bad request: malformed URI encoding' });
    return true;
  }
  const requested = path.normalize(path.join(UI_DIST_DIR, decoded));
  // isPathContained (not a bare string startsWith) — a naive prefix check
  // is bypassable by a sibling directory sharing UI_DIST_DIR's name as a
  // string prefix (e.g. dist-evil/ next to dist/); see lib/paths.mjs.
  if (!isPathContained(requested, UI_DIST_DIR)) return false;

  try {
    let stat = fs.statSync(requested);
    let filePath = requested;
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = fs.statSync(filePath);
    }
    if (path.basename(filePath) === 'index.html' && path.dirname(filePath) === UI_DIST_DIR) sendIndexHtml(res, filePath, decoded);
    else sendFile(res, filePath);
    return true;
  } catch {
    // A request for a known asset type (or anything under /assets/) is a real
    // asset that is genuinely missing. Everything else is a client route — an id
    // with a dot in it (/epics/x/stories/v1.2) must still get the app, not a 404.
    if (Object.hasOwn(MIME_TYPES, path.extname(pathname)) || pathname.startsWith('/assets/')) return false;
    try {
      sendIndexHtml(res, path.join(UI_DIST_DIR, 'index.html'), decoded);
      return true;
    } catch {
      return false; // dist/ not built yet
    }
  }
}

/**
 * Builds the http.Server. Not started here — callers decide when/whether to
 * listen (index.mjs's own __main__ block listens on PORT; tests listen on an
 * ephemeral port).
 * @returns {import('node:http').Server}
 */
export function createServer() {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }

    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed — this API is read-only' });
      return;
    }

    const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','epics',':id']

    // GET /api/epics
    if (parts.length === 2 && parts[0] === 'api' && parts[1] === 'epics') {
      sendJson(res, 200, listEpics());
      return;
    }

    // GET /api/epics/:id
    if (parts.length === 3 && parts[0] === 'api' && parts[1] === 'epics') {
      const id = safeDecode(parts[2]);
      if (id === undefined) { sendJson(res, 400, { error: 'bad request: malformed URI encoding' }); return; }
      const epic = getEpic(id);
      if (!epic) { sendJson(res, 404, { error: 'epic not found' }); return; }
      sendJson(res, 200, epic);
      return;
    }

    // GET /api/epics/:id/stories/:storyId
    if (parts.length === 5 && parts[0] === 'api' && parts[1] === 'epics' && parts[3] === 'stories') {
      const epicId = safeDecode(parts[2]);
      const storyId = safeDecode(parts[4]);
      if (epicId === undefined || storyId === undefined) {
        sendJson(res, 400, { error: 'bad request: malformed URI encoding' });
        return;
      }
      const story = getStory(epicId, storyId);
      if (!story) { sendJson(res, 404, { error: 'story not found' }); return; }
      sendJson(res, 200, story);
      return;
    }

    // GET /api/activity
    if (parts.length === 2 && parts[0] === 'api' && parts[1] === 'activity') {
      sendJson(res, 200, listActivity());
      return;
    }

    // Everything else under /api/* is an unknown route — JSON 404, never
    // falls through to static serving.
    if (parts[0] === 'api') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    // Not an /api/* path: serve the built frontend from src/ui/dist.
    if (serveStatic(res, url.pathname)) return;

    sendJson(res, 404, { error: 'not found' });
  });
}

// Only listen when invoked directly (`node src/server/index.mjs`), not when
// createServer is imported for tests. `AURIGA_PHIVE_ROOT` (read by
// ./lib/read.mjs's DEFAULT_PHIVE_ROOT) optionally points this whole process
// at a different .pHive/ root — used by src/ui's hardening Playwright
// scenarios to boot a real server against a real empty/malformed temp
// fixture; unset in normal use, defaults to this repo's real .pHive/.
if (import.meta.url === `file://${process.argv[1]}`) {
  const PORT = Number(process.env.PORT) || 8787;
  const server = createServer();
  server.listen(PORT, () => {
    process.stdout.write(`[auriga-server] listening on http://localhost:${PORT}\n`);
  });
}
