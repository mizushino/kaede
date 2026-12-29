import type { ReasoningEffort } from '../providers/provider.js';

export type FunctionResult = (fingerprint: string, failed: boolean) => void;

export interface IncomingMessage {
  /** Trusted requester for routing and authorization. Drafts inherit it but have no Discord author. */
  requesterId?: string;
  model?: string;
  /** Only Discord messages (no kind) have an ID that can be used for a reply. */
  kind?: 'command' | 'schedule' | 'draft';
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
