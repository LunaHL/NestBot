// Daily results post: shortly after midnight, posts yesterday's NestWord and
// Puzzle results in the channel set as SCOREBOARD_CHANNEL_ID in .env.
const db = require('../utils/db');
const { localDate } = require('../utils/time');
const { runEvery } = require('../utils/schedule');
const { MEDALS, duration } = require('../utils/ui');

let warned = false;

function postResults(client) {
  const channel = client.channels.cache.get(process.env.SCOREBOARD_CHANNEL_ID);
  if (!channel) {
    if (!warned)
      console.log(
        '❌ Scoreboard channel invalid (check SCOREBOARD_CHANNEL_ID)',
      );
    warned = true;
    return;
  }

  const today = localDate(0);
  const yesterday = localDate(-1);

  // Only once per day
  if (db.read(data => data.scoreboardLastChecked) === today) return;
  db.perform(data => {
    data.scoreboardLastChecked = today;
  });

  const daily = db.read(data => data.nestwordDaily?.[yesterday]);
  const puzzle = require('./puzzlePage').resultsOn(channel.guildId, yesterday);

  // 🟩 NestWord
  if (
    require('./features').on('nestword') &&
    daily?.guesses &&
    Object.keys(daily.guesses).length > 0
  ) {
    const lines = Object.entries(daily.guesses).map(([userId, tries]) => {
      const solved = daily.solvedBy?.includes(userId);
      return `• <@${userId}> — ${solved ? '✅' : '❌'} ${tries} tries`;
    });
    const header =
      `📊 **NestWord Results for ${yesterday}**\n` +
      `• Length: **${daily.len}**\n` +
      `• Attempts allowed: **${daily.attempts}**\n` +
      `• Reward: **${daily.reward}** NestCoins\n`;
    channel.send(`${header}\n${lines.join('\n')}`).catch(console.error);
  }

  // 🧩 Puzzle
  if (puzzle?.length > 0) {
    const lines = puzzle.map(
      ({ userId, seconds }, i) =>
        `${MEDALS[i] || '✅'} <@${userId}>${seconds ? ` in **${duration(seconds)}**` : ''}`,
    );
    channel
      .send(`🧩 **Puzzle Results for ${yesterday}**\n${lines.join('\n')}`)
      .catch(console.error);
  }
}

/** Called once when the bot is ready. */
function startScoreboard(client) {
  runEvery('Scoreboard', 10, () => postResults(client));
}

module.exports = { startScoreboard };
