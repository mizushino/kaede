import { OpenQuestions } from './questions.js';
import type { Evidence } from './model.js';
import { recall, type Experience, type Skill } from './skills.js';

// Counting a signal is independent from reviewing a lesson. A rating, failure
// or correction can arrive long after the original request was counted.
export function collectNew(events: Experience[]): Evidence {
  const metrics = { requests: 0, failures: 0, corrections: 0, down: 0 };
  for (const e of events) {
    if (!e.counted) {
      e.counted = {};
      metrics.requests++;
    }
    if (e.failure && !e.counted.failure) {
      metrics.failures++;
      e.counted.failure = true;
    }
    if (e.correction && !e.counted.correction) {
      metrics.corrections++;
      e.counted.correction = true;
    }
    if (e.feedback === 'down' && !e.counted.down) {
      metrics.down++;
      e.counted.down = true;
    }
  }
  return metrics;
}

function empty() {
  return { completed: 0, success: 0, up: 0, down: 0, corrected: 0, last: 0 };
}
export type Outcomes = ReturnType<typeof empty>;

function add(o: Outcomes, e: Experience) {
  o.last = Math.max(o.last, e.at);
  if (!e.replyId && !e.failure) return;
  o.completed++;
  if (!e.failure) o.success++;
  addFeedback(o, e);
}

function addFeedback(o: Outcomes, e: Experience) {
  if (e.feedback) o[e.feedback]++;
  if (e.correction) o.corrected++;
}

function fraction(n: number, d: number) {
  return d ? Math.round(100 * n / d) + '% (' + n + '/' + d + ')' : '未評価';
}

function compare(before: Outcomes, after: Outcomes) {
  const success = (o: Outcomes) => fraction(o.success, o.completed);
  const positive = (o: Outcomes) => fraction(o.up, o.up + o.down);
  const corrected = (o: Outcomes) => fraction(o.corrected, o.completed);
  const small = Math.min(before.completed, after.completed) < 5 ? '（参考値・片方または両方が5件未満）' : '';
  return '応答成功率 ' + success(before) + ' → ' + success(after) +
    '・好評率 ' + positive(before) + ' → ' + positive(after) +
    '・訂正率 ' + corrected(before) + ' → ' + corrected(after) + small;
}

export function skillImpact(skill: Skill, events: Experience[]) {
  if (!skill.adopted) return '採用時点の記録なし';
  const before = empty(), after = empty(), held = empty(), solo = empty();
  for (const e of events) {
    if (e.at >= skill.adopted && e.withheld === skill.source) add(held, e);
    if (e.at >= skill.adopted && e.used?.length === 1 && e.used[0] === skill.source) add(solo, e);
    if (e.used?.includes(skill.source)) add(after, e);
    else if (e.at <= skill.adopted && recall([skill], e.question).length) add(before, e);
  }
  if (held.completed && solo.completed) return '同じ手順の不使用 → 単独使用　' + compare(held, solo);
  if (!after.completed) return '採用後の結果を収集中';
  return '採用前後　' + compare(before, after);
}

// Rebuild from retained events so /forget, expiry and reaction removals also
// affect the comparison. Never publish identifiers, paths or message text.
export function chatCounts() {
  return { requests: 0, replies: 0, corrected: 0, failures: 0, up: 0, down: 0, uncertain: 0,
    repeated: 0, used: 0, held: 0, rated: 0, positive: 0, predicted: 0 };
}
export type Counts = ReturnType<typeof chatCounts>;

