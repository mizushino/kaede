import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, type Client, type Message, MessageType } from 'discord.js';
import { isChatChannel } from './channel.js';
import { messageLimit } from './pages.js';
import { irodoriTranscript } from './voice/irodori.js';
import { isAdmin } from '../security/admin.js';
import { queueSpeech } from '../core/messages.js';
import { userResponseTimeout } from '../core/config.js';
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
type Target = Pick<ActiveRequest, 'channelId' | 'requesterId' | 'signal' | 'questionAsked' | 'toolStarted' | 'kind' | 'voice'>;
type Controls = { mode?: 'approval' | 'confirm'; timeoutMs?: number; pause?: () => () => void };

function canApprove(userId: string) {
  return !process.env.BOT_ADMIN_IDS?.trim() || isAdmin(userId);
}

// Route replies synchronously before the ordinary message handler. An async
// message collector would race that handler and deliver the same answer twice.
type PendingQuestion = {
  channelId: string;
  requesterId?: string;
  accept(text: string): boolean;
};
const pending = new Map<string, PendingQuestion>();
const spoken = new Map<AbortSignal, PendingQuestion & { since: number }>();

export function awaitingVoiceAnswer(signal: AbortSignal) {
  return spoken.has(signal);
}

// Only the original participant in the same call may answer a spoken question.
// Approval prompts never install a voice handler.
export function consumeVoiceAnswer(channelId: string, userId: string, signal: AbortSignal, startedAt: number, input: string | Message) {
  const match = spoken.get(signal);
  if (signal.aborted || !match || match.channelId !== channelId || match.requesterId !== userId || startedAt < match.since) return false;
  if (typeof input !== 'string') return isPlainAnswer(input) && match.accept(input.content);
  return match.accept(input.replace(/[。！？]+$/u, '').trim() || input);
}

// Leave forwards, commands and messages addressed to others on the normal route.
function isPlainAnswer(message: Message) {
  return message.type === MessageType.Default && !message.reference && !message.attachments.size &&
    !!message.content.trim() && !/^!watch\b/i.test(message.content.trim()) && !message.mentions?.users.size;
}

export function consumeQuestionReply(message: Message): boolean {
  if (!pending.size) return false;
  const human = !message.author.bot && !message.webhookId && !message.system;
  if (message.type === MessageType.Reply) {
    const id = message.reference?.messageId;
    const question = id && pending.get(id);
    if (!question || message.channelId !== question.channelId) return false;
    if (human && message.content.trim() && question.requesterId === message.author.id) question.accept(message.content);
    return true;
  }

  if (!human || !isPlainAnswer(message)) return false;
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

function timeoutMs(controls: Controls) {
  return controls.timeoutMs ?? userResponseTimeout();
}

const statusLines = {
  cancelled: '\n\n**→ 取り消しました**',
  timedOut: '\n\n**→ ⏰ タイムアウト**',
  approved: '\n\n**→ ✅ 許可されました**',
  denied: '\n\n**→ ❌ 拒否されました**',
  answered: '\n\n**→ 回答済み**',
};
const statusSpace = Math.max(...Object.values(statusLines).map(line => line.length));

// Page only the controls. The full numbered list stays in the message or
// attachment, and each button identifies the same choice across page changes.
function approvalButtons(count: number, start: number) {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  const end = Math.min(start + numbers.length, count);
  for (let i = start; i < end; i++) {
    if ((i - start) % 5 === 0) rows.push(new ActionRowBuilder<ButtonBuilder>());
    rows.at(-1)!.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Primary)
      .setCustomId('choice:' + i).setLabel(String(i + 1)));
  }
  const navigation = new ActionRowBuilder<ButtonBuilder>();
  if (start) navigation.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary)
    .setCustomId('page:' + (start - numbers.length)).setLabel('前へ'));
  if (end < count) navigation.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary)
    .setCustomId('page:' + end).setLabel('次へ'));
  return [...rows, navigation];
}

