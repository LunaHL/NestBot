// From a link to a checked script: turns GitHub / GitLab / Gist / Greasy Fork
// pages into the actual files, downloads them (utils/safeFetch.js), follows
// the scripts they load and adds up what modscan.js finds in them.
const crypto = require('crypto');
const { safeFetch, checkUrl, FetchError } = require('../utils/safeFetch');
const { scanFile } = require('./modscan');
const { findHoles, TooBig } = require('./modholes');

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
    each = null, // called with the content of every file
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
    if (each) await each(file.body);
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

/**
 * Possible holes in these scripts and what they load (services/modholes.js).
 * @returns {Promise<{ hits: { key, code }[], hash, unread: string|null }>}
 * unread: why a part couldn't be searched
 */
async function searchHoles(urls, options) {
  const hits = [];
  let unread = null;
  const { hash } = await inspect(urls, {
    each: async body => {
      try {
        hits.push(...(await findHoles(body, options)));
      } catch (e) {
        unread = e instanceof TooBig ? e.message : 'couldn’t be read';
        if (/free memory/.test(e.message)) throw e; // try again next time
      }
    },
  });
  return { hits, hash, unread };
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

//* What the projects themselves say

const unescapeXml = s =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

/** "owner/name" of a GitHub project, or null. */
function githubPath(repository) {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)/.exec(repository || '');
  return m ? m[1].replace(/\.git$/, '') : null;
}

/**
 * The titles of a project's latest changes: [{ id, title, url, at }].
 * From its public feed, which doesn't count towards GitHub's API limit.
 * shortcut: only the newest 20 to 40, enough unless a project makes more in 6 hours
 */
async function projectChanges(repository, { fetch = safeFetch } = {}) {
  const gh = githubPath(repository);
  const address = gh
    ? `https://github.com/${gh}/commits.atom`
    : /^https:\/\/(?:gitlab\.com|gitgud\.io)\/[\w.-]+\/[\w./-]+$/.test(
          repository,
        )
      ? `${repository.replace(/\/$|\.git\/?$/g, '')}/-/commits/HEAD?format=atom`
      : null;
  if (!address) return [];
  const { body } = await fetch(address, { maxBytes: 2 * MB });
  const between = (s, from, to) => {
    const start = s.indexOf(from);
    const open = start < 0 ? -1 : s.indexOf('>', start);
    const end = open < 0 ? -1 : s.indexOf(to, open);
    return end < 0 ? '' : s.slice(open + 1, end).trim();
  };
  return body
    .toString('utf8')
    .split('<entry>')
    .slice(1, 41)
    .map(e => {
      const id = between(e, '<id', '</id>').split('/').pop();
      return {
        id,
        title: unescapeXml(between(e, '<title', '</title>')).slice(0, 200),
        url:
          /<link[^>]{0,200}href="(https:[^"\s<>]{1,200})"/.exec(e)?.[1] || '',
        at: Date.parse(between(e, '<updated', '</updated>')) || 0,
      };
    })
    .filter(e => e.id && e.title);
}

/** New public problem reports in all these GitHub projects, in one request. */
async function newIssues(repositories, since) {
  const repos = [...new Set(repositories.map(githubPath).filter(Boolean))];
  if (!repos.length) return [];
  const q = `is:issue created:>=${new Date(since).toISOString().slice(0, 10)} ${repos.map(r => `repo:${r}`).join(' ')}`;
  const { items = [] } = await json(
    `https://api.github.com/search/issues?per_page=100&q=${encodeURIComponent(q)}`,
  );
  return items.map(i => ({
    id: `issue${i.id}`,
    title: String(i.title).slice(0, 200),
    url: String(i.html_url),
    at: Date.parse(i.created_at) || 0,
    repo: githubPath(i.html_url),
  }));
}

module.exports = {
  resolveLink,
  inspect,
  checkLink,
  searchHoles,
  json,
  sha,
  githubPath,
  projectChanges,
  newIssues,
};
