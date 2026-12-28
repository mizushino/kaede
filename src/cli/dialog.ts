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

type Options = {
  initial?: string;
  hidden?: boolean;
  choices?: string[];
  check?: (value: string) => boolean;
  clearable?: boolean;
};

type Ask = (label: string, options?: Options) => Promise<string>;

class Previous extends Error {}

// Recompute dependent questions from prior answers rather than mutating a live
// configuration. A changed answer discards everything downstream of it.
export async function dialog<T>(io: ConsoleIO, collect: (ask: Ask) => Promise<T>) {
  const answers: string[] = [];
  io.print('Enter で既定値を使用、:back で前へ、:cancel で中止します。');
  for (;;) {
    let cursor = 0;
    const ask: Ask = async (label, { initial = '', choices, check, hidden, clearable } = {}) => {
      if (cursor < answers.length) return answers[cursor++];
      const current = initial && !hidden ? ' [' + initial.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80) + ']' : '';
      const hint = hidden ? (initial ? '（非表示、空欄で維持）' : '（非表示）') : '';
      const text = label + (choices ? ' (' + choices.join('/') + ')' : '') + current + hint +
        (initial && clearable ? '（:clear で解除）' : '');
      for (;;) {
        const line = (await io.read(text, hidden))?.trim();
        if (line === undefined || line === ':cancel') throw new Cancelled();
        if (line === ':back') {
          if (!answers.length) { io.print('最初の項目です。'); continue; }
          answers.pop();
          throw new Previous();
        }
        let value = clearable && line === ':clear' ? '' : line || initial;
        if (choices?.join('/') === 'y/n') {
          if (/^(yes|y|はい)$/i.test(value)) value = 'y';
          if (/^(no|n|いいえ)$/i.test(value)) value = 'n';
        }
        if ((choices && !choices.includes(value)) || (check && !check(value))) {
          io.print('入力内容を確認して、もう一度入力してください。');
          continue;
        }
        answers.push(value);
        ++cursor;
        return value;
      }
    };
    try { return await collect(ask); }
    catch (error) { if (!(error instanceof Previous)) throw error; }
  }
}

export function yesNo(ask: Ask, label: string, initial = false) {
  return ask(label, { initial: initial ? 'y' : 'n', choices: ['y', 'n'] }).then(answer => answer === 'y');
}
