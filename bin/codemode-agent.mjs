#!/usr/bin/env node
// CLI do agente codemode: pedido por stdin, resposta no stdout. Gateway por variáveis de ambiente
// (a Tessera preenche): TESSERA_BASE_URL, TESSERA_KEY_ENV (nome da variável com a chave),
// TESSERA_MODEL e TESSERA_MODEL_PARAMS (JSON extra no corpo).
import { runCodemode, gatewayChat } from '../src/codemode.mjs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const env = process.env;
const chat = gatewayChat({ baseUrl: env.TESSERA_BASE_URL, key: env[env.TESSERA_KEY_ENV ?? ''], model: env.TESSERA_MODEL, params: JSON.parse(env.TESSERA_MODEL_PARAMS || '{}') });
try {
  const r = await runCodemode(prompt.trim(), { chat });
  if (!r.answer) { console.error('codemode: no final answer'); process.exit(1); }
  process.stdout.write(`${r.answer}\n`);
  // Evidência para a Tessera: quantas vezes o código rodou na sandbox antes da resposta.
  console.error(`tessera: ran-code=${r.runs} turns=${r.turns}`);
} catch (e) { console.error(`codemode: ${e.message}`); process.exit(1); }
