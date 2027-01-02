import type { ReasoningEffort } from '../providers/provider.js';
import type { SlashCommandHandler } from './tool_contract.js';

export type FunctionResult = (fingerprint: string, failed: boolean) => void;

/** Acceptance is synchronous. Only a queued item can complete or be cancelled. */
export type VoicePlayback =
  | { status: 'queued'; finished: Promise<boolean>; cancel?(): void }
  | { status: 'empty' }
  | { status: 'unavailable' }
  | { status: 'duplicate' };

/** One short-lived preparation per utterance, never allowed to deliver a reply. */
export interface VoiceDraft {
  update(prefix: string): void;
  finish(transcript: string): string | undefined;
  cancel(): void;
}

/** Local callbacks, never included in the model prompt or MCP arguments. */
export interface VoiceTurn {
  signal: AbortSignal;
  /** Untrusted suggestion for the final transcript. Never part of the user's words. */
  draft?: string;
  /** The participant typed in the call's chat instead of speaking. */
  typed?: boolean;
  /** Only Irodori v5 understands inline performance tags. */
  irodori?: boolean;
  /** A new reply interrupts. Continuations and questions wait for previous speech. */
  speak(text: string, kind?: 'reply' | 'continuation' | 'prompt', onStart?: () => void): VoicePlayback | Promise<boolean> | void;
  stopSpeaking?(): boolean;
  silent?(): void;
  clarification?(question: string, answer: string): void;
  failed(): void;
}

/** Older adapters return only completion, or handle speech synchronously. */
export function queueSpeech(voice: VoiceTurn, ...args: Parameters<VoiceTurn['speak']>): VoicePlayback {
  const result = voice.speak(...args);
  if (result && 'status' in result) return result;
  if (!result) args[2]?.();
  return { status: 'queued', finished: result ?? Promise.resolve(true) };
}

type PersonalHint = { lesson: string; steps: string[]; results: string[] };

export interface IncomingMessage {
  /** Trusted requester for routing and authorization. Drafts inherit it but have no Discord author. */
  requesterId?: string;
  model?: string;
  /** Only Discord messages (no kind) have an ID that can be used for a reply. */
  kind?: 'command' | 'schedule' | 'draft' | 'voice';
  voice?: VoiceTurn;
  /** Bound by Discord to this input's real sender and server. Never serialized. */
  slashCommand?: SlashCommandHandler;
  id: string;
  replyToMessageId?: string;
  channelId: string;
  author: string;
  content: string;
  growth?: {
    hints: PersonalHint[];
    prepareHints?(): PersonalHint[];
    functionResult?: FunctionResult;
    failure: (kind: 'tool' | 'provider') => void;
  };
}

export type PrepareMessage = (signal: AbortSignal) => Promise<void | (() => Promise<void>)>;

export interface QueuedMessage {
  model?: string;
  effort?: ReasoningEffort | '';
  prepare?: () => ReturnType<PrepareMessage>;
  message: IncomingMessage;
  attachments: string[];
  files: string[];
}
