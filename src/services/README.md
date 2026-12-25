# Services

The bot's actual logic. Commands (`../commands/`) call these; services never
reply to Discord interactions themselves (except `achievements.announce`).

## Money and stats

| File | What it does | Used by |
|---|---|---|
| `nestcoins.js` | Balances: `getBalance`, `addCoins`, `removeCoins` (returns `null` if not enough), `getAllBalances`. Purchases use `pay()`, which takes nothing in free mode (`/settings free`) | Almost everything |
| `stats.js` | Collects every stat about one member (puzzles, NestWord, drinks, duels, gags…) in one object | `/profile`, achievements |
| `achievements.js` | The list of all achievements, unlocking, coin rewards, and `announce()` for the chat message | Many commands, `/achievements`, `/profile` |
| `history.js` | Combines current data with the archive (all puzzles, NestWord days, events ever) | `/puzzle history`, stats |

**Adding an achievement:** add a line to `ACHIEVEMENTS` in `achievements.js`
with an `id` (never change it later), category, emoji, name, description,
coin reward and a `check(stats)` function. Everything in `stats.js` can be
used. Members who already qualify get it the next time they do something.

## Features

| File | What it does |
|---|---|
| `ai.js` | Everything Gemini: the personality (`buildSystemPrompt`), chat replies, roast/compliment/poem texts, daily moods, model fallback and the startup model check |
| `memory.js` | The facts members save with `/memory` (max 10 each, max 150 characters) |
| `drinks.js` | Café & bar logic: serving, charging, daily limits (caffeine, alcohol, total), streaks, drink stats, the search while typing |
| `drinkArt.js` | Finds the right picture in `assets/drink-art/` for a drink and latte art |
| `shop.js` | Shop items (name, emoji, price, description, effect), buying. Converts items from the old shop automatically |
| `wheel.js` | Wheel entries per server, spinning, `PRICE_TARGETED_SPIN`. Moves the old shared wheel list into the first server |
| `effects.js` | What shop items and wheel entries can do: 🔇 gag, 🙈 blindfold, 🏷️ nickname. Add a new effect here and it appears in the shop and the wheel |
| `nickname.js` | Paid temporary nicknames: prices, renaming, giving the old name back when the time is up (job every minute), stats |
| `blindfold.js` | 🙈 Blindfolds: setup/teardown (role, dark channel, overwrites), giving and stacking (max 3 h), counting what blindfolded people miss, whispers in the dark channel (mentions right away, busy channels every 3 min), the DM summary at the end (job every minute) |
| `guide.js` | Helps people discover features: the feature guide NestBot's AI gets when someone asks how something works, the tips after commands (texts in `config/tips.js`), the weekly “Did you know?” items. All built from `config/help.js` |
| `hub.js` | The hub channel: the pinned menu (buttons run the normal commands, answered privately) and the weekly “Did you know?” post (Mondays 18:00) |
| `birthdays.js` | Birthdays: understanding typed dates, upcoming list, the daily card at the set hour with 🎉 wishes (+5 coins each), coins, birthday role, the reminder the day before |
| `reminders.js` | ⏰ The reminders people sign up for: checks every 5 minutes, DMs only for what's still open (puzzle, NestWord, daily coins), once a day |
| `suggestions.js` | 💡 Ideas for NestBot: saving, 👍/👎 votes, status, the card and its thread |
| `seasons.js` | The holiday master switch (off by default), which holiday is on (Christmas, advent, New Year, Easter computed per year), the test mode, lifetime holiday stats, 🎟️/🎡 vouchers, the holiday channel |
| `christmas.js` | Advent calendar, snowballs, the server tree, Secret Santa, New Year (job every 5 min) |
| `easter.js` | Egg hunt, 🐰 Bunny Girl outfit and bunny party, egg painting, Easter results (job every 5 min) |
| `gag.js` | Gagging: who is gagged and until when, garbling text, and handling messages of gagged members (delete, repost garbled, double the gag on spam) |
| `puzzle.js` | Puzzle of the Day: setting (with date/link checks), solving (tries limit, first-solver bonus), queue, leaderboard, the puzzle card and the daily announcement in the puzzle channel. Rewards and limits are at the top of the file |
| `puzzlePage.js` | 🧩 The puzzle page: a test in its own channel, or the Puzzle of the Day once it uses the puzzle channel (`isDaily`). Pictures by DM, one puzzle a day, personal links, a message per person with progress and sabotage, album. Rewards come from `puzzle.js` | `/admin puzzle page`, `/admin puzzle queue`, DMs (`messageCreate`), buttons `pz:…` |
| `puzzleWeb.js` | The web server behind it (only 127.0.0.1, only with `PUZZLE_URL`). The page itself: `src/web/puzzle/` | `puzzlePage.js` |
| `settings.js` | Server settings changed with `/settings` (streak mode, free mode), stored per server |
| `wordle.js` | Wordle app rewards: recognizes the app's daily results message in the Wordle channel, reads who got which score (from @mentions or names), pays coins once per day, keeps Wordle stats. Rewards table at the top of the file |
| `watch.js` | Movie nights: planning, the calendar in #movies, Discord events, private rooms, check-in, countdown, the live clock, pauses, checkpoints, reminders and auto-close |
| `watchlist.js` | Everyone's watchlist and movie settings: items, privacy, "did you watch it?" confirmations, ratings, matches, Top 10, stats |
| `tmdb.js` | Talks to TMDB: search (movies, series, anime), details, episodes, where to stream per country. Needs `TMDB_TOKEN`; without it titles are plain text |
| `numbering.js` | Episode numbers as people know them: when TMDB puts several seasons into one (Frieren: S1E29 = Japanese S2E1), NestBot uses TMDB's alternative “episode groups” to show and read “S2E1”, while keeping TMDB's numbering inside. Checked again weekly |
| `series.js` | Series and movie series for watchlists and groups: next / previous episode (across seasons), episode overview with ✅, movie series parts, the group's series progress, and the 📢 new season / 🆕 new episode alerts for groups (every 6 h) |
| `features.js` | Which features are on: file defaults (`config/features.js`) plus `/settings features` overrides. Commands opt in with `feature:` / `subFeatures:`, jobs use `features.only()`. See its header comment |
| `groups.js` | Watch groups: permanent private channels, members and owner, shared watchlist with 👍 votes |
| `halloween.js` | Trick-or-treat outcomes, daily tries, the October 31 announcement |

