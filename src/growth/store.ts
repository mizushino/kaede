import { control } from './control.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { addEvidence, counters, Deliveries, skillImpact, syncPendingRating, WorkspaceImpact } from './outcomes.js';
import { InputTooLarge } from './model.js';
import { DiscordSkillError } from './discord_skills.js';
import { explicitPlan } from './local_plan.js';
import { loadVocabulary } from './materials.js';
import { isPaused } from './stop.js';
import { logger } from '../core/logger.js';
import { storageRoot } from '../core/workspace_paths.js';
import { execute, normalize, excerpt, isVoiceExperience, previewSchema, recall, replay, sensitive, skillStates, usable, voiceContext, type Experience, type Planner, type Proposal, type Skill } from './skills.js';

const REPLY_GRACE_MS = 5 * 60_000;
type Evaluation = ReturnType<typeof replay>;
type Report = {
  at: number;
  goal: string;
  status: '検証失敗' | '採用' | '手動復元' | '低評価で復元' | '変更なし';
  score?: Evaluation;
};
type Profile = {
  session: string;
  events: Experience[];
  skills: Skill[];
  archive?: Skill[];
  compare?: boolean;
  rejected?: string[];
  reports: Report[];
};

function report(profile: Profile, status: Report['status'], goal: string, score?: Evaluation) {
  profile.reports.push({ at: Date.now(), goal, status, score });
}

// Include all safe history as context, and wait briefly for in-flight replies
// during scheduled runs. Explicit requests and known failures need not wait.
function reflectionEvents(events: Experience[], automatic: boolean) {
  const cutoff = Date.now() - REPLY_GRACE_MS;
  return events.filter(e =>
    (!automatic || e.replyId || e.failure || e.at <= cutoff) &&
    excerpt(e.question) && (!e.answer || excerpt(e.answer)) && (!e.correction || excerpt(e.correction)));
}

function hasReply(event: Experience, id: string) {
  return event.replyId === id || event.voiceContext?.some(part => part.replyId === id);
}

// Keep the latest answer in the usual fields for ratings and local learning.
// A later reply or clarification moves it into the conversation in order.
function keepPreviousAnswer(event: Experience) {
  if (event.replyId && event.answer !== undefined) {
    (event.voiceContext ??= []).push({ role: 'assistant', text: event.answer, replyId: event.replyId });
    delete event.answer;
  }
}

// A simulated request can validate the implementation but cannot overturn
// a failed live call. Keep failure evidence available for recovery lessons.
function failedDiscordStep(event: Experience, steps: Proposal['steps']) {
  return steps.some(step => (step === 'reaction' || step === 'edit') &&
    ['ts', 'js', 'mjs'].some(ext => {
      const key = createHash('sha256').update(`functions/${step}.${ext}`).digest('hex');
      return event.functions?.[key] === 'failed';
    }));
}

function applyReview(p: Profile, batch: Experience[], proposal: Proposal | null) {
  if (!proposal) {
    const latest = new Map(p.events.map(e => [e.id, e]));
    for (const event of batch) {
      if (event.reviewed) continue;
      const current = latest.get(event.id);
      if (current && JSON.stringify(current) === JSON.stringify(event)) current.reviewed = true;
    }
    report(p, '変更なし', '新しい手順を裏付ける経験が不足しています');
    return 'unchanged';
  }

  const source = batch.find(e => e.id === proposal.source && !e.reviewed);
  if (!source || proposal.triggers.some(sensitive)) throw new Error('Invalid evidence');
  const current = p.events.find(e => e.id === source.id);
  if (!current || JSON.stringify(current) !== JSON.stringify(source)) return 'stale';
  if (failedDiscordStep(current, proposal.steps)) {
    current.reviewed = true;
    report(p, '検証失敗', '対象の Discord 操作に失敗したため、成功例として採用しませんでした。');
    return 'unchanged';
  }
  const now = Date.now();
  const skill = { ...proposal, example: current.question, created: now, adopted: now, lastUsed: 0, confidence: 0.5 };
  const key = fingerprint(skill);
  const duplicate = p.rejected?.includes(key) || [...p.skills, ...(p.archive ?? [])].some(s =>
    s.source === skill.source || fingerprint(s) === key);
  const score = replay(p.skills, skill);
  current.reviewed = true;
  if (!score.passed || duplicate) {
    report(p, '検証失敗', duplicate ? '習得済み・保管済み・取り消し済み' : skill.goal, score);
    return 'unchanged';
  }
  p.skills.push(skill);
  report(p, '採用', skill.goal, score);
  return 'adopted';
}

