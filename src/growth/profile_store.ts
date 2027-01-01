import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../core/logger.js';
import { storageRoot } from '../core/workspace_paths.js';
import { restoreMirror, validateProcedures, withdrawFailedSteps } from './skill_lifecycle.js';
import type { Experience, replay, Skill } from './skills.js';

export type Evaluation = ReturnType<typeof replay>;
export type ProfileReport = {
  at: number;
  goal: string;
  status: '検証失敗' | '採用' | '手動復元' | '低評価で復元' | '変更なし';
  score?: Evaluation;
};
export type Profile = {
  session: string;
  events: Experience[];
  skills: Skill[];
  archive?: Skill[];
  compare?: boolean;
  rejected?: string[];
  reports: ProfileReport[];
};

export type SkillMirror = Pick<Profile, 'skills' | 'archive' | 'rejected'>;

function atomic(file: string, data: unknown) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** One channel's profiles. Only validated procedures and rollback hashes are mirrored. */
export class ProfileStore {
  private readonly dir: string;

  constructor(
    configDir: string, botId: string, channelId: string,
    private readonly onChange?: (user: string, profile?: Profile) => void,
  ) {
    if (![botId, channelId].every(id => /^\d+$/.test(id))) throw new Error('Invalid growth scope');
    this.dir = path.join(configDir, 'memory', botId, channelId);
    if (onChange) {
      for (const user of this.users()) {
        try { onChange(user, this.read(user)); }
        catch { logger.warn('[Growth] Skipping unavailable procedures'); }
      }
    }
  }

  users() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(storageRoot(this.dir, true))
      .filter(file => /^\d+\.json$/.test(file)).map(file => file.slice(0, -5));
  }

  private file(user: string): string {
    if (!/^\d+$/.test(user)) throw new Error('Invalid user');
    return storageRoot(path.join(this.dir, user + '.json'), true);
  }

  read(user: string): Profile | undefined {
    const file = this.file(user);
    if (!fs.existsSync(file)) return;
    const p = JSON.parse(fs.readFileSync(file, 'utf8')) as Profile;
    if (!p || typeof p.session !== 'string' || !Array.isArray(p.reports) || !Array.isArray(p.events)) {
      throw new TypeError('Invalid growth profile');
    }
    validateProcedures(p);
    // Older releases could restore archived procedures despite a failed live
    // operation. Reconcile these before matching or indexing their evidence.
    if (withdrawFailedSteps(p)) this.save(user, p);
    return p;
  }

  getOrCreate(user: string): Profile {
    const existing = this.read(user);
    if (existing) return existing;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return { session: randomUUID(), events: [], skills: [], reports: [] };
  }

  save(user: string, p: Profile, { mirror = true } = {}) {
    const file = this.file(user);
    atomic(file, p);
    this.onChange?.(user, p);
    if (!mirror) return;
    // Mirror only validated procedures, never a second conversation log.
    const backup = file + '.memory';
    if (!p.skills.length && !p.archive?.length) fs.rmSync(backup, { force: true });
    else atomic(backup, { skills: p.skills, archive: p.archive, rejected: p.rejected });
  }

  recover(user: string) {
    const file = this.file(user);
    if (!fs.existsSync(file) || !fs.existsSync(file + '.memory')) return '復旧対象がありません。';
    try { this.read(user); return '正常な学習データは上書きできません。'; }
    catch (error) { if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error; }
    const backup = JSON.parse(fs.readFileSync(storageRoot(file + '.memory', true), 'utf8')) as SkillMirror;
    this.save(user, restoreMirror(backup));
    return '手順を復旧しました。再現テストに合格した手順は自動で利用します。';
  }

  forget(user: string) {
    this.onChange?.(user);
    const file = this.file(user);
    fs.rmSync(file + '.memory', { force: true });
    fs.rmSync(file, { force: true });
  }
}
