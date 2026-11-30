import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPS_COMMANDS } from './ops-commands.js';

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

/** Development CLI scripts: `tsx [--env-file-if-exists=...] src/<path>.ts [subcommand]`. */
const devClis = Object.entries(pkg.scripts).flatMap(([name, script]) => {
  const m = /^tsx (?:--env-file-if-exists=\S+ )?src\/(\S+)\.ts(?: (\S+))?$/.exec(script);
  return m ? [{ name, module: `./${m[1]}.js`, args: m[2] ? [m[2]] : [] }] : [];
});

describe('ops command table', () => {
  it('finds the development CLI scripts', () => {
    expect(devClis.length).toBeGreaterThan(20);
  });

  it('has a production entry for every development CLI script, with the same module and subcommand', () => {
    for (const cli of devClis) {
      expect(OPS_COMMANDS[cli.name], cli.name).toEqual({ module: cli.module, args: cli.args });
    }
  });

  it('has no entry without a development script, and every module exists', () => {
    const names = new Set(devClis.map((c) => c.name));
    for (const [name, command] of Object.entries(OPS_COMMANDS)) {
      expect(names.has(name), name).toBe(true);
      expect(
        existsSync(resolve(import.meta.dirname, command.module.replace(/\.js$/, '.ts'))),
        name,
      ).toBe(true);
    }
  });
});
