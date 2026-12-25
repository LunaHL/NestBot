// 🧩 The puzzle page (test): someone sends NestBot a picture by DM, it waits
// for its day and then goes out in the puzzle channel as a jigsaw on NestBot's
// own web page (services/puzzleWeb.js). By DM, because admins see every channel:
// before its day they only get to know the day and who sent it, never the
// picture. Whoever puzzles gets a message of their own in the channel with
// their progress, where the others can tickle, blindfold or chain them.
// Solving it on its day gives the same coins, bonus and streak as the Puzzle of
// the Day (services/puzzle.js), which runs on next to it.
//
// Who may join and send pictures: everyone who can see the puzzle channel.
// Members have one picture waiting at a time and pick free days; only admins
// can take a day that's taken. Set the channel with /admin puzzle page channel:
// (feature "puzzlepage", off by default).
//
// Data: data.puzzlePage = {
//   channels: { guildId: channelId }, nextId,
//   puzzles: { id: { guildId, date, channelId, messageId (null: still waiting),
//     by: { id, name }, image, type, width, height, seed, level, at,
//     started: { userId: ms }, solved: { userId: { seconds, at } },
//     peeked: { userId: true },                        paid to see the picture
//     players: { userId: { messageId, live, progress } } } },   their messages
//   `solved` also has `coins` if it counted (solved on its day).
//   links: { token: { guildId, userId, lastUsed } },   personal links
//   calm: { userId: true } }                           doesn't want sabotage
// Pictures: data/archive/puzzle-images/ (kept for the album; `archive` is left
// alone by the daily backup and by restore).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const db = require('../utils/db');
const { DATA_DIR } = require('../utils/paths');
const { cleanImage } = require('../utils/cleanImage');
const { safeFetch } = require('../utils/safeFetch');
const { isAdmin, denyNonAdmin } = require('../utils/permissions');
const { runEvery } = require('../utils/schedule');
const { localDate } = require('../utils/time');
const {
  prettyDate,
  giveReward,
  DIFFICULTIES,
  FIRST_SOLVER_BONUS,
} = require('./puzzle');
const achievements = require('./achievements');
const { on } = require('./features');
const nestcoins = require('./nestcoins');

const IMAGE_DIR = path.join(DATA_DIR, 'archive', 'puzzle-images');
const MAX_BYTES = 10 * 1048576;
const LINK_DAYS = 7; // a personal link ends this long after its last use
const GONE_MS = 40000; // no sign of life for this long: not puzzling any more
const REFRESH_MS = 15000; // the card is updated this often while someone puzzles
const DARK_MS = 45000;
const TICKLE_MS = 12000; // 8 s on the page, plus the way there

// peek: what a look at the whole picture costs (null: not possible)
const LEVELS = {
  easy: { label: 'Easy', emoji: '🟢', pieces: 54, peek: 1000 },
  medium: { label: 'Medium', emoji: '🟡', pieces: 96, peek: 1000 },
  hard: { label: 'Hard', emoji: '🔴', pieces: 150, peek: 10000 },
  special: { label: 'Special', emoji: '🌟', pieces: 294, peek: null },
};
const HITS = {
  tickle: { label: 'Tickle', emoji: '🪶', done: 'Tickled' },
  dark: { label: 'Blindfold', emoji: '🙈', done: 'Blindfolded' },
  chain: { label: 'Chain pieces', emoji: '⛓️', done: 'Chained' },
};
const MEDALS = ['🥇', '🥈', '🥉'];

let client = null;
// Who is puzzling right now, only in memory: userId → { id, progress, movedAt,
// seenAt, effects: { dark: until, … }, hits: [not delivered yet] }
const live = new Map();
const logs = new Map(); // `${puzzle id}:${userId}` → last lines on their message
const cards = new Map(); // same key, or puzzle id → the message as last sent

const store = () => db.read(d => d.puzzlePage) || {};
const change = fn =>
  db.perform(d => {
    const s = (d.puzzlePage ||= {});
    s.channels ||= {};
    s.puzzles ||= {};
    s.links ||= {};
    s.calm ||= {};
    return fn(s);
  });
const getPuzzle = id =>
  Object.hasOwn(store().puzzles || {}, id) ? store().puzzles[id] : null;
const channelOf = guildId => store().channels?.[guildId] || null;
const isCalm = userId => !!store().calm?.[userId];
const pageUrl = () => (process.env.PUZZLE_URL || '').trim().replace(/\/+$/, '');

