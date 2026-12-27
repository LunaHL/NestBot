'use strict';
const $ = id => document.getElementById(id);
const WORLD = 1600; // the picture's long side in table units
const TABLES = ['#3d5f63', '#7d8b86', '#26343a', '#c9c5b8', '#5b4a57'];

function rng(seed) {
  // mulberry32: same seed = same cut
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}

/**
 * A canvas we paint once and keep: in normal memory. On the graphics card the
 * browser can lose it at any time, and only the pieces' shadows are left.
 */
function keptCanvas(w, h) {
  const c = makeCanvas(w, h);
  c.getContext('2d', { willReadFrequently: true });
  c.addEventListener('contextrestored', () => {
    save(); // empty after all: start again from what's saved
    location.reload();
  });
  return c;
}

// ---------- The cut ----------
function gridFor(n, w, h) {
  const cols = Math.max(2, Math.round(Math.sqrt((n * w) / h)));
  return { cols, rows: Math.max(2, Math.round(n / cols)) };
}
/** Every edge as a list of points: 2 = straight, 10 = three Bézier curves with a tab. */
function cutEdges(cols, rows, cw, ch, seed) {
  const r = rng(seed),
    size = Math.min(cw, ch);
  const between = (lo, hi) => lo + r() * (hi - lo);
  function edge(x, y, dx, dy, border) {
    if (border)
      return [
        [x, y],
        [x + dx, y + dy],
      ];
    const f = r() < 0.5 ? -1 : 1,
      a = between(-0.08, 0.08), // how the edge swings before the tab
      e = between(-0.08, 0.08), // and after it
      b = between(-0.1, 0.1), // the tab's place
      c = between(-0.02, 0.02),
      d = between(-0.035, 0.035), // how much it leans
      t = between(0.065, 0.11), // its length
      n = between(0.05, 0.14), // its neck: thin or wide
      k = between(0.7, 1.3); // its head: flat or long
    const len = Math.hypot(dx, dy),
      ux = dx / len,
      uy = dy / len;
    // Measured from the middle in "size", so tabs stay round on long pieces too
    const p = (l, w) => [
      x + dx / 2 + ux * (l - 0.5) * size - uy * w * f * size,
      y + dy / 2 + uy * (l - 0.5) * size + ux * w * f * size,
    ];
    return [
      [x, y],
      p(0.2, a),
      p(0.5 + b + d, -t + c),
      p(0.5 - n + b, t + c),
      p(0.5 - n + b - k * (n + d), t + c + 2 * t * k),
      p(0.5 + n + b + k * (n - d), t + c + 2 * t * k),
      p(0.5 + n + b, t + c),
      p(0.5 + b + d, -t + c),
      p(0.8, e),
      [x + dx, y + dy],
    ];
  }
  const horiz = [],
    vert = [];
  for (let y = 0; y <= rows; y++) {
    horiz.push([]);
    for (let x = 0; x < cols; x++)
      horiz[y].push(edge(x * cw, y * ch, cw, 0, y === 0 || y === rows));
  }
  for (let y = 0; y < rows; y++) {
    vert.push([]);
    for (let x = 0; x <= cols; x++)
      vert[y].push(edge(x * cw, y * ch, 0, ch, x === 0 || x === cols));
  }
  return { horiz, vert };
}
function traceEdge(path, pts) {
  if (pts.length === 2) return path.lineTo(pts[1][0], pts[1][1]);
  for (let i = 1; i < 10; i += 3)
    path.bezierCurveTo(...pts[i], ...pts[i + 1], ...pts[i + 2]);
}
function piecePath(edges, x, y) {
  const top = edges.horiz[y][x],
    p = new Path2D();
  p.moveTo(top[0][0], top[0][1]);
  traceEdge(p, top);
  traceEdge(p, edges.vert[y][x + 1]);
  traceEdge(p, [...edges.horiz[y + 1][x]].reverse());
  traceEdge(p, [...edges.vert[y][x]].reverse());
  p.closePath();
  return p;
}

// ---------- State ----------
const table = $('table'),
  ctx = table.getContext('2d', { alpha: false });
const still = makeCanvas(1, 1),
  stillCtx = still.getContext('2d', { alpha: false });
const cam = { x: 0, y: 0, s: 1 }; // screen = (world - cam) * s
for (const c of [table, still])
  c.addEventListener('contextrestored', () => {
    dirty = true;
  });
let vw = 0,
  vh = 0,
  dpr = 1;
let G = null; // the running puzzle
let edgesOnly = false,
  soundOn = true,
  tableNo = 0,
  dirty = true,
  dragDirty = false;
const BAR = 88; // room for the toolbar
const TOP = 66; // and for what's on top

