import { control } from './control.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { addEvidence, counters, Deliveries, type Consumer, skillImpact, syncPendingRating, WorkspaceImpact } from './outcomes.js';
import { logger } from '../core/logger.js';
import { storageRoot } from '../core/workspace_paths.js';
import { execute, normalize, excerpt, previewSchema, recall, replay, sensitive, validity, usable, conflict, type Experience, type Planner, type Skill } from './skills.js';

// A migrated bot keeps its existing enrollment and consent records in place.
function memoryRoot(configDir: string) {
  const legacy = path.join(configDir, 'growth');
  return process.env.KAEDE_MANAGED === '1' && !fs.existsSync(legacy) ? path.join(configDir, 'memory') : legacy;
}

const DAY = 86_400_000;
const MAX_SKILLS = 24;
const REFLECTION_BATCH_SIZE = 30;
const REPLY_GRACE_MS = 5 * 60_000;
type Evaluation = ReturnType<typeof replay>;
type Report = {
  at: number;
  goal: string;
  status: '検証失敗' | '確認待ち' | '採用' | '却下' | '手動復元' | '低評価で復元' | '変更なし';
  score?: Evaluation;
};
type Profile = {
  session: string;
  aiOrigin?: string;
  events: Experience[];
  skills: Skill[];
  pending?: Skill;
  archive?: Skill[];
  pinned?: string[];
  compare?: boolean;
  rejected?: string[];
  reports: Report[];
};

function report(profile: Profile, status: Report['status'], goal: string, score?: Evaluation) {
  profile.reports.push({ at: Date.now(), goal, status, score });
  profile.reports = profile.reports.slice(-30);
}

// Late feedback can reopen any retained event. Give unresolved problems first
// place, then work through the backlog oldest first and fill with recent context.
function reflectionBatch(events: Experience[], automatic: boolean) {
  // Discord replies arrive independently of the request. Do not delay an
  // explicit /growth run, a known failure or a request with a missing reply.
  const cutoff = Date.now() - REPLY_GRACE_MS;
  const eligible = events.filter(e =>
    (!automatic || e.replyId || e.failure || e.at <= cutoff) &&
    excerpt(e.question) && (!e.answer || excerpt(e.answer)) && (!e.correction || excerpt(e.correction)));
  const urgent = (e: Experience) => !!(e.failure || e.correction || e.feedback === 'down');
  const pending = eligible.filter(e => !e.reviewed);
  const selected = new Set([
    ...pending.filter(urgent), ...pending.filter(e => !urgent(e)),
    ...eligible.filter(e => e.reviewed).reverse(),
  ].slice(0, REFLECTION_BATCH_SIZE));
  // Preserve chronology so corrections still point at the right question.
  return eligible.filter(e => selected.has(e));
}

function scoreText(score: Evaluation) {
  return `再現テスト ${score.before}/${score.total} → ${score.after}/${score.total}`;
}

function fingerprint(s: Skill) {
  return createHash('sha256').update(JSON.stringify([s.triggers.map(normalize).sort(), normalize(s.lesson), s.steps, ...(s.descriptions ?? [])])).digest('hex');
}

function makeRoom(p: Profile) {
  if (p.skills.length < MAX_SKILLS) return true;
  // Keep frequently useful and explicitly retained procedures in working memory.
  const candidates = p.skills.filter(s => !p.pinned?.includes(s.source));
  const value = (s: Skill) => Number(!validity(s, p.skills)) * 10 + s.confidence;
  const oldest = candidates.sort((a,b) => value(a)-value(b) || (a.lastUsed || a.created)-(b.lastUsed || b.created))[0];
  if (!oldest) return false;
  p.skills.splice(p.skills.indexOf(oldest),1);
  p.archive = [...(p.archive ?? []), oldest].slice(-96);
  return true;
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
  const inactive = p.skills.filter(skill => validity(skill, p.skills));
  if (inactive.length) lines.push('停止中 ' + inactive.length + '件　/growth recheck で内容を確認');
  const s = p.pending;
  if (s) {
    const preview = execute(s, s.example);
    if (p.skills.some(old => conflict(old, s))) lines.push('採用すると同じ検索語の旧手順は停止します。');
    lines.push('**確認待ち** ' + s.goal, '過去の質問　' + s.example, '検索語　' + s.triggers.join(' / '),
      '教訓　' + preview.lesson, '手順　' + preview.steps.join(' → '), ...preview.results,
      scoreText(replay(p.skills, s)), '採用するには /growth approve、見送るには /growth reject');
  }
  for (const skill of p.skills.slice(-3).reverse()) {
    lines.push(`・${skill.goal}　${skill.lesson}`, validity(skill, p.skills) || skillImpact(skill, p.events));
  }
  return lines.join('\n').slice(0, 1950);
}

