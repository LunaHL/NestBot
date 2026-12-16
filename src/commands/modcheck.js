// /modcheck: look up a BC mod from FUSAM, or check the script behind a link.
// Only in the mod channel (/settings mods channel:). The answer is private;
// whoever asked can show it to everyone or tell the maintainer what they heard
// about it. The maintainer can also warn everyone about a mod from here.
// Logic: services/modwatch.js, modsource.js, modscan.js.
// Also the buttons under the watcher's DMs to the maintainer ("modcheck:…").
const crypto = require('crypto');
const {
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const ui = require('../utils/ui');
const { getSetting } = require('../services/settings');
const { FetchError } = require('../utils/safeFetch');
const modsource = require('../services/modsource');
const { explain, verdict } = require('../services/modscan');
const modwatch = require('../services/modwatch');
const maintainer = require('../services/maintainer');

const LINKS_PER_10_MIN = 5;
const RESULT_MS = 14 * 60 * 1000; // Discord lets us edit a private answer for 15 min
const results = new Map(); // token → { embed, link, mod, by, at } (only in memory)
const recent = new Map(); // user id → times of their link checks
let busy = false; // one link at a time, the server is small

const isLink = text => /^\s*<?https?:\/\//i.test(text);
const list = items => items.map(s => `• ${s}`).join('\n');
// In a code block, so nobody clicks it by accident
const code = text => `\`${String(text).replace(/[`\s]/g, '').slice(0, 300)}\``;
const time = ms => `<t:${Math.floor(ms / 1000)}:R>`;

const VERDICTS = {
  red: {
    title: '🔴 Dangerous patterns: don’t use it',
    color: ui.COLORS.danger,
  },
  orange: { title: '🟠 Needs a closer look', color: ui.COLORS.warning },
  grey: { title: '⚪ Nothing suspicious found', color: ui.COLORS.muted },
};

function linkCard(link, r) {
  const v = VERDICTS[verdict(r.flags)];
  const does = explain(r.flags);
  return ui.card({
    title: v.title,
    color: v.color,
    text:
      `${code(link)}\n\n` +
      (does.length
        ? `**This script:**\n${list(does)}`
        : 'No logins, no hidden code, no connections.') +
      (r.hosts.length
        ? `\n\n**Addresses in it:** ${r.hosts.slice(0, 12).map(code).join(' ')}${r.hosts.length > 12 ? ` and ${r.hosts.length - 12} more` : ''}`
        : '') +
      (r.more
        ? '\n\n⚠️ Too big to check completely: I only looked at the first files.'
        : '') +
      (r.missing.length
        ? `\n\n⚠️ ${r.missing.length} part(s) couldn’t be loaded.`
        : ''),
    footer: `${r.files} file(s) read, nothing was run, no virus scan · ${ui.NO_GUARANTEE}`,
  });
}

function modCard({ versions, warnings }) {
  const main = versions.find(v => v.dist === 'stable') || versions[0];
  const does = explain(main.flags);
  return ui.card({
    title: `${warnings.length ? '🔴' : '🧩'} ${main.name}`,
    color: warnings.length ? ui.COLORS.danger : ui.COLORS.primary,
    text:
      (warnings.length
        ? `**There’s a warning, better switch it off for now:**\n${list(warnings.flatMap(w => w.signs))}\n\n`
        : 'No warnings right now.\n\n') +
      (does.length
        ? `**Normal for this mod** (not bad by itself):\n${list(does)}`
        : 'Does nothing that stands out.'),
    fields: [
      { name: 'By', value: main.author, inline: true },
      {
        name: 'Versions',
        value: versions.map(v => v.dist).join(', '),
        inline: true,
      },
      {
        name: 'Last change I saw',
        value: main.changedAt ? time(main.changedAt) : 'none yet',
        inline: true,
      },
      { name: 'Loaded from', value: code(main.source) },
    ],
    footer: `Checked every 6 hours · ${ui.NO_GUARANTEE}`,
  });
}

function remember(result) {
  const now = Date.now();
  for (const [t, r] of results) if (now - r.at > RESULT_MS) results.delete(t);
  const token = crypto.randomBytes(8).toString('hex');
  results.set(token, { ...result, at: now });
  return token;
}

const warnButton = id =>
  new ButtonBuilder()
    .setCustomId(`modcheck:warn:${id}`)
    .setLabel('🔴 Warn about mods')
    .setStyle(ButtonStyle.Danger);

function resultMessage(result) {
  const isMaintainer = result.by === maintainer.maintainerId();
  const token = remember(result);
  const button = (action, label, style) =>
    new ButtonBuilder()
      .setCustomId(`modcheck:${action}:${token}`)
      .setLabel(label)
      .setStyle(style);
  return {
    content: 'Only you can see this.',
    embeds: [result.embed],
    components: [
      new ActionRowBuilder().addComponents(
        button('show', '📢 Show everyone', ButtonStyle.Primary),
        button('keep', '🔒 Keep it private', ButtonStyle.Secondary),
        ...(maintainer.maintainerId() && !isMaintainer
          ? [button('ask', '🙋 Report / ask about it', ButtonStyle.Secondary)]
          : []),
        ...(isMaintainer && result.mod ? [warnButton(result.mod)] : []),
      ),
    ],
  };
}

