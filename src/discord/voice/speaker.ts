import type { VoiceChannel } from 'discord.js';
import { logger } from '../../core/logger.js';

export function present(channel: VoiceChannel, userId: string) {
  const state = channel.guild.voiceStates.cache.get(userId);
  return state?.channelId === channel.id && state.member?.user.bot === false;
}

// A fresh enrollment has a fresh lifetime, even when the same user rejoins.
export class Speaker {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  status = 'まだ音声が届いていません。';

  constructor(
    readonly userId: string,
    private readonly channel: VoiceChannel,
    private readonly reported: Set<string>,
  ) {}

  get active() {
    return !this.signal.aborted && present(this.channel, this.userId);
  }

  leave() {
    this.controller.abort();
  }

  // Record only the first occurrence of each fixed diagnostic per call.
  report(status: string) {
    this.status = status;
    if (this.reported.has(status)) return;
    this.reported.add(status);
    logger.log('[Voice] ' + status);
  }
}
