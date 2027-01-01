import { control, pricing } from './control.js';

// Count each attempt before I/O. A failed or interrupted call with no
// reported usage or response remains unmetered in the monthly report.
export function startMeter(env: NodeJS.ProcessEnv, bytes: number) {
  const run = control();
  const rates = pricing(env);
  const day = run?.day();
  if (run && day) run.adjust(day, { calls: 1 });
  let input = 0, output = 0, actual = false, textBytes: number | undefined;
  return {
    usage(i?: number, o?: number) {
      if (i === undefined || o === undefined || !Number.isSafeInteger(i) || !Number.isSafeInteger(o) ||
          i < 0 || o < 0 || i+o === 0 || i+o > 1_000_000_000) return;
      input += i;
      output += o;
      actual = true;
    },
    response(text: string) { textBytes = Buffer.byteLength(text); },
    settle() {
      if (!run || !day || (!actual && textBytes === undefined)) return;
      if (!actual) {
        input = Math.ceil(bytes / 2);
        output = Math.ceil(textBytes! / 2);
      }
      // A configured zero rate is a known cost. Record coverage alongside
      // the amount so future changes to the settings cannot alter the report.
      const cost = rates.input === undefined || rates.output === undefined
        ? { unpriced: 1 }
        : { priced: 1, micros: Math.ceil(input * rates.input + output * rates.output) };
      run.adjust(day, { input, output, estimated: actual ? 0 : 1, metered: 1, ...cost });
    },
  };
}
export type Meter = ReturnType<typeof startMeter>;