function buildGame(pic, n, seed, saved) {
  const src = pic.canvas,
    k = WORLD / Math.max(src.width, src.height);
  const W = src.width * k,
    H = src.height * k,
    { cols, rows } = gridFor(n, W, H);
  const cw = W / cols,
    ch = H / rows,
    m = Math.ceil(Math.max(cw, ch) * 0.36);
  const q = Math.min(1.35, Math.max(1, 1 / k)); // resolution of the pieces
  const img = keptCanvas(W * q, H * q),
    ig = img.getContext('2d');
  ig.imageSmoothingQuality = 'high';
  ig.drawImage(src, 0, 0, img.width, img.height);
  const edges = cutEdges(cols, rows, cw, ch, seed),
    pieces = [];
  // All pieces on one sheet: one picture for the graphics card instead of hundreds
  const bw = cw + 2 * m,
    bh = ch + 2 * m,
    tw = Math.ceil(bw * q),
    th = Math.ceil(bh * q),
    sw = Math.ceil(bw / 2),
    shh = Math.ceil(bh / 2);
  const sheet = keptCanvas(tw * cols, th * rows),
    b = sheet.getContext('2d'),
    shadows = keptCanvas(sw * cols, shh * rows),
    s = shadows.getContext('2d');
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const id = y * cols + x,
        path = piecePath(edges, x, y),
        ox = x * cw - m,
        oy = y * ch - m;
      b.setTransform(q, 0, 0, q, x * tw, y * th);
      b.translate(-ox, -oy);
      const pat = b.createPattern(img, 'no-repeat');
      pat.setTransform(new DOMMatrix().scale(1 / q));
      b.fillStyle = b.strokeStyle = pat;
      b.fill(path);
      b.lineWidth = 0.8;
      b.stroke(path);
      b.save();
      b.clip(path); // cardboard edge: light top left, shadow bottom right
      const bev = Math.max(1.1, Math.min(cw, ch) * 0.018);
      b.lineWidth = bev * 1.5;
      b.translate(bev * 0.7, bev * 0.7);
      b.strokeStyle = 'rgba(255,255,255,.42)';
      b.stroke(path);
      b.translate(-bev * 1.4, -bev * 1.4);
      b.strokeStyle = 'rgba(0,0,0,.42)';
      b.stroke(path);
      b.restore();
      s.setTransform(1, 0, 0, 1, x * sw, y * shh);
      s.shadowColor = '#000';
      s.shadowBlur = Math.max(2, Math.min(cw, ch) * 0.035);
      s.shadowOffsetX = 9000;
      s.translate(-9000, 0);
      s.scale(0.5, 0.5);
      s.translate(-ox, -oy);
      s.fill(path);
      pieces.push({
        id,
        cx: x,
        cy: y,
        path,
        ox,
        oy,
        bw,
        bh,
        edge: !x || !y || x === cols - 1 || y === rows - 1,
        group: null,
      });
    }
  G = {
    pic,
    n,
    seed,
    W,
    H,
    cols,
    rows,
    cw,
    ch,
    m,
    img,
    sheet,
    shadows,
    tw,
    th,
    sw,
    shh,
    q,
    pieces,
    groups: [],
    flash: null,
    time: saved?.time || 0,
    tick: performance.now(),
    fade: 0,
    done: false,
  };
  const list = saved?.groups || pieces.map(p => [0, 0, [p.id]]);
  for (const [x, y, ids] of list) {
    const group = { x, y, pieces: ids.map(i => pieces[i]) };
    group.pieces.forEach(p => {
      p.group = group;
    });
    G.groups.push(group);
  }
  edgesOnly = false;
  $('bEdges').setAttribute('aria-pressed', 'false');
  $('bar').hidden = $('status').hidden = false;
  $('count').textContent = `${pieces.length} pieces`;
  $('done').hidden = true;
  const pv = $('preview').firstElementChild,
    small = 680 / Math.max(W, H);
  pv.width = W * small;
  pv.height = H * small;
  pv.getContext('2d').drawImage(img, 0, 0, pv.width, pv.height);
  resetFx();
  if (!saved) tidy();
  sortGroups();
  showProgress();
  fit(false, true);
  if (G.groups.length === 1) finish(true);
  save();
  dirty = true;
}

// ---------- Saving ----------
const saveKey = id => `puzzle:${id}`;
function store(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode or full: goes on without saving */
  }
}
function load(k) {
  try {
    return JSON.parse(localStorage.getItem(k));
  } catch {
    return null;
  }
}
function countTime() {
  const now = performance.now();
  if (G && !G.done && !document.hidden) G.time += Math.min(now - G.tick, 60000); // long breaks don't count
  if (G) G.tick = now;
}
function save() {
  if (!G) return;
  countTime();
  store(
    saveKey(G.pic.id),
    JSON.stringify({
      n: G.n,
      seed: G.seed,
      time: Math.round(G.time),
      groups: G.groups.map(g => [
        Math.round(g.x * 10) / 10,
        Math.round(g.y * 10) / 10,
        g.pieces.map(p => p.id),
      ]),
    }),
  );
}

// ---------- Camera ----------
const toWorld = (sx, sy) => [cam.x + sx / cam.s, cam.y + sy / cam.s];
function zoomAt(sx, sy, f) {
  const s = Math.min(5, Math.max(0.06, cam.s * f)),
    [wx, wy] = toWorld(sx, sy);
  cam.s = s;
  cam.x = wx - sx / s;
  cam.y = wy - sy / s;
  dirty = true;
  fitted = false;
}
function groupBounds(g) {
  let x0 = 1e9,
    y0 = 1e9,
    x1 = -1e9,
    y1 = -1e9;
  for (const p of g.pieces) {
    x0 = Math.min(x0, p.cx);
    y0 = Math.min(y0, p.cy);
    x1 = Math.max(x1, p.cx + 1);
    y1 = Math.max(y1, p.cy + 1);
  }
  return [g.x + x0 * G.cw, g.y + y0 * G.ch, g.x + x1 * G.cw, g.y + y1 * G.ch];
}
let glide = null,
  fitted = false, // fitted: view not changed since "see everything"
  closer = false; // the button offers to zoom in
const CLOSE = 44; // a piece this big (in pixels) is easy to see and to grab
const touchScreen = matchMedia('(pointer: coarse)');
const tooSmall = s =>
  touchScreen.matches && Math.min(G.cw, G.ch) * s < CLOSE - 1;
/** Show everything. near: on touch screens only as much as stays big enough. */
function fit(animated = true, near = false) {
  let [x0, y0, x1, y1] = [1e9, 1e9, -1e9, -1e9];
  for (const g of G.groups)
    if (visible(g)) {
      const b = groupBounds(g);
      x0 = Math.min(x0, b[0]);
      y0 = Math.min(y0, b[1]);
      x1 = Math.max(x1, b[2]);
      y1 = Math.max(y1, b[3]);
    }
  if (x0 > x1) return;
  const pad = Math.min(36, vw * 0.04),
    // finished: the panel with the result is there instead of the tools
    h = vh - (G.done ? $('done').offsetHeight + 28 : BAR) - TOP,
    all = Math.min(1.6, (vw - 2 * pad) / (x1 - x0), (h - 2 * pad) / (y1 - y0));
  near &&= tooSmall(all);
  if (near) {
    // the biggest joined part, or where the free middle and loose pieces meet
    const big = G.groups.find(g => g.pieces.length > 1 && visible(g));
    [x0, y0, x1, y1] = big ? groupBounds(big) : [0, 0, G.W, 0];
  }
  const s = near ? CLOSE / Math.min(G.cw, G.ch) : all;
  const to = {
    s,
    x: (x0 + x1) / 2 - vw / 2 / s,
    y: (y0 + y1) / 2 - (TOP + h / 2) / s,
  };
  if (animated && !matchMedia('(prefers-reduced-motion: reduce)').matches)
    glide = { from: { ...cam }, to, t: performance.now() };
  else {
    glide = null;
    Object.assign(cam, to);
  }
  dirty = true;
  fitted = !near;
}
function showFit() {
  if (closer === (fitted && tooSmall(cam.s))) return;
  closer = !closer;
  $('fitText').textContent = closer ? 'Zoom in' : 'See all';
  $('fitPlus').toggleAttribute('hidden', !closer);
}