function scoreText(score: Evaluation) {
  return `再現テスト ${score.before}/${score.total} → ${score.after}/${score.total}`;
}

function fingerprint(s: Skill) {
  return createHash('sha256').update(JSON.stringify([s.triggers.map(normalize).sort(), normalize(s.lesson), s.steps, ...(s.descriptions ?? [])])).digest('hex');
}

// Age alone triggers automatic replay. Corrections and poor ratings still
// suspend a procedure until a new validated version supersedes it.
function renew(p: Profile) {
  let changed = false;
  const states = skillStates(p.skills);
  for (const skill of p.skills) {
    if (states.get(skill) !== '期限切れ') continue;
    const candidate = { ...skill, confirmed: Date.now() };
    const score = replay(p.skills.filter(s => s !== skill), candidate);
    if (score.passed) {
      skill.confirmed = candidate.confirmed;
      report(p, '採用', '自動再検証　' + skill.goal, score);
    } else {
      skill.disputed = true;
      report(p, '検証失敗', skill.goal, score);
    }
    changed = true;
  }
  return changed;
}

function atomic(file: string, data: unknown) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function summary(p: Profile): string {
  const lines = [
    `経験 ${p.events.length} 件（👍 ${p.events.filter(e => e.feedback === 'up').length} / 👎 ${p.events.filter(e => e.feedback === 'down').length}）・習得 ${p.skills.length} 件`,
    ...p.reports.slice(-3).map(r => `${new Date(r.at).toISOString().slice(0, 10)} ${r.status}　${r.goal}${r.score ? '　' + scoreText(r.score) : ''}`),
  ];
  if (p.archive?.length) lines.push('保管中 ' + p.archive.length + '件　/growth memory で確認');
  if (p.compare) lines.push('手順の比較に参加中　/growth compare で変更');
  const states = skillStates(p.skills);
  const inactive = p.skills.filter(s => states.get(s)).length;
  if (inactive) lines.push('停止中 ' + inactive + '件　/growth memory で確認');
  for (const skill of p.skills.slice(-3).reverse()) {
    lines.push(`・${skill.goal}　${skill.lesson}`, states.get(skill) || skillImpact(skill, p.events));
  }
  return lines.join('\n').slice(0, 1950);
}

// A late answer, failure or changed rating can invalidate the evidence used
// for an automatically adopted procedure. Let reflection reconsider it.
function reopen(p: Profile, event: Experience) {
  event.reviewed = false;
  delete event.instruction;
  const index = p.skills.findIndex(s => s.source === event.id);
  if (index === -1) return false;
  p.skills.splice(index, 1);
  return true;
}

function poorlyRated(skill: Skill, events: Experience[], initial = 0.5) {
  const ratings = events.filter(event => event.used?.length === 1 && event.used[0] === skill.source &&
    event.feedback && event.at >= (skill.confirmed ?? 0));
  const bad = ratings.filter(event => event.feedback === 'down').length;
  skill.confidence = ratings.length ? (ratings.length - bad + 1) / (ratings.length + 2) : initial;
  return bad >= 2 && skill.confidence < 0.5;
}

