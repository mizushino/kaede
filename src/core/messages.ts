export interface IncomingMessage {
  /** Only Discord messages (no kind) have an ID that can be used for a reply. */
  kind?: 'command' | 'schedule' | 'draft';
  id: string;
  channelId: string;
  author: string;
  content: string;
  growth?: {
    hints: { lesson: string; steps: string[]; results: string[] }[];
    failure: (kind: 'tool' | 'provider') => void;
  };
}

export interface QueuedMessage {
  message: IncomingMessage;
  attachments: string[];
  files: string[];
}
