import { growthEnabled } from '../../core/config.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../../core/tool_features.js';
import type { Ask, Choice } from '../dialog.js';
import { languages, styles, type ChatConfig } from './chat.js';
import { nonempty, type Questions } from './fields.js';
import { configureSchedule } from './growth.js';

export async function configureTools({ ask, policy }: Questions) {
  const functions = areFunctionManagementToolsEnabled(policy);
  const schedules = areScheduleManagementToolsEnabled(policy);
  const tools = await ask('管理ツール', {
    choices: [['both', '関数と定期タスク'], ['functions', '関数のみ'], ['schedules', '定期タスクのみ'], ['off', '両方とも無効']],
    initial: functions ? schedules ? 'both' : 'functions' : schedules ? 'schedules' : 'off',
  });
  policy.ENABLE_FUNCTION_TOOLS = tools === 'both' || tools === 'functions' ? '1' : '0';
  policy.ENABLE_SCHEDULE_TOOLS = tools === 'both' || tools === 'schedules' ? '1' : '0';
}

type MenuItem = [id: string, label: string, edit: () => Promise<void>];

export async function editOne(ask: Ask, label: string, items: MenuItem[]) {
  const choices: Choice[] = items.map(([key, text]) => [key, text]);
  choices.push(['back', '確認へ戻る']);
  const selected = await ask(label, { choices, initial: 'back' });
  const item = items.find(([key]) => key === selected);
  if (item) await item[2]();
}

export async function configureDetails(q: Questions, config: ChatConfig, editGit: (() => Promise<void>) | undefined,
  editGrowth: () => Promise<void>) {
  const { ask, policy, print } = q;
  const items: MenuItem[] = [];
  const provider = policy.AGENT_PROVIDER || 'copilot';
  if (['copilot', 'claude', 'codex'].includes(provider)) {
    items.push(['effort', '推論レベル', async () => {
      const efforts = ['low', 'medium', 'high', 'xhigh'];
      if (provider === 'codex') efforts.unshift('minimal');
      policy.AGENT_REASONING_EFFORT = await ask('推論レベル', {
        choices: [['', 'モデルの既定値'], ...efforts], initial: policy.AGENT_REASONING_EFFORT, clearable: true,
      });
    }]);
  }
  items.push(['language', '回答の言語', async () => {
    config.language = await ask('回答の言語', {
      choices: languages, initial: config.language, custom: true, check: v => nonempty(v) && v.length <= 40,
    });
  }], ['style', '回答形式', async () => {
    print('回答形式には公開できる内容だけを入力してください。');
    config.replyStyle = await ask('回答形式', {
      choices: [['natural', '自然な文章'], ...styles],
      initial: config.replyStyle, custom: true, check: v => nonempty(v) && v.length <= 160,
    });
  }], ['approval', 'ツールの自動承認', async () => {
    print('Kaede に届く承認依頼が対象です。プロバイダー独自の権限設定も確認してください。');
    policy.PERMISSION_AUTO_APPROVE = await ask('自動承認する種類', {
      choices: [['', 'すべて手動で確認'], ['read', '読み取りのみ'], ['*', 'すべて自動承認']],
      initial: policy.PERMISSION_AUTO_APPROVE ?? '*', custom: true, clearable: true,
    });
  }]);
  if (editGit) items.push(['git', 'ローカル Git', editGit]);
  if (growthEnabled(policy)) {
    items.push(['growth', '成長の個別設定（管理者・AI・自主練習・自己改修・GitHub）', editGrowth],
      ['schedule', '成長の実行条件（時刻・目標・上限）', () => configureSchedule(q)]);
  }
  await editOne(ask, '詳細設定', items);
}
