// Scenario test: the puzzle page (test feature). Picture in the channel →
// puzzle → personal link → web server → sabotage → album. Talks to the real
// web server on a free local port; the pictures are made up here.
// Run: node tests/scenarios/puzzlePage.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const zlib = require('zlib');
const F = require('./fakes');
const { load, run, click, chat, text, client, channels, MEMBERS } = F;

process.env.PUZZLE_URL = 'https://puzzle.test/';
const features = load('services/features');
const page = load('services/puzzlePage');
const web = load('services/puzzleWeb');
const { cleanImage } = load('utils/cleanImage');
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
  assert.match(text(out), /become puzzles now/);
  page.startPuzzlePage(client); // the web server's own port may be taken: only logged
  await new Promise(resolve => setTimeout(resolve, 50));

  let files = {};
  page.download = async url => files[url];
  const post = async (user, list, channelId = 'general') => {
    const { msg } = chat(user, '', channelId);
    msg.attachments = new Map(
      list.map(([name, data, size], i) => {
        files[name] = data;
        return [
          String(i),
          { name, url: name, size: size ?? data?.length, contentType: null },
        ];
      }),
    );
    const from = ch.sent.length;
    msg.reply = p => ch.send(p);
    await onMessage(msg);
    return ch.sent.slice(from);
  };
  const all = () => F.db.read(d => d.puzzlePage.puzzles) || {};

  // Two pictures at once, one broken, one too big
  let sent = await post('a', [
    ['one.png', png(1536, 1024, [secret])],
    ['two.jpg', jpg(exif(1))],
    ['broken.png', Buffer.from('nope')],
    ['huge.png', null, 11 * 1048576],
  ]);
  assert.equal(sent.length, 4);
  assert.match(text(sent[2].payload), /Only PNG and JPG/);
  assert.match(text(sent[3].payload), /too big/);
  assert.deepEqual(Object.keys(all()), ['1', '2']);
  assert.match(text(sent[0].payload), /96 pieces/);
  assert.match(text(sent[1].payload), /blurry/, 'small picture');
  assert.ok(!fs.readFileSync(page.imageFile(all()[1])).includes('SECRET'));
  // Text, and pictures in other channels, are left alone
  assert.equal((await post('a', [])).length, 0);
  F.hub.permissionsFor = ch.permissionsFor;
  await post('a', [['x.png', png(50, 50)]], 'hub');
  assert.equal(Object.keys(all()).length, 2);

  // ---------- Difficulty: only who posted it, and admins ----------
  out = await click('pz:level:1:easy', 'b');
  assert.match(text(out), /Only the person/);
  out = await click('pz:level:1:easy', 'a');
  assert.match(text(out), /54 pieces/);
  out = await click('pz:del:2', 'b');
  assert.match(text(out), /Only the person/);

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
  out = await click('pz:level:1:hard', 'a');
  assert.match(text(out), /already started/);

  // Broken requests don't stop anything
  assert.equal((await get('/api/ping?id=1', A, '{not json')).status, 200);
  await get('/api/ping?id=1', A, 'x'.repeat(5000)).catch(() => {});
  await new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.end('GARBAGE\r\n\r\n'));
    s.on('close', resolve).on('error', () => {});
    s.resume();
  });
  assert.equal((await get('/')).status, 200, 'still running');

  // ---------- Who is puzzling, sabotage ----------
  const ping = (token, body = {}) => json('/api/ping?id=1', token, body);
  await get('/api/puzzle?id=1', B);
  await ping(B, { progress: 43, moved: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  await page.tick();
  const cardText = () => text(sent[0].payload);
  assert.match(cardText(), /<@b> · \*\*43%\*\* · moving pieces/);
  assert.ok(!cardText().includes('pz:level'), 'no change once started');

  out = await click('pz:hit:2:tickle', 'a');
  assert.match(text(out), /Nobody is puzzling/);
  // a and b are puzzling: a can only pick b, not itself
  out = await click('pz:hit:1:dark', 'a');
  assert.match(text(out), /Done/);
  assert.match(text(await click('pz:hit:1:dark', 'a')), /already on them/);
  await click('pz:hit:1:chain', 'a');
  // Reloading the page doesn't help
  const again = await json('/api/puzzle?id=1', B);
  assert.ok(again.dark > 40000 && again.chain);
  assert.deepEqual((await ping(A)).hits, []);
  assert.deepEqual((await ping(B)).hits, ['dark', 'chain']);
  assert.deepEqual((await ping(B)).hits, [], 'only once');
  assert.match(text(await click('pz:hit:1:chain', 'a')), /already on them/);
  await ping(B, { events: ['unchained', 'made up', { x: 1 }, '__proto__'] });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(cardText(), /broke free/);
  assert.match(text(await click('pz:hit:1:chain', 'a')), /Done/);
  // Two others there: a menu
  await get('/api/puzzle?id=1', page.tokenFor('g', 'admin'));
  await ping(page.tokenFor('g', 'admin'));
  out = await click('pz:hit:1:tickle', 'a');
  assert.match(text(out), /Who\?/);
  out = await click('pz:target:1:tickle', 'a', ['b']);
  assert.match(text(out), /On its way/);
  // b wants to be left alone
  await click('pz:calm:1', 'b');
  assert.match(
    text(await click('pz:target:1:tickle', 'a', ['b'])),
    /don’t want/,
  );
  out = await click('pz:hit:1:tickle', 'a');
  assert.ok(!text(out).includes('Who?'), 'b isn’t offered any more');

  // ---------- Finished ----------
  const coins = text(F.db.read(d => d.nestcoins || {}));
  assert.equal((await json('/api/done?id=1', B, { seconds: 1 })).error, 'fast');
  F.db.perform(d => {
    d.puzzlePage.puzzles[1].started.b = Date.now() - 600e3;
  });
  r = await json('/api/done?id=1', B, { seconds: 541 });
  assert.deepEqual([r.place, r.seconds], [1, 541]);
  r = await json('/api/done?id=1', B, { seconds: 5 });
  assert.deepEqual([r.place, r.seconds, r.again], [1, 541, true]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(cardText(), /🥇 <@b> in 9:01/);
  assert.ok(!/<@b> · \*\*/.test(cardText()), 'not puzzling any more');
  assert.equal(text(F.db.read(d => d.nestcoins || {})), coins, 'no coins');
  assert.equal(
    F.db.read(d => d.puzzles?.[1]),
    undefined,
  );

  // ---------- Album: a gap says nothing about the picture ----------
  const album = await json('/api/album', B);
  assert.deepEqual(
    album.map(x => [x.id, x.by, x.seconds]),
    [
      ['2', undefined, undefined],
      ['1', 'a', 541],
    ],
  );
  assert.deepEqual(Object.keys(album[0]), ['id', 'at']);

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
  assert.ok(!all()[1] && !fs.existsSync(file));
  assert.match(text(await click('pz:play:1', 'a')), /gone/);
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