function questionPrompt(question: Question, mode: Controls['mode'], multiple: boolean, paged: boolean) {
  const confirm = mode === 'confirm';
  const lines = [`❓ **${question.header ?? '質問'}**\n${question.question}`];
  for (const [i, option] of (question.options ?? []).entries()) {
    const number = !paged && numbers[i] ? numbers[i] : (i + 1) + '.';
    lines.push(`${number} ${option.label}${option.description ? ' - ' + option.description : ''}`);
  }
  const body = confirm ? question.question : lines.join('\n');
  const hint = confirm ? ''
    : paged ? '\n承認する方は下の番号ボタンで選択してください。「前へ」「次へ」で番号を切り替えられます。'
    : mode === 'approval' ? '\n承認する方はリアクションで選択してください。'
    : multiple ? '\n質問が複数あるため、答えたい質問に直接返信してください。'
    : question.multiSelect ? '\n番号やラベルをカンマで区切って、このまま送ってください。'
    : question.options?.length ? '\nリアクションで選ぶか、番号やラベルをそのまま送ってください。'
    : '\n依頼した方はここにそのまま回答を送れます。';

  // Keep a single reply/reaction target. The final status replaces the hint.
  if (body.length + Math.max(hint.length, statusSpace) <= messageLimit) return { body, hint };
  return {
    body: mode ? '承認の前に添付の全文を確認してください。' : '❓ 質問の全文は添付ファイルにあります。',
    hint: confirm ? '\n✅ で許可、❌ で拒否します。' : hint,
    files: [{ name: 'question.txt', attachment: Buffer.from(body) }],
  };
}

function askSpokenQuestion(target: Target, voice: NonNullable<Target['voice']>, question: Question, controls: Controls) {
  const signal = target.signal ? AbortSignal.any([target.signal, voice.signal]) : voice.signal;
  signal.throwIfAborted();
  // A participant has no message ID to distinguish simultaneous spoken questions.
  if (spoken.has(voice.signal)) throw new Error('Already waiting for a spoken answer');
  target.toolStarted = true;
  target.questionAsked = true;
  return new Promise<Answer>(resolve => {
    const resume = controls.pause?.();
    let cancelPrompt: (() => void) | undefined;
    const cancel = () => finish({ answer: '', answers: [], wasFreeform: true, cancelled: true });
    const timer = setTimeout(() => finish({ answer: '', answers: [], wasFreeform: true, timedOut: true }), timeoutMs(controls));
    const current = {
      channelId: target.channelId, requesterId: target.requesterId, since: Infinity,
      accept(text: string) {
        const result = parseAnswer(text, question);
        if (!result) return false;
        finish(result);
        return true;
      },
    };
    function finish(result: Answer) {
      if (spoken.get(voice.signal) !== current) return;
      spoken.delete(voice.signal);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      cancelPrompt?.();
      resume?.();
      if (!result.cancelled && !result.timedOut) {
        voice.clarification?.(voice.irodori ? irodoriTranscript(question.question) : question.question, result.answer);
      }
      resolve(result);
    }
    spoken.set(voice.signal, current);
    signal.addEventListener('abort', cancel, { once: true });
    // An answer can arrive while the options are still being read. Ignore
    // speech from before this question, including its time in the queue.
    const prompt = [question.question, ...(question.options ?? []).map(o => o.label)].join(' ');
    const started = () => { if (current.since === Infinity) current.since = performance.now(); };
    try {
      const playback = queueSpeech(voice, prompt, 'prompt', started);
      if (playback.status !== 'queued') return cancel();
      cancelPrompt = playback.cancel;
      void playback.finished.then(played => {
        if (played) started();
        else cancel();
      }, cancel);
    } catch { cancel(); }
  });
}

