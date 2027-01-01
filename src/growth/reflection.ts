import { logger } from '../core/logger.js';
import { control } from './control.js';
import { DiscordSkillError } from './discord_skills.js';
import { InputTooLarge } from './model.js';
import { addEvidence, counters, type Deliveries, type WorkspaceImpact } from './outcomes.js';
import { summary } from './profile_report.js';
import type { ProfileStore } from './profile_store.js';
import { applyReview, renew, report } from './skill_lifecycle.js';
import { excerpt, previewSchema, usable, type Experience, type Planner, type Proposal } from './skills.js';

const REPLY_GRACE_MS = 5 * 60_000;
type ReviewResult = { message: string; failed?: true };

// Include all safe history as context, and wait briefly for in-flight replies
// during scheduled runs. Explicit requests and known failures need not wait.
function reflectionEvents(events: Experience[], automatic: boolean) {
  const cutoff = Date.now() - REPLY_GRACE_MS;
  return events.filter(e =>
    (!automatic || e.replyId || e.failure || e.at <= cutoff) &&
    excerpt(e.question) && (!e.answer || excerpt(e.answer)) && (!e.correction || excerpt(e.correction)));
}

export class Reflection {
  private readonly busy = new Set<string>();

  constructor(private readonly profiles: ProfileStore, private readonly planner: Planner) {}

  async reflect(user: string, automatic = false): Promise<string> {
    return (await this.review(user, automatic)).message;
  }

  private async review(user: string, automatic: boolean): Promise<ReviewResult> {
    if (this.busy.has(user)) return { message: '振り返り中です。' };
    const snapshot = this.profiles.read(user);
    if (!snapshot) return { message: summary() };
    if (renew(snapshot)) this.profiles.save(user, snapshot);
    if (!snapshot.events.some(e => !e.reviewed)) return { message: summary(snapshot) };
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
          const canRetry = () => this.profiles.read(user)?.session === snapshot.session;
          proposal = previewSchema.nullable().parse(await this.planner(batch, usable(profile.skills), canRetry));
        } catch (error) {
          if (!(error instanceof DiscordSkillError || error instanceof InputTooLarge)) throw error;
          control()?.remaining();
          const current = this.profiles.read(user);
          if (!current || current.session !== snapshot.session) return { message: summary(current) };
          if (error instanceof DiscordSkillError) {
            // Leave the evidence pending for a retry after the function is fixed.
            report(current, '検証失敗', error.message);
            this.profiles.save(user, current, { mirror: false });
            return { message: error.message, failed: true };
          }
          // Split only on an explicit payload rejection. Never truncate one
          // conversation or silently mark a rejected request as reviewed.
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
        const current = this.profiles.read(user);
        if (!current || current.session !== snapshot.session) return { message: summary(current) };
        const result = applyReview(current, batch, proposal);
        if (result === 'stale') return { message: '経験が更新されたため次回再検証します。' };
        this.profiles.save(user, current, { mirror: result === 'adopted' });
        profile = current;
      }
      if (refused) throw refused;
      return { message: summary(profile) };
    } finally {
      this.busy.delete(user);
    }
  }

  static async reviewAll(stores: Reflection[], impact: WorkspaceImpact | undefined, deliveries: Deliveries) {
    let failed = 0;
    const metrics = counters();
    const profiles: { store: Reflection; user: string; reflectionFailed: boolean }[] = [];
    for (const store of stores) {
      control()?.remaining();
      let users: string[];
      try { users = store.profiles.users(); }
      catch {
        failed++;
        logger.warn('[Growth] Skipping unavailable channel');
        continue;
      }
      for (const user of users) {
        control()?.remaining();
        let reflectionFailed: boolean;
        try { reflectionFailed = !!(await store.review(user, true)).failed; }
        catch {
          reflectionFailed = true;
          logger.warn('[Growth] Skipping failed reflection');
        }
        if (reflectionFailed) failed++;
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
        const p = store.profiles.read(user);
        if (!p) { existing--; continue; }
        const fresh = deliveries.collect(p.events);
        if (Object.values(fresh).some(Boolean)) store.profiles.save(user, p, { mirror: false });
        addEvidence(metrics, fresh);
        impact?.observe(p.events);
        deliveries.register(p.events, apply => {
          const latest = store.profiles.read(user);
          if (latest && apply(latest.events)) store.profiles.save(user, latest, { mirror: false });
        });
      } catch {
        if (!reflectionFailed) failed++;
        logger.warn('[Growth] Skipping unavailable observations');
      }
    }
    return { metrics, profiles: existing, failed };
  }
}
