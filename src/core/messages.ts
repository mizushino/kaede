export interface IncomingMessage {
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
