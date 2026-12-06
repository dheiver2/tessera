// Agente codemode: o modelo tem uma ferramenta só, run_js, que roda JavaScript na sandbox local
// (node --permission) e devolve o que o programa imprimiu. Ele usa isso para rodar o próprio
// código e calcular valores antes de responder. Ideia do Code Mode da Cloudflare (o modelo
// escreve código em vez de chamar ferramentas uma a uma), sem Cloudflare: roda on-premises.
import { runScript } from './sandbox.mjs';

export const CODEMODE_SYSTEM = [
  'You solve the task below. You have one tool, run_js: it runs a Node.js script in a sandbox',
  '(no files, no network, no child processes) and returns what the script printed.',
  'Use it before answering: compute any value the question asks about instead of working it out in your head.',
  'When the task asks for code: run it on every example in the task, then write at least 6 more tests of',
  'your own for the edge cases the task text mentions or implies (empty input, signs, limits and overflow,',
  'ties, rounding, Unicode, ordering rules), work out each expected value from the task text, and fix the',
  'code until every test passes. Do not stop after the examples alone.',
  'Then give the final answer exactly in the format the task asks for, without mentioning the tool.',
].join('\n');

const TOOL = {
  type: 'function',
  function: {
    name: 'run_js',
    description: 'Run a Node.js script in a sandbox and return its printed output (console.log).',
    parameters: { type: 'object', properties: { code: { type: 'string', description: 'The full script.' } }, required: ['code'] },
  },
};

// Uma rodada do agente. chat(messages, tools) devolve a mensagem do modelo (formato OpenAI).
// Na última volta não há ferramenta e vai um pedido explícito da resposta final.
// Motivo (06/dez/2026): no titan, hard-lucro-2 chegou à última volta e voltou vazio; sem
// resposta, a tarefa conta como errada. Se ainda vier vazio, vale o último texto que o modelo
// escreveu numa volta anterior.
export const FINAL_NUDGE = 'Stop using tools now. Give your final answer, in exactly the format the task asks for.';

export async function runCodemode(prompt, { chat, maxTurns = 8, timeoutMs = 5000, retryDelayMs = 2000 } = {}) {
  const messages = [{ role: 'system', content: CODEMODE_SYSTEM }, { role: 'user', content: prompt }];
  let runs = 0;
  let lastText = '';
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const last = turn === maxTurns - 1;
    if (last) messages.push({ role: 'user', content: FINAL_NUDGE });
    // Uma falha do gateway no meio não joga fora o trabalho: tenta de novo uma vez e, se
    // falhar de novo, devolve o último texto que já tinha (ou propaga o erro, sem texto).
    let msg;
    try { msg = await chat(messages, last ? null : [TOOL]); } catch (e) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
      try { msg = await chat(messages, last ? null : [TOOL]); } catch (e2) {
        if (lastText) return { answer: lastText, turns: turn + 1, runs };
        throw e2;
      }
    }
    const calls = msg?.tool_calls ?? [];
    const text = String(msg?.content ?? '').trim();
    if (text) lastText = text;
    if (!calls.length) return { answer: text || lastText, turns: turn + 1, runs };
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    for (const c of calls) {
      let code = '';
      try { code = JSON.parse(c.function?.arguments ?? '{}').code ?? ''; } catch { code = ''; }
      const r = code ? runScript(code, { timeoutMs }) : { stdout: '', stderr: 'no code given', timedOut: false };
      runs += 1;
      const out = r.timedOut ? 'timed out' : [r.stdout, r.stderr && `stderr:\n${r.stderr}`].filter(Boolean).join('\n') || '(printed nothing)';
      messages.push({ role: 'tool', tool_call_id: c.id, content: out });
    }
  }
  return { answer: lastText, turns: maxTurns, runs };
}

// Chamada ao gateway (API compatível com OpenAI).
export function gatewayChat({ baseUrl, key, model, params = {}, maxTokens = 4096, timeoutMs = 120_000 }) {
  return async (messages, tools) => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, ...(tools ? { tools } : {}), ...params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`gateway answered ${res.status}`);
    return (await res.json()).choices?.[0]?.message ?? {};
  };
}
