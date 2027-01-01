import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { run as models } from '../src/discord/commands/model.js';
import { run as schedules } from '../src/discord/commands/schedule.js';
import { run as functions } from '../src/discord/commands/functions.js';
import type { Commands } from '../src/discord/commands/types.js';

type Page = { content: string; flags?: number; allowedMentions?: { parse: string[] } };

async function list(run: typeof models, items: { id: string; description: string }[]) {
  const pages: Page[] = [];
  const ctx = {
    models: async () => ({
      models: items, columns: [{ key: 'id', header: 'ID' }, { key: 'description', header: 'DETAIL' }],
      footnote: 'the final note',
    }),
    scheduler: { list: () => items.map(item => ({ ...item, cron: '0 9 * * *', channelId: '2', enabled: true })) },
    functions: { list: async () => items.map(item => ({ ...item, file: item.id + '.ts' })) },
  } as unknown as Commands;
  await run(ctx, {
    options: { getSubcommand: () => 'list' },
    async deferReply({ flags }: Page) { assert.equal(flags, MessageFlags.Ephemeral); },
    async editReply(page: Page | string) {
      assert.equal(pages.length, 0);
      pages.push(typeof page === 'string' ? { content: page } : page);
    },
    async followUp(page: Page) {
      assert.ok(pages.length);
      assert.equal(page.flags, MessageFlags.Ephemeral);
      pages.push(page);
    },
  } as unknown as ChatInputCommandInteraction);
  assert.ok(pages.length);
  for (const page of pages) {
    assert.ok(page.content.length > 0 && page.content.length <= 2000);
    assert.ok(page.content.isWellFormed());
    assert.deepEqual(page.allowedMentions, { parse: [] });
  }
  return pages.map(page => page.content);
}

for (const run of [models, schedules, functions]) {
  const name = run === models ? 'model' : run === schedules ? 'schedule' : 'function';
  test(name + ' list keeps whole rows in order and sends private follow-ups for long lists', async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      id: 'entry-' + String(i).padStart(2, '0'), description: '内容🌸'.repeat(20) + ' @everyone #' + i,
    }));
    const pages = await list(run, items);
    assert.ok(pages.length > 1);
    assert.deepEqual(pages.join('\n').match(/entry-\d+/g), items.map(row => row.id));
    for (const item of items) {
      assert.ok(pages.some(page => page.includes(item.id) && page.includes(item.description)));
    }
    if (run === models) {
      const fences = '```';
      for (const page of pages.filter(page => page.includes('entry-'))) {
        assert.match(page, /ID +DETAIL/);
        assert.equal(page.split(fences).length, 3);
      }
      assert.equal(pages.join('').split('the final note').length, 2);
      assert.ok(pages.at(-1)!.endsWith('the final note'));
    }
    assert.equal((await list(run, items.slice(0, 1))).length, 1);
    assert.equal((await list(run, [])).length, 1);
  });

  test(name + ' list bounds even a single oversized entry without losing emoji', async () => {
    const pages = await list(run, [{ id: 'long', description: '🌸'.repeat(2400) + '終' }]);
    assert.equal(pages.join('').match(/🌸/gu)?.length, 2400);
    assert.ok(pages.join('').includes('終'));
  });
}