const privateOnly = /ここ(?:で|の話)?(?:だけ|限定|のみ)|この(?:チャンネル|スレッド|通話|部屋|サーバー)|(?:私|僕|俺|自分)(?:に|の時|のとき|向け)?(?:だけ|限定|のみ|専用)|内緒|口外|他(?:の|では|の人に).{0,12}(?:言わない|使わない|共有しない)|this (?:channel|thread|server) only|only (?:for|to) me|just for me/i;
const identifying = /<[@#]|@(?:everyone|here)|\d{9,}|\d{2,4}[-ー ]\d{2,4}[-ー ]\d{4}|電話番号|自宅住所|メールアドレス|本名|暗証番号|合言葉/;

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
        privateOnly.test(normalize([skill.example, event.correction, lesson].join(' '))) ||
        identifying.test(normalize([lesson, ...triggers, ...(descriptions ?? [])].join(' '))) ||
        [event.answer, event.correction, ...event.voiceContext?.map(turn => turn.text) ?? []]
          .some(text => text?.slice(0, 160).trim() === lesson)) return [];
    // Old explicit requests were stored with the full user message as the lesson.
    const verbatim = lesson === skill.example.slice(0, 160).trim();
    const preference = verbatim ? explicitPlan({ id: source, question: skill.example, at: skill.created })?.lesson : lesson;
    if (!preference) return [];
    const key = createHash('sha256').update(source + '/' + skill.created).digest('hex');
    return [{ ...skill, lesson: preference, source: 'shared/' + key, example: '' }];
  });
}

function rollback(p: Profile, reason: '低評価で復元' | '手動復元') {
  const removed = p.skills.pop();
  if (!removed) return;
  // Revisions are append-only. Do not re-learn a rolled-back procedure.
  (p.rejected ??= []).push(fingerprint(removed));
  p.session = randomUUID();
  report(p, reason, removed.goal);
}

/** Each Discord bot, channel and user has separate learning data. */
export class GrowthStore {
  private readonly dir: string;
  private readonly busy = new Set<string>();
  private readonly provisional = new Map<string, string>();

  constructor(
    private readonly configDir: string, botId: string, readonly channelId: string,
    private readonly planner: Planner,
    private readonly revision?: () => string | undefined,
    private readonly shared?: Map<string, Skill[]>,
  ) {
    if (![botId, channelId].every(id => /^\d+$/.test(id))) throw new Error('Invalid growth scope');
    this.dir = path.join(configDir, 'memory', botId, channelId);
    if (shared && fs.existsSync(this.dir)) {
      for (const file of fs.readdirSync(storageRoot(this.dir, true))) {
        if (!/^\d+\.json$/.test(file)) continue;
        const user = file.slice(0, -5);
        try {
          const profile = this.read(user);
          if (profile) this.indexSkills(user, profile);
        } catch { logger.warn('[Growth] Skipping unavailable procedures'); }
      }
    }
  }

  // One in-memory index per bot. Never copy evidence or another person's
  // procedures into the recipient's profile. Rebuild from live profiles only.
  private indexSkills(user: string, p: Profile) {
    if (!this.shared) return;
    const key = this.channelId + '/' + user;
    this.shared.delete(key);
    const skills = transferable(p);
    if (skills.length) this.shared.set(key, skills);
  }

  private file(user: string): string {
    if (!/^\d+$/.test(user)) throw new Error('Invalid user');
    return storageRoot(path.join(this.dir, user + '.json'), true);
  }

  private read(user: string): Profile | undefined {
    const file = this.file(user);
    if (!fs.existsSync(file)) return;
    const p = JSON.parse(fs.readFileSync(file, 'utf8')) as Profile;
    if (!p || typeof p.session !== 'string' || !Array.isArray(p.skills) || !Array.isArray(p.reports) || !Array.isArray(p.events)) {
      throw new TypeError('Invalid growth profile');
    }
    return p;
  }

  private save(user: string, p: Profile, mirror = true) {
    const file = this.file(user);
    atomic(file, p);
    this.indexSkills(user, p);
    if (!mirror) return;
    // Mirror only validated procedures, never a second conversation log.
    const backup = file + '.memory';
    if (!p.skills.length && !p.archive?.length) fs.rmSync(backup, { force: true });
    else atomic(backup, { skills: p.skills, archive: p.archive, rejected: p.rejected });
  }

