// 🛡️ The BC mod watcher: every 6 hours it downloads every mod in FUSAM (the
// mod list most people use for Bondage Club), compares it with last time and
// tells the maintainer (MAINTAINER_ID) by DM when something looks wrong.
//
// - critical: several bad signs together. Goes to the mod channel by itself
//   if /settings mods autopost: is on, and to the maintainer either way.
// - notable: one sign. Only the maintainer, who decides with buttons.
// - small stuff: once a day in one DM.
// - security news: the titles of the mods' public changes and problem reports
//   ("Fix XSS …"). Never posted by itself.
// - known problems: the maintainer warns by hand (button under /modcheck), e.g.
//   when someone told them about holes that aren't fixed yet. One warning can
//   be about several mods, each gets its own all-clear.
// - possible holes: mistakes in good mods (services/modholes.js). One list the
//   first time, then only what's new after an update. Only for the maintainer.
// Only *changes* count: what a mod has always done is its normal.
//
// Nothing is run, only read (services/modscan.js). Stored are addresses,
// counts and checksums, nothing about members and no code, except the few
// characters that a finding shows the maintainer.
//
// Data: data.modwatch = { lastCheck, lastDigest, nextId,
//   mods: { 'WCE/stable': { id, dist, name, author, repository, source, hash,
//           flags, hosts, versions, missing, checkedAt, changedAt, failing } },
//   findings: { id: { id, level, key, name, signs, at, status, note, auto,
//               posts: [{ guildId, channelId, messageId }],
//               kind: undefined (an update) | 'fix' | 'report' (known problem)
//                 | 'hole' (possible mistake in the code),
//               mods: [{ key (null = not in FUSAM), name, cleared }] (reports),
//               news: [{ title, url, at }], spots: [code] (both only shown to
//               the maintainer) } },
//   newsSeen: [id], listFailing: { since, told },
//   small: [text], boards: { guildId: { channelId, messageId } } }
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} = require('discord.js');
const db = require('../utils/db');
const ui = require('../utils/ui');
const { runEvery } = require('../utils/schedule');
const { getSetting } = require('./settings');
const features = require('./features');
const maintainer = require('./maintainer');
const modholes = require('./modholes');
const modsource = require('./modsource');
const { verdict, explain } = require('./modscan');

const BASE = 'https://sidiousious.gitlab.io/bc-addon-loader';
const EVERY_MS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const KEEP_FINDINGS = 100;
const NEWS_MS = 14 * DAY_MS; // changes often become public days after they're made

// Titles of changes and reports that are about security …
const SECURITY =
  /\bxss\b|\bsecurity\b|\bvulnerab|\bexploit|\brce\b|\b(?:code|html|script) (?:injection|execution)\b|\bsaniti[sz]|\bmalicious\b|\bmalware\b|\binsecure\b|漏洞|加固/i;
// … but not the routine ones about a project's own tools
const ROUTINE = /\bnpm\b|\baudit\b|\bdependa|\bdependenc|\bbump\b/i;

// Plain links in texts and menus, not places a mod would send something to
const HARMLESS =
  /(?:^|\.)(?:w3\.org|github\.com|gitlab\.com|gitgud\.io|npmjs\.com|mozilla\.org|discord\.gg|bondageprojects\.com|bondage-europe\.com|bondage-asia\.com|elementfx\.com|gnu\.org|wikipedia\.org)$/;

let client = null;
let running = null;

const copy = x => (x ? JSON.parse(JSON.stringify(x)) : x);
const state = () => db.read(d => d.modwatch) || {};
const getFinding = id => copy(state().findings?.[id]) || null;
const openWarnings = () =>
  Object.values(state().findings || {}).filter(
    f => f.status === 'posted' && f.kind !== 'fix',
  );
const modId = key => key.slice(0, key.lastIndexOf('/'));
// The mods a finding is about (older ones and updates: just one)
const modsOf = f => f.mods || [{ key: f.key, name: f.name }];
const stillWarned = f => modsOf(f).filter(m => !m.cleared);

function change(fn) {
  return db.perform(d => {
    const w = (d.modwatch ||= {});
    w.mods ||= {};
    w.findings ||= {};
    w.small ||= [];
    w.boards ||= {};
    return fn(w);
  });
}

function updateFinding(id, fn) {
  return copy(
    change(w => {
      if (w.findings[id]) fn(w.findings[id]);
      return w.findings[id];
    }),
  );
}

//* Comparing

/** Who controls this address: the host, on shared hosts also the account. */
function ownerOf(source) {
  const url = new URL(source);
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'raw.githubusercontent.com')
    return `${url.hostname}/${parts[0]}`;
  if (/^(?:cdn\.jsdelivr\.net|unpkg\.com)$/.test(url.hostname))
    return `${url.hostname}/${parts.slice(0, 2).join('/').replace(/@.*/, '')}`;
  return url.hostname;
}

