import { toolsFor } from './src/tools.js';

// Строка пресета: даёт инструменты только сессиям своей роли.
export const name = 'dsh-agent-tools';
export const inject = ['tools', 'systemPrompt', 'dshAgent'];

export function apply(ctx, { role }) {
  // Список стоит в тексте роли: он виден всегда, и после сжатия разговора тоже.
  if (role === 'main') ctx.systemPrompt.variable('memory', () => ctx.dshAgent.memory.list());
  for (const definition of toolsFor(role, ctx.dshAgent)) ctx.tools.register(definition);
}
