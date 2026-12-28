import { z } from 'zod';
import { type Client, TextChannel, ThreadChannel, type Message } from 'discord.js';

const AskUserOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  preview: z.string().optional(),
});

const AskUserQuestionSchema = z.object({
  header: z.string().min(1).max(50).default('質問'),
  question: z.string().min(1),
  options: z.array(AskUserOptionSchema).min(2).max(10).optional(),
  multiSelect: z.boolean().default(false),
  allowFreeform: z.boolean().optional(),
});

const AskUserSchema = z.object({
  channelId: z.string(),
  questions: z.array(AskUserQuestionSchema).min(1).max(4),
});

const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const USER_RESPONSE_TIMEOUT_MS = Number(process.env.USER_RESPONSE_TIMEOUT_MS) || 300_000;

export class Questions {
  constructor(private readonly discord: Client) {}

  async askUser(args: unknown) {
    const parsed = AskUserSchema.parse(args);
    const channel = await this.discord.channels.fetch(parsed.channelId);
    if (!(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }

    const responses = [];
    for (const question of parsed.questions) {
      responses.push(await this.askQuestion(channel, question));
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ responses }, null, 2) }],
    };
  }

  private async askQuestion(
    channel: TextChannel | ThreadChannel,
    question: z.infer<typeof AskUserQuestionSchema>,
  ): Promise<Record<string, unknown>> {
    const botId = this.discord.user?.id;
    const options = question.options ?? [];
    const hasChoices = options.length > 0;
    const canFreeform = question.allowFreeform ?? true;

    let prompt = `❓ **${question.header}**\n${question.question}`;
    if (hasChoices) {
      prompt += '\n\n' + options.map((option, index) => {
        const marker = NUMBER_EMOJIS[index] ?? `${index + 1}.`;
        const description = option.description ? ` - ${option.description}` : '';
        return `${marker} ${option.label}${description}`;
      }).join('\n');
    }

    if (question.multiSelect) {
      prompt += '\n\n💬 複数選択する場合は番号やラベルをカンマ区切りで送信してください';
    } else if (hasChoices && canFreeform) {
      prompt += '\n\n💬 リアクションで選択、またはメッセージで自由回答';
    }

    const promptMessage = await channel.send(prompt);

    return new Promise<Record<string, unknown>>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const reactionCollector = (hasChoices && !question.multiSelect)
        ? promptMessage.createReactionCollector({
            filter: (reaction, user) => {
              if (user.id === botId) return false;
              const idx = this.getChoiceIndexFromReaction(reaction);
              return idx >= 0 && idx < options.length;
            },
            max: 1,
            time: USER_RESPONSE_TIMEOUT_MS,
          })
        : null;

      const messageCollector = channel.createMessageCollector({
        filter: (m: Message) => m.author.id !== botId,
        max: 1,
        time: USER_RESPONSE_TIMEOUT_MS,
      });

      const finalize = (summary: string, payload: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          reactionCollector?.stop('settled');
          messageCollector.stop('settled');
          void promptMessage.reactions.removeAll().catch(() => {});
          void promptMessage.edit(`${prompt}\n\n**→ ${summary}**`).catch(() => {});
        } catch (err) {
          void err;
        }
        resolve({
          header: question.header,
          question: question.question,
          ...payload,
        });
      };

      timer = setTimeout(() => {
        finalize('⏰ タイムアウト', {
          answer: '',
          answers: [],
          wasFreeform: true,
          timedOut: true,
        });
      }, USER_RESPONSE_TIMEOUT_MS);

      reactionCollector?.on('collect', (reaction) => {
        const index = this.getChoiceIndexFromReaction(reaction);
        const answer = index >= 0 && index < options.length ? options[index].label : '';
        finalize(answer || '未選択', {
          answer,
          answers: answer ? [answer] : [],
          wasFreeform: false,
        });
      });

      messageCollector.on('collect', (collected) => {
        const rawAnswer = collected.content ?? '';

        if (question.multiSelect) {
          const answers = this.parseMultiSelectAnswer(rawAnswer, options.map(option => option.label));
          finalize(`💬 ${answers.join(', ').slice(0, 120) || rawAnswer.slice(0, 120)}`, {
            answer: rawAnswer,
            answers,
            wasFreeform: answers.length === 0,
          });
          return;
        }

        const choiceIndex = hasChoices ? this.getChoiceIndexFromMessage(rawAnswer) : -1;
        const answer = choiceIndex >= 0 && choiceIndex < options.length ? options[choiceIndex].label : rawAnswer;
        finalize(`💬 ${answer.slice(0, 120)}`, {
          answer,
          answers: answer ? [answer] : [],
          wasFreeform: choiceIndex < 0,
        });
      });

      if (hasChoices && !question.multiSelect) {
        void (async () => {
          for (let index = 0; index < Math.min(options.length, NUMBER_EMOJIS.length); index++) {
            if (settled) break;
            await promptMessage.react(NUMBER_EMOJIS[index]).catch(() => {});
          }
        })();
      }
    });
  }

  private getChoiceIndexFromReaction(reaction: { emoji: { name?: string | null; toString(): string } }): number {
    const candidates = [reaction.emoji.name ?? '', reaction.emoji.toString?.() ?? '']
      .map(value => value.replace(/\uFE0F|\u20E3/g, ''))
      .filter(Boolean);

    for (const candidate of candidates) {
      if (candidate === '🔟') return 9;
      if (/^[1-9]$/.test(candidate)) return Number(candidate) - 1;
    }

    return -1;
  }

  private getChoiceIndexFromMessage(value: string): number {
    const normalized = value.trim().replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));
    if (normalized === '10') return 9;
    if (/^[1-9]$/.test(normalized)) return Number(normalized) - 1;
    return -1;
  }

  private parseMultiSelectAnswer(value: string, labels: string[]): string[] {
    const parts = value.split(/[\n,、，]+/).map(part => part.trim()).filter(Boolean);
    const selected = new Set<string>();

    for (const part of parts) {
      const choiceIndex = this.getChoiceIndexFromMessage(part);
      if (choiceIndex >= 0 && choiceIndex < labels.length) {
        selected.add(labels[choiceIndex]);
        continue;
      }

      const matched = labels.find(label => label.toLowerCase() === part.toLowerCase());
      if (matched) {
        selected.add(matched);
      }
    }

    return [...selected];
  }
}
