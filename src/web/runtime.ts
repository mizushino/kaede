import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { runtimeConfig } from '../core/config.js';
import { acquireFileLock } from '../core/file_lock.js';
import { writeState } from '../core/state_file.js';
import { workspacePath } from '../core/workspace_paths.js';
import { conversation } from './conversation.js';
import { webServer } from './server.js';

if (process.env.KAEDE_RESTRICTED !== '1') throw new Error('Use npm run web');
const preview = process.argv[2] === '--preview';
const { workspace, config } = runtimeConfig();
const unlock = acquireFileLock(workspacePath(config, 'server.lock'));
const assets = new Map();
for (const [name, type] of [
  ['index.html', 'text/html; charset=utf-8'], ['style.css', 'text/css'], ['forest.webp', 'image/webp'],
  ['mic.js', 'text/javascript'], ['leaf.svg', 'image/svg+xml'],
]) {
  assets.set(name === 'index.html' ? '/' : '/' + name, { type, body: fs.readFileSync('src/web/public/' + name) });
}
for (const entry of ['app', 'avatar']) {
  const result = await build({
    entryPoints: ['src/web/' + entry + '.js'], write: false, format: 'esm', bundle: true, minify: true,
    external: ['./avatar.js'], target: 'es2022', legalComments: 'inline',
    alias: { 'three/addons': './node_modules/three/examples/jsm', three: './node_modules/three/build/three.module.js' },
  });
  assets.set('/' + entry + '.js', { type: 'text/javascript', body: Buffer.from(result.outputFiles[0].contents) });
}
assets.set('/three-license.txt', { type: 'text/plain', body: fs.readFileSync('node_modules/three/LICENSE') });

// Snapshot the one allowed model so later workspace edits cannot change what is served.
const file = workspacePath(workspace, 'model/web/wakaba.glb');
const stat = fs.statSync(file);
if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Invalid model');
const model = fs.readFileSync(file);
if (model.toString('ascii', 0, 4) !== 'glTF' || model.readUInt32LE(8) !== model.length) throw new Error('Invalid GLB');

const origins = new Set<string>();
const invite = randomBytes(8).toString('hex').toUpperCase();
const server = webServer({ conversation: conversation(process.env), origins, assets, model, invite });
server.listen(preview ? 0 : 8787, '127.0.0.1', () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Could not listen');
  const origin = 'http://127.0.0.1:' + addr.port;
  origins.add(origin);
  writeState(config, 'invite.json', { code: invite.match(/.{4}/g)!.join('-') });
  console.log('招待コードは .kaede/wakaba/web/invite.json で確認できます。');
  console.log(origin);
});
function stop() {
  server.close(() => { unlock(); process.exit(0); });
  server.closeAllConnections();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
if (preview) {
  const control = createInterface({ input: process.stdin });
  control.once('line', line => {
    if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(line)) return stop();
    origins.add(line);
    console.log(line);
  });
  control.once('close', stop);
}
