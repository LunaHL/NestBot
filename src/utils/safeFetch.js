// Download a text file from an address that a member typed in. Such links
// could point anywhere, so: https only, never an internal address (checked at
// the moment of connecting, also after every redirect), with a size and time
// limit. The file is only read, never run.
const https = require('https');
const dns = require('dns');
const net = require('net');

const MAX_REDIRECTS = 4;

// Everything that isn't the public internet (incl. the cloud's metadata server)
const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])
  blocked.addSubnet(ip, bits, 'ipv4');
// IPv6 that carries an IPv4 address inside (6to4, Teredo)
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('2001::', 32, 'ipv6');
const publicV6 = new net.BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

function isPublicIp(ip) {
  if (net.isIPv4(ip)) return !blocked.check(ip, 'ipv4');
  return (
    net.isIPv6(ip) && publicV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
  );
}

/** An error whose message can be shown to the person who asked. */
class FetchError extends Error {}

/** The address as a URL object, or throws why it isn't allowed. */
function checkUrl(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new FetchError('That isn’t a valid link.');
  }
  if (url.protocol !== 'https:')
    throw new FetchError('Only `https://` links can be checked.');
  if (url.username || url.password || url.port)
    throw new FetchError('Links with a login or a port aren’t allowed.');
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')))
    throw new FetchError('Links to a bare IP address aren’t allowed.');
  return url;
}

// Used by the connection itself, so the address that was checked is also the
// one that's connected to (a second DNS answer can't sneak in).
function lookup(host, options, callback) {
  dns.lookup(host, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address)
      ? address.map(a => a.address)
      : [address];
    if (!list.length || !list.every(isPublicIp))
      return callback(
        new FetchError('That address isn’t on the public internet.'),
      );
    callback(null, address, family);
  });
}

function request(url, { maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        lookup,
        signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; mod-check)',
          accept: '*/*',
        },
      },
      res => {
        const { statusCode, headers } = res;
        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          res.resume();
          return resolve({ redirect: headers.location });
        }
        if (statusCode !== 200) {
          res.resume();
          return reject(
            new FetchError(
              `The address answers with an error (${statusCode}).`,
            ),
          );
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(
              new FetchError(
                `The file is too big (over ${Math.round(maxBytes / 1048576)} MB).`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            body: Buffer.concat(chunks),
            type: String(headers['content-type'] || ''),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
  });
}

/**
 * @returns {Promise<{ url: string, body: Buffer, type: string }>}
 * Throws FetchError with a text for the user.
 */
async function safeFetch(
  address,
  { maxBytes = 5 * 1048576, timeoutMs = 20000 } = {},
) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = checkUrl(address);
  try {
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const r = await request(url, { maxBytes, signal });
      if (!r.redirect) return { ...r, url: url.href };
      url = checkUrl(new URL(r.redirect, url).href);
    }
  } catch (e) {
    if (e instanceof FetchError) throw e;
    if (signal.aborted)
      throw new FetchError('The address took too long to answer.');
    throw new FetchError(
      `The address can’t be reached (${e.code || e.message}).`,
    );
  }
  throw new FetchError('Too many redirects.');
}

module.exports = { safeFetch, checkUrl, isPublicIp, FetchError };