/** The real number of pieces: the page cuts the picture the same way. */
function pieceCount({ level, width, height }) {
  const n = LEVELS[level].pieces;
  const cols = Math.max(2, Math.round(Math.sqrt((n * width) / height)));
  return cols * Math.max(2, Math.round(n / cols));
}

function setChannel(guildId, channelId) {
  change(s => {
    s.channels[guildId] = channelId;
  });
}

// ---------- Personal links ----------

/** The person's token. `fresh`: a new one, the old link stops working. */
function tokenFor(guildId, userId, fresh = false) {
  return change(s => {
    const now = Date.now();
    let token = null;
    for (const [t, l] of Object.entries(s.links)) {
      const mine = l.userId === userId && l.guildId === guildId;
      if (now - l.lastUsed > LINK_DAYS * 864e5 || (mine && fresh))
        delete s.links[t];
      else if (mine) token = t;
    }
    token ||= crypto.randomBytes(16).toString('hex');
    s.links[token] = { guildId, userId, lastUsed: now };
    return token;
  });
}

async function memberOf(guildId, userId) {
  const members = client?.guilds.cache.get(guildId)?.members;
  return (
    members?.cache.get(userId) ||
    (await members?.fetch(userId).catch(() => null)) ||
    null
  );
}

/** Admin there? For DMs, where an interaction knows nothing about the server. */
const isAdminOf = async (guildId, userId) =>
  !!(await memberOf(guildId, userId))?.permissions.has(
    PermissionFlagsBits.Administrator,
  );

/** Can this person see the puzzle channel right now? */
async function mayJoin(guildId, userId) {
  const channel = client?.guilds.cache
    .get(guildId)
    ?.channels.cache.get(channelOf(guildId));
  const member = channel && (await memberOf(guildId, userId));
  return !!(
    member &&
    channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)
  );
}

/** { guildId, userId } for a valid token, else null. */
async function whoIs(token) {
  if (!on('puzzlepage') || !/^[0-9a-f]{32}$/.test(token)) return null;
  const links = store().links || {};
  const link = Object.hasOwn(links, token) ? links[token] : null;
  const now = Date.now();
  if (!link || now - link.lastUsed > LINK_DAYS * 864e5) return null;
  if (!(await mayJoin(link.guildId, link.userId))) return null;
  if (now - link.lastUsed > 3600e3)
    change(s => {
      if (s.links[token]) s.links[token].lastUsed = now;
    });
  return { guildId: link.guildId, userId: link.userId };
}

// ---------- What the page asks for ----------

/** A puzzle this person may open, or null. Before its day: only who sent it. */
function puzzleFor(who, id) {
  const p = getPuzzle(id);
  return p?.guildId === who.guildId && (p.messageId || p.by.id === who.userId)
    ? p
    : null;
}

/** What a look at the whole picture costs them now. 0: free, null: impossible. */
function peekPrice(p, { guildId, userId }) {
  const price = LEVELS[p.level].peek;
  const free =
    !p.messageId || // their own picture
    p.solved[userId] ||
    p.peeked?.[userId] ||
    nestcoins.isFreeMode(guildId);
  return price && free ? 0 : price;
}

/** Pay for the look, once per puzzle. Returns { ok } or { error }. */
function peek(who, id) {
  const p = puzzleFor(who, id);
  if (!p) return null;
  const price = peekPrice(p, who);
  if (price === null) return { error: 'none' };
  if (!nestcoins.pay(who.guildId, who.userId, price).ok)
    return { error: 'poor' };
  if (price)
    change(s => {
      (s.puzzles[id].peeked ||= {})[who.userId] = true;
    });
  return { ok: true };
}

function openPuzzle(who, id) {
  const p = puzzleFor(who, id);
  if (!p) return null;
  // A test run before its day. Other cuts, so the page starts afresh later
  if (!p.messageId)
    return {
      pieces: LEVELS[p.level].pieces,
      seed: p.seed + 1,
      solved: false,
      peek: peekPrice(p, who),
    };
  const solved = p.solved[who.userId] || null;
  if (!p.started[who.userId])
    change(s => {
      s.puzzles[id].started[who.userId] = Date.now();
    });
  // Reloading the page doesn't end a sabotage
  const me = live.get(who.userId);
  const effects = me?.id === id && !solved ? me.effects : {};
  return {
    pieces: LEVELS[p.level].pieces,
    seed: p.seed,
    solved: !!solved,
    peek: peekPrice(p, who),
    balance: nestcoins.getBalance(who.guildId, who.userId),
    dark: Math.max(0, (effects.dark || 0) - Date.now()),
    chain: !!effects.chain,
  };
}

