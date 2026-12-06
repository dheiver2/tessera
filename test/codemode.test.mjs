// Bateria do agente codemode e da sandbox que ele usa.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { runCodemode } from '../src/codemode.mjs';
import { runScript } from '../src/sandbox.mjs';
import { buildCommand, cascade, delegateAsync } from '../src/bridge.mjs';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const call = (id, code) => ({ id, type: 'function', function: { name: 'run_js', arguments: JSON.stringify({ code }) } });

test('sandbox: sem rede, sem processos filhos, sem escrita, ambiente limpo', () => {
  assert.match(runScript('fetch("https://example.com").then(()=>console.log("OK")).catch(()=>console.log("BLOQUEADO"))', { timeoutMs: 8000 }).stdout, /BLOQUEADO/);
  assert.match(runScript('require("child_process").execSync("echo oi")').stderr, /ERR_ACCESS_DENIED/);
  assert.match(runScript('require("fs").writeFileSync("x.txt","a")').stderr, /ERR_ACCESS_DENIED/);
  assert.ok(!/KEY|TOKEN|PATH=/.test(runScript('console.log(JSON.stringify(process.env))').stdout));
});

test('sandbox: erro de sintaxe aparece no stderr; saída gigante não derruba', () => {
  assert.match(runScript('function (').stderr, /SyntaxError/);
  const big = runScript('for (let i = 0; i < 1e6; i++) console.log("x".repeat(50))', { timeoutMs: 8000 });
  assert.ok(big.stdout.length <= 4100, 'saída cortada');
});

test('codemode: resposta direta sem ferramenta; várias chamadas na mesma volta; argumento inválido', async () => {
  const direto = await runCodemode('p', { chat: async () => ({ content: 'pronto' }) });
  assert.deepEqual([direto.answer, direto.runs], ['pronto', 0]);
  const vistos = [];
  const r = await runCodemode('p', { chat: async (m) => {
    if (m.at(-1).role !== 'tool') return { content: null, tool_calls: [call('a', 'console.log(1)'), call('b', 'console.log(2)'), { id: 'c', type: 'function', function: { name: 'run_js', arguments: '{quebrado' } }] };
    vistos.push(...m.filter((x) => x.role === 'tool').map((x) => x.content.trim()));
    return { content: 'fim' };
  } });
  assert.equal(r.runs, 3);
  assert.deepEqual(vistos, ['1', '2', 'stderr:\nno code given']);
});

test('codemode: gateway falha no meio; tenta de novo uma vez e não perde o que já tinha', async () => {
  let n = 0;
  const r = await runCodemode('p', { chat: async (m) => {
    n += 1;
    if (n === 2) throw new Error('gateway answered 503');
    return m.at(-1).role === 'tool' ? { content: 'resposta' } : { content: '', tool_calls: [call('a', 'console.log(1)')] };
  }, retryDelayMs: 0 });
  assert.equal(r.answer, 'resposta');
});

test('codemode: CLI de ponta a ponta com gateway falso; erro do gateway sai com código 1', async () => {
  let status = 200;
  const srv = createServer((req, res) => { let b = ''; req.on('data', (x) => { b += x; }); req.on('end', () => {
    const body = JSON.parse(b); res.statusCode = status; res.setHeader('content-type', 'application/json');
    const ultimo = body.messages.at(-1);
    res.end(JSON.stringify({ choices: [{ message: ultimo.role === 'tool' ? { content: `valor ${ultimo.content.trim()}` } : { content: '', tool_calls: [call('a', 'console.log(6*7)')] } }] }));
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const cli = fileURLToPath(new URL('../bin/codemode-agent.mjs', import.meta.url));
  const run = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [cli], { env: { ...process.env, TESSERA_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, TESSERA_KEY_ENV: 'K', K: 'k', TESSERA_MODEL: 'm' } });
    let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err })); p.stdin.end('quanto é 6*7?');
  });
  try {
    const ok = await run();
    assert.deepEqual([ok.code, ok.out.trim()], [0, 'valor 42']);
    status = 500;
    const ruim = await run();
    assert.equal(ruim.code, 1);
    assert.match(ruim.err, /gateway answered 500/);
  } finally { srv.close(); }
});

test('buildCommand: opções do Hermes enxuto não vazam para os outros agentes', () => {
  const h = { hermesIgnoreRules: true, hermesToolsets: 'terminal', hermesMaxTokens: 4096 };
  for (const a of ['claude', 'codex', 'openclaw']) {
    const c = buildCommand(a, 'p', { harness: h });
    assert.ok(!('HERMES_MAX_TOKENS' in c.env) && !c.args.includes('--ignore-rules'), a);
  }
});

