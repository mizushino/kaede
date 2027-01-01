import { createHash } from 'node:crypto';
import { explicitPlan } from './local_plan.js';
import type { Profile } from './profile_store.js';
import { poorlyRated, wasRejected } from './skill_lifecycle.js';
import { previewSchema, recall, usable, type Experience, type Skill } from './skills.js';
import { normalize, triggerPositions } from './triggers.js';

const privateOnly = /ここ(?:で|の話)?(?:だけ|限定|のみ)|この(?:チャンネル|スレッド|通話|部屋|サーバー)|(?:私|僕|俺|自分)(?:に|の時|のとき|向け)?(?:だけ|限定|のみ|専用)|内緒|口外|他(?:の|では|の人に).{0,12}(?:言わない|使わない|共有しない)|this (?:channel|thread|server) only|only (?:for|to) me|just for me/i;
const identifying = /<[@#]|@(?:everyone|here)|\d{9,}|\d{2,4}[-ー ]\d{2,4}[-ー ]\d{4}|電話番号|自宅住所|メールアドレス|本名|暗証番号|合言葉/;

// A speaker may narrow the audience in any answer to a clarification.
// Assistant prompts are checked for direct quotations separately.
function restricted(skill: Skill, event: Experience) {
  const replies = (event.voiceContext ?? []).filter(turn => turn.role === 'user').map(turn => turn.text);
  return privateOnly.test(normalize([event.question, ...replies, event.correction, skill.lesson, skill.example].join(' ')));
}

// Local plans can keep a literal answer or correction as the lesson.
// Do not forward these excerpts, source messages or Discord IDs.
function transferable(p: Profile) {
  if (!p.skills.length) return [];
  const sources = new Map(p.events.map(e => [e.id, e]));
  // Resolve superseded versions before filtering out local-only lessons.
  return usable(p.skills).flatMap(skill => {
    const { source, goal, lesson, triggers, steps, descriptions } = skill;
    const event = sources.get(source);
    // A recovered mirror has no evidence with which to rule out a quotation.
    if (!event || !previewSchema.safeParse({ source, goal, lesson, triggers, steps, descriptions }).success ||
        !Number.isFinite(skill.created) || lesson.startsWith('過去の好評例') ||
        restricted(skill, event) ||
        identifying.test(normalize([lesson, ...triggers, ...(descriptions ?? [])].join(' '))) ||
        [event.answer, ...(event.answerIds ? event.answer?.split('\n') ?? [] : []),
          event.correction, ...event.voiceContext?.map(turn => turn.text) ?? []]
          .some(text => text?.slice(0, 160).trim() === lesson)) return [];
    // Old explicit requests were stored with the full user message as the lesson.
    const verbatim = lesson === skill.example.slice(0, 160).trim();
    const preference = verbatim ? explicitPlan({ id: source, question: skill.example, at: skill.created })?.lesson : lesson;
    if (!preference) return [];
    const key = createHash('sha256').update(source + '/' + skill.created).digest('hex');
    return [{ ...skill, lesson: preference, source: 'shared/' + key, example: '' }];
  });
}

// The bot owns one index. A channel can only update its own users' entries.
export class SkillSharing {
  constructor(private readonly channelId: string, private readonly shared: Map<string, Skill[]>) {}

  update(user: string, p?: Profile) {
    const key = this.channelId + '/' + user;
    this.shared.delete(key);
    if (!p) return;
    const skills = transferable(p);
    if (skills.length) this.shared.set(key, skills);
  }

  matching(p: Profile, user: string, question: string) {
    const shared: Skill[] = [];
    const owner = this.channelId + '/' + user;
    const locate = triggerPositions(question);
    for (const [key, skills] of this.shared) {
      if (key === owner) continue;
      for (const skill of skills) {
        if (skill.triggers.some(trigger => locate(trigger) >= 0)) shared.push({ ...skill });
      }
    }
    if (!shared.length) return recall(p.skills, question);
    // A recipient's feedback must not change the teacher's profile.
    const rated = p.events.filter(e => e.feedback || e.correction);
    for (const skill of shared) {
      if (rated.some(e => e.correction && e.at >= (skill.confirmed ?? 0) && e.used?.includes(skill.source)) ||
          poorlyRated(skill, rated, skill.confidence) ||
          wasRejected(p, skill)) skill.disputed = true;
    }
    // Reuse recall's replacement, safety, expiry, ranking and three-hint cap.
    // On equal timestamps the requester's own procedure wins.
    const all = [...shared, ...p.skills].sort((a, b) => (a.adopted ?? a.created) - (b.adopted ?? b.created));
    return recall(all, question);
  }
}
