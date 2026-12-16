// Scenario test: the BC mod watcher, /modcheck, its DM buttons and /hacked.
// No network: the FUSAM list and the mods are made up here.
// Run: node tests/scenarios/mods.test.js
const assert = require('assert');
const F = require('./fakes');
const { load, run, click, submit, text, client, general, dms, db } = F;
process.env.MAINTAINER_ID = 'admin';

const features = load('services/features');
const modwatch = load('services/modwatch');
const modsource = load('services/modsource');
const { scan, scanFile, verdict } = load('services/modscan');
const { scanHoles, findHoles, TooBig } = load('services/modholes');
const { checkUrl, isPublicIp } = load('utils/safeFetch');
const maintainer = load('services/maintainer');

const mod = (over = {}) => ({
  flags: {},
  hosts: ['a.github.io'],
  versions: ['1.0.0'],
  hash: 'h1',
  missing: [],
  files: 1,
  ...over,
});
const addon = (id, source) => ({
  id,
  name: `${id} Mod`,
  author: 'Someone',
  versions: [{ distribution: 'stable', source }],
});

(async () => {
  //* Reading code
  let r = scan('fetch("https://a.example.com/x");');
  assert.deepEqual(r.hosts, ['a.example.com']);
  assert.equal(verdict(r.flags), 'grey');
  r = scan('let p = ElementValue("InputPassword"); fetch(url, { body: p })');
  assert.ok(r.flags.loginSend);
  assert.equal(verdict(r.flags), 'red');
  r = scan(`ElementValue("InputPassword");${' '.repeat(5000)}fetch(url)`);
  assert.ok(r.flags.login && !r.flags.loginSend, 'far apart: not connected');
  for (const hidden of [
    'x = "ht" + "tps://" + "evil.example.com"',
    'x = "\\x68\\x74tps://evil.example.com"',
    `x = atob("${Buffer.from('https://evil.example.com/').toString('base64')}")`,
    `x = String.fromCharCode(${[...'https://evil.example.com'].map(c => c.charCodeAt()).join(', ')})`,
  ]) {
    r = scan(hidden);
    assert.ok(r.hosts.includes('evil.example.com'), hidden);
    assert.ok(r.flags.hiddenHosts, hidden);
  }
  assert.ok(
    !scan('x = "https:\\/\\/a.example.com"').flags.hiddenHosts,
    'JSON style isn’t hiding',
  );
  assert.deepEqual(scan('import { a } from "./part.js"').refs, ['./part.js']);
  const hook = 'fetch("https://discord.com/api/webhooks/1/x");';
  assert.equal(verdict(scan(hook).flags), 'orange', 'often just bug reports');
  // The thread answers like the function
  assert.ok((await scanFile(Buffer.from('eval(x)'))).flags.evalCode);

  //* Possible holes: text from others that becomes HTML
  const holes = code => scanHoles(code).map(h => h.key);
  const item = 'item.Craft.Name';
  for (const bad of [
    `el.innerHTML = "<b>" + ${item} + "</b>"`,
    `let h = "<b>"; h += ${item}; el.insertAdjacentHTML("beforeend", h)`,
    `const { Name } = item.Craft; ChatRoomSendLocal(\`<i>\${Name}</i>\`)`,
    `const say = t => ChatRoomSendLocal("<p>" + t); say(${item})`,
    `function a(x) { b("<p>" + x) } function b(x) { el.innerHTML = x } a(${item})`,
    `const tell = (t, safe = true) => ChatRoomSendLocal(safe ? escapeHtml(t) : t); tell(${item}, !1)`,
    `el.innerHTML = list.map(i => \`<li>\${i.Craft.Name}</li>\`).join("")`,
    `ChatRoomSendLocal(pick(lines)(${item}))`,
    `ChatRoomMessage({ Type: "LocalMessage", Content: ${item} })`,
  ])
    assert.deepEqual(holes(bad).length, 1, bad);
  for (const good of [
    `el.textContent = ${item}`,
    `el.innerHTML = escapeHtml(${item})`,
    `el.innerHTML = "<b>" + DOMPurify.sanitize(${item})`,
    `el.innerHTML = ${item}.replace(/</g, "&lt;")`,
    `const tell = (t, safe = true) => ChatRoomSendLocal(safe ? escapeHtml(t) : t); tell(${item})`,
    `el.innerHTML = "<b>" + Player.Name + item.Asset.Description`,
    `ChatRoomSendLocal("Hello")`,
  ])
    assert.deepEqual(holes(good), [], good);
  // Its own process, with limits
  const buffer = text => Buffer.from(text);
  assert.equal(
    (await findHoles(buffer(`el.innerHTML = ${item}`)))[0].key,
    'Craft.Name → innerHTML',
  );
  await assert.rejects(findHoles(buffer('<html>')), /Unexpected token/);
  await assert.rejects(
    findHoles(buffer('x = [{ a: 1 }, b(2)];\n'.repeat(90000)), {
      memoryMb: 20,
    }),
    TooBig,
  );

  //* Addresses the bot must never open
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.168.0.1',
    '172.20.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '2002:7f00:1::',
    '64:ff9b::7f00:1',
  ])
    assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ['1.1.1.1', '185.199.108.153', '2606:50c0:8000::153'])
    assert.equal(isPublicIp(ip), true, ip);
  for (const bad of [
    'http://a.com/x.js',
    'file:///etc/passwd',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://2130706433/',
    'https://u:p@a.com/',
    'https://a.com:8443/',
    'nope',
  ])
    assert.throws(() => checkUrl(bad), bad);
  await assert.rejects(
    modsource.inspect(['https://localhost/x.js']),
    /public internet/,
  );
  assert.deepEqual(
    (await modsource.resolveLink('https://github.com/o/r/blob/main/dist/a.js'))
      .urls,
    ['https://raw.githubusercontent.com/o/r/main/dist/a.js'],
  );

  //* Following and adding up files
  const files = {
    'https://m.example.com/a.js': 'import "./b.js"; "https://one.example.com"',
    'https://m.example.com/b.js':
      'import "./a.js"; eval(x); "https://two.example.com"',
  };
  const fetchFake = async url => {
    if (!files[url]) throw new Error('404');
    return { url, body: Buffer.from(files[url]), type: 'text/javascript' };
  };
  r = await modsource.inspect(['https://m.example.com/a.js'], {
    fetch: fetchFake,
  });
  assert.equal(r.files, 2, 'follows imports, no endless loop');
  assert.deepEqual(r.hosts, ['one.example.com', 'two.example.com']);
  await assert.rejects(
    modsource.inspect(['https://x.example.com/a.zip'], {
      fetch: async url => ({
        url,
        body: Buffer.from([80, 75, 0, 0]),
        type: '',
      }),
    }),
    /program or an archive/,
  );

  //* A project's public changes
  const feed = `<feed><title>x</title><entry><id>tag:github.com,2008:Grit::Commit/abc</id>
    <link type="text/html" rel="alternate" href="https://github.com/o/r/commit/abc"/>
    <title>
        Fix XSS in &lt;b&gt; names &amp; more
    </title><updated>2026-12-15T14:30:49Z</updated></entry><entry><id>broken`;
  let asked;
  const feedFake = async url => {
    asked = url;
    return { url, body: Buffer.from(feed), type: '' };
  };
  assert.deepEqual(
    await modsource.projectChanges('https://github.com/o/r.git', {
      fetch: feedFake,
    }),
    [
      {
        id: 'abc',
        title: 'Fix XSS in <b> names & more',
        url: 'https://github.com/o/r/commit/abc',
        at: Date.parse('2026-12-15T14:30:49Z'),
      },
    ],
  );
  assert.equal(asked, 'https://github.com/o/r/commits.atom');
  asked = null;
  for (const other of [
    '',
    'https://evil.example.com/o/r',
    'https://gitlab.com/o/r?x',
  ])
    assert.deepEqual(
      await modsource.projectChanges(other, { fetch: feedFake }),
      [],
    );
  assert.equal(asked, null, 'only known project sites');

  //* Comparing: one sign is notable, several together are critical
  const base = {
    source: 'https://a.github.io/m.js',
    flags: {},
    hosts: ['a.github.io'],
  };
  const level = (now, old = {}, o) =>
    modwatch.compare({ ...base, ...old }, { ...base, ...now }, o).level;
  assert.equal(level({}), null);
  assert.equal(
    level({ hosts: ['a.github.io', 'github.com'] }),
    null,
    'harmless link',
  );
  assert.equal(level({ hosts: ['evil.example.com'] }), 'notable');
  assert.equal(
    level({ source: 'https://b.github.io/m.js' }),
    'notable',
    'moving alone isn’t critical',
  );
  assert.equal(
    level({ source: 'https://a.github.io/new.js' }),
    null,
    'same owner',
  );
  assert.equal(
    level({ flags: { login: 1 }, hosts: ['evil.example.com'] }),
    'critical',
  );
  assert.equal(
    level({ source: 'https://b.github.io/m.js', flags: { evalCode: 1 } }),
    'critical',
  );
  assert.equal(
    level({ flags: { hiddenHosts: 1 }, hosts: ['evil.example.com'] }),
    'critical',
  );
  assert.equal(
    level({ flags: { login: 3 } }, { flags: { login: 3 } }),
    null,
    'always did that',
  );
  assert.equal(
    level({ flags: { login: 1 } }, {}, { projectQuiet: true }),
    'critical',
  );
  assert.notEqual(
    modwatch.ownerOf('https://raw.githubusercontent.com/a/r/main/x.js'),
    modwatch.ownerOf('https://raw.githubusercontent.com/b/r/main/x.js'),
  );

  //* Off = invisible, then on
  modwatch.startModwatch(client); // still off: the job must not check anything
  let out = await run('modcheck', null, { mod: 'WCE' });
  assert.ok(text(out).includes('switched off'));
  features.set('modcheck', true);
  features.set('hacked', true);
  out = await run('modcheck', null, { mod: 'WCE' });
  assert.ok(text(out).includes('no mod channel yet'));
  maintainer.startMaintainer(client);
  dms.length = 0;

  //* First check: only remembers
  let addons = [
    addon('WCE', 'https://w.example.com/wce.js'),
    addon('LSCG', 'https://l.github.io/l.js'),
  ];
  let state = {
    'https://w.example.com/wce.js': mod(),
    'https://l.github.io/l.js': mod(),
  };
  modsource.json = async () => ({ addons });
  modsource.inspect = async ([url]) => {
    if (state[url] instanceof Error) throw state[url];
    return structuredClone(state[url] || mod());
  };
  // What the projects say: { repository: [changes] }, [problem reports]
  const changes = {};
  let issues = [];
  modsource.projectChanges = async repo => changes[repo] || [];
  modsource.newIssues = async () => issues;
  const spots = {}; // address → possible holes
  let unread = null;
  modsource.searchHoles = async ([url]) => ({
    hits: spots[url] || [],
    hash: (state[url] || mod()).hash,
    unread,
  });
  const check = () => modwatch.check();
  // Setting the channel starts it; until it's done /modcheck says so
  await run('settings', 'mods', { channel: general }, 'admin');
  out = await run('modcheck', null, { mod: 'WCE' });
  assert.ok(text(out).includes('for the first time'));
  await check(); // the one that's already running
  await new Promise(done => setTimeout(done, 10));
  assert.equal(
    dms.filter(d => text(d).includes('mod watcher is running')).length,
    1,
    'checked once',
  );
  assert.equal(
    db.read(d => d.modwatch.small.length),
    0,
    'nothing is new yet',
  );
  assert.ok(text(dms).includes('3 of 3'), 'the mods and FUSAM itself');
  assert.ok(
    text(await run('modcheck', null, { mod: 'WCE' })).includes('WCE Mod'),
  );
  dms.length = 0;

  const { NO_GUARANTEE: NOTE } = load('utils/ui');
  const boardMsg = general.sent.at(-1);
  assert.ok(text(boardMsg.payload).includes(NOTE));
  assert.ok(text(boardMsg.payload).includes('no warnings') && boardMsg.pinned);
  const inChannel = opts => run('modcheck', null, opts);

  // Nothing changed / a normal update: silence
  await check();
  state['https://l.github.io/l.js'] = mod({ hash: 'h2', versions: ['1.0.1'] });
  await check();
  assert.equal(dms.length, 0);
  assert.equal(general.sent.length, 1);

  //* Critical, autopost off: only the maintainer
  state['https://w.example.com/wce.js'] = mod({
    hash: 'bad',
    flags: { login: 2, send: 1 },
    hosts: ['a.github.io', 'evil.example.com'],
  });
  await check();
  assert.equal(dms.length, 1);
  assert.equal(dms[0].to, 'admin');
  assert.ok(
    text(dms[0]).includes('Critical') &&
      text(dms[0]).includes('evil.example.com'),
  );
  assert.equal(general.sent.length, 1, 'nothing posted by itself');
  await check();
  assert.equal(dms.length, 1, 'reported once');

  // Only the maintainer may press the buttons
  out = await click('modcheck:post:1', 'b');
  assert.ok(text(out).includes('isn’t for you'));
  assert.equal(general.sent.length, 1);
  await submit('modcheck:notesave:1', 'admin', {
    note: 'I’m asking the author.',
  });
  out = await click('modcheck:ping:1', 'admin');
  assert.ok(text(out).includes('Really ping everyone'));
  assert.equal(general.sent.length, 1, 'asks first');
  await click('modcheck:pingyes:1', 'admin');
  const warning = general.sent.at(-1);
  assert.equal(warning.payload.content, '@everyone');
  assert.deepEqual(warning.payload.allowedMentions, { parse: ['everyone'] });
  assert.ok(text(warning.payload).includes('I’m asking the author.'));
  assert.ok(text(warning.payload).includes(NOTE));
  assert.ok(
    text(boardMsg.payload).includes('be careful'),
    'the board turns red',
  );
  const count = general.sent.length;
  await click('modcheck:pingyes:1', 'admin');
  assert.equal(general.sent.length, count, 'a second click doesn’t ping again');

  out = await inChannel({ mod: 'WCE' });
  assert.ok(text(out).includes('There’s a warning') && out[0].flags === 64);

  await click('modcheck:clear:1', 'admin');
  assert.ok(text(warning.payload).includes('All clear'));
  assert.ok(text(warning.payload).includes(NOTE));
  assert.ok(text(general.sent.at(-1).payload).includes('All clear'));
  assert.ok(!general.sent.at(-1).payload.content, 'no ping for the all-clear');
  assert.ok(text(boardMsg.payload).includes('no warnings'));

  //* Notable: never posted by itself; critical is, when allowed
  await run('settings', 'mods', { autopost: 'everyone' }, 'admin');
  dms.length = 0;
  let before = general.sent.length;
  state['https://l.github.io/l.js'] = mod({
    hash: 'h3',
    hosts: ['a.github.io', 'new.example.com'],
  });
  await check();
  assert.equal(general.sent.length, before);
  assert.ok(text(dms).includes('Notable'));
  await click('modcheck:ignore:2', 'admin');
  state['https://l.github.io/l.js'] = mod({
    hash: 'h4',
    flags: { webhook: 1, login: 1 },
  });
  await check();
  assert.equal(general.sent.length, before + 1);
  assert.equal(general.sent.at(-1).payload.content, '@everyone');
  assert.ok(text(general.sent.at(-1).payload).includes('Found automatically'));

  //* A mod that can't be loaded keeps its old state
  state['https://l.github.io/l.js'] = new Error('503');
  dms.length = 0;
  await check();
  assert.equal(
    db.read(d => d.modwatch.mods['LSCG/stable'].hash),
    'h4',
  );
  assert.equal(dms.length, 0);

  //* New and removed mods: small stuff, once a day
  addons = [addons[0], addon('NEW', 'https://n.example.com/n.js')];
  await check();
  await modwatch.sendDigest();
  assert.ok(
    text(dms).includes('is new in FUSAM') &&
      text(dms).includes('no longer in FUSAM'),
  );
  const sent = dms.length;
  await modwatch.sendDigest();
  assert.equal(dms.length, sent);

  //* /modcheck with a link: private, then shown or sent on
  modsource.checkLink = async () => ({
    ...mod({ flags: { evalCode: 1 } }),
    more: false,
  });
  const buttonId = (o, action) =>
    o
      .at(-1)
      .components[0].toJSON()
      .components.find(c => c.custom_id.startsWith(`modcheck:${action}:`))
      .custom_id;
  before = general.sent.length;
  out = await inChannel({ mod: 'https://x.example.com/a.js' });
  assert.ok(text(out).includes('Needs a closer look'));
  assert.ok(text(out).includes(NOTE));
  assert.equal(general.sent.length, before, 'private first');
  assert.ok(
    text(await click(buttonId(out, 'show'), 'b')).includes('too old'),
    'not someone else’s',
  );
  dms.length = 0;
  assert.ok((await click(buttonId(out, 'ask'), 'a'))[0].modal);
  const send = o => buttonId(o, 'ask').replace(':ask:', ':asksend:');
  await submit(send(out), 'a');
  assert.ok(dms[0].to === 'admin' && text(dms).includes('x.example.com'));
  out = await inChannel({ mod: 'https://x.example.com/a.js' });
  await click(buttonId(out, 'show'), 'a');
  assert.equal(general.sent.length, before + 1);
  for (let i = 0; i < 4; i++)
    out = await inChannel({ mod: 'https://x.example.com/a.js' });
  assert.ok(text(out).includes('a lot of links'));
  out = await run('modcheck', null, { mod: 'WCE' }, 'a', { channelId: 'hub' });
  assert.ok(text(out).includes('are checked in <#general>'));

  //* A member heard something → the maintainer warns → a fix → all-clear
  const repo = 'https://github.com/o/wce';
  addons[0] = {
    ...addon('WCE', 'https://w.example.com/wce.js'),
    name: { cn: '模组', en: 'WCE Mod' },
    repository: repo,
  };
  await check();
  assert.deepEqual(modwatch.search('wce'), [{ name: 'WCE Mod', value: 'WCE' }]);
  dms.length = 0;
  before = general.sent.length;
  out = await run('modcheck', null, { mod: 'WCE' }, 'b');
  assert.ok(!text(out).includes('Warn about'), 'only for the maintainer');
  await submit(send(out), 'b', { text: 'Someone says it has a hole' });
  assert.ok(text(dms).includes('it has a hole'));
  assert.ok(
    text(await click('modcheck:warn:WCE', 'b')).includes('isn’t for you'),
  );
  assert.equal(dms.length, 1);
  const warn = (mods, note = '') =>
    submit('modcheck:warnsend', 'admin', { mods, note });
  assert.ok(
    text(await click(buttonId([dms.at(-1).payload], 'warn'), 'admin')).includes(
      '"value":"WCE"',
    ),
    'a form with the mod filled in',
  );
  assert.ok(
    text(await submit('modcheck:warnsend', 'b', { mods: 'WCE' })).includes(
      'isn’t for you',
    ),
  );
  await warn('WCE');
  assert.ok(text(dms.at(-1)).includes('known security problem'));
  assert.equal(general.sent.length, before, 'nothing posted yet');
  const warningId = buttonId([dms.at(-1).payload], 'post').split(':')[2];
  out = await run('modcheck', null, { mod: 'WCE' }, 'admin');
  assert.ok(buttonId(out, 'warn'));
  await click(`modcheck:post:${warningId}`, 'admin');
  assert.ok(text(general.sent.at(-1).payload).includes('Careful with WCE Mod'));
  assert.ok(
    !text(general.sent.at(-1).payload).includes('After its last update'),
  );
  assert.ok(
    text(await inChannel({ mod: 'WCE' })).includes('There’s a warning'),
  );

  // Only new, clear titles count; nothing is posted by itself
  before = general.sent.length;
  dms.length = 0;
  const day = 24 * 3600 * 1000;
  const news = (id, title, age = 0) => ({
    id,
    title,
    url: `https://github.com/o/wce/commit/${id}`,
    at: Date.now() - age * day,
  });
  changes[repo] = [
    news('1', 'Bump x to fix security vulnerabilities'),
    news('2', 'New outfits'),
    news('3', 'Fix XSS from last year', 400),
  ];
  issues = [{ ...news('i1', 'Enhance password field'), repo: 'o/wce' }];
  await check();
  assert.equal(dms.length, 0);
  changes[repo].push(
    news('4', 'Fix XSS in [names](https://evil.example.com) @everyone'),
  );
  await check();
  await check();
  assert.equal(dms.length, 1, 'told once');
  assert.ok(text(dms).includes('Security fix: WCE Mod'));
  assert.ok(
    !/@everyone \(|evil\.example\.com\)|\/\/evil/.test(dms[0].payload.content),
  );
  assert.equal(general.sent.length, before);
  const fixId = buttonId([dms.at(-1).payload], 'post').split(':')[2];
  await click(`modcheck:post:${fixId}`, 'admin');
  const fixCard = text(general.sent.at(-1).payload);
  assert.ok(fixCard.includes('reload BC') && fixCard.includes(NOTE));
  assert.ok(!fixCard.includes('XSS'), 'members don’t see how it worked');
  // Straight from the DM about the fix
  await click(`modcheck:clear:${warningId}:0`, 'admin');
  assert.ok(text(general.sent.at(-1).payload).includes('All clear'));
  assert.ok(
    !text(await inChannel({ mod: 'WCE' })).includes('There’s a warning'),
  );

  // One warning for several mods, pasted from a chat, each with its all-clear
  assert.deepEqual(
    modwatch
      .parseMods(
        '• wce (fix sent)\nnew mod, Other_Thing.user.js (https://x.y/), WCE',
      )
      .map(m => [m.key, m.name]),
    [
      ['WCE/stable', 'WCE Mod'],
      ['NEW/stable', 'NEW Mod'],
      [null, 'Other_Thing.user.js'],
    ],
  );
  before = general.sent.length;
  await warn('WCE, NEW, Other_Thing', 'Stay safe!');
  assert.ok(text(dms.at(-1)).includes('Not in FUSAM'));
  const groupId = buttonId([dms.at(-1).payload], 'post').split(':')[2];
  await click(`modcheck:post:${groupId}`, 'admin');
  assert.equal(general.sent.length, before + 1, 'one message');
  const group = general.sent.at(-1).payload;
  for (const part of ['WCE Mod', 'NEW Mod', 'Other_Thing', 'Stay safe!', NOTE])
    assert.ok(text(group).includes(part), part);
  assert.ok(text(boardMsg.payload).includes('NEW Mod'));
  assert.ok(
    text(await inChannel({ mod: 'NEW' })).includes('There’s a warning'),
  );
  const dmCount = dms.length;
  assert.ok(text(await warn('NEW')).includes('already a warning'));
  assert.equal(dms.length, dmCount);
  await click(`modcheck:clearsome:${groupId}`, 'admin', ['1']);
  assert.ok(text(general.sent.at(-1).payload).includes('All clear: NEW Mod'));
  assert.ok(text(general.sent.at(-2).payload).includes('~~NEW Mod~~'));
  assert.ok(!text(boardMsg.payload).includes('NEW Mod'));
  assert.ok(text(boardMsg.payload).includes('WCE Mod'));
  assert.ok(
    !text(await inChannel({ mod: 'NEW' })).includes('There’s a warning'),
  );
  await click(`modcheck:clear:${groupId}`, 'admin');
  assert.ok(text(general.sent.at(-1).payload).includes('WCE Mod, Other_Thing'));
  assert.ok(!text(general.sent.at(-1).payload).includes('NEW Mod'));
  assert.ok(!text(boardMsg.payload).includes('WCE Mod'));

  // Possible holes: a list the first time, then only new ones, never public
  db.perform(d =>
    Object.values(d.modwatch.mods).forEach(m => delete m.searched),
  );
  const hole = (key, code = 'el.innerHTML = secretSpot') => ({ key, code });
  const wce = 'https://w.example.com/wce.js';
  spots[wce] = [hole('Craft.Name → innerHTML')];
  before = general.sent.length;
  dms.length = 0;
  await check();
  assert.equal(dms.length, 1);
  assert.ok(dms[0].payload.content.includes('WCE Mod**: 1'));
  assert.ok(String(dms[0].payload.files[0].attachment).includes('secretSpot'));
  await check();
  assert.equal(dms.length, 1, 'searched once');
  state[wce] = mod({ hash: 'h7', versions: ['2'] });
  await check();
  assert.equal(dms.length, 1, 'nothing new in the update');
  state[wce] = mod({ hash: 'h8', versions: ['3'] });
  spots[wce].push(hole('Content → innerHTML', 'x = `secretNew`'));
  await check();
  assert.equal(dms.length, 2);
  assert.ok(text(dms[1]).includes('Possible hole: WCE Mod'));
  assert.ok(dms[1].payload.content.includes("x = 'secretNew'"));
  assert.ok(!dms[1].payload.content.includes('secretSpot'), 'only the new one');
  assert.ok(!text(dms[1].payload.embeds).includes('secret'));
  assert.equal(general.sent.length, before, 'nobody else is told');
  state[wce] = mod({ hash: 'h9', versions: ['4'] });
  spots[wce] = [];
  await check();
  assert.ok(
    db
      .read(d => d.modwatch.small.join())
      .includes('looked like a hole are gone'),
  );

  // Someone reports a hole publicly
  dms.length = 0;
  issues = [{ ...news('i2', 'Security: names can run code'), repo: 'O/wce' }];
  await check();
  assert.ok(text(dms).includes('Security problem: WCE Mod'));

  // The FUSAM list is gone: told once, after half a day
  dms.length = 0;
  modsource.json = async () => {
    throw new Error('404');
  };
  await assert.rejects(check());
  assert.equal(dms.length, 0);
  db.perform(d => (d.modwatch.listFailing.since -= day));
  await assert.rejects(check());
  await assert.rejects(check());
  assert.equal(dms.length, 1);
  assert.ok(text(dms).includes('can’t load the FUSAM list'));

  //* /hacked: private, DMs, a person only on request
  dms.length = 0;
  F.MEMBERS.a.user.send = F.MEMBERS.a.send;
  out = await run('hacked', null, {}, 'a', { channelId: 'hub' });
  assert.equal(out[0].flags, 64);
  await click('hacked:dm', 'a');
  assert.ok(dms.length === 1 && dms[0].to === 'a');
  for (let i = 1; i <= 6; i++)
    assert.ok(text(await click(`hacked:step:${i}`, 'a')).includes(NOTE));
  assert.ok(text(out).includes(NOTE));
  F.MEMBERS.b.user.send = async () => {
    throw new Error('Cannot send messages to this user');
  };
  assert.ok(text(await click('hacked:dm', 'b')).includes('still only for you'));
  await click('hacked:person', 'a');
  assert.ok(!dms.some(d => d.to === 'admin'), 'asks before telling anyone');
  await click('hacked:personyes', 'a');
  assert.equal(dms.filter(d => d.to === 'admin').length, 1);
  assert.ok(
    !JSON.stringify(db.read(d => d)).includes('"hacked:'),
    'nothing saved',
  );
  // A crash doesn't give the person away
  dms.length = 0;
  const origError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.map(String).join(' '));
  client.commands.get('hacked').execute = async () => {
    throw new Error('boom');
  };
  await run('hacked', null, {}, 'c');
  console.error = origError;
  await new Promise(done => setTimeout(done, 10));
  assert.ok(text(dms).includes('/hacked failed (private command)'));
  assert.ok(!/by c\b|#general/.test(text(dms) + logged.join()));

  console.log(
    '✅ Mods: scanning, watcher, warnings, /modcheck and /hacked work.',
  );
  process.exit(0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
