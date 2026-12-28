export function isAdmin(userId: string, env = process.env, group: 'BOT_ADMIN_IDS' | 'GROWTH_ADMIN_IDS' = 'BOT_ADMIN_IDS') {
  return /^\d+$/.test(userId) && !!env[group]?.split(',').some(id => id.trim() === userId);
}

export function canManageChannel(userId: string, localPermission: boolean, env = process.env) {
  return env.BOT_ADMIN_IDS?.trim() ? isAdmin(userId, env) : localPermission;
}
