import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';

export const messageLimit = 2000;

export function* discordChunks(text: string, limit = messageLimit) {
  if (limit < 2) throw new Error('Discord page has no room for content');
  while (text.length > limit) {
    let end = text.lastIndexOf('\n', limit - 1) + 1;
    if (!end) end = text.lastIndexOf(' ', limit - 1) + 1;
    if (!end) end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
    const chunk = text.slice(0, end);
    if (chunk.trim()) yield chunk;
    text = text.slice(end);
  }
  if (text.trim()) yield text;
}

// Reserve room for the title and table markup on every page. Only an
// individual entry longer than a whole page needs to be split.
export function* listPages(prefix: string, rows: string[], suffix = '', footnote?: string) {
  const space = messageLimit - prefix.length - suffix.length;
  let body = '';
  for (const row of rows) {
    for (const part of discordChunks(row, space)) {
      if (body && body.length + 1 + part.length > space) {
        yield prefix + body + suffix;
        body = '';
      }
      body = body ? body + '\n' + part : part;
    }
  }
  const last = prefix + body + suffix;
  if (footnote && last.length + 1 + footnote.length <= messageLimit) yield last + '\n' + footnote;
  else {
    yield last;
    if (footnote) yield* discordChunks(footnote);
  }
}

/** The original interaction must already be deferred privately. */
export async function replyPrivatePages(interaction: ChatInputCommandInteraction, pages: Iterable<string>) {
  let first = true;
  for (const content of pages) {
    const message = { content, allowedMentions: { parse: [] } };
    if (first) await interaction.editReply(message);
    else await interaction.followUp({ ...message, flags: MessageFlags.Ephemeral });
    first = false;
  }
}
