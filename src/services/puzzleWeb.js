// The small web server behind the puzzle page (services/puzzlePage.js).
// Listens on 127.0.0.1 only; a tunnel in front of it does HTTPS. Runs only
// with PUZZLE_URL in .env. Whoever has just the address sees an empty page
// that says nothing about the bot: everything else needs a personal token,
// which the page sends as a header (it's behind the # in the link, so it
// never shows up in an address or a log).
//
// A broken request must never stop the bot: every handler is caught here.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pipeline } = require('stream');
const { SRC_DIR } = require('../utils/paths');
const page = require('./puzzlePage');

const DEFAULT_PORT = 8787;
const MAX_BODY = 2048;
const WEB_DIR = path.join(SRC_DIR, 'web', 'puzzle');
const file = name => fs.readFileSync(path.join(WEB_DIR, name), 'utf8');

function loadPages() {
  const door = file('index.html');
  // A function as replacement: "$'" and "$&" in the code stay as they are
  const app = file('page.html')
    .replace('/* page.css */', () => file('page.css'))
    .replace('/* page.js */', () => file('page.js'));
  // Only exactly these two scripts may run
  const scripts = [door, app].map(html => {
    const code = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    return `'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`;
  });
  const headers = {
    'content-security-policy': [
      "default-src 'none'",
      `script-src ${scripts.join(' ')}`,
      "style-src 'unsafe-inline'",
      'img-src blob: data:',
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex, nofollow',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
  return { door, app, headers };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too big'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(body && typeof body === 'object' ? body : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function makeServer() {
  const { door, app, headers } = loadPages();
  const send = (res, status, type, body) => {
    res.writeHead(status, { ...headers, 'content-type': type });
    res.end(body);
  };
  const html = 'text/html; charset=utf-8';
  const json = (res, value) =>
    value
      ? send(res, 200, 'application/json', JSON.stringify(value))
      : send(res, 404, 'text/plain', '');

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /') return send(res, 200, html, door);

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
    const who =
      url.pathname.startsWith('/api/') && token && (await page.whoIs(token));
    if (!who) return json(res, null);
    const id = url.searchParams.get('id') || '';

    if (route === 'GET /api/app') return send(res, 200, html, app);
    if (route === 'GET /api/album') return json(res, page.album(who));
    if (route === 'GET /api/puzzle') return json(res, page.openPuzzle(who, id));
    if (route === 'GET /api/image') {
      const p = page.puzzleFor(who, id);
      if (!p) return json(res, null);
      const stream = fs.createReadStream(page.imageFile(p));
      stream.once('error', () => !res.headersSent && json(res, null));
      stream.once('open', () => {
        res.writeHead(200, { ...headers, 'content-type': p.type });
        pipeline(stream, res, () => {});
      });
      return;
    }
    if (route === 'POST /api/peek') return json(res, page.peek(who, id));
    if (route === 'POST /api/ping')
      return json(res, page.ping(who, id, await readBody(req)));
    if (route === 'POST /api/done')
      return json(res, page.finish(who, id, (await readBody(req)).seconds));
    return json(res, null);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (e.message !== 'too big') console.error('[PuzzleWeb]', e.message);
      if (res.headersSent || res.destroyed) res.destroy();
      else send(res, 400, 'text/plain', '');
    });
  });
  server.maxConnections = 60;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.on('clientError', (e, socket) => socket.destroy());
  return server;
}

/** Called once when the bot is ready. Without PUZZLE_URL nothing happens. */
function start() {
  if (!page.pageUrl()) return null;
  const port = Number(process.env.PUZZLE_PORT) || DEFAULT_PORT;
  try {
    const server = makeServer();
    // e.g. the port is taken: the bot runs on without the page
    server.on('error', e => {
      console.error('[PuzzleWeb] Puzzle page is off:', e.message);
      require('./maintainer').reportError('The puzzle page is off', e);
    });
    server.listen(port, '127.0.0.1', () =>
      console.log(`🧩 Puzzle page on 127.0.0.1:${port}`),
    );
    return server;
  } catch (e) {
    console.error('[PuzzleWeb] Puzzle page is off:', e);
    return null;
  }
}

module.exports = { makeServer, start };
