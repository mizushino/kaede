import { type Client, type Message, MessageType, TextChannel, ThreadChannel } from 'discord.js';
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
type Target = Pick<ActiveRequest, 'channelId' | 'requesterId' | 'signal' | 'questionAsked' | 'toolStarted'>;
type Controls = { mode?: 'approval' | 'confirm'; timeoutMs?: number; pause?: () => () => void };

function canApprove(userId: string) {
  return !process.env.BOT_ADMIN_IDS?.trim() || isAdmin(userId);
}

// Route replies synchronously before the ordinary message handler. An async
// message collector would race that handler and deliver the same answer twice.
const pending = new Map<string, { channelId: string; accept(message: Message): void }>();

export function consumeQuestionReply(message: Message): boolean {
  const id = message.reference?.messageId;
  const question = id && pending.get(id);
  if (!question || message.channelId !== question.channelId || message.type !== MessageType.Reply) return false;
  if (!message.author.bot && !message.webhookId && !message.system && message.content.trim()) question.accept(message);
  return true;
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
  if (!(channel instanceof TextChannel || channel instanceof ThreadChannel)) throw new Error('Channel not found');

  const options = question.options ?? [];
  const reactions = confirm ? ['✅', '❌'] : question.multiSelect ? [] : numbers.slice(0, options.length);
  const indexOf = (emoji: string | null) => reactions.findIndex(item => emojiKey(item) === emojiKey(emoji ?? ''));
  if (!confirm && !options.length && (approval || question.allowFreeform === false)) throw new Error('Missing question choices');
  const lines = [`❓ **${question.header ?? '質問'}**\n${question.question}`];
  for (const [i, option] of options.entries()) {
    lines.push(`${numbers[i] ?? (i + 1) + '.'} ${option.label}${option.description ? ' - ' + option.description : ''}`);
  }
  if (approval) lines.push('承認する方はリアクションで選択してください。');
  else if (question.multiSelect) lines.push('この質問に返信し、番号やラベルをカンマ区切りで指定してください。');
  else if (reactions.length) lines.push('依頼した方がリアクションで選択するか、この質問に返信してください。');
  else lines.push('依頼した方がこの質問に返信してください。');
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
      resolve(result);
    }

    pending.set(message.id, { channelId, accept(reply) {
      if (approval || reply.author.id !== requesterId) return;
      const result = parseAnswer(reply.content, question);
      if (result) finish(result);
    } });
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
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