// ---------- Groups ----------
const visible = g => !edgesOnly || g.pieces.some(p => p.edge);
function sortGroups() {
  G.groups.sort((a, b) => b.pieces.length - a.pieces.length);
} // single pieces are always on top
/** Spread loose pieces around the free middle and joined parts, without overlaps. */
function tidy() {
  const singles = G.groups.filter(g => g.pieces.length === 1),
    px = G.cw * 1.64,
    py = G.ch * 1.64;
  const blocked = G.groups.filter(g => g.pieces.length > 1).map(groupBounds);
  blocked.push([0, 0, G.W, G.H]); // room to puzzle in the middle
  const mid = blocked.reduce((a, b) => [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ]);
  const mx = (mid[0] + mid[2]) / 2,
    my = (mid[1] + mid[3]) / 2,
    ratio = vw / Math.max(200, vh - BAR - TOP),
    slots = [];
  const nx = Math.ceil(
      (mid[2] - mid[0]) / px + Math.sqrt(singles.length * ratio * 2) + 4,
    ),
    ny = Math.ceil(
      (mid[3] - mid[1]) / py + Math.sqrt((singles.length * 2) / ratio) + 4,
    );
  for (let i = -nx; i <= nx; i++)
    for (let k = -ny; k <= ny; k++) {
      const x = mx + i * px,
        y = my + k * py;
      if (
        blocked.some(
          b =>
            x > b[0] - px * 0.62 &&
            x < b[2] + px * 0.62 &&
            y > b[1] - py * 0.62 &&
            y < b[3] + py * 0.62,
        )
      )
        continue;
      slots.push([x, y, Math.max(Math.abs(x - mx) / ratio, Math.abs(y - my))]);
    }
  slots.sort((a, b) => a[2] - b[2]);
  slots.length = singles.length;
  for (let i = slots.length - 1; i > 0; i--) {
    const k = (Math.random() * (i + 1)) | 0;
    [slots[i], slots[k]] = [slots[k], slots[i]];
  }
  singles.forEach((g, i) => {
    const p = g.pieces[0];
    g.x =
      slots[i][0] - (p.cx + 0.5) * G.cw + (Math.random() - 0.5) * G.cw * 0.12;
    g.y =
      slots[i][1] - (p.cy + 0.5) * G.ch + (Math.random() - 0.5) * G.ch * 0.12;
  });
  dirty = true;
}
function neighbours(p) {
  const out = [];
  if (p.cx) out.push(G.pieces[p.id - 1]);
  if (p.cx < G.cols - 1) out.push(G.pieces[p.id + 1]);
  if (p.cy) out.push(G.pieces[p.id - G.cols]);
  if (p.cy < G.rows - 1) out.push(G.pieces[p.id + G.cols]);
  return out;
}
/** After letting go: join everything that's close enough to its real neighbour. */
function snap(g) {
  // Fingers are less exact than a mouse
  const [most, px] = touchScreen.matches ? [0.45, 13] : [0.3, 9];
  const tol = Math.min(
    Math.min(G.cw, G.ch) * most,
    Math.max(Math.min(G.cw, G.ch) * 0.17, px / cam.s),
  );
  let joined = false,
    again = true;
  while (again) {
    again = false;
    for (const p of g.pieces) {
      const near = neighbours(p).find(
        o =>
          o.group !== g &&
          visible(o.group) &&
          Math.hypot(o.group.x - g.x, o.group.y - g.y) < tol,
      );
      if (!near) continue;
      const other = near.group;
      // The bigger part stays, the smaller one moves
      if (other.pieces.length >= g.pieces.length) {
        g.x = other.x;
        g.y = other.y;
      }
      other.pieces.forEach(o => {
        o.group = g;
      });
      g.pieces.push(...other.pieces);
      G.groups.splice(G.groups.indexOf(other), 1);
      joined = again = true;
      break;
    }
  }
  return joined;
}
function drop(g) {
  const joined = snap(g);
  if (joined) {
    G.flash = { g, t: performance.now() };
    click(g.pieces.length);
    showProgress();
  }
  if (fx.chain && G.pieces[fx.chain.key].group.pieces.length > 1) unchain();
  sortGroups();
  save();
  dirty = true;
  if (G.groups.length === 1) finish(false);
}
function showProgress() {
  const n = Math.floor(
    (100 * (G.pieces.length - G.groups.length)) / (G.pieces.length - 1),
  );
  $('progress').textContent = `${n}%`;
  $('meter').value = n;
}
function finish(already) {
  G.done = true;
  edgesOnly = false;
  resetFx();
  setTimeout(report, 0);
  G.fade = already ? 1 : performance.now();
  const s = Math.round(G.time / 1000),
    pad = v => String(v).padStart(2, '0');
  finishText = `${G.pieces.length} pieces in ${s >= 3600 ? Math.floor(s / 3600) + ':' + pad(Math.floor(s / 60) % 60) : Math.floor(s / 60)}:${pad(s % 60)}`;
  $('done').hidden = false;
  $('bar').hidden = true;
  if ($('more').matches(':popover-open')) $('more').hidePopover();
  $('preview').hidden = true;
  $('bPreview').setAttribute('aria-pressed', 'false');
  fit(!already);
  if (!already)
    [0, 110, 220, 380].forEach((d, i) =>
      setTimeout(() => tone([523, 659, 784, 1047][i], 0.5, 0.11), d),
    );
}

// ---------- Sound ----------
let audio = null;
function tone(f, len, vol) {
  if (!soundOn) return;
  audio ||= new AudioContext();
  if (audio.state === 'suspended') audio.resume();
  const o = audio.createOscillator(),
    v = audio.createGain(),
    t = audio.currentTime;
  o.type = 'triangle';
  o.frequency.setValueAtTime(f, t);
  v.gain.setValueAtTime(vol, t);
  v.gain.exponentialRampToValueAtTime(0.0001, t + len);
  o.connect(v).connect(audio.destination);
  o.start(t);
  o.stop(t + len);
}
function click() {
  tone(190, 0.07, 0.32);
  setTimeout(() => tone(1150, 0.035, 0.09), 14);
}

