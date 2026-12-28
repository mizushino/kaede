import { readText } from './customization.js';
import { workspacePath } from './workspace_paths.js';
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

export interface PromptFile {
  name: string;
  description?: string;
  content: string;
  filePath: string;
  agent?: string;
  model?: string;
  tools?: string[];
  argumentHint?: string;
}

export class PromptLoader {
  private prompts = new Map<string, PromptFile>();
  private readonly root: string;
  private promptDirs: string[];

  constructor(promptsDir?: string, workspaceDir = process.env.WORKSPACE_DIR || './workspace') {
    // Default to {WORKSPACE}/.github/prompts plus {WORKSPACE}/prompts.
    this.root = path.resolve(workspaceDir);
    const defaultDirs = [
      path.join(workspaceDir, '.github/prompts'),
      path.join(workspaceDir, 'prompts'),
      path.join(workspaceDir, 'prompts', 'commands'),
    ];
    this.promptDirs = promptsDir
      ? [path.resolve(promptsDir)]
      : defaultDirs.map(dir => path.resolve(dir));
  }

  /**
   * Load all .prompt.md files from the configured prompt directories.
   */
  async loadPrompts(): Promise<Map<string, PromptFile>> {
    this.prompts.clear();

    let loadedDirectoryCount = 0;

    for (const promptDir of this.promptDirs) {
      try { workspacePath(this.root, promptDir); } catch { continue; }
      if (!fs.existsSync(promptDir)) {
        logger.log(`[PROMPTS] Directory not found: ${promptDir}`);
        continue;
      }

      loadedDirectoryCount += 1;

      try {
        const files = fs.readdirSync(promptDir);
        const promptFiles = files.filter(file => file.endsWith('.prompt.md'));

        for (const file of promptFiles) {
          const filePath = path.join(promptDir, file);
          try {
            const prompt = await this.parsePromptFile(filePath);
            const existing = this.prompts.get(prompt.name);
            if (existing) {
              logger.log(`[PROMPTS] Overriding: ${prompt.name} (${existing.filePath} -> ${filePath})`);
            }
            this.prompts.set(prompt.name, prompt);
            logger.log(`[PROMPTS] Loaded: ${prompt.name} (${filePath})`);
          } catch (err) {
            logger.error(`[PROMPTS] Failed to parse ${file}:`, err);
          }
        }
      } catch (err) {
        logger.error(`[PROMPTS] Failed to load prompts from ${promptDir}:`, err);
      }
    }

    logger.log(`[PROMPTS] Loaded ${this.prompts.size} prompt(s) from ${loadedDirectoryCount} director${loadedDirectoryCount === 1 ? 'y' : 'ies'}`);
    return this.prompts;
  }

  /**
   * Parse YAML frontmatter from markdown content
   */
  private parseFrontmatter(content: string): { data: Record<string, unknown>; content: string } {
    const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
    const match = content.match(frontmatterRegex);

    if (!match) {
      return { data: {}, content };
    }

    const [, yamlContent, markdownContent] = match;
    const data: Record<string, unknown> = {};

    // Simple YAML parser for basic key-value pairs
    const lines = yamlContent.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const colonIndex = trimmed.indexOf(':');
      if (colonIndex === -1) continue;

      const key = trimmed.substring(0, colonIndex).trim();
      let value = trimmed.substring(colonIndex + 1).trim();

      // Remove quotes if present
      if ((value.startsWith("'") && value.endsWith("'")) || 
          (value.startsWith('"') && value.endsWith('"'))) {
        value = value.substring(1, value.length - 1);
      }

      data[key] = value;
    }

    return { data, content: markdownContent };
  }

  /**
   * Parse a single .prompt.md file
   */
  private async parsePromptFile(filePath: string): Promise<PromptFile> {
    const content = readText(this.root, filePath, 64 * 1024);
    const parsed = this.parseFrontmatter(content);

    // Use frontmatter name if available, otherwise use filename without extension
    const fileName = path.basename(filePath, '.prompt.md');
    const name = (parsed.data.name as string) || fileName;

    return {
      name,
      description: parsed.data.description as string | undefined,
      content: parsed.content.trim(),
      filePath,
      agent: parsed.data.agent as string | undefined,
      model: parsed.data.model as string | undefined,
      tools: parsed.data.tools as string[] | undefined,
      argumentHint: parsed.data['argument-hint'] as string | undefined,
    };
  }

  /**
   * Get a prompt by name
   */
  getPrompt(name: string): PromptFile | undefined {
    return this.prompts.get(name);
  }

  /**
   * Get all loaded prompts
   */
  getAllPrompts(): PromptFile[] {
    return Array.from(this.prompts.values());
  }

  /**
   * Reload prompts (useful for hot-reload)
   */
  async reload(): Promise<void> {
    await this.loadPrompts();
  }
}
