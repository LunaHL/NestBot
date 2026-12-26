// Scenario test: the puzzle page (test feature). Picture by DM → its day →
// puzzle in the channel → personal link → web server → sabotage → album. Talks to the real
// web server on a free local port; the pictures are made up here.
// Run: node tests/scenarios/puzzlePage.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const zlib = require('zlib');
const F = require('./fakes');
const { load, run, click, chat, text, client } = F;

process.env.PUZZLE_URL = 'https://puzzle.test/';
const features = load('services/features');
const page = load('services/puzzlePage');
const web = load('services/puzzleWeb');
const { cleanImage } = load('utils/cleanImage');
const { localDate } = load('utils/time');
const { zipData } = load('utils/backupZip');
const onMessage = load('events/messageCreate');

// ---------- Made-up pictures ----------
const chunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'latin1');
  data.copy(b, 8);
  b.writeUInt32BE(
    zlib.crc32?.(b.subarray(4, 8 + data.length)) ?? 0,
    8 + data.length,
  );
  return b;
};
function png(w, h, extra = []) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    ...extra,
    chunk('IDAT', zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const seg = (marker, data) => {
  const b = Buffer.alloc(4 + data.length);
  b.writeUInt16BE(0xff00 | marker, 0);
  b.writeUInt16BE(2 + data.length, 2);
  Buffer.from(data, 'latin1').copy(b, 4);
  return b;
};
const jpg = (...extra) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, 'JFIF\0\x01\x01\0\0\x01\0\x01\0\0'),
    ...extra,
    seg(0xc0, '\x08\x02\x58\x03\x20\x01\x01\x11\0'), // 800 × 600
    seg(0xda, '\x01\x01\0\0\x3f\0'),
    Buffer.from([1, 2, 0xff, 0x00, 3, 0xff, 0xd0, 4, 0xff, 0xd9]),
    Buffer.from('SECRET after the end'),
  ]);
const exif = turn =>
  seg(
    0xe1,
    `Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0${String.fromCharCode(turn)}\0\0\0\0\0\0\0SECRET place`,
  );