// ---------- Drawing ----------
const drawPiece = (c, p, g) =>
  c.drawImage(
    G.sheet,
    p.cx * G.tw,
    p.cy * G.th,
    G.tw,
    G.th,
    g.x + p.ox,
    g.y + p.oy,
    G.tw / G.q,
    G.th / G.q,
  );
function drawGroup(c, g, lifted, view) {
  const list = g.pieces.filter(p => {
    const x = g.x + p.ox,
      y = g.y + p.oy;
    return (
      x < view[2] && y < view[3] && x + p.bw > view[0] && y + p.bh > view[1]
    );
  });
  if (!list.length) return;
  const d = Math.min(G.cw, G.ch) * (lifted ? 0.085 : 0.022);
  c.globalAlpha = lifted ? 0.42 : 0.6;
  for (const p of list)
    c.drawImage(
      G.shadows,
      p.cx * G.sw,
      p.cy * G.shh,
      G.sw,
      G.shh,
      g.x + p.ox + d,
      g.y + p.oy + d,
      G.sw * 2,
      G.shh * 2,
    );
  c.globalAlpha = 1;
  for (const p of list) drawPiece(c, p, g);
  if (fx.chain)
    for (const p of list)
      if (fx.chain.ids.has(p.id)) drawChain(c, p, g);
      else if (fx.chain.key === p.id) drawKey(c, p, g);
}
function render(now) {
  requestAnimationFrame(render);
  if (!G) return;
  if (glide) {
    const k = Math.min(1, (now - glide.t) / 380),
      e = 1 - (1 - k) ** 3,
      a = glide.from,
      b = glide.to;
    cam.s = a.s * (b.s / a.s) ** Math.max(0, e);
    cam.x = a.x + (b.x - a.x) * e;
    cam.y = a.y + (b.y - a.y) * e;
    dirty = true;
    if (k >= 1) glide = null;
  }
  if (drag) edgePan(now);
  const wobble = stepFx(now);
  if (G.flash || (G.done && G.fade !== 1)) dragDirty = true;
  if (!dirty && !dragDirty) return;
  const k = cam.s * dpr;
  const view = [cam.x, cam.y, cam.x + vw / cam.s, cam.y + vh / cam.s];
  if (dirty) {
    showFit();
    // the table without the held piece; it stays as it is while dragging
    stillCtx.setTransform(1, 0, 0, 1, 0, 0);
    stillCtx.fillStyle = TABLES[tableNo];
    stillCtx.fillRect(0, 0, still.width, still.height);
    // a lamp over the table: bright in the middle, darker at the edges
    const [lw, lh] = [still.width, still.height];
    const lamp = stillCtx.createRadialGradient(
      lw / 2,
      lh * 0.4,
      0,
      lw / 2,
      lh * 0.4,
      Math.hypot(lw, lh) * 0.6,
    );
    lamp.addColorStop(0, 'rgba(255,255,255,.1)');
    lamp.addColorStop(0.5, 'rgba(0,0,0,0)');
    lamp.addColorStop(1, 'rgba(0,0,0,.26)');
    stillCtx.fillStyle = lamp;
    stillCtx.fillRect(0, 0, lw, lh);
    stillCtx.setTransform(k, 0, 0, k, -cam.x * k, -cam.y * k);
    stillCtx.imageSmoothingQuality = 'medium';
    for (const g of G.groups)
      if (g !== drag?.g && visible(g)) drawGroup(stillCtx, g, false, view);
  }
  dirty = dragDirty = false;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(still, 0, 0);
  ctx.setTransform(k, 0, 0, k, -cam.x * k, -cam.y * k);
  ctx.imageSmoothingQuality = 'medium';
  if (drag) {
    ctx.save();
    ctx.translate(...wobble);
    drawGroup(ctx, drag.g, true, view);
    ctx.restore();
  }
  if (G.flash) {
    // short flash when pieces snap
    const f = 1 - (now - G.flash.t) / 260;
    if (f <= 0 || !G.groups.includes(G.flash.g)) {
      G.flash = null;
      dragDirty = true;
    } else {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = Math.min(1, f) * 0.3;
      const g = G.flash.g;
      for (const p of g.pieces) drawPiece(ctx, p, g);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
  }
  if (G.done) {
    const f =
        G.fade === 1 ? 1 : Math.max(0, Math.min(1, (now - G.fade - 500) / 900)),
      g = G.groups[0];
    ctx.globalAlpha = f * 0.85;
    ctx.drawImage(G.img, g.x, g.y, G.W, G.H);
    // light runs over the finished picture, piece by piece
    if (f < 1 && !calm()) {
      const at = ((now - G.fade) / 1400) * 1.3 - 0.15;
      ctx.globalCompositeOperation = 'lighter';
      for (const p of g.pieces) {
        const near =
          1 - Math.abs((p.cx + p.cy) / (G.cols + G.rows - 2) - at) / 0.15;
        if (near <= 0) continue;
        ctx.globalAlpha = near * 0.5;
        drawPiece(ctx, p, g);
      }
      ctx.globalCompositeOperation = 'source-over';
    }
    ctx.globalAlpha = 1;
    if (f >= 1) G.fade = 1;
  }
  if (fx.dark) drawDark(now);
}

// ---------- Sabotage ----------
const TICKLE_MS = 8000,
  CHAINED = 5;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const fx = {
  armed: false,
  tickle: 0,
  slipAt: 0,
  hop: null,
  dark: 0,
  chain: null,
  shake: null,
  numb: false,
  aim: [0, 0],
  finger: false,
  active: false,
};
function resetFx() {
  Object.assign(fx, {
    armed: false,
    tickle: 0,
    hop: null,
    dark: 0,
    chain: null,
    shake: null,
  });
  document.body.classList.remove('dark');
  $('notice').hidden = true;
  dirty = true;
}
let noticeTimer = 0;
function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    $('notice').hidden = true;
  }, 3200);
}
const chained = g => !!fx.chain && g.pieces.some(p => fx.chain.ids.has(p.id));
const giggle = () =>
  [0, 90, 180, 300, 390].forEach((d, i) =>
    setTimeout(() => tone(880 + (i % 2) * 260 + i * 40, 0.08, 0.07), d),
  );

