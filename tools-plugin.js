import { toolsFor } from './src/tools.js';

// Строка пресета: даёт инструменты только сессиям своей роли.
export const name = 'dsh-agent-tools';
export const inject = ['tools', 'dshAgentTasks', 'dshAgentHost'];

export function apply(ctx, { role }) {
  for (const definition of toolsFor(role, ctx.dshAgentTasks, ctx.dshAgentHost)) ctx.tools.register(definition);
}
