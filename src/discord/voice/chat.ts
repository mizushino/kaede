import { ChannelType, MessageType, type Client, type Guild, type Message, type VoiceChannel, type VoiceState } from 'discord.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { apiVoice, localVoiceName } from '../../core/config.js';
import type { IncomingMessage, VoiceDraft, VoiceTurn } from '../../core/messages.js';
import { logger } from '../../core/logger.js';
import { awaitingVoiceAnswer, consumeVoiceAnswer } from '../questions.js';
import { GuildOverrides } from '../guild_overrides.js';
import { PlaybackQueue } from './playback_queue.js';
import { RecognitionQueue } from './recognition_queue.js';
import { present, Speaker } from './speaker.js';
import { createSpeech, type Speech } from './speech.js';
import { connectVoice, type VoiceInput, type VoiceTransport } from './transport.js';

type VoiceMessage = IncomingMessage & { kind: 'voice'; requesterId: string; voice: VoiceTurn };
type Conversation = (message: VoiceMessage, guildId: string, attachments?: Message['attachments']) => Promise<void>;
const inputStatus: Record<VoiceInput, string> = {
  source: 'Discord から話者情報が届きました。音声の受信待ちです。',
  packet: '音声パケットを受信しました。',
  decoded: '音声を受信中です。',
  singleChannel: '左右の音の打ち消しを検出し、片側の音声を使っています。',
  unreadable: '音声パケットを読み取れませんでした。',
  silent: '左右のチャンネルとも、音声を変換した結果がほぼ無音でした。',
  padding: 'Discord の無音フレームだけが届いています。',
  quiet: '音声が小さいか短すぎました。もう少し長く話してみてください。',
};
interface Room {
  channel: VoiceChannel;
  speakers: Map<string, Speaker>;
  optedOut: Set<string>;
  announcing: boolean;
  transport?: VoiceTransport;
  connected: boolean;
  idle: NodeJS.Timeout;
  recognition: RecognitionQueue;
  playback: PlaybackQueue;
  pending: number;
  reported: Set<string>;
  problem?: string;
}

const volumePercent = z.int().min(1).max(100);

function voiceLabel(name: string) {
  return `\`${name.replaceAll('`', '｀').replaceAll('@', '＠')}\``;
}

function voiceList(names: readonly string[]) {
  let list = '';
  for (const [index, name] of names.entries()) {
    const label = voiceLabel(name);
    if (list.length + label.length > 1000) return list + ` ほか ${names.length - index} 件（/voice set で検索）`;
    list += (list ? '、' : '') + label;
  }
  return list || 'なし';
}

const joined = '🎙️ **通話に参加しました**';
const listening = '**この通話では音声認識が有効です。** 途中参加者も含め、Bot と以前の停止設定が残っている人を除く全員が対象です。'
  + '\n自分の声を送信したくない場合はマイクをミュートするか、通話から退出してください。認識状態は `/voice status` で確認できます。'
  + '\n管理者は `/voice leave` でこのサーバーの通話から Bot を退出させられます。'
  + '\n読み上げ中も発話を文字にして AI に送ります。この通話のチャットへの投稿も、既定ではメンションなしで AI に送ります。返事は音声のみです。操作の承認はチャットで行います。'
  + '\n停止後も履歴は残ります。GROWTH が有効なら発話・投稿と返事を保存して学習に使い、設定により学習用 AI にも送ります。自分の履歴は `/voice history` で確認できます。';

export class VoiceChat {
  private readonly rooms = new Map<string, Room>();
  private readonly pendingJoins = new Set<{ guildId: string; channelId: string; userId: string }>();
  private readonly voiceFile: string;
  private readonly voices: GuildOverrides<string>;
  private readonly volumes = new GuildOverrides('volumes.json', volumePercent);
  // Honor preferences saved by the old personal leave command until the user explicitly joins.
  private readonly legacyOptOuts = new GuildOverrides<string[] | null>('voice-opt-outs.json', z.array(z.string().regex(/^\d{1,20}$/)));
  private closed = false;

