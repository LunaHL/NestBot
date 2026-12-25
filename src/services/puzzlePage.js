// 🧩 The puzzle page (test): someone drops a picture into the test channel,
// NestBot turns it into a jigsaw on its own web page (services/puzzleWeb.js).
// The card under the picture shows who is puzzling right now, and the others
// can tickle, blindfold or chain them. No coins, streaks or leaderboard, and
// the Puzzle of the Day (services/puzzle.js) isn't touched.
//
// Who may join: everyone who can see the test channel. Set it with
// /admin puzzle page channel: (feature "puzzlepage", off by default).
//
// Data: data.puzzlePage = {
//   channels: { guildId: channelId }, nextId,
//   puzzles: { id: { guildId, channelId, messageId, by: { id, name }, image, type,
//     width, height, seed, level, at, started: { userId: ms },
//     solved: { userId: { seconds, at } } } },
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
const { isAdmin } = require('../utils/permissions');
const { on } = require('./features');

const IMAGE_DIR = path.join(DATA_DIR, 'archive', 'puzzle-images');
const MAX_BYTES = 10 * 1048576;
const LINK_DAYS = 7; // a personal link ends this long after its last use
const GONE_MS = 40000; // no sign of life for this long: not puzzling any more
const REFRESH_MS = 15000; // the card is updated this often while someone puzzles
const DARK_MS = 45000;
const TICKLE_MS = 12000; // 8 s on the page, plus the way there

const LEVELS = {
  easy: { label: 'Easy', emoji: '🟢', pieces: 54 },
  medium: { label: 'Medium', emoji: '🟡', pieces: 96 },
  hard: { label: 'Hard', emoji: '🔴', pieces: 150 },
  special: { label: 'Special', emoji: '🌟', pieces: 294 },
};
const HITS = {
  tickle: { label: 'Tickle', emoji: '🪶', done: 'is being tickled' },
  dark: { label: 'Blindfold', emoji: '🙈', done: 'puzzles in the dark' },
  chain: { label: 'Chain pieces', emoji: '⛓️', done: 'has chained pieces' },
};
const MEDALS = ['🥇', '🥈', '🥉'];

let client = null;
// Who is puzzling right now, only in memory: userId → { id, progress, movedAt,
// seenAt, effects: { dark: until, … }, hits: [not delivered yet] }
const live = new Map();
const logs = new Map(); // puzzle id → last lines on the card
const cards = new Map(); // puzzle id → the card as it was last sent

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

/** Can this person see the test channel right now? */
async function mayJoin(guildId, userId) {
  const guild = client?.guilds.cache.get(guildId);
  const channel = guild?.channels.cache.get(channelOf(guildId));
  if (!channel) return false;
  const member =
    guild.members.cache.get(userId) ||
    (await guild.members.fetch(userId).catch(() => null));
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

/** A puzzle this person may open, or null. */
function puzzleFor(who, id) {
  const p = getPuzzle(id);
  return p && p.guildId === who.guildId ? p : null;
}

function openPuzzle(who, id) {
  const p = puzzleFor(who, id);
  if (!p) return null;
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
    dark: Math.max(0, (effects.dark || 0) - Date.now()),
    chain: !!effects.chain,
  };
}

const imageFile = p => path.join(IMAGE_DIR, p.image);

/** Newest first. A gap says nothing about the picture. */
function album(who) {
  return Object.entries(store().puzzles || {})
    .filter(([, p]) => p.guildId === who.guildId)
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
  slip: name => `🪶 ${name} lost a piece. It jumped out of their hand!`,
  unchained: name => `🔓 ${name} broke free.`,
  nochain: name => `⛓️ ${name} has too few loose pieces left to chain.`,
};

/** Sign of life from the page, every few seconds. Returns what hits them. */
function ping(who, id, { progress, moved, events }) {
  const p = puzzleFor(who, id);
  if (!p || p.solved[who.userId]) return { hits: [] };
  const now = Date.now();
  let me = live.get(who.userId);
  const isNew = me?.id !== id;
  if (isNew) {
    if (me) setImmediate(refresh, me.id);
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
    addLog(id, EVENTS[e](`<@${who.userId}>`));
  }
  if (isNew || known.length) refresh(id);
  return { hits: me.hits.splice(0) };
}

