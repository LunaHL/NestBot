# Tests

## `npm test`

Runs `smoke.js`, which:
- runs **every subcommand of every command** with fake input (as an admin, so
  admin paths are tested too),
- starts all background jobs once,
- sends a fake message through the message handler.

It reports anything that crashes, like a typo in a variable name or a missing
import. These are mistakes that otherwise only show up as "Error executing
this command" in Discord.

```
✅ All 114 subcommands, events and background jobs ran without errors.
```

It uses its own temporary data folder (`NESTBOT_DATA_DIR`) and never talks to
Discord or Gemini, so it's safe to run anywhere, even on the server next to
the running bot.

**What it doesn't check:** whether the replies are *correct* (right amount of
coins, right text). It only checks that nothing crashes. Test new features in
Discord too.

Run it before every push.

## Scenario tests

`tests/scenarios/` plays whole features through with a small fake Discord
(`fakes.js`: one server, channels, members, roles; data in a temporary
folder, never the real bot data). `npm test` runs them after the smoke
test via `run.js`.

- `holidays.test.js`: Christmas (advent calendar, vouchers, snowballs, the
  tree, Secret Santa from sign-up to reveal), New Year, Easter (egg hunt,
  Bunny Girl outfit, bunny party, painting) using the holiday test mode

- `birthdays.test.js`: typed dates, the list, the daily card, 🎉 wishes,
  coins, the birthday role and the reminder
- `mods.test.js`: BC mod watcher, warnings and buttons, security fixes and reports, possible holes, warnings for several mods, `/modcheck` (no network: made-up mods), blocked addresses, `/hacked` stays private
- `suggestions.test.js`: ideas, 👍/👎 votes, admin status, DM to the author

- `puzzlePage.test.js`: the puzzle page: hidden data in pictures, pictures by DM and their days, links, the real web server on a local port, sabotage, album

- `reminders.test.js`: DMs only for unfinished puzzle / NestWord / daily coins, once a day

- `data.test.js`: the data folders: splitting the old `nestbot.json`, saving only changed files, backups, broken files, restore

- `maintainer.test.js`: DMs to the maintainer: backup ZIP with the data inside, error DMs (once a day, max 5 an hour), crash report after a restart

- `features.test.js`: the feature switches: switched-off features are invisible everywhere (commands, help, hub, jobs) and come back when switched on

New features should get a `*.test.js` here too.