async function checkLink(interaction, link) {
  const now = Date.now();
  const mine = (recent.get(interaction.user.id) || []).filter(
    t => now - t < 10 * 60 * 1000,
  );
  if (mine.length >= LINKS_PER_10_MIN)
    return interaction.editReply(
      '⏳ That’s a lot of links. Try again in a few minutes.',
    );
  if (busy)
    return interaction.editReply(
      '⏳ I’m checking another link right now. Try again in a moment.',
    );
  busy = true;
  recent.set(interaction.user.id, [...mine, now]);
  try {
    const r = await modsource.checkLink(link);
    return await interaction.editReply(
      resultMessage({
        embed: linkCard(link, r),
        link,
        by: interaction.user.id,
      }),
    );
  } catch (e) {
    if (!(e instanceof FetchError))
      console.warn('[Mods] Link check failed:', e.message);
    return interaction.editReply(
      `❌ ${e instanceof FetchError ? e.message : 'I couldn’t check that script. Be careful with it.'}`,
    );
  } finally {
    busy = false;
  }
}

//* Buttons

const askForm = token =>
  new ModalBuilder()
    .setCustomId(`modcheck:asksend:${token}`)
    .setTitle('Report / ask about it')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('text')
          .setLabel('What did you hear or notice? (optional)')
          .setPlaceholder(
            'It’s sent by DM with your name, nobody else sees it.',
          )
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(1000)
          .setRequired(false),
      ),
    );

// Under someone's /modcheck answer
async function resultButton(interaction, action, token) {
  const r = results.get(token);
  if (!r || r.by !== interaction.user.id)
    return interaction.update({
      content: '⌛ This answer is too old. Use `/modcheck` again.',
      components: [],
    });
  if (action === 'keep') {
    results.delete(token);
    return interaction.update({
      content: '🔒 Stays between us.',
      components: [],
    });
  }
  if (action === 'show') {
    const channel = await interaction.client.channels
      .fetch(getSetting(interaction.guildId, 'modChannelId'))
      .catch(() => null);
    const sent = await channel
      ?.send({ embeds: [r.embed], allowedMentions: { parse: [] } })
      .catch(() => null);
    if (sent) results.delete(token);
    return interaction.update(
      sent
        ? { content: '📢 Everyone can see it now.', components: [] }
        : { content: '❌ I couldn’t post it in the mod channel.' },
    );
  }
  if (action === 'ask') return interaction.showModal(askForm(token));
  const said = interaction.fields.getTextInputValue('text').trim();
  const sent = await maintainer.dm({
    content:
      `🙋 <@${r.by}> asks for a closer look at ${r.link ? `this link:\n${code(r.link)}` : 'this mod:'}` +
      (said ? `\n>>> ${said.slice(0, 1000)}` : ''),
    embeds: [r.embed],
    components: r.mod
      ? [new ActionRowBuilder().addComponents(warnButton(r.mod))]
      : [],
    allowedMentions: { parse: [] },
  });
  if (sent) results.delete(token);
  return interaction.update(
    sent
      ? {
          content: `🙋 Sent to <@${maintainer.maintainerId()}> with your name. Better don’t use it until you get an answer.`,
          components: [],
          allowedMentions: { parse: [] },
        }
      : { content: '❌ I couldn’t send it. Try again later.' },
  );
}

const warnForm = id =>
  new ModalBuilder()
    .setCustomId('modcheck:warnsend')
    .setTitle('Warn about mods')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('mods')
          .setLabel('Which mods? Several with commas')
          .setPlaceholder('LSCG, BC+, GGC')
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(1500)
          .setValue(id),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('note')
          .setLabel('Your own sentence (optional)')
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(500)
          .setRequired(false),
      ),
    );

const noteForm = f =>
  new ModalBuilder()
    .setCustomId(`modcheck:notesave:${f.id}`)
    .setTitle('Your own sentence')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('note')
          .setLabel('Shown above the list (empty = none)')
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(500)
          .setRequired(false)
          .setValue(f.note || ''),
      ),
    );

// A new DM with the preview: it stays there for the all-clear later
async function warn(interaction) {
  const f = modwatch.warnAbout(
    interaction.fields.getTextInputValue('mods'),
    interaction.fields.getTextInputValue('note'),
  );
  const sent = f && (await maintainer.dm(modwatch.findingDm(f)));
  return interaction.reply(
    sent
      ? ui.info(
          '🔴 I sent you a DM with the warning. Nothing is posted yet, you decide there.',
        )
      : ui.fail(
          f
            ? 'I couldn’t send you a DM.'
            : 'There’s already a warning for that. The all-clear is in my older DM.',
        ),
  );
}

