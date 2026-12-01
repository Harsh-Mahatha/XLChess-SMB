/**
 * Operator commands runnable on a deployed server with plain `node` (no tsx, no dev dependencies):
 *   npm run ops -- <command> [args]        e.g. npm run ops -- workflow:retry --opportunity <id>
 * Each entry mirrors the `npm run <command>` development script of the same name in apps/api/package.json
 * (a test keeps the two in step). `module` is relative to this file; `args` are prepended to the user's args.
 */
export interface OpsCommand {
  module: string;
  args: readonly string[];
}

export const OPS_COMMANDS: Readonly<Record<string, OpsCommand>> = {
  'config:validate': { module: './config/cli.js', args: [] },
  'research:build': { module: './research/cli.js', args: [] },
  'story:select': { module: './story/cli.js', args: [] },
  'candidates:generate': { module: './generation/cli.js', args: [] },
  'candidates:revise': { module: './generation/revise-cli.js', args: [] },
  'feedback:report': { module: './review/feedback-cli.js', args: [] },
  'metrics:report': { module: './metrics/cli.js', args: [] },
  'images:discover': { module: './images/cli.js', args: [] },
  'assets:verify': { module: './assets/cli.js', args: ['verify'] },
  'assets:purge': { module: './assets/cli.js', args: ['purge'] },
  'graphics:render': { module: './graphics/cli.js', args: [] },
  'publish:due': { module: './publishing/cli.js', args: ['due'] },
  'publish:one': { module: './publishing/cli.js', args: ['one'] },
  'schedule:tick': { module: './scheduling/cli.js', args: ['tick'] },
  'schedule:status': { module: './scheduling/cli.js', args: ['status'] },
  'schedule:preview': { module: './scheduling/cli.js', args: ['preview'] },
  'championship:sync': { module: './championship/cli.js', args: ['sync'] },
  'championship:status': { module: './championship/cli.js', args: ['status'] },
  'championship:register': { module: './championship/cli.js', args: ['register'] },
  'events:poll': { module: './events/cli.js', args: ['poll'] },
  'events:status': { module: './events/cli.js', args: ['status'] },
  'events:show': { module: './events/cli.js', args: ['show'] },
  'workflow:tick': { module: './workflow/cli.js', args: ['tick'] },
  'workflow:run': { module: './workflow/cli.js', args: ['run'] },
  'workflow:status': { module: './workflow/cli.js', args: ['status'] },
  'workflow:retry': { module: './workflow/cli.js', args: ['retry'] },
  'entries:add': { module: './operator/cli.js', args: ['add'] },
  'entries:list': { module: './operator/cli.js', args: ['list'] },
  'workers:pairing-code': { module: './workers/cli.js', args: ['pairing-code'] },
  'workers:list': { module: './workers/cli.js', args: ['list'] },
};
