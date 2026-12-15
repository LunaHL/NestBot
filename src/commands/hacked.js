// /hacked: private first aid when a BC account or mod seems hacked.
// Nobody else finds out: answers are only visible to the person, nothing is
// saved or logged with a name (`private: true`, see events/interactionCreate),
// and the maintainer only hears about it if the person presses the button.
const {
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const ui = require('../utils/ui');
const maintainer = require('../services/maintainer');

const STEPS = [
  {
    title: 'Close BC',
    text: 'Close **every** tab with Bondage Club, on all devices. Whatever is running there stops with it.',
  },
  {
    title: 'Open BC without mods',
    text:
      'Switch off your mods **before** you log in again:\n' +
      '• Tampermonkey / Violentmonkey: click its icon and switch it off\n' +
      '• FUSAM as an extension: switch it off in your browser’s extensions\n' +
      '• Started with a bookmark: just don’t click it\n\n' +
      'Easiest way: a private window, extensions are usually off there.',
  },
  {
    title: 'Change your BC password',
    text:
      'Log in without mods and change your password.\n\n' +
      '**Did you use the same password anywhere else?** Change it there too, your e-mail first.\n\n' +
      '-# I’ll never ask you for a password. Nobody who wants to help you needs it.',
  },
  {
    title: 'Check your e-mail address in BC',
    text: 'Look at the e-mail address saved in your BC account. If it isn’t yours, change it: whoever owns it can get a new password.',
  },
  {
    title: 'Find the culprit',
    text:
      'What did you install or update last? Remove that script completely, also from Tampermonkey.\n' +
      'Then switch your mods back on **one by one**, only from FUSAM.\n\n' +
      'Something was sent or changed in your name? A short “that wasn’t me” to those people is enough.',
  },
  {
    title: 'Can’t log in any more?',
    text:
      'Use the password reset on BC’s login page, it sends a mail to your saved address.\n' +
      'Doesn’t work? The BC team can help on the official Bondage Club Discord. Tell them your member number.',
  },
];

const button = (id, label, style = ButtonStyle.Secondary) =>
  new ButtonBuilder()
    .setCustomId(`hacked:${id}`)
    .setLabel(label)
    .setStyle(style);
const row = (...buttons) => new ActionRowBuilder().addComponents(buttons);
const personButton = () =>
  maintainer.maintainerId() ? [button('person', '🙋 Talk to a person')] : [];

function overview() {
  return {
    embeds: [
      ui.card({
        title: '🔒 Take a breath, we’ll sort this out',
        color: ui.COLORS.primary,
        text:
          '**Right now:**\n' +
          STEPS.slice(0, 3)
            .map((s, i) => `${i + 1}. **${s.title}**`)
            .join('\n') +
          '\n\nI’ll walk you through it step by step, in a direct message if you like.',
        footer: `Only you can see this. No admin sees it, and I save nothing.\n${ui.NO_GUARANTEE}`,
      }),
    ],
    components: [
      row(
        button('dm', '📩 Continue in DMs', ButtonStyle.Primary),
        button('step:0', 'Continue here'),
        ...personButton(),
      ),
    ],
  };
}

function step(n) {
  const s = STEPS[n];
  if (!s)
    return {
      embeds: [
        ui.card({
          title: '✅ That’s everything',
          color: ui.COLORS.success,
          text: 'You did well. If something still feels off, start again with `/hacked` or talk to a person.',
          footer: ui.NO_GUARANTEE,
        }),
      ],
      components: maintainer.maintainerId() ? [row(...personButton())] : [],
    };
  return {
    embeds: [
      ui.card({
        title: `${n + 1}/${STEPS.length} · ${s.title}`,
        text: s.text,
        footer: ui.NO_GUARANTEE,
      }),
    ],
    components: [
      row(
        ...(n ? [button(`step:${n - 1}`, '◀ Back')] : []),
        button(`step:${n + 1}`, 'Done, next ▶', ButtonStyle.Primary),
        ...personButton(),
      ),
    ],
  };
}

async function handleComponent(interaction) {
  const [, action, arg] = interaction.customId.split(':');

  if (action === 'step') return interaction.update(step(Number(arg)));

  if (action === 'dm') {
    const sent = await interaction.user.send(step(0)).then(
      () => true,
      () => false, // DMs from server members are off
    );
    if (!sent)
      return interaction.update({
        content:
          'I can’t send you a DM (they’re off for this server). We’ll do it here, still only for you:',
        ...step(0),
      });
    return interaction.update({
      embeds: [
        ui.card({
          title: '📩 See you in your DMs',
          text: 'I sent you the first step.',
        }),
      ],
      components: [],
    });
  }

  if (action === 'person')
    return interaction.reply({
      content: `This tells **only** <@${maintainer.maintainerId()}> that you need help with a hacked account, with your name. They’ll write to you. Okay?`,
      components: [
        row(button('personyes', 'Yes, send it', ButtonStyle.Primary)),
      ],
      allowedMentions: { parse: [] },
      flags: 64,
    });

  if (action === 'personyes') {
    const { id, username } = interaction.user;
    const sent = await maintainer.dm({
      content:
        `🔒 <@${id}> (${username}) asks for your help: something about a hacked BC account or mod.\n` +
        'Please write to them **by DM** and keep it to yourself. Nobody else knows.',
      allowedMentions: { parse: [] },
    });
    return interaction.update({
      content: sent
        ? '✅ Sent. You’ll get a message. Until then: keep BC closed.'
        : '❌ I couldn’t send it. Please write to them yourself.',
      components: [],
    });
  }
}

module.exports = {
  // Only in Discord when switched on (/settings features)
  feature: 'hacked',
  // Errors are reported without a name or channel
  private: true,
  handleComponent,

  data: new SlashCommandBuilder()
    .setName('hacked')
    .setDescription(
      '🔒 BC account or mod hacked? Help step by step, only you can see it',
    ),

  execute: interaction => interaction.reply({ ...overview(), flags: 64 }),
};
