import { chatSettings, readConversation } from '../../core/customization.js';
import { OperatorError, type Ask, type Choice, type ConsoleIO } from '../dialog.js';
import type { Paths } from '../files.js';
import type { Questions } from './fields.js';

export const languages = [
  ['auto', '相手の言語に合わせる'], ['ja', '日本語'], ['en', '英語'], ['zh', '中国語'], ['ko', '韓国語'],
] as const;
export const styles = ['簡潔', '箇条書き', '結論を先に', '詳しく説明'];
export type ChatConfig = ReturnType<typeof chatSettings.parse>;

export function readChatDraft(p: Paths, editing: boolean, print: ConsoleIO['print']) {
  const chat = readConversation(editing ? p.work : p.template);
  const repairs: string[] = [];
  for (const { file, kind, detail } of chat.issues) {
    const message = file + '　' + detail;
    if (!editing) throw new OperatorError('テンプレートを確認してください。' + message);
    if (file === 'AGENTS.md' || file === 'prompts/chat.md') {
      print('⚠️ ' + message + '。このファイルは変更しません。');
    } else {
      if (kind === 'unsafe') throw new OperatorError(message);
      print('⚠️ ' + message + '。保存時に修復し、既存の原本はワークスペース外に退避します。');
      repairs.push(file);
    }
  }
  const fallback = repairs.length ? readConversation(p.template) : chat;
  if (!fallback.config || fallback.personality === undefined) throw new OperatorError('会話設定のテンプレートを確認してください。');
  const values = chat.decoded && typeof chat.decoded === 'object' ? chat.decoded as Record<string, unknown> : {};
  const config = chat.config ?? {
    language: chatSettings.shape.language.safeParse(values.language).data ?? fallback.config.language,
    replyStyle: chatSettings.shape.replyStyle.safeParse(values.replyStyle).data ?? fallback.config.replyStyle,
    clarification: chatSettings.shape.clarification.safeParse(values.clarification).data ?? fallback.config.clarification,
  };
  return { config, personality: chat.personality ?? fallback.personality, repairs };
}

export async function configurePersonality({ ask, print }: Questions, oldPersonality: string, template?: string) {
  print('性格や回答形式には公開できる内容だけを入力してください。');
  const personalities: Choice[] = [['', template === undefined ? '親しみやすい（既定）' : '現在の設定を維持']];
  if (template && template !== oldPersonality) personalities.push([template, '初期設定に戻す（親しみやすい口調）']);
  const personality = await ask('性格と話し方', {
    choices: [
      ...personalities,
      ['丁寧で落ち着いた口調で、わかりやすく話します。', '丁寧で落ち着いた口調'],
      ['明るく元気な口調で、気軽に話しかけます。', '明るく元気な口調'],
      ['冷静で簡潔な口調で、要点を伝えます。', '冷静で簡潔な口調'],
    ],
    custom: true, check: v => v === template || v.length <= 2000,
  });
  if (!personality) return oldPersonality;
  return personality === template ? template : personality + '\n';
}

export async function configureClarification(ask: Ask, config: ChatConfig) {
  const mode = await ask('不明点への対応', {
    choices: [['auto', 'AI に任せる'], ['ask', '先に質問して確認する'], ['suggest', '軽微な不明点は仮定して回答する']],
    initial: config.clarification ?? 'auto',
  });
  if (mode === 'auto') delete config.clarification;
  else config.clarification = mode === 'ask' ? 'ask' : 'suggest';
}