const imageFile = p => path.join(IMAGE_DIR, p.image);

/** Newest first. A gap says nothing about the picture. */
function album(who) {
  return Object.entries(store().puzzles || {})
    .filter(([, p]) => p.guildId === who.guildId && p.messageId)
    .sort(([, a], [, b]) => b.at - a.at)
    .map(([id, p]) => {
      const solved = p.solved[who.userId];
      return solved
        ? {
            id,
            at: p.at,
            by: p.by.name,
            pieces: pieceCount(p),
            seconds: solved.seconds,
          }
        : { id, at: p.at };
    });
}

const EVENTS = {
  slip: '🪶 A piece jumped out of their hand!',
  unchained: '🔓 They broke free.',
  nochain: '⛓️ Too few loose pieces left to chain.',
};

/** Sign of life from the page, every few seconds. Returns what hits them. */
function ping(who, id, { progress, moved, events }) {
  const p = puzzleFor(who, id);
  if (!p?.messageId || p.solved[who.userId]) return { hits: [] };
  const now = Date.now();
  let me = live.get(who.userId);
  const isNew = me?.id !== id;
  if (isNew) {
    if (me) leave(who.userId);
    me = { id, movedAt: now, effects: {}, hits: [] };
    live.set(who.userId, me);
  }
  me.seenAt = now;
  me.progress = Math.max(0, Math.min(99, Math.floor(Number(progress)) || 0));
  if (moved) me.movedAt = now;
  const known = (Array.isArray(events) ? events : [])
    .slice(0, 5)
    .filter(e => Object.hasOwn(EVENTS, e));
  for (const e of known) {
    if (e !== 'slip') delete me.effects.chain;
    addLog(id, who.userId, EVENTS[e]);
  }
  if (isNew || known.length) updatePlayer(id, who.userId);
  return { hits: me.hits.splice(0) };
}

/**
 * The last piece. Returns { place, seconds, coins, streak } (no coins after the
 * puzzle's own day) or { error: 'fast' }.
 */
function finish(who, id, seconds) {
  const p = puzzleFor(who, id);
  if (!p) return null;
  if (!p.messageId) return { trial: true };
  const place = () => Object.keys(getPuzzle(id).solved).indexOf(who.userId) + 1;
  const before = p.solved[who.userId];
  if (before) return { place: place(), seconds: before.seconds, again: true };
  const since = (Date.now() - (p.started[who.userId] || Date.now())) / 1000;
  if (since < pieceCount(p)) return { error: 'fast' };
  const time = Math.round(
    Math.max(1, Math.min(since, Number(seconds) || since)),
  );
  const today = p.date === localDate(0);
  let got = {};
  db.perform(d => {
    const { solved } = d.puzzlePage.puzzles[id];
    solved[who.userId] = { seconds: time, at: Date.now() };
    if (!today) return;
    got = giveReward(
      d,
      who.guildId,
      who.userId,
      DIFFICULTIES[p.level].reward,
      Object.keys(solved).length,
    );
    solved[who.userId].coins = got.reward;
  });
  live.delete(who.userId);
  updatePlayer(id, who.userId);
  refresh(id);
  if (today)
    inChat(async () =>
      achievements.announce(await client.channels.fetch(p.channelId), [
        who.userId,
      ]),
    ).catch(e => console.error('[PuzzlePage] Achievements:', e.message));
  return {
    place: place(),
    seconds: time,
    coins: got.reward || 0,
    streak: got.streak || 0,
  };
}

// ---------- The card ----------

function addLog(id, userId, line) {
  const key = `${id}:${userId}`;
  logs.set(key, [...(logs.get(key) || []), line].slice(-4));
}
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
/** What we know about someone who is on this puzzle right now, or null. */
function playing(id, userId) {
  const l = live.get(userId);
  return l?.id === id && Date.now() - l.seenAt < GONE_MS ? l : null;
}
const button = (id, label, emoji, style = ButtonStyle.Secondary) =>
  new ButtonBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setEmoji(emoji)
    .setStyle(style);