  recover(user: string) {
    const file = this.file(user);
    if (!fs.existsSync(file) || !fs.existsSync(file + '.memory')) return '復旧対象がありません。';
    try { this.read(user); return '正常な学習データは上書きできません。'; }
    catch (error) { if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error; }
    const backup = JSON.parse(fs.readFileSync(storageRoot(file + '.memory', true), 'utf8')) as Profile;
    const skills = [...backup.skills, ...(backup.archive ?? [])];
    for (const skill of skills) {
      const { source, goal, lesson, triggers, steps, descriptions } = skill;
      previewSchema.parse({ source, goal, lesson, triggers, steps, descriptions });
      if (typeof skill.example !== 'string' || !Number.isFinite(skill.created)) throw new Error('Invalid memory');
    }
    const profile: Profile = { session: randomUUID(), events: [], reports: [], skills: [],
      archive: backup.archive, rejected: backup.rejected };
    for (const skill of backup.skills) {
      if (!skill.disputed) {
        skill.confirmed = Date.now();
        if (!replay(profile.skills, skill).passed) skill.disputed = true;
      }
      profile.skills.push(skill);
    }
    this.save(user, profile);
    this.provisional.delete(user);
    return '手順を復旧しました。再現テストに合格した手順は自動で利用します。';
  }

  compare(user: string, enabled?: boolean) {
    const p = this.read(user);
    if (!p) return this.status(user);
    if (enabled !== undefined) {
      p.compare = enabled;
      this.save(user, p, false);
    }
    return '手順の比較は' + (p.compare ? '有効' : '無効') + 'です。有効時は単独で一致した手順を約5回に1回使わず、評価と訂正の差を確認します。';
  }

  memory(user: string, action = 'list', id?: string, page = 1) {
    const p = this.read(user);
    if (!p) return this.status(user);
    const all = [...p.skills, ...(p.archive ?? [])];
    if (action === 'list') {
      const states = skillStates(p.skills);
      const pages = Math.max(1, Math.ceil(all.length / 5));
      if (!Number.isInteger(page) || page < 1 || page > pages) return 'ページは1〜' + pages + 'です。';
      return ['手順 ' + page + '/' + pages, ...all.slice((page-1)*5,page*5).map(s => [
        s.source, (states.get(s) ?? '保管中') || '利用中',
        s.lesson,
      ].join('　'))].join('\n');
    }
    const s = all.find(x => x.source === id);
    if (!s) return '対象の手順IDを確認してください。';
    if (action === 'restore' && p.archive?.includes(s)) {
      const restored = { ...s, adopted: Date.now(), confirmed: Date.now(), disputed: false, confidence: 0.5 };
      p.archive = p.archive.filter(item => item !== s);
      if (!replay(p.skills, restored).passed) return '復元できません。再現テストを確認してください。';
      p.skills.push(restored);
    } else if (action === 'archive' && p.skills.includes(s)) {
      p.skills = p.skills.filter(x => x !== s);
      (p.archive ??= []).push(s);
    } else return 'この手順には指定の操作ができません。';
    p.session = randomUUID();
    this.save(user, p);
    return '手順の設定を更新しました。';
  }

  forget(user: string) {
    this.provisional.delete(user);
    this.shared?.delete(this.channelId + '/' + user);
    fs.rmSync(this.file(user) + '.memory', { force: true });
    fs.rmSync(this.file(user), { force: true });
  }

  session(user: string) {
    return this.read(user)?.session ?? this.provisional.get(user);
  }

  // Model settings and excluded requests also need an isolated session,
  // without creating a permanent learning file for them.
  conversation(user: string) {
    const session = this.session(user);
    if (session) return session;
    const key = randomUUID();
    this.provisional.set(user, key);
    return key;
  }

  status(user: string) {
    const p = this.read(user);
    return p ? summary(p) : 'このチャンネルにはまだ学習データがありません。';
  }

  voiceHistory(user: string) {
    const events = this.read(user)?.events ?? [];
    return events.filter(e => isVoiceExperience(e) && excerpt(e.question)).map(e => ({
      at: e.at, reviewed: !!e.reviewed,
      turns: [
        { role: 'user' as const, text: e.question },
        ...voiceContext(e),
        ...(e.answer && excerpt(e.answer) ? [{ role: 'assistant' as const, text: e.answer }] : []),
      ],
    }));
  }

