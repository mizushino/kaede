import { type Client, type Message, MessageType } from 'discord.js';
import { isChatChannel } from './channel.js';
import { isAdmin } from '../security/admin.js';
import type { ActiveRequest } from '../core/queue_state.js';

const numbers = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const emojiKey = (name: string) => name.replaceAll('\uFE0F', '');

type Question = {
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
  allowFreeform?: boolean;
};
type Answer = { answer: string; answers: string[]; wasFreeform: boolean; timedOut?: true; cancelled?: true };
type Target = Pick<ActiveRequest, 'channelId' | 'requesterId' | 'signal' | 'questionAsked' | 'toolStarted' | 'voice'>;
type Controls = { mode?: 'approval' | 'confirm'; timeoutMs?: number; pause?: () => () => void };

function canApprove(userId: string) {
  return !process.env.BOT_ADMIN_IDS?.trim() || isAdmin(userId);
}

// Route replies synchronously before the ordinary message handler. An async
// message collector would race that handler and deliver the same answer twice.
type PendingQuestion = {
  channelId: string;
  requesterId?: string;
  voice?: { signal: AbortSignal; since: number };
  accept(text: string): boolean;
};
const pending = new Map<string, PendingQuestion>();

// Only the original participant in the same call may answer a spoken question.
// Approval prompts never install a voice handler.
export function consumeVoiceAnswer(channelId: string, userId: string, signal: AbortSignal, at: number, text: string) {
  if (signal.aborted) return false;
  let match: PendingQuestion | undefined;
  for (const question of pending.values()) {
    if (question.channelId !== channelId || question.requesterId !== userId ||
        question.voice?.signal !== signal || at < question.voice.since) continue;
    if (match) return false;
    match = question;
  }
  return match?.accept(text.replace(/[。！？]+$/u, '').trim() || text) ?? false;
}

export function consumeQuestionReply(message: Message): boolean {
  if (!pending.size) return false;
  const humanText = !message.author.bot && !message.webhookId && !message.system && !!message.content.trim();
  if (message.type === MessageType.Reply) {
    const id = message.reference?.messageId;
    const question = id && pending.get(id);
    if (!question || message.channelId !== question.channelId) return false;
    if (humanText && question.requesterId === message.author.id) question.accept(message.content);
    return true;
  }

  // Leave forwards, commands and messages addressed to others on the normal route.
  if (!humanText || message.type !== MessageType.Default || message.reference || message.attachments.size ||
      /^!watch\b/i.test(message.content.trim()) || message.mentions?.users.size) return false;
  let match: PendingQuestion | undefined;
  for (const question of pending.values()) {
    if (question.channelId !== message.channelId || question.requesterId !== message.author.id) continue;
    if (match) return false; // Multiple questions require an explicit reply.
    match = question;
  }
  return match?.accept(message.content) ?? false;
}

function parseAnswer(text: string, question: Question): Answer | undefined {
  const labels = question.options?.map(option => option.label) ?? [];
  const parts = question.multiSelect ? text.split(/[\n,、，]+/).map(s => s.trim()).filter(Boolean) : [text.trim()];
  const selected = new Set<string>();
  for (const part of parts) {
    const number = part.normalize('NFKC');
    const choice = (/^[1-9]\d*$/.test(number) ? labels[Number(number) - 1] : undefined)
      ?? labels.find(label => label.toLowerCase() === part.toLowerCase());
    if (choice) selected.add(choice);
    else if (question.allowFreeform === false) return;
  }
  const answers = [...selected];
  if (!answers.length && question.allowFreeform === false) return;
  if (question.multiSelect) return { answer: text, answers, wasFreeform: !answers.length };
  const answer = answers[0] ?? text;
  return { answer, answers: [answer], wasFreeform: !answers.length };
}