  constructor(
    private readonly client: Client,
    private readonly conversation: Conversation,
    private readonly speech: Speech = createSpeech(),
    private readonly connect = connectVoice,
    private readonly warmup?: (channelId: string, guildId: string, userId: string, signal: AbortSignal) => Promise<void>,
    private readonly prepareDraft?: (channelId: string, guildId: string, signal: AbortSignal) => VoiceDraft | undefined,
  ) {
    // Identically named local recordings and API presets can be different voices.
    this.voiceFile = speech.remoteVoice ? 'voices.json' : 'local-voices.json';
    this.voices = new GuildOverrides<string>(this.voiceFile, speech.remoteVoice ? apiVoice : localVoiceName);
    client.on('voiceStateUpdate', this.changed);
    client.on('guildDelete', this.removed);
    client.on('guildUnavailable', this.removed);
  }

  private readonly changed = (before: VoiceState, after: VoiceState) => {
    for (const join of this.pendingJoins) {
      if (join.guildId === after.guild.id && join.userId === after.id && join.channelId !== after.channelId) {
        this.pendingJoins.delete(join);
      }
    }
    const room = this.rooms.get(after.guild.id);
    if (!room) return;
    const left = after.channelId !== room.channel.id;
    if (after.id === this.client.user?.id) {
      if (left || after.mute || after.deaf) this.end(room);
    } else if (left) {
      this.removeSpeaker(room, after.id);
    } else if (room.connected && before.channelId !== room.channel.id &&
      !room.speakers.has(after.id) && !room.optedOut.has(after.id) && present(room.channel, after.id)) {
      void this.announceArrival(room);
    }
  };

  private readonly removed = (guild: Guild) => this.leave(guild.id);

  private arrivalNotice() {
    return [listening, '設定により他のチャンネルやサーバーでも履歴が共有されます。共有範囲は /scope で確認できます。',
      this.speech.remoteVoice && '返答の読み上げには外部の音声合成 API を使用します。'].filter(Boolean).join('\n');
  }

  private addPresent(room: Room) {
    for (const id of room.channel.guild.voiceStates.cache.keys()) {
      if (!room.optedOut.has(id) && !room.speakers.has(id) && present(room.channel, id)) {
        room.speakers.set(id, new Speaker(id, room.channel, room.reported));
      }
    }
    room.transport!.resumeListening();
  }

  // One notice covers simultaneous arrivals. Check membership and opt-outs
  // after Discord acknowledges the post, before requesting anyone's audio.
  private async announceArrival(room: Room) {
    if (room.announcing) return;
    room.announcing = true;
    try {
      await room.channel.send({ content: this.arrivalNotice(), allowedMentions: { parse: [] } });
      if (!room.connected) return;
      this.addPresent(room);
      room.idle.refresh();
    } catch {
      logger.warn('[Voice] 通話チャットに案内を投稿できず、新しい参加者の自動認識を見送りました。');
    } finally {
      room.announcing = false;
      if (!room.speakers.size) this.end(room);
    }
  }

  currentVoice(guildId: string) {
    const selected = this.voices.get(guildId);
    if (this.speech.remoteVoice) return selected ?? this.speech.remoteVoice;
    // A removed reference must not prevent playback or erase the saved preference.
    return selected && this.speech.localVoices?.includes(selected) ? selected : 'custom';
  }

  get voiceChoices(): readonly string[] {
    return this.speech.remoteVoice ? apiVoice.options : ['custom', ...(this.speech.localVoices ?? [])];
  }

  settingsSummary(guildId: string, admin: boolean) {
    const current = voiceLabel(this.currentVoice(guildId));
    const model = this.speech.localModel ? ' ' + this.speech.localModel : '';
    const source = this.speech.remoteVoice ? current
      : `ローカル合成（Irodori-TTS v5${model} / ${this.speech.localDevice ?? 'GPU・CPU 自動選択'}）の ${current}`;
    const summary = `このサーバーの読み上げは ${source}、音量は ${this.currentVolume(guildId)}% です。`;
    return admin && !this.speech.remoteVoice
      ? summary + '\n登録済みの参照音声　' + voiceList(this.speech.localVoices ?? []) : summary;
  }

