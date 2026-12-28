import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueTopics, previewIssue, submitIssue, suggestIssue } from '../src/core/growth/issues.js';

const env = {
  GROWTH_CHAT_URL: 'https://model.invalid', GROWTH_MODEL: 'mock', GROWTH_ISSUE_TOKEN: 'private-token',
  AGENT_NAME: 'private-name', GROWTH_SOURCE_OBJECTIVE: 'private-objective', GROWTH_OBJECTIVES: 'private-goal',
};
const metrics = { requests: 12, down: 4, corrections: 3, failures: 9 };
const api = 'https://api.github.com/repos/mizushino/kaede/issues';
const reply = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });

test('only a closed catalog of public text is accepted, never model prose or metadata', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, env.GROWTH_CHAT_URL);
    assert.doesNotMatch(JSON.stringify(init), /private-|test@example/);
    assert.deepEqual(JSON.parse(JSON.parse(String(init.body)).messages[1].content), metrics);
    return reply({ topic: 'retry', body: 'test@example.org' });
  });
  const data = { ...metrics, id: 'private-id', log: 'private-log' };
  await assert.rejects(suggestIssue({ ...env, GROWTH_ISSUE_AUTO_SUBMIT: '1' }, data), /Invalid issue selection/);
  for (const key of ['__proto__', 'constructor', 'test@example.org', 'retry\nsecret']) {
    await assert.rejects(submitIssue(env, key), /Unknown issue topic/);
  }
  await assert.rejects(submitIssue({}, 'feedback'), /TOKEN/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('preview by default, opt-in POST exactly matches the catalog, including for duplicates', async t => {
  let posted = false;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === env.GROWTH_CHAT_URL) return reply({ topic: 'retry' });
    calls++;
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer private-token');
    if (init.method === 'GET') {
      assert.equal(url, api + '?state=all&per_page=100&page=1');
      return Response.json(posted ? [{ title: previewIssue('retry').title, number: 42 }] : []);
    }
    assert.equal(posted, false);
    assert.equal(url, api);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), previewIssue('retry'));
    assert.doesNotMatch(String(init.body), /private-|\d/);
    posted = true;
    return Response.json({ number: 42, body: 'private' });
  });
  for (const key of issueTopics) assert.ok(previewIssue(key).title.startsWith('[GROWTH] '));
  assert.match(await suggestIssue(env, metrics), /候補/);
  assert.equal(calls, 0);
  assert.match(await suggestIssue({ ...env, GROWTH_ISSUE_AUTO_SUBMIT: '1' }, metrics), /候補/);
  assert.equal(calls, 0);
  assert.equal(await submitIssue(env,'retry'), 'Kaedeに依頼しました #42');
  assert.equal(await submitIssue(env, 'retry'), '依頼済み #42');
  assert.equal(calls, 3);
});

test('GitHub lookup failure never triggers posting or exposes error details', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('private-error', { status: 403 }));
  await assert.rejects(submitIssue(env, 'retry'), { message: 'GitHub Issue request could not be confirmed' });
  assert.equal(fetch.mock.callCount(), 1);
});