function card(id) {
  const p = getPuzzle(id);
  const solved = Object.entries(p.solved).map(
    ([userId, r], i) =>
      `${MEDALS[i] || '✅'} <@${userId}> in ${clock(r.seconds)}`,
  );
  const embed = new EmbedBuilder()
    .setColor(0xf3b63a)
    .setTitle(`🧩 Puzzle #${id}`)
    .setDescription(
      `${LEVELS[p.level].emoji} **${pieceCount(p)} pieces** · picture by <@${p.by.id}>` +
        (p.date
          ? `\n💰 **${DIFFICULTIES[p.level].reward}** NestCoins on ${prettyDate(p.date)} · ${FIRST_SOLVER_BONUS.map((b, i) => `${MEDALS[i]} +${b}`).join(' ')}`
          : ''),
    )
    .setFooter({
      text: '🔥 Solve daily for a streak bonus. Send me a picture by DM to make a puzzle!',
    });
  if (solved.length)
    embed.addFields({
      name: 'Solved',
      value: solved.join('\n').slice(0, 1024),
    });
  const rows = [
    new ActionRowBuilder().addComponents(
      button(`pz:play:${id}`, 'Play', '🧩', ButtonStyle.Success),
      button(`pz:del:${id}`, 'Remove', '🗑️'),
    ),
  ];
  return {
    embeds: [embed],
    components: rows,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** Update the card in Discord, if anything on it changed. */
async function refresh(id) {
  const p = getPuzzle(id);
  if (!p?.messageId) return;
  const payload = card(id);
  const text = JSON.stringify(payload);
  if (cards.get(id) === text) return;
  cards.set(id, text);
  try {
    const channel = await client.channels.fetch(p.channelId);
    const message = await channel.messages.fetch(p.messageId);
    await message.edit(payload);
  } catch (e) {
    cards.delete(id); // try again next time
    console.error(`[PuzzlePage] Card #${id} not updated:`, e.message);
  }
}

// ---------- One message per person who puzzles ----------

/** One after the other, so nothing overtakes. A failed job doesn't stop it. */
function serial() {
  let line = Promise.resolve();
  return job => {
    const result = line.then(job);
    line = result.catch(() => {});
    return result;
  };
}
const inChat = serial();

function playerCard(id, userId) {
  const p = getPuzzle(id);
  const now = playing(id, userId);
  const solved = p.solved[userId];
  const embed = new EmbedBuilder().setColor(0xf3b63a);
  const rows = [];
  if (solved) {
    const place = Object.keys(p.solved).indexOf(userId);
    embed.setDescription(
      `${MEDALS[place] || '✅'} <@${userId}> finished puzzle #${id} in **${clock(solved.seconds)}**` +
        (solved.coins ? ` · 💰 +${solved.coins}` : ''),
    );
  } else if (now) {
    const full = Math.round(now.progress / 10);
    embed.setDescription(
      [
        `🧩 <@${userId}> is on puzzle #${id}, ${Date.now() - now.movedAt < 30000 ? 'moving pieces' : 'having a rest'}`,
        `${'▰'.repeat(full)}${'▱'.repeat(10 - full)} **${now.progress}%**`,
        ...(isCalm(userId) ? ['🕊️ No sabotage, please'] : []),
        ...(logs.get(`${id}:${userId}`) || []),
      ].join('\n'),
    );
    if (!isCalm(userId))
      rows.push(
        new ActionRowBuilder().addComponents(
          Object.entries(HITS).map(([key, h]) =>
            button(`pz:hit:${id}:${key}:${userId}`, h.label, h.emoji),
          ),
        ),
      );
  } else {
    const { progress } = p.players[userId];
    embed.setDescription(
      `💤 <@${userId}> is taking a break from puzzle #${id}${progress ? ` at **${progress}%**` : ''}`,
    );
  }
  return {
    embeds: [embed],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

/** Post or update someone's message, if anything on it changed. */
const updatePlayer = (id, userId) =>
  inChat(async () => {
    const p = getPuzzle(id);
    if (!p?.messageId) return;
    const mine = p.players?.[userId] && { ...p.players[userId] }; // as it was
    const solved = p.solved[userId];
    const now = !solved && !!playing(id, userId);
    if (!mine && !now && !solved) return;
    const key = `${id}:${userId}`;
    const payload = playerCard(id, userId);
    const text = JSON.stringify(payload);
    if (mine && mine.live === now && cards.get(key) === text) return;
    const remember = values =>
      change(s => {
        if (s.puzzles[id])
          Object.assign(
            ((s.puzzles[id].players ||= {})[userId] ||= {}),
            values,
          );
      });
    try {
      const channel = await client.channels.fetch(p.channelId);
      if (!mine || (now && !mine.live)) {
        // Back after a break: a new message, so the others notice
        const sent = await channel.send(payload);
        remember({ messageId: sent.id, live: now });
        if (mine) await dropMessage(channel, mine.messageId);
      } else {
        const message = await channel.messages.fetch(mine.messageId);
        await message.edit(payload);
        if (mine.live !== now) remember({ live: now });
      }
      cards.set(key, text);
    } catch (e) {
      cards.delete(key); // try again next time
      if (e.code === 10008)
        // someone deleted the message: they get a new one
        change(s => {
          delete s.puzzles[id]?.players?.[userId];
        });
      else console.error(`[PuzzlePage] Message for #${id} failed:`, e.message);
    }
  });

const dropMessage = (channel, messageId) =>
  channel.messages
    .fetch(messageId)
    .then(m => m.delete())
    .catch(() => {}); // gone already

/** They closed the page, or opened another puzzle. */
function leave(userId) {
  const { id, progress } = live.get(userId);
  live.delete(userId);
  change(s => {
    const mine = s.puzzles[id]?.players?.[userId];
    if (mine) mine.progress = progress;
  });
  return updatePlayer(id, userId);
}

/** Every 15 s: everyone's progress, and who left. */
async function tick() {
  for (const [userId, l] of live)
    await (Date.now() - l.seenAt >= GONE_MS
      ? leave(userId)
      : updatePlayer(l.id, userId));
}

// ---------- Pictures by DM, and the days they wait for ----------

const isPicture = a =>
  a.contentType?.startsWith('image/') ||
  /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(a.name || '');

/** [id, puzzle] of everything that still waits for its day, next one first. */
const waiting = guildId =>
  Object.entries(store().puzzles || {})
    .filter(([, p]) => p.guildId === guildId && !p.messageId)
    .sort(([, a], [, b]) => a.date.localeCompare(b.date));
/**
 * [id, puzzle] of the (other) puzzle on that day, or []. After a missed day a
 * waiting one can share it with the one that's out: that one counts then.
 */
function puzzleOn(guildId, date, except) {
  const found = Object.entries(store().puzzles || {}).filter(
    ([id, p]) => p.guildId === guildId && p.date === date && id !== except,
  );
  return found.find(([, p]) => p.messageId) || found[0] || [];
}
function nextFreeDay(guildId) {
  let i = 1; // from tomorrow, so there's time to change something
  while (puzzleOn(guildId, localDate(i))[1]) i++;
  return localDate(i);
}

// One after the other: two pictures never get the same day, a puzzle never goes
// out twice, and there's never more than one picture in memory
const inLine = serial();

/** A DM to NestBot: every picture becomes a puzzle on the next free day. */
const onDm = message => inLine(() => receive(message));

async function receive(message) {
  const pictures = [...message.attachments.values()].filter(isPicture);
  if (!pictures.length) return;
  const me = message.author.id;
  const say = content =>
    message.reply({
      content,
      allowedMentions: { parse: [], repliedUser: false },
    });
  // shortcut: the first server that fits, fine while NestBot is in one server
  let guildId = null;
  for (const g of Object.keys(store().channels || {}))
    if (!guildId && (await mayJoin(g, me))) guildId = g;
  if (!guildId) return say('❌ I can’t take puzzle pictures from you.');
  const admin = await isAdminOf(guildId, me);

  for (const a of pictures) {
    const mine = waiting(guildId).find(([, p]) => p.by.id === me)?.[1];
    if (mine && !admin)
      return say(
        `⏳ Your puzzle for **${prettyDate(mine.date)}** is still waiting. You can send the next picture once it’s out, or remove it first.`,
      );
    let picture = null;
    let why = 'Only PNG and JPG pictures work (up to 40 megapixels).';
    if (a.size > MAX_BYTES) why = 'The picture is too big (over 10 MB).';
    else
      try {
        picture = cleanImage(await module.exports.download(a.url));
      } catch (e) {
        console.error('[PuzzlePage] Picture not loaded:', e.message);
        why = 'I couldn’t load the picture. Please send it again.';
      }
    if (!picture) await say(`❌ ${why}`);
    else
      await message.reply(
        waitingCard(addPuzzle(guildId, message.author, picture), admin),
      );
  }
}

/** What the sender gets by DM: the day, the difficulty, test run, remove. */
function waitingCard(id, admin) {
  const p = getPuzzle(id);
  const days = [];
  for (let i = 0; i < 25; i++) {
    const date = localDate(i);
    const [, taken] = puzzleOn(p.guildId, date, id);
    if (taken && (!admin || taken.messageId)) continue;
    days.push({
      label: i ? prettyDate(date) : 'Today (goes out right away)',
      value: date,
      default: date === p.date,
      ...(taken && {
        description:
          `Taken: ${taken.by.name}’s puzzle moves to the next free day`.slice(
            0,
            100,
          ),
      }),
    });
  }
  const rows = [
    new ActionRowBuilder().addComponents(
      Object.entries(LEVELS).map(([key, l]) =>
        button(
          `pz:level:${id}:${key}`,
          l.label,
          l.emoji,
          key === p.level ? ButtonStyle.Primary : ButtonStyle.Secondary,
        ),
      ),
    ),
    new ActionRowBuilder().addComponents(
      button(`pz:try:${id}`, 'Try it', '🧩'),
      button(`pz:del:${id}`, 'Remove', '🗑️'),
    ),
  ];
  if (days.length)
    rows.splice(
      1,
      0,
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`pz:day:${id}`)
          .setPlaceholder('Another day')
          .addOptions(days),
      ),
    );
  return {
    content:
      `✅ Puzzle for **${prettyDate(p.date)}** · ${pieceCount(p)} pieces` +
      '\n🤫 Until then nobody sees the picture. Admins only see the day and that it’s from you.' +
      (Math.max(p.width, p.height) < 1000
        ? '\n⚠️ The picture is small, it will look blurry when people zoom in.'
        : ''),
    components: rows,
    allowedMentions: { parse: [], repliedUser: false },
  };
}

/** For /admin puzzle queue: days and senders, nothing about the pictures. */
function queueView(guildId) {
  const list = waiting(guildId).slice(0, 25);
  const embed = new EmbedBuilder()
    .setColor(0xf3b63a)
    .setTitle('🧩 Puzzle page')
    .setDescription(
      list
        .map(
          ([, p]) =>
            `**${prettyDate(p.date)}** · ${LEVELS[p.level].emoji} ${LEVELS[p.level].label} · from <@${p.by.id}>`,
        )
        .join('\n') || 'Nothing is waiting.',
    )
    .setFooter({ text: 'New ones: send me a picture by DM' });
  return {
    embeds: [embed],
    components: list.length
      ? [
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId('pz:drop')
              .setPlaceholder('Remove a puzzle')
              .addOptions(
                list.map(([id, p]) => ({
                  label: `${prettyDate(p.date)}, from ${p.by.name}`.slice(
                    0,
                    100,
                  ),
                  value: id,
                })),
              ),
          ),
        ]
      : [],
  };
}

const tell = (userId, content) =>
  client.users
    .fetch(userId)
    .then(u => u.send(content))
    .catch(() => {}); // DMs closed

/** Put a puzzle on a day. Returns what went wrong, or null. */
async function setDay(id, date, admin) {
  const p = getPuzzle(id);
  if (!p || p.messageId) return null; // removed or out by now
  const [otherId, other] = puzzleOn(p.guildId, date, id);
  if (date < localDate(0) || (other && (other.messageId || !admin)))
    return '❌ That day isn’t free any more. Please pick another one.';
  change(s => {
    s.puzzles[id].date = date;
  });
  if (other) {
    const next = nextFreeDay(p.guildId);
    change(s => {
      s.puzzles[otherId].date = next;
    });
    if (other.by.id !== p.by.id)
      await tell(
        other.by.id,
        `📅 An admin needed the day of your puzzle. It now comes on **${prettyDate(next)}**.`,
      );
  }
  return null;
}

/** Post the puzzle that's due, one a day per server. Missed days catch up. */
async function postDue() {
  if (!on('puzzlepage')) return;
  const today = localDate(0);
  for (const [guildId, channelId] of Object.entries(store().channels || {})) {
    if (puzzleOn(guildId, today)[1]?.messageId) continue;
    const [id, p] = waiting(guildId)[0] || [];
    if (!p || p.date > today) continue;
    try {
      const channel = await client.channels.fetch(channelId);
      const sent = await channel.send(card(id));
      const kept = change(s => {
        // removed in the meantime
        if (!s.puzzles[id]) return false;
        return Object.assign(s.puzzles[id], {
          date: today,
          channelId,
          messageId: sent.id,
          at: Date.now(),
        });
      });
      if (!kept) await sent.delete();
    } catch (e) {
      console.error(`[PuzzlePage] Puzzle #${id} not posted:`, e.message);
    }
  }
}

const download = async url =>
  (await safeFetch(url, { maxBytes: MAX_BYTES })).body;

function addPuzzle(guildId, author, { data, type, width, height }) {
  const image = `${crypto.randomBytes(12).toString('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`;
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  fs.writeFileSync(path.join(IMAGE_DIR, image), data);
  const date = nextFreeDay(guildId);
  return change(s => {
    const id = String((s.nextId = (s.nextId || 0) + 1));
    s.puzzles[id] = {
      guildId,
      date,
      channelId: null,
      messageId: null,
      // Not the server nickname: people can buy each other silly ones
      by: {
        id: author.id,
        name: author.globalName || author.username,
      },
      image,
      type,
      width,
      height,
      seed: crypto.randomInt(1e9),
      level: 'medium',
      at: Date.now(),
      started: {},
      solved: {},
    };
    return id;
  });
}

function removePuzzle(id) {
  const p = getPuzzle(id);
  fs.rmSync(imageFile(p), { force: true });
  change(s => {
    delete s.puzzles[id];
  });
  for (const [userId, l] of live) if (l.id === id) live.delete(userId);
  cards.delete(id);
  for (const [userId, { messageId }] of Object.entries(p.players || {})) {
    logs.delete(`${id}:${userId}`);
    cards.delete(`${id}:${userId}`);
    inChat(async () =>
      dropMessage(await client.channels.fetch(p.channelId), messageId),
    ).catch(() => {});
  }
}

// ---------- Buttons ("pz:…", from events/interactionCreate.js) ----------

const quiet = content => ({
  content,
  flags: 64,
  allowedMentions: { parse: [] },
});

function playMessage(guildId, userId, id, fresh) {
  const url = `${pageUrl()}/#${tokenFor(guildId, userId, fresh)}/${id}`;
  return {
    ...quiet(
      `🧩 Your puzzle is ready. **This link is only yours:** whoever has it can puzzle as you and sees your album.` +
        (fresh ? '\n🔗 This is a new link, the old one no longer works.' : '') +
        `\n${isCalm(userId) ? '🕊️ Nobody can sabotage you.' : '😈 The others can sabotage you while you puzzle.'}`,
    ),
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel('Open puzzle')
          .setURL(url),
        button(
          `pz:calm:${id}`,
          isCalm(userId) ? 'Allow sabotage' : 'No sabotage, please',
          isCalm(userId) ? '😈' : '🕊️',
        ),
        button(`pz:link:${id}`, 'New link', '🔗'),
      ),
    ],
  };
}

