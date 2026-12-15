// 🛡️ The BC mod watcher: every 6 hours it downloads every mod in FUSAM (the
// mod list most people use for Bondage Club), compares it with last time and
// tells the maintainer (MAINTAINER_ID) by DM when something looks wrong.
//
// - critical: several bad signs together. Goes to the mod channel by itself
//   if /settings mods autopost: is on, and to the maintainer either way.
// - notable: one sign. Only the maintainer, who decides with buttons.
// - small stuff: once a day in one DM.
// Only *changes* count: what a mod has always done is its normal.
//
// Nothing is run, only read (services/modscan.js). Stored are addresses,
// counts and checksums, never the code and nothing about members.
//
// Data: data.modwatch = { lastCheck, lastDigest, nextId,
//   mods: { 'WCE/stable': { id, dist, name, author, repository, source, hash,
//           flags, hosts, versions, missing, checkedAt, changedAt, failing } },
//   findings: { id: { id, level, key, name, signs, at, status, note, auto,
//               posts: [{ guildId, channelId, messageId }] } },
//   small: [text], boards: { guildId: { channelId, messageId } } }
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const db = require('../utils/db');
const ui = require('../utils/ui');
const { runEvery } = require('../utils/schedule');
const { getSetting } = require('./settings');
const features = require('./features');
const maintainer = require('./maintainer');
const modsource = require('./modsource');
const { verdict, explain } = require('./modscan');

const BASE = 'https://sidiousious.gitlab.io/bc-addon-loader';
const EVERY_MS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const KEEP_FINDINGS = 100;

// Plain links in texts and menus, not places a mod would send something to
const HARMLESS =
  /(?:^|\.)(?:w3\.org|github\.com|gitlab\.com|gitgud\.io|npmjs\.com|mozilla\.org|discord\.gg|bondageprojects\.com|bondage-europe\.com|bondage-asia\.com|elementfx\.com|gnu\.org|wikipedia\.org)$/;

let client = null;
let running = null;

const copy = x => (x ? JSON.parse(JSON.stringify(x)) : x);
const state = () => db.read(d => d.modwatch) || {};
const getFinding = id => copy(state().findings?.[id]) || null;
const openWarnings = () =>
  Object.values(state().findings || {}).filter(f => f.status === 'posted');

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

const inManifest = data =>
  data.addons.flatMap(a =>
    (a.versions || []).map(v => ({
      key: `${a.id}/${v.distribution}`,
      id: String(a.id),
      dist: String(v.distribution),
      name: String(a.name || a.id).slice(0, 80),
      author: String(a.author || '?').slice(0, 80),
      repository: String(a.repository || ''),
      source: String(v.source),
    })),
  );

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

function addFinding(level, entry, signs) {
  return copy(
    change(w => {
      const id = (w.nextId = (w.nextId || 0) + 1);
      const keys = Object.keys(w.findings);
      for (const k of keys.slice(
        0,
        Math.max(0, keys.length - KEEP_FINDINGS + 1),
      ))
        if (w.findings[k].status !== 'posted') delete w.findings[k];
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
      });
    }),
  );
}

/** Go through all of FUSAM once. `inspect` / `getJson` are replaced in tests. */
async function checkAll({
  inspect = modsource.inspect,
  getJson = modsource.json,
} = {}) {
  const manifest = await getJson(`${BASE}/manifest.json`);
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

  for (const f of findings) await announce(f);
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
  const cleared = f.status === 'cleared';
  const help = features.on('hacked')
    ? '\n\nUsed it already and something feels off? `/hacked` helps you, only you can see it.'
    : '';
  return ui.card({
    title: cleared ? `✅ All clear: ${f.name}` : `⚠️ Careful with ${f.name}`,
    color: cleared
      ? ui.COLORS.success
      : f.level === 'critical'
        ? ui.COLORS.danger
        : ui.COLORS.warning,
    text: cleared
      ? `${f.note ? `${f.note}\n\n` : ''}As far as we can tell, you can use this mod again.`
      : (f.note ? `${f.note}\n\n` : '') +
        `After its last update this BC mod:\n${f.signs.map(s => `• ${s}`).join('\n')}\n\n` +
        '**What to do:** switch it off in FUSAM and reload BC, until there’s an all-clear here.' +
        help,
    footer: cleared
      ? ui.NO_GUARANTEE
      : f.auto
        ? `Found automatically, a person is still checking it. ${ui.NO_GUARANTEE}`
        : `Better safe than sorry. ${ui.NO_GUARANTEE}`,
  });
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
            button('clear', '✅ All-clear', ButtonStyle.Success),
            button('note', '✏️ Own sentence'),
          ]
        : [];
  const status = {
    open: 'Not posted yet. This is what the Nest would see:',
    posted: f.auto ? '📢 **Posted automatically.**' : '📢 **Posted.**',
    ignored: '🙈 **Ignored.** Nobody else was told.',
    cleared: '✅ **All-clear given.**',
  }[f.status];
  return {
    content:
      `${f.level === 'critical' ? '🔴 **Critical' : '🟠 **Notable'}: ${f.name}**\n` +
      `Code: <${f.source}>${f.repository ? `\nProject: <${f.repository}>` : ''}\n\n${confirm ? '**Really ping everyone?**' : status}`,
    embeds: [publicCard(f)],
    components: buttons.length
      ? [new ActionRowBuilder().addComponents(buttons)]
      : [],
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

/** All-clear: change the old warnings and say so in a new message. */
async function clear(id) {
  if (getFinding(id)?.status !== 'posted') return getFinding(id);
  // The sentence was about the warning
  const f = updateFinding(id, x => {
    x.status = 'cleared';
    x.note = '';
  });
  await editPosts(f);
  for (const channelId of new Set(f.posts.map(p => p.channelId))) {
    const channel = await fetchChannel(channelId);
    await channel
      ?.send({ embeds: [publicCard(f)], allowedMentions: { parse: [] } })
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
            ? `Switch these off for now:\n${warnings.map(f => `• **${f.name}** (<t:${Math.floor(f.at / 1000)}:R>)`).join('\n')}`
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
        warnings: copy(openWarnings().filter(f => keys.includes(f.key))),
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
};
