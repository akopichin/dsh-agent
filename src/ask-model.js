const CODEX = 'openai-codex';

/** Модель Codex: первая подходящая из chosen (что уже выбрал владелец), иначе первая в каталоге DSH. */
export async function codexModel(llm, chosen) {
  const known = chosen.find((model) => model?.provider === CODEX);
  if (known) return known;
  const [first] = await llm.listModels(CODEX).catch(() => []);
  if (!first) throw new Error('в DSH не подключён Codex');
  return { provider: CODEX, model: first.id };
}

/** Один вопрос модели DSH без разговора и инструментов. Возвращает текст ответа. */
export async function askModel(llm, model, { system, text, signal }) {
  let answer = '';
  let ending = null;
  for await (const chunk of llm.stream({ ...model, system, messages: [{ role: 'user', content: [{ type: 'text', text }] }], signal })) {
    if (chunk.type === 'text-delta') answer += chunk.text;
    if (chunk.type === 'finish') ending = chunk.reason;
  }
  if (ending?.kind !== 'stop') throw new Error(ending?.failure?.message ?? `ответ модели оборвался: ${ending?.kind ?? 'нет конца'}`);
  return answer;
}