// Under the watcher's DMs: only for the maintainer
async function findingButton(interaction, action, id, part) {
  if (
    !maintainer.maintainerId() ||
    interaction.user.id !== maintainer.maintainerId()
  )
    return interaction.reply(ui.fail('That button isn’t for you.'));
  if (action === 'warn') return interaction.showModal(warnForm(id));
  if (action === 'warnsend') return warn(interaction);
  let f = modwatch.getFinding(id);
  if (!f)
    return interaction.update({
      content: '❌ This finding is gone.',
      embeds: [],
      components: [],
    });

  if (action === 'note') return interaction.showModal(noteForm(f));
  if (action === 'notesave')
    f = await modwatch.setNote(
      id,
      interaction.fields.getTextInputValue('note'),
    );
  if (action === 'ignore') f = modwatch.ignore(id);
  if (action === 'ping' && f.status === 'open')
    return interaction.update(modwatch.findingDm(f, { confirm: true }));
  if ((action === 'post' || action === 'pingyes') && f.status === 'open') {
    await interaction.deferUpdate();
    const r = await modwatch.post(id, { everyone: action === 'pingyes' });
    await interaction.editReply(modwatch.findingDm(modwatch.getFinding(id)));
    if (!r.posted)
      return interaction.followUp(
        ui.fail(
          'I couldn’t post it. Is the channel set with `/settings mods channel:`, and may I write there?',
        ),
      );
    if (r.noPing)
      return interaction.followUp(
        ui.info(
          '⚠️ Posted, but nobody was pinged: I need the permission “Mention @everyone” in that channel.',
        ),
      );
    return;
  }
  if (action === 'clear' || action === 'clearsome') {
    await interaction.deferUpdate();
    const only = interaction.values || (part && [part]);
    f = await modwatch.clear(id, only ? only.map(Number) : null);
    return interaction.editReply(modwatch.findingDm(f));
  }
  return interaction.update(modwatch.findingDm(f));
}

async function handleComponent(interaction) {
  const [, action, id, part] = interaction.customId.split(':');
  return ['show', 'keep', 'ask', 'asksend'].includes(action)
    ? resultButton(interaction, action, id)
    : findingButton(
        interaction,
        action,
        action === 'warn' ? id : Number(id),
        part,
      );
}

module.exports = {
  // Only in Discord when switched on (/settings features)
  feature: 'modcheck',
  handleComponent,

  data: new SlashCommandBuilder()
    .setName('modcheck')
    .setDescription(
      '🛡️ Check a BC mod or a link to a script (only you see the answer)',
    )
    .addStringOption(o =>
      o
        .setName('mod')
        .setDescription(
          'A mod from FUSAM, or a link (GitHub, Greasy Fork, a .js file …)',
        )
        .setMaxLength(500)
        .setRequired(true)
        .setAutocomplete(true),
    ),

  async autocomplete(interaction) {
    const text = interaction.options.getFocused();
    return interaction.respond(
      isLink(text)
        ? [] // a link is used the way it's typed
        : modwatch
            .search(text)
            .slice(0, 25)
            .map(m => ({
              name: m.name.slice(0, 100),
              value: m.value.slice(0, 100),
            })),
    );
  },

  async execute(interaction) {
    const channelId = getSetting(interaction.guildId, 'modChannelId');
    if (!channelId)
      return interaction.reply(
        ui.info(
          '🛡️ There’s no mod channel yet. An admin can set one with `/settings mods channel:`.',
        ),
      );
    if (interaction.channelId !== channelId)
      return interaction.reply(
        ui.info(
          `🛡️ Mods are checked in <#${channelId}>. Use \`/modcheck\` there.`,
        ),
      );

    const what = interaction.options.getString('mod').trim();
    if (isLink(what)) {
      await interaction.deferReply({ flags: 64 });
      return checkLink(interaction, what.replace(/^<|>$/g, ''));
    }
    if (!modwatch.ready())
      return interaction.reply(
        ui.info(
          '⏳ I’m reading all mods in FUSAM for the first time. Try again in a minute or two.',
        ),
      );
    const hit = modwatch.info(what)
      ? { value: what }
      : modwatch.search(what)[0];
    if (!hit)
      return interaction.reply(
        ui.info(
          `🤷 I don’t know “${what.slice(0, 80).replace(/[`@<>]/g, '')}” from FUSAM. Pick one from the list while typing, or send the link to the script.`,
        ),
      );
    return interaction.reply({
      ...resultMessage({
        embed: modCard(modwatch.info(hit.value)),
        mod: hit.value,
        by: interaction.user.id,
      }),
      flags: 64,
    });
  },
};
