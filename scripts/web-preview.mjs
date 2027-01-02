// Use an ephemeral loopback port, bind the public origin only after cloudflared
// allocates it and close both processes when either exits.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const local = resolve('tmp/wakaba-web/cloudflared');
const binary = existsSync(local) ? local : 'cloudflared';
const web = spawn(process.execPath, ['--import', 'tsx', 'src/web/index.ts', '--preview'], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
let tunnel, stopping = false, publicUrl;
const expire = setTimeout(() => stop(0), 6 * 3600_000);
const startup = setTimeout(() => stop(1), 60_000);
function stop(code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(expire);
  clearTimeout(startup);
  tunnel?.kill();
  web.kill();
  process.exitCode = code;
}
function watch(child) {
  child.once('error', error => { console.error(error.message); stop(1); });
  child.once('exit', () => stop(1));
}
watch(web);
web.stdin.on('error', () => stop(1));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => stop(0));
createInterface({ input: web.stdout }).on('line', line => {
  console.log(line);
  if (line === publicUrl) {
    clearTimeout(startup);
    console.log('公開終了予定 ' + new Date(Date.now() + 6 * 3600_000).toISOString());
  }
  if (tunnel || !/^http:\/\/127\.0\.0\.1:\d+$/.test(line)) return;
  tunnel = spawn(binary, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', line], {
    stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  watch(tunnel);
  createInterface({ input: tunnel.stderr }).on('line', message => {
    const url = message.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
    if (url && !publicUrl) {
      publicUrl = url;
      web.stdin.write(url + '\n');
    }
    if (/ ERR | FTL /.test(message)) console.error(message);
  });
});
