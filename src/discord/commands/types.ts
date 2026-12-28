import type { AutocompleteInteraction, ChatInputCommandInteraction } from 'discord.js';
import type { Agent, SessionScope } from '../../core/bot.js';
import type { RequestCounter } from '../../core/counter.js';
import type { Scheduler } from '../../core/scheduler.js';
import type { FunctionService } from '../../core/function_service.js';
import type { PromptLoader } from '../../core/prompts.js';
import type { ModelListing } from '../../providers/base_agent.js';
import type { ResponseFilter } from '../response_filter.js';

export interface Commands {
  responseFilter: ResponseFilter;
  promptLoader: PromptLoader;
  functions: FunctionService;
  scheduler?: Scheduler;
  counter: RequestCounter;
  model: string;
  providerType: string;
  models(): Promise<ModelListing>;
  sessionScope(interaction: AutocompleteInteraction | ChatInputCommandInteraction): SessionScope | 'personal';
  current(interaction: ChatInputCommandInteraction): Agent | undefined;
  agent(interaction: ChatInputCommandInteraction): Promise<Agent>;
  clear(interaction: ChatInputCommandInteraction): Promise<unknown>;
  growth(interaction: ChatInputCommandInteraction): Promise<void>;
  learning: boolean;
}