export class WorkspaceImpact {
  readonly questions = new OpenQuestions();
  readonly conversations = new Map<number, Counts>();
  private readonly formatter: Intl.DateTimeFormat;
  constructor(zone = 'Asia/Tokyo') {
    this.formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zone });
  }

  readonly recent = empty();
  private readonly results = new Map<string, Outcomes>();
  // Deployment decisions must not count an outage or a different tool's failure.
  private readonly related = new Map<string, Outcomes & { replies: number }>();

  private recordOutcome(key: string, event: Experience, status: 'passed' | 'failed', includeReply: boolean) {
    const outcome = this.related.get(key) ?? { ...empty(), replies: 0 };
    outcome.last = Math.max(outcome.last, event.at);
    outcome.completed++;
    if (status === 'passed') outcome.success++;
    // A completed function call remains observable even if Discord never
    // delivers a reply reference. Only attributable answers can be corrected.
    if (includeReply && event.replyId) {
      outcome.replies++;
      addFeedback(outcome, event);
    }
    this.related.set(key, outcome);
  }

  observe(events: Experience[]) {
    const topics = new Set<string>();
    for (const event of events) {
      const date = Number(this.formatter.format(event.at).replaceAll('-', ''));
      const row = this.conversations.get(date) ?? chatCounts();
      this.conversations.set(date, row);
      row.requests++;
      const key = event.question.normalize('NFKC').toLowerCase().replace(/\s+/g,'');
      const repeated = topics.has(key);
      if (repeated) row.repeated++;
      topics.add(key);
      if (event.failure) row.failures++;
      if (event.replyId) row.replies++;
      if (event.correction) row.corrected++;
      if (event.feedback) row[event.feedback]++;
      if (event.used?.length) row.used++;
      if (event.withheld) row.held++;
      const uncertain = /確認できません|分かりません|わかりません|未確認|不明です|自信がありません|not sure|cannot verify/i.test(event.answer ?? '');
      if (uncertain) row.uncertain++;
      this.questions.observe(event, repeated, uncertain);
      if (event.forecast !== undefined && event.feedback && event.used?.length === 1) {
        row.rated++;
        row.predicted += event.forecast;
        if (event.feedback === 'up') row.positive++;
      }
      if (event.at >= Date.now() - 7 * 86_400_000) add(this.recent, event);
      if (!event.revision) continue;
      const result = this.results.get(event.revision) ?? empty();
      add(result, event);
      this.results.set(event.revision, result);
      if (event.failure === 'provider') continue;
      // Some providers return a tool error as a normal result. The function's
      // own execution record still rules out attributing that reply elsewhere.
      const functions = Object.entries(event.functions ?? {});
      const toolFailed = event.failure === 'tool' || functions.some(([, status]) => status === 'failed');
      if (!toolFailed && event.replyId) this.recordOutcome(event.revision, event, 'passed', true);
      for (const [id, status] of functions) {
        this.recordOutcome(event.revision + '/' + id, event, status, !toolFailed || status === 'failed');
      }
    }
  }

  comparison(parent: string, deployed: string, file?: string) {
    const key = (revision: string) => file ? revision + '/' + file : revision;
    const old = this.related.get(key(parent)), next = this.related.get(key(deployed));
    return { old, next, samples: Math.min(old?.completed ?? 0, next?.completed ?? 0) };
  }

  regression(parent: string, deployed: string, minimum: number, drop: number, file?: string) {
    const { old, next, samples } = this.comparison(parent, deployed, file);
    if (!old || !next || samples < minimum) return false;
    const worse = (a: number, b: number, n: number, m: number) =>
      Math.min(n, m) >= minimum && b / m - a / n >= drop - 1e-9 && b >= 4;
    return worse(old.completed - old.success, next.completed - next.success, old.completed, next.completed) ||
      worse(old.corrected, next.corrected, old.replies, next.replies) ||
      worse(old.down, next.down, old.down + old.up, next.down + next.up);
  }

  effect(parent: string, deployed: string) {
    const before = this.results.get(parent), after = this.results.get(deployed);
    return before?.completed && after?.completed ? compare(before,after) : '比較できる採用前後の記録が不足しています。';
  }

  report(current?: string) {
    if (!current) return '';
    const after = this.results.get(current);
    const prior = [...this.results].filter(([rev]) => rev !== current).map(([, o]) => o)
      .sort((a, b) => b.last - a.last)[0];
    if (!prior?.completed || !after?.completed) return 'ワークスペースの採用前後の結果を収集中';
    return 'ワークスペースの前の版 → 現在の版　' + compare(prior, after);
  }
}

// Each consumer acknowledges only its own snapshot. Pending signals expire
// with their event, including on /forget. Late feedback survives an ack.
const consumers = ['source', 'issues'] as const;
export type Consumer = typeof consumers[number];
const keys = ['requests', 'failures', 'corrections', 'down'] as const;
export function counters(): Evidence {
  return { requests: 0, failures: 0, corrections: 0, down: 0 };
}