test('codemode: falha duas vezes seguidas sem texto ainda propaga o erro; com texto, devolve o texto', async () => {
  await assert.rejects(runCodemode('p', { chat: async () => { throw new Error('gateway answered 502'); }, retryDelayMs: 0 }), /502/);
  let n = 0;
  const r = await runCodemode('p', { chat: async () => { n += 1; if (n === 1) return { content: 'rascunho', tool_calls: [call('a', 'console.log(1)')] }; throw new Error('gateway answered 502'); }, retryDelayMs: 0 });
  assert.equal(r.answer, 'rascunho');
});

// Agente falso que responde `text`, declara `ran` execuções no stderr e anota a chamada.
const fake = (dir, name, text, ran = null, ms = 0) => {
  const f = join(dir, `${name}.cjs`);
  writeFileSync(f, `require('fs').appendFileSync(${JSON.stringify(join(dir, 'calls'))}, ${JSON.stringify(name + '\n')});
${ran == null ? '' : `process.stderr.write('tessera: ran-code=${ran} turns=2\\n');`}
setTimeout(() => process.stdout.write(${JSON.stringify(text)}), ${ms});`);
  return `node ${f} #`;
};
const chamados = (dir) => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) : []);
const limpar = () => { for (const a of ['CLAUDE', 'CODEX', 'OPENCLAW', 'HERMES', 'CODEMODE']) delete process.env[`TESSERA_${a}_CMD`]; };

test('delegateAsync: lê a evidência de execução declarada no stderr', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tessera-cm-'));
  process.env.TESSERA_CODEMODE_CMD = fake(root, 'codemode', '42', 3);
  try { const t = await delegateAsync({ root, agent: 'codemode', prompt: 'p' }); assert.equal(t.ranCode, 3); } finally { limpar(); }
});

test('cascata com fastSelfChecks: resposta executada sem teste externo volta direto; sem execução, segue para os outros', async () => {
  const semTeste = Object.assign(async () => ({ pass: false, skipped: true, detail: 'no tests' }), { ready: Promise.resolve(false) });
  let root = mkdtempSync(join(tmpdir(), 'tessera-cm-'));
  process.env.TESSERA_CODEMODE_CMD = fake(root, 'codemode', '3', 1, 200);
  process.env.TESSERA_CLAUDE_CMD = fake(root, 'claude', '2');
  process.env.TESSERA_CODEX_CMD = fake(root, 'codex', '2');
  try {
    const res = await cascade({ root, prompt: 'p', agents: ['codemode', 'claude', 'codex'], fast: 'codemode', synthesizer: 'claude', verify: semTeste, softVerify: true, fastSelfChecks: true });
    assert.equal(res.final.selectedBy, 'fast-executed');
    assert.equal(res.final.output.trim(), '3');
    assert.deepEqual(chamados(root), ['codemode'], 'ninguém mais foi chamado');
  } finally { limpar(); }
  root = mkdtempSync(join(tmpdir(), 'tessera-cm-'));
  process.env.TESSERA_CODEMODE_CMD = fake(root, 'codemode', '3', 0);
  process.env.TESSERA_CLAUDE_CMD = fake(root, 'claude', '2');
  process.env.TESSERA_CODEX_CMD = fake(root, 'codex', '2');
  try {
    const res = await cascade({ root, prompt: 'p', agents: ['codemode', 'claude', 'codex'], fast: 'codemode', synthesizer: 'claude', verify: semTeste, softVerify: true, fastSelfChecks: true, quorum: 2 });
    assert.notEqual(res.final.selectedBy, 'fast-executed');
    assert.ok(chamados(root).includes('codex'));
  } finally { limpar(); }
});

test('cascata com fastSelfChecks: teste externo reprovado ainda manda para os outros', async () => {
  const reprova = Object.assign(async (t) => ({ pass: t.trim() === '2', detail: 'generated tests: 1/3' }), { ready: Promise.resolve(true) });
  const root = mkdtempSync(join(tmpdir(), 'tessera-cm-'));
  process.env.TESSERA_CODEMODE_CMD = fake(root, 'codemode', '3', 4);
  process.env.TESSERA_CLAUDE_CMD = fake(root, 'claude', '2');
  process.env.TESSERA_CODEX_CMD = fake(root, 'codex', '9');
  try {
    const res = await cascade({ root, prompt: 'p', agents: ['codemode', 'claude', 'codex'], fast: 'codemode', synthesizer: 'claude', verify: reprova, softVerify: true, fastSelfChecks: true });
    assert.equal(res.final.selectedBy, 'verify');
    assert.equal(res.final.agent, 'claude');
  } finally { limpar(); }
});
