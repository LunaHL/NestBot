// Search BC mods for possible holes on a PC, where memory doesn't matter:
//   node src/scripts/modholes.js            every mod in FUSAM
//   node src/scripts/modholes.js GGC LSCG   only these (id or part of the name)
//   node src/scripts/modholes.js https://…  the script behind a link
// Reads only, saves nothing. What a hit means: services/modholes.js.
const modsource = require('../services/modsource');

const LIST = 'https://sidiousious.gitlab.io/bc-addon-loader/manifest.json';

(async () => {
  const wanted = process.argv.slice(2);
  const links = wanted.filter(w => w.startsWith('https://'));
  const jobs = [];
  for (const link of links)
    jobs.push([link, (await modsource.resolveLink(link)).urls]);
  if (!links.length)
    for (const a of (await modsource.json(LIST)).addons) {
      const name = `${a.id} ${a.name?.en || a.name}`;
      if (
        !wanted.length ||
        wanted.some(w => name.toLowerCase().includes(w.toLowerCase()))
      )
        for (const v of a.versions)
          jobs.push([`${a.id} (${v.distribution})`, [v.source]]);
    }
  for (const [name, urls] of jobs) {
    try {
      const r = await modsource.searchHoles(urls, { memoryMb: 1500 });
      console.log(
        `${r.hits.length ? '🕳️ ' : '  '} ${name}: ${r.hits.length}${r.unread ? ` (a part ${r.unread})` : ''}`,
      );
      for (const h of r.hits) console.log(`     ${h.key}\n       ${h.code}`);
    } catch (e) {
      console.log(`❌ ${name}: ${e.message}`);
    }
  }
})();
