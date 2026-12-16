# Scripts

Tools you run by hand. They're not part of the running bot.

## `menu.js`

`npm run menu` on the server: update, status, logs, restart, settings
(`.env`), a read-only look at the data, backups, restore and log rotation in
one menu. Parts: `menu/ui.js` (helpers), `menu/env.js` (settings),
`menu/data.js` (data views). Details in the main
[README](../../README.md#the-menu-on-the-server). Finds the bot in pm2 by its
folder (or `NESTBOT_PM2_NAME` in `.env`). Doesn't load the bot's database
code, so it's safe to use while the bot runs.

## `modholes.js`

Searches BC mods for possible holes on a PC, also the ones that are too big
for the server. Reads only and saves nothing.

```bash
node src/scripts/modholes.js            # every mod in FUSAM
node src/scripts/modholes.js GGC LSCG   # only these
node src/scripts/modholes.js https://…  # the script behind a link
```

A hit means that someone should look at the code, it can also be harmless
(see `src/services/modholes.js`). Don't post hits publicly: tell the mod's
author first.

## `generate-drink-art.js`

Creates the drink pictures in `src/assets/drink-art/` with Gemini's image
model. Only needed once (and after adding drinks or latte art designs).

```bash
npm run drink-art -- --list     # what exists / what's missing
npm run drink-art -- blacktea   # only one drink (good for testing the style)
npm run drink-art               # everything that's missing
```

- Never overwrites existing pictures. To redo one, delete its file and run again.
- Needs `GEMINI_API_KEY` with billing enabled (image generation is usually
  paid-only, about 4 cents per picture). Stops on quota or permission errors;
  just run it again later to continue.
- The picture style is described in `buildPrompt()` in this file; each drink's
  own description is `imagePrompt` in `src/config/drinksMenu.js`. Café drinks
  get a café scene, bar drinks a bar scene (`SCENES` in this file).
- Other model: `DRINK_IMAGE_MODEL=` in `.env`.
- Afterwards, commit the pictures (`git add src/assets/drink-art`) so they
  ship with the bot.

It's safe to run while the bot is running; the bot picks up new pictures
immediately.