function rollback(p: Profile, reason: '低評価で復元' | '手動復元') {
  const removed = p.skills.pop();
  if (!removed) return;
  // Revisions are append-only. Never restore deleted/expired history from a backup.
  p.rejected = [...(p.rejected ?? []), fingerprint(removed)].slice(-100);
  p.pinned = p.pinned?.filter(id => id !== removed.source);
  delete p.pending;
  p.session = randomUUID();
  report(p, reason, removed.goal);
}

/** One store per Discord bot and channel. Only explicitly enrolled accounts have files. */
export class GrowthStore {
  private readonly dir: string;
  private readonly busy = new Set<string>();

  constructor(
    configDir: string, botId: string, readonly channelId: string,
    private readonly planner: Planner, private readonly aiOrigin?: string,
    private readonly revision?: () => string | undefined,
  ) {
    if (![botId, channelId].every(id => /^\d+$/.test(id))) throw new Error('Invalid growth scope');
    this.dir = path.join(memoryRoot(configDir), botId, channelId);
  }

  private file(user: string): string {
    if (!/^\d+$/.test(user)) throw new Error('Invalid user');
    return storageRoot(path.join(this.dir, user + '.json'), true);
  }

  private load(user: string) {
    const file = this.file(user);
    if (!fs.existsSync(file)) return;
    const p = JSON.parse(fs.readFileSync(file, 'utf8')) as Profile;
    if (!p || typeof p.session !== 'string' || !Array.isArray(p.skills) || !Array.isArray(p.reports) || !Array.isArray(p.events)) {
      throw new TypeError('Invalid growth profile');
    }
    const cutoff = Date.now() - 30 * DAY;
    const count = p.events.length;
    p.events = p.events.filter(e => e.at >= cutoff);
    let pruned = count !== p.events.length;
    // Profiles written before withdrawal support may contain stale ratings.
    for (const event of p.events) if (syncPendingRating(event)) pruned = true;
    if (p.pending && !p.events.some(e => e.id === p.pending!.source)) {
      delete p.pending;
      pruned = true;
    }
    return { profile: p, pruned };
  }

  private read(user: string): Profile | undefined {
    return this.load(user)?.profile;
  }