/** The last piece. Returns { place, seconds } or { error: 'fast' }. */
function finish(who, id, seconds) {
  const p = puzzleFor(who, id);
  if (!p) return null;
  const place = () => Object.keys(getPuzzle(id).solved).indexOf(who.userId) + 1;
  const before = p.solved[who.userId];
  if (before) return { place: place(), seconds: before.seconds, again: true };
  const since = (Date.now() - (p.started[who.userId] || Date.now())) / 1000;
  if (since < pieceCount(p)) return { error: 'fast' };
  const time = Math.round(
    Math.max(1, Math.min(since, Number(seconds) || since)),
  );
  change(s => {
    s.puzzles[id].solved[who.userId] = { seconds: time, at: Date.now() };
  });
  live.delete(who.userId);
  addLog(id, `🎉 <@${who.userId}> finished!`);
  refresh(id);
  return { place: place(), seconds: time };
}

// ---------- The card ----------

function addLog(id, line) {
  logs.set(id, [...(logs.get(id) || []), line].slice(-4));
}
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const playersOf = id =>
  [...live].filter(([, l]) => l.id === id && Date.now() - l.seenAt < GONE_MS);
const button = (id, label, emoji, style = ButtonStyle.Secondary) =>
  new ButtonBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setEmoji(emoji)
    .setStyle(style);

