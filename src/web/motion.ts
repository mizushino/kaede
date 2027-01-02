import fs from 'node:fs';
import { z } from 'zod';

// The web chat has no access to Discord's workspace skills or tools.
export const motionInstructions = fs.readFileSync('src/web/skills/wakaba-motion/SKILL.md', 'utf8');

const track = z.strictObject({
  part: z.enum([
    'nod', 'turn', 'tilt', 'bow', 'lean', 'twist', 'ears', 'tail',
    'raiseL', 'raiseR', 'swingL', 'swingR', 'spreadL', 'spreadR', 'fistL', 'fistR',
    'happy', 'sad', 'angry', 'surprised', 'winkL', 'winkR', 'closeEyes',
  ]),
  values: z.array(z.int().min(-100).max(100)).min(1).max(16),
});
const motion = z.strictObject({
  durationMs: z.int().min(600).max(6000),
  tracks: z.array(track).max(10),
});
export type Motion = z.infer<typeof motion>;

const { $schema, ...schema } = z.toJSONSchema(z.strictObject({ reply: z.string(), motion }));
export const performanceFormat = { type: 'json_schema', name: 'wakaba_reply', strict: true, schema };

export function parsePerformance(text: string): { speech: string; motion?: Motion } {
  const data = JSON.parse(text);
  const speech = z.string().parse(data?.reply).trim();
  // A bad gesture must never replace the reply or be read aloud.
  const result = motion.safeParse(data.motion);
  if (!result.success || !result.data.tracks.length) return { speech };
  const { tracks, durationMs } = result.data;
  if (new Set(tracks.map(t => t.part)).size !== tracks.length) return { speech };
  const intervals = Math.max(...tracks.map(t => t.values.length)) + 1;
  return { speech, motion: { tracks, durationMs: Math.max(durationMs, intervals * 100) } };
}
