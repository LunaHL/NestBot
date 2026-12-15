// Reads the code of a BC mod and lists what it can do: which addresses it
// knows, whether it touches the login, runs downloaded code, hides things …
// It only looks at the text, it never runs any of it.
//
// shortcut: patterns, not a virus scanner and no real data flow. Well-hidden
// code can get through; a parser (or a bait login in a test browser) would
// find more, but needs more memory than the server has.
//
// scanFile(buffer) does this in a separate thread with a time and memory
// limit, so a huge or specially crafted file can't freeze the bot.
const {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} = require('worker_threads');

const TIMEOUT_MS = 20000;
const MEMORY_MB = 256;
const NEAR = 600; // characters between "login" and "send" to count as connected

const PATTERNS = {
  // The game's login fields and functions, plus WCE's saved logins
  login:
    /InputPassword|LoginDoLogin|["'`]AccountLogin["'`]|\bPassword\s*:|type\s*[=:]\s*["'`]password|bce\.passwords|wce-saved-accounts/g,
  send: /(?<![\w$])fetch\s*\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\s*\(|RTCPeerConnection|new Image\b/g,
  // Runs text as code
  evalCode:
    /(?<![\w.$])eval\s*\(|new Function\s*\(|(?<![\w.$])Function\s*\(\s*["'`]/g,
  // Loads another script
  loadScript:
    /createElement\s*\(\s*["'`]script["'`]\s*\)|(?<![\w.$])import\s*\(|importScripts\s*\(/g,
  hidden: /_0x[0-9a-f]{4,}/g,
  webhook: /discord(?:app)?\.com\/api\/webhooks\//g,
  cookies: /document\.cookie|clipboard\.read|getUserMedia|geolocation\.get/g,
  downloads: /\.download\s*=|showSaveFilePicker|showDirectoryPicker/g,
};

const HOST = /\b(?:https?|wss?):\/\/([a-z0-9.-]{1,80}\.[a-z]{2,20})/gi;
const VERSION = /version["'`]?\s*[:=]\s*["'`](\d[^"'`\s]{0,24})["'`]/gi;
// Other script files this one loads: import … from "./x.js", "https://…/x.js"
const REFS = [
  /(?:from|import)\s*\(?\s*["'`](\.{0,2}\/[^"'`\s]{1,300}?\.m?js(?:\?[^"'`\s]{0,100})?)["'`]/g,
  /["'`](https:\/\/[^"'`\s$]{1,300}?\.m?js)(?:\?[^"'`\s]{0,100})?["'`]/g,
  /^\/\/ @require\s+(https:\/\/\S{1,300})/gm,
];

const all = (text, re, group = 1) => [...text.matchAll(re)].map(m => m[group]);
const hostsIn = text => new Set(all(text, HOST).map(h => h.toLowerCase()));
const positions = (text, re) => [...text.matchAll(re)].map(m => m.index);

const printable = s => /^[\t\n\r\x20-\x7e]+$/.test(s);

/** Undo the simple tricks for hiding text: "\x68", "ht" + "tps", atob("…"). */
function unhide(text) {
  const char = (whole, hex) => {
    const c = String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff));
    return /[\x20-\x7e]/.test(c) && !/["'`\\]/.test(c) ? c : whole;
  };
  return text
    .replace(/\\x([0-9a-f]{2})/gi, char)
    .replace(/\\u\{?([0-9a-f]{4,6})\}?/gi, char)
    .replace(/\\\//g, '/')
    .replace(/(["'`])\s{0,20}\+\s{0,20}\1/g, '')
    .replace(
      /atob\s*\(\s*["'`]([A-Za-z0-9+/=]{4,20000})["'`]\s*\)/g,
      (whole, b64) => {
        const s = Buffer.from(b64, 'base64').toString('latin1');
        return printable(s) ? `${whole}/*${s}*/` : whole;
      },
    )
    .replace(/fromCharCode\s*\(([\d,\s]{3,20000})\)/g, (whole, list) => {
      const s = String.fromCharCode(
        ...list.split(',').slice(0, 4000).map(Number),
      );
      return printable(s) ? `${whole}/*${s}*/` : whole;
    });
}

/** Is any of these positions close to one of those? (both sorted) */
function anyNear(a, b) {
  let j = 0;
  for (const x of a) {
    while (j < b.length && b[j] < x - NEAR) j++;
    if (j < b.length && b[j] <= x + NEAR) return true;
  }
  return false;
}

/**
 * @returns {{ flags: object, hosts: string[], versions: string[], refs: string[] }}
 * flags: how often each pattern occurs, plus loginSend (login next to sending)
 * and hiddenHosts (addresses that were written so that nobody sees them).
 */
function scan(raw) {
  const text = unhide(raw);
  const flags = {};
  for (const [key, re] of Object.entries(PATTERNS)) {
    const n = positions(text, re).length;
    if (n) flags[key] = n;
  }
  // A few such names can be chance, obfuscators produce hundreds
  if (flags.hidden < 20) delete flags.hidden;
  if (
    flags.login &&
    flags.send &&
    anyNear(positions(text, PATTERNS.login), positions(text, PATTERNS.send))
  )
    flags.loginSend = 1;

  const visible = hostsIn(raw.replace(/\\\//g, '/'));
  const hosts = hostsIn(text);
  const hiddenHosts = [...hosts].filter(h => !visible.has(h));
  if (hiddenHosts.length) flags.hiddenHosts = hiddenHosts.length;

  return {
    flags,
    hosts: [...hosts].slice(0, 300),
    versions: [...new Set(all(text, VERSION))].slice(0, 100),
    refs: [...new Set(REFS.flatMap(re => all(text, re)))].slice(0, 100),
  };
}

// What the flags mean, for people. `red`/`orange`: how bad it is in a script
// nobody knows (many good mods do some of this, so orange only means "look").
const MEANING = {
  loginSend: [
    'red',
    'reads your login right next to code that sends something out',
  ],
  webhook: [
    'orange',
    'sends something to a Discord webhook (bug reports, or a way to steal data)',
  ],
  hiddenHosts: ['red', 'hides an internet address in its code'],
  hidden: ['orange', 'is deliberately made unreadable'],
  login: ['orange', 'can get at your BC login or password'],
  evalCode: [
    'orange',
    'runs text as code (it can change what it does at any time)',
  ],
  cookies: [
    'orange',
    'reads cookies, the clipboard, your camera or your location',
  ],
  loadScript: ['grey', 'loads more scripts'],
  send: ['grey', 'talks to the internet'],
  downloads: ['grey', 'can save files on your device'],
};

const explain = flags =>
  Object.keys(MEANING)
    .filter(k => flags[k])
    .map(k => MEANING[k][1]);

/** 'red' (dangerous patterns), 'orange' (look closer) or 'grey' (nothing found). */
function verdict(flags) {
  const has = level =>
    Object.keys(MEANING).some(k => flags[k] && MEANING[k][0] === level);
  if (has('red') || (flags.login && (flags.hidden || flags.webhook)))
    return 'red';
  return has('orange') ? 'orange' : 'grey';
}

/** scan() in its own thread. Rejects when it takes too long or too much memory. */
function scanFile(buffer) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: { modscan: true, code: new Uint8Array(buffer) },
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
    });
    const timer = setTimeout(() => {
      reject(new Error('The scan took too long.'));
      worker.terminate();
    }, TIMEOUT_MS);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('The scan stopped.')); // no effect if it already answered
    });
  });
}

if (!isMainThread && workerData?.modscan)
  parentPort.postMessage(scan(Buffer.from(workerData.code).toString('utf8')));

module.exports = { scan, scanFile, unhide, explain, verdict, MEANING };