  private matching(p: Profile, user: string, question: string) {
    const shared: Skill[] = [];
    const owner = this.channelId + '/' + user;
    const text = normalize(question);
    for (const [key, skills] of this.shared ?? []) {
      if (key === owner) continue;
      for (const skill of skills) {
        if (skill.triggers.some(trigger => text.includes(normalize(trigger)))) shared.push({ ...skill });
      }
    }
    if (!shared.length) return recall(p.skills, question);
    // A recipient's feedback must not change the teacher's profile.
    const rated = p.events.filter(e => e.feedback || e.correction);
    for (const skill of shared) {
      if (rated.some(e => e.correction && e.at >= (skill.confirmed ?? 0) && e.used?.includes(skill.source)) ||
          poorlyRated(skill, rated, skill.confidence) ||
          p.rejected?.includes(fingerprint(skill))) skill.disputed = true;
    }
    // Reuse recall's replacement, safety, expiry, ranking and three-hint cap.
    // On equal timestamps the requester's own procedure wins.
    const all = [...shared, ...p.skills].sort((a, b) => (a.adopted ?? a.created) - (b.adopted ?? b.created));
    return recall(all, question);
  }

  record(user: string, id: string, content: string, replyTo?: string, kind?: 'voice') {
    const question = excerpt(content);
    if (!question) return;
    const existing = this.read(user);
    if (existing?.events.some(e => e.id === id)) return;
    if (!existing) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const p: Profile = existing ?? {
      session: this.provisional.get(user) ?? randomUUID(), events: [], skills: [], reports: [],
    };
    const prior = p.events.find(e => replyTo && hasReply(e, replyTo));
    if (prior && /違う|訂正|間違|正しくは|ではなく|じゃなく|instead|incorrect/i.test(question)) {
      prior.correction = question;
      prior.signalAt = Date.now();
      for (const s of p.skills) if (prior.used?.includes(s.source)) s.disputed = true;
      reopen(p, prior);
    }
    const matched = this.matching(p, user, question);
    const withheld = p.compare && matched.length === 1 && createHash('sha256').update(p.session + '/' + id).digest()[0] < 51
      ? matched[0].source : undefined;
    const skills = withheld ? [] : matched;
    const now = Date.now();
    for (const s of skills) s.lastUsed = now;
    const event: Experience = {
      id, at: now, kind, question, withheld, forecast: skills.length === 1 ? skills[0].confidence : undefined,
      revision: this.revision?.(), used: skills.map(s => s.source),
    };
    p.events.push(event);
    const instruction = this.shared && explicitPlan(event, () => loadVocabulary(process.env));
    if (instruction && !isPaused({ CONFIG_DIR: this.configDir })) {
      const result = previewSchema.safeParse(instruction);
      if (result.success && applyReview(p, [event], result.data) === 'adopted') event.instruction = true;
    }
    this.save(user, p);
    this.provisional.delete(user);
    return {
      withheld: !!withheld,
      hints: skills.map(s => execute(s, question)),
      clarification: kind === 'voice' ? (prompt: string, response: string) => {
        try {
          const asked = excerpt(prompt), answered = excerpt(response);
          if (!asked || !answered) return;
          const latest = this.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (!latest || !event) return;
          keepPreviousAnswer(event);
          (event.voiceContext ??= []).push({ role: 'assistant', text: asked }, { role: 'user', text: answered });
          this.save(user, latest, reopen(latest, event));
        } catch { logger.warn('[Growth] Could not save voice clarification'); }
      } : undefined,
      functionResult: (fingerprint: string, failed: boolean) => {
        try {
          if (!/^[a-f0-9]{64}$/.test(fingerprint)) return;
          const latest = this.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (!latest || !event?.revision || event.revision !== this.revision?.()) return;
          const results = event.functions ??= {};
          if (results[fingerprint] === 'failed' || (!failed && results[fingerprint])) return;
          results[fingerprint] = failed ? 'failed' : 'passed';
          const adopted = latest.skills.find(skill => skill.source === event.id);
          const withdrawn = !!(failed && adopted && failedDiscordStep(event, adopted.steps) && reopen(latest, event));
          this.save(user, latest, withdrawn);
        } catch { logger.warn('[Growth] Could not save function outcome'); }
      },
      failure: (kind: 'provider' | 'tool') => {
        try {
          const latest = this.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (latest && event && !event.failure) {
            event.failure = kind;
            event.signalAt = Date.now();
            this.save(user, latest, reopen(latest, event));
          }
        } catch { logger.warn('[Growth] Could not save failure'); }
      },
    };
  }