function tickle() {
  fx.armed = true;
} // hits with the next piece
function blindfold(ms = 45000) {
  fx.dark = performance.now() + ms;
  document.body.classList.add('dark');
  notice('Someone blindfolded you!');
}
function chain() {
  const loose = G.groups
    .filter(g => g.pieces.length === 1 && g !== drag?.g)
    .map(g => g.pieces[0]);
  if (loose.length < 2) return events.push('nochain');
  for (let i = loose.length - 1; i > 0; i--) {
    const k = (Math.random() * (i + 1)) | 0;
    [loose[i], loose[k]] = [loose[k], loose[i]];
  }
  fx.chain = {
    key: loose[0].id,
    ids: new Set(loose.slice(1, CHAINED + 1).map(p => p.id)),
  };
  dirty = true;
  notice('Chained! Join the golden piece to break free.');
}
function unchain() {
  fx.chain = null;
  dirty = true;
  [0, 70, 140].forEach((d, i) =>
    setTimeout(() => tone(900 + i * 350, 0.12, 0.1), d),
  );
  notice('The chains are off.');
  events.push('unchained');
}

/** Every frame: run the effects. Returns how the held piece wobbles. */
function stepFx(now) {
  if (fx.armed && drag) {
    fx.armed = false;
    fx.tickle = now + TICKLE_MS;
    fx.slipAt = now + 600 + Math.random() * 700;
    giggle();
    notice('Someone is tickling you!');
  }
  if (fx.tickle && now > fx.tickle) {
    fx.tickle = 0;
    dragDirty = true;
  }
  if (fx.dark) {
    dragDirty = true;
    if (now > fx.dark) {
      fx.dark = 0;
      document.body.classList.remove('dark');
    }
  }
  if (fx.shake) {
    dirty = true;
    if (now - fx.shake.t > 300) fx.shake = null;
  }
  if (fx.hop) {
    // the piece jumps away
    const h = fx.hop,
      k = calm() ? 1 : Math.min(1, (now - h.t) / 340),
      e = 1 - (1 - k) ** 3;
    h.g.x = h.x + h.dx * e;
    h.g.y = h.y + h.dy * e - Math.sin(k * Math.PI) * G.ch * 0.5;
    dirty = true;
    if (k >= 1) {
      fx.hop = null;
      save();
    }
  }
  if (!fx.tickle || !drag) return [0, 0];
  if (!drag.since || now - drag.since > 1e6) {
    drag.since = now;
    fx.slipAt = Math.max(fx.slipAt, now + 600 + Math.random() * 900);
  }
  if (now > fx.slipAt) {
    slip(now);
    return [0, 0];
  }
  dragDirty = true;
  if (calm()) return [0, 0];
  const a = Math.min(G.cw, G.ch) * 0.09;
  return [Math.sin(now / 21) * a, Math.cos(now / 17) * a];
}
function slip(now) {
  const g = drag.g,
    [x0, y0] = toWorld(30, 30),
    [x1, y1] = toWorld(vw - 30, vh - BAR - 30),
    b = groupBounds(g),
    far = Math.min(G.cw, G.ch) * (g.pieces.length > 1 ? 1 : 2.2);
  let a = Math.random() * 7,
    dx,
    dy;
  for (let i = 0; i < 12; i++, a += 0.53) {
    // find a direction that keeps it on the screen
    dx = Math.cos(a) * far;
    dy = Math.sin(a) * far;
    if (b[0] + dx > x0 && b[2] + dx < x1 && b[1] + dy > y0 && b[3] + dy < y1)
      break;
  }
  drag = null;
  fx.numb = true;
  table.style.cursor = 'default';
  fx.hop = { g, x: g.x, y: g.y, dx, dy, t: now };
  tone(320, 0.12, 0.18);
  sortGroups();
  dirty = true;
}
function drawDark(now) {
  const r = Math.min(vw, vh) * (fx.finger ? 0.32 : 0.17),
    [x, y] = fx.aim,
    l = ctx.createRadialGradient(x, y, r * 0.35, x, y, r);
  l.addColorStop(0, 'rgba(6,12,15,0)');
  l.addColorStop(1, 'rgba(6,12,15,.985)');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = Math.min(1, (fx.dark - now) / 700);
  ctx.fillStyle = l;
  ctx.fillRect(0, 0, vw, vh);
  ctx.globalAlpha = 1;
}
function drawChain(c, p, g) {
  const u = Math.min(G.cw, G.ch),
    wob =
      fx.shake?.g === g && !calm()
        ? Math.sin(performance.now() / 18) * u * 0.05
        : 0;
  c.save();
  c.translate(g.x + (p.cx + 0.5) * G.cw + wob, g.y + (p.cy + 0.5) * G.ch);
  for (const turn of [0.62, -0.62]) {
    c.save();
    c.rotate(turn);
    for (let i = -3; i <= 3; i++)
      for (const [w, col] of [
        [0.085, '#20282b'],
        [0.045, '#c3ccd0'],
      ]) {
        c.lineWidth = u * w;
        c.strokeStyle = col;
        c.beginPath();
        c.ellipse(
          i * u * 0.19,
          0,
          u * 0.125,
          i % 2 ? u * 0.035 : u * 0.075,
          0,
          0,
          7,
        );
        c.stroke();
      }
    c.restore();
  }
  c.fillStyle = '#20282b';
  c.fillRect(-u * 0.17, -u * 0.1, u * 0.34, u * 0.28);
  c.fillStyle = '#f3b63a';
  c.fillRect(-u * 0.14, -u * 0.07, u * 0.28, u * 0.22);
  c.strokeStyle = '#20282b';
  c.lineWidth = u * 0.05;
  c.beginPath();
  c.arc(0, -u * 0.1, u * 0.1, Math.PI, 0);
  c.stroke();
  c.restore();
}
function drawKey(c, p, g) {
  const u = Math.min(G.cw, G.ch);
  c.save();
  c.translate(g.x, g.y);
  c.lineJoin = 'round';
  c.strokeStyle = '#20282b';
  c.lineWidth = u * 0.1;
  c.stroke(p.path);
  c.strokeStyle = '#ffc93d';
  c.lineWidth = u * 0.06;
  c.stroke(p.path);
  c.translate((p.cx + 0.5) * G.cw, (p.cy + 0.5) * G.ch);
  c.rotate(-0.6);
  c.lineCap = 'round';
  for (const [w, col] of [
    [0.13, '#20282b'],
    [0.065, '#ffc93d'],
  ]) {
    c.lineWidth = u * w;
    c.strokeStyle = col;
    c.beginPath();
    c.arc(-u * 0.16, 0, u * 0.09, 0, 7);
    c.moveTo(-u * 0.07, 0);
    c.lineTo(u * 0.24, 0);
    c.moveTo(u * 0.15, 0);
    c.lineTo(u * 0.15, u * 0.09);
    c.moveTo(u * 0.24, 0);
    c.lineTo(u * 0.24, u * 0.09);
    c.stroke();
  }
  c.restore();
}

