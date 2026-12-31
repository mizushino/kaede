import { createInterface, type Key } from 'node:readline';
import { type Readable, Writable } from 'node:stream';
import { selectionMenu } from './select.js';

export interface ConsoleIO {
  print(message: string): void;
  read(prompt: string, hidden?: boolean): Promise<string | undefined>;
  select?(label: string, captions: readonly string[], initial: number): Promise<string | undefined>;
}

export class Cancelled extends Error {}
// Only explicitly authored error messages may be shown to the operator.
// Parser, filesystem and Git errors can contain secrets or file contents.
export class OperatorError extends Error {}

export function terminal(stdin: Readable & { isTTY?: boolean } = process.stdin, stdout: Writable & { isTTY?: boolean } = process.stdout) {
  let hidden = true;
  let queued = 0;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: !!stdin.isTTY, historySize: 0 });
  rl.on('SIGINT', () => rl.close());
  // A single paste may contain several answers. readline echoes an entire
  // chunk synchronously, before an async wizard can ask the next question.
  // Mute at the first newline and only resume when the next field is known.
  rl.on('line', () => { hidden = true; queued++; });
  const stream = rl[Symbol.asyncIterator]();
  async function nextLine() {
    const next = await stream.next();
    if (!next.done) queued--;
    return next.done ? undefined : next.value;
  }

  // Keep a single readline stream for menus, text and secrets. A paste may
  // already have queued lines for the next question.
  async function select(label: string, captions: readonly string[], initial: number) {
    hidden = true;
    rl.setPrompt('');
    const menu = selectionMenu(stdout, label, captions, initial);
    let back = false;
    const navigate = (_: string, key: Key) => {
      if (queued) return;
      if (key.name === 'up') menu.move(-1);
      if (key.name === 'down') menu.move(1);
      if (key.name === 'left') {
        back = true;
        rl.write(null, { name: 'return' });
      }
    };
    stdin.on('keypress', navigate);
    try {
      for (;;) {
        const line = await nextLine();
        if (back) return ':back';
        if (line === undefined || line === ':back' || line === ':cancel' || line === ':clear') return line;
        // Never let invisible typed or pasted shortcuts override the highlighted choice.
        if (line === '') return String(menu.index + 1);
        menu.draw('文字入力は不要です。↑↓ で選び、Enter で決定します。');
      }
    } finally {
      stdin.off('keypress', navigate);
      menu.clear();
    }
  }
  return {
    select: stdin.isTTY && stdout.isTTY ? select : undefined,
    print(message: string) { stdout.write(message + '\n'); },
    async read(prompt: string, secret = false) {
      // Only the answer line should be redrawn while editing in a terminal.
      rl.setPrompt(prompt.slice(prompt.lastIndexOf('\n') + 1) + ' > ');
      stdout.write(prompt + ' > ');
      hidden = secret || queued > 0;
      const muted = hidden;
      try {
        return await nextLine();
      } finally {
        hidden = true;
        if (muted || !stdin.isTTY) stdout.write('\n');
      }
    },
    close() { rl.close(); },
  };
}

export type Choice = string | readonly [value: string, caption: string];

type Options = {
  initial?: string;
  hidden?: boolean;
  choices?: readonly Choice[];
  yesNo?: boolean;
  custom?: boolean;
  check?: (value: string) => boolean;
  clearable?: boolean;
};

export type Ask = (label: string, options?: Options) => Promise<string>;

export function displayValue(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 80);
}

// A separate answer for custom input lets :back return to the menu.
const manual = Symbol('manual');
type Answer = string | typeof manual;

class Previous extends Error {}

// Recompute dependent questions from prior answers rather than mutating a live
// configuration. A changed answer discards everything downstream of it.
export async function dialog<T>(io: ConsoleIO, collect: (ask: Ask, print: ConsoleIO['print']) => Promise<T>) {
  const answers: Answer[] = [];
  io.print(io.select
    ? '↑↓ で選択、Enter で決定、← で前へ、Ctrl+C で中止します。入力欄では :back で戻れます。\n'
    : 'Enter で既定値を使用、:back で前へ、:cancel で中止します。\n');
  for (;;) {
    let cursor = 0;
    const print = (message: string) => { if (cursor >= answers.length) io.print(message); };
    const read = async (label: string, { initial = '', choices, check, hidden, clearable, yesNo, custom }: Options): Promise<Answer> => {
      if (cursor < answers.length) return answers[cursor++];
      const options: readonly Choice[] | undefined = yesNo && io.select ? [['y', 'はい'], ['n', 'いいえ']] : choices;
      const items = options?.map<readonly [Answer, string]>(item => typeof item === 'string' ? [item, item] : item);
      if (items && initial && !items.some(([id]) => id === initial)) items.push([initial, '現在の設定を維持']);
      if (custom) items?.push([manual, 'その他（手入力）']);
      const index = items?.findIndex(([id]) => id === initial) ?? -1;
      const current = index >= 0 ? ' [' + (index + 1) + ']' : initial && !hidden ? ' [' + displayValue(initial) + ']' : '';
      const hint = hidden ? (initial ? '（非表示、空欄で維持）' : '（非表示）') : '';
      const answer = (items ? '番号' : label + (yesNo ? ' (y/n)' : '')) + current + hint +
        (initial && clearable ? '（:clear で解除）' : '');
      const captions = items?.map(([, caption]) => displayValue(caption));
      const list = !io.select && captions?.map((caption, i) => '  ' + (i + 1) + ') ' + caption);
      let prompt = list ? [label, ...list, answer].join('\n') : answer;
      for (;;) {
        const line = (io.select && captions ? await io.select(label, captions, index) : await io.read(prompt, hidden))?.trim();
        prompt = answer;
        if (line === undefined || line === ':cancel') throw new Cancelled();
        if (line === ':back') {
          if (!answers.length) { io.print('最初の項目です。'); continue; }
          if (!io.select || !items) io.print('');
          answers.pop();
          throw new Previous();
        }
        let value: Answer = clearable && line === ':clear' ? '' : line || initial;
        let selected: string | undefined;
        if (yesNo) {
          if (/^(yes|y|はい)$/i.test(value)) value = 'y';
          if (/^(no|n|いいえ)$/i.test(value)) value = 'n';
        }
        if (items) {
          const item = /^[0-9０-９]+$/.test(line) ? items[Number(line.normalize('NFKC')) - 1]
            : items.find(([id]) => id === value) ?? items.find(([, caption]) => caption === value);
          if (!item) { io.print(io.select ? '一覧から選んでください。' : '一覧の番号を選んでください。'); continue; }
          value = item[0];
          selected = item[1];
        }
        if (line.includes('\0') || (yesNo && value !== 'y' && value !== 'n') ||
            (value !== manual && check && !check(value))) {
          io.print('入力内容を確認して、もう一度入力してください。');
          continue;
        }
        if (io.select && selected !== undefined) io.print('✓ ' + label + '　' + displayValue(selected));
        io.print('');
        answers.push(value);
        ++cursor;
        return value;
      }
    };
    const ask: Ask = async (label, options = {}) => {
      const answer = await read(label, options);
      if (answer !== manual) return answer;
      return ask(label + '（手入力）', { check: v => !!v && options.check?.(v) !== false });
    };
    try { return await collect(ask, print); }
    catch (error) { if (!(error instanceof Previous)) throw error; }
  }
}

export function yesNo(ask: Ask, label: string, initial = false) {
  return ask(label, { initial: initial ? 'y' : 'n', yesNo: true }).then(answer => answer === 'y');
}