/**
 * What's suspicious about the new state of a mod, compared with the old one.
 * @returns {{ level: 'critical'|'notable'|null, signs: string[] }}
 */
function compare(old, now, { projectQuiet = false } = {}) {
  const signs = [];
  const appeared = k => !!now.flags[k] && !old.flags[k];
  const newHosts = now.hosts.filter(
    h => !old.hosts.includes(h) && !HARMLESS.test(h),
  );
  const moved = ownerOf(old.source) !== ownerOf(now.source);
  const login = (now.flags.login || 0) > (old.flags.login || 0);
  const hides = appeared('hidden') || appeared('hiddenHosts');

  if (moved)
    signs.push(
      `now comes from a different place: ${ownerOf(old.source)} → ${ownerOf(now.source)}`,
    );
  if (newHosts.length)
    signs.push(
      `knows new internet addresses: ${newHosts.slice(0, 8).join(', ')}${newHosts.length > 8 ? ` and ${newHosts.length - 8} more` : ''}`,
    );
  if (login)
    signs.push(
      old.flags.login
        ? 'touches your BC login in more places than before'
        : 'can now get at your BC login or password',
    );
  if (appeared('loginSend'))
    signs.push('reads your login right next to code that sends something out');
  if (appeared('webhook'))
    signs.push('now sends something to a Discord webhook');
  if (hides) signs.push('now hides parts of its code');
  if (appeared('evalCode')) signs.push('now runs text as code');
  if (!signs.length) return { level: null, signs };

  const sends = newHosts.length > 0 || appeared('webhook') || hides;
  const critical =
    ((login || appeared('loginSend')) && sends) ||
    (hides && newHosts.length > 0) ||
    (moved &&
      (login ||
        appeared('loginSend') ||
        hides ||
        appeared('webhook') ||
        appeared('evalCode'))) ||
    (projectQuiet &&
      (login || appeared('loginSend') || hides || appeared('webhook')));
  if (projectQuiet) signs.push('its public project shows no matching change');
  return { level: critical ? 'critical' : 'notable', signs };
}

/** Did the mod's public project change since then? null = can't tell. */
async function projectChangedSince(repository, since) {
  try {
    const url = new URL(repository);
    const path = url.pathname.replace(/^\/|\/$|\.git\/?$/g, '');
    let at;
    if (url.hostname === 'github.com')
      at = (await modsource.json(`https://api.github.com/repos/${path}`))
        .pushed_at;
    else if (url.hostname === 'gitlab.com')
      at = (
        await modsource.json(
          `https://gitlab.com/api/v4/projects/${encodeURIComponent(path)}`,
        )
      ).last_activity_at;
    return at ? new Date(at).getTime() > since : null;
  } catch {
    return null;
  }
}

//* Checking

// Some mods have their name in several languages: { en, cn, … }
const inEnglish = x =>
  x && typeof x === 'object' ? x.en || Object.values(x)[0] : x;

const inManifest = data =>
  data.addons.flatMap(a =>
    (a.versions || []).map(v => ({
      key: `${a.id}/${v.distribution}`,
      id: String(a.id),
      dist: String(v.distribution),
      name: String(inEnglish(a.name) || a.id).slice(0, 80),
      author: String(inEnglish(a.author) || '?').slice(0, 80),
      repository: String(a.repository || ''),
      source: String(v.source),
    })),
  );

/** The FUSAM list. Gone for half a day: tell the maintainer once. */
async function loadList(getJson) {
  try {
    const manifest = await getJson(`${BASE}/manifest.json`);
    if (state().listFailing) change(w => delete w.listFailing);
    return manifest;
  } catch (e) {
    const failing = state().listFailing || { since: Date.now() };
    if (!failing.told && Date.now() - failing.since > DAY_MS / 2)
      failing.told = await maintainer.dm({
        content: `📡 **I can’t load the FUSAM list since <t:${Math.floor(failing.since / 1000)}:f>.** Maybe FUSAM is down or was taken offline. I can’t check any mods until it’s back.`,
      });
    change(w => (w.listFailing = { ...failing }));
    throw e;
  }
}

