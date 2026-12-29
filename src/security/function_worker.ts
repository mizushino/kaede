// This process has no bot environment, secrets or access to the workspace.
// Both metadata discovery and execution load the exact source supplied on stdin.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { z } from 'zod';

const input: Buffer[] = [];
for await (const chunk of process.stdin) input.push(chunk);
const { source, typescript, tool, args } = JSON.parse(Buffer.concat(input).toString('utf8'));
const zodUrl = import.meta.resolve('zod');
// Resolve bare 'zod' for the in-memory module without searching the workspace.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'zod') return { url: zodUrl, shortCircuit: true };
    return next(specifier, context);
  },
});

interface LocalTool {
  name: string;
  description: string;
  parameters: unknown;
  discord?: 'add_reaction' | 'remove_reaction' | 'edit_message' | 'api';
  handler: (args: unknown) => unknown;
}

async function execute() {
  const code = typescript ? stripTypeScriptTypes(source) : source;
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const tools: LocalTool[] = mod.createTools(Object.freeze({}));
  if (!Array.isArray(tools) || tools.length > 64) throw new Error('Invalid function definition');
  if (tool === undefined) {
    const result = tools.map(({ name, description, parameters, handler }) => {
      if (typeof handler !== 'function') throw new Error('Missing tool handler');
      return {
        name, description,
        parameters: parameters instanceof z.ZodType ? z.toJSONSchema(parameters, { io: 'input' }) : parameters,
      };
    });
    return { result };
  }
  const selected = tools.find(item => item.name === tool);
  if (!selected) throw new Error('Unknown function tool');
  const result = await selected.handler(args);
  // Keep the opt-in separate from ordinary handler output (e.g. third-party JSON).
  return { result: result ?? null, discord: selected.discord };
}

// Reserve stdout for one bounded JSON reply. Do not forward function logs.
console.log = console.info = console.debug = console.error;
try {
  process.stdout.write(JSON.stringify(await execute()));
} catch {
  process.exitCode = 1;
}
