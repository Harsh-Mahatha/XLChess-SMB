/* eslint-disable no-console -- command-line tool */
import { OPS_COMMANDS } from './ops-commands.js';

/**
 * Production entry point for the operator CLIs: `node dist/ops.js <command> [args]` (via `npm run ops -- ...`).
 * Rewrites process.argv to what the target CLI expects, then imports it; each CLI runs on import.
 */
const [name, ...rest] = process.argv.slice(2);
const command = name ? OPS_COMMANDS[name] : undefined;

if (!command) {
  if (name && name !== '--help' && name !== '-h') console.error(`Unknown command: ${name}\n`);
  console.log('Usage: npm run ops -- <command> [args]\n\nCommands:');
  for (const key of Object.keys(OPS_COMMANDS)) console.log(`  ${key}`);
  process.exit(name && name !== '--help' && name !== '-h' ? 2 : 0);
}

process.argv = [process.argv[0]!, process.argv[1]!, ...command.args, ...rest];
await import(command.module);