/** Check one mod, remember its new state. Returns its finding, if any. */
async function checkMod(entry, inspect) {
  const old = copy(state().mods?.[entry.key]);
  const now = Date.now();
  const save = extra =>
    change(w => (w.mods[entry.key] = { ...old, ...entry, ...extra }));

  let r;
  try {
    r = await inspect([entry.source]);
  } catch (e) {
    // Keep the old source: if it moved, that's reported once it can be read
    if (old) change(w => (w.mods[entry.key].failing ||= now));
    console.warn(`[Mods] ${entry.key}: ${e.message}`);
    return null;
  }
  // A part was unreachable this time: try again next time, after a day take it
  const lost = r.missing.filter(m => !(old?.missing || []).includes(m));
  if (old && lost.length && now - (old.failing || now) < DAY_MS) {
    change(w => (w.mods[entry.key].failing ||= now));
    return null;
  }

  const current = {
    hash: r.hash,
    flags: r.flags,
    hosts: r.hosts.slice(0, 400),
    versions: r.versions,
    missing: r.missing.slice(0, 40),
    checkedAt: now,
    failing: null,
  };
  if (!old) {
    save({ ...current, changedAt: null });
    return null;
  }
  if (r.hash === old.hash && entry.source === old.source) {
    save({ checkedAt: now, failing: null });
    return null;
  }

  const projectQuiet =
    r.hash !== old.hash &&
    (await projectChangedSince(
      entry.repository,
      old.checkedAt - 7 * DAY_MS,
    )) === false;
  const { level, signs } = compare(
    old,
    { ...entry, ...current },
    { projectQuiet },
  );
  // What it did before stays "known", so it isn't reported again and again
  const flags = { ...old.flags };
  for (const [k, n] of Object.entries(r.flags))
    flags[k] = Math.max(n, flags[k] || 0);
  save({
    ...current,
    flags,
    hosts: [...new Set([...current.hosts, ...old.hosts])].slice(0, 400),
    changedAt: now,
  });

  if (level) return addFinding(level, entry, signs);
  if (
    entry.dist === 'stable' &&
    r.versions.length &&
    r.versions.join() === (old.versions || []).join()
  )
    addSmall(`**${entry.name}**: new code, same version number`);
  return null;
}

const addSmall = text => change(w => w.small.push(text));

function addFinding(level, entry, signs, extra = {}) {
  return copy(
    change(w => {
      const id = (w.nextId = (w.nextId || 0) + 1);
      const keys = Object.keys(w.findings);
      for (const k of keys.slice(
        0,
        Math.max(0, keys.length - KEEP_FINDINGS + 1),
      ))
        if (w.findings[k].status !== 'posted' || w.findings[k].kind === 'fix')
          delete w.findings[k];
      return (w.findings[id] = {
        id,
        level,
        key: entry.key,
        name: entry.name + (entry.dist === 'stable' ? '' : ` (${entry.dist})`),
        source: entry.source,
        repository: entry.repository,
        signs,
        at: Date.now(),
        status: 'open',
        note: '',
        auto: false,
        posts: [],
        ...extra,
      });
    }),
  );
}

/**
 * Did a project fix a security problem, or did someone report one? Only as
 * good as the titles: a fix called "small changes" isn't noticed.
 */
async function checkNews(entries) {
  const projects = new Map(); // repository → the mod it belongs to
  for (const e of entries)
    if (e.repository && !projects.has(e.repository))
      projects.set(e.repository, e);

  const now = Date.now();
  const seen = new Set(state().newsSeen || []);
  const isNews = n =>
    !seen.has(n.id) &&
    now - n.at < NEWS_MS &&
    SECURITY.test(n.title) &&
    !ROUTINE.test(n.title);
  const found = [];
  const add = (entry, kind, news) => {
    if (!news.length) return;
    news.forEach(n => seen.add(n.id));
    found.push(
      addFinding(
        'notable',
        entry,
        kind === 'fix' ? [] : ['someone reported a possible security problem'],
        {
          kind,
          news: news
            .slice(0, 3)
            .map(({ title, url, at }) => ({ title, url, at })),
        },
      ),
    );
  };

  for (const [repository, entry] of projects) {
    try {
      add(
        entry,
        'fix',
        (await modsource.projectChanges(repository)).filter(isNews),
      );
    } catch (e) {
      console.warn(`[Mods] News of ${entry.key}: ${e.message}`);
    }
  }
  try {
    const issues = (
      await modsource.newIssues([...projects.keys()], now - NEWS_MS)
    ).filter(isNews);
    for (const [repository, entry] of projects) {
      const repo = modsource.githubPath(repository)?.toLowerCase();
      add(
        entry,
        'report',
        issues.filter(i => repo && i.repo?.toLowerCase() === repo),
      );
    }
  } catch (e) {
    console.warn(`[Mods] Problem reports: ${e.message}`);
  }
  change(w => (w.newsSeen = [...seen].slice(-500)));
  return found;
}

//* Possible holes in the code

/**
 * Search a mod's code for possible holes if that version wasn't searched yet.
 * @returns {Promise<{ first: boolean, entry, spots: { key, code }[], unread } | { noMemory: true } | null>}
 * first: never searched before, so all its spots are listed; else only new ones
 */