  reply(user: string, questionId: string, replyId: string, content: string) {
    const p = this.read(user);
    const e = p?.events.find(event => event.id === questionId);
    if (!p || !e) return;
    const answer = excerpt(content);
    if (e.replyId === replyId && e.answer === answer) return;
    if (isVoiceExperience(e)) {
      if (e.voiceContext?.some(turn => turn.replyId === replyId)) return;
      if (e.replyId !== replyId) keepPreviousAnswer(e);
    }
    e.replyId = replyId;
    e.answer = answer;
    e.signalAt = Date.now();
    // An explicit preference was verified from the user's words alone.
    // Its acknowledgement adds no evidence. Failures and corrections still reopen it.
    this.save(user, p, !e.instruction && reopen(p, e));
  }

  feedback(user: string, replyId: string, value: 'up' | 'down', remove = false) {
    const p = this.read(user);
    const e = p?.events.find(event => hasReply(event, replyId));
    if (!p || !e || (remove ? e.feedback !== value : e.feedback === value)) return;
    e.feedback = remove ? undefined : value;
    if (!remove) e.signalAt = Date.now();
    syncPendingRating(e);
    if (!e.instruction || e.feedback === 'down') reopen(p, e);
    const newest = p.skills.at(-1);
    // A reaction to several simultaneous hints is ambiguous. Never demote
    // an individual lesson based on another procedure's outcome.
    for (const skill of p.skills.filter(s => e.used?.length === 1 && e.used[0] === s.source)) {
      if (poorlyRated(skill, p.events)) {
        if (skill === newest) rollback(p, '低評価で復元');
        else skill.disputed = true;
      }
    }
    this.save(user, p);
  }

  async reflect(user: string, automatic = false): Promise<string> {
    if (this.busy.has(user)) return '振り返り中です。';
    const snapshot = this.read(user);
    if (!snapshot) return this.status(user);
    if (renew(snapshot)) this.save(user, snapshot);
    if (!snapshot.events.some(e => !e.reviewed)) return summary(snapshot);
    this.busy.add(user);
    try {
      let profile = snapshot;
      const batches = [reflectionEvents(profile.events, automatic)];
      let refused: InputTooLarge | undefined;
      while (batches.length) {
        const batch = batches.pop()!;
        if (!batch.some(e => !e.reviewed)) continue;
        let proposal: Proposal | null;
        try {
          // A forget or reset during backoff must prevent another submission
          // of the old conversation, even if a new profile already exists.
          const canRetry = () => this.read(user)?.session === snapshot.session;
          proposal = previewSchema.nullable().parse(await this.planner(batch, usable(profile.skills), canRetry));
        } catch (error) {
          if (error instanceof DiscordSkillError) {
            // Leave the evidence pending for a retry after the function is fixed.
            const current = this.read(user);
            if (!current || current.session !== snapshot.session) return this.status(user);
            report(current, '検証失敗', error.message);
            this.save(user, current, false);
            return error.message;
          }
          // Split only on an explicit payload rejection. Never truncate one
          // conversation or silently mark a rejected request as reviewed.
          if (!(error instanceof InputTooLarge)) throw error;
          const current = this.read(user);
          if (!current || current.session !== snapshot.session) return this.status(user);
          const pending = batch.filter(e => !e.reviewed);
          if (pending.length === 1) {
            refused = error;
            continue;
          }
          const first = new Set(pending.slice(0, Math.ceil(pending.length / 2)));
          batches.push(batch.filter(e => e.reviewed || !first.has(e)), batch.filter(e => e.reviewed || first.has(e)));
          continue;
        }
        control()?.remaining();
        // Never resurrect forgotten data or adopt a stale proposal.
        const current = this.read(user);
        if (!current || current.session !== snapshot.session) return this.status(user);
        const result = applyReview(current, batch, proposal);
        if (result === 'stale') return '経験が更新されたため次回再検証します。';
        this.save(user, current, result === 'adopted');
        profile = current;
      }
      if (refused) throw refused;
      return summary(profile);
    } finally {
      this.busy.delete(user);
    }
  }

