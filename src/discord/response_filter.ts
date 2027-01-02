import type { Message } from 'discord.js';
import { z } from 'zod';
import { responseMode } from '../core/config.js';
import { logger } from '../core/logger.js';
import { readState, writeState } from '../core/state_file.js';

export type ResponseMode = z.infer<typeof responseMode>;

function cleanKeywords(values: string[]) {
  return values.map(k => k.trim().toLowerCase()).filter(Boolean);
}

const channelOverride = z.object({
  mode: responseMode,
  keywords: z.array(z.string()).transform(cleanKeywords).optional(),
});
type ChannelOverride = z.infer<typeof channelOverride>;

function loadOverrides(dir: string) {
  const raw = readState(dir, 'watch.json');
  const overrides: Record<string, ChannelOverride> = {};
  // Retain unrecognized entries verbatim until that channel is explicitly edited.
  const entries = z.record(z.string(), z.unknown()).parse(raw === undefined ? {} : raw);
  for (const [id, value] of Object.entries(entries)) {
    const entry = channelOverride.safeParse(value);
    if (entry.success) overrides[id] = entry.data;
  }
  if (Object.keys(overrides).length !== Object.keys(entries).length) {
    logger.warn('[FILTER] watch.json の設定が不正なチャンネルでは自動応答を停止しました。');
  }
  return { entries, overrides };
}

export class ResponseFilter {
  private readonly defaultMode: ResponseMode;
  private readonly keywords: string[];
  private readonly settings?: ReturnType<typeof loadOverrides>;

  constructor(private readonly configDir: string) {
    this.defaultMode = responseMode.safeParse(process.env.RESPONSE_MODE?.toLowerCase()).data ?? 'mention';
    this.keywords = cleanKeywords((process.env.RESPONSE_KEYWORDS ?? '').split(','));
    try {
      this.settings = loadOverrides(configDir);
    } catch {
      logger.error('[FILTER] watch.json を読み込めないため、自動応答と設定の上書きを停止しました。');
      return;
    }
    logger.log('[FILTER] Default mode: ' + this.defaultMode);
    if (!this.keywords.length && (this.defaultMode === 'keyword' ||
        Object.values(this.settings.overrides).some(o => o.mode === 'keyword' && !o.keywords?.length))) {
      logger.warn('[FILTER] キーワードが空のチャンネルではメンションと返信だけに反応します。');
    }
  }

  getEffectiveMode(channelId: string): ResponseMode {
    if (!this.settings) return 'off';
    if (!Object.hasOwn(this.settings.entries, channelId)) return this.defaultMode;
    return this.getOverride(channelId) ?? 'off';
  }

  getOverride(channelId: string) {
    return this.settings?.overrides[channelId]?.mode;
  }

  getDefaultMode() {
    return this.defaultMode;
  }

  getChannelKeywords(channelId: string) {
    return this.settings?.overrides[channelId]?.keywords?.slice();
  }

  getKeywords() {
    return this.keywords.slice();
  }

  getEffectiveKeywords(channelId: string): string[] {
    const words = this.getChannelKeywords(channelId);
    return words?.length ? words : this.getKeywords();
  }

  // Both command forms use the same reset and omitted-keyword semantics.
  update(channelId: string, mode: string, keywords?: string | null) {
    if (mode === 'reset') return this.clearOverride(channelId);
    this.setOverride(channelId, responseMode.parse(mode), keywords?.split(','));
    return true;
  }

  setOverride(channelId: string, mode: ResponseMode, keywords?: string[]) {
    const requested = mode === 'keyword' && keywords ? cleanKeywords(keywords) : undefined;
    const words = requested?.length ? requested : this.getChannelKeywords(channelId);
    this.commit(channelId, words?.length ? { mode, keywords: words } : { mode });
  }

  clearOverride(channelId: string) {
    return this.commit(channelId, undefined);
  }

  private commit(channelId: string, value: ChannelOverride | undefined) {
    if (!this.settings) throw new Error('Cannot overwrite unreadable watch settings');
    const next = { ...this.settings.entries };
    if (value) next[channelId] = value;
    else {
      if (!Object.hasOwn(next, channelId)) return false;
      delete next[channelId];
    }
    writeState(this.configDir, 'watch.json', next);
    this.settings.entries = next;
    if (value) this.settings.overrides[channelId] = value;
    else delete this.settings.overrides[channelId];
    return true;
  }

  shouldRespond(message: Message, botUserId: string, inCall = false): boolean {
    const mode = this.getEffectiveMode(message.channel.id);
    if (mode === 'off') return false;
    if (mode === 'all') return true;
    // Participants can type instead of speaking. An explicit /watch still wins.
    if (inCall && mode === 'mention' && !this.getOverride(message.channel.id)) return true;

    // Mention or reply-to-bot always passes.
    const mentioned = botUserId
      ? (message.mentions.users.has(botUserId) || message.mentions.repliedUser?.id === botUserId)
      : false;
    if (mentioned) return true;

    if (mode === 'mention') return false;

    // keyword mode: case-insensitive substring match against configured keywords.
    const content = (message.content || '').toLowerCase();
    if (!content) return false;
    return this.getEffectiveKeywords(message.channel.id).some(k => content.includes(k));
  }
}
