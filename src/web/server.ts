import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { z } from 'zod';
import type { Conversation, Turn } from './conversation.js';

interface Room {
  expires: number;
  turns: Turn[];
  active?: AbortController;
  quota: () => boolean;
}
interface WebOptions {
  invite: string;
  conversation: Conversation;
  model: Buffer;
  assets: Map<string, { type: string; body: Buffer }>;
  origins: Set<string>;
}

class Problem extends Error {
  constructor(readonly status: number) { super(); }
}

function limit(capacity: number, interval = 60_000) {
  let count = 0, reset = 0;
  return () => {
    if (Date.now() >= reset) { count = 0; reset = Date.now() + interval; }
    return ++count <= capacity;
  };
}

async function read(req: IncomingMessage, type: string, max: number) {
  if (req.headers['content-type']?.split(';')[0] !== type) throw new Problem(415);
  if (Number(req.headers['content-length']) > max) throw new Problem(413);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new Problem(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function payload<T>(req: IncomingMessage, schema: z.ZodType<T>) {
  const body = await read(req, 'application/json', 12_288);
  try { return schema.parse(JSON.parse(body.toString('utf8'))); }
  catch { throw new Problem(400); }
}

function json(res: ServerResponse, data: unknown) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function publicTurn({ id, question, answer, time, motion }: Turn) { return { id, question, answer, time, motion }; }
const sessionAge = 6 * 3600;
const chat = z.strictObject({ question: z.string().trim().min(1).max(1500), voice: z.boolean() });
const playback = z.strictObject({ id: z.uuid() });
const join = z.strictObject({ code: z.string().max(64) });

export function webServer({ invite, conversation, assets, model, origins }: WebOptions) {
  const rooms = new Map<string, Room>();
  const login = limit(30), total = limit(100), messages = limit(250, 3600_000);
  let active = 0;
  const cleanup = setInterval(() => {
    for (const [key, room] of rooms) if (room.expires <= Date.now()) {
      room.active?.abort();
      rooms.delete(key);
    }
  }, 60_000).unref();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' blob:; img-src 'self' blob: data:; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const url = req.url!;
    const origin = Array.from(origins).find(o => new URL(o).host === req.headers.host);
    if (!origin) throw new Problem(403);
    const secure = origin.startsWith('https://');
    const cookie = secure ? '__Host-wakaba' : 'wakabaLocal';
    const session = req.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(cookie + '='))?.slice(cookie.length + 1) ?? '';
    const room = rooms.get(session);
    const authenticated = room && room.expires > Date.now();
    function setCookie(value: string) {
      res.setHeader('Set-Cookie', cookie + '=' + value + '; HttpOnly; Path=/; SameSite=Strict; Max-Age=' +
        (value ? sessionAge : 0) + (secure ? '; Secure' : ''));
    }

    if (req.method === 'GET') {
      const asset = assets.get(url);
      if (asset) {
        res.setHeader('Content-Type', asset.type);
        return res.end(asset.body);
      }
      if (url !== '/wakaba.glb') throw new Problem(404);
      if (!authenticated) throw new Problem(401);
      res.setHeader('Content-Type', 'model/gltf-binary');
      return res.end(model);
    }
    if (req.method !== 'POST' || req.headers.origin !== origin ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) throw new Problem(403);

    if (url === '/api/join') {
      if (!login()) throw new Problem(429);
      const { code } = await payload(req, join);
      const candidate = Buffer.from(code.toUpperCase().replace(/[-\s]/g, ''));
      const secret = Buffer.from(invite);
      if (candidate.length !== secret.length || !timingSafeEqual(candidate, secret)) throw new Problem(401);
      if (rooms.size >= 48) throw new Problem(429);
      const id = randomBytes(32).toString('hex');
      rooms.set(id, { expires: Date.now() + sessionAge * 1000, turns: [], quota: limit(48) });
      setCookie(id);
      return json(res, { turns: [], voice: !!conversation.voice });
    }
    if (!room || !authenticated) throw new Problem(401);
    if (url === '/api/state') return json(res, { turns: room.turns.map(publicTurn), voice: !!conversation.voice });
    if (url === '/api/clear' || url === '/api/logout') {
      room.active?.abort();
      room.turns.length = 0;
      if (url === '/api/logout') { rooms.delete(session); setCookie(''); }
      return json(res, {});
    }
    if (!['/api/chat', '/api/transcribe', '/api/audio'].includes(url)) throw new Problem(404);
    if (room.active || active >= 5 || !room.quota() || !total()) throw new Problem(429);
    const controller = room.active = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(85_000)]);
    res.once('close', () => controller.abort());
    active++;
    try {
      if (url === '/api/chat') {
        const { question, voice } = await payload(req, chat);
        signal.throwIfAborted();
        if (!messages()) throw new Problem(429);
        const response = await conversation.reply(room.turns, question, voice, signal);
        signal.throwIfAborted();
        const turn = { ...response, id: randomUUID(), question, time: Date.now() };
        room.turns.push(turn);
        if (room.turns.length > 32) room.turns.shift();
        return json(res, publicTurn(turn));
      }
      if (!conversation.voice) throw new Problem(503);
      if (url === '/api/transcribe') {
        const pcm = await read(req, 'application/octet-stream', 20 * 32_000);
        if (pcm.length < 3200 || pcm.length % 2) throw new Problem(400);
        const text = (await conversation.voice.listen(pcm, signal)).trim();
        return json(res, { text });
      }
      const { id } = await payload(req, playback);
      const turn = room.turns.find(t => t.id === id);
      if (!turn) throw new Problem(404);
      res.setHeader('Content-Type', 'application/octet-stream');
      for await (const pcm of conversation.voice.speak(turn.speech, signal)) {
        if (!res.write(pcm)) await once(res, 'drain', { signal });
      }
      res.end();
    } finally {
      active--;
      room.active = undefined;
    }
  }

  const server = createServer({ requestTimeout: 25_000, headersTimeout: 12_000 }, (req, res) => {
    void handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy();
      res.removeHeader('Content-Length');
      res.statusCode = error instanceof Problem ? error.status : 502;
      json(res, { error: res.statusCode });
    });
  });
  server.maxConnections = 80;
  server.on('close', () => {
    clearInterval(cleanup);
    for (const room of rooms.values()) room.active?.abort();
    conversation.voice?.close();
  });
  return server;
}
