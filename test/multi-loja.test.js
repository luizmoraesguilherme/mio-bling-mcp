// Testes sem rede: o fetch do Bling é simulado. Rode com: node --test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SEGREDO = 'segredo-de-teste-com-mais-de-24-caracteres';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bling-mcp-'));
Object.assign(process.env, {
  MCP_SECRET: SEGREDO,
  DATA_DIR: dataDir,
  PUBLIC_URL: 'http://localhost',
  BLING_CLIENT_ID: 'mio-id', BLING_CLIENT_SECRET: 'mio-sec', EXPECTED_CNPJ: '61.102.078/0001-01',
  DAFERA_BLING_CLIENT_ID: 'daf-id', DAFERA_BLING_CLIENT_SECRET: 'daf-sec', DAFERA_EXPECTED_CNPJ: '56.022.380/0001-10',
});
const agora = Date.now();
fs.writeFileSync(path.join(dataDir, 'tokens.json'), JSON.stringify({ access_token: 'tok-mio', refresh_token: 'r', expires_in: 21600, obtained_at: agora }));
fs.writeFileSync(path.join(dataDir, 'tokens-dafera.json'), JSON.stringify({ access_token: 'tok-dafera', refresh_token: 'r', expires_in: 21600, obtained_at: agora }));

// Bling falso: responde conforme o token (cada token = uma empresa).
let cnpjDaDafera = '56.022.380/0001-10';
const chamadas = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (!u.hostname.includes('bling')) return realFetch(url, opts);
  const tok = (opts.headers?.Authorization || '').replace('Bearer ', '');
  chamadas.push({ tok, rota: u.pathname, query: u.search });
  const json = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (u.pathname.endsWith('/empresas/me/dados-basicos')) {
    return json({ data: tok === 'tok-mio' ? { nome: 'MIO', cnpj: '61.102.078/0001-01' } : { nome: 'DAFERA', cnpj: cnpjDaDafera } });
  }
  if (u.pathname.endsWith('/produtos')) {
    return json({ data: [
      { id: 1, codigo: 'A1', nome: 'Cinta 10t', preco: 100, precoCusto: 0, formato: 'S', estoque: { saldoVirtualTotal: 3 } },
      { id: 2, codigo: 'B2', nome: 'Rolete', preco: 50, precoCusto: 80, formato: 'S' },
      { id: 3, codigo: 'C3', nome: 'Kit cintas', preco: 300, precoCusto: 120, formato: 'E' },
    ] });
  }
  const m = u.pathname.match(/\/produtos\/(\d+)$/);
  if (m) return json({ data: { id: Number(m[1]), nome: 'x', preco: 300, pesoBruto: m[1] === '3' ? 2 : 0, pesoLiquido: 0, fornecedor: { precoCusto: 120 } } });
  return new Response('{}', { status: 404 });
};

const { server, LOJAS } = require('../server.js');
let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => server.close());

async function mcp(rota, method, params, headers = {}) {
  const res = await realFetch(base + rota, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const texto = (r) => JSON.parse(r.body.result.content[0].text);

test('duas lojas ativas', () => assert.deepStrictEqual(Object.keys(LOJAS).sort(), ['dafera', 'mio']));

test('rota antiga continua sendo a Mio, com as ferramentas de devolução', async () => {
  const r = await mcp(`/mcp/${SEGREDO}`, 'tools/list');
  const nomes = r.body.result.tools.map((t) => t.name);
  assert.ok(nomes.includes('preparar_devolucao'));
  assert.ok(!nomes.includes('listar_produtos'));
  const i = await mcp(`/mcp/${SEGREDO}`, 'initialize', {});
  assert.match(i.body.result.instructions, /Mio Peças/);
});

test('rota da Dafera só tem catálogo e nunca usa o token da Mio', async () => {
  const r = await mcp(`/mcp/${SEGREDO}/dafera`, 'tools/list');
  const nomes = r.body.result.tools.map((t) => t.name);
  assert.ok(nomes.includes('listar_produtos'));
  assert.ok(!nomes.includes('transmitir_nota'));
  const bloqueada = await mcp(`/mcp/${SEGREDO}/dafera`, 'tools/call', { name: 'transmitir_nota', arguments: { idNotaFiscal: 1, confirmacao: '1' } });
  assert.ok(bloqueada.body.error);
  chamadas.length = 0;
  const c = await mcp(`/mcp/${SEGREDO}/dafera`, 'tools/call', { name: 'conta_conectada', arguments: {} });
  assert.strictEqual(texto(c).contaBling, 'DAFERA');
  assert.ok(chamadas.every((x) => x.tok === 'tok-dafera'));
});

test('bearer com /mcp/dafera também funciona; segredo errado é recusado; loja inexistente dá 404', async () => {
  const r = await mcp('/mcp/dafera', 'tools/list', {}, { Authorization: `Bearer ${SEGREDO}` });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await mcp('/mcp/errado/dafera', 'tools/list')).status, 401);
  assert.strictEqual((await mcp(`/mcp/${SEGREDO}/outra`, 'tools/list')).status, 404);
  assert.strictEqual((await mcp(`/mcp/${SEGREDO}/__proto__`, 'tools/list')).status, 404);
});

test('checar_higiene aponta custo zerado, preço abaixo do custo e peso ausente', async () => {
  const r = await mcp(`/mcp/${SEGREDO}/dafera`, 'tools/call', { name: 'checar_higiene', arguments: {} });
  const h = texto(r);
  assert.strictEqual(h.produtosAtivosVarridos, 3);
  const porCodigo = Object.fromEntries(h.itensComProblema.map((i) => [i.codigo, i.problemas]));
  assert.deepStrictEqual(porCodigo.A1, ['custo zerado', 'peso ausente']);
  assert.deepStrictEqual(porCodigo.B2, ['preço abaixo do custo', 'peso ausente']);
  assert.strictEqual(porCodigo.C3, undefined);
});

test('trava de CNPJ: se a Dafera apontar para outra empresa, bloqueia', async () => {
  LOJAS.dafera.cnpjVerificado = false;
  cnpjDaDafera = '61.102.078/0001-01';
  const r = await mcp(`/mcp/${SEGREDO}/dafera`, 'tools/call', { name: 'listar_produtos', arguments: {} });
  assert.ok(r.body.result.isError);
  assert.match(r.body.result.content[0].text, /outro CNPJ/);
  cnpjDaDafera = '56.022.380/0001-10';
});

test('oauth/start usa o client id da loja pedida', async () => {
  const res = await realFetch(`${base}/oauth/start?key=${SEGREDO}&loja=dafera`, { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  assert.match(res.headers.get('location'), /client_id=daf-id/);
  const mio = await realFetch(`${base}/oauth/start?key=${SEGREDO}`, { redirect: 'manual' });
  assert.match(mio.headers.get('location'), /client_id=mio-id/);
});

test('health mostra as duas lojas', async () => {
  const h = await (await realFetch(`${base}/health`)).json();
  assert.strictEqual(h.blingAutorizado, true);
  assert.deepStrictEqual(Object.keys(h.lojas).sort(), ['dafera', 'mio']);
});