  setVoice(guildId: string, input: string) {
    const voice = input.normalize('NFC');
    if (!this.voiceChoices.includes(voice)) {
      if (this.speech.remoteVoice) return '候補から声を選んでください。';
      return '指定したローカルの参照音声は未登録です。`.voice/references/あおい.m4a` のように配置して Bot を再起動し、拡張子を除いた名前を指定してください。';
    }
    try {
      this.speech.forVoice(voice);
    } catch {
      return '声を準備できませんでした。custom の場合は voice/description.txt を確認してください。';
    }
    try {
      this.voices.set(guildId, voice === (this.speech.remoteVoice ?? 'custom') ? undefined : voice);
    } catch {
      return `声の設定を保存できませんでした。${this.voiceFile} と保存先の権限を確認してください。`;
    }
    return `このサーバーでの読み上げを ${voiceLabel(voice)} に設定しました。次の返事から反映されます。`;
  }

  currentVolume(guildId: string) {
    return this.volumes.get(guildId) ?? 100;
  }

  setVolume(guildId: string, percent: number) {
    if (!volumePercent.safeParse(percent).success) return '音量は 1〜100 の整数で指定してください。';
    try {
      this.volumes.set(guildId, percent === 100 ? undefined : percent);
    } catch {
      return '音量を保存できませんでした。volumes.json と保存先の権限を確認してください。';
    }
    return `このサーバーでの読み上げ音量を ${percent}% に設定しました。`;
  }

  // Session preparation must never hold up listening or count as a conversation turn.
  private async prepareSession(channel: VoiceChannel, userId: string, signal: AbortSignal) {
    if (!this.warmup || signal.aborted) return;
    try {
      await this.warmup(channel.id, channel.guild.id, userId, signal);
    } catch {
      if (!signal.aborted) logger.warn('[Voice] AI セッションの事前準備に失敗しました。');
    }
  }

  private resumeUser(room: Room, userId: string) {
    if (!room.optedOut.has(userId)) return true;
    const remaining = [...room.optedOut].filter(id => id !== userId);
    try {
      this.legacyOptOuts.set(room.channel.guild.id, remaining.length ? remaining : undefined);
      room.optedOut.delete(userId);
      return true;
    } catch {
      return false;
    }
  }

  // No connection or opt-out change until Discord accepts the private response.
  // A late acknowledgement must not reopen a call or resume recognition after departure.
  async joinAfterAcknowledgement(channel: VoiceChannel, userId: string, acknowledge: () => Promise<unknown>) {
    const pending = { guildId: channel.guild.id, channelId: channel.id, userId };
    this.pendingJoins.add(pending);
    try {
      await acknowledge();
      if (!this.pendingJoins.has(pending)) return '接続を中止しました。';
      return this.join(channel, userId);
    } finally {
      this.pendingJoins.delete(pending);
    }
  }

  private cancelPendingJoins(guildId: string) {
    for (const join of this.pendingJoins) if (join.guildId === guildId) this.pendingJoins.delete(join);
  }

  async joinFromInvitation(guild: Guild, userId: string, channelId: string, signal: AbortSignal) {
    const channel = guild.voiceStates.cache.get(userId)?.channel;
    if (channel?.type !== ChannelType.GuildVoice || channel.id !== channelId) {
      return { message: '呼びかけたときの通話から移動または退出したため、参加しませんでした。' };
    }
    // Only an explicit /voice join can clear a saved recognition opt-out.
    if (this.legacyOptOuts.get(guild.id)?.includes(userId)) {
      return { message: '音声認識が停止されています。再開するにはご自身で /voice join を実行してください。' };
    }
    const message = await this.join(channel, userId, signal);
    return { message, delivered: message === joined };
  }