// ---------- NestBot ----------
// The link is …/#<token>/<puzzle id>; without an id only the album opens
const [TOKEN, PUZZLE_ID] = location.hash.slice(1).split('/');
const events = []; // what NestBot should hear about: unchained, nochain
let finishText = '';
async function api(path, body) {
  const r = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + TOKEN },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw Object.assign(new Error('no answer'), { status: r.status });
  return r;
}
/** Every few seconds: how far am I, and did someone sabotage me? */
async function ping() {
  if (G && !G.done && !document.hidden) {
    const sent = events.splice(0),
      moved = fx.active;
    fx.active = false;
    try {
      const { hits } = await (
        await api('ping?id=' + PUZZLE_ID, {
          progress: parseInt($('progress').textContent),
          moved,
          events: sent,
        })
      ).json();
      if (!G.done)
        for (const h of hits) ({ tickle, dark: blindfold, chain })[h]?.();
    } catch {
      events.unshift(...sent);
    } // offline: puzzling goes on, next try soon
  }
  setTimeout(ping, 2500);
}
/** The last piece. Keeps trying until NestBot has answered. */
async function report() {
  const show = t => {
    $('doneText').textContent = `${finishText}. ${t}`;
  };
  show('Saving…');
  try {
    const r = await (
      await api('done?id=' + PUZZLE_ID, { seconds: Math.round(G.time / 1000) })
    ).json();
    if (r.place) medal($('donePlace'), r.place);
    show(
      r.trial
        ? 'This was just a test run.'
        : r.error
          ? 'That was too fast to count.'
          : r.again
            ? 'It’s already in your album.'
            : `You are number ${r.place}! ` +
              (r.coins
                ? `You get ${coins(r.coins)}.` +
                  (r.streak > 1 ? ` ${r.streak}-day streak!` : '')
                : 'No coins, because it isn’t today’s puzzle any more.'),
    );
    if (fitted) fit(); // the panel grew
  } catch (e) {
    if (e.status)
      return show('This link doesn’t work any more, so it couldn’t be saved.');
    show('No connection, trying again…');
    setTimeout(report, 8000);
  }
}

/** The round badge with the place: gold, silver, bronze, then plain. */
function medal(el, place) {
  el.textContent = place;
  el.dataset.place = Math.min(place, 4);
  el.setAttribute('aria-label', `Place ${place}`);
  el.hidden = false;
}

// ---------- Album ----------
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const day = at =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
const pictureOf = async id =>
  createImageBitmap(await (await api('image?id=' + id)).blob());
addEventListener('hashchange', () => location.reload());
const go = id => {
  save();
  location.hash = `${TOKEN}/${id}`;
};
function drawThumb(c, picture) {
  const g = c.getContext('2d'),
    e = cutEdges(6, 4, 80, 80, 5);
  if (picture) {
    // fill the tile, cut off what's too much
    const k = Math.max(480 / picture.width, 320 / picture.height),
      w = picture.width * k,
      h = picture.height * k;
    g.imageSmoothingQuality = 'high';
    g.drawImage(picture, (480 - w) / 2, (320 - h) / 2, w, h);
  } else {
    g.fillStyle = '#c3ccc6';
    g.fillRect(0, 0, 480, 320);
  }
  g.strokeStyle = picture ? 'rgba(15,25,30,.45)' : '#aab6b0';
  g.lineWidth = 2;
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 6; x++) g.stroke(piecePath(e, x, y));
}
async function showAlbum() {
  save();
  $('albumList').hidden = false;
  $('albumBig').hidden = true;
  $('bAlbumClose').hidden = !G;
  if (!$('album').open) $('album').showModal();
  let list;
  try {
    list = await (await api('album')).json();
  } catch {
    $('albumCount').textContent = 'No connection. Try again.';
    return;
  }
  const have = list.filter(d => d.by).length;
  $('albumCount').textContent = list.length
    ? `${have} of ${list.length} pictures`
    : 'Still empty. The first puzzle you finish goes in here.';
  $('albumBar').hidden = !list.length;
  $('albumBar').max = list.length || 1;
  $('albumBar').value = have;
  const tiles = list.map(d => {
    const b = document.createElement('button'),
      c = makeCanvas(480, 320),
      t = document.createElement('b'),
      s = document.createElement('span');
    b.className = 'day';
    b.type = 'button';
    t.textContent = day(d.at);
    drawThumb(c);
    s.textContent = d.by
      ? `${d.pieces} pieces in ${clock(d.seconds)}, picture by ${d.by}`
      : d.id === PUZZLE_ID
        ? 'You’re on it'
        : 'Not solved. Lay it now';
    b.append(c, t, s);
    if (d.place) {
      const m = document.createElement('i');
      m.className = 'medal';
      m.setAttribute('role', 'img');
      medal(m, d.place);
      b.append(m);
    }
    b.classList.toggle('open', !d.by);
    b.onclick = () =>
      d.by ? showBig(d) : d.id === PUZZLE_ID ? $('album').close() : go(d.id);
    return [b, c, d];
  });
  $('days').replaceChildren(...tiles.map(t => t[0]));
  // shortcut: loads the full pictures one by one, fine for a few; make small versions before the album gets long
  for (const [, c, d] of tiles)
    if (d.by && $('album').open)
      try {
        const p = await pictureOf(d.id);
        drawThumb(c, p);
        p.close();
      } catch {
        /* stays grey */
      }
}
async function showBig(d) {
  let p;
  try {
    p = await pictureOf(d.id);
  } catch {
    return;
  }
  const c = $('albumBig').firstElementChild;
  c.width = p.width;
  c.height = p.height;
  c.getContext('2d').drawImage(p, 0, 0);
  p.close();
  $('bigText').textContent =
    `${day(d.at)}, picture by ${d.by}. You laid ${d.pieces} pieces in ${clock(d.seconds)}.`;
  $('albumList').hidden = true;
  $('albumBig').hidden = false;
  $('bRelay').onclick = () => {
    G = null;
    try {
      localStorage.removeItem(saveKey(d.id));
    } catch {
      /* nothing saved */
    }
    if (d.id === PUZZLE_ID) location.reload();
    else go(d.id);
  };
}
$('bAlbum').onclick = $('bToAlbum').onclick = $('bBack').onclick = showAlbum;
$('bAlbumClose').onclick = () => $('album').close();
$('album').addEventListener('cancel', e => {
  if (!G) e.preventDefault();
}); // nothing behind it
// ---------- Mouse, touch, pen ----------
const pointers = new Map();
let drag = null,
  pinch = null,
  twoFingers = false; // they know how to move the table