function card(id) {
  const p = getPuzzle(id);
  const now = playersOf(id).map(
    ([userId, l]) =>
      `<@${userId}> · **${l.progress}%** · ${Date.now() - l.movedAt < 30000 ? 'moving pieces' : 'taking a break'}`,
  );
  const solved = Object.entries(p.solved).map(
    ([userId, r], i) =>
      `${MEDALS[i] || '✅'} <@${userId}> in ${clock(r.seconds)}`,
  );
  const embed = new EmbedBuilder()
    .setColor(0xf3b63a)
    .setTitle(`🧩 Puzzle #${id}`)
    .setDescription(
      `${LEVELS[p.level].emoji} **${pieceCount(p)} pieces** · picture by <@${p.by.id}>`,
    )
    .addFields({
      name: 'Puzzling right now',
      value: now.join('\n').slice(0, 1024) || 'Nobody. Be the first!',
    })
    .setFooter({ text: 'Test: no coins, no streak' });
  if (solved.length)
    embed.addFields({
      name: 'Solved',
      value: solved.join('\n').slice(0, 1024),
    });
  const log = logs.get(id);
  if (log?.length)
    embed.addFields({ name: 'What happened', value: log.join('\n') });
  if (Math.max(p.width, p.height) < 1000)
    embed.addFields({
      name: '⚠️ Small picture',
      value: 'It will look blurry when people zoom in.',
    });

  const rows = [
    new ActionRowBuilder().addComponents(
      button(`pz:play:${id}`, 'Play', '🧩', ButtonStyle.Success),
      button(`pz:del:${id}`, 'Remove', '🗑️'),
    ),
  ];
  // The number of pieces can't change under someone's hands
  if (!Object.keys(p.started).length)
    rows.push(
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
    );
  rows.push(
    new ActionRowBuilder().addComponents(
      Object.entries(HITS).map(([key, h]) =>
        button(`pz:hit:${id}:${key}`, h.label, h.emoji),
      ),
    ),
  );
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

/** Every 15 s: progress on the cards, and who left. */
async function tick() {
  const ids = new Set([...live.values()].map(l => l.id));
  for (const [userId, l] of live)
    if (Date.now() - l.seenAt >= GONE_MS) live.delete(userId);
  for (const id of ids) await refresh(id);
}

// ---------- Pictures from the channel ----------

const isPicture = a =>
  a.contentType?.startsWith('image/') ||
  /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(a.name || '');

/** messageCreate: every picture in the test channel becomes a puzzle. */
async function onMessage(message) {
  if (message.channel.id !== channelOf(message.guild.id)) return false;
  const pictures = [...message.attachments.values()].filter(isPicture);
  for (const a of pictures) {
    let picture = null;
    let why = 'Only PNG and JPG pictures work (up to 40 megapixels).';
    if (a.size > MAX_BYTES) why = 'The picture is too big (over 10 MB).';
    else
      try {
        picture = cleanImage(await module.exports.download(a.url));
      } catch (e) {
        console.error('[PuzzlePage] Picture not loaded:', e.message);
        why = 'I couldn’t load the picture. Please post it again.';
      }
    if (!picture) {
      await message.reply({
        content: `❌ ${why}`,
        allowedMentions: { parse: [], repliedUser: false },
      });
      continue;
    }
    const id = addPuzzle(message, picture);
    const sent = await message.reply(card(id));
    change(s => {
      s.puzzles[id].messageId = sent.id;
    });
  }
  return pictures.length > 0;
}

const download = async url =>
  (await safeFetch(url, { maxBytes: MAX_BYTES })).body;

function addPuzzle(message, { data, type, width, height }) {
  const image = `${crypto.randomBytes(12).toString('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`;
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  fs.writeFileSync(path.join(IMAGE_DIR, image), data);
  return change(s => {
    const id = String((s.nextId = (s.nextId || 0) + 1));
    s.puzzles[id] = {
      guildId: message.guild.id,
      channelId: message.channel.id,
      messageId: null,
      // Not the server nickname: people can buy each other silly ones
      by: {
        id: message.author.id,
        name: message.author.globalName || message.author.username,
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
  logs.delete(id);
  cards.delete(id);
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
  const target = playersOf(id).find(([userId]) => userId === targetId)?.[1];
  if (!target) return '💨 Too late, they aren’t puzzling any more.';
  if (isCalm(targetId)) return '🕊️ They don’t want to be sabotaged.';
  if ((target.effects[type] || 0) > Date.now())
    return '⏳ That’s already on them. Try something else.';
  target.effects[type] =
    type === 'chain'
      ? Infinity // until they break free
      : Date.now() + (type === 'dark' ? DARK_MS : TICKLE_MS);
  target.hits.push(type);
  addLog(
    id,
    `${HITS[type].emoji} <@${targetId}> ${HITS[type].done}, thanks to <@${byId}>.`,
  );
  refresh(id);
  return type === 'tickle'
    ? '🪶 On its way! It hits as soon as they pick up a piece.'
    : `${HITS[type].emoji} Done!`;
}

async function handleComponent(interaction) {
  const [, action, id, extra] = interaction.customId.split(':');
  const me = interaction.user.id;
  const p = getPuzzle(id);
  if (!p || p.guildId !== interaction.guildId)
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
    return interaction.update(playMessage(p.guildId, me, id));
  }

  if (action === 'level' || action === 'del') {
    if (me !== p.by.id && !isAdmin(interaction))
      return interaction.reply(
        quiet(
          '❌ Only the person who posted the picture and admins can do that.',
        ),
      );
    if (action === 'del') {
      removePuzzle(id);
      return interaction.update({
        content:
          '🗑️ Puzzle removed. The picture above is still in this channel.',
        embeds: [],
        components: [],
      });
    }
    if (Object.keys(p.started).length)
      return interaction.reply(quiet('❌ Someone has already started.'));
    if (Object.hasOwn(LEVELS, extra))
      change(s => {
        s.puzzles[id].level = extra;
      });
    cards.delete(id);
    return interaction.update(card(id));
  }

  if (action === 'hit' && Object.hasOwn(HITS, extra)) {
    const all = playersOf(id).map(([userId]) => userId);
    // Yourself only if nobody else is there, to try it out
    const others = all.filter(userId => userId !== me);
    const targets = (others.length ? others : all).filter(u => !isCalm(u));
    if (!targets.length)
      return interaction.reply(
        quiet(
          all.length
            ? '🕊️ Nobody here wants to be sabotaged right now.'
            : '💤 Nobody is puzzling right now.',
        ),
      );
    if (targets.length === 1)
      return interaction.reply(quiet(hit(id, extra, targets[0], me)));
    const name = u =>
      interaction.guild.members.cache.get(u)?.displayName || 'Someone';
    return interaction.reply({
      ...quiet(`${HITS[extra].emoji} Who?`),
      components: [
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`pz:target:${id}:${extra}`)
            .addOptions(
              targets
                .slice(0, 25)
                .map(u => ({ label: name(u).slice(0, 100), value: u })),
            ),
        ),
      ],
    });
  }
  if (action === 'target' && Object.hasOwn(HITS, extra))
    return interaction.update({
      content: hit(id, extra, interaction.values[0], me),
      components: [],
    });
  return interaction.reply(quiet('🤔 Unknown button.'));
}

/** Called once when the bot is ready. */
function startPuzzlePage(c) {
  client = c;
  setInterval(
    () => tick().catch(e => console.error('[PuzzlePage]', e)),
    REFRESH_MS,
  ).unref();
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
  imageFile,
  album,
  ping,
  finish,
  pieceCount,
  onMessage,
  handleComponent,
  tick,
  download, // replaced in tests
  startPuzzlePage,
};
