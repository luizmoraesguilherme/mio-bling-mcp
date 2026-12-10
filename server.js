// bling-mcp multi-loja — servidor MCP (Streamable HTTP) para o Bling da Mio Peças e da Dafera.
// Cada loja tem app OAuth, tokens, trava de CNPJ e endereço MCP próprios: um conector nunca enxerga a outra loja.
// Sem dependências: Node 22+ (fetch nativo). Um arquivo só, de propósito.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------
const env = process.env;
const soDigitos = (s) => String(s || '').replace(/\D/g, '');

const CFG = {
  port: Number(env.PORT || 3000),
  publicUrl: (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  mcpSecret: env.MCP_SECRET || '',
  apiBase: (env.BLING_API_BASE || 'https://api.bling.com.br/Api/v3').replace(/\/$/, ''),
  authorizeUrl: env.BLING_AUTHORIZE_URL || 'https://www.bling.com.br/Api/v3/oauth/authorize',
  dataDir: env.DATA_DIR || path.join(__dirname, 'data'),
};
const AUDIT_FILE = path.join(CFG.dataDir, 'auditoria.log');

if (!CFG.mcpSecret || CFG.mcpSecret.length < 24) {
  console.error('MCP_SECRET ausente ou curto (mínimo 24 caracteres). Abortando.');
  process.exit(1);
}
fs.mkdirSync(CFG.dataDir, { recursive: true });

// Lojas. A Mio mantém as variáveis antigas (BLING_CLIENT_ID etc.) e o arquivo tokens.json,
// para o deploy atual continuar funcionando sem reautorizar.
//   ferramentas: 'devolucao' (NF-e de devolução) e/ou 'catalogo' (produtos, só leitura).
const DEF_LOJAS = [
  {
    id: 'mio',
    nome: 'Mio Peças',
    clientId: env.MIO_BLING_CLIENT_ID || env.BLING_CLIENT_ID,
    clientSecret: env.MIO_BLING_CLIENT_SECRET || env.BLING_CLIENT_SECRET,
    expectedCnpj: env.MIO_EXPECTED_CNPJ || env.EXPECTED_CNPJ,
    tokenFile: 'tokens.json',
    ferramentas: ['devolucao'],
  },
  {
    id: 'dafera',
    nome: 'Dafera',
    clientId: env.DAFERA_BLING_CLIENT_ID,
    clientSecret: env.DAFERA_BLING_CLIENT_SECRET,
    expectedCnpj: env.DAFERA_EXPECTED_CNPJ,
    tokenFile: 'tokens-dafera.json',
    ferramentas: ['catalogo'],
    cnpjObrigatorio: true,
  },
];

const LOJAS = {};
for (const d of DEF_LOJAS) {
  if (!d.clientId || !d.clientSecret) continue; // loja não configurada: fica desligada
  const expectedCnpj = soDigitos(d.expectedCnpj);
  if (d.cnpjObrigatorio && expectedCnpj.length !== 14) {
    console.error(`Loja ${d.id}: ${d.id.toUpperCase()}_EXPECTED_CNPJ ausente ou inválido. Loja desligada.`);
    continue;
  }
  const loja = {
    ...d,
    expectedCnpj,
    tokenPath: path.join(CFG.dataDir, d.tokenFile),
    tokens: null,
    refreshing: null,
    cnpjVerificado: false,
    lastCall: 0,
  };
  try { loja.tokens = JSON.parse(fs.readFileSync(loja.tokenPath, 'utf8')); } catch { loja.tokens = null; }
  LOJAS[d.id] = loja;
}
// Trava extra: duas lojas nunca podem apontar para o mesmo CNPJ.
const cnpjs = Object.values(LOJAS).map((l) => l.expectedCnpj).filter(Boolean);
if (new Set(cnpjs).size !== cnpjs.length) {
  console.error('Duas lojas configuradas com o mesmo CNPJ esperado. Abortando.');
  process.exit(1);
}
if (!Object.keys(LOJAS).length) console.error('Nenhuma loja configurada (faltam client id/secret do Bling).');

function audit(loja, evento, dados) {
  const linha = JSON.stringify({ quando: new Date().toISOString(), loja: loja?.id ?? loja, evento, ...dados });
  fs.appendFileSync(AUDIT_FILE, linha + '\n');
  console.log('[auditoria]', linha);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// Tokens OAuth do Bling (JWT + refresh de 30 dias), um arquivo por loja no volume
// ---------------------------------------------------------------------------
function saveTokens(loja, t) {
  loja.tokens = { ...t, obtained_at: Date.now() };
  fs.writeFileSync(loja.tokenPath, JSON.stringify(loja.tokens), { mode: 0o600 });
}

function apagarTokens(loja) {
  fs.rmSync(loja.tokenPath, { force: true });
  loja.tokens = null;
  loja.cnpjVerificado = false;
}

async function tokenRequest(loja, form) {
  const basic = Buffer.from(`${loja.clientId}:${loja.clientSecret}`).toString('base64');
  const res = await fetch(`${CFG.apiBase}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '1.0',
      'enable-jwt': '1',
    },
    body: new URLSearchParams(form).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Falha no token do Bling ${loja.nome} (${res.status}): ${JSON.stringify(body).slice(0, 300)}`);
  }
  saveTokens(loja, body);
}

const naoAutorizado = (loja) => new Error(`Bling ${loja.nome} não autorizado. Abra /oauth/start?loja=${loja.id} para autorizar.`);

async function refreshTokens(loja) {
  if (!loja.tokens?.refresh_token) throw naoAutorizado(loja);
  if (!loja.refreshing) {
    loja.refreshing = tokenRequest(loja, { grant_type: 'refresh_token', refresh_token: loja.tokens.refresh_token })
      .finally(() => { loja.refreshing = null; });
  }
  return loja.refreshing;
}

async function accessToken(loja) {
  if (!loja.tokens?.access_token) throw naoAutorizado(loja);
  const expiraEm = (loja.tokens.obtained_at || 0) + (Number(loja.tokens.expires_in || 0) - 120) * 1000;
  if (Date.now() > expiraEm) await refreshTokens(loja);
  return loja.tokens.access_token;
}

// ---------------------------------------------------------------------------
// Cliente da API v3 (limite do Bling: 3 req/s por conta)
// ---------------------------------------------------------------------------
async function throttle(loja) {
  const wait = loja.lastCall + 350 - Date.now();
  loja.lastCall = Math.max(Date.now(), loja.lastCall + 350);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function bling(loja, method, rota, { query, body } = {}, retried = false) {
  await throttle(loja);
  const url = new URL(CFG.apiBase + rota);
  for (const [k, v] of Object.entries(query || {})) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
    else if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken(loja)}`,
      'enable-jwt': '1',
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !retried) {
    await refreshTokens(loja);
    return bling(loja, method, rota, { query, body }, true);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Bling ${loja.nome} ${method} ${rota} → ${res.status}: ${JSON.stringify(json?.error || json).slice(0, 800)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function dadosEmpresa(loja) {
  const r = await bling(loja, 'GET', '/empresas/me/dados-basicos');
  return r?.data || {};
}

async function garantirEmpresa(loja) {
  if (loja.cnpjVerificado || !loja.expectedCnpj) return;
  const d = await dadosEmpresa(loja);
  if (soDigitos(d.cnpj) !== loja.expectedCnpj) {
    throw new Error(`A conta Bling autorizada para ${loja.nome} é de outro CNPJ (${d.cnpj}, ${d.nome}). Operação bloqueada.`);
  }
  loja.cnpjVerificado = true;
}

// ---------------------------------------------------------------------------
// Regras de devolução
// ---------------------------------------------------------------------------
const brl = (n) => Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const round2 = (n) => Math.round(Number(n) * 100) / 100;

function tipoPessoa(doc) {
  const d = String(doc || '').replace(/\D/g, '');
  return d.length === 14 ? 'J' : d.length === 11 ? 'F' : 'E';
}

async function obterNota(loja, idNotaFiscal) {
  const r = await bling(loja, 'GET', `/nfe/${Number(idNotaFiscal)}`);
  if (!r?.data) throw new Error(`NF-e ${idNotaFiscal} não encontrada.`);
  return r.data;
}

// Situações do Bling: 5 = Autorizada, 6 = Emitida DANFE (as únicas que admitem devolução).
const SITUACOES_VALIDAS = new Set([5, 6]);

async function montarDevolucao(loja, args) {
  await garantirEmpresa(loja);
  const orig = await obterNota(loja, args.idNotaOriginal);

  const problemas = [];
  if (Number(orig.tipo) !== 1) problemas.push('A nota original não é de saída.');
  if (!SITUACOES_VALIDAS.has(Number(orig.situacao))) problemas.push(`A nota original está na situação ${orig.situacao}, não autorizada.`);
  if (!orig.chaveAcesso) problemas.push('A nota original não tem chave de acesso.');

  const itensOrig = Array.isArray(orig.itens) ? orig.itens : [];
  const pedidos = Array.isArray(args.itens) && args.itens.length
    ? args.itens
    : itensOrig.map((i) => ({ codigo: i.codigo, quantidade: i.quantidade })); // devolução total

  const itens = [];
  for (const p of pedidos) {
    const o = itensOrig.find((i) => String(i.codigo) === String(p.codigo));
    if (!o) { problemas.push(`Item ${p.codigo} não existe na nota original.`); continue; }
    const qtd = Number(p.quantidade);
    if (!(qtd > 0)) { problemas.push(`Quantidade inválida para ${p.codigo}.`); continue; }
    if (qtd > Number(o.quantidade)) problemas.push(`Item ${p.codigo}: devolvendo ${qtd}, mas a nota original tem ${o.quantidade}.`);
    itens.push({
      codigo: String(o.codigo),
      descricao: o.descricao,
      unidade: o.unidade,
      quantidade: qtd,
      valor: Number(o.valor),
      tipo: o.tipo || 'P',
      classificacaoFiscal: o.classificacaoFiscal,
      cest: o.cest || undefined,
      origem: o.origem,
      pesoBruto: o.pesoBruto,
      pesoLiquido: o.pesoLiquido,
      // NT 2025.002-RTC: referência à nota original também por item.
      documentoReferenciado: { chaveAcesso: orig.chaveAcesso, item: o.numeroItem ?? undefined },
    });
  }

  const c = orig.contato || {};
  const total = round2(itens.reduce((s, i) => s + i.quantidade * i.valor, 0));
  const dataOperacao = args.dataOperacao || new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');

  const corpo = {
    tipo: 0, // entrada
    finalidade: 4, // devolução
    dataOperacao,
    naturezaOperacao: { id: Number(args.idNaturezaOperacao) },
    ...(orig.loja?.id ? { loja: { id: orig.loja.id } } : {}),
    contato: {
      nome: c.nome,
      tipoPessoa: c.tipoPessoa || tipoPessoa(c.numeroDocumento),
      numeroDocumento: c.numeroDocumento,
      ie: c.ie || undefined,
      contribuinte: c.contribuinte,
      telefone: c.telefone || undefined,
      email: c.email || undefined,
      endereco: c.endereco
        ? {
            endereco: c.endereco.endereco, numero: c.endereco.numero, complemento: c.endereco.complemento,
            bairro: c.endereco.bairro, cep: c.endereco.cep, municipio: c.endereco.municipio, uf: c.endereco.uf,
            pais: c.endereco.pais,
          }
        : undefined,
    },
    documentoReferenciado: {
      modelo: '55',
      chaveAcesso: orig.chaveAcesso,
      numero: String(orig.numero),
      serie: String(orig.serie),
      data: String(orig.dataEmissao || '').slice(0, 10),
    },
    itens,
    parcelas: [],
    observacoes: [
      `Devolução referente à NF-e ${orig.numero}/${orig.serie} - chave ${orig.chaveAcesso}.`,
      args.motivo ? `Motivo: ${args.motivo}.` : '',
    ].filter(Boolean).join(' '),
  };

  const resumo = {
    notaOriginal: { id: orig.id, numero: orig.numero, serie: orig.serie, chave: orig.chaveAcesso, emissao: orig.dataEmissao, situacao: orig.situacao },
    cliente: { nome: c.nome, documento: c.numeroDocumento },
    itens: itens.map((i) => ({ codigo: i.codigo, descricao: i.descricao, quantidade: i.quantidade, valorUnitario: brl(i.valor), subtotal: brl(i.quantidade * i.valor) })),
    totalProdutos: brl(total),
    naturezaOperacao: args.idNaturezaOperacao,
    problemas,
  };
  return { corpo, resumo, problemas };
}

// ---------------------------------------------------------------------------
// Ferramentas MCP
// ---------------------------------------------------------------------------
const TOOLS_DEVOLUCAO = [
  {
    name: 'buscar_nota',
    description: 'Busca NF-e no Bling desta loja pelo número (e série opcional) e devolve id, situação, cliente, total e itens. Use para achar a nota de venda antes de preparar uma devolução.',
    inputSchema: {
      type: 'object',
      properties: {
        numero: { type: 'string', description: 'Número da NF-e, ex.: 019120' },
        serie: { type: 'string', description: 'Série (padrão 1)' },
        idNotaFiscal: { type: 'integer', description: 'Alternativa: id interno do Bling' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'listar_naturezas_operacao',
    description: 'Lista as naturezas de operação do Bling, para escolher a de "Devolução de venda".',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'preparar_devolucao',
    description:
      'Monta a NF-e de devolução (entrada, finalidade 4) a partir da nota de venda original. modo="previa" (padrão) só mostra o resumo e o JSON, sem gravar. modo="criar" grava como rascunho no Bling (não transmite à SEFAZ). Sem "itens" = devolução total.',
    inputSchema: {
      type: 'object',
      required: ['idNotaOriginal', 'idNaturezaOperacao'],
      properties: {
        idNotaOriginal: { type: 'integer', description: 'id interno no Bling da NF-e de venda' },
        idNaturezaOperacao: { type: 'integer', description: 'id da natureza "Devolução de venda"' },
        itens: {
          type: 'array',
          description: 'Itens devolvidos (código do produto e quantidade). Omitir = devolução total.',
          items: { type: 'object', required: ['codigo', 'quantidade'], properties: { codigo: { type: 'string' }, quantidade: { type: 'number' } } },
        },
        motivo: { type: 'string' },
        dataOperacao: { type: 'string', description: 'AAAA-MM-DD HH:MM:SS (padrão: agora, horário de Brasília)' },
        modo: { type: 'string', enum: ['previa', 'criar'], default: 'previa' },
      },
    },
    annotations: { destructiveHint: false },
  },
  {
    name: 'transmitir_nota',
    description:
      'Envia à SEFAZ uma NF-e que já está como rascunho no Bling. IRREVERSÍVEL depois de autorizada. Exige "confirmacao" igual ao número da nota e só deve ser chamada após aprovação explícita do usuário.',
    inputSchema: {
      type: 'object',
      required: ['idNotaFiscal', 'confirmacao'],
      properties: {
        idNotaFiscal: { type: 'integer' },
        confirmacao: { type: 'string', description: 'Número da nota, repetido como confirmação' },
      },
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'lancar_estoque_nota',
    description: 'Lança no estoque a entrada da NF-e de devolução (opcionalmente em um depósito). Use só após a nota autorizada e com aprovação.',
    inputSchema: {
      type: 'object',
      required: ['idNotaFiscal'],
      properties: { idNotaFiscal: { type: 'integer' }, idDeposito: { type: 'integer' } },
    },
    annotations: { destructiveHint: false },
  },
];

const out = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

const HANDLERS = {
  async buscar_nota(loja, { numero, serie, idNotaFiscal }) {
    await garantirEmpresa(loja);
    let id = idNotaFiscal;
    if (!id) {
      if (!numero) throw new Error('Informe numero ou idNotaFiscal.');
      const r = await bling(loja, 'GET', '/nfe', { query: { numero: String(numero).replace(/^0+/, ''), serie: serie || '1' } });
      const lista = r?.data || [];
      if (!lista.length) return out(`Nenhuma NF-e número ${numero} série ${serie || '1'}.`);
      if (lista.length > 1) return out({ aviso: 'Mais de uma nota encontrada; use idNotaFiscal.', notas: lista.map((n) => ({ id: n.id, numero: n.numero, serie: n.serie, tipo: n.tipo, situacao: n.situacao, emissao: n.dataEmissao, contato: n.contato?.nome })) });
      id = lista[0].id;
    }
    const n = await obterNota(loja, id);
    return out({
      id: n.id, numero: n.numero, serie: n.serie, tipo: n.tipo === 1 ? 'saída' : 'entrada', finalidade: n.finalidade,
      situacao: n.situacao, emissao: n.dataEmissao, chave: n.chaveAcesso, valor: brl(n.valorNota),
      cliente: n.contato?.nome, documento: n.contato?.numeroDocumento, naturezaOperacao: n.naturezaOperacao?.id,
      itens: (n.itens || []).map((i) => ({ codigo: i.codigo, descricao: i.descricao, quantidade: i.quantidade, valor: brl(i.valor), cfop: i.cfop })),
    });
  },

  async listar_naturezas_operacao(loja) {
    await garantirEmpresa(loja);
    const r = await bling(loja, 'GET', '/naturezas-operacoes', { query: { limite: 100 } });
    return out((r?.data || []).map((n) => ({ id: n.id, descricao: n.descricao, situacao: n.situacao, padrao: n.padrao })));
  },

  async preparar_devolucao(loja, args) {
    const { corpo, resumo, problemas } = await montarDevolucao(loja, args);
    if ((args.modo || 'previa') !== 'criar') return out({ modo: 'previa (nada foi gravado)', resumo, json: corpo });
    if (problemas.length) return { ...out({ bloqueado: 'Corrija os problemas antes de criar.', problemas }), isError: true };
    const r = await bling(loja, 'POST', '/nfe', { body: corpo });
    audit(loja, 'rascunho_devolucao_criado', { idNotaOriginal: args.idNotaOriginal, resposta: r?.data });
    return out({ criado: 'Rascunho gravado no Bling. Ainda NÃO transmitido.', nota: r?.data, resumo });
  },

  async transmitir_nota(loja, { idNotaFiscal, confirmacao }) {
    await garantirEmpresa(loja);
    const n = await obterNota(loja, idNotaFiscal);
    const num = String(n.numero || '').replace(/^0+/, '');
    if (!num || String(confirmacao).replace(/^0+/, '') !== num) {
      return { ...out(`Confirmação não confere. A nota ${idNotaFiscal} é a nº ${n.numero}.`), isError: true };
    }
    if (SITUACOES_VALIDAS.has(Number(n.situacao))) return out(`A nota ${n.numero} já está autorizada.`);
    const r = await bling(loja, 'POST', `/nfe/${Number(idNotaFiscal)}/enviar`);
    audit(loja, 'nota_transmitida', { idNotaFiscal, numero: n.numero, resposta: r?.data ?? r });
    const depois = await obterNota(loja, idNotaFiscal);
    return out({ enviada: true, numero: depois.numero, situacao: depois.situacao, chave: depois.chaveAcesso, resposta: r?.data ?? r });
  },

  async lancar_estoque_nota(loja, { idNotaFiscal, idDeposito }) {
    await garantirEmpresa(loja);
    const rota = idDeposito ? `/nfe/${Number(idNotaFiscal)}/lancar-estoque/${Number(idDeposito)}` : `/nfe/${Number(idNotaFiscal)}/lancar-estoque`;
    const r = await bling(loja, 'POST', rota);
    audit(loja, 'estoque_lancado', { idNotaFiscal, idDeposito, resposta: r?.data ?? r });
    return out({ estoqueLancado: true, resposta: r?.data ?? r });
  },
};

// ---------------------------------------------------------------------------
// Catálogo (somente leitura): produtos, custo, peso, estoque e higiene de dados
// ---------------------------------------------------------------------------
const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const CRITERIO = { ativos: 2, inativos: 3, todos: 5 };

function resumoLista(p) {
  return {
    id: p.id,
    codigo: p.codigo,
    nome: p.nome,
    preco: num(p.preco),
    custo: num(p.precoCusto),
    estoque: num(p.estoque?.saldoVirtualTotal),
    formato: p.formato, // S simples, V com variações, E composição/kit
    situacao: p.situacao,
    temImagem: Boolean(p.imagemURL),
  };
}

function resumoDetalhe(p) {
  const custo = num(p.fornecedor?.precoCusto) ?? num(p.precoCusto);
  return {
    id: p.id,
    codigo: p.codigo,
    nome: p.nome,
    situacao: p.situacao,
    formato: p.formato,
    preco: num(p.preco),
    custo,
    pesoLiquidoKg: num(p.pesoLiquido),
    pesoBrutoKg: num(p.pesoBruto),
    dimensoes: p.dimensoes,
    gtin: p.gtin || null,
    unidade: p.unidade,
    marca: p.marca || null,
    categoria: p.categoria?.id || null,
    estoque: { minimo: p.estoque?.minimo, maximo: p.estoque?.maximo, localizacao: p.estoque?.localizacao },
    imagens: (p.midia?.imagens?.externas?.length || 0) + (p.midia?.imagens?.internas?.length || 0),
    componentes: (p.estrutura?.componentes || []).map((c) => ({ idProduto: c.produto?.id, quantidade: c.quantidade })),
    descricaoCurta: p.descricaoCurta ? String(p.descricaoCurta).slice(0, 500) : null,
  };
}

function problemasPreco(preco, custo) {
  const pr = [];
  if (custo === null) pr.push('custo ausente');
  else if (custo <= 0) pr.push('custo zerado');
  if (preco === null || preco <= 0) pr.push('preço zerado');
  else if (custo !== null && custo > 0 && preco < custo) pr.push('preço abaixo do custo');
  return pr;
}

async function listarPagina(loja, { pagina = 1, limite = 100, situacao = 'ativos', codigo } = {}) {
  const r = await bling(loja, 'GET', '/produtos', {
    query: { pagina, limite: Math.min(Math.max(Number(limite) || 100, 1), 100), criterio: CRITERIO[situacao] || 2, codigo },
  });
  return r?.data || [];
}

const TOOLS_COMUNS = [
  {
    name: 'conta_conectada',
    description: 'Mostra qual conta do Bling está conectada a este conector (nome e CNPJ) e qual CNPJ a trava exige. Use para conferir a loja antes de qualquer análise.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const TOOLS_CATALOGO = [
  {
    name: 'listar_produtos',
    description: 'Lista produtos do Bling desta loja, 100 por página: id, código, nome, preço, custo, saldo de estoque, formato (S simples, V variações, E kit) e se tem imagem. Somente leitura.',
    inputSchema: {
      type: 'object',
      properties: {
        pagina: { type: 'integer', default: 1 },
        limite: { type: 'integer', default: 100, description: 'Máximo 100' },
        situacao: { type: 'string', enum: ['ativos', 'inativos', 'todos'], default: 'ativos' },
        codigo: { type: 'string', description: 'Filtra por código (SKU)' },
        texto: { type: 'string', description: 'Filtra a página pelo nome ou código (contém, sem diferenciar maiúsculas)' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ver_produto',
    description: 'Detalhe de um produto do Bling desta loja: preço, custo, pesos, dimensões, GTIN, imagens e componentes do kit. Informe o id ou o código (SKU). Somente leitura.',
    inputSchema: {
      type: 'object',
      properties: { idProduto: { type: 'integer' }, codigo: { type: 'string' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'checar_higiene',
    description:
      'Varre os produtos ativos do Bling desta loja e aponta os que não podem ir para anúncio: custo zerado ou ausente, preço zerado, preço abaixo do custo e, opcionalmente, peso ausente (exige abrir cada produto, por isso é limitado). Somente leitura.',
    inputSchema: {
      type: 'object',
      properties: {
        maxPaginas: { type: 'integer', default: 10, description: 'Páginas de 100 produtos a varrer' },
        verificarPeso: { type: 'boolean', default: true },
        limiteDetalhes: { type: 'integer', default: 60, description: 'Máximo de produtos abertos para checar peso (3 por segundo)' },
        paginaInicialDetalhes: { type: 'integer', default: 0, description: 'Pula os N primeiros produtos na checagem de peso, para continuar de onde parou' },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

const HANDLERS_CATALOGO = {
  async conta_conectada(loja) {
    const d = await dadosEmpresa(loja);
    const confere = !loja.expectedCnpj || soDigitos(d.cnpj) === loja.expectedCnpj;
    return out({ loja: loja.nome, contaBling: d.nome, cnpj: d.cnpj, cnpjExigido: loja.expectedCnpj || '(sem trava)', confere });
  },

  async listar_produtos(loja, args) {
    await garantirEmpresa(loja);
    let lista = (await listarPagina(loja, args)).map(resumoLista);
    if (args.texto) {
      const t = String(args.texto).toLowerCase();
      lista = lista.filter((p) => `${p.nome} ${p.codigo}`.toLowerCase().includes(t));
    }
    return out({ loja: loja.nome, pagina: args.pagina || 1, quantidade: lista.length, produtos: lista });
  },

  async ver_produto(loja, { idProduto, codigo }) {
    await garantirEmpresa(loja);
    let id = idProduto;
    if (!id) {
      if (!codigo) throw new Error('Informe idProduto ou codigo.');
      const achados = await listarPagina(loja, { codigo, situacao: 'todos' });
      const exato = achados.filter((p) => String(p.codigo) === String(codigo));
      if (!exato.length) return out(`Nenhum produto com código ${codigo} no Bling ${loja.nome}.`);
      if (exato.length > 1) return out({ aviso: 'Mais de um produto com esse código; use idProduto.', produtos: exato.map(resumoLista) });
      id = exato[0].id;
    }
    const r = await bling(loja, 'GET', `/produtos/${Number(id)}`);
    if (!r?.data) throw new Error(`Produto ${id} não encontrado.`);
    const d = resumoDetalhe(r.data);
    const problemas = problemasPreco(d.preco, d.custo);
    if (!(d.pesoBrutoKg > 0) && !(d.pesoLiquidoKg > 0)) problemas.push('peso ausente');
    if (!d.imagens) problemas.push('sem imagem');
    return out({ loja: loja.nome, produto: d, problemas });
  },

  async checar_higiene(loja, args) {
    await garantirEmpresa(loja);
    const maxPaginas = Math.min(Number(args.maxPaginas) || 10, 50);
    const todos = [];
    let completo = false;
    for (let pagina = 1; pagina <= maxPaginas; pagina++) {
      const lote = await listarPagina(loja, { pagina, limite: 100, situacao: 'ativos' });
      todos.push(...lote);
      if (lote.length < 100) { completo = true; break; }
    }
    const achados = new Map();
    const marcar = (p, problema) => {
      const k = p.id;
      if (!achados.has(k)) achados.set(k, { id: p.id, codigo: p.codigo, nome: p.nome, preco: num(p.preco), custo: num(p.precoCusto), problemas: [] });
      achados.get(k).problemas.push(problema);
    };
    // Kits (formato E) herdam custo da composição no Bling; o custo da listagem pode vir zerado.
    for (const p of todos) for (const pr of problemasPreco(num(p.preco), num(p.precoCusto))) marcar(p, p.formato === 'E' ? `${pr} (kit: conferir composição)` : pr);

    let pesoChecados = 0;
    const inicio = Math.max(Number(args.paginaInicialDetalhes) || 0, 0);
    const limite = Math.min(Math.max(Number(args.limiteDetalhes ?? 60), 0), 200);
    if (args.verificarPeso !== false) {
      for (const p of todos.slice(inicio, inicio + limite)) {
        const r = await bling(loja, 'GET', `/produtos/${p.id}`);
        const d = r?.data || {};
        pesoChecados++;
        if (!(num(d.pesoBruto) > 0) && !(num(d.pesoLiquido) > 0)) marcar(p, 'peso ausente');
      }
    }
    const lista = [...achados.values()];
    const contagem = {};
    for (const a of lista) for (const pr of a.problemas) contagem[pr] = (contagem[pr] || 0) + 1;
    return out({
      loja: loja.nome,
      produtosAtivosVarridos: todos.length,
      varreduraCompleta: completo,
      pesoChecadoEm: args.verificarPeso === false ? 0 : `${pesoChecados} produtos (do ${inicio + 1}º ao ${inicio + pesoChecados}º)`,
      proximoInicioPeso: inicio + pesoChecados < todos.length ? inicio + pesoChecados : null,
      contagem,
      itensComProblema: lista,
    });
  },
};

// ---------------------------------------------------------------------------
// Ferramentas por loja
// ---------------------------------------------------------------------------
function ferramentasDaLoja(loja) {
  const tools = [...TOOLS_COMUNS];
  if (loja.ferramentas.includes('catalogo')) tools.push(...TOOLS_CATALOGO);
  if (loja.ferramentas.includes('devolucao')) tools.push(...TOOLS_DEVOLUCAO);
  return tools;
}
const TODOS_HANDLERS = { ...HANDLERS, ...HANDLERS_CATALOGO };

function instrucoes(loja) {
  const partes = [
    `Este conector opera SOMENTE no Bling da ${loja.nome}${loja.expectedCnpj ? ` (CNPJ ${loja.expectedCnpj})` : ''}. Nunca use estes dados para outra loja.`,
  ];
  if (loja.ferramentas.includes('catalogo')) partes.push('Catálogo somente leitura: conta_conectada, listar_produtos, ver_produto, checar_higiene.');
  if (loja.ferramentas.includes('devolucao')) partes.push('Devoluções de NF-e: buscar_nota → preparar_devolucao (previa) → aprovação do usuário → preparar_devolucao (criar) → aprovação → transmitir_nota → lancar_estoque_nota. Nunca transmita sem aprovação explícita.');
  return partes.join(' ');
}

// ---------------------------------------------------------------------------
// Protocolo MCP (JSON-RPC sobre Streamable HTTP, respostas em JSON)
// ---------------------------------------------------------------------------
const PROTOCOLOS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

async function rpc(loja, msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': {
      const pedido = params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLOS.includes(pedido) ? pedido : PROTOCOLOS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `bling-${loja.id}`, title: `Bling ${loja.nome}`, version: '0.2.0' },
        instructions: instrucoes(loja),
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: ferramentasDaLoja(loja) });
    case 'tools/call': {
      const nome = params?.name;
      const permitida = ferramentasDaLoja(loja).some((t) => t.name === nome);
      const h = TODOS_HANDLERS[nome];
      if (!h || !permitida) return fail(-32602, `Ferramenta desconhecida nesta loja: ${nome}`);
      try { return ok(await h(loja, params.arguments || {})); }
      catch (e) { return ok({ ...out(`Erro: ${e.message}`), isError: true }); }
    }
    default:
      return fail(-32601, `Método não suportado: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const oauthStates = new Map(); // state → { loja, criado }

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object';
  res.writeHead(status, { 'Content-Type': isObj ? 'application/json' : 'text/html; charset=utf-8', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('corpo grande demais')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Rotas MCP aceitas:
//   /mcp/<segredo>/<loja>        → a loja indicada
//   /mcp/<segredo>               → Mio (compatível com o conector já cadastrado)
//   /mcp/<loja> + Bearer segredo → a loja indicada
//   /mcp + Bearer segredo        → Mio
// Devolve { loja } (pode ser null se a loja não existir) ou null se não autorizado.
function resolverMcp(req, url) {
  const partes = url.pathname.split('/').filter(Boolean).slice(1); // sem "mcp"
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const bearerOk = Boolean(bearer) && safeEqual(bearer, CFG.mcpSecret);
  let idLoja;
  if (partes.length && safeEqual(partes[0], CFG.mcpSecret)) {
    if (partes.length > 2) return { loja: null };
    idLoja = partes[1] || 'mio';
  } else if (bearerOk) {
    if (partes.length > 1) return { loja: null };
    idLoja = partes[0] || 'mio';
  } else {
    return null;
  }
  return { loja: Object.hasOwn(LOJAS, idLoja) ? LOJAS[idLoja] : null };
}

function statusLojas() {
  return Object.fromEntries(Object.values(LOJAS).map((l) => [l.id, { autorizada: Boolean(l.tokens?.refresh_token), travaCnpj: Boolean(l.expectedCnpj) }]));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, CFG.publicUrl);
  try {
    if (url.pathname === '/health') {
      return send(res, 200, { ok: true, blingAutorizado: Boolean(LOJAS.mio?.tokens?.refresh_token), lojas: statusLojas() });
    }

    if (url.pathname === '/oauth/start') {
      if (!safeEqual(url.searchParams.get('key') || '', CFG.mcpSecret)) return send(res, 403, 'Acesso negado.');
      const idLoja = url.searchParams.get('loja') || 'mio';
      const loja = Object.hasOwn(LOJAS, idLoja) ? LOJAS[idLoja] : null;
      if (!loja) return send(res, 404, `Loja "${idLoja}" não configurada.`);
      const state = crypto.randomBytes(16).toString('hex');
      oauthStates.set(state, { loja: loja.id, criado: Date.now() });
      const auth = new URL(CFG.authorizeUrl);
      auth.searchParams.set('response_type', 'code');
      auth.searchParams.set('client_id', loja.clientId);
      auth.searchParams.set('state', state);
      return send(res, 302, '', { Location: auth.toString() });
    }

    if (url.pathname === '/oauth/callback') {
      const state = url.searchParams.get('state') || '';
      const reg = oauthStates.get(state);
      oauthStates.delete(state);
      if (!reg || Date.now() - reg.criado > 10 * 60e3) return send(res, 400, 'State inválido ou expirado. Recomece em /oauth/start.');
      const loja = LOJAS[reg.loja];
      const code = url.searchParams.get('code');
      if (!code) return send(res, 400, 'Código ausente.');
      const anteriores = loja.tokens;
      await tokenRequest(loja, { grant_type: 'authorization_code', code });
      loja.cnpjVerificado = false;
      try { await garantirEmpresa(loja); } catch (e) {
        // Conta errada: descarta os tokens novos e volta aos anteriores (se havia).
        if (anteriores) { loja.tokens = anteriores; fs.writeFileSync(loja.tokenPath, JSON.stringify(anteriores), { mode: 0o600 }); } else apagarTokens(loja);
        loja.cnpjVerificado = false;
        audit(loja, 'oauth_rejeitado', { motivo: e.message });
        return send(res, 403, `Autorização recusada: ${e.message}`);
      }
      audit(loja, 'oauth_autorizado', {});
      return send(res, 200, `<h2>Bling ${loja.nome} autorizado.</h2><p>Pode fechar esta aba.</p>`);
    }

    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      const alvo = resolverMcp(req, url);
      if (!alvo) return send(res, 401, { error: 'unauthorized' });
      if (!alvo.loja) return send(res, 404, { error: 'loja não encontrada' });
      if (req.method === 'GET' || req.method === 'DELETE') return send(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      let payload;
      try { payload = JSON.parse(await readBody(req)); }
      catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }); }
      const lote = Array.isArray(payload) ? payload : [payload];
      const respostas = [];
      for (const m of lote) if (m && m.id !== undefined && m.method) respostas.push(await rpc(alvo.loja, m));
      if (!respostas.length) { res.writeHead(202); return res.end(); }
      return send(res, 200, Array.isArray(payload) ? respostas : respostas[0]);
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(CFG.port, () => console.log(`bling-mcp ouvindo na porta ${CFG.port}. Lojas: ${Object.keys(LOJAS).join(', ') || 'nenhuma'}`));
}
module.exports = { server, rpc, montarDevolucao, CFG, LOJAS };
