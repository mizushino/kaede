import type { ReasoningEffort } from '../providers/provider.js';

export type FunctionResult = (fingerprint: string, failed: boolean) => void;

/** Local callbacks, never included in the model prompt or MCP arguments. */
export interface VoiceTurn {
  signal: AbortSignal;
  /** Only Irodori v5 understands inline performance tags. */
  irodori?: boolean;
  /** A new reply interrupts. Continuations and questions wait for previous speech. */
  speak(text: string, kind?: 'reply' | 'continuation' | 'prompt', onStart?: () => void): Promise<boolean> | void;
  stopSpeaking?(): boolean;
  silent?(): void;
  clarification?(question: string, answer: string): void;
  failed(): void;
}

export interface IncomingMessage {
  /** Trusted requester for routing and authorization. Drafts inherit it but have no Discord author. */
  requesterId?: string;
  model?: string;
  /** Only Discord messages (no kind) have an ID that can be used for a reply. */
  kind?: 'command' | 'schedule' | 'draft' | 'voice';
  voice?: VoiceTurn;
  id: string;
  replyToMessageId?: string;
  channelId: string;
  author: string;
  content: string;
  growth?: {
    hints: { lesson: string; steps: string[]; results: string[] }[];
    functionResult?: FunctionResult;
    failure: (kind: 'tool' | 'provider') => void;
  };
}

export interface QueuedMessage {
  model?: string;
  effort?: ReasoningEffort | '';
  prepare?: () => Promise<void | (() => Promise<void>)>;
  message: IncomingMessage;
  attachments: string[];
  files: string[];
}