const NEAR = 12; // this many pixels next to a piece still grabs it
function hit(sx, sy, slack = NEAR) {
  const spots = [[0, 0]];
  if (slack)
    for (let a = 0; a < 8; a++)
      spots.push([
        Math.cos((a * Math.PI) / 4) * slack,
        Math.sin((a * Math.PI) / 4) * slack,
      ]);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  try {
    for (const [ax, ay] of spots) {
      const [wx, wy] = toWorld(sx + ax, sy + ay);
      for (let i = G.groups.length - 1; i >= 0; i--) {
        const g = G.groups[i];
        if (!visible(g)) continue;
        const x = wx - g.x,
          y = wy - g.y;
        for (const p of g.pieces)
          if (
            x > p.ox &&
            y > p.oy &&
            x < p.ox + p.bw &&
            y < p.oy + p.bh &&
            ctx.isPointInPath(p.path, x, y)
          )
            return g;
      }
    }
    return null;
  } finally {
    ctx.restore();
  }
}
function moveDrag() {
  const [wx, wy] = toWorld(drag.sx, drag.sy);
  drag.g.x = wx - drag.dx;
  drag.g.y = wy - drag.dy;
  dragDirty = true;
}
function edgePan(now) {
  // dragging a piece to the edge moves the table
  const zone = 34,
    push = (v, max) =>
      v < zone
        ? (v - zone) / zone
        : v > max - zone
          ? (v - max + zone) / zone
          : 0;
  if (!drag.moved) return;
  let px = Math.max(-1, Math.min(1, push(drag.sx, vw))),
    py = Math.max(-1, Math.min(1, push(drag.sy, vh)));
  // Picked up right at the edge: only once it has been away from there
  drag.freeX ||= !px;
  drag.freeY ||= !py;
  if (!drag.freeX) px = 0;
  if (!drag.freeY) py = 0;
  if (!px && !py) drag.edge = 0;
  else {
    drag.edge ||= drag.frame = now;
    // half the screen's width per second, however fast the screen is
    const way = (vw / 2) * (Math.min(50, now - drag.frame) / 1000);
    drag.frame = now;
    if (drag.touch && now - drag.edge < 400) return; // just passing by
    cam.x += (px * way) / cam.s;
    cam.y += (py * way) / cam.s;
    moveDrag();
    dirty = true;
    fitted = false;
  }
}
function endDrag() {
  if (!drag) return;
  const g = drag.g;
  drag = null;
  drop(g);
}
/** The light while blindfolded: above a finger, which would cover it. */
function aimAt(e) {
  fx.finger = e.pointerType === 'touch';
  fx.aim = [e.clientX, e.clientY - (fx.finger ? 55 : 0)];
}
function pinchState() {
  const [a, b] = [...pointers.values()];
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    d: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}
table.addEventListener('pointerdown', e => {
  if (!G) return;
  try {
    table.setPointerCapture(e.pointerId);
  } catch {
    /* pointer already gone */
  }
  // A second finger or the palm while a piece is on its way: not meant
  if (drag?.touch && Math.hypot(drag.sx - drag.x0, drag.sy - drag.y0) > 12)
    return;
  glide = null;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  aimAt(e);
  fx.numb = false;
  if (pointers.size === 2) {
    endDrag();
    pinch = pinchState();
    twoFingers = true;
    return;
  }
  if (pointers.size > 2 || e.button !== 0 || G.done) return;
  const g = hit(e.clientX, e.clientY);
  if (!g) return;
  if (chained(g)) {
    fx.numb = true;
    fx.shake = { g, t: performance.now() };
    tone(2100, 0.05, 0.1);
    setTimeout(() => tone(1700, 0.06, 0.08), 60);
    return;
  }
  if (fx.hop?.g === g) fx.hop = null;
  fx.active = true;
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  drag = {
    g,
    id: e.pointerId,
    dx: wx - g.x,
    dy: wy - g.y,
    sx: e.clientX,
    sy: e.clientY,
    x0: e.clientX,
    y0: e.clientY,
    touch: e.pointerType === 'touch',
    moved: false,
  };
  table.style.cursor = 'grabbing';
  dirty = true;
});
table.addEventListener('pointermove', e => {
  if (!G) return;
  const p = pointers.get(e.pointerId);
  if (p || e.pointerType === 'mouse') aimAt(e);
  if (!p) {
    if (e.pointerType === 'mouse')
      table.style.cursor =
        !G.done && hit(e.clientX, e.clientY) ? 'grab' : 'default';
    return;
  }
  const dx = e.clientX - p.x,
    dy = e.clientY - p.y;
  p.x = e.clientX;
  p.y = e.clientY;
  if (pinch && pointers.size === 2) {
    const n = pinchState();
    cam.x -= (n.x - pinch.x) / cam.s;
    cam.y -= (n.y - pinch.y) / cam.s;
    zoomAt(n.x, n.y, n.d / pinch.d);
    pinch = n;
  } else if (drag?.id === e.pointerId) {
    drag.sx = e.clientX;
    drag.sy = e.clientY;
    drag.moved = true;
    moveDrag();
  } else if (!drag && !pinch && !fx.numb) {
    if (e.pointerType === 'touch' && !G.done) {
      // One finger that misses a piece must not move the table
      p.way = (p.way || 0) + Math.hypot(dx, dy);
      if (p.way > 24 && !twoFingers && $('notice').hidden)
        notice('Use two fingers to move the table or zoom.');
      return;
    }
    cam.x -= dx / cam.s;
    cam.y -= dy / cam.s;
    table.style.cursor = 'grabbing';
    dirty = true;
    fitted = false;
  }
});
function lift(e) {
  if (!pointers.delete(e.pointerId)) return;
  if (drag?.id === e.pointerId) endDrag();
  if (pointers.size < 2) pinch = null;
  if (!pointers.size) table.style.cursor = 'default';
}
table.addEventListener('pointerup', lift);
table.addEventListener('pointercancel', lift);
table.addEventListener('contextmenu', e => e.preventDefault());
table.addEventListener(
  'wheel',
  e => {
    e.preventDefault();
    if (!G) return;
    glide = null;
    zoomAt(
      e.clientX,
      e.clientY,
      Math.exp(
        -Math.max(-120, Math.min(120, e.deltaY * (e.deltaMode ? 30 : 1))) *
          (e.ctrlKey ? 0.01 : 0.0016),
      ),
    );
    if (drag) moveDrag();
  },
  { passive: false },
);

