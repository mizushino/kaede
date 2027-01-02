import fs from 'node:fs';
import { z } from 'zod';

// The web chat has no access to Discord's workspace skills or tools.
export const motionInstructions = fs.readFileSync('src/web/skills/wakaba-motion/SKILL.md', 'utf8');

const track = z.strictObject({
  part: z.enum([
    'nod', 'turn', 'tilt', 'bow', 'lean', 'twist', 'ears', 'tail', 'legL', 'legR',
    'raiseL', 'raiseR', 'swingL', 'swingR', 'spreadL', 'spreadR', 'fistL', 'fistR',
    'happy', 'sad', 'angry', 'surprised', 'winkL', 'winkR', 'closeEyes',
  ]),
  values: z.array(z.int().min(-100).max(100)).min(1).max(16),
});
const motion = z.strictObject({
  durationMs: z.int().min(400).max(12000),
  moves: z.array(z.enum([
    'jump', 'spinL', 'spinR', 'jumpSpinL', 'jumpSpinR', 'back', 'forward', 'left', 'right', 'home',
  ])).max(4),
  tracks: z.array(track).max(10),
  release: z.enum(['timed', 'afterSpeech', 'hold']),
  holdMs: z.int().min(0).max(30000),
  returnMs: z.int().min(400).max(6000),
});
export type Motion = z.infer<typeof motion>;

const { $schema, ...schema } = z.toJSONSchema(z.strictObject({ reply: z.string(), motion }));
export const performanceFormat = { type: 'json_schema', name: 'wakaba_reply', strict: true, schema };

export function parsePerformance(text: string): { speech: string; motion?: Motion } {
  const data = JSON.parse(text);
  const speech = z.string().parse(data?.reply).trim();
  // A bad gesture must never replace the reply or be read aloud.
  const result = motion.safeParse(data.motion);
  if (!result.success) return { speech };
  const { tracks, durationMs, moves } = result.data;
  if (new Set(tracks.map(t => t.part)).size !== tracks.length) return { speech };
  const intervals = Math.max(0, ...tracks.map(t => t.values.length));
  const stepMs = moves.map(move => move.startsWith('jump') ? 1600 : move.startsWith('spin') ? 1200 : 850);
  const fullBodyMs = moves.length * Math.max(0, ...stepMs);
  return { speech, motion: { ...result.data, durationMs: Math.max(durationMs, intervals * 100, fullBodyMs) } };
}
