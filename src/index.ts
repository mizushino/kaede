import { fileURLToPath } from 'node:url';
import { launchRestricted } from './core/isolation.js';
import { botId, growthEnabled } from './core/config.js';
import { supervise, workerArgument } from './cli/supervisor.js';

const [name, ...extra] = process.argv.slice(2);
const pm2 = /^\d+$/.test(process.env.pm_id ?? '');
const worker = pm2 && name === workerArgument;
const agent = worker || name === undefined ? process.env.AGENT?.trim() : name;
const usage = 'npm run list で Bot 名を確認し、npm run start -- Bot名 または AGENT=Bot名 npm start で起動してください。';

if (name === '--help' && !extra.length) {
  console.log(usage);
  process.exit(0);
}
if (extra.length || !agent || !botId.test(agent)) {
  console.error(usage);
  process.exit(1);
}

process.env.AGENT = agent;
if (pm2 && !worker) {
  // Select the bot in a fresh child before loading credentials or applying Landlock.
  process.exitCode = await supervise(fileURLToPath(import.meta.url));
} else {
  await import('./load-env.js');
  // The runtime and both TTS workers can only read the shared model directory.
  if (process.env.VOICE_ENABLED === '1' && !process.env.VOICE_API_BASE_URL) {
    const { prepareVoiceReferences } = await import('./discord/voice/references.js');
    const references = await prepareVoiceReferences();
    const voices = Object.keys(references);
    if (voices.length) {
      process.env.KAEDE_VOICE_REFERENCES = JSON.stringify(references);
      console.log(`[Voice] ローカルの参照音声を ${voices.length} 件登録しました。`);
    }
  }
  if (process.platform === 'linux' || growthEnabled()) {
    const entry = import.meta.url.endsWith('.ts') ? './runtime.ts' : './runtime.js';
    launchRestricted(fileURLToPath(new URL(entry, import.meta.url)));
  } else {
    await import('./runtime.js');
  }
}
