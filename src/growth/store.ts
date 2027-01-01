import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { logger } from '../core/logger.js';
import { control } from './control.js';
import { explicitPlan } from './local_plan.js';
import { loadVocabulary } from './materials.js';
import { Deliveries, syncPendingRating, WorkspaceImpact } from './outcomes.js';
import { skillList, summary } from './profile_report.js';
import { ProfileStore, type Profile } from './profile_store.js';
import { Reflection } from './reflection.js';
import { appendReply, hasReply, keepPreviousAnswer, updateFeedback } from './replies.js';
import { applyReview, changeArchive, poorlyRated, reopen, rollback, withdrawFailedSteps } from './skill_lifecycle.js';
import { SkillSharing } from './skill_sharing.js';
import { execute, excerpt, isVoiceExperience, previewSchema, recall, voiceContext, type Experience, type Planner, type Skill } from './skills.js';
import { isPaused } from './stop.js';

// A queued candidate isn't evidence of use. Each rebuilt prompt replaces
// the previous attempt's attribution, including when no hint survives.
function recordUsage(event: Experience, skills: Skill[], withheld?: string) {
  const used = skills.map(s => s.source);
  const previous = event.used ?? [];
  const forecast = skills.length === 1 ? skills[0].confidence : undefined;
  if (event.withheld === withheld && event.forecast === forecast &&
      previous.length === used.length && used.every((id, i) => previous[i] === id)) return false;
  event.used = used;
  event.withheld = withheld;
  event.forecast = forecast;
  for (const skill of skills) skill.lastUsed = Date.now();
  return true;
}

/** Each Discord bot, channel and user has separate learning data. */
export class GrowthStore {
  private readonly profiles: ProfileStore;
  private readonly sharing?: SkillSharing;
  private readonly reflection: Reflection;
  private readonly sending = new Set<{ user: string; source: string; ids: readonly string[] }>();

  constructor(
    private readonly configDir: string, botId: string, readonly channelId: string,
    planner: Planner, private readonly revision?: () => string | undefined,
    shared?: Map<string, Skill[]>,
  ) {
    if (shared) this.sharing = new SkillSharing(channelId, shared);
    this.profiles = new ProfileStore(configDir, botId, channelId, this.sharing?.update.bind(this.sharing));
    this.reflection = new Reflection(this.profiles, planner);
  }

  recover(user: string) {
    return this.profiles.recover(user);
  }

  compare(user: string, enabled?: boolean) {
    const p = this.profiles.read(user);
    if (!p) return summary();
    if (enabled !== undefined) {
      p.compare = enabled;
      this.profiles.save(user, p, { mirror: false });
    }
    return '手順の比較は' + (p.compare ? '有効' : '無効') + 'です。有効時は単独で一致した手順を約5回に1回使わず、評価と訂正の差を確認します。';
  }

  memory(user: string, action = 'list', id?: string, page = 1) {
    const p = this.profiles.read(user);
    if (!p) return summary();
    if (action === 'list') return skillList(p, page);
    const error = changeArchive(p, action, id);
    if (error) return error;
    this.profiles.save(user, p);
    return '手順の設定を更新しました。';
  }

  forget(user: string) {
    for (const reply of this.sending) if (reply.user === user) this.sending.delete(reply);
    this.profiles.forget(user);
  }

  // The sender appends receipts to this array until completion or failure.
  // A partial send never counts as a completed answer.
  trackReply(user: string, source: string, ids: readonly string[]) {
    const reply = { user, source, ids };
    this.sending.add(reply);
    return () => this.sending.delete(reply);
  }

  private findReply(p: Profile, user: string, id: string) {
    for (const reply of this.sending) {
      if (reply.user === user && reply.ids.includes(id)) return p.events.find(e => e.id === reply.source);
    }
    return p.events.find(e => hasReply(e, id));
  }

  // Tracks changes to this learning profile independently of the shared AI session.
  session(user: string) {
    return this.profiles.read(user)?.session;
  }

  status(user: string) {
    return summary(this.profiles.read(user));
  }

  voiceHistory(user: string) {
    const events = this.profiles.read(user)?.events ?? [];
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
    return this.sharing?.matching(p, user, question) ?? recall(p.skills, question);
  }