// ---------- Toolbar ----------
const toggle = (id, on) => $(id).setAttribute('aria-pressed', String(on));
$('bEdges').onclick = () => {
  edgesOnly = !edgesOnly;
  toggle('bEdges', edgesOnly);
  dirty = true;
};
// A look at the whole picture costs NestCoins, once per puzzle
let peek = 0; // the price; 0: free or paid, null: not with this difficulty
const coins = n => `${n.toLocaleString('en-US')} NestCoins`;
function setPeek(price) {
  peek = price;
  $('bPreview').hidden = price === null;
  $('bPreview').setAttribute(
    'aria-label',
    price ? `Picture, costs ${coins(price)}` : 'Picture',
  );
}
function togglePreview() {
  const p = $('preview');
  p.hidden = !p.hidden;
  toggle('bPreview', !p.hidden);
}
function askPeek(text, price) {
  $('peekText').textContent = text;
  $('bPeekYes').hidden = !price;
  $('bPeekYes').disabled = false;
  if (price) $('bPeekYes').textContent = `Pay ${coins(price)}`;
  if (!$('peek').open) $('peek').showModal();
}
$('bPreview').onclick = async () => {
  if (!peek || G.done) return togglePreview();
  try {
    // Fresh numbers: they may have spent coins in the meantime
    const p = await (await api('puzzle?id=' + PUZZLE_ID)).json();
    setPeek(p.peek);
    if (!peek) return togglePreview();
    askPeek(
      p.balance < peek
        ? `That costs ${coins(peek)}, and you have ${coins(p.balance)}.`
        : `You have ${coins(p.balance)}. You only pay once for this puzzle.`,
      p.balance >= peek && peek,
    );
  } catch {
    askPeek('No connection. Try again in a moment.');
  }
};
$('bPeekNo').onclick = () => $('peek').close();
$('bPeekYes').onclick = async () => {
  $('bPeekYes').disabled = true;
  try {
    const r = await (await api('peek?id=' + PUZZLE_ID, {})).json();
    if (r.error) return askPeek('You don’t have enough NestCoins any more.');
    setPeek(0);
    $('peek').close();
    if ($('preview').hidden) togglePreview();
  } catch {
    // Asking again is safe: NestBot never charges twice for one puzzle
    askPeek('No connection. Try again, you won’t pay twice.', peek);
  }
};
$('bTidy').onclick = () => {
  if (!G.done) {
    tidy();
    save();
    fit(true, true);
  }
};
$('bFit').onclick = () => fit(true, closer);
$('bTable').onclick = () => {
  tableNo = (tableNo + 1) % TABLES.length;
  store('puzzle:table', tableNo);
  dirty = true;
};
const showSound = () => {
  $('soundText').textContent = soundOn ? 'Sound is on' : 'Sound is off';
};
$('bSound').onclick = () => {
  soundOn = !soundOn;
  showSound();
  store('puzzle:sound', soundOn);
};
$('bFull').onclick = () =>
  document.fullscreenElement
    ? document.exitFullscreen()
    : document.documentElement.requestFullscreen().catch(() => {});
$('bFull').hidden = !document.fullscreenEnabled;
{
  // the preview can be moved
  const p = $('preview');
  let o = null;
  p.addEventListener('pointerdown', e => {
    const r = p.getBoundingClientRect();
    o = [e.clientX - r.left, e.clientY - r.top];
    p.setPointerCapture(e.pointerId);
  });
  p.addEventListener('pointermove', e => {
    if (!o) return;
    p.style.right = 'auto';
    p.style.left =
      Math.max(40 - p.offsetWidth, Math.min(vw - 40, e.clientX - o[0])) + 'px';
    p.style.top = Math.max(0, Math.min(vh - 40, e.clientY - o[1])) + 'px';
  });
  p.addEventListener('pointerup', () => {
    o = null;
  });
  p.addEventListener('pointercancel', () => {
    o = null;
  });
}

// ---------- Start ----------
function resize() {
  const [cx, cy] = toWorld(vw / 2, vh / 2);
  vw = innerWidth;
  vh = innerHeight;
  dpr = Math.min(3, devicePixelRatio || 1);
  table.width = Math.round(vw * dpr);
  table.height = Math.round(vh * dpr);
  still.width = table.width;
  still.height = table.height;
  cam.x = cx - vw / 2 / cam.s;
  cam.y = cy - vh / 2 / cam.s;
  dirty = true;
  if (G && fitted) fit(false);
}
addEventListener('resize', resize);
resize();
addEventListener('pagehide', save);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (G) {
      G.time += G.done ? 0 : Math.min(performance.now() - G.tick, 60000);
      G.tick = performance.now();
    }
    save();
  } else if (G) G.tick = performance.now();
});
tableNo = (load('puzzle:table') || 0) % TABLES.length;
soundOn = load('puzzle:sound') !== false;
showSound();
(async () => {
  if (!PUZZLE_ID) return showAlbum();
  let p, b;
  try {
    p = await (await api('puzzle?id=' + PUZZLE_ID)).json();
    b = await pictureOf(PUZZLE_ID);
  } catch {
    $('notice').textContent =
      'This puzzle can’t be opened. Try again, or open it from the start.';
    $('notice').hidden = false;
    return;
  }
  const k = Math.min(1, 2400 / Math.max(b.width, b.height)),
    c = makeCanvas(b.width * k, b.height * k);
  c.getContext('2d').drawImage(b, 0, 0, c.width, c.height);
  b.close();
  const saved = load(saveKey(PUZZLE_ID));
  buildGame(
    { canvas: c, id: PUZZLE_ID },
    p.pieces,
    p.seed,
    saved?.seed === p.seed && saved.n === p.pieces ? saved : null,
  );
  setPeek(p.peek);
  if (!G.done && p.dark) blindfold(p.dark);
  if (!G.done && p.chain) chain();
  requestAnimationFrame(render);
  ping();
})();
