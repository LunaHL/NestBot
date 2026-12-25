// Checks a picture (PNG or JPG, by its content, not its name) and removes
// everything hidden in it: AI prompts and workflows, camera data, places,
// comments, anything attached after the end. The picture itself stays as it is.

const MAX_SIDE = 12000;
const MAX_PIXELS = 40e6; // bigger ones are too much for a phone's browser

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// What's needed to show it: size, palette, pixels, transparency, colours
const PNG_KEEP = new Set(
  'IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP sBIT'.split(' '),
);

function cleanPng(buf) {
  const parts = [PNG_START];
  let size = null;
  let pixels = false;
  for (let at = 8; at + 12 <= buf.length; ) {
    const end = at + 12 + buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (end > buf.length || (!size && type !== 'IHDR')) return null;
    if (type === 'IHDR')
      size = [buf.readUInt32BE(at + 8), buf.readUInt32BE(at + 12)];
    if (type === 'IDAT') pixels = true;
    if (PNG_KEEP.has(type)) parts.push(buf.subarray(at, end));
    if (type === 'IEND')
      return pixels ? { type: 'image/png', size, parts } : null;
    at = end;
  }
  return null; // cut off
}

/** Which way up a photo is (1–8), from its camera data. */
function orientation(tiff) {
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = at => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = at => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  try {
    const start = u32(4);
    for (let i = 0; i < u16(start); i++) {
      const at = start + 2 + i * 12;
      if (u16(at) === 0x0112) return u16(at + 8);
    }
  } catch {
    // broken camera data: it's thrown away anyway
  }
  return 1;
}

/** Camera data with nothing in it but which way up the photo is. */
function orientationOnly(value) {
  const b = Buffer.alloc(36);
  b.writeUInt16BE(0xffe1, 0);
  b.writeUInt16BE(34, 2);
  b.write('Exif\0\0MM\0*', 4, 'latin1');
  b.writeUInt32BE(8, 14);
  b.writeUInt16BE(1, 18);
  b.writeUInt16BE(0x0112, 20);
  b.writeUInt16BE(3, 22);
  b.writeUInt32BE(1, 24);
  b.writeUInt16BE(value, 28);
  return b;
}

function cleanJpg(buf) {
  const parts = [buf.subarray(0, 2)];
  let size = null;
  let turn = 1;
  let scan = false;
  for (let at = 2; at + 2 <= buf.length; ) {
    if (buf[at] !== 0xff) return null;
    const marker = buf[at + 1];
    if (marker === 0xff) {
      at++; // filler
      continue;
    }
    if (marker === 0xd9) {
      if (!size || !scan) return null;
      parts.push(buf.subarray(at, at + 2));
      if (turn >= 2 && turn <= 8) parts.splice(1, 0, orientationOnly(turn));
      if (turn >= 5 && turn <= 8) size.reverse();
      return { type: 'image/jpeg', size, parts };
    }
    if (at + 4 > buf.length) return null;
    let end = at + 2 + buf.readUInt16BE(at + 2);
    if (end > buf.length || end < at + 4) return null;
    const starts = text =>
      buf.toString('latin1', at + 4, at + 4 + text.length) === text;
    if (marker === 0xe1 && starts('Exif\0\0'))
      turn = orientation(buf.subarray(at + 10, end));
    // SOF0–SOF15: the size (C4, C8 and CC are something else)
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (end < at + 9) return null;
      size = [buf.readUInt16BE(at + 7), buf.readUInt16BE(at + 5)];
    }
    if (marker === 0xda) {
      // The pixels follow, up to the next real marker
      scan = true;
      while (
        end + 1 < buf.length &&
        !(
          buf[end] === 0xff &&
          buf[end + 1] !== 0 &&
          !(buf[end + 1] >= 0xd0 && buf[end + 1] <= 0xd7)
        )
      )
        end++;
    }
    const extra = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    const needed =
      (marker === 0xe0 && starts('JFIF\0')) ||
      (marker === 0xe2 && starts('ICC_PROFILE\0')) || // colours
      (marker === 0xee && starts('Adobe')); // colours
    if (!extra || needed) parts.push(buf.subarray(at, end));
    at = end;
  }
  return null;
}

/** { data, type, width, height } without hidden data, or null: not a usable picture. */
function cleanImage(buf) {
  let r = null;
  if (buf.subarray(0, 8).equals(PNG_START)) r = cleanPng(buf);
  else if (buf[0] === 0xff && buf[1] === 0xd8) r = cleanJpg(buf);
  if (!r) return null;
  const [width, height] = r.size;
  if (!width || !height || Math.max(width, height) > MAX_SIDE) return null;
  if (width * height > MAX_PIXELS) return null;
  return { data: Buffer.concat(r.parts), type: r.type, width, height };
}

module.exports = { cleanImage };