/** Sabotage someone. Returns what to tell the person who pressed. */
function hit(id, type, targetId, byId) {
  const target = playing(id, targetId);
  if (!target) return '💨 Too late, they aren’t puzzling any more.';
  if (isCalm(targetId)) return '🕊️ They don’t want to be sabotaged.';
  if ((target.effects[type] || 0) > Date.now())
    return '⏳ That’s already on them. Try something else.';
  target.effects[type] =
    type === 'chain'
      ? Infinity // until they break free
      : Date.now() + (type === 'dark' ? DARK_MS : TICKLE_MS);
  target.hits.push(type);
  addLog(id, targetId, `${HITS[type].emoji} ${HITS[type].done} by <@${byId}>`);
  updatePlayer(id, targetId);
  return type === 'tickle'
    ? '🪶 On its way! It hits as soon as they pick up a piece.'
    : `${HITS[type].emoji} Done!`;
}

/** Buttons under the sender's own picture, in the DM. */
async function handleDm(interaction, action, id, extra) {
  const p = getPuzzle(id);
  const me = interaction.user.id;
  const out = () => ({
    content: `🎉 Your puzzle is out: <#${getPuzzle(id).channelId}>`,
    components: [],
  });
  if (p.messageId) return interaction.update(out());
  if (action === 'del') {
    removePuzzle(id);
    return interaction.update({ content: '🗑️ Removed.', components: [] });
  }
  if (action === 'try') {
    if (!pageUrl())
      return interaction.reply(quiet('😴 The puzzle page is off right now.'));
    return interaction.reply({
      ...quiet('🧩 Just a test run for you, it doesn’t count.'),
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel('Open puzzle')
            .setURL(`${pageUrl()}/#${tokenFor(p.guildId, me)}/${id}`),
        ),
      ],
    });
  }
  await interaction.deferUpdate();
  const admin = await isAdminOf(p.guildId, me);
  if (action === 'level' && Object.hasOwn(LEVELS, extra))
    change(s => {
      // not under someone's hands, if it went out just now
      if (s.puzzles[id] && !s.puzzles[id].messageId)
        s.puzzles[id].level = extra;
    });
  if (action === 'day') {
    const problem = await inLine(async () => {
      const wrong = await setDay(id, interaction.values[0], admin);
      if (!wrong) await postDue(); // "today" goes out right away
      return wrong;
    });
    if (problem) await interaction.followUp(quiet(problem));
  }
  if (!getPuzzle(id)) return;
  return interaction.editReply(
    getPuzzle(id).messageId ? out() : waitingCard(id, admin),
  );
}