(async () => {
  // ---------- Hidden data goes, the picture stays ----------
  const secret = chunk('tEXt', Buffer.from('prompt\0SECRET prompt'));
  let r = cleanImage(
    Buffer.concat([png(1536, 1024, [secret]), Buffer.from('SECRET')]),
  );
  assert.deepEqual([r.type, r.width, r.height], ['image/png', 1536, 1024]);
  assert.ok(r.data.equals(png(1536, 1024)), 'only the hidden part is gone');
  r = cleanImage(jpg(exif(6), seg(0xfe, 'SECRET comment')));
  assert.deepEqual(
    [r.type, r.width, r.height],
    ['image/jpeg', 600, 800],
    'a photo taken upright stays upright',
  );
  assert.ok(!r.data.includes('SECRET'));
  assert.ok(r.data.includes('JFIF') && r.data.includes('Exif'));
  assert.ok(!cleanImage(jpg()).data.includes('Exif'));
  for (const bad of [
    Buffer.alloc(0),
    Buffer.from('<svg onload=alert(1)>'),
    png(100, 100).subarray(0, 60),
    jpg().subarray(0, 40),
    png(20000, 1),
    png(0, 5),
  ])
    assert.equal(cleanImage(bad), null);

  // ---------- Off by default ----------
  assert.equal(features.on('puzzlepage'), false);
  const adminPuzzle = () =>
    client.commands
      .get('admin')
      .data.toJSON()
      .options.find(g => g.name === 'puzzle')
      .options.map(o => o.name);
  assert.ok(!adminPuzzle().includes('page'), 'invisible while off');
  features.set('puzzlepage', true);
  assert.ok(adminPuzzle().includes('page'));

  // ---------- The channel: a and b see it, c doesn't ----------
  const ch = F.general;
  const sees = new Set(['a', 'b', 'admin']);
  ch.permissionsFor = m => ({ has: () => sees.has(m.id) });
  let out = await run('admin', 'page', { channel: ch }, 'admin', {
    group: 'puzzle',
  });
  assert.match(text(out), /Puzzles go out in/);
  page.startPuzzlePage(client); // the web server's own port may be taken: only logged
  await new Promise(resolve => setTimeout(resolve, 50));

  const files = {};
  page.download = async url => files[url];
  // Sends pictures to NestBot by DM, returns the answers
  const dm = async (user, list) => {
    const { msg } = chat(user, '');
    const answers = [];
    Object.assign(msg, { guild: null, member: null });
    msg.attachments = new Map(
      list.map(([name, data, size], i) => {
        files[name] = data;
        return [
          String(i),
          { name, url: name, size: size ?? data?.length, contentType: null },
        ];
      }),
    );
    msg.reply = async p => void answers.push(p);
    await onMessage(msg);
    assert.ok(!text(answers).includes('"flags"'), 'normal messages');
    return answers;
  };
  // Buttons and menus in the DM: no server, no member
  const press = (customId, user, values) =>
    click(customId, user, values, { guildId: null, memberPermissions: null });
  const all = () => F.db.read(d => d.puzzlePage.puzzles) || {};
  const day = localDate;

  // ---------- Pictures by DM: next free day, one per member ----------
  let sent = await dm('a', [
    ['broken.png', Buffer.from('nope')],
    ['huge.png', null, 11 * 1048576],
    ['one.png', png(1536, 1024, [secret])],
    ['more.png', png(50, 50)],
  ]);
  assert.equal(sent.length, 4);
  assert.match(text(sent[0]), /Only PNG and JPG/);
  assert.match(text(sent[1]), /too big/);
  assert.match(text(sent[2]), /96 pieces/);
  assert.match(text(sent[3]), /still waiting/, 'one at a time');
  assert.deepEqual(Object.keys(all()), ['1']);
  assert.equal(all()[1].date, day(1));
  assert.ok(!fs.readFileSync(page.imageFile(all()[1])).includes('SECRET'));
  assert.equal(ch.sent.length, 0, 'nothing in the channel before its day');
  // Two at once: never the same day. Admins may send several
  await Promise.all([
    dm('b', [['two.jpg', jpg(exif(1))]]),
    dm('admin', [
      ['x.png', png(900, 900)],
      ['y.png', png(1200, 900)],
    ]),
  ]);
  assert.deepEqual(
    Object.values(all()).map(p => [p.by.id, p.date]),
    [
      ['a', day(1)],
      ['b', day(2)],
      ['admin', day(3)],
      ['admin', day(4)],
    ],
  );
  // Who can't see the channel can't send any; text and channels are left alone
  assert.match(text(await dm('c', [['z.png', png(50, 50)]])), /can’t take/);
  assert.equal((await dm('a', [])).length, 0);
  const { msg: inChannel } = chat('a');
  inChannel.attachments = new Map([['0', { name: 'one.png', url: 'one.png' }]]);
  await onMessage(inChannel);
  assert.equal(Object.keys(all()).length, 4);

  // ---------- Difficulty and day; only admins take a taken day ----------
  out = await press('pz:level:1:easy', 'a');
  assert.match(text(out), /54 pieces/);
  for (const id of ['pz:level:1:hard', 'pz:del:1', 'pz:try:1'])
    assert.match(text(await press(id, 'b')), /gone/, 'not their picture');
  assert.match(text(await click('pz:play:1', 'b')), /gone/, 'not out yet');
  const daysOf = o =>
    JSON.parse(text(o))
      .at(-1)
      .components[1].components[0].options.map(x => x.value);
  assert.ok(!daysOf(out).includes(day(2)), 'members only see free days');
  out = await press('pz:day:1', 'a', [day(2)]);
  assert.match(text(out), /isn’t free/);
  assert.equal(all()[1].date, day(1));
  await press('pz:day:1', 'a', [day(6)]);
  assert.equal(all()[1].date, day(6));
  out = await press('pz:level:3:medium', 'admin');
  assert.ok(daysOf(out).includes(day(2)));
  F.dms.length = 0;
  await press('pz:day:3', 'admin', [day(2)]);
  assert.equal(all()[3].date, day(2));
  assert.equal(all()[2].date, day(1), 'the other one isn’t lost');
  assert.match(text(F.dms), /"to":"b".*An admin needed the day/);

  // ---------- What admins see: days and senders, never the picture ----------
  out = await run('admin', 'queue', {}, 'admin', { group: 'puzzle' });
  assert.match(text(out), /from <@a>/);
  assert.ok(!text(out).includes(all()[1].image) && !text(out).includes('http'));
  assert.match(text(await click('pz:drop', 'b', ['1'])), /Only admins/);
  await click('pz:drop', 'admin', ['4']);
  assert.deepEqual(Object.keys(all()), ['1', '2', '3']);
  await page.postDue();
  assert.equal(ch.sent.length, 0, 'nothing is due today');

  // ---------- Test run; "Today" goes out right away, once a day ----------
  assert.match(text(await press('pz:try:1', 'a')), /test run/);
  // Someone else made the picture
  assert.ok((await press('pz:credit:1', 'a'))[0].modal);
  const credit = (user, name) =>
    F.submit('pz:credit:1', user, { name }, { guildId: null });
  await credit('b', 'nope');
  assert.equal(all()[1].credit, undefined);
  assert.match(text(await credit('a', ' Luna  *B* ')), /Luna \\\\\*B/);
  assert.equal(all()[1].credit, 'Luna *B*');
  const sender = { guildId: 'g', userId: 'a' };
  assert.equal(page.puzzleFor({ guildId: 'g', userId: 'admin' }, '1'), null);
  assert.equal(page.openPuzzle(sender, '1').seed, all()[1].seed + 1);
  assert.deepEqual(page.finish(sender, '1', 5), { trial: true });
  assert.deepEqual(page.album(sender), [], 'not even a gap');
  assert.deepEqual([all()[1].started, all()[1].solved], [{}, {}]);
  out = await press('pz:day:1', 'a', [day(0)]);
  assert.match(text(out), /is out/);
  assert.equal(ch.sent.length, 1);
  assert.match(text(await press('pz:level:1:hard', 'a')), /is out/);
  assert.equal(all()[1].level, 'easy');
  assert.match(text(await press('pz:day:2', 'b', [day(0)])), /isn’t free/);
  // NestBot was off for a while: the oldest first, still only one a day
  F.db.perform(d => {
    const { puzzles } = d.puzzlePage;
    Object.assign(puzzles[1], { date: day(-1), at: Date.now() - 864e5 });
    puzzles[2].date = day(-1);
    puzzles[3].date = day(0);
  });
  await page.postDue();
  await page.postDue();
  assert.equal(ch.sent.length, 2);
  assert.ok(all()[2].messageId && !all()[3].messageId);
  sent = ch.sent;

  // ---------- Personal links ----------
  const linkOf = o =>
    JSON.parse(text(o)).at(-1).components[0].components[0].url;
  const tokenOf = o => linkOf(o).split('#')[1].split('/')[0];
  out = await click('pz:play:1', 'a');
  assert.match(linkOf(out), /^https:\/\/puzzle\.test\/#[0-9a-f]{32}\/1$/);
  assert.equal(out[0].flags, 64, 'only visible to them');
  const A = tokenOf(out);
  assert.equal(tokenOf(await click('pz:play:2', 'a')), A, 'one per person');
  const oldB = tokenOf(await click('pz:play:1', 'b'));
  const B = tokenOf(await click('pz:link:1', 'b'));
  assert.notEqual(oldB, B);
  const C = page.tokenFor('g', 'c');

  // ---------- The web server ----------
  const server = web.makeServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const get = (path, token, body) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    });
  const json = async (...a) => (await get(...a)).json();

  r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  const door = await r.text();
  assert.ok(!/nest|discord|bot\b/i.test(door), 'the address says nothing');
  for (const path of [
    '/api/app',
    '/api/album',
    '/api/puzzle?id=1',
    '/api/image?id=1',
    '/api/peek?id=1',
    '/api/nope',
    '/nope',
  ])
    for (const token of [undefined, 'x', 'f'.repeat(32), oldB, C])
      assert.equal((await get(path, token)).status, 404, `${path} ${token}`);
  for (const id of ['99', '', '__proto__', 'constructor', '../x'])
    assert.equal((await get(`/api/image?id=${id}`, A)).status, 404);
  const app = await (await get('/api/app', A)).text();
  assert.ok(
    app.includes('function cutEdges') && !app.includes('/* page.js */'),
  );

  const p = await json('/api/puzzle?id=1', A);
  assert.equal(p.pieces, 54);
  assert.equal(p.solved, false);
  r = await get('/api/image?id=1', A);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(png(1536, 1024)));

  // Broken requests don't stop anything
  assert.equal((await get('/api/ping?id=1', A, '{not json')).status, 200);
  await get('/api/ping?id=1', A, 'x'.repeat(5000)).catch(() => {});
  await new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.end('GARBAGE\r\n\r\n'));
    s.on('close', resolve).on('error', () => {});
    s.resume();
  });
  assert.equal((await get('/')).status, 200, 'still running');

  // ---------- Everyone who puzzles has a message, sabotage ----------
  const ping = (token, body = {}) => json('/api/ping?id=1', token, body);
  const cardText = () => text(sent[0].payload);
  const players = () => all()[1].players || {};
  const messageOf = u => ch.sent.find(m => m.id === players()[u]?.messageId);
  const wait = () => new Promise(resolve => setTimeout(resolve, 20));
  const later = async (ms, job) => {
    const { now } = Date;
    Date.now = () => now() + ms;
    try {
      return await job();
    } finally {
      Date.now = now;
    }
  };
  assert.match(text(await click('pz:hit:1:tickle:b', 'a')), /Too late/);
  await get('/api/puzzle?id=1', B);
  let count = ch.sent.length;
  await ping(B, { progress: 43, moved: true });
  await ping(B, { progress: 44, moved: true });
  await page.tick();
  assert.equal(ch.sent.length, count + 1, 'one message, then only edits');
  const first = messageOf('b');
  assert.match(text(first.payload), /<@b> is on puzzle #1, moving pieces/);
  assert.match(text(first.payload), /▰▰▰▰▱▱▱▱▱▱ 44%/);
  assert.match(text(first.payload), /pz:hit:1:tickle:b/);
  assert.ok(!cardText().includes('<@b>') && !cardText().includes('pz:hit'));

  assert.match(text(await click('pz:hit:1:dark:b', 'b')), /That’s you/);
  assert.match(text(await click('pz:hit:1:dark:b', 'a')), /Done/);
  assert.match(text(await click('pz:hit:1:dark:b', 'a')), /already on them/);
  await click('pz:hit:1:chain:b', 'a');
  // Reloading the page doesn't help
  const again = await json('/api/puzzle?id=1', B);
  assert.ok(again.dark > 40000 && again.chain);
  assert.deepEqual((await ping(A)).hits, []);
  assert.deepEqual((await ping(B)).hits, ['dark', 'chain']);
  assert.deepEqual((await ping(B)).hits, [], 'only once');
  await ping(B, { events: ['unchained', 'made up', { x: 1 }, '__proto__'] });
  await wait();
  assert.match(text(first.payload), /Blindfolded by <@a>/);
  assert.ok(!text(messageOf('a').payload).includes('Blindfolded'));
  assert.match(text(await click('pz:hit:1:chain:b', 'a')), /Done/);
  // b wants to be left alone, then changes their mind
  await click('pz:calm:1', 'b');
  await wait();
  assert.ok(!text(first.payload).includes('pz:hit'));
  assert.match(text(await click('pz:hit:1:tickle:b', 'a')), /don’t want/);
  await click('pz:calm:1', 'b');
  // Page closed: a break. Back soon: the same message, it stays where it is
  await ping(B, { progress: 44 });
  await later(50000, () => page.tick());
  assert.match(text(first.payload), /<@b> is taking a break.*\*\*44%/);
  assert.ok(!text(first.payload).includes('pz:hit'));
  count = ch.sent.length;
  await ping(B, { progress: 60 });
  await wait();
  assert.equal(ch.sent.length, count, 'no new message');
  assert.ok(!first.deleted && messageOf('b') === first);
  assert.match(text(first.payload), /60%.*pz:hit:1:tickle:b/);
  // Back after a long break: a new message at the bottom, the old one goes
  await later(50000, () => page.tick());
  await later(11 * 60000, async () => {
    await ping(B, { progress: 60 });
    await wait();
  });
  assert.equal(ch.sent.length, count + 1);
  assert.ok(first.deleted && messageOf('b') !== first);
  assert.match(text(messageOf('b').payload), /60%.*pz:hit:1:tickle:b/);
  // Someone deletes the message: they get a new one
  const { fetch: fetchMessage } = ch.messages;
  ch.messages.fetch = async () => {
    throw Object.assign(new Error('Unknown Message'), { code: 10008 });
  };
  await ping(B, { progress: 61 });
  await page.tick();
  ch.messages.fetch = fetchMessage;
  assert.equal(players().b, undefined);
  await page.tick();
  assert.match(text(messageOf('b').payload), /61%/);
  // The channel is gone: no error, and not tried again after every restart
  const { fetch: fetchChannel } = client.channels;
  const { error } = console;
  const errors = [];
  console.error = (...a) => errors.push(a.join(' '));
  client.channels.fetch = async () => {
    throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
  };
  await ping(B, { progress: 62 });
  await page.tick();
  client.channels.fetch = fetchChannel;
  console.error = error;
  assert.deepEqual([errors, players().b], [[], undefined]);
  await page.tick();
  assert.match(text(messageOf('b').payload), /62%/);

  // ---------- A look at the whole picture costs coins, once ----------
  const nestcoins = load('services/nestcoins');
  const setLevel = level =>
    F.db.perform(d => {
      d.puzzlePage.puzzles[1].level = level;
    });
  const buy = token => json('/api/peek?id=1', token, {});
  nestcoins.addCoins('g', 'b', 10500);
  let opened = await json('/api/puzzle?id=1', B);
  assert.deepEqual([opened.peek, opened.balance], [1000, 10500]);
  setLevel('special');
  assert.equal((await json('/api/puzzle?id=1', B)).peek, null);
  assert.equal((await buy(B)).error, 'none');
  setLevel('hard');
  assert.equal((await json('/api/puzzle?id=1', B)).peek, 10000);
  assert.equal((await buy(A)).error, 'poor');
  assert.equal(nestcoins.getBalance('g', 'b'), 10500);
  assert.deepEqual(await Promise.all([buy(B), buy(B)]), [
    { ok: true },
    { ok: true },
  ]);
  assert.equal(nestcoins.getBalance('g', 'b'), 500, 'paid once');
  opened = await json('/api/puzzle?id=1', B);
  assert.deepEqual([opened.peek, opened.balance], [0, 500]);
  assert.equal((await get('/api/peek?id=1', undefined, {})).status, 404);
  setLevel('easy');

  // ---------- Finished: coins, bonus and streak like the daily puzzle ----------
  const puzzles = load('services/puzzle');
  const setDate = date =>
    F.db.perform(d => {
      const p = d.puzzlePage.puzzles[1];
      p.date = date;
      p.started = { a: Date.now() - 600e3, b: Date.now() - 600e3 };
    });
  F.db.perform(d => {
    d.puzzlePage.puzzles[1].started.b = Date.now();
    d.puzzleStreaks = { b: { current: 6, best: 6, lastDate: day(-1) } };
  });
  assert.equal((await json('/api/done?id=1', B, { seconds: 1 })).error, 'fast');
  setDate(day(0));
  r = await json('/api/done?id=1', B, { seconds: 541 });
  // 10 for Easy, +50% streak, 25 for a 7-day streak, 15 for the first
  assert.deepEqual([r.place, r.seconds, r.coins, r.streak], [1, 541, 55, 7]);
  const rich = nestcoins.getBalance('g', 'b');
  r = await json('/api/done?id=1', B, { seconds: 5 });
  assert.deepEqual([r.place, r.seconds, r.again], [1, 541, true]);
  await wait();
  assert.match(cardText(), /🥇 <@b> in \*\*9:01/);
  assert.match(
    text(messageOf('b').payload),
    /🥇 Finished.*<@b> laid.*9:01.*\+55.*7-day/,
  );
  assert.ok(!text(messageOf('b').payload).includes('pz:hit'));
  // The other puzzle of the same day: coins, but no second day or milestone
  puzzles.setPuzzle({ link: 'https://x.test', code: 'K', difficulty: 'easy' });
  r = puzzles.solve('g', 'b', 'k');
  assert.deepEqual([r.reward, r.position], [30, 1]);
  assert.equal(nestcoins.getBalance('g', 'b') >= rich + 30, true);
  assert.deepEqual(puzzles.getStreak('b'), { current: 7, best: 7 });
  // A day late: into the album, but nothing else
  setDate(day(-1));
  const before = nestcoins.getBalance('g', 'a');
  r = await json('/api/done?id=1', A, { seconds: 300 });
  assert.deepEqual([r.place, r.coins, r.streak], [2, 0, 0]);
  await wait();
  assert.equal(nestcoins.getBalance('g', 'a'), before);
  assert.deepEqual(puzzles.getLeaderboard().solved, [['b', 2]]);
  const { getUserStats } = load('services/stats');
  assert.equal(getUserStats('g', 'b').puzzle.solved, 2);
  assert.equal(getUserStats('g', 'a').puzzle.solved, 0);

  // ---------- Album: a gap says nothing about the picture ----------
  const album = await json('/api/album', B);
  assert.deepEqual(
    album.map(x => [x.id, x.by, x.seconds]),
    [
      ['2', undefined, undefined],
      ['1', 'Luna *B*', 541],
    ],
  );
  assert.deepEqual(Object.keys(album[0]), ['id', 'at']);

  // ---------- The move: the page becomes the Puzzle of the Day ----------
  const { TASKS } = load('services/reminders');
  const info = async user => text(await run('puzzle', 'info', {}, user));
  const oldFor = date =>
    puzzles.setPuzzle({
      link: 'https://x.test',
      code: 'K',
      difficulty: 'easy',
      date,
    });
  assert.equal(page.isDaily('g'), false);
  assert.equal(page.dailyToday('g').length, 0);
  assert.match(await info('a'), /Enter code/, 'the test stays separate');
  const main = F.hub;
  main.permissionsFor = m => ({ has: () => m.id !== 'e' });
  puzzles.setChannel('g', 'hub', 'pingrole');
  // Planned with a code: tomorrow. Waiting: one for tomorrow, one overdue
  oldFor(day(1));
  F.db.perform(d => {
    d.puzzlePage.puzzles[3].date = day(1);
  });
  // A test puzzle of today is out in the old channel
  setDate(day(0));
  F.dms.length = 0;
  out = await run('admin', 'page', { channel: main }, 'admin', {
    group: 'puzzle',
  });
  assert.match(
    text(out),
    /is the Puzzle of the Day.*Still planned with a code: \*\*2/,
  );
  await wait();
  assert.equal(page.isDaily('g'), true);
  assert.equal(all()[3].date, day(2), 'the code puzzle keeps its day');
  assert.match(text(F.dms), /comes on the day of yours/);
  assert.match(text(F.dms), /channel changed/);
  // Pictures from the test channel stay with who saw it, or solved them
  const D = page.tokenFor('g', 'd');
  assert.deepEqual(await json('/api/album', D), []);
  assert.equal((await get('/api/image?id=1', D)).status, 404);
  assert.ok((await json('/api/album', B)).length);
  // b sent 2 and solved 1
  sees.delete('b');
  assert.deepEqual(
    (await json('/api/album', B)).map(x => x.id),
    ['2', '1'],
  );
  sees.add('b');

  // Today has a code: the picture waits. Without it, today goes out and pings
  await page.postDue();
  assert.equal(main.sent.length, 0);
  assert.match(text(await press('pz:day:3', 'admin', [day(0)])), /isn’t free/);
  puzzles.removePuzzle(day(0));
  assert.match(text(await press('pz:day:3', 'admin', [day(0)])), /is out/);
  await page.postDue();
  assert.equal(
    main.sent.length,
    1,
    'the test puzzle of today doesn’t block it',
  );
  const daily = main.sent[0].payload;
  assert.equal(daily.content, '<@&pingrole>');
  assert.deepEqual(daily.allowedMentions, { roles: ['pingrole'] });
  assert.match(text(daily), /Puzzle of the Day.*no codes any more/);
  assert.ok(fs.existsSync(daily.files[0]));
  // /puzzle info, history, reminders
  assert.match(await info('d'), /Not solved yet/);
  assert.ok(!(await info('d')).includes('pz:del'));
  assert.match(text(await run('puzzle', 'history')), /channels\/g\/hub\/m/);
  assert.equal(TASKS.puzzle.open('g', 'd'), true);
  assert.match(TASKS.puzzle.text('g'), /channels\/g\/hub/);
  await json('/api/puzzle?id=3', D);
  F.db.perform(d => {
    d.puzzlePage.puzzles[3].started.d = Date.now() - 600e3;
  });
  r = await json('/api/done?id=3', D, { seconds: 300 });
  assert.deepEqual([r.place, r.streak], [1, 1]);
  assert.equal(TASKS.puzzle.open('g', 'd'), false);
  assert.match(await info('d'), /🥇 Solved in \*\*5:00/);
  assert.match(linkOf(await click('pz:album:3', 'd')), /#[0-9a-f]{32}$/);
  // Numbers count what came out in that channel, not the tests or what waits
  await wait();
  assert.ok(main.sent.some(m => /<@d> laid puzzle #1 /.test(text(m.payload))));
  // The day after: recap on the next card, also on one with a code
  assert.deepEqual(page.resultsOn('g', day(0)), [
    { userId: 'd', seconds: 300 },
  ]);
  F.db.perform(d => {
    d.puzzlePage.puzzles[3].date = day(-1);
  });
  const next = puzzles.puzzleEmbed(day(0), puzzles.getPuzzle(day(1)), {
    recap: true,
    guildId: 'g',
  });
  assert.match(text(next), /Solved by \*\*1.*<@d>.*/);
  assert.match(text(next), /Soon without codes/);

  // ---------- Nothing for tomorrow: one hint in the evening ----------
  const RealDate = Date;
  const evening = async (hour, job) => {
    const time = load('utils/time').nowInTZ();
    const shift = (hour - time.getHours()) * 3600e3;
    global.Date = class extends RealDate {
      constructor(...a) {
        super(...(a.length ? a : [RealDate.now() + shift]));
      }
      static now() {
        return RealDate.now() + shift;
      }
    };
    try {
      return await job();
    } finally {
      global.Date = RealDate;
    }
  };
  const hints = () =>
    main.sent.filter(m => /needs a picture/.test(text(m.payload)));
  F.db.perform(d => {
    d.puzzlePage.puzzles[3].date = day(0);
  });
  await evening(20, () => page.hintEmpty());
  assert.equal(hints().length, 0, 'tomorrow has one with a code');
  puzzles.removePuzzle(day(1));
  await evening(12, () => page.hintEmpty());
  assert.equal(hints().length, 0, 'not at noon');
  await evening(20, () => page.hintEmpty());
  await evening(21, () => page.hintEmpty());
  assert.equal(hints().length, 1, 'once');
  // And back to the test channel
  page.setChannel('g', 'general');
  assert.equal(page.isDaily('g'), false);

  // ---------- Backup, leaving, switching off, removing ----------
  assert.ok(!zipData().buffer.includes('puzzle-images'));
  assert.ok(fs.existsSync(page.imageFile(all()[1])));
  sees.delete('b');
  assert.equal((await get('/api/album', B)).status, 404, 'lost the channel');
  sees.add('b');
  F.db.perform(d => {
    d.puzzlePage.links[B].lastUsed = Date.now() - 8 * 864e5;
  });
  assert.equal((await get('/api/album', B)).status, 404, 'link too old');
  const file = page.imageFile(all()[1]);
  await click('pz:del:1', 'admin');
  await wait();
  assert.ok(!all()[1] && !fs.existsSync(file));
  assert.ok(
    sent
      .filter(m => /laid puzzle #1/.test(text(m.payload)))
      .every(m => m.deleted),
  );
  assert.match(text(await click('pz:play:1', 'a')), /gone/);
  assert.match(text(await click('pz:del:2', 'a')), /Only the person/);
  features.set('puzzlepage', false);
  assert.equal((await get('/api/album', A)).status, 404, 'switched off');
  assert.match(text(await click('pz:play:2', 'a')), /switched off/);

  console.log(
    '✅ Puzzle page: pictures, links, web server, sabotage and album work.',
  );
  process.exit(0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
