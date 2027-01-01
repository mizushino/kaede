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
import { applyReview, changeArchive, poorlyRated, reopen, rollback, withdrawFailedSteps } from './skill_lifecycle.js';
import { SkillSharing } from './skill_sharing.js';
import { execute, excerpt, isVoiceExperience, previewSchema, recall, voiceContext, type Experience, type Planner, type Skill } from './skills.js';
import { isPaused } from './stop.js';

function hasReply(event: Experience, id: string) {
  return event.replyId === id || event.additionalReplyIds?.includes(id) || event.voiceContext?.some(part => part.replyId === id);
}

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

// Keep the latest answer in the usual fields for ratings and local learning.
// A later reply or clarification moves it into the conversation in order.
function keepPreviousAnswer(event: Experience) {
  if (event.replyId && event.answer !== undefined) {
    (event.voiceContext ??= []).push({ role: 'assistant', text: event.answer, replyId: event.replyId });
    delete event.answer;
  }
}

/** Each Discord bot, channel and user has separate learning data. */
export class GrowthStore {
  private readonly profiles: ProfileStore;
  private readonly sharing?: SkillSharing;
  private readonly reflection: Reflection;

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
    this.profiles.forget(user);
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
    const prior = p.events.find(e => replyTo && hasReply(e, replyTo));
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
    if (!p || !e) return;
    const answer = excerpt(content);
    if (e.replyId === replyId && e.answer === answer) return;
    if (isVoiceExperience(e)) {
      if (e.voiceContext?.some(turn => turn.replyId === replyId)) return;
      if (e.replyId !== replyId) keepPreviousAnswer(e);
    }
    e.replyId = replyId;
    e.additionalReplyIds = additionalIds?.length ? additionalIds : undefined;
    delete e.chunkFeedback;
    e.answer = answer;
    e.replyAt = Date.now();
    // An explicit preference was verified from the user's words alone.
    // Its acknowledgement adds no evidence. Failures and corrections still reopen it.
    this.profiles.save(user, p, { mirror: !e.instruction && reopen(p, e) });
  }

  feedback(user: string, replyId: string, value: 'up' | 'down', remove = false) {
    const p = this.profiles.read(user);
    const e = p?.events.find(event => hasReply(event, replyId));
    if (!p || !e) return;
    let next = remove ? undefined : value;
    if (e.additionalReplyIds) {
      // One answer has one rating. Keep the latest remaining reaction when
      // the requester removes a vote on just one of its Discord messages.
      const votes = e.chunkFeedback ??= [];
      const index = votes.findIndex(v => v.replyId === replyId && v.value === value);
      if (remove !== (index >= 0)) return;
      if (remove) votes.splice(index, 1);
      else votes.push({ replyId, value });
      next = votes.at(-1)?.value;
      if (e.feedback === next) {
        this.profiles.save(user, p, { mirror: false });
        return;
      }
    } else if (remove ? e.feedback !== value : e.feedback === value) return;
    e.feedback = next;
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
