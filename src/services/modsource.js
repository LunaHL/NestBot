// From a link to a checked script: turns GitHub / GitLab / Gist / Greasy Fork
// pages into the actual files, downloads them (utils/safeFetch.js), follows
// the scripts they load and adds up what modscan.js finds in them.
const crypto = require('crypto');
const { safeFetch, checkUrl, FetchError } = require('../utils/safeFetch');
const { scanFile } = require('./modscan');

const MB = 1048576;
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const isScript = p => /\.(?:m?js|ts)$/i.test(p);

async function json(url) {
  const { body } = await safeFetch(url, { maxBytes: 8 * MB });
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new FetchError('The page gave an answer I can’t read.');
  }
}

// A whole GitHub project: the scripts people would install come first
async function githubProject(owner, repo, ref = 'HEAD', folder = '') {
  const data = await json(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
  );
  const rank = p =>
    (/\.user\.js$/i.test(p) ? 0 : /^(?:dist|build|public)\//i.test(p) ? 1 : 2) *
      100 +
    p.split('/').length;
  const files = (data.tree || [])
    .filter(
      f =>
        f.type === 'blob' &&
        isScript(f.path) &&
        f.path.startsWith(folder) &&
        !/(?:^|\/)(?:node_modules|tests?|\.github)\/|\.(?:test|spec|config|d)\.\w+$/i.test(
          f.path,
        ),
    )
    .sort((a, b) => rank(a.path) - rank(b.path));
  if (!files.length)
    throw new FetchError('I found no scripts in that project.');
  return {
    urls: files
      .slice(0, 15)
      .map(
        f =>
          `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${f.path.split('/').map(encodeURIComponent).join('/')}`,
      ),
    skipped: Math.max(0, files.length - 15),
  };
}

/** The script files behind a link: { urls, skipped }. */
async function resolveLink(link) {
  const url = checkUrl(link);
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'github.com' && parts.length >= 2) {
    const [owner, repo, kind, ref, ...path] = parts;
    if (kind === 'blob' || kind === 'raw')
      return {
        urls: [
          `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path.join('/')}`,
        ],
        skipped: 0,
      };
    if (!kind || kind === 'tree')
      return githubProject(
        owner,
        repo.replace(/\.git$/, ''),
        ref,
        path.map(decodeURIComponent).join('/'),
      );
  }
  if (url.hostname === 'gist.github.com' && parts.length) {
    const id = parts.find(p => /^[0-9a-f]{20,}$/i.test(p));
    if (id) {
      const files = Object.values(
        (await json(`https://api.github.com/gists/${id}`)).files || {},
      );
      const urls = files.map(f => f.raw_url).filter(Boolean);
      if (urls.length)
        return {
          urls: urls.slice(0, 15),
          skipped: Math.max(0, urls.length - 15),
        };
    }
  }
  // GitLab (gitlab.com, gitgud.io, …)
  if (url.pathname.includes('/-/blob/'))
    return { urls: [url.href.replace('/-/blob/', '/-/raw/')], skipped: 0 };
  if (/^(?:www\.)?(?:greasyfork|sleazyfork)\.org$/.test(url.hostname)) {
    const id = url.pathname.match(/\/scripts\/(\d+)/)?.[1];
    if (id) {
      const host = url.hostname.replace('www.', '');
      return {
        urls: [`https://update.${host}/scripts/${id}/script.user.js`],
        skipped: 0,
      };
    }
  }
  return { urls: [url.href], skipped: 0 };
}

// Programs and archives: nothing to read in there
const looksBinary = body => body.subarray(0, 8192).includes(0);

/**
 * Download and scan these files and the scripts they load, one after another.
 * @returns {Promise<{ flags, hosts, versions, hash, files, bytes, missing, more }>}
 * missing: files that couldn't be loaded; more: the limit was reached
 */
async function inspect(
  urls,
  {
    maxFiles = 40,
    maxBytes = 25 * MB,
    fileBytes = 12 * MB,
    fetch = safeFetch,
  } = {},
) {
  const todo = [...urls];
  const seen = new Set();
  const flags = {};
  const hosts = new Set();
  const versions = new Set();
  const hashes = [];
  const missing = [];
  let bytes = 0;

  while (todo.length && seen.size < maxFiles && bytes < maxBytes) {
    const address = todo.shift();
    if (seen.has(address)) continue;
    seen.add(address);
    const first = seen.size <= urls.length;
    let file;
    try {
      file = await fetch(address, {
        maxBytes: Math.min(fileBytes, maxBytes - bytes),
      });
    } catch (e) {
      // One link that doesn't work is an answer for the person who asked
      if (first && urls.length === 1) throw e;
      missing.push(address);
      continue;
    }
    if (looksBinary(file.body)) {
      if (first && urls.length === 1)
        throw new FetchError(
          'That’s a program or an archive, not a script. I can’t look inside, and no BC mod needs one: **better don’t open it**.',
        );
      continue;
    }
    if (/text\/html/i.test(file.type)) {
      if (first && urls.length === 1)
        throw new FetchError(
          'That’s a normal web page, not a script. Send the link to the script itself (on most pages the **Raw** button, or the install link).',
        );
      missing.push(address);
      continue;
    }
    bytes += file.body.length;
    hashes.push(sha(file.body));
    const r = await scanFile(file.body);
    for (const [k, n] of Object.entries(r.flags))
      flags[k] = (flags[k] || 0) + n;
    r.hosts.forEach(h => hosts.add(h));
    r.versions.forEach(v => versions.add(v));
    for (const ref of r.refs) {
      try {
        todo.push(checkUrl(new URL(ref, file.url).href).href);
      } catch {
        // not a link we'd ever open
      }
    }
  }
  return {
    flags,
    hosts: [...hosts].sort(),
    versions: [...versions].sort(),
    hash: sha(hashes.sort().join()),
    files: hashes.length,
    bytes,
    missing,
    more: todo.some(u => !seen.has(u)),
  };
}

/** Everything about a link someone wants checked. */
async function checkLink(link) {
  const { urls, skipped } = await resolveLink(link);
  const r = await inspect(urls, {
    maxFiles: 20,
    maxBytes: 15 * MB,
    fileBytes: 8 * MB,
  });
  if (!r.files) throw new FetchError('I couldn’t load any of the files.');
  return { ...r, more: r.more || skipped > 0 };
}

module.exports = { resolveLink, inspect, checkLink, json, sha };
