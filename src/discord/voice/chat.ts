import type { Client, Guild, VoiceChannel, VoiceState } from 'discord.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { apiVoice, localVoiceName } from '../../core/config.js';
import type { IncomingMessage, VoiceTurn } from '../../core/messages.js';
import { logger } from '../../core/logger.js';
import { consumeVoiceAnswer } from '../questions.js';
import { afterSpokenOpening, irodoriChunks, irodoriTranscript } from './irodori.js';
import { GuildOverrides } from '../guild_overrides.js';
import { createSpeech, streamReply, type Recognition, type Speech } from './speech.js';
import { connectVoice, type VoiceInput, type VoiceTransport } from './transport.js';

type VoiceMessage = IncomingMessage & { kind: 'voice'; requesterId: string; voice: VoiceTurn };
type Conversation = (message: VoiceMessage, guildId: string) => Promise<void>;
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
type Speaker = { controller: AbortController; status: string };
type Clip = { userId: string; pcm: Buffer; at: number; recognition?: Recognition };
type Playback = {
  userId: string;
  speaker: Speaker;
  kind: NonNullable<Parameters<VoiceTurn['speak']>[1]>;
  chunks: string[];
  replaceTail?: (rest: string[]) => void;
  controller: AbortController;
  onStart?: () => void;
  resolve(played: boolean): void;
};
type VoiceResponse = { last?: { text: string; playback: Playback } };
interface Room {
  channel: VoiceChannel;
  speakers: Map<string, Speaker>;
  optedOut: Set<string>;
  announcing: boolean;
  transport?: VoiceTransport;
  connected: boolean;
  idle: NodeJS.Timeout;
  queue: Clip[];
  busy: boolean;
  playing?: Playback;
  waiting: Playback[];
  pending: number;
  reported: Set<string>;
  asr: { streamed: number; offline: number; waitMs: number; maxMs: number };
  problem?: string;
}

function present(channel: VoiceChannel, userId: string) {
  const state = channel.guild.voiceStates.cache.get(userId);
  return state?.channelId === channel.id && state.member?.user.bot === false;
}

const volumePercent = z.int().min(1).max(100);
const interrupted = '返事の読み上げを中断しました。';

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

const listening = '**この通話では音声認識が有効です。** 途中参加者も含め、Bot と以前の停止設定が残っている人を除く全員が対象です。'
  + '\n自分の声を送信したくない場合はマイクをミュートするか、通話から退出してください。認識状態は `/voice status` で確認できます。'
  + '\n管理者は `/voice leave` でこのサーバーの通話から Bot を退出させられます。'
  + '\n読み上げ中も発話を文字にして AI に送り、通話のチャットと同じ履歴・ツールを使います。必要なときに返事をします。返事は音声のみです。操作の承認はチャットで行います。'
  + '\n停止後も履歴は残ります。GROWTH が有効なら発話と返事を保存して学習に使い、設定により学習用 AI にも送ります。自分の履歴は `/voice history` で確認できます。';

function newSpeaker(): Speaker {
  return { controller: new AbortController(), status: 'まだ音声が届いていません。' };
}

// Record only the first occurrence of each fixed diagnostic per call.
function report(room: Room, speaker: Speaker, status: string) {
  speaker.status = status;
  if (room.reported.has(status)) return;
  room.reported.add(status);
  logger.log('[Voice] ' + status);
}

