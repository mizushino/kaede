import { DiscordBot } from './discord/bot.js';
import { logger } from './core/logger.js';

const bot = new DiscordBot();
bot.start().catch(logger.error);

const onShutdown = (signal: string) => {
  logger.log(`[BOT] Received ${signal}`);
  void bot.shutdownAndExit();
};

process.on('SIGTERM', () => onShutdown('SIGTERM'));
process.on('SIGINT', () => onShutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logger.error('[BOT] Uncaught exception:', err);
  onShutdown('uncaughtException');
});
process.on('unhandledRejection', (err) => {
  logger.error('[BOT] Unhandled rejection:', err);
  onShutdown('unhandledRejection');
});
