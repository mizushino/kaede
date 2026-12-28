import { BudgetExceeded, control, limit, pricing } from './control.js';

// Reserve before I/O. Failed or interrupted calls keep their reservation if
// the provider cannot report usage. A provider can exceed our estimate.
export function reserve(env: NodeJS.ProcessEnv, bytes: number) {
  const run = control();
  const rates = pricing(env);
  const reservedInput = Math.ceil(bytes / 2);
  const reservedOutput = limit(env.GROWTH_OUTPUT_RESERVE, 2048, 1_000_000);
  if (!reservedOutput) throw new BudgetExceeded('output');
  const cost = (i: number, o: number) => Math.ceil(i*(rates.input ?? 0) + o*(rates.output ?? 0));
  const reservedCost = cost(reservedInput, reservedOutput);
  const day = run?.charge({ calls: 1, bytes, tokens: reservedInput+reservedOutput, micros: reservedCost,
    input: reservedInput, output: reservedOutput, estimated: 1, metered: 1 });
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
        input = reservedInput;
        output = Math.ceil(textBytes! / 2);
      }
      // Record overages even if they put this day over budget. Never replay
      // or accept a result after a configured limit has been exceeded.
      run.adjust(day, { input: input-reservedInput, output: output-reservedOutput,
        tokens: input+output-reservedInput-reservedOutput, estimated: actual ? -1 : 0,
        micros: cost(input, output)-reservedCost });
    },
  };
}
export type Meter = ReturnType<typeof reserve>;