export async function askDiscordQuestion(client: Client, target: Target, question: Question, controls: Controls = {}): Promise<Answer> {
  const { channelId, requesterId, signal } = target;
  const confirm = controls.mode === 'confirm';
  const approval = confirm || controls.mode === 'approval';
  signal?.throwIfAborted();
  if (!approval && !requesterId) throw new Error('A Discord question requires an active requester');
  const options = question.options ?? [];
  if (!confirm && !options.length && (approval || question.allowFreeform === false)) throw new Error('Missing question choices');
  if (!approval && (target.kind === 'voice' || target.voice)) {
    if (!target.voice) throw new Error('No active voice call');
    return askSpokenQuestion(target, target.voice, question, controls);
  }
  const channel = await client.channels.fetch(channelId);
  signal?.throwIfAborted();
  if (!isChatChannel(channel)) throw new Error('Channel not found');

  const paged = controls.mode === 'approval' && options.length > numbers.length;
  const reactions = confirm ? ['✅', '❌'] : paged || (!approval && question.multiSelect) ? [] : numbers.slice(0, options.length);
  const indexOf = (emoji: string | null) => reactions.findIndex(item => emojiKey(item) === emojiKey(emoji ?? ''));
  const multiple = Array.from(pending.values()).some(q => q.channelId === channelId && q.requesterId === requesterId);
  const { body, hint, files } = questionPrompt(question, controls.mode, multiple, paged);
  target.toolStarted = true;
  const message = await channel.send({
    content: body + hint, files, allowedMentions: { parse: [] },
    ...(paged && { components: approvalButtons(options.length, 0) }),
  });
  if (!approval) target.questionAsked = true;

  return new Promise<Answer>(resolve => {
    // Even a free-text question needs Discord's message/channel deletion events.
    // With no reaction choices the filter cannot accept an emoji.
    const collector = !paged ? message.createReactionCollector({
      filter: (reaction, user) => user.bot === false && (approval ? canApprove(user.id) : user.id === requesterId)
        && !reaction.emoji.id && indexOf(reaction.emoji.name) >= 0,
      max: 1,
    }) : undefined;
    const buttons = paged ? message.createMessageComponentCollector({
      componentType: ComponentType.Button,
      filter: button => !button.user.bot && canApprove(button.user.id),
    }) : undefined;
    let changingPage: Promise<unknown> | undefined;
    const resume = controls.pause?.();
    let cancelNotice: (() => void) | undefined;
    const cancel = () => finish({ answer: '', answers: [], wasFreeform: true, cancelled: true });
    const timer = setTimeout(() => finish({ answer: '', answers: [], wasFreeform: true, timedOut: true }), timeoutMs(controls));

    function finish(result: Answer, deleted = false) {
      if (!pending.delete(message.id)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      cancelNotice?.();
      resume?.();
      collector?.stop();
      buttons?.stop();
      if (deleted) return resolve(result);
      if (reactions.length) void message.reactions.removeAll().catch(() => {});
      const status = result.cancelled ? 'cancelled' : result.timedOut ? 'timedOut'
        : confirm ? (result.answer === '✅' ? 'approved' : 'denied') : 'answered';
      const close = () => message.edit({
        content: body + statusLines[status], allowedMentions: { parse: [] }, ...(paged && { components: [] }),
      }).catch(() => {});
      // A late page update must not restore the buttons after cancellation.
      if (changingPage) void changingPage.then(close);
      else void close();
      resolve(result);
    }

    pending.set(message.id, {
      channelId, requesterId: approval ? undefined : requesterId,
      accept(text) {
        if (approval) return false;
        const result = parseAnswer(text, question);
        if (!result) return false;
        finish(result);
        return true;
      },
    });
    const deleted = () => finish({ answer: '', answers: [], wasFreeform: true, cancelled: true }, true);
    // Normal completion removes the pending entry before stopping the collector.
    collector?.once('end', deleted);
    buttons?.once('end', deleted);
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    if (approval && target.voice) {
      const notice = queueSpeech(target.voice, '承認が必要です。通話のチャットを確認してください。', 'prompt');
      if (notice.status === 'queued') cancelNotice = notice.cancel;
    }
    buttons?.on('collect', button => {
      if (!pending.has(message.id)) return;
      const [action, raw] = button.customId.split(':');
      const index = Number(raw);
      if (!Number.isInteger(index) || index < 0 || index >= options.length) return;
      if (action === 'page' && !changingPage && index % numbers.length === 0) {
        changingPage = button.update({ components: approvalButtons(options.length, index) })
          .catch(() => {}).finally(() => { changingPage = undefined; });
        return;
      }
      void button.deferUpdate().catch(() => {});
      if (action === 'choice') {
        const answer = options[index].label;
        finish({ answer, answers: [answer], wasFreeform: false });
      }
    });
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