async function checkHoles(entry) {
  const mod = state().mods?.[entry.key];
  if (!mod) return null;
  const searched = `${modholes.VERSION}:${mod.hash}`;
  if (mod.searched === searched) return null;
  let r;
  try {
    r = await modsource.searchHoles([entry.source]);
  } catch (e) {
    console.warn(`[Mods] Holes in ${entry.key}: ${e.message}`);
    // Again at the next check
    return /free memory/.test(e.message) ? { noMemory: true } : null;
  }
  if (r.hash !== mod.hash) return null; // changed a moment ago, next time

  const count = {};
  for (const h of r.hits) count[h.key] = (count[h.key] || 0) + 1;
  const old = mod.holes || {};
  const first = !mod.searched?.startsWith(`${modholes.VERSION}:`);
  change(w =>
    Object.assign(w.mods[entry.key], {
      searched,
      // Couldn't read all of it: what we knew still counts
      holes: r.unread ? { ...old, ...count } : count,
    }),
  );
  if (first) return { first, entry, spots: r.hits, unread: r.unread };

  const gone = Object.keys(old).filter(k => (count[k] || 0) < old[k]);
  if (gone.length && !r.unread)
    addSmall(
      `**${entry.name}** (${entry.dist}): ${gone.length} spot(s) that looked like a hole are gone`,
    );
  const spots = r.hits.filter(h => count[h.key] > (old[h.key] || 0));
  return spots.length ? { first, entry, spots, unread: r.unread } : null;
}

/** The list after the first search, with the code in a file. */
function holesDm(results) {
  const found = results.filter(r => r.spots.length);
  const unread = results.filter(r => r.unread);
  const label = r =>
    r.entry.name + (r.entry.dist === 'stable' ? '' : ` (${r.entry.dist})`);
  const file = found
    .map(
      r =>
        `## ${label(r)}\n${r.entry.source}\n${r.spots.map(s => `- ${s.key}\n    ${s.code}`).join('\n')}`,
    )
    .join('\n\n');
  return {
    content: (
      `🕳️ **Possible holes in BC mods** (${results.length} versions read for the first time)\n` +
      (found.length
        ? `${found.map(r => `• **${label(r)}**: ${r.spots.length}`).join('\n')}\n\n` +
          'These spots may put text from other players into the page without checking it. A hit can also be harmless, someone has to look at the code (it’s in the file). Please keep it private.\n'
        : 'Nothing found.\n') +
      (unread.length
        ? `\n⚠️ Not (completely) read: ${unread.map(r => `${label(r)}, ${r.unread}`).join(' · ')}\n`
        : '') +
      '-# From now on I only tell you about new spots. To warn the Nest: `/modcheck`, then “Warn about mods”.'
    ).slice(0, 2000),
    files: found.length
      ? [{ attachment: Buffer.from(file), name: 'possible-holes.txt' }]
      : [],
    allowedMentions: { parse: [] },
  };
}

//* Warnings by hand

const simple = s => s.toLowerCase().replace(/[^\p{L}\p{N}+]/gu, '');

/** The FUSAM mod someone means: { key, name }, or null. */
function findMod(text) {
  const q = simple(text);
  if (!q) return null;
  const mods = new Map();
  for (const m of Object.values(state().mods || {}))
    if (!mods.has(m.id) || m.dist === 'stable') mods.set(m.id, m);
  const all = [...mods.values()];
  const hit =
    // the id, the whole name, or the parts of "BC+ (Bondage Club Plus)"
    all.find(m =>
      [m.id, m.name, ...m.name.split(/[()]/)].some(n => simple(n) === q),
    ) ||
    (q.length >= 4 &&
      (list => list.length === 1 && list[0])(
        all.filter(m => simple(m.name).includes(q)),
      ));
  return hit ? { key: hit.key, name: hit.name } : null;
}

