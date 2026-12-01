// Outbound filter for agent-written code. Chrome renders through this local HTTP proxy, which refuses
// private, loopback, link-local (cloud metadata) and other internal addresses, so a video's code can load
// public media and fonts but cannot reach LibreChat's internal services or the server's metadata.

import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

const V4_BLOCK = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const toInt = (ip) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = toInt(ip);
    return V4_BLOCK.some(([base, bits]) => (n >>> (32 - bits)) === (toInt(base) >>> (32 - bits)));
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === '::' || x === '::1') return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (m) return isPrivateIp(m[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
  }
  return true;
}

/** Resolves a host and returns a public address, or throws. */
export async function publicAddress(host) {
  const h = host.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(h) ? [{ address: h }] : await dns.lookup(h, { all: true });
  if (!addrs.length) throw new Error(`cannot resolve ${host}`);
  const bad = addrs.find((a) => isPrivateIp(a.address));
  if (bad) throw new Error(`${host} is an internal address`);
  return addrs[0].address;
}

/** Starts the filter on 127.0.0.1:port. */
export function startEgressProxy(port) {
  const server = http.createServer(async (req, res) => {
    // plain http: absolute URL in the request line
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
          res.writeHead(r.statusCode || 502, r.headers);
          r.pipe(res);
        },
      );
      up.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end('upstream error'));
      up.on('timeout', () => up.destroy());
      req.pipe(up);
    } catch (err) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end(`blocked: ${err.message}`);
    }
  });
  // https: CONNECT host:port
  server.on('connect', async (req, client, head) => {
    const [host, portStr] = String(req.url).split(/:(?=\d+$)/);
    try {
      const ip = await publicAddress(host);
      const up = net.connect(Number(portStr) || 443, ip, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.setTimeout(120_000, () => up.destroy());
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    } catch (err) {
      client.end(`HTTP/1.1 403 Forbidden\r\n\r\nblocked: ${err.message}`);
    }
  });
  server.on('clientError', (_e, s) => s.destroy());
  server.listen(port, '127.0.0.1');
  return server;
}