export async function askDiscordQuestion(client: Client, target: Target, question: Question, controls: Controls = {}): Promise<Answer> {
  const { channelId, requesterId, signal } = target;
  const confirm = controls.mode === 'confirm';
  const approval = confirm || controls.mode === 'approval';
  signal?.throwIfAborted();
  if (!approval && !requesterId) throw new Error('A Discord question requires an active requester');
  const channel = await client.channels.fetch(channelId);
  signal?.throwIfAborted();
  if (!isChatChannel(channel)) throw new Error('Channel not found');

  const options = question.options ?? [];
  const reactions = confirm ? ['✅', '❌'] : question.multiSelect ? [] : numbers.slice(0, options.length);
  const indexOf = (emoji: string | null) => reactions.findIndex(item => emojiKey(item) === emojiKey(emoji ?? ''));
  if (!confirm && !options.length && (approval || question.allowFreeform === false)) throw new Error('Missing question choices');
  const lines = [`❓ **${question.header ?? '質問'}**\n${question.question}`];
  for (const [i, option] of options.entries()) {
    lines.push(`${numbers[i] ?? (i + 1) + '.'} ${option.label}${option.description ? ' - ' + option.description : ''}`);
  }
  if (approval) lines.push('承認する方はリアクションで選択してください。');
  else if (Array.from(pending.values()).some(q => q.channelId === channelId && q.requesterId === requesterId)) {
    lines.push('質問が複数あるため、答えたい質問に直接返信してください。');
  }
  else if (question.multiSelect) lines.push('番号やラベルをカンマで区切って、このまま送ってください。');
  else if (reactions.length) lines.push('リアクションで選ぶか、番号やラベルをそのまま送ってください。');
  else lines.push('依頼した方はここにそのまま回答を送れます。');
  const prompt = confirm ? question.question : lines.join('\n');
  target.toolStarted = true;
  const message = await channel.send({ content: prompt, allowedMentions: { parse: [] } });
  if (!approval) target.questionAsked = true;

  return new Promise<Answer>(resolve => {
    const collector = reactions.length ? message.createReactionCollector({
      filter: (reaction, user) => !user.bot && (approval ? canApprove(user.id) : user.id === requesterId)
        && !reaction.emoji.id && indexOf(reaction.emoji.name) >= 0,
      max: 1,
    }) : undefined;
    const resume = controls.pause?.();
    const cancel = () => finish({ answer: '', answers: [], wasFreeform: true, cancelled: true });
    const timer = setTimeout(() => finish({ answer: '', answers: [], wasFreeform: true, timedOut: true }),
      controls.timeoutMs ?? (Number(process.env.USER_RESPONSE_TIMEOUT_MS) || 300_000));

    function finish(result: Answer) {
      if (!pending.delete(message.id)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resume?.();
      collector?.stop();
      if (collector) void message.reactions.removeAll().catch(() => {});
      const status = result.cancelled ? '取り消しました' : result.timedOut ? '⏰ タイムアウト'
        : confirm ? (result.answer === '✅' ? '✅ 許可されました' : '❌ 拒否されました') : '回答済み';
      void message.edit({ content: prompt + '\n\n**→ ' + status + '**', allowedMentions: { parse: [] } }).catch(() => {});
      if (!approval && !result.cancelled && !result.timedOut && !target.voice?.signal.aborted) {
        target.voice?.clarification?.(question.question, result.answer);
      }
      resolve(result);
    }

    pending.set(message.id, {
      channelId, requesterId: approval ? undefined : requesterId,
      voice: target.voice && !approval ? { signal: target.voice.signal, since: performance.now() } : undefined,
      accept(text) {
        if (approval) return false;
        const result = parseAnswer(text, question);
        if (!result) return false;
        finish(result);
        return true;
      },
    });
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    target.voice?.speak(approval
      ? '承認が必要です。通話のチャットを確認してください。'
      : [question.question, ...options.map(o => o.label)].join(' '));
    collector?.on('collect', reaction => {
      const index = indexOf(reaction.emoji.name);
      const answer = confirm ? reactions[index] : options[index].label;
      finish({ answer, answers: [answer], wasFreeform: false });
    });
    void (async () => {
      for (const emoji of reactions) {
        if (!pending.has(message.id)) break;
        await message.react(emoji).catch(() => {});
      }
    })();
  });
}