export function addEvidence(to: Evidence, from: Evidence) {
  for (const k of keys) to[k] += from[k];
}

function pruneDelivery(event: Experience, kind: Consumer) {
  const pending = event.pendingDelivery?.[kind];
  if (pending && keys.every(k => !pending[k])) delete event.pendingDelivery![kind];
  if (event.pendingDelivery && !Object.keys(event.pendingDelivery).length) delete event.pendingDelivery;
}

// A rating counts once per answer. Reinstating it may resume only consumers
// that never completed their work, even after a restart.
export function syncPendingRating(event: Experience) {
  if (event.feedback === 'down') {
    if (!event.counted?.suspendedDown) return false;
    for (const kind of consumers) {
      if (!event.counted.suspendedDown.includes(kind)) continue;
      event.pendingDelivery ??= {};
      (event.pendingDelivery[kind] ??= counters()).down = 1;
    }
    delete event.counted.suspendedDown;
    return true;
  }
  if (!event.pendingDelivery) return false;
  let changed = false;
  for (const kind of consumers) {
    const pending = event.pendingDelivery?.[kind];
    if (!pending?.down) continue;
    const counted = event.counted ??= {};
    counted.down = true;
    (counted.suspendedDown ??= []).push(kind);
    pending.down = 0;
    pruneDelivery(event, kind);
    changed = true;
  }
  return changed;
}

type Update = (apply: (current: Experience[]) => boolean) => void;
type Receipt = { batch: Map<string, Evidence>; update: Update };

export class Deliveries {
  readonly totals = { source: counters(), issues: counters() };
  private readonly receipts: Record<Consumer, Receipt[]> = { source: [], issues: [] };
  constructor(readonly enabled: Consumer[]) {}

  collect(events: Experience[]) {
    const metrics = counters();
    for (const event of events) {
      const fresh = collectNew([event]);
      addEvidence(metrics, fresh);
      for (const kind of this.enabled) {
        if (keys.some(k => fresh[k])) {
          event.pendingDelivery ??= {};
          addEvidence(event.pendingDelivery[kind] ??= counters(), fresh);
        }
      }
    }
    return metrics;
  }

  register(events: Experience[], update: Update) {
    for (const kind of this.enabled) {
      const batch = new Map<string, Evidence>();
      for (const event of events) {
        const pending = event.pendingDelivery?.[kind];
        if (!pending) continue;
        batch.set(event.id, { ...pending });
        addEvidence(this.totals[kind], pending);
      }
      if (batch.size) this.receipts[kind].push({ batch, update });
    }
  }

  // Another reflection or consumer may have taken minutes. Only dispatch
  // still-pending evidence, and leave signals added later for the next run.
  prepare(kind: Consumer) {
    const totals = counters();
    for (const receipt of this.receipts[kind]) {
      const batch = new Map<string, Evidence>();
      receipt.update(current => {
        for (const event of current) {
          const sent = receipt.batch.get(event.id);
          const left = event.pendingDelivery?.[kind];
          if (!sent || !left) continue;
          for (const k of keys) sent[k] = Math.min(sent[k], left[k]);
          if (keys.some(k => sent[k])) batch.set(event.id, sent);
          addEvidence(totals, sent);
        }
        return false;
      });
      receipt.batch = batch;
    }
    this.totals[kind] = totals;
    return totals;
  }

  acknowledge(kind: Consumer) {
    for (const { batch, update } of this.receipts[kind].splice(0)) {
      if (!batch.size) continue;
      update(current => {
        let changed = false;
        for (const event of current) {
          const sent = batch.get(event.id);
          if (!sent) continue;
          // If the user withdrew a rating during this successful call, a
          // later re-addition must not send it to this consumer again.
          const suspended = event.counted?.suspendedDown;
          if (sent.down && suspended?.includes(kind)) {
            suspended.splice(suspended.indexOf(kind), 1);
            if (!suspended.length) delete event.counted!.suspendedDown;
            changed = true;
          }
          const left = event.pendingDelivery?.[kind];
          if (!left) continue;
          for (const k of keys) left[k] = Math.max(0, left[k] - sent[k]);
          pruneDelivery(event, kind);
          changed = true;
        }
        return changed;
      });
    }
  }
}