export class VoiceChat {
  private readonly rooms = new Map<string, Room>();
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
  ) {
    // Identically named local recordings and API presets can be different voices.
    this.voiceFile = speech.remoteVoice ? 'voices.json' : 'local-voices.json';
    this.voices = new GuildOverrides<string>(this.voiceFile, speech.remoteVoice ? apiVoice : localVoiceName);
    client.on('voiceStateUpdate', this.changed);
    client.on('guildDelete', this.removed);
    client.on('guildUnavailable', this.removed);
  }

  private readonly changed = (before: VoiceState, after: VoiceState) => {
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
        room.speakers.set(id, newSpeaker());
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
    const source = this.speech.remoteVoice ? current
      : `ローカル合成（Irodori-TTS v5 / ${this.speech.localDevice ?? 'GPU・CPU 自動選択'}）の ${current}`;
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
      this.speech.forVoice?.(voice);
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

  async join(channel: VoiceChannel, userId: string, sharingNotice = '履歴の共有範囲は `/scope` で確認できます。', learning = false) {
    if (this.closed) return '終了処理中です。';
    if (!present(channel, userId)) return '先にボイスチャンネルに参加してください。';
    const guildId = channel.guild.id;
    const notice = (title: string) => [
      `🎙️ **${title}**`,
      '参加者の声を文字にして AI に送ります。返事は音声のみ' + (this.speech.remoteVoice ? '（外部の音声合成 API）。' : 'です。'),
      '-# ' + sharingNotice + (learning ? 'GROWTH は会話を保存して学習に使います。' : ''),
      '-# ミュートで送信停止。管理者は `/voice leave` で Bot を退出させられます。',
    ].join('\n');
    const settingsError = '音声認識の停止設定を確認・更新できません。管理者は voice-opt-outs.json と保存先の権限を確認してください。';
    const existing = this.rooms.get(guildId);
    const speaker = newSpeaker();
    if (existing) {
      if (existing.channel.id !== channel.id) return 'このサーバーの別の通話に参加中です。';
      if (!existing.connected) return '接続中です。少し待ってからもう一度お試しください。';
      if (!this.resumeUser(existing, userId)) return settingsError;
      const added = !existing.speakers.has(userId);
      if (added) existing.speakers.set(userId, speaker);
      existing.transport!.resumeListening();
      existing.idle.refresh();
      if (added) void this.prepareSession(channel, userId, speaker.controller.signal);
      return notice(added ? '音声認識を再開しました' : '通話に参加中です');
    }
    if (!channel.joinable || !channel.speakable) return 'チャンネルの空きと、Bot の閲覧・接続・発言権限を確認してください。';
    // A corrupt preference file must not silently opt everyone back in.
    const optedOut = this.legacyOptOuts.get(guildId, null);
    if (optedOut === null) return settingsError;

    // Reserve before the first await. A concurrent join must never move the bot.
    const room: Room = {
      channel, speakers: new Map([[userId, speaker]]), optedOut: new Set(optedOut), announcing: false,
      connected: false, queue: [], busy: false, reported: new Set(),
      asr: { streamed: 0, offline: 0, waitMs: 0, maxMs: 0 },
      waiting: [], pending: 0,
      idle: setTimeout(() => {
        if (room.busy || room.pending || room.playing) room.idle.refresh();
        else this.end(room);
      }, 10 * 60_000).unref(),
    };
    this.rooms.set(guildId, room);
    const { signal } = speaker.controller;
    let prepared = false;
    try {
      await this.speech.ready(signal);
      signal.throwIfAborted();
      prepared = true;
      if (!present(channel, userId)) throw new Error('Caller left');
      room.transport = this.connect(channel, {
        volume: () => this.currentVolume(guildId),
        allowed: id => room.connected && room.speakers.has(id) && present(channel, id),
        participants: () => room.speakers.keys(),
        input: (id, state) => {
          const current = room.speakers.get(id);
          if (current) report(room, current, inputStatus[state]);
        },
        startRecognition: id => {
          const current = room.speakers.get(id);
          if (room.connected && current && present(channel, id)) {
            return this.speech.startRecognition?.(current.controller.signal);
          }
        },
        utterance: (id, pcm, recognition) => this.enqueue(room, id, pcm, recognition),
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
      logger.log('[Voice] 接続完了。音声の受信を開始します。');
      this.addPresent(room);
    } catch {
      const cancelled = signal.aborted;
      this.end(room);
      if (cancelled) return '接続を中止しました。';
      if (!prepared) return '音声の準備ができません。管理者は npm run voice:check -- Bot名 で接続とモデルを確認してください。';
      return '通話に接続できませんでした。チャンネルと Bot の権限を確認してください。';
    }

    void this.prepareSession(channel, userId, signal);
    const muted = channel.guild.voiceStates.cache.get(userId)?.mute;
    if (muted) logger.log('[Voice] 参加者のマイクがミュートされています。');
    return [notice('通話に参加しました'), room.problem, muted && 'マイクがミュートされています。'].filter(Boolean).join('\n');
  }

  status(channel: VoiceChannel, userId: string) {
    const room = this.rooms.get(channel.guild.id);
    if (!room || room.channel.id !== channel.id) return 'このチャンネルでは通話していません。';
    if (!room.connected) return '接続中です。';
    const speaker = room.speakers.get(userId);
    if (!speaker && !room.optedOut.has(userId) && room.announcing) return '通話チャットに案内を投稿してから音声認識を開始します。';
    if (!speaker) return 'あなたの音声認識はオフです。ご自身で /voice join を実行してください。';
    const muted = channel.guild.voiceStates.cache.get(userId)?.mute;
    return 'あなたの音声認識はオンです。' + (muted ? 'マイクがミュートされています。' : speaker.status) + (room.problem ?? '');
  }

  // Moving or disconnecting only revokes the current participant's stream.
  private removeSpeaker(room: Room, userId: string) {
    const speaker = room.speakers.get(userId);
    if (!speaker) return;
    room.speakers.delete(userId);
    speaker.controller.abort();
    room.queue = room.queue.filter(clip => {
      if (clip.userId !== userId) return true;
      clip.recognition?.cancel();
      return false;
    });
    this.cancelSpeech(room, item => item.speaker === speaker);
    room.transport?.stopUser(userId);
    if (!room.speakers.size && !room.announcing) this.end(room);
  }

  leave(guildId: string) {
    const room = this.rooms.get(guildId);
    if (room) this.end(room);
  }

  private end(room: Room) {
    if (this.rooms.get(room.channel.guild.id) !== room) return;
    this.rooms.delete(room.channel.guild.id);
    if (room.connected) logger.log('[Voice] 通話を終了しました。');
    const { streamed, offline, waitMs, maxMs } = room.asr;
    if (streamed + offline) {
      logger.log(`[Voice] ASR ストリーミング ${streamed} 件、一括 ${offline} 件。` +
        `発話確定後の待ち時間は平均 ${Math.round(waitMs / (streamed + offline))} ms、最大 ${Math.round(maxMs)} ms。`);
    }
    clearTimeout(room.idle);
    room.connected = false;
    for (const clip of room.queue) clip.recognition?.cancel();
    room.queue.length = 0;
    for (const speaker of room.speakers.values()) speaker.controller.abort();
    this.cancelSpeech(room);
    room.speakers.clear();
    room.transport?.destroy();
    if (!this.rooms.size) this.speech.close();
  }

  close() {
    this.closed = true;
    this.client.off('voiceStateUpdate', this.changed);
    this.client.off('guildDelete', this.removed);
    this.client.off('guildUnavailable', this.removed);
    for (const room of this.rooms.values()) this.end(room);
  }

  private problem(room: Room, stage: string) {
    room.problem = stage + 'に失敗しました。';
    logger.warn('[Voice] ' + room.problem);
  }

  private enqueue(room: Room, userId: string, pcm: Buffer, recognition?: Recognition) {
    if (!room.connected || !room.speakers.has(userId) || !present(room.channel, userId)) {
      recognition?.cancel();
      return;
    }
    room.idle.refresh();
    if (room.queue.length >= 3) room.queue.shift()?.recognition?.cancel();
    room.queue.push({ userId, pcm, at: performance.now(), recognition });
    if (!room.busy) void this.drain(room);
  }

  private cancelSpeech(room: Room, matches: (item: Playback) => boolean = () => true) {
    let stopped = false;
    const cancel = (item: Playback) => {
      if (!matches(item) || item.controller.signal.aborted) return false;
      item.controller.abort();
      item.resolve(false);
      if (!item.speaker.controller.signal.aborted) report(room, item.speaker, interrupted);
      stopped = true;
      return true;
    };
    // Keep ownership of the player until its asynchronous cleanup finishes.
    if (room.playing) cancel(room.playing);
    room.waiting = room.waiting.filter(item => !cancel(item));
    return stopped;
  }

  private speak(room: Room, userId: string, speaker: Speaker, response: VoiceResponse, text: string,
    kind?: Playback['kind'], onStart?: () => void) {
    if (speaker.controller.signal.aborted || !present(room.channel, userId)) return Promise.resolve(false);
    const chunks = irodoriChunks(text);
    if (!chunks.length) {
      report(room, speaker, '読み上げられる内容がありません。');
      return Promise.resolve(false);
    }
    const last = response.last;
    if (!kind && last && !last.playback.controller.signal.aborted) {
      if (irodoriTranscript(last.text) === irodoriTranscript(text)) return Promise.resolve(false);
      const playing = last.playback;
      if (playing === room.playing && playing.replaceTail) {
        const rest = afterSpokenOpening(text, playing.chunks[0]);
        if (rest) {
          const { promise, resolve } = Promise.withResolvers<boolean>();
          playing.replaceTail(rest);
          last.text = text;
          // Transfer completion to the revised send. Only it should enter history.
          playing.resolve(false);
          playing.resolve = resolve;
          this.cancelSpeech(room, item => item.kind === 'continuation');
          logger.log('[Voice] 再生中の冒頭を維持し、続きだけを更新しました。');
          return promise;
        }
      }
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const reply = { userId, speaker, kind: kind ?? 'reply', chunks, controller: new AbortController(), onStart, resolve };
    if (reply.kind === 'reply') {
      response.last = { text, playback: reply };
      // Replace the old answer in full, including any continuations. Pending
      // questions and approval notices still need to be heard after this reply.
      this.cancelSpeech(room, item => item === room.playing || item.kind !== 'prompt');
      room.waiting.unshift(reply);
    } else {
      room.waiting.push(reply);
    }
    if (!room.playing) void this.playReplies(room);
    return promise;
  }

  private async playReplies(room: Room) {
    while (room.waiting.length) {
      const reply = room.playing = room.waiting.shift()!;
      const { userId, speaker, chunks, controller } = reply;
      const signal = AbortSignal.any([speaker.controller.signal, controller.signal]);
      let stage = '音声合成';
      let played = false;
      try {
        if (signal.aborted || !present(room.channel, userId)) continue;
        // A change during playback takes effect at the next reply boundary.
        const tts = this.speech.forVoice?.(this.currentVoice(room.channel.guild.id)) ?? this.speech;
        report(room, speaker, '返事の音声を合成中です。');
        const checkChannel = () => {
          if (!room.channel.speakable) this.end(room);
          signal.throwIfAborted();
          if (!present(room.channel, userId)) throw new Error('Caller left');
        };
        async function* audio() {
          try {
            for await (const pcm of streamReply(tts, chunks, signal, reply)) {
              checkChannel();
              yield pcm;
            }
          } catch (error) {
            stage = '音声合成';
            throw error;
          }
        }
        checkChannel();
        stage = '再生';
        await room.transport!.play(audio(), signal, () => {
          if (signal.aborted) return;
          report(room, speaker, '返事を再生中です。');
          reply.onStart?.();
        });
        if (signal.aborted || !present(room.channel, userId)) continue;
        room.problem = undefined;
        report(room, speaker, '返事を再生しました。');
        played = true;
      } catch {
        if (!signal.aborted) report(room, speaker, stage + 'に失敗しました。');
      } finally {
        room.playing = undefined;
        reply.resolve(played);
        // A playback error can leave an in-flight request for the next phrase.
        if (!played) controller.abort();
      }
    }
  }

  private submit(room: Room, userId: string, speaker: Speaker, heard: string) {
    const { signal } = speaker.controller;
    const member = room.channel.guild.voiceStates.cache.get(userId)?.member;
    if (signal.aborted || !member || member.user.bot) return;
    const failed = () => {
      if (!signal.aborted) report(room, speaker, 'AI の応答に失敗しました。');
    };
    report(room, speaker, 'AI の返事を待っています。');
    room.pending++;
    // Growth expects a decimal source key. It is never a Discord reply target.
    const id = BigInt('0x' + randomBytes(16).toString('hex')).toString();
    const response: VoiceResponse = {};
    void this.conversation({
      id, kind: 'voice', channelId: room.channel.id, requesterId: userId,
      author: member.user.username, content: heard,
      voice: {
        irodori: true,
        signal, speak: (text, kind, onStart) => this.speak(room, userId, speaker, response, text, kind, onStart), failed,
        stopSpeaking: () => {
          if (signal.aborted || !present(room.channel, userId)) return false;
          const stopped = this.cancelSpeech(room);
          report(room, speaker, stopped ? interrupted : '現在、読み上げ中の返事はありません。');
          return stopped;
        },
        silent: () => {
          if (!signal.aborted) report(room, speaker, '今回は返事を見送りました。聞き取りを続けています。');
        },
      },
    }, room.channel.guild.id).catch(failed).finally(() => { room.pending--; });
  }

  private async drain(room: Room) {
    room.busy = true;
    try {
      while (room.queue.length) {
        const { userId, pcm, at, recognition } = room.queue.shift()!;
        const speaker = room.speakers.get(userId);
        if (!speaker || performance.now() - at > 30_000 || !present(room.channel, userId)) {
          recognition?.cancel();
          continue;
        }
        const { signal } = speaker.controller;
        const active = () => !signal.aborted && present(room.channel, userId);
        if (!active()) continue;
        try {
          report(room, speaker, '音声を認識中です。');
          const streamed = await recognition?.finish();
          if (!active()) continue;
          const heard = (streamed ?? await this.speech.transcribe(pcm, signal)).trim();
          if (!active()) continue;
          // Include queueing after segmentation. Keep only call-wide totals.
          const waitMs = performance.now() - at;
          if (streamed === undefined) room.asr.offline++;
          else room.asr.streamed++;
          room.asr.waitMs += waitMs;
          room.asr.maxMs = Math.max(room.asr.maxMs, waitMs);
          if (!heard) {
            report(room, speaker, '音声は届きましたが、言葉を聞き取れませんでした。');
            continue;
          }
          // Keep ASR available while the agent waits for a spoken clarification.
          if (consumeVoiceAnswer(room.channel.id, userId, signal, at, heard)) {
            report(room, speaker, '回答を受け付けました。');
            continue;
          }
          this.submit(room, userId, speaker, heard);
        } catch {
          if (!signal.aborted) report(room, speaker, '音声認識に失敗しました。');
        }
      }
    } finally {
      room.busy = false;
    }
  }
}
