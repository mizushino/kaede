import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type AutocompleteInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../../core/tool_features.js';
import { canManageChannel, isAdmin } from '../../security/admin.js';
import type { Commands } from './types.js';
import { canChangeSession } from './session.js';
import * as clear from './clear.js';
import * as scope from './scope.js';
import * as watch from './watch.js';
import * as stats from './stats.js';
import * as context from './context.js';
import * as model from './model.js';
import * as restart from './restart.js';
import * as custom from './custom.js';

const modules = [clear, scope, watch, stats, context, model, restart];
const builtins = new Map(modules.map(m => [m.command.name, m]));
const optional = {
  voice: () => import('./voice.js'),
  schedule: () => import('./schedule.js'),
  function: () => import('./functions.js'),
  growth: async () => ({
    command: (await import('../growth.js')).growthCommand,
    run: (ctx: Commands, i: ChatInputCommandInteraction) => ctx.growth(i),
  }),
};

function enabled(name: string, ctx: Commands) {
  if (name === 'voice') return !!ctx.voice;
  if (name === 'function') return areFunctionManagementToolsEnabled();
  if (name === 'schedule') return areScheduleManagementToolsEnabled();
  if (name === 'growth') return ctx.learning;
  return true;
}

export async function definitions(ctx: Commands) {
  const commands = modules.map(m => m.command.toJSON());
  for (const [name, load] of Object.entries(optional)) {
    if (enabled(name, ctx)) commands.push((await load()).command.toJSON());
  }
  await ctx.promptLoader.loadPrompts();
  for (const prompt of ctx.promptLoader.getAllPrompts()) {
    if (builtins.has(prompt.name) || Object.hasOwn(optional, prompt.name) || commands.length >= 100) continue;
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
  const query = i.options.getFocused().toLowerCase();
  const focused = i.commandName === 'voice' ? query.normalize('NFC') : query;
  const choices: {name: string; value: string}[] = [];
  switch (i.commandName) {
    case 'voice':
      for (const value of (await optional.voice()).choices(ctx, i)) choices.push({ name: value, value });
      break;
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
      for (const s of ctx.scheduler?.list() ?? []) choices.push({ name: s.description ? s.id + ' — ' + s.description : s.id, value: s.id });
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
  const handler = Object.hasOwn(optional, i.commandName)
    ? (await optional[i.commandName as keyof typeof optional]()).run
    : builtins.get(i.commandName)?.run ?? custom.run;
  await handler(ctx, i);
}
