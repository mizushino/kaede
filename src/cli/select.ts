import { clearScreenDown, cursorTo, moveCursor } from 'node:readline';
import type { Writable } from 'node:stream';

type Screen = Writable & { columns?: number; rows?: number };

// Keep each row on one terminal line, allowing two cells for Japanese text.
function fit(text: string, width: number) {
  let result = '';
  for (const char of text) {
    width -= char.codePointAt(0)! < 128 ? 1 : 2;
    if (width < 0) return result + '…';
    result += char;
  }
  return result;
}

export function selectionMenu(out: Screen, label: string, choices: readonly string[], initial: number) {
  const accent = (text: string) => process.env.NO_COLOR || process.env.TERM === 'dumb'
    ? text : '\x1b[1;36m' + text + '\x1b[0m';
  let selected = Math.max(0, initial);
  let height = 0;
  function clear() {
    if (!height) return;
    cursorTo(out, 0);
    moveCursor(out, 0, 1 - height);
    clearScreenDown(out);
    height = 0;
  }
  function draw(hint = '↑↓ 選択  Enter 決定  ← 戻る') {
    clear();
    const width = Math.max(1, (out.columns || 80) - 3);
    const size = Math.max(1, Math.min(8, (out.rows || 24) - 4, choices.length));
    const top = Math.max(0, Math.min(selected - Math.floor(size / 2), choices.length - size));
    const rows = [accent(fit('◆ ' + label, width))];
    for (let i = top; i < top + size; i++) {
      const text = fit(choices[i], width - 4);
      rows.push(i === selected ? accent('  › ' + text) : '    ' + text);
    }
    const position = size < choices.length ? `  ${selected + 1}/${choices.length}` : '';
    rows.push(fit('  ' + hint + position, width));
    out.write(rows.join('\n'));
    height = rows.length;
  }
  draw();
  return {
    get index() { return selected; },
    draw,
    move(step: number) {
      selected = (selected + step + choices.length) % choices.length;
      draw();
    },
    clear,
  };
}
