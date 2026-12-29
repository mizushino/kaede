const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', 'disable', 'disabled']);

export const FUNCTION_MANAGEMENT_TOOL_NAMES = [
  'list_funcs',
  'read_func',
  'write_func',
  'delete_func',
  'run_func',
  'verify_func',
] as const;

export const SCHEDULE_MANAGEMENT_TOOL_NAMES = [
  'add_schedule',
  'list_schedules',
  'remove_schedule',
] as const;

export function areFunctionManagementToolsEnabled(env = process.env): boolean {
  return !FALSE_VALUES.has(env.ENABLE_FUNCTION_TOOLS?.trim().toLowerCase() ?? '');
}

export function areScheduleManagementToolsEnabled(env = process.env): boolean {
  return !FALSE_VALUES.has(env.ENABLE_SCHEDULE_TOOLS?.trim().toLowerCase() ?? '');
}

export function isDiscordToolEnabled(name: string): boolean {
  if ((FUNCTION_MANAGEMENT_TOOL_NAMES as readonly string[]).includes(name)) {
    return areFunctionManagementToolsEnabled();
  }
  if ((SCHEDULE_MANAGEMENT_TOOL_NAMES as readonly string[]).includes(name)) {
    return areScheduleManagementToolsEnabled();
  }
  return true;
}

export function filterEnabledTools<T extends { name: string }>(tools: readonly T[]): T[] {
  return tools.filter(tool => isDiscordToolEnabled(tool.name));
}