  rollback(user: string) {
    const p = this.read(user);
    if (!p) return this.status(user);
    if (!p.skills.length) return '復元できる変更はありません。';
    rollback(p, '手動復元');
    this.save(user, p);
    return summary(p);
  }

  nightly(impact?: WorkspaceImpact, deliveries = new Deliveries()) {
    return GrowthStore.reviewAll([this], impact, deliveries);
  }

  static async reviewAll(stores: GrowthStore[], impact: WorkspaceImpact | undefined, deliveries: Deliveries) {
    let failed = 0;
    const metrics = counters();
    const profiles: { store: GrowthStore; user: string; reflectionFailed: boolean }[] = [];
    for (const store of stores) {
      control()?.remaining();
      let files: string[];
      try {
        files = fs.existsSync(store.dir) ? fs.readdirSync(store.dir) : [];
      } catch {
        failed++;
        logger.warn('[Growth] Skipping unavailable channel');
        continue;
      }
      for (const file of files) {
        if (!/^\d+\.json$/.test(file)) continue;
        control()?.remaining();
        const user = file.slice(0, -5);
        let reflectionFailed = false;
        try { await store.reflect(user, true); }
        catch {
          reflectionFailed = true;
          failed++;
          logger.warn('[Growth] Skipping failed reflection');
        }
        profiles.push({ store, user, reflectionFailed });
      }
    }
    // Other channels can take minutes to reflect. Read current ratings,
    // replies and deletions together after the last await so delivery and
    // automatic rollback use the same observations, even if planning failed.
    let existing = profiles.length;
    for (const { store, user, reflectionFailed } of profiles) {
      control()?.remaining();
      try {
        const p = store.read(user);
        if (!p) { existing--; continue; }
        const fresh = deliveries.collect(p.events);
        if (Object.values(fresh).some(Boolean)) store.save(user, p, false);
        addEvidence(metrics, fresh);
        impact?.observe(p.events);
        deliveries.register(p.events, apply => {
          const latest = store.read(user);
          if (latest && apply(latest.events)) store.save(user, latest, false);
        });
      } catch {
        if (!reflectionFailed) failed++;
        logger.warn('[Growth] Skipping unavailable observations');
      }
    }
    return { metrics, profiles: existing, failed };
  }
}

/** Sessions, source evidence and in-flight reviews stay in the original channel. */
export class GrowthChannels {
  private readonly stores = new Map<string, GrowthStore>();
  private readonly shared = new Map<string, Skill[]>();
  private readonly root: string;

  constructor(
    private readonly configDir: string, private readonly botId: string,
    private readonly planner: Planner,
    private readonly revision?: () => string | undefined,
  ) {
    if (!/^\d+$/.test(botId)) throw new Error('Invalid bot ID');
    this.root = path.join(configDir, 'memory', botId);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d+$/.test(entry.name)) this.forChannel(entry.name);
    }
  }

  forChannel(channelId: string): GrowthStore {
    let store = this.stores.get(channelId);
    if (!store) {
      store = new GrowthStore(this.configDir, this.botId, channelId, this.planner, this.revision, this.shared);
      this.stores.set(channelId, store);
    }
    return store;
  }

  async nightly(sourceEnabled = false) {
    const deliveries = new Deliveries(sourceEnabled);
    const impact = new WorkspaceImpact(control()?.zone);
    // Discover existing channels on disk, including those silent since the last restart.
    const stores = fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => this.forChannel(entry.name));
    const { metrics, profiles, failed } = await GrowthStore.reviewAll(stores, impact, deliveries);
    const report = `🌙 成長日記　学習データ ${profiles} 件・処理失敗 ${failed} 件。各チャンネルの /growth status で自分の詳細を確認できます。`;
    const delta = `新規依頼 ${metrics.requests} 件・新たな失敗 ${metrics.failures} 件・訂正 ${metrics.corrections} 件・低評価 ${metrics.down} 件`;
    return { metrics, deliveries, impact, failed, report: [report, delta, impact.report(this.revision?.())].filter(Boolean).join('\n') };
  }
}