/** "LSCG, BC+ (some note)" → [{ key, name }]; key null: not in FUSAM. */
function parseMods(text) {
  const found = new Map();
  for (const part of String(text).split(/[,;\n]|\s&\s/)) {
    const written = part.replace(/^[\s•*-]+/, '').trim();
    const short = written.replace(/\s*\(.*$/, '');
    const mod = findMod(written) ||
      findMod(short) || {
        key: null,
        name: plain(short, /[`*~|<>@[\]()\\#]/g)
          .trim()
          .slice(0, 60),
      };
    if (mod.name) found.set(mod.key || simple(mod.name), mod);
  }
  return [...found.values()].slice(0, 25); // Discord's limit for the all-clear menu
}

/**
 * The maintainer knows about a problem in these mods (text: "LSCG, BC+").
 * @returns the finding to post, or null if there's nothing (new) to warn about
 */
function warnAbout(text, note = '') {
  const warned = openWarnings().flatMap(f => stillWarned(f).map(m => m.name));
  const mods = parseMods(text).filter(m => !warned.includes(m.name));
  if (!mods.length) return null;
  const main = state().mods?.[mods.find(m => m.key)?.key];
  return addFinding(
    'critical',
    {
      key: main?.key || '',
      dist: 'stable',
      name: mods.length > 1 ? `${mods.length} mods` : mods[0].name,
      source: mods.length === 1 ? main?.source || '' : '',
      repository: mods.length === 1 ? main?.repository || '' : '',
    },
    ['has a known security problem that isn’t fixed yet'],
    { kind: 'report', mods, note: String(note).trim().slice(0, 500) },
  );
}

/** Go through all of FUSAM once. `inspect` / `getJson` are replaced in tests. */
async function checkAll({
  inspect = modsource.inspect,
  getJson = modsource.json,
} = {}) {
  const manifest = await loadList(getJson);
  if (!Array.isArray(manifest?.addons) || !manifest.addons.length)
    throw new Error(
      'The FUSAM list is empty or looks different than expected.',
    );
  // FUSAM loads everything else, so it's watched too
  const entries = [
    {
      key: 'FUSAM/stable',
      id: 'FUSAM',
      dist: 'stable',
      name: 'FUSAM (the mod loader)',
      author: 'Sidious',
      repository: 'https://gitlab.com/Sidiousious/bc-addon-loader',
      source: `${BASE}/fusam.js`,
    },
    ...inManifest(manifest),
  ];
  const before = Object.keys(state().mods || {});
  // Also after a restart in the middle of the first check
  const first = !state().lastCheck;
  const findings = [];
  const firstLook = [];
  let noMemory = 0;

  for (const entry of entries) {
    const isNew = !first && !before.includes(entry.key);
    const finding = await checkMod(entry, inspect);
    if (finding) findings.push(finding);
    const mod = state().mods?.[entry.key];
    if (isNew && mod) {
      const does = explain(mod.flags);
      addSmall(
        `**${entry.name}** (${entry.dist}) is new in FUSAM${does.length ? `: ${does.join('; ')}` : ''}`,
      );
      if (verdict(mod.flags) === 'red')
        findings.push(
          addFinding('notable', entry, ['is new in FUSAM', ...does]),
        );
    }
    const holes = await checkHoles(entry);
    if (holes?.noMemory) noMemory++;
    else if (holes?.first) firstLook.push(holes);
    else if (holes)
      findings.push(
        addFinding(
          'notable',
          entry,
          ['may have a security hole that other players could use'],
          {
            kind: 'hole',
            spots: holes.spots.slice(0, 3).map(s => s.code),
            more: Math.max(0, holes.spots.length - 3),
          },
        ),
      );
  }
  const listed = new Set(entries.map(e => e.key));
  change(w => {
    for (const key of before) {
      const m = w.mods[key];
      if (!listed.has(key)) {
        w.small.push(`**${m.name}** (${m.dist}) is no longer in FUSAM`);
        delete w.mods[key];
      } else if (
        m.failing &&
        Date.now() - m.failing > 2 * DAY_MS &&
        !m.failingTold
      ) {
        w.small.push(`**${m.name}** (${m.dist}) can’t be loaded for two days`);
        m.failingTold = true;
      } else if (!m.failing) delete m.failingTold;
    }
    w.lastCheck = Date.now();
  });

  findings.push(...(await checkNews(entries)));
  for (const f of findings) await announce(f);
  if (noMemory)
    addSmall(
      `Not enough free memory to search ${noMemory} mod version(s) for holes, I’ll try again`,
    );
  if (firstLook.some(r => r.spots.length || r.unread))
    await maintainer.dm(holesDm(firstLook));
  if (first) {
    const n = Object.keys(state().mods || {}).length;
    await maintainer.dm({
      content:
        `🛡️ **The mod watcher is running.** I know ${n} of ${entries.length} mod versions in FUSAM now and compare them every 6 hours.\n` +
        '-# Only changes from now on count: I assume that today’s versions are fine.',
    });
  }
  return { checked: entries.length, findings };
}

/** Only one check at a time; a second caller gets the running one. */
function check(options) {
  running ||= checkAll(options).finally(() => (running = null));
  return running;
}

//* Telling people

/** Servers with a mod channel: [{ guildId, channelId }] */
const targets = () =>
  Object.keys(db.read(d => d.settings) || {})
    .map(guildId => ({
      guildId,
      channelId: getSetting(guildId, 'modChannelId'),
    }))
    .filter(t => t.channelId);

const fetchChannel = id => client?.channels.fetch(id).catch(() => null);

/** The warning the way members see it. */
function publicCard(f) {
  if (f.kind === 'fix')
    return ui.card({
      title: `🛠️ Security fix: ${f.name}`,
      color: ui.COLORS.primary,
      text:
        (f.note ? `${f.note}\n\n` : '') +
        'The people behind this BC mod fixed a security problem.\n\n' +
        '**What to do:** reload BC, so you get the newest version.',
      footer: ui.NO_GUARANTEE,
    });
  const cleared = f.status === 'cleared';
  const mods = modsOf(f);
  const many = mods.length > 1;
  const help = features.on('hacked')
    ? '\n\nUsed it already and something feels off? `/hacked` helps you, only you can see it.'
    : '';
  return ui.card({
    title: cleared
      ? `✅ All clear: ${f.name}`
      : `⚠️ Careful with ${many ? 'these BC mods' : f.name}`,
    color: cleared
      ? ui.COLORS.success
      : f.level === 'critical'
        ? ui.COLORS.danger
        : ui.COLORS.warning,
    text: cleared
      ? `${f.note ? `${f.note}\n\n` : ''}As far as we can tell, you can use ${many ? 'them' : 'this mod'} again. Reload BC first, so you get the newest version.`
      : (f.note ? `${f.note}\n\n` : '') +
        (many
          ? `They have a known security problem that isn’t fixed yet:\n${mods.map(m => (m.cleared ? `• ~~${m.name}~~ ✅ all clear` : `• **${m.name}**${m.key ? '' : ' (not in FUSAM)'}`)).join('\n')}\n\n`
          : `${f.kind ? 'This BC mod' : 'After its last update this BC mod'}:\n${f.signs.map(s => `• ${s}`).join('\n')}\n\n`) +
        `**What to do:** switch ${many ? 'them' : 'it'} off in FUSAM${mods.some(m => !m.key) ? ' (or wherever you installed it)' : ''} and reload BC, until there’s an all-clear here.` +
        help,
    footer: cleared
      ? ui.NO_GUARANTEE
      : f.auto
        ? `Found automatically, a person is still checking it. ${ui.NO_GUARANTEE}`
        : `Better safe than sorry. ${ui.NO_GUARANTEE}`,
  });
}

// Titles come from strangers: no links, pings or formatting from them
const plain = (s, marks = /[`*_~|<>@[\]()\\#]/g) =>
  s.replace(/:\/\//g, ' ').replace(marks, ' ').replace(/\s+/g, ' ');

/** What's behind security news or a possible hole, only for the maintainer. */
function newsText(f) {
  if (f.kind === 'hole')
    return (
      'After its last update these spots may put text from other players into the page without checking it. It can also be harmless, someone has to look at the code. Please keep it private.\n' +
      f.spots.map(s => `\`\`\`js\n${s.replace(/`/g, "'")}\n\`\`\``).join('') +
      (f.more ? `\n… and ${f.more} more\n` : '\n')
    );
  const lines = f.news.map(
    n =>
      `• ${plain(n.title).slice(0, 120)} (<t:${Math.floor(n.at / 1000)}:R>)${n.url ? `\n  <${n.url}>` : ''}`,
  );
  if (f.kind === 'fix') {
    const changed = state().mods?.[f.key]?.changedAt;
    lines.push(
      changed && changed >= Math.min(...f.news.map(n => n.at))
        ? '📦 I’ve seen a new version in FUSAM since then.'
        : '📦 I haven’t seen a new version in FUSAM since then. Maybe it isn’t out yet, or it was already there when I started.',
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The DM to the maintainer: details, a preview and what to do with it. */
function findingDm(f, { confirm = false } = {}) {
  const button = (action, label, style = ButtonStyle.Secondary) =>
    new ButtonBuilder()
      .setCustomId(`modcheck:${action}:${f.id}`)
      .setLabel(label)
      .setStyle(style);
  const buttons = confirm
    ? [
        button('pingyes', 'Yes, ping @everyone', ButtonStyle.Danger),
        button('back', 'Back'),
      ]
    : f.status === 'open'
      ? [
          button('post', 'Post', ButtonStyle.Primary),
          button('ping', 'Post + @everyone', ButtonStyle.Danger),
          button('note', '✏️ Own sentence'),
          button('ignore', 'Ignore'),
        ]
      : f.status === 'posted'
        ? [
            ...(f.kind === 'fix'
              ? []
              : [button('clear', '✅ All-clear', ButtonStyle.Success)]),
            button('note', '✏️ Own sentence'),
          ]
        : [];
  // A fix for something we warned about: the all-clear is one click away
  const warning =
    f.kind === 'fix' &&
    !confirm &&
    openWarnings()
      .flatMap(w => modsOf(w).map((m, i) => ({ id: w.id, i, ...m })))
      .find(m => m.key && !m.cleared && modId(m.key) === modId(f.key));
  if (warning)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`modcheck:clear:${warning.id}:${warning.i}`)
        .setLabel('✅ All-clear for the warning')
        .setStyle(ButtonStyle.Success),
    );
  // Several mods: the all-clear can also be for some of them
  const left = modsOf(f).filter(m => !m.cleared);
  const menu =
    f.status === 'posted' && left.length > 1
      ? new StringSelectMenuBuilder()
          .setCustomId(`modcheck:clearsome:${f.id}`)
          .setPlaceholder('✅ All-clear only for …')
          .setMinValues(1)
          .setMaxValues(left.length)
          .addOptions(
            modsOf(f).flatMap((m, i) =>
              m.cleared
                ? []
                : [{ label: m.name.slice(0, 100), value: String(i) }],
            ),
          )
      : null;
  const unknown = modsOf(f).filter(m => !m.key);
  const title = {
    hole: '🕳️ **Possible hole',
    fix: '🛠️ **Security fix',
    report: `${f.level === 'critical' ? '🔴' : '🟠'} **Security problem`,
  }[f.kind];
  const status = {
    open: 'Not posted yet. This is what the Nest would see:',
    posted: f.auto ? '📢 **Posted automatically.**' : '📢 **Posted.**',
    ignored: '🙈 **Ignored.** Nobody else was told.',
    cleared: '✅ **All-clear given.**',
  }[f.status];
  return {
    content:
      `${title || (f.level === 'critical' ? '🔴 **Critical' : '🟠 **Notable')}: ${f.name}**\n` +
      (f.news || f.spots ? newsText(f) : '') +
      (unknown.length
        ? `❔ Not in FUSAM, shown the way you wrote it: ${unknown.map(m => m.name).join(', ')}\n`
        : '') +
      (f.source ? `Code: <${f.source}>` : '') +
      `${f.repository ? `\nProject: <${f.repository}>` : ''}\n\n${confirm ? '**Really ping everyone?**' : status}`,
    embeds: [publicCard(f)],
    components: [
      ...(menu ? [[menu]] : []),
      ...(buttons.length ? [buttons] : []),
    ].map(row => new ActionRowBuilder().addComponents(row)),
    allowedMentions: { parse: [] },
  };
}

/** A new finding: post it by itself if it's critical and allowed, then DM. */
async function announce(f) {
  if (f.level === 'critical') {
    for (const t of targets()) {
      const mode = getSetting(t.guildId, 'modAutoPost');
      if (mode !== 'off')
        await post(f.id, {
          only: t,
          everyone: mode === 'everyone',
          auto: true,
        });
    }
  }
  const sent = await maintainer.dm(findingDm(getFinding(f.id)));
  if (!sent)
    console.warn(
      `[Mods] Finding #${f.id} (${f.name}) couldn't be sent to the maintainer`,
    );
}

/**
 * Post a warning in the mod channel(s).
 * @returns {{ posted: number, noPing: boolean }} noPing: not allowed to ping everyone
 */
async function post(id, { everyone = false, auto = false, only = null } = {}) {
  let posted = 0;
  let noPing = false;
  for (const t of only ? [only] : targets()) {
    const channel = await fetchChannel(t.channelId);
    if (!channel) continue;
    const me = channel.guild?.members?.me;
    if (
      everyone &&
      me &&
      channel.permissionsFor?.(me)?.has('MentionEveryone') === false
    )
      noPing = true;
    const f = { ...getFinding(id), auto };
    const msg = await channel
      .send({
        content: everyone ? '@everyone' : undefined,
        embeds: [publicCard(f)],
        allowedMentions: { parse: everyone ? ['everyone'] : [] },
      })
      .catch(e =>
        console.warn(`[Mods] Couldn't post in ${t.channelId}: ${e.message}`),
      );
    if (!msg) continue;
    posted++;
    updateFinding(id, x => {
      x.status = 'posted';
      x.auto = auto;
      x.posts.push({ ...t, messageId: msg.id });
    });
  }
  if (posted) await refreshBoards();
  return { posted, noPing };
}

async function editPosts(f) {
  for (const p of f.posts) {
    const channel = await fetchChannel(p.channelId);
    const msg = await channel?.messages.fetch(p.messageId).catch(() => null);
    await msg?.edit({ embeds: [publicCard(f)] }).catch(() => {});
  }
}

async function setNote(id, note) {
  const f = updateFinding(
    id,
    x => (x.note = String(note).trim().slice(0, 500)),
  );
  if (f?.status === 'posted') await editPosts(f);
  return f;
}

const ignore = id =>
  updateFinding(id, x => {
    if (x.status === 'open') x.status = 'ignored';
  });

/**
 * All-clear: change the old warnings and say so in a new message.
 * `only`: positions in the finding's list of mods, if it's not for all of them
 */
async function clear(id, only = null) {
  const old = getFinding(id);
  if (old?.status !== 'posted') return old;
  const now = modsOf(old).filter(
    (m, i) => !m.cleared && (!only || only.includes(i)),
  );
  if (!now.length) return old;
  const f = updateFinding(id, x => {
    if (x.mods)
      x.mods.forEach((m, i) => {
        if (!only || only.includes(i)) m.cleared = true;
      });
    if (stillWarned(x).length && x.mods) return;
    x.status = 'cleared';
    x.note = ''; // the sentence was about the warning
  });
  await editPosts(f);
  const card = publicCard({
    ...f,
    name: now
      .map(m => m.name)
      .join(', ')
      .slice(0, 200),
    mods: now,
    status: 'cleared',
    note: '',
  });
  for (const channelId of new Set(f.posts.map(p => p.channelId))) {
    const channel = await fetchChannel(channelId);
    await channel
      ?.send({ embeds: [card], allowedMentions: { parse: [] } })
      .catch(() => {});
  }
  await refreshBoards();
  return f;
}

//* The status board: one pinned message per mod channel

function board() {
  const w = state();
  const warnings = openWarnings();
  const n = new Set(Object.values(w.mods || {}).map(m => m.id)).size;
  return {
    embeds: [
      ui.card({
        title: warnings.length
          ? '🔴 BC mods: be careful'
          : '🟢 BC mods: no warnings',
        color: warnings.length ? ui.COLORS.danger : ui.COLORS.success,
        text:
          (warnings.length
            ? `Switch these off for now:\n${[...new Map(warnings.flatMap(f => stillWarned(f).map(m => [m.name, `• **${m.name}** (<t:${Math.floor(f.at / 1000)}:R>)`]))).values()].join('\n')}`
            : 'Nothing suspicious in the latest updates.') +
          `\n\n🔎 \`/modcheck\` checks a mod or a link to a script` +
          (features.on('hacked')
            ? '\n🔒 `/hacked` helps if something went wrong, only you see it'
            : '') +
          `\n\n-# ${n} mods from FUSAM${w.lastCheck ? `, last checked <t:${Math.floor(w.lastCheck / 1000)}:R>` : ', first check is running'}. ` +
          `No warning doesn’t mean “safe”. ${ui.NO_GUARANTEE}`,
      }),
    ],
    allowedMentions: { parse: [] },
  };
}

async function refreshBoards() {
  for (const { guildId, channelId } of targets()) {
    const old = state().boards?.[guildId];
    const oldChannel = old && (await fetchChannel(old.channelId));
    const oldMsg = await oldChannel?.messages
      .fetch(old.messageId)
      .catch(() => null);
    if (oldMsg && old.channelId === channelId) {
      await oldMsg.edit(board()).catch(() => {});
      continue;
    }
    const channel = await fetchChannel(channelId);
    const msg = await channel
      ?.send(board())
      .catch(e => console.warn(`[Mods] Couldn't post the board: ${e.message}`));
    if (!msg) continue;
    await msg.pin?.().catch(() => {}); // needs "Pin Messages"; fine without
    await oldMsg?.delete?.().catch(() => {}); // the channel was changed
    change(w => (w.boards[guildId] = { channelId, messageId: msg.id }));
  }
}

//* Jobs

async function sendDigest() {
  const w = state();
  if (!w.small?.length || Date.now() - (w.lastDigest || 0) < DAY_MS) return;
  const lines = w.small.slice(0, 20).map(s => `• ${s}`);
  if (w.small.length > 20) lines.push(`… and ${w.small.length - 20} more`);
  const sent = await maintainer.dm({
    content: `🗞️ **BC mods, small stuff**\n${lines.join('\n')}`.slice(0, 1900),
    allowedMentions: { parse: [] },
  });
  if (sent)
    change(x => {
      x.small = [];
      x.lastDigest = Date.now();
    });
}

async function tick() {
  // Nobody to tell: no need to check
  if (!maintainer.maintainerId() && !targets().length) return;
  if (Date.now() - (state().lastCheck || 0) >= EVERY_MS) {
    await check();
    await sendDigest();
  }
  await refreshBoards();
}

/**
 * Is the FUSAM list there? If not (just switched on), the first check starts
 * right away instead of at the next tick.
 */
function ready() {
  if (state().lastCheck) return true;
  check()
    .then(refreshBoards)
    .catch(e => console.error('[Mod watcher] First check failed:', e));
  return false;
}

/** Called once when the bot is ready. */
function startModwatch(c) {
  client = c;
  runEvery('Mod watcher', 30, features.only('modcheck', tick));
}

//* For /modcheck

/** Mods whose name or id contains the text: [{ name, value }] (value: the id) */
function search(text) {
  const q = String(text || '')
    .trim()
    .toLowerCase();
  const byId = new Map();
  for (const m of Object.values(state().mods || {})) byId.set(m.id, m.name);
  return [...byId]
    .filter(([id, name]) => `${id} ${name}`.toLowerCase().includes(q))
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([id, name]) => ({ name, value: id }));
}

/** All versions of a mod, and its open warnings. */
function info(id) {
  const versions = Object.values(copy(state().mods) || {}).filter(
    m => m.id === id,
  );
  const keys = versions.map(v => v.key);
  return versions.length
    ? {
        versions,
        warnings: copy(
          openWarnings().filter(f =>
            stillWarned(f).some(m => keys.includes(m.key)),
          ),
        ),
      }
    : null;
}

module.exports = {
  startModwatch,
  ready,
  check,
  compare,
  ownerOf,
  getFinding,
  findingDm,
  post,
  setNote,
  ignore,
  clear,
  refreshBoards,
  sendDigest,
  search,
  info,
  warnAbout,
  parseMods,
};