  async join(channel: VoiceChannel, userId: string, request?: AbortSignal) {
    request?.throwIfAborted();
    if (this.closed) return '終了処理中です。';
    if (!present(channel, userId)) return '先にボイスチャンネルに参加してください。';
    const guildId = channel.guild.id;
    const settingsError = '音声認識の停止設定を確認・更新できません。管理者は voice-opt-outs.json と保存先の権限を確認してください。';
    const existing = this.rooms.get(guildId);
    const reported = existing?.reported ?? new Set<string>();
    const speaker = new Speaker(userId, channel, reported);
    if (existing) {
      if (existing.channel.id !== channel.id) return 'このサーバーの別の通話に参加中です。';
      if (!existing.connected) return '接続中です。少し待ってからもう一度お試しください。';
      if (!this.resumeUser(existing, userId)) return settingsError;
      const added = !existing.speakers.has(userId);
      if (added) existing.speakers.set(userId, speaker);
      existing.transport!.resumeListening();
      existing.idle.refresh();
      if (added) void this.prepareSession(channel, userId, speaker.signal);
      return joined;
    }
    if (!channel.joinable || !channel.speakable) return 'チャンネルの空きと、Bot の閲覧・接続・発言権限を確認してください。';
    // A corrupt preference file must not silently opt everyone back in.
    const optedOut = this.legacyOptOuts.get(guildId, null);
    if (optedOut === null) return settingsError;

    // Reserve before the first await. A concurrent join must never move the bot.
    const room: Room = {
      channel, speakers: new Map([[userId, speaker]]), optedOut: new Set(optedOut), announcing: false,
      connected: false, pending: 0, reported,
      recognition: new RecognitionQueue(this.speech, (speaker, startedAt, heard, draft) => {
        if (!this.answer(room, speaker, startedAt, heard)) void this.submit(room, speaker, heard, undefined, draft);
      }),
      playback: new PlaybackQueue({
        synthesis: () => this.speech.forVoice(this.currentVoice(guildId)),
        play: (...args) => room.transport!.play(...args),
        checkChannel: () => { if (!channel.speakable) this.end(room); },
        played: () => { room.problem = undefined; },
      }),
      idle: setTimeout(() => {
        if (room.recognition.busy || room.pending || room.playback.busy) room.idle.refresh();
        else this.end(room);
      }, 10 * 60_000).unref(),
    };
    this.rooms.set(guildId, room);
    const signal = request ? AbortSignal.any([speaker.signal, request]) : speaker.signal;
    let prepared = false;
    try {
      await this.speech.ready(signal);
      signal.throwIfAborted();
      prepared = true;
      if (!present(channel, userId)) throw new Error('Caller left');
      // Refresh at confirmed voice onset and at segmentation. The ASR queue
      // is still idle while a speaker is talking, even with streaming enabled.
      const onSpeech = (id: string) => {
        const current = room.speakers.get(id);
        if (!room.connected || !current?.active) return;
        room.idle.refresh();
        return current;
      };
      room.transport = this.connect(channel, {
        volume: () => this.currentVolume(guildId),
        allowed: id => room.connected && !!room.speakers.get(id)?.active,
        participants: () => room.speakers.keys(),
        input: (id, state) => room.speakers.get(id)?.report(inputStatus[state]),
        speaking: id => {
          const speaker = room.speakers.get(id);
          if (speaker?.active) return room.playback.hold(speaker);
        },
        beforePlayback: signal => room.playback.waitForQuiet(signal),
        startRecognition: id => {
          const current = onSpeech(id);
          if (!current) return;
          const prepare = this.prepareDraft;
          return room.recognition.start(current, prepare && (() => {
            if (room.connected && !awaitingVoiceAnswer(current.signal)) {
              return prepare(channel.id, guildId, current.signal);
            }
          }));
        },
        utterance: (id, pcm, recognition, startedAt) => {
          const current = onSpeech(id);
          if (!current) return recognition?.cancel();
          room.recognition.enqueue(current, pcm, recognition, startedAt);
        },
        disconnected: () => this.end(room),
        error: () => this.problem(room, '音声の接続または変換'),
      });
      await room.transport.ready(signal);
      signal.throwIfAborted();
      if (!present(channel, userId)) throw new Error('Caller left');
      if (!this.resumeUser(room, userId)) {
        this.end(room);
        return settingsError;
      }
      room.connected = true;
      room.idle.refresh();
      logger.log('[Voice] 接続完了。音声の受信を開始します。');
      this.addPresent(room);
    } catch {
      const cancelled = signal.aborted;
      this.end(room);
      if (cancelled) return '接続を中止しました。';
      if (!prepared) return '音声の準備ができません。管理者は npm run voice:check -- Bot名 で接続とモデルを確認してください。';
      return '通話に接続できませんでした。チャンネルと Bot の権限を確認してください。';
    }

    void this.prepareSession(channel, userId, speaker.signal);
    const muted = channel.guild.voiceStates.cache.get(userId)?.mute;
    if (muted) logger.log('[Voice] 参加者のマイクがミュートされています。');
    return joined;
  }