/** "Remove a puzzle" in /admin puzzle queue. */
async function drop(interaction) {
  if (!isAdmin(interaction)) return denyNonAdmin(interaction);
  const id = interaction.values[0];
  const p = getPuzzle(id);
  if (p?.guildId === interaction.guildId && !p.messageId) {
    removePuzzle(id);
    if (p.by.id !== interaction.user.id)
      await tell(
        p.by.id,
        `🗑️ An admin removed your puzzle for **${prettyDate(p.date)}**.`,
      );
  }
  return interaction.update(queueView(interaction.guildId));
}

async function handleComponent(interaction) {
  const [, action, id, extra, target] = interaction.customId.split(':');
  const me = interaction.user.id;
  if (action === 'drop') return drop(interaction);
  const p = getPuzzle(id);
  // Buttons in a DM belong to who sent the picture
  if (!interaction.guildId && p?.by.id === me)
    return handleDm(interaction, action, id, extra);
  if (!p?.messageId || p.guildId !== interaction.guildId)
    return interaction.reply(quiet('❓ This puzzle is gone.'));

  if (action === 'play') {
    if (!pageUrl())
      return interaction.reply(quiet('😴 The puzzle page is off right now.'));
    return interaction.reply(playMessage(p.guildId, me, id));
  }
  if (action === 'link')
    return interaction.update(playMessage(p.guildId, me, id, true));
  if (action === 'calm') {
    change(s => {
      if (s.calm[me]) delete s.calm[me];
      else s.calm[me] = true;
    });
    if (playing(id, me)) updatePlayer(id, me);
    return interaction.update(playMessage(p.guildId, me, id));
  }

  if (action === 'del') {
    if (me !== p.by.id && !isAdmin(interaction))
      return interaction.reply(
        quiet(
          '❌ Only the person who sent the picture and admins can do that.',
        ),
      );
    removePuzzle(id);
    return interaction.update({
      content: '🗑️ Puzzle removed.',
      embeds: [],
      components: [],
    });
  }

  if (action === 'hit' && Object.hasOwn(HITS, extra))
    return interaction.reply(quiet(hit(id, extra, target, me)));
  return interaction.reply(quiet('🤔 Unknown button.'));
}

/** Called once when the bot is ready. */
function startPuzzlePage(c) {
  client = c;
  setInterval(
    () => tick().catch(e => console.error('[PuzzlePage]', e)),
    REFRESH_MS,
  ).unref();
  // Nobody is known to be puzzling after a restart
  for (const [id, p] of Object.entries(store().puzzles || {}))
    for (const [userId, { live: was }] of Object.entries(p.players || {}))
      if (was) updatePlayer(id, userId);
  runEvery('PuzzlePage', 10, () => inLine(postDue));
  require('./puzzleWeb').start();
}

module.exports = {
  LEVELS,
  IMAGE_DIR,
  pageUrl,
  channelOf,
  setChannel,
  tokenFor,
  whoIs,
  puzzleFor,
  openPuzzle,
  peek,
  imageFile,
  album,
  ping,
  finish,
  pieceCount,
  onDm,
  queueView,
  postDue,
  handleComponent,
  tick,
  download, // replaced in tests
  startPuzzlePage,
};
