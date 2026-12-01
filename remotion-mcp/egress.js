// Outbound filter for agent-written code.
// - Chrome renders through startEgressProxy (chrome-wrapper.sh points it here).
// - Node code that fetches on behalf of the video (Remotion's asset/OffthreadVideo downloads in the worker,
//   get_media_info) uses safeLookup / installSocketGuard / safeDownload, so it cannot reach internal addresses.
// Refused: private, loopback (except where allowed), link-local (cloud metadata), CGNAT, test, multicast,
// reserved, and IPv6 forms that embed IPv4 (mapped, compatible, NAT64, 6to4).

import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// separate lists: a BlockList also matches IPv4 addresses against IPv6 rules such as ::ffff:0:0/96
const blocked4 = new net.BlockList();
const blocked6 = new net.BlockList();
for (const [a, b] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked4.addSubnet(a, b, 'ipv4');
for (const [a, b] of [
  ['::', 96], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked6.addSubnet(a, b, 'ipv6');
const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

export function isPrivateIp(ip, { allowLoopback = false } = {}) {
  const fam = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  if (!fam) return true;
  if (allowLoopback && loopback.check(ip, fam)) return false;
  return fam === 'ipv4' ? blocked4.check(ip, 'ipv4') : blocked6.check(ip, 'ipv6');
}

/** dns.lookup replacement that refuses internal addresses (use as the `lookup` option of sockets). */
export function safeLookup(allowLoopback = false) {
  return (host, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    opts = typeof opts === 'number' ? { family: opts } : opts || {};
    dns.lookup(host, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const bad = addrs.find((a) => isPrivateIp(a.address, { allowLoopback }));
      if (bad) return cb(Object.assign(new Error(`${host} is an internal address`), { code: 'EBLOCKED' }));
      if (opts.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

/** Resolves a host and returns a public address, or throws. */
export function publicAddress(host) {
  const h = String(host).replace(/^\[|\]$/g, '');
  if (net.isIP(h)) {
    if (isPrivateIp(h)) return Promise.reject(new Error(`${host} is an internal address`));
    return Promise.resolve(h);
  }
  return new Promise((resolve, reject) => safeLookup()(h, {}, (err, addr) => (err ? reject(err) : resolve(addr))));
}

/** Makes every TCP connection of this process refuse internal addresses (loopback stays allowed:
 * Remotion talks to its own local servers and to Chrome there). Used in the render worker. */
export function installSocketGuard() {
  const orig = net.Socket.prototype.connect;
  const lookup = safeLookup(true);
  net.Socket.prototype.connect = function (...args) {
    let opts = args[0];
    if (Array.isArray(opts)) opts = opts[0]; // Node's internal normalized form
    if (opts && typeof opts === 'object' && !opts.path) {
      const host = String(opts.host || 'localhost').replace(/^\[|\]$/g, '');
      if (net.isIP(host) && isPrivateIp(host, { allowLoopback: true })) {
        const err = Object.assign(new Error(`connection to ${host} is not allowed (internal address)`), { code: 'EBLOCKED' });
        process.nextTick(() => this.destroy(err));
        return this;
      }
      if (!net.isIP(host)) opts.lookup = lookup;
    }
    return orig.apply(this, args);
  };
}

/** Downloads a URL to a file with the filter on every hop (redirects followed by hand). */
export function safeDownload(url, file, { maxBytes = 500 << 20, timeoutMs = 120_000, hops = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const go = (u, left) => {
      let target;
      try {
        target = new URL(u);
      } catch {
        return reject(new Error('bad url'));
      }
      if (!/^https?:$/.test(target.protocol)) return reject(new Error('only http(s) links'));
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(host) && isPrivateIp(host)) return reject(new Error(`${host} is an internal address`));
      const lib = target.protocol === 'https:' ? https : http;
      const req = lib.get(target, { lookup: safeLookup(), timeout: timeoutMs }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (left <= 0) return reject(new Error('too many redirects'));
          return go(new URL(res.headers.location, target).href, left - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let size = 0;
        const out = fs.createWriteStream(file);
        res.on('data', (d) => {
          size += d.length;
          if (size > maxBytes) {
            req.destroy(new Error('file too large'));
            out.destroy();
            reject(new Error('file too large'));
          }
        });
        res.pipe(out);
        out.on('finish', () => resolve(file));
        out.on('error', reject);
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', reject);
    };
    go(url, hops);
  });
}

/** The proxy Chrome uses: plain http (absolute URLs) and CONNECT tunnels, internal addresses refused. */
export function startEgressProxy(port) {
  const server = http.createServer(async (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    try {
      const ip = await publicAddress(url.hostname);
      const up = http.request(
        { host: ip, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers: { ...req.headers, host: url.host }, timeout: 60_000 },
        (r) => {
          r.on('error', () => res.destroy());
          res.writeHead(r.statusCode || 502, r.headers);
          r.pipe(res);
        },
      );
      up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end('upstream error')));
      up.on('timeout', () => up.destroy());
      req.pipe(up);
    } catch (err) {
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain' }).end(`blocked: ${err.message}`);
    }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => {}); // a reset from Chrome must never crash the server
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(String(req.url));
    if (!m) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    try {
      const ip = await publicAddress(m[1]);
      if (client.destroyed) return;
      const up = net.connect(Number(m[2]), ip, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.setTimeout(120_000, () => up.destroy());
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
    } catch (err) {
      if (!client.destroyed) client.end(`HTTP/1.1 403 Forbidden\r\n\r\nblocked: ${err.message}`);
    }
  });
  server.on('clientError', (_e, s) => s.destroy());
  server.on('error', (err) => console.error('[egress]', err.message));
  server.listen(port, '127.0.0.1');
  return server;
}