  status(channel: VoiceChannel, userId: string) {
    const room = this.rooms.get(channel.guild.id);
    if (!room || room.channel.id !== channel.id) return 'このチャンネルでは通話していません。';
    if (!room.connected) return '接続中です。';
    const speaker = room.speakers.get(userId);
    if (!speaker && !room.optedOut.has(userId) && room.announcing) return '通話チャットに案内を投稿してから音声認識を開始します。';
    if (!speaker) return 'あなたの音声認識はオフです。ご自身で /voice join を実行してください。';
    const muted = channel.guild.voiceStates.cache.get(userId)?.mute;
    return 'あなたの音声認識はオンです。' + (muted ? 'マイクがミュートされています。' : '') + speaker.status + (room.problem ?? '');
  }

  // Moving or disconnecting only revokes the current participant's stream.
  private removeSpeaker(room: Room, userId: string) {
    const speaker = room.speakers.get(userId);
    if (!speaker) return;
    room.speakers.delete(userId);
    speaker.leave();
    room.recognition.remove(speaker);
    room.playback.stop(speaker);
    room.transport?.stopUser(userId);
    if (!room.speakers.size && !room.announcing) this.end(room);
  }

  leave(guildId: string) {
    const room = this.rooms.get(guildId);
    if (room) this.end(room);
    else this.cancelPendingJoins(guildId);
  }

  private end(room: Room) {
    if (this.rooms.get(room.channel.guild.id) !== room) return;
    this.cancelPendingJoins(room.channel.guild.id);
    this.rooms.delete(room.channel.guild.id);
    if (room.connected) logger.log('[Voice] 通話を終了しました。');
    clearTimeout(room.idle);
    room.connected = false;
    room.recognition.close();
    for (const speaker of room.speakers.values()) speaker.leave();
    room.playback.stop();
    room.speakers.clear();
    room.transport?.destroy();
    if (!this.rooms.size) this.speech.close();
  }

  close() {
    this.closed = true;
    this.pendingJoins.clear();
    this.client.off('voiceStateUpdate', this.changed);
    this.client.off('guildDelete', this.removed);
    this.client.off('guildUnavailable', this.removed);
    for (const room of this.rooms.values()) this.end(room);
  }

  private problem(room: Room, stage: string) {
    room.problem = stage + 'に失敗しました。';
    logger.warn('[Voice] ' + room.problem);
  }

  // Resolve the participant synchronously. A filtered post must not refresh
  // the idle timer or answer a pending question.
  textHandler(message: Message) {
    if (!message.guildId) return;
    const room = this.rooms.get(message.guildId);
    if (!room?.connected || room.channel.id !== message.channelId) return;
    const speaker = room.speakers.get(message.author.id);
    if (!speaker?.active) return;
    return {
      answer: () => this.answer(room, speaker, performance.now(), message),
      submit: () => {
        room.idle.refresh();
        return this.submit(room, speaker, message.content, message);
      },
    };
  }

  private answer(room: Room, speaker: Speaker, startedAt: number, input: string | Message) {
    if (!consumeVoiceAnswer(room.channel.id, speaker.userId, speaker.signal, startedAt, input)) return false;
    room.idle.refresh();
    speaker.report('回答を受け付けました。');
    return true;
  }

  private submit(room: Room, speaker: Speaker, content: string, post?: Message, draft?: string) {
    const { userId, signal } = speaker;
    const member = room.channel.guild.voiceStates.cache.get(userId)?.member;
    if (signal.aborted || !member || member.user.bot) return;
    const failed = () => {
      if (!signal.aborted) speaker.report('AI の応答に失敗しました。');
    };
    speaker.report('AI の返事を待っています。');
    room.pending++;
    // Keep the original source for learning. Only speech needs a synthetic ID.
    const id = post?.id ?? BigInt('0x' + randomBytes(16).toString('hex')).toString();
    return this.conversation({
      id, kind: 'voice', channelId: room.channel.id, requesterId: userId,
      author: post?.author.username ?? member.user.username, content,
      replyToMessageId: post?.type === MessageType.Reply ? post.reference?.messageId : undefined,
      voice: {
        irodori: true, typed: !!post, ...(draft && { draft }),
        signal, speak: room.playback.forTurn(speaker), failed,
        stopSpeaking: () => room.playback.stopSpeaking(speaker),
        silent: () => {
          if (!signal.aborted) speaker.report('今回は返事を見送りました。聞き取りを続けています。');
        },
      },
    }, room.channel.guild.id, post?.attachments).catch(failed).finally(() => { room.pending--; });
  }
}
