import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type AutocompleteInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../../core/tool_features.js';
import { canManageChannel, isAdmin } from '../../security/admin.js';
import { growthCommand } from '../growth.js';
import type { Commands } from './types.js';
import { canChangeSession } from './session.js';
import * as clear from './clear.js';
import * as watch from './watch.js';
import * as stats from './stats.js';
import * as context from './context.js';
import * as model from './model.js';
import * as restart from './restart.js';
import * as schedule from './schedule.js';
import * as functions from './functions.js';
import * as custom from './custom.js';

const modules = [clear, watch, stats, context, model, restart, schedule, functions,
  { command: growthCommand, run: (ctx: Commands, i: ChatInputCommandInteraction) => ctx.growth(i) }];
const reserved = new Map(modules.map(m => [m.command.name, m]));

function enabled(name: string, ctx: Commands) {
  if (name === 'function') return areFunctionManagementToolsEnabled();
  if (name === 'schedule') return areScheduleManagementToolsEnabled();
  if (name === 'growth') return ctx.learning;
  return true;
}

export async function definitions(ctx: Commands) {
  const commands = modules.filter(m => enabled(m.command.name, ctx)).map(m => m.command.toJSON());
  await ctx.promptLoader.loadPrompts();
  for (const prompt of ctx.promptLoader.getAllPrompts()) {
    if (reserved.has(prompt.name) || commands.length >= 100) continue;
    try {
      const item = new SlashCommandBuilder()
        .setName(prompt.name)
        .setDescription(prompt.description || 'Run ' + prompt.name + ' prompt')
        .addStringOption(o => o.setName('args').setDescription(prompt.argumentHint || 'Additional context or arguments'));
      commands.push(item.toJSON());
    } catch {
      logger.warn('[BOT] Skipped invalid custom command');
    }
  }
  return commands;
}

export function allowed(i: AutocompleteInteraction | ChatInputCommandInteraction) {
  const name = i.commandName;
  if (name === 'watch') return canManageChannel(i.user.id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageChannels));
  if (name === 'restart' || name === 'schedule' || name === 'function') return isAdmin(i.user.id);
  return true;
}

export async function complete(ctx: Commands, i: AutocompleteInteraction) {
  if (!enabled(i.commandName, ctx) || !allowed(i)) return i.respond([]);
  const focused = i.options.getFocused().toLowerCase();
  const choices: {name: string; value: string}[] = [];
  switch (i.commandName) {
    case 'model':
      if (!canChangeSession(ctx.sessionScope(i), i)) return i.respond([]);
      for (const m of (await ctx.models()).models) choices.push({ name: m.autocompleteLabel, value: m.id });
      break;
    case 'restart':
      for (const name of restart.choices()) choices.push({ name, value: name });
      break;
    case 'function':
      for (const f of await ctx.functions.list()) choices.push({ name: f.name ? f.file + ' (' + f.name + ')' : f.file, value: f.file });
      break;
    case 'schedule':
      for (const s of ctx.scheduler.list()) choices.push({ name: s.description ? s.id + ' — ' + s.description : s.id, value: s.id });
      break;
  }
  await i.respond(choices.filter(c => c.value.length <= 100 &&
    (c.name.toLowerCase().includes(focused) || c.value.toLowerCase().includes(focused)))
    .slice(0,25).map(c => ({name:c.name.slice(0,100),value:c.value})));
}

export async function dispatch(ctx: Commands, i: ChatInputCommandInteraction) {
  if (!enabled(i.commandName, ctx) || !allowed(i)) {
    await i.reply({ content: 'この操作は無効か、管理者の権限が必要です。', flags: MessageFlags.Ephemeral });
    return;
  }
  const handler = reserved.get(i.commandName)?.run ?? custom.run;
  await handler(ctx, i);
}