  record(user: string, id: string, content: string, replyTo?: string, kind?: 'voice') {
    const question = excerpt(content);
    if (!question) return;
    const p = this.profiles.getOrCreate(user);
    if (p.events.some(e => e.id === id)) return;
    const prior = replyTo && this.findReply(p, user, replyTo);
    if (prior && /違う|訂正|間違|正しくは|ではなく|じゃなく|instead|incorrect/i.test(question)) {
      prior.correction = question;
      prior.correctionAt = Date.now();
      for (const s of p.skills) if (prior.used?.includes(s.source)) s.disputed = true;
      reopen(p, prior);
    }
    const matched = this.matching(p, user, question);
    const withheld = p.compare && matched.length === 1 && createHash('sha256').update(p.session + '/' + id).digest()[0] < 51
      ? matched[0].source : undefined;
    const event: Experience = {
      id, at: Date.now(), kind, question, revision: this.revision?.(), used: [],
    };
    p.events.push(event);
    const instruction = this.sharing && explicitPlan(event, () => loadVocabulary(process.env));
    if (instruction && !isPaused({ CONFIG_DIR: this.configDir })) {
      const result = previewSchema.safeParse(instruction);
      if (result.success && applyReview(p, [event], result.data) === 'adopted') event.instruction = true;
    }
    this.profiles.save(user, p);
    // Keep only the original selection's identities while queued. A teacher
    // can withdraw a shared procedure without changing the recipient's session.
    const session = p.session, recordedAt = event.at;
    const selected = matched.map(({ source, created }) => ({ source, created }));
    const currentHints = (record: boolean) => {
      if (!selected.length) return [];
      try {
        const latest = this.profiles.read(user);
        const target = latest?.events.find(e => e.id === id);
        if (!latest || !target || target.at !== recordedAt) return [];
        const available = latest.session === session ? this.matching(latest, user, question) : [];
        const valid = selected.flatMap(({ source, created }) => {
          const skill = available.find(s => s.source === source && s.created === created);
          return skill ? [skill] : [];
        });
        const used = withheld ? [] : valid;
        const hints = used.map(skill => execute(skill, question));
        if (record && recordUsage(target, used, valid.length ? withheld : undefined)) {
          this.profiles.save(user, latest, { mirror: false });
        }
        return hints;
      } catch {
        logger.warn('[Growth] Could not revalidate queued procedures');
        return [];
      }
    };
    return {
      withheld: !!withheld,
      canStudy: !withheld && selected.length < 3,
      studyHint: undefined as ReturnType<typeof execute> | undefined,
      get hints() { return this.prepareHints(false); },
      prepareHints(record = true) {
        const hints = currentHints(record);
        if (this.studyHint) hints.push(this.studyHint);
        return hints;
      },
      clarification: kind === 'voice' ? (prompt: string, response: string) => {
        try {
          const asked = excerpt(prompt), answered = excerpt(response);
          if (!asked || !answered) return;
          const latest = this.profiles.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (!latest || !event) return;
          keepPreviousAnswer(event);
          (event.voiceContext ??= []).push({ role: 'assistant', text: asked }, { role: 'user', text: answered });
          this.profiles.save(user, latest, { mirror: reopen(latest, event) });
        } catch { logger.warn('[Growth] Could not save voice clarification'); }
      } : undefined,
      functionResult: (fingerprint: string, failed: boolean) => {
        try {
          if (!/^[a-f0-9]{64}$/.test(fingerprint)) return;
          const latest = this.profiles.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (!latest || !event?.revision || event.revision !== this.revision?.()) return;
          const results = event.functions ??= {};
          if (results[fingerprint] === 'failed' || (!failed && results[fingerprint])) return;
          results[fingerprint] = failed ? 'failed' : 'passed';
          if (failed) event.toolFailureAt = Date.now();
          this.profiles.save(user, latest, { mirror: failed && withdrawFailedSteps(latest, [event]) });
        } catch { logger.warn('[Growth] Could not save function outcome'); }
      },
      failure: (kind: 'provider' | 'tool') => {
        try {
          const latest = this.profiles.read(user);
          const event = latest?.events.find(e => e.id === id);
          if (latest && event && !event.failure) {
            event.failure = kind;
            if (kind === 'tool') event.toolFailureAt = Date.now();
            else event.providerFailureAt = Date.now();
            this.profiles.save(user, latest, { mirror: reopen(latest, event) });
          }
        } catch { logger.warn('[Growth] Could not save failure'); }
      },
    };
  }

  reply(user: string, questionId: string, replyId: string, content: string, additionalIds?: string[]) {
    const p = this.profiles.read(user);
    const e = p?.events.find(event => event.id === questionId);
    if (!p || !e || !appendReply(e, replyId, content, additionalIds)) return;
    // An explicit preference was verified from the user's words alone.
    // Its acknowledgement adds no evidence. Failures and corrections still reopen it.
    this.profiles.save(user, p, { mirror: !e.instruction && reopen(p, e) });
  }

  feedback(user: string, replyId: string, value: 'up' | 'down', remove = false) {
    const p = this.profiles.read(user);
    const e = p && this.findReply(p, user, replyId);
    if (!p || !e) return;
    const previous = e.feedback;
    if (!updateFeedback(e, replyId, value, remove)) return;
    if (e.feedback === previous) {
      this.profiles.save(user, p, { mirror: false });
      return;
    }
    if (e.feedback === 'down') e.downAt = Date.now();
    else delete e.downAt;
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
    this.profiles.save(user, p);
  }

  reflect(user: string, automatic = false) {
    return this.reflection.reflect(user, automatic);
  }

  rollback(user: string) {
    const p = this.profiles.read(user);
    if (!p) return summary();
    if (!p.skills.length) return '復元できる変更はありません。';
    rollback(p, '手動復元');
    this.profiles.save(user, p);
    return summary(p);
  }

  nightly(impact?: WorkspaceImpact, deliveries = new Deliveries()) {
    return GrowthStore.reviewAll([this], impact, deliveries);
  }

  static reviewAll(stores: GrowthStore[], impact: WorkspaceImpact | undefined, deliveries: Deliveries) {
    return Reflection.reviewAll(stores.map(store => store.reflection), impact, deliveries);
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