  private save(user: string, p: Profile, mirror = true) {
    const file = this.file(user);
    atomic(file, p);
    if (!mirror) return;
    // Mirror only approved procedures. Do not keep a second conversation log,
    // consent token, pending proposal or unresolved delivery.
    const backup = file + '.memory';
    if (!p.skills.length && !p.archive?.length) fs.rmSync(backup, { force: true });
    else atomic(backup, { skills: p.skills, archive: p.archive, pinned: p.pinned, rejected: p.rejected });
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
      skill.disputed = true;
    }
    this.save(user, { session: randomUUID(), events: [], reports: [], skills: backup.skills,
      archive: backup.archive, pinned: backup.pinned, rejected: backup.rejected });
    return '手順を停止状態で復旧しました。/growth recheck で内容を確認し、AI振り返りには /growth join で再同意してください。';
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
      const pages = Math.max(1, Math.ceil(all.length / 5));
      if (!Number.isInteger(page) || page < 1 || page > pages) return 'ページは1〜' + pages + 'です。';
      return ['手順 ' + page + '/' + pages, ...all.slice((page-1)*5,page*5).map(s => [
        s.source, p.skills.includes(s) ? validity(s,p.skills) || '利用中' : '保管中',
        p.pinned?.includes(s.source) ? '固定' : '', s.lesson,
      ].join('　'))].join('\n');
    }
    const s = all.find(x => x.source === id);
    if (!s) return '対象の手順IDを確認してください。';
    if (action === 'restore' && p.archive?.includes(s)) {
      const restored = { ...s, adopted: Date.now(), confirmed: Date.now(), disputed: false, confidence: 0.5 };
      p.archive = p.archive.filter(item => item !== s);
      if (!makeRoom(p) || !replay(p.skills, restored).passed) return '復元できません。固定数または再現テストを確認してください。';
      p.skills.push(restored);
    } else if (p.skills.includes(s) && ['pin','unpin','archive'].includes(action)) {
      p.pinned = (p.pinned ?? []).filter(k => k !== id);
      if (action === 'pin') p.pinned.push(s.source);
      if (action === 'archive') {
        p.skills = p.skills.filter(x => x !== s);
        p.archive = [...(p.archive ?? []),s].slice(-96);
      }
    } else return 'この手順には指定の操作ができません。';
    if (action === 'archive' || action === 'restore') p.session = randomUUID();
    this.save(user, p);
    return '手順の設定を更新しました。';
  }

  join(user: string) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const p = this.read(user) ?? { session: randomUUID(), events: [], skills: [], reports: [] };
    this.save(user, { ...p, aiOrigin: this.aiOrigin });
  }

  forget(user: string) {
    fs.rmSync(this.file(user) + '.memory', { force: true });
    fs.rmSync(this.file(user), { force: true });
  }

  session(user: string) {
    return this.read(user)?.session;
  }

  status(user: string) {
    const p = this.read(user);
    return p ? summary(p) : '未参加です。/growth join でこのチャンネルの自分の会話を学習対象にできます。';
  }

  record(user: string, id: string, content: string, replyTo?: string) {
    const p = this.read(user);
    const question = excerpt(content);
    if (!p || !question || p.events.some(e => e.id === id)) return;
    const prior = p.events.find(e => replyTo && e.replyId === replyTo);
    if (prior && /違う|訂正|間違|正しくは|ではなく|じゃなく|instead|incorrect/i.test(question)) {
      prior.correction = question;
      prior.signalAt = Date.now();
      for (const s of p.skills) if (prior.used?.includes(s.source)) s.disputed = true;
      prior.reviewed = false;
      if (p.pending?.source === prior.id) delete p.pending;
    }
    const matched = recall(p.skills, question);
    const withheld = p.compare && matched.length === 1 && createHash('sha256').update(p.session + '/' + id).digest()[0] < 51
      ? matched[0].source : undefined;
    const skills = withheld ? [] : matched;
    const now = Date.now();
    for (const s of skills) s.lastUsed = now;
    p.events.push({ id, at: now, question, withheld, forecast: skills.length === 1 ? skills[0].confidence : undefined, revision: this.revision?.(), used: skills.map(s => s.source) });
    p.events = p.events.slice(-100);
    this.save(user, p);
    return {
      withheld: !!withheld,
      hints: skills.map(s => execute(s, question)),
      functionResult: (fingerprint: string, failed: boolean) => {
        try {
          if (!/^[a-f0-9]{64}$/.test(fingerprint)) return;
          const latest = this.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (!latest || !event?.revision || event.revision !== this.revision?.()) return;
          const results = event.functions ??= {};
          if (results[fingerprint] === 'failed' || (!failed && results[fingerprint])) return;
          results[fingerprint] = failed ? 'failed' : 'passed';
          this.save(user, latest, false);
        } catch { logger.warn('[Growth] Could not save function outcome'); }
      },
      failure: (kind: 'provider' | 'tool') => {
        try {
          const latest = this.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (latest && event && !event.failure) {
            event.failure = kind;
            if (latest.pending?.source === id) delete latest.pending;
            event.signalAt = Date.now();
            event.reviewed = false;
            this.save(user, latest, false);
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
    e.replyId = replyId;
    e.answer = answer;
    e.signalAt = Date.now();
    if (p.pending?.source === e.id) delete p.pending;
    e.reviewed = false;
    this.save(user, p, false);
  }

  feedback(user: string, replyId: string, value: 'up' | 'down', remove = false) {
    const p = this.read(user);
    const e = p?.events.find(event => event.replyId === replyId);
    if (!p || !e || (remove ? e.feedback !== value : e.feedback === value)) return;
    e.feedback = remove ? undefined : value;
    if (!remove) e.signalAt = Date.now();
    syncPendingRating(e);
    if (p.pending?.source === e.id) delete p.pending;
    e.reviewed = false;
    const newest = p.skills.at(-1);
    // A reaction to several simultaneous hints is ambiguous. Never demote
    // an individual lesson based on another procedure's outcome.
    for (const skill of p.skills.filter(s => e.used?.length === 1 && e.used[0] === s.source)) {
      const ratings = p.events.filter(event => event.used?.length === 1 && event.used[0] === skill.source && event.feedback && event.at >= (skill.confirmed ?? 0));
      const bad = ratings.filter(event => event.feedback === 'down').length;
      skill.confidence = (ratings.length - bad + 1) / (ratings.length + 2);
      if (bad >= 2 && skill.confidence < 0.5) {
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
    if (this.aiOrigin && snapshot.aiOrigin !== this.aiOrigin) return '振り返り用AIが変更されました。送信に同意する場合は /growth join を再実行してください。';
    if (snapshot.pending || !snapshot.events.some(e => !e.reviewed)) return summary(snapshot);
    this.busy.add(user);
    try {
      const events = reflectionBatch(snapshot.events, automatic);
      if (!events.some(e => !e.reviewed)) return summary(snapshot);
      const proposal = previewSchema.nullable().parse(await this.planner(events, usable(snapshot.skills)));
      control()?.remaining();
      // A forget, rollback or new rating may have occurred during model inference.
      const p = this.read(user);
      if (!p || p.session !== snapshot.session || p.pending) return this.status(user);
      if (!proposal) {
        for (const e of events) {
          const current = p.events.find(event => event.id === e.id);
          if (current && JSON.stringify(current) === JSON.stringify(e)) current.reviewed = true;
        }
        report(p, '変更なし', '新しい手順を裏付ける経験が不足しています');
      } else {
        const source = events.find(e => e.id === proposal.source && !e.reviewed);
        if (!source || proposal.triggers.some(sensitive)) throw new Error('Invalid evidence');
        const current = p.events.find(e => e.id === source.id);
        if (!current || JSON.stringify(current) !== JSON.stringify(source)) return '経験が更新されたため次回再検証します。';
        const skill = { ...proposal, example: current.question, created: Date.now(), lastUsed: 0, confidence: 0.5 };
        const score = replay(p.skills, skill);
        const key = fingerprint(skill);
        const duplicate = p.rejected?.includes(key) || [...p.skills, ...(p.archive ?? [])].some(s =>
          s.source === skill.source || fingerprint(s) === key);
        const full = p.skills.length >= MAX_SKILLS && p.skills.every(s => p.pinned?.includes(s.source));
        if (score.passed && !duplicate && !full) {
          p.pending = skill;
          report(p, '確認待ち', skill.goal, score);
        } else {
          current.reviewed = true;
          report(p, '検証失敗', duplicate ? '習得済み・保管済み・却下済み' : full ? '固定済みの手順が上限です' : skill.goal, score);
        }
      }
      this.save(user, p, false);
      return summary(p);
    } finally {
      this.busy.delete(user);
    }
  }

  recheck(user: string, id?: string, page = 1) {
    const p = this.read(user);
    if (!p) return this.status(user);
    const stale = p.skills.filter(s => ['期限切れ', '訂正または低評価のため要確認'].includes(validity(s, p.skills)));
    if (!id) {
      if (!stale.length) return '再確認が必要な手順はありません。';
      const pages = Math.ceil(stale.length / 4);
      if (!Number.isInteger(page) || page < 1 || page > pages) return 'ページは1〜' + pages + 'です。';
      return ['再確認 ' + page + '/' + pages + '　現在も正しいものだけ /growth recheck id で1件ずつ再承認してください。',
        ...stale.slice((page-1)*4,page*4).map(s => [s.source, validity(s, p.skills), s.lesson, ...execute(s, s.example).steps].join('　'))].join('\n').slice(0,1950);
    }
    const skill = stale.find(s => s.source === id);
    if (!skill) return '再確認の対象外です。';
    const renewed = { ...skill, confirmed: Date.now(), disputed: false };
    const score = replay(p.skills.filter(s => s !== skill), renewed);
    if (!score.passed) return '再検証で不合格となったため、停止を継続します。';
    Object.assign(skill, renewed, { confidence: 0.5 });
    report(p, '採用', '再確認済み　' + skill.goal, score);
    this.save(user, p);
    return summary(p);
  }

  review(user: string, action: 'approve' | 'reject' | 'rollback') {
    const p = this.read(user);
    if (!p) return this.status(user);
    if (action === 'rollback') {
      if (!p.skills.length) return '復元できる変更はありません。';
      rollback(p, '手動復元');
    } else {
      const skill = p.pending;
      if (!skill) return '確認待ちの提案はありません。';
      const score = replay(p.skills, skill);
      if (action === 'approve' && score.passed && makeRoom(p)) {
        skill.adopted = Date.now();
        p.skills.push(skill);
        report(p, '採用', skill.goal, score);
      } else {
        if (action === 'reject') p.rejected = [...(p.rejected ?? []), fingerprint(skill)].slice(-100);
        report(p, action === 'reject' ? '却下' : '検証失敗', skill.goal, score);
      }
      const source = p.events.find(e => e.id === skill.source);
      if (source) source.reviewed = true;
      delete p.pending;
    }
    this.save(user, p);
    return summary(p);
  }

  nightly(impact?: WorkspaceImpact, deliveries = new Deliveries([])) {
    return GrowthStore.reviewAll([this], impact, deliveries);
  }

  static async reviewAll(stores: GrowthStore[], impact: WorkspaceImpact | undefined, deliveries: Deliveries) {
    let pending = 0, failed = 0;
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
    // replies and enrollment together after the last await so delivery and
    // automatic rollback use the same observations, even if planning failed.
    let enrolled = profiles.length;
    for (const { store, user, reflectionFailed } of profiles) {
      control()?.remaining();
      try {
        const loaded = store.load(user);
        if (!loaded) { enrolled--; continue; }
        const p = loaded.profile;
        const fresh = deliveries.collect(p.events);
        if (loaded.pruned || Object.values(fresh).some(Boolean)) store.save(user, p, false);
        addEvidence(metrics, fresh);
        if (p.pending) pending++;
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
    return { metrics, profiles: enrolled, pending, failed };
  }
}

/** Keep each channel's memories and in-flight reflections separate, even in server session mode. */
export class GrowthChannels {
  private readonly stores = new Map<string, GrowthStore>();
  private readonly root: string;

  constructor(
    private readonly configDir: string, private readonly botId: string,
    private readonly planner: Planner, private readonly aiOrigin?: string,
    private readonly revision?: () => string | undefined,
  ) {
    if (!/^\d+$/.test(botId)) throw new Error('Invalid bot ID');
    this.root = path.join(memoryRoot(configDir), botId);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  forChannel(channelId: string): GrowthStore {
    let store = this.stores.get(channelId);
    if (!store) {
      store = new GrowthStore(this.configDir, this.botId, channelId, this.planner, this.aiOrigin, this.revision);
      this.stores.set(channelId, store);
    }
    return store;
  }

  async nightly(consumers: Consumer[] = []) {
    const deliveries = new Deliveries(consumers);
    const impact = new WorkspaceImpact(control()?.zone);
    // Discover enrolled channels on disk, including those silent since the last restart.
    const stores = fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => this.forChannel(entry.name));
    const { metrics, profiles, pending, failed } = await GrowthStore.reviewAll(stores, impact, deliveries);
    const report = `🌙 成長日記　参加登録 ${profiles} 件・確認待ち ${pending} 件・処理失敗 ${failed} 件。各チャンネルの /growth status で自分の詳細を確認できます。`;
    const delta = `新規依頼 ${metrics.requests} 件・新たな失敗 ${metrics.failures} 件・訂正 ${metrics.corrections} 件・低評価 ${metrics.down} 件`;
    return { metrics, deliveries, impact, pending, failed, report: [report, delta, impact.report(this.revision?.())].filter(Boolean).join('\n') };
  }
}
