// /puzzle: the Puzzle of the Day. Only the Discord side lives here.
// Logic, rewards and the daily announcement: src/services/puzzle.js.
const {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const achievements = require('../services/achievements');
const history = require('../services/history');
const puzzles = require('../services/puzzle');
const page = require('../services/puzzlePage');
const { on } = require('../services/features');
const { isAdmin, denyNonAdmin } = require('../utils/permissions');
const { localDate } = require('../utils/time');

const HISTORY_PAGE_SIZE = 10;
const { DIFFICULTIES, MEDALS } = puzzles;

// ---------- 🔑 Enter code (button → form) ----------

/** Check a code and answer (privately), plus the public "X solved it" notice. */
async function solveWith(interaction, code) {
  const guildId = interaction.guildId;
  const userId = interaction.user.id;
  const result = puzzles.solve(guildId, userId, code);

  const errors = {
    none: '❌ No puzzle today.',
    solved: `✅ You already solved today's puzzle (#${result.position}).`,
    locked: `🔒 That's ${puzzles.MAX_WRONG_PER_DAY} wrong codes. No more tries today. See you tomorrow!`,
    wrong: `❌ Wrong code. **${result.triesLeft}** ${result.triesLeft === 1 ? 'try' : 'tries'} left today.`,
  };
  if (result.error)
    return interaction.reply({ content: errors[result.error], flags: 64 });

  const medal = MEDALS[result.position - 1];
  await interaction.reply({
    content:
      `🎉 Correct! You earned **${result.reward}** coins!` +
      (medal
        ? `\n${medal} You were **#${result.position}** today (+${result.bonus} bonus)!`
        : '') +
      (result.streakMsg ? `\n${result.streakMsg}` : ''),
    flags: 64,
  });

  // Public notice without the code: puzzle channel, or here if none is set
  const name = interaction.member?.displayName || interaction.user.username;
  const posted = await puzzles.postSolveNotice(
    interaction.client,
    guildId,
    name,
    result.position,
  );
  if (!posted) {
    await interaction
      .followUp({
        content: `🧩 **${name}** solved today's puzzle! ${medal || '✅'} (#${result.position})`,
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
  }
  return achievements.announce(interaction, [userId]);
}

/** What the chosen channel means for the Puzzle of the Day. */
function moveText(guildId) {
  const { channelId } = puzzles.getSettings(guildId);
  if (!page.isDaily(guildId))
    return `🧪 This is a test next to the Puzzle of the Day. Happy with it? Choose ${channelId ? `<#${channelId}>` : 'your puzzle channel'} here and it takes over.`;
  const left = puzzles.getQueue();
  return (
    '🧩 That’s your puzzle channel, so this **is the Puzzle of the Day** now. Streaks and the leaderboard carry on.' +
    (left.length
      ? `\n🗓️ Still planned with a code: **${left.length}**, the last one on ${puzzles.prettyDate(left.at(-1)[0])}. They come on their days, pictures fill the others.`
      : '\n🖼️ Send me a picture by DM. It’s planned for the next free day, or pick **Today** and it goes out right away.')
  );
}

async function handleComponent(interaction) {
  const action = interaction.customId.split(':')[1];
  if (action === 'code') {
    return interaction.showModal(
      new ModalBuilder()
        .setCustomId('puzzle:solve')
        .setTitle("Today's puzzle")
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('code')
              .setLabel('The code you found')
              .setStyle(TextInputStyle.Short)
              .setMaxLength(100)
              .setRequired(true),
          ),
        ),
    );
  }
  if (action === 'solve')
    return solveWith(interaction, interaction.fields.getTextInputValue('code'));
  return interaction.reply({ content: '🤔 Unknown button.', flags: 64 });
}

module.exports = {
  handleComponent,
  data: new SlashCommandBuilder()
    .setName('puzzle')
    .setDescription('Daily Puzzle of the Day!')
    .addSubcommand(sub =>
      sub
        .setName('info')
        .setDescription(
          "Today's puzzle: open it, enter the code, see your progress",
        )
        .addUserOption(opt =>
          opt.setName('user').setDescription('User to check'),
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('history')
        .setDescription('Show past puzzles')
        .addUserOption(opt =>
          opt
            .setName('user')
            .setDescription('Show which ones this user solved'),
        )
        .addIntegerOption(opt =>
          opt.setName('page').setDescription('Page number').setMinValue(1),
        ),
    )
    // ----- Admin -----
    .addSubcommand(sub =>
      sub
        .setName('set')
        .setDescription('Set a puzzle (admins only)')
        .addStringOption(opt =>
          opt
            .setName('link')
            .setDescription('Puzzle link (https://…)')
            .setRequired(true),
        )
        .addStringOption(opt =>
          opt.setName('code').setDescription('Solve code').setRequired(true),
        )
        .addStringOption(opt =>
          opt
            .setName('difficulty')
            .setDescription('Difficulty')
            .setRequired(true)
            .addChoices(
              ...Object.entries(DIFFICULTIES).map(([value, d]) => ({
                name: `${d.emoji} ${d.label} (${d.reward} coins)`,
                value,
              })),
            ),
        )
        .addStringOption(opt =>
          opt
            .setName('date')
            .setDescription('Date YYYY-MM-DD (default: today)'),
        )
        .addBooleanOption(opt =>
          opt
            .setName('append')
            .setDescription('Put it on the next free day instead'),
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('queue')
        .setDescription(
          'Today’s and upcoming puzzles with codes (admins only)',
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('remove')
        .setDescription('Remove a scheduled puzzle (admins only)')
        .addStringOption(opt =>
          opt
            .setName('date')
            .setDescription('Date YYYY-MM-DD')
            .setRequired(true),
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('page')
        .setDescription(
          'Puzzles from pictures: which channel they go out in (admins only)',
        )
        .addChannelOption(opt =>
          opt
            .setName('channel')
            .setDescription(
              'Puzzles go out here. Whoever sees it can join and send pictures',
            )
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        ),
    ),

  // Invisible until switched on with /settings features
  subFeatures: { page: 'puzzlepage' },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;
    const today = localDate(0);

    // ==== /puzzle info ====
    if (sub === 'info') {
      const user = interaction.options.getUser('user') || interaction.user;
      const puzzle = puzzles.getPuzzle(today);
      if (!puzzle) {
        const card = page.infoCard(guildId, user);
        if (card) return interaction.reply(card);
        return interaction.reply({
          content: '❌ No puzzle today. Check back later!',
          flags: 64,
        });
      }

      const streak = puzzles.getStreak(user.id);
      const position = puzzle.solvedBy.indexOf(user.id) + 1;
      const status = position
        ? `✅ Solved ${MEDALS[position - 1] || ''} (#${position})`
        : `❌ Not solved yet · ${puzzles.wrongTriesLeft(puzzle, user.id)} tries left`;

      const embed = puzzles.puzzleEmbed(today, puzzle, { guildId }).addFields({
        name: `👤 ${user.username}`,
        value: `${status}\n🔥 Streak: **${streak.current}** (best ${streak.best})`,
      });
      return interaction.reply({
        embeds: [embed],
        components: puzzles.linkButton(puzzle),
        allowedMentions: { parse: [] },
      });
    }

    // ==== /puzzle history ====
    if (sub === 'history') {
      const user = interaction.options.getUser('user');

      // Past and today's puzzles only; queued future puzzles stay secret
      const entries = [
        ...Object.entries(history.allPuzzles()),
        ...page.historyEntries(guildId),
      ]
        .filter(([date]) => date <= today)
        .sort(([a], [b]) => b.localeCompare(a));
      if (entries.length === 0) {
        return interaction.reply({ content: '📭 No puzzles yet.', flags: 64 });
      }

      const pages = Math.ceil(entries.length / HISTORY_PAGE_SIZE);
      const nr = Math.min(interaction.options.getInteger('page') || 1, pages);
      const slice = entries.slice(
        (nr - 1) * HISTORY_PAGE_SIZE,
        nr * HISTORY_PAGE_SIZE,
      );

      const lines = slice.map(([date, p]) => {
        const solvers = p.solvedBy?.length || 0;
        const mark = user
          ? p.solvedBy?.includes(user.id)
            ? '✅ '
            : '❌ '
          : '';
        return (
          `${mark}**${date}** · ${puzzles.difficultyOf(p).emoji} ${puzzles.difficultyOf(p).label}` +
          ` · ${solvers} solver${solvers === 1 ? '' : 's'} · [link](<${p.link}>)`
        );
      });

      let header = `🧩 **Puzzle History** (page ${nr}/${pages})`;
      if (user) {
        const solved = entries.filter(([, p]) =>
          p.solvedBy?.includes(user.id),
        ).length;
        header += `\n👤 **${user.username}** solved **${solved}** of ${entries.length}`;
      }
      return interaction.reply({
        content: `${header}\n\n${lines.join('\n')}`,
        allowedMentions: { parse: [] },
      });
    }

    // ===== Admin only from here =====
    if (!isAdmin(interaction)) return denyNonAdmin(interaction);

    // ==== /puzzle set ====
    if (sub === 'set') {
      const difficulty = interaction.options.getString('difficulty');
      const result = puzzles.setPuzzle({
        link: interaction.options.getString('link'),
        code: interaction.options.getString('code'),
        difficulty,
        date: interaction.options.getString('date'),
        append: interaction.options.getBoolean('append'),
      });

      const errors = {
        link: '❌ The link must start with `http://` or `https://`.',
        'date-format':
          '❌ Date must look like `2026-10-31` (YYYY-MM-DD) and exist.',
        'date-past': '❌ That date is in the past.',
      };
      if (result.error)
        return interaction.reply({ content: errors[result.error], flags: 64 });

      await page.makeRoom(guildId); // a picture on that day moves on
      const d = DIFFICULTIES[difficulty];
      const note = result.replaced
        ? `\n✏️ Replaced the existing puzzle for that day (kept its ${result.keptSolvers} solver${result.keptSolvers === 1 ? '' : 's'}).`
        : '';
      const when =
        result.date === today
          ? puzzles.getSettings(guildId).channelId
            ? '\n📣 It will be announced in the puzzle channel within 10 minutes.'
            : '\n💡 Set a puzzle channel with `/settings channels puzzle:` to announce it automatically.'
          : '';
      return interaction.reply({
        content: `✅ Puzzle for **${result.date}** set! ${d.emoji} ${d.label} (${d.reward} coins)${note}${when}`,
        flags: 64,
      });
    }

    // ==== /puzzle page ====
    if (sub === 'page') {
      const channel = interaction.options.getChannel('channel');
      page.setChannel(guildId, channel.id);
      const open = channel
        .permissionsFor?.(interaction.guild.roles.everyone)
        ?.has(PermissionFlagsBits.ViewChannel);
      const bot = channel.permissionsFor?.(interaction.guild.members.me);
      return interaction.reply({
        content:
          `✅ Puzzles go out in <#${channel.id}> now, one a day. Everyone who can see the channel can join, and send me pictures by DM.\n${moveText(guildId)}` +
          (open ? '\n⚠️ The whole server can see this channel.' : '') +
          (bot &&
          !bot.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.AttachFiles,
          ])
            ? '\n⚠️ I’m missing rights there. I need: view the channel, send messages, read the history, embed links and attach files.'
            : '') +
          (page.pageUrl()
            ? ''
            : '\n⚠️ The puzzle page has no address yet: set `PUZZLE_URL` in `.env` and restart.'),
        flags: 64,
      });
    }

    // ==== /puzzle queue ====
    if (sub === 'queue') {
      const queue = puzzles.getQueue();
      const pictures = on('puzzlepage') ? page.queueView(guildId) : {};
      if (!queue.length) {
        return interaction.reply({
          ...pictures,
          content: page.isDaily(guildId)
            ? '📭 No puzzles with codes left, only pictures from now on.'
            : '📭 No puzzles scheduled. Add one with `/admin puzzle set`.',
          flags: 64,
        });
      }
      const lines = queue.slice(0, 25).map(([date, p]) => {
        const diff = puzzles.difficultyOf(p);
        const solved = p.solvedBy?.length
          ? ` · ${p.solvedBy.length} solved`
          : '';
        return `**${date}**${date === today ? ' (today)' : ''} · ${diff.emoji} ${diff.label} · code \`${p.code}\`${solved} · [link](<${p.link}>)`;
      });
      return interaction.reply({
        ...pictures,
        content:
          `🗓️ **Puzzle queue** (${queue.length})\n${lines.join('\n')}` +
          (queue.length > 25 ? `\n…and ${queue.length - 25} more` : ''),
        flags: 64,
      });
    }

    // ==== /puzzle remove ====
    if (sub === 'remove') {
      const date = interaction.options.getString('date');
      if (date < today) {
        return interaction.reply({
          content:
            '❌ Past puzzles can’t be removed (they’re part of the history).',
          flags: 64,
        });
      }
      const removed = puzzles.removePuzzle(date);
      return interaction.reply({
        content: removed
          ? `🗑️ Removed the puzzle for **${date}** (code \`${removed.code}\`).`
          : `❓ There's no puzzle on **${date}**. See \`/admin puzzle queue\`.`,
        flags: 64,
      });
    }
  },
};

// Admin-only subcommands live under /admin (see utils/adminSplit.js)
Object.assign(
  module.exports,
  require('../utils/adminSplit').splitAdmin(module.exports.data, [
    'set',
    'queue',
    'remove',
    'page',
  ]),
);