## Background jobs

Started once from `../events/ready.js`; each checks itself whether there's
anything to do.

| File | What it does |
|---|---|
| `scoreboard.js` | After midnight: posts yesterday's NestWord and Puzzle results to `SCOREBOARD_CHANNEL_ID` |
| `pictracker.js` | Counts images in the tracked channel; at the end of each week posts the leaderboard and pays rewards |
| `modwatch.js` | 🛡️ BC mod watcher: checks all FUSAM mods every 6 hours, compares, security fixes and reports, findings by DM, warnings (also by hand), status board |
| `modholes.js` | Possible holes in a mod's code: text from other players that becomes HTML. Parses with `acorn`, in its own process with limits |
| `modsource.js` | From a link to the actual script files (GitHub, Gist, GitLab, Greasy Fork), downloads them and what they load; titles of a project's public changes and problem reports |
| `modscan.js` | Reads mod code for patterns (login, hidden addresses …) in its own thread with time and memory limits; never runs it |
| `maintainer.js` | DMs to `MAINTAINER_ID`: the weekly backup ZIP, bad errors (`reportError`, deduplicated and limited) and the crash report after a restart (`recordCrash`) |
| `cleanup.js` | Every hour: moves NestWord days and past puzzles older than 7 days, and tournaments finished 30+ days ago, into the archive. Removes expired gags |
| `archive.js` | Reads and writes the monthly archive files in `../data/archive/` |

(Birthdays, loot drops and the daily NestWord pick live in their command files,
see the job table in [`../README.md`](../README.md).)
