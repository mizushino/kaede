import type { ChatInputCommandInteraction } from 'discord.js';
import type { Agent, SessionScope } from '../../core/bot.js';
import type { RequestCounter } from '../../core/counter.js';
import type { Scheduler } from '../../core/scheduler.js';
import type { FunctionService } from '../../core/function_service.js';
import type { PromptLoader } from '../../core/prompts.js';
import type { ModelListing } from '../../providers/base_agent.js';
import type { ResponseFilter } from '../response_filter.js';
import type { VoiceChat } from '../voice/chat.js';
import type { GrowthStore } from '../../growth/store.js';

export type CommandMember = Pick<ChatInputCommandInteraction, 'user' | 'memberPermissions'>;
export type CommandLocation = Pick<ChatInputCommandInteraction, 'channelId' | 'guildId'>;

export interface Commands {
  voice?: VoiceChat;
  voiceHistory?(channelId: string, userId: string): ReturnType<GrowthStore['voiceHistory']>;
  responseFilter: ResponseFilter;
  promptLoader: PromptLoader;
  functions: FunctionService;
  scheduler?: Scheduler;
  counter: RequestCounter;
  shutdownAndExit(code: number): Promise<void>;
  model: string;
  providerType: string;
  models(): Promise<ModelListing>;
  sessionScope(interaction: Pick<CommandLocation, 'guildId'>): SessionScope | 'personal';
  setSessionScope(guildId: string, scope: SessionScope | undefined): void;
  current(interaction: CommandLocation): Agent | undefined;
  agent(interaction: ChatInputCommandInteraction): Promise<Agent>;
  clear(interaction: ChatInputCommandInteraction): Promise<unknown>;
  growth(interaction: ChatInputCommandInteraction): Promise<void>;
  learning: boolean;
}
