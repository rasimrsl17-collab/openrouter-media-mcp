// Retention: old projects and unused media go, media named in a kept project's code stays.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const D = '/tmp/rm-clean';
fs.rmSync(D, { recursive: true, force: true });
const h = crypto.createHmac('sha256', 'testsecret').update('user-1').digest('hex').slice(0, 24);
const u = path.join(D, 'users', h);
const old = new Date(Date.now() - 20 * 86400000);
const mk = (p, body = 'x', t = null) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  if (t) fs.utimesSync(p, t, t);
};
mk(path.join(u, 'media/keep.png'), 'img', old);
mk(path.join(u, 'media/drop.png'), 'img', old);
mk(path.join(u, 'projects/live-aaaaaa/src/Main.tsx'), `const a = "https://x/remotion/files/${h}/media/keep.png";`);
mk(path.join(u, 'projects/dead-bbbbbb/src/Main.tsx'), 'x');
fs.utimesSync(path.join(u, 'projects/dead-bbbbbb'), old, old);
const env = { ...process.env, PORT: '3713', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, CLEANUP_DELAY_MS: '300', RETENTION_DAYS: '14' };
const s = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 2500));
s.kill();
assert.ok(fs.existsSync(path.join(u, 'media/keep.png')), 'used media kept');
assert.ok(!fs.existsSync(path.join(u, 'media/drop.png')), 'unused old media removed');
assert.ok(fs.existsSync(path.join(u, 'projects/live-aaaaaa')), 'recent project kept');
assert.ok(!fs.existsSync(path.join(u, 'projects/dead-bbbbbb')), 'old project removed');
console.log('ok - retention: old project and unused media removed, media used by a live project kept');
console.log('ALL 1 CHECKS PASSED');
