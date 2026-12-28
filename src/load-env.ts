import fs from 'node:fs';
import { parseEnv } from 'node:util';

const defaultsEnvFile = '.env.defaults';
if (!process.env.KAEDE_SESSION_KEY && fs.existsSync(defaultsEnvFile)) {
  Object.assign(process.env, parseEnv(fs.readFileSync(defaultsEnvFile, 'utf8')));
}

const agent = process.env.AGENT?.trim();
if (agent && !/^[\w-]+$/.test(agent)) throw new Error('Invalid AGENT');
const envFile = agent ? `.env.${agent}` : '.env';
if (fs.existsSync(envFile)) {
  Object.assign(process.env, parseEnv(fs.readFileSync(envFile, 'utf8')));
}
