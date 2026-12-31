import { createInterface } from 'node:readline';
import { type Readable, Writable } from 'node:stream';

export interface ConsoleIO {
  print(message: string): void;
  read(prompt: string, hidden?: boolean): Promise<string | undefined>;
}

export class Cancelled extends Error {}
// Only explicitly authored error messages may be shown to the operator.
// Parser, filesystem and Git errors can contain secrets or file contents.
export class OperatorError extends Error {}

export function terminal(stdin: Readable & { isTTY?: boolean } = process.stdin, stdout: Writable = process.stdout) {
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
  return {
    print(message: string) { stdout.write(message + '\n'); },
    async read(prompt: string, secret = false) {
      const label = prompt + ' > ';
      rl.setPrompt(label);
      stdout.write(label);
      hidden = secret || queued > 0;
      const muted = hidden;
      try {
        const next = await stream.next();
        if (!next.done) queued--;
        return next.done ? undefined : next.value;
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
  compact?: boolean;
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
  io.print('Enter で既定値を使用、:back で前へ、:cancel で中止します。');
  for (;;) {
    let cursor = 0;
    const print = (message: string) => { if (cursor >= answers.length) io.print(message); };
    const read = async (label: string, { initial = '', choices, compact, check, hidden, clearable, yesNo, custom }: Options): Promise<Answer> => {
      if (cursor < answers.length) return answers[cursor++];
      const items = choices?.map<readonly [Answer, string]>(item => typeof item === 'string' ? [item, item] : item);
      if (items && initial && !items.some(([id]) => id === initial)) items.push([initial, '現在の設定を維持']);
      if (custom) items?.push([manual, 'その他（手入力）']);
      const index = items?.findIndex(([id]) => id === initial) ?? -1;
      if (items) {
        const list = items.map(([, caption], i) => '  ' + (i + 1) + ') ' + displayValue(caption)).join('\n');
        io.print(compact ? list : '\n' + list);
      }
      const current = index >= 0 ? ' [' + (index + 1) + ']' : initial && !hidden ? ' [' + displayValue(initial) + ']' : '';
      const hint = hidden ? (initial ? '（非表示、空欄で維持）' : '（非表示）') : '';
      const text = label + (yesNo ? ' (y/n)' : items ? '（番号）' : '') + current + hint +
        (initial && clearable ? '（:clear で解除）' : '');
      for (;;) {
        const line = (await io.read(text, hidden))?.trim();
        if (line === undefined || line === ':cancel') throw new Cancelled();
        if (line === ':back') {
          if (!answers.length) { io.print('最初の項目です。'); continue; }
          answers.pop();
          throw new Previous();
        }
        let value: Answer = clearable && line === ':clear' ? '' : line || initial;
        if (yesNo) {
          if (/^(yes|y|はい)$/i.test(value)) value = 'y';
          if (/^(no|n|いいえ)$/i.test(value)) value = 'n';
        }
        if (items) {
          const item = /^[0-9０-９]+$/.test(line) ? items[Number(line.normalize('NFKC')) - 1]
            : items.find(([id]) => id === value) ?? items.find(([, caption]) => caption === value);
          if (!item) { io.print('一覧の番号を選んでください。'); continue; }
          value = item[0];
        }
        if (line.includes('\0') || (yesNo && value !== 'y' && value !== 'n') ||
            (value !== manual && check && !check(value))) {
          io.print('入力内容を確認して、もう一度入力してください。');
          continue;
        }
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
