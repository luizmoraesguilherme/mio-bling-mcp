// Fechamento mensal da Mio: bruto vendido, taxas e líquido por canal, conferido com o Bling.
//
// Fontes
// - Mercado Pago (token da conta da Mio): cada venda do Mercado Livre e da loja própria vira um
//   pagamento com o valor, cada encargo separado (tarifa de venda, envio, taxas do MP) e o líquido.
// - Bling (app da loja): pedidos de venda por loja/canal, com o número do pedido no marketplace.
// - Shopee: relatório exportado do Seller Center, importado pelo painel (a API ainda não foi liberada).
//
// Não inclui (próxima etapa, precisa do app do Mercado Livre): cobranças fora da venda, como
// armazenagem do Full, publicidade e a fatura mensal do ML.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function criarFechamento({ db, bling, CFG, evento, httpErro, send, readBody, sessaoValida, DEPS_DIR }) {
  // -------------------------------------------------------------------------
  // Banco
  // -------------------------------------------------------------------------
  db.exec(`
  CREATE TABLE IF NOT EXISTS fx_mp (
    id INTEGER PRIMARY KEY, criado TEXT, aprovado TEXT, mes TEXT, status TEXT, status_det TEXT,
    canal TEXT, pedido TEXT, grupo TEXT, descricao TEXT,
    valor REAL DEFAULT 0, frete_comprador REAL DEFAULT 0, juros_recebidos REAL DEFAULT 0, reembolsado REAL DEFAULT 0,
    tarifa_venda REAL DEFAULT 0, envio REAL DEFAULT 0, taxa_mp REAL DEFAULT 0, outras REAL DEFAULT 0,
    liquido REAL DEFAULT 0, liquido_mp REAL, liberacao TEXT, liberado INTEGER DEFAULT 0, metodo TEXT, envio_tipo TEXT,
    sync_em TEXT
  );
  CREATE INDEX IF NOT EXISTS fx_mp_mes ON fx_mp(mes, canal);
  CREATE INDEX IF NOT EXISTS fx_mp_pedido ON fx_mp(pedido);
  CREATE TABLE IF NOT EXISTS fx_bling (
    id INTEGER PRIMARY KEY, numero TEXT, numero_loja TEXT, data TEXT, mes TEXT, total REAL, total_produtos REAL,
    situacao_id INTEGER, situacao_valor INTEGER, loja INTEGER, sync_em TEXT
  );
  CREATE INDEX IF NOT EXISTS fx_bling_mes ON fx_bling(mes, loja);
  CREATE INDEX IF NOT EXISTS fx_bling_nl ON fx_bling(numero_loja);
  CREATE TABLE IF NOT EXISTS fx_shopee (
    pedido TEXT PRIMARY KEY, data TEXT, mes TEXT, bruto REAL DEFAULT 0, comissao REAL DEFAULT 0, servico REAL DEFAULT 0,
    transacao REAL DEFAULT 0, outras REAL DEFAULT 0, liquido REAL DEFAULT 0, status TEXT, arquivo TEXT, importado_em TEXT
  );
  CREATE INDEX IF NOT EXISTS fx_shopee_mes ON fx_shopee(mes);
  CREATE TABLE IF NOT EXISTS fx_sync (mes TEXT, fonte TEXT, em TEXT, qtd INTEGER, erro TEXT, PRIMARY KEY (mes, fonte));
  CREATE TABLE IF NOT EXISTS fx_lojas (loja INTEGER PRIMARY KEY, canal TEXT, nome TEXT);
  `);

  const agora = () => new Date().toISOString();
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  // Data → "AAAA-MM" no fuso de São Paulo.
  const mesDe = (iso) => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 7);
    return new Date(d.getTime() - 3 * 3600e3).toISOString().slice(0, 7);
  };
  const validarMes = (mes) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(mes || ''))) throw httpErro(400, 'Informe o mês como AAAA-MM, por exemplo 2026-10.');
    return mes;
  };
  const limitesMes = (mes) => {
    const [a, m] = mes.split('-').map(Number);
    const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
    return { ini: `${mes}-01`, fim: `${mes}-${String(ultimo).padStart(2, '0')}` };
  };
  const somarDias = (data, n) => { const d = new Date(`${data}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

  // -------------------------------------------------------------------------
  // Mercado Pago
  // -------------------------------------------------------------------------
  async function mpGet(rota, tentativa = 0) {
    const res = await fetch(`https://api.mercadopago.com${rota}`, { headers: { Authorization: `Bearer ${CFG.mpToken}` } });
    if (res.status === 429 && tentativa < 4) { await new Promise((r) => setTimeout(r, 1500 * (tentativa + 1))); return mpGet(rota, tentativa + 1); }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Mercado Pago ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  }

  // Classifica um pagamento e separa os encargos pagos pela Mio (from = collector).
  function lerPagamento(p) {
    const ext = String(p.external_reference || '');
    const canal = p.order?.type === 'mercadolibre' ? 'ml' : /^MIO\d+$/.test(ext) ? 'loja' : 'outros';
    const pedido = canal === 'ml' ? String(p.order?.id || ext) : ext || String(p.id);
    let tarifa = 0, envio = 0, taxa = 0, outras = 0, juros = 0;
    const nomesEnvio = new Set();
    for (const c of p.charges_details || []) {
      const v = (Number(c.amounts?.original) || 0) - (Number(c.amounts?.refunded) || 0);
      const de = c.accounts?.from, para = c.accounts?.to, nome = String(c.name || '');
      if (de === 'collector') {
        if (nome === 'ml_sale_fee' || nome.startsWith('ml_')) tarifa += v;
        else if (c.type === 'shipping' || nome.startsWith('shp_')) { envio += v; nomesEnvio.add(nome); }
        else if (nome.startsWith('mp_') || nome.includes('financing') || c.type === 'fee') taxa += v;
        else outras += v;
      } else if (de === 'payer' && para === 'collector') juros += v; // juros do parcelamento pagos pelo comprador
    }
    const valor = Number(p.transaction_amount) || 0;
    const frete = Number(p.shipping_amount) || 0;
    const reemb = Number(p.transaction_amount_refunded) || 0;
    const liquido = valor + frete + juros - reemb - tarifa - envio - taxa - outras;
    return {
      id: p.id, criado: p.date_created, aprovado: p.date_approved, mes: mesDe(p.date_approved || p.date_created),
      status: p.status, status_det: p.status_detail, canal, pedido, grupo: p.metadata?.payments_group_uuid || null,
      descricao: String(p.description || '').slice(0, 200), valor, frete_comprador: frete, juros_recebidos: juros, reembolsado: reemb,
      tarifa_venda: tarifa, envio, taxa_mp: taxa, outras, liquido: r2(liquido),
      liquido_mp: p.transaction_details?.net_received_amount ?? null, liberacao: p.money_release_date || null,
      liberado: p.money_release_status === 'released' ? 1 : 0, metodo: p.payment_method_id || null,
      envio_tipo: nomesEnvio.has('shp_fulfillment') ? 'full' : nomesEnvio.size ? [...nomesEnvio][0] : null,
    };
  }

  const insMp = db.prepare(`INSERT INTO fx_mp (id,criado,aprovado,mes,status,status_det,canal,pedido,grupo,descricao,valor,frete_comprador,juros_recebidos,reembolsado,
    tarifa_venda,envio,taxa_mp,outras,liquido,liquido_mp,liberacao,liberado,metodo,envio_tipo,sync_em)
    VALUES (@id,@criado,@aprovado,@mes,@status,@status_det,@canal,@pedido,@grupo,@descricao,@valor,@frete_comprador,@juros_recebidos,@reembolsado,
    @tarifa_venda,@envio,@taxa_mp,@outras,@liquido,@liquido_mp,@liberacao,@liberado,@metodo,@envio_tipo,@sync_em)
    ON CONFLICT(id) DO UPDATE SET criado=excluded.criado, aprovado=excluded.aprovado, mes=excluded.mes, status=excluded.status, status_det=excluded.status_det,
    canal=excluded.canal, pedido=excluded.pedido, grupo=excluded.grupo, descricao=excluded.descricao, valor=excluded.valor, frete_comprador=excluded.frete_comprador,
    juros_recebidos=excluded.juros_recebidos, reembolsado=excluded.reembolsado, tarifa_venda=excluded.tarifa_venda, envio=excluded.envio, taxa_mp=excluded.taxa_mp,
    outras=excluded.outras, liquido=excluded.liquido, liquido_mp=excluded.liquido_mp, liberacao=excluded.liberacao, liberado=excluded.liberado,
    metodo=excluded.metodo, envio_tipo=excluded.envio_tipo, sync_em=excluded.sync_em`);

  // Busca os pagamentos aprovados no mês, com 3 dias de margem para casar pedidos na virada do mês.
  async function syncMp(mes) {
    if (!CFG.mpToken) throw new Error('Sem MP_ACCESS_TOKEN configurado.');
    const { ini, fim } = limitesMes(mes);
    const begin = `${somarDias(ini, -3)}T00:00:00.000-03:00`, end = `${somarDias(fim, 3)}T23:59:59.999-03:00`;
    let offset = 0, total = Infinity, n = 0;
    const em = agora();
    while (offset < total && offset < 10000) {
      const q = new URLSearchParams({ sort: 'date_approved', criteria: 'asc', range: 'date_approved', begin_date: begin, end_date: end, limit: '100', offset: String(offset) });
      const r = await mpGet(`/v1/payments/search?${q}`);
      total = r.paging?.total ?? 0;
      const lista = r.results || [];
      for (const p of lista) {
        if (Number(p.collector_id) && Number(p.collector_id) !== Number(String(CFG.mpToken).split('-').pop())) continue; // só o que a Mio recebeu
        insMp.run({ ...lerPagamento(p), sync_em: em });
        n++;
      }
      if (!lista.length) break;
      offset += lista.length;
    }
    return n;
  }

  // -------------------------------------------------------------------------
  // Bling: pedidos de venda
  // -------------------------------------------------------------------------
  const insBling = db.prepare(`INSERT INTO fx_bling (id,numero,numero_loja,data,mes,total,total_produtos,situacao_id,situacao_valor,loja,sync_em)
    VALUES (@id,@numero,@numero_loja,@data,@mes,@total,@total_produtos,@situacao_id,@situacao_valor,@loja,@sync_em)
    ON CONFLICT(id) DO UPDATE SET numero=excluded.numero, numero_loja=excluded.numero_loja, data=excluded.data, mes=excluded.mes, total=excluded.total,
    total_produtos=excluded.total_produtos, situacao_id=excluded.situacao_id, situacao_valor=excluded.situacao_valor, loja=excluded.loja, sync_em=excluded.sync_em`);

  async function syncBling(mes) {
    const { ini, fim } = limitesMes(mes);
    const em = agora();
    let n = 0;
    for (let pagina = 1; pagina < 400; pagina++) {
      const r = await bling('GET', '/pedidos/vendas', { query: { pagina, limite: 100, dataInicial: somarDias(ini, -3), dataFinal: somarDias(fim, 3) } });
      const lista = r?.data || [];
      for (const p of lista) {
        insBling.run({
          id: p.id, numero: String(p.numero ?? ''), numero_loja: String(p.numeroLoja || ''), data: p.data, mes: String(p.data || '').slice(0, 7),
          total: Number(p.total) || 0, total_produtos: Number(p.totalProdutos) || 0, situacao_id: p.situacao?.id ?? null,
          situacao_valor: p.situacao?.valor ?? null, loja: p.loja?.id || 0, sync_em: em,
        });
        n++;
      }
      if (lista.length < 100) break;
    }
    classificarLojas();
    return n;
  }

  // Descobre o canal de cada loja do Bling pelo formato do número do pedido.
  function classificarLojas() {
    const lojas = db.prepare("SELECT loja, numero_loja FROM fx_bling WHERE numero_loja <> ''").all();
    const votos = {};
    for (const { loja, numero_loja: nl } of lojas) {
      const c = /^\d{16}$/.test(nl) ? 'ml' : /^\d{6}[A-Z0-9]{6,10}$/.test(nl) ? 'shopee' : /^MIO\d+$/.test(nl) ? 'loja' : 'outros';
      (votos[loja] ||= {})[c] = (votos[loja][c] || 0) + 1;
    }
    const salvar = db.prepare('INSERT INTO fx_lojas (loja, canal, nome) VALUES (?, ?, NULL) ON CONFLICT(loja) DO UPDATE SET canal=excluded.canal');
    for (const [loja, v] of Object.entries(votos)) salvar.run(Number(loja), Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]);
  }
  const canalDaLoja = () => Object.fromEntries(db.prepare('SELECT loja, canal, nome FROM fx_lojas').all().map((l) => [l.loja, l]));

  // -------------------------------------------------------------------------
  // Sincronização
  // -------------------------------------------------------------------------
  const estado = { rodando: false, mes: null, etapa: '', erro: null, fim: null };
  async function sincronizar(mes, fontes = ['mp', 'bling']) {
    validarMes(mes);
    if (estado.rodando) return estado;
    Object.assign(estado, { rodando: true, mes, etapa: '', erro: null, fim: null });
    const reg = db.prepare('INSERT INTO fx_sync (mes,fonte,em,qtd,erro) VALUES (?,?,?,?,?) ON CONFLICT(mes,fonte) DO UPDATE SET em=excluded.em, qtd=excluded.qtd, erro=excluded.erro');
    try {
      for (const f of fontes) {
        estado.etapa = f === 'mp' ? 'Mercado Pago' : 'Bling';
        try {
          const n = f === 'mp' ? await syncMp(mes) : await syncBling(mes);
          reg.run(mes, f, agora(), n, null);
        } catch (e) {
          reg.run(mes, f, agora(), 0, e.message.slice(0, 500));
          estado.erro = `${estado.etapa}: ${e.message}`;
          evento('fechamento_sync_erro', { mes, fonte: f, erro: e.message });
        }
      }
    } finally {
      Object.assign(estado, { rodando: false, etapa: '', fim: agora() });
    }
    return estado;
  }

  // Todo dia às 4h (São Paulo) atualiza o mês atual e o anterior: reembolsos e liberações mudam depois da venda.
  setInterval(() => {
    const sp = new Date(Date.now() - 3 * 3600e3);
    const hoje = sp.toISOString().slice(0, 10);
    if (sp.getUTCHours() !== 4) return;
    const chave = db.prepare("SELECT v FROM kv WHERE k='fx_auto'").get()?.v;
    if (chave === JSON.stringify(hoje)) return;
    db.prepare("INSERT INTO kv(k,v) VALUES('fx_auto',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(hoje));
    const atual = hoje.slice(0, 7);
    const ant = new Date(Date.UTC(+atual.slice(0, 4), +atual.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
    (async () => { await sincronizar(ant); await sincronizar(atual); })().catch(() => {});
  }, 10 * 60e3).unref();

  // -------------------------------------------------------------------------
  // Cálculo do fechamento
  // -------------------------------------------------------------------------
  const PAGOS = "('approved','refunded','charged_back','in_mediation','authorized')";
  const NOMES = { ml: 'Mercado Livre', ml_full: 'Mercado Livre Full', ml_normal: 'Mercado Livre (envio próprio/coleta)', loja: 'Loja própria', shopee: 'Shopee', outros: 'Outros recebimentos no Mercado Pago' };

  function somaMp(where, params) {
    const s = db.prepare(`SELECT COUNT(*) qtd, SUM(valor) bruto, SUM(frete_comprador) frete_comprador, SUM(juros_recebidos) juros, SUM(reembolsado) devolucoes,
      SUM(CASE WHEN reembolsado > 0 THEN 1 ELSE 0 END) qtd_devolvidos, SUM(tarifa_venda) tarifa_venda, SUM(envio) envio, SUM(taxa_mp) taxa_mp, SUM(outras) outras,
      SUM(liquido) liquido, SUM(CASE WHEN status='approved' THEN liquido_mp ELSE 0 END) liquido_mp, SUM(CASE WHEN status='approved' THEN liquido ELSE 0 END) liquido_aprovados,
      SUM(CASE WHEN liberado=1 THEN liquido ELSE 0 END) liberado, SUM(CASE WHEN liberado=0 THEN liquido ELSE 0 END) a_liberar
      FROM fx_mp WHERE status IN ${PAGOS} AND ${where}`).get(...params);
    const o = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k.startsWith('qtd') ? v || 0 : r2(v)]));
    o.taxas = r2(o.tarifa_venda + o.envio + o.taxa_mp + o.outras);
    o.receita = r2(o.bruto + o.frete_comprador + o.juros);
    o.pct_taxas = o.bruto ? r2((o.taxas / o.bruto) * 100) : 0;
    return o;
  }

  function somaBling(mes, canal) {
    const lojas = Object.values(canalDaLoja()).filter((l) => l.canal === canal).map((l) => l.loja);
    if (!lojas.length) return { qtd: 0, total: 0, total_produtos: 0, cancelados: 0, lojas: [] };
    const ph = lojas.map(() => '?').join(',');
    const s = db.prepare(`SELECT SUM(CASE WHEN situacao_valor<>2 THEN 1 ELSE 0 END) qtd, SUM(CASE WHEN situacao_valor<>2 THEN total ELSE 0 END) total,
      SUM(CASE WHEN situacao_valor<>2 THEN total_produtos ELSE 0 END) total_produtos, SUM(CASE WHEN situacao_valor=2 THEN 1 ELSE 0 END) cancelados
      FROM fx_bling WHERE mes=? AND loja IN (${ph})`).get(mes, ...lojas);
    return { qtd: s.qtd || 0, total: r2(s.total), total_produtos: r2(s.total_produtos), cancelados: s.cancelados || 0, lojas };
  }

  function somaShopee(mes) {
    const s = db.prepare(`SELECT COUNT(*) qtd, SUM(bruto) bruto, SUM(comissao) comissao, SUM(servico) servico, SUM(transacao) transacao, SUM(outras) outras,
      SUM(liquido) liquido, MAX(importado_em) importado_em, GROUP_CONCAT(DISTINCT arquivo) arquivos FROM fx_shopee WHERE mes=?`).get(mes);
    const o = { qtd: s.qtd || 0, bruto: r2(s.bruto), comissao: r2(s.comissao), servico: r2(s.servico), transacao: r2(s.transacao), outras: r2(s.outras), liquido: r2(s.liquido), importado_em: s.importado_em, arquivos: s.arquivos };
    o.taxas = r2(o.comissao + o.servico + o.transacao + o.outras);
    o.pct_taxas = o.bruto ? r2((o.taxas / o.bruto) * 100) : 0;
    return o;
  }

  // Confere pedido a pedido: pagos no ML sem pedido no Bling, pedidos no Bling sem pagamento, valores diferentes.
  // Carrinhos: o Bling grava o número do pacote e o Mercado Pago o de cada pedido. Para esses, uma segunda passada
  // casa o grupo de pagamentos do mesmo checkout (ou um pagamento avulso) com o pedido do Bling de mesmo valor e data.
  const diaSp = (iso) => (iso ? new Date(new Date(iso).getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null);
  const diasEntre = (a, b) => Math.abs((new Date(`${a}T12:00:00Z`) - new Date(`${b}T12:00:00Z`)) / 864e5);
  function conferirMl(mes, limite = 300) {
    const lojasMl = Object.values(canalDaLoja()).filter((l) => l.canal === 'ml').map((l) => l.loja);
    const ph = lojasMl.map(() => '?').join(',') || 'NULL';
    const pagos = db.prepare(`SELECT pedido, SUM(valor) valor, SUM(reembolsado) reembolsado, MIN(aprovado) aprovado, MAX(descricao) descricao, MAX(grupo) grupo, MAX(mes) mes
      FROM fx_mp WHERE canal='ml' AND status IN ${PAGOS} GROUP BY pedido`).all();
    const blings = db.prepare(`SELECT numero_loja, SUM(total_produtos) tp, MIN(situacao_valor) sv, MIN(numero) numero, MIN(data) data, MIN(mes) mes
      FROM fx_bling WHERE loja IN (${ph}) AND numero_loja <> '' GROUP BY numero_loja`).all(...lojasMl);
    const blingPor = new Map(blings.map((b) => [b.numero_loja, b]));
    const pagoPor = new Map(pagos.map((p) => [p.pedido, p]));

    const semBling = [], valorDif = [], canceladoNoBling = [];
    for (const p of pagos) {
      const vendido = r2(p.valor - p.reembolsado);
      const b = blingPor.get(p.pedido);
      if (!b) { if (vendido > 0) semBling.push({ pedido: p.pedido, valor: r2(p.valor), aprovado: p.aprovado, dia: diaSp(p.aprovado), descricao: p.descricao, grupo: p.grupo, mes: p.mes }); continue; }
      if (p.mes !== mes) continue;
      if (b.sv === 2 && vendido > 0) canceladoNoBling.push({ pedido: p.pedido, bling: b.numero, valor: r2(p.valor) });
      else if (Math.abs(r2(b.tp) - r2(p.valor)) > 0.01) valorDif.push({ pedido: p.pedido, bling: b.numero, valor_ml: r2(p.valor), valor_bling: r2(b.tp), diferenca: r2(b.tp - p.valor) });
    }
    let semPagamento = blings.filter((b) => b.sv !== 2 && !pagoPor.has(b.numero_loja)).map((b) => ({ bling: b.numero, pedido: b.numero_loja, data: b.data, valor: r2(b.tp), mes: b.mes }));

    // 2ª passada: carrinhos
    const casados = [];
    const usadosMp = new Set(), usadosBl = new Set();
    const grupos = new Map();
    for (const p of semBling) if (p.grupo) { const g = grupos.get(p.grupo) || { itens: [], valor: 0, dia: p.dia }; g.itens.push(p); g.valor = r2(g.valor + p.valor); if (p.dia < g.dia) g.dia = p.dia; grupos.set(p.grupo, g); }
    const tentar = (b, cands) => {
      let melhor = null;
      for (const c of cands) { const d = diasEntre(b.data, c.dia); if (d <= 2 && Math.abs(c.valor - b.valor) <= 0.01 && (!melhor || d < melhor.d)) melhor = { c, d }; }
      return melhor && melhor.c;
    };
    for (const b of semPagamento) {
      const g = tentar(b, [...grupos.values()].filter((x) => x.itens.length > 1 && !x.itens.some((i) => usadosMp.has(i.pedido))));
      if (g) { g.itens.forEach((i) => usadosMp.add(i.pedido)); usadosBl.add(b.pedido); casados.push({ bling: b.bling, pacote: b.pedido, pedidos_ml: g.itens.map((i) => i.pedido).join(' + '), valor: b.valor, data: b.data, mes: b.mes, como: 'carrinho (grupo de pagamento)' }); }
    }
    for (const b of semPagamento) {
      if (usadosBl.has(b.pedido)) continue;
      const p = tentar(b, semBling.filter((x) => !usadosMp.has(x.pedido)));
      if (p) { usadosMp.add(p.pedido); usadosBl.add(b.pedido); casados.push({ bling: b.bling, pacote: b.pedido, pedidos_ml: p.pedido, valor: b.valor, data: b.data, mes: b.mes, como: 'mesmo valor e data' }); }
    }
    const restoMp = semBling.filter((x) => !usadosMp.has(x.pedido) && x.mes === mes).map(({ grupo, dia, mes: _m, ...x }) => x);
    semPagamento = semPagamento.filter((x) => !usadosBl.has(x.pedido) && x.mes === mes).map(({ mes: _m, ...x }) => x);
    const casadosMes = casados.filter((x) => x.mes === mes).map(({ mes: _m, ...x }) => x);
    const tot = (l, k = 'valor') => r2(l.reduce((s, x) => s + x[k], 0));
    return {
      pagos_sem_pedido_bling: { qtd: restoMp.length, valor: tot(restoMp), itens: restoMp.slice(0, limite) },
      bling_sem_pagamento: { qtd: semPagamento.length, valor: tot(semPagamento), itens: semPagamento.slice(0, limite), obs: 'Pedido no Bling sem pagamento correspondente no Mercado Pago, nem por número, nem como carrinho de mesmo valor e data.' },
      valor_diferente: { qtd: valorDif.length, diferenca: tot(valorDif, 'diferenca'), itens: valorDif.slice(0, limite) },
      cancelado_no_bling: { qtd: canceladoNoBling.length, valor: tot(canceladoNoBling), itens: canceladoNoBling.slice(0, limite) },
      casados_por_valor: { qtd: casadosMes.length, valor: tot(casadosMes), itens: casadosMes.slice(0, limite), obs: 'Pedidos do Bling com número de pacote, casados com o grupo de pagamentos do mesmo checkout ou com um pagamento de mesmo valor e data (até 2 dias). Com o app do Mercado Livre dá para confirmar pelo número do pacote.' },
    };
  }

  function fechamento(mes, { detalhes = false } = {}) {
    validarMes(mes);
    const ml = somaMp("canal='ml' AND mes=?", [mes]);
    const mlFull = somaMp("canal='ml' AND mes=? AND envio_tipo='full'", [mes]);
    const loja = somaMp("canal='loja' AND mes=?", [mes]);
    const outros = somaMp("canal='outros' AND mes=?", [mes]);
    const shopee = somaShopee(mes);
    const bl = { ml: somaBling(mes, 'ml'), shopee: somaBling(mes, 'shopee'), loja: somaBling(mes, 'loja') };
    const sync = Object.fromEntries(db.prepare('SELECT fonte, em, qtd, erro FROM fx_sync WHERE mes=?').all(mes).map((s) => [s.fonte, s]));
    const conferencia = conferirMl(mes, detalhes ? 1000 : 50);
    const canais = [
      { canal: 'ml', nome: NOMES.ml, fonte: 'Mercado Pago', ...ml, bling: bl.ml, dif_bling: r2(bl.ml.total_produtos - (ml.bruto - 0)),
        sub: [{ canal: 'ml_full', nome: NOMES.ml_full, ...mlFull }, { canal: 'ml_normal', nome: NOMES.ml_normal, ...somaMp("canal='ml' AND mes=? AND (envio_tipo IS NULL OR envio_tipo<>'full')", [mes]) }] },
      { canal: 'shopee', nome: NOMES.shopee, fonte: shopee.qtd ? 'Relatório importado' : 'Falta importar o relatório', qtd: shopee.qtd, bruto: shopee.bruto,
        taxas: shopee.taxas, pct_taxas: shopee.pct_taxas, liquido: shopee.liquido, detalhe_taxas: { comissao: shopee.comissao, servico: shopee.servico, transacao: shopee.transacao, outras: shopee.outras },
        importado_em: shopee.importado_em, arquivos: shopee.arquivos, bling: bl.shopee, dif_bling: shopee.qtd ? r2(bl.shopee.total_produtos - shopee.bruto) : null },
      { canal: 'loja', nome: NOMES.loja, fonte: 'Mercado Pago', ...loja, bling: bl.loja, dif_bling: r2(bl.loja.total_produtos - loja.bruto) },
    ];
    if (outros.qtd) canais.push({ canal: 'outros', nome: NOMES.outros, fonte: 'Mercado Pago', ...outros });
    const tot = canais.reduce((t, c) => ({ qtd: t.qtd + (c.qtd || 0), bruto: t.bruto + (c.bruto || 0), taxas: t.taxas + (c.taxas || 0), liquido: t.liquido + (c.liquido || 0) }), { qtd: 0, bruto: 0, taxas: 0, liquido: 0 });
    return {
      mes, gerado_em: agora(), sincronizacao: sync,
      total: { qtd: tot.qtd, bruto: r2(tot.bruto), taxas: r2(tot.taxas), liquido: r2(tot.liquido), pct_taxas: tot.bruto ? r2((tot.taxas / tot.bruto) * 100) : 0 },
      canais, conferencia_ml: conferencia,
      notas: [
        'Mercado Livre e loja própria: por data de aprovação do pagamento, com valores do Mercado Pago (cada encargo separado).',
        'Bruto = valor dos produtos. Frete pago pelo comprador e juros de parcelamento aparecem à parte e entram no líquido.',
        'Líquido = bruto + frete do comprador + juros − devoluções − taxas. "A liberar" é o que ainda não caiu para saque.',
        'Não inclui cobranças fora da venda (armazenagem do Full, publicidade, fatura mensal do ML).',
        'Bling: pedidos de venda do mês, sem os cancelados, pelo valor dos produtos.',
      ],
    };
  }

  function meses() {
    return db.prepare(`SELECT mes FROM (SELECT DISTINCT mes FROM fx_mp UNION SELECT DISTINCT mes FROM fx_bling UNION SELECT DISTINCT mes FROM fx_shopee) WHERE mes IS NOT NULL ORDER BY mes DESC`).all().map((r) => r.mes);
  }

  function buscarPedido(numero) {
    const n = String(numero || '').trim();
    if (!n) throw httpErro(400, 'Informe o número do pedido.');
    return {
      mercado_pago: db.prepare('SELECT * FROM fx_mp WHERE pedido=? OR CAST(id AS TEXT)=?').all(n, n),
      bling: db.prepare('SELECT * FROM fx_bling WHERE numero_loja=? OR numero=?').all(n, n),
      shopee: db.prepare('SELECT * FROM fx_shopee WHERE pedido=?').all(n),
    };
  }

  // -------------------------------------------------------------------------
  // Shopee: importação do relatório (xlsx ou csv) com mapeamento de colunas
  // -------------------------------------------------------------------------
  let XLSX = null;
  function carregarXlsx() { try { XLSX = require(path.join(DEPS_DIR, 'node_modules', 'xlsx')); return true; } catch { return false; } }
  function instalarXlsx() {
    if (carregarXlsx()) return Promise.resolve(true);
    return new Promise((ok) => {
      fs.mkdirSync(DEPS_DIR, { recursive: true });
      const pr = require('node:child_process').spawn('npm', ['install', '--prefix', DEPS_DIR, '--no-audit', '--no-fund', '--omit=dev', 'xlsx@0.18.5'], { stdio: 'ignore' });
      pr.on('exit', (code) => ok(code === 0 && carregarXlsx()));
      pr.on('error', () => ok(false));
    });
  }
  instalarXlsx().then((ok) => console.log(`[fechamento] leitor de planilhas ${ok ? 'pronto' : 'indisponível (só CSV)'}`));

  function lerCsv(texto) {
    // Separador: o que mais aparece nas primeiras linhas (a primeira costuma ser só o título do relatório).
    const topo = texto.split('\n').slice(0, 15).join('\n');
    const conta = (c) => (topo.match(new RegExp(c === '\t' ? '\t' : `\\${c}`, 'g')) || []).length;
    const sep = [';', ',', '\t'].sort((a, b) => conta(b) - conta(a))[0];
    const linhas = []; let campo = '', linha = [], aspas = false;
    for (let i = 0; i < texto.length; i++) {
      const c = texto[i];
      if (aspas) { if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (c === '"') aspas = false; else campo += c; }
      else if (c === '"') aspas = true;
      else if (c === sep) { linha.push(campo); campo = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && texto[i + 1] === '\n') i++; linha.push(campo); linhas.push(linha); linha = []; campo = ''; }
      else campo += c;
    }
    if (campo || linha.length) { linha.push(campo); linhas.push(linha); }
    return linhas;
  }

  function lerPlanilha(nome, buf) {
    if (/\.csv$/i.test(nome)) return { abas: { CSV: lerCsv(buf.toString('utf8').replace(/^﻿/, '')) } };
    if (!XLSX) throw httpErro(503, 'O leitor de planilhas ainda está sendo instalado no servidor. Tente de novo em 1 minuto ou envie em CSV.');
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
    const abas = {};
    for (const n of wb.SheetNames) abas[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' });
    return { abas };
  }

  // Campos que o fechamento precisa e as palavras que costumam aparecer no cabeçalho do relatório da Shopee.
  const CAMPOS = {
    pedido: ['id do pedido', 'n do pedido', 'numero do pedido', 'order id', 'order sn', 'pedido'],
    data: ['data de conclusao do pagamento', 'data de liberacao', 'data da liberacao', 'data de pagamento', 'data do pedido', 'data de criacao do pedido', 'data'],
    bruto: ['subtotal do produto', 'preco original do produto', 'valor total do produto', 'valor do produto', 'subtotal', 'preco'],
    comissao: ['taxa de comissao', 'comissao'],
    servico: ['taxa de servico', 'servico'],
    transacao: ['taxa de transacao', 'transacao'],
    outras: ['outras taxas', 'taxa de campanha', 'ajuste'],
    liquido: ['valor total liberado', 'valor liberado', 'total liberado', 'valor de liquidacao', 'valor a receber', 'renda', 'total'],
    status: ['status do pedido', 'status'],
  };

  function localizarCabecalho(linhas) {
    let melhor = { linha: -1, pontos: 0 };
    for (let i = 0; i < Math.min(linhas.length, 40); i++) {
      const cel = linhas[i].map(semAcento);
      const pontos = Object.values(CAMPOS).filter((pal) => cel.some((c) => pal.some((p) => c.includes(p)))).length;
      if (pontos > melhor.pontos) melhor = { linha: i, pontos };
    }
    return melhor.linha;
  }

  function sugerirMapa(cab) {
    const c = cab.map(semAcento), usado = new Set(), mapa = {};
    for (const [campo, palavras] of Object.entries(CAMPOS)) {
      for (const p of palavras) {
        const i = c.findIndex((x, k) => !usado.has(k) && (x === p || x.startsWith(p) || x.includes(p)));
        if (i >= 0) { mapa[campo] = i; usado.add(i); break; }
      }
    }
    return mapa;
  }

  const numero = (v) => {
    if (typeof v === 'number') return v;
    let s = String(v ?? '').replace(/[R$\s]/g, '');
    if (!s) return 0;
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  };
  const dataIso = (v) => {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'number' && v > 30000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
    const s = String(v || '').trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/); if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return null;
  };

  // Converte as linhas com o mapa escolhido. Taxas viram valores positivos (custo).
  function converter(linhas, inicio, mapa) {
    const out = [];
    for (const l of linhas.slice(inicio + 1)) {
      const ped = String(l[mapa.pedido] ?? '').trim();
      if (!ped || /total/i.test(ped)) continue;
      const v = (k) => (mapa[k] === undefined || mapa[k] === '' ? 0 : numero(l[mapa[k]]));
      const data = dataIso(l[mapa.data]);
      out.push({
        pedido: ped, data, mes: data ? data.slice(0, 7) : null, bruto: r2(v('bruto')),
        comissao: r2(Math.abs(v('comissao'))), servico: r2(Math.abs(v('servico'))), transacao: r2(Math.abs(v('transacao'))), outras: r2(Math.abs(v('outras'))),
        liquido: r2(v('liquido')), status: mapa.status === undefined ? null : String(l[mapa.status] ?? ''),
      });
    }
    return out;
  }

  const previas = new Map(); // id da prévia → { linhas, inicio, nome, criado }
  function previaShopee(nome, buf, abaEscolhida) {
    const { abas } = lerPlanilha(nome, buf);
    const nomes = Object.keys(abas);
    let aba = abaEscolhida && abas[abaEscolhida] ? abaEscolhida : null;
    if (!aba) aba = nomes.map((n) => [n, localizarCabecalho(abas[n])]).filter(([, i]) => i >= 0).sort((a, b) => abas[b[0]].length - abas[a[0]].length)[0]?.[0] || nomes[0];
    const linhas = abas[aba];
    const inicio = Math.max(0, localizarCabecalho(linhas));
    const cab = (linhas[inicio] || []).map((x) => String(x));
    const mapa = sugerirMapa(cab);
    const id = crypto.randomBytes(8).toString('hex');
    previas.set(id, { linhas, inicio, nome, criado: Date.now() });
    for (const [k, p] of previas) if (Date.now() - p.criado > 30 * 60e3) previas.delete(k);
    const conv = converter(linhas, inicio, mapa);
    return { id, arquivo: nome, abas: nomes, aba, cabecalho: cab, mapa, amostra: conv.slice(0, 8), resumo: resumir(conv) };
  }
  function resumir(conv) {
    const porMes = {};
    for (const x of conv) {
      const m = (porMes[x.mes || 'sem data'] ||= { qtd: 0, bruto: 0, taxas: 0, liquido: 0 });
      m.qtd++; m.bruto += x.bruto; m.taxas += x.comissao + x.servico + x.transacao + x.outras; m.liquido += x.liquido;
    }
    for (const m of Object.values(porMes)) { m.bruto = r2(m.bruto); m.taxas = r2(m.taxas); m.liquido = r2(m.liquido); }
    return { linhas: conv.length, por_mes: porMes };
  }
  function confirmarShopee(id, mapa) {
    const p = previas.get(id);
    if (!p) throw httpErro(410, 'A prévia expirou. Envie o arquivo de novo.');
    for (const k of ['pedido', 'data', 'bruto', 'liquido']) if (mapa[k] === undefined || mapa[k] === '') throw httpErro(400, `Escolha a coluna de "${k}".`);
    const conv = converter(p.linhas, p.inicio, mapa).filter((x) => x.mes);
    const ins = db.prepare(`INSERT INTO fx_shopee (pedido,data,mes,bruto,comissao,servico,transacao,outras,liquido,status,arquivo,importado_em)
      VALUES (@pedido,@data,@mes,@bruto,@comissao,@servico,@transacao,@outras,@liquido,@status,@arquivo,@importado_em)
      ON CONFLICT(pedido) DO UPDATE SET data=excluded.data, mes=excluded.mes, bruto=excluded.bruto, comissao=excluded.comissao, servico=excluded.servico,
      transacao=excluded.transacao, outras=excluded.outras, liquido=excluded.liquido, status=excluded.status, arquivo=excluded.arquivo, importado_em=excluded.importado_em`);
    const em = agora();
    db.exec('BEGIN');
    try { for (const x of conv) ins.run({ ...x, arquivo: p.nome, importado_em: em }); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    previas.delete(id);
    db.prepare("INSERT INTO kv(k,v) VALUES('fx_shopee_mapa',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(mapa));
    evento('fechamento_shopee_importado', { arquivo: p.nome, linhas: conv.length });
    return { importados: conv.length, resumo: resumir(conv) };
  }

  // CSV para exportar (abre no Excel com acentos)
  function csv(linhas) {
    if (!linhas.length) return '﻿';
    const cols = Object.keys(linhas[0]);
    const esc = (v) => { const s = v === null || v === undefined ? '' : typeof v === 'number' ? String(v).replace('.', ',') : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    return '﻿' + [cols.join(';'), ...linhas.map((l) => cols.map((c) => esc(l[c])).join(';'))].join('\n');
  }

  // -------------------------------------------------------------------------
  // Rotas do painel (/api/admin/fechamento/...) — já autenticadas pelo server.js
  // -------------------------------------------------------------------------
  async function rotaAdmin(req, res, url) {
    const p = url.pathname, m = req.method;
    if (!p.startsWith('/api/admin/fechamento')) return false;
    const lerJson = async (limite) => { const t = await readBody(req, limite); try { return t ? JSON.parse(t) : {}; } catch { throw httpErro(400, 'JSON inválido.'); } };

    if (p === '/api/admin/fechamento/meses' && m === 'GET') {
      const sp = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 7);
      const lista = [...new Set([sp, ...meses()])].sort().reverse();
      send(res, 200, { meses: lista, estado, mcp: CFG.mcpSecret ? { configurado: true } : { configurado: false } }); return true;
    }
    if (p === '/api/admin/fechamento' && m === 'GET') { send(res, 200, fechamento(validarMes(url.searchParams.get('mes')))); return true; }
    if (p === '/api/admin/fechamento/sincronizar' && m === 'POST') {
      const b = await lerJson();
      validarMes(b.mes);
      if (estado.rodando) { send(res, 202, estado); return true; }
      sincronizar(b.mes, Array.isArray(b.fontes) && b.fontes.length ? b.fontes.filter((f) => ['mp', 'bling'].includes(f)) : ['mp', 'bling']);
      send(res, 202, { ...estado, rodando: true }); return true;
    }
    if (p === '/api/admin/fechamento/estado' && m === 'GET') { send(res, 200, estado); return true; }
    if (p === '/api/admin/fechamento/conferencia' && m === 'GET') { send(res, 200, conferirMl(validarMes(url.searchParams.get('mes')), 5000)); return true; }
    if (p === '/api/admin/fechamento/exportar' && m === 'GET') {
      const mes = validarMes(url.searchParams.get('mes')), tipo = url.searchParams.get('tipo') || 'mp';
      let linhas;
      if (tipo === 'mp') linhas = db.prepare(`SELECT id pagamento, pedido, canal, envio_tipo, aprovado, status, valor bruto, frete_comprador, juros_recebidos, reembolsado devolucao,
        tarifa_venda, envio, taxa_mp, outras, liquido, liberado, liberacao FROM fx_mp WHERE mes=? AND status IN ${PAGOS} ORDER BY aprovado`).all(mes);
      else if (tipo === 'bling') linhas = db.prepare('SELECT b.numero, b.numero_loja, b.data, b.total, b.total_produtos, b.situacao_valor, b.loja, l.canal FROM fx_bling b LEFT JOIN fx_lojas l ON l.loja=b.loja WHERE b.mes=? ORDER BY b.data').all(mes);
      else if (tipo === 'shopee') linhas = db.prepare('SELECT * FROM fx_shopee WHERE mes=? ORDER BY data').all(mes);
      else if (tipo === 'divergencias') {
        const c = conferirMl(mes, 100000);
        linhas = [
          ...c.pagos_sem_pedido_bling.itens.map((x) => ({ tipo: 'Pago no ML sem pedido no Bling', pedido: x.pedido, bling: '', valor_ml: x.valor, valor_bling: '', data: x.aprovado })),
          ...c.cancelado_no_bling.itens.map((x) => ({ tipo: 'Pago no ML, cancelado no Bling', pedido: x.pedido, bling: x.bling, valor_ml: x.valor, valor_bling: '', data: '' })),
          ...c.valor_diferente.itens.map((x) => ({ tipo: 'Valor diferente', pedido: x.pedido, bling: x.bling, valor_ml: x.valor_ml, valor_bling: x.valor_bling, data: '' })),
          ...c.bling_sem_pagamento.itens.map((x) => ({ tipo: 'No Bling sem pagamento no ML', pedido: x.pedido, bling: x.bling, valor_ml: '', valor_bling: x.valor, data: x.data })),
          ...c.casados_por_valor.itens.map((x) => ({ tipo: `Carrinho casado por ${x.como}`, pedido: x.pedidos_ml, bling: x.bling, valor_ml: x.valor, valor_bling: x.valor, data: x.data })),
        ];
      } else throw httpErro(400, 'Tipo inválido.');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="fechamento-${mes}-${tipo}.csv"`, 'Cache-Control': 'no-store' });
      res.end(csv(linhas)); return true;
    }
    if (p === '/api/admin/fechamento/shopee/previa' && m === 'POST') {
      const b = await lerJson(20 * 1024 * 1024);
      if (!b.arquivo || !b.conteudo) throw httpErro(400, 'Envie o arquivo.');
      const buf = Buffer.from(String(b.conteudo).replace(/^data:.*?;base64,/, ''), 'base64');
      const prev = previaShopee(String(b.arquivo).slice(0, 120), buf, b.aba);
      const salvo = db.prepare("SELECT v FROM kv WHERE k='fx_shopee_mapa'").get();
      if (salvo) { const ms = JSON.parse(salvo.v); if (Object.values(ms).every((i) => i === '' || i < prev.cabecalho.length)) prev.mapa_anterior = ms; }
      send(res, 200, prev); return true;
    }
    if (p === '/api/admin/fechamento/shopee/remapear' && m === 'POST') {
      const b = await lerJson();
      const pv = previas.get(b.id);
      if (!pv) throw httpErro(410, 'A prévia expirou. Envie o arquivo de novo.');
      const conv = converter(pv.linhas, pv.inicio, b.mapa || {});
      send(res, 200, { amostra: conv.slice(0, 8), resumo: resumir(conv) }); return true;
    }
    if (p === '/api/admin/fechamento/shopee/confirmar' && m === 'POST') { const b = await lerJson(); send(res, 200, confirmarShopee(b.id, b.mapa || {})); return true; }
    if (p === '/api/admin/fechamento/pedido' && m === 'GET') { send(res, 200, buscarPedido(url.searchParams.get('n'))); return true; }
    return false;
  }

  // -------------------------------------------------------------------------
  // MCP (Streamable HTTP, respostas JSON) em /mcp/<MCP_SECRET>
  // -------------------------------------------------------------------------
  const brl = (v) => (Number(v) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  function textoFechamento(f) {
    const l = [`# Fechamento ${f.mes}`, '', '| Canal | Vendas | Bruto | Taxas | % | Líquido | Bling (produtos) | Bling − bruto |', '|---|---:|---:|---:|---:|---:|---:|---:|'];
    for (const c of f.canais) l.push(`| ${c.nome} | ${c.qtd || 0} | ${brl(c.bruto)} | ${brl(c.taxas)} | ${String(c.pct_taxas || 0).replace(".", ",")}% | ${brl(c.liquido)} | ${c.bling ? brl(c.bling.total_produtos) : '—'} | ${c.dif_bling === null || c.dif_bling === undefined ? '—' : brl(c.dif_bling)} |`);
    l.push(`| **Total** | ${f.total.qtd} | ${brl(f.total.bruto)} | ${brl(f.total.taxas)} | ${String(f.total.pct_taxas).replace(".", ",")}% | ${brl(f.total.liquido)} | | |`);
    const ml = f.canais[0];
    l.push('', `Mercado Livre: tarifa de venda ${brl(ml.tarifa_venda)}, envio ${brl(ml.envio)}, taxas MP ${brl(ml.taxa_mp)}, outras ${brl(ml.outras)}; devoluções ${brl(ml.devolucoes)}; frete do comprador ${brl(ml.frete_comprador)}; juros ${brl(ml.juros)}; liberado ${brl(ml.liberado)}, a liberar ${brl(ml.a_liberar)}.`);
    const c = f.conferencia_ml;
    l.push('', `Conferência ML × Bling: ${c.pagos_sem_pedido_bling.qtd} pagos sem pedido no Bling (${brl(c.pagos_sem_pedido_bling.valor)}); ${c.cancelado_no_bling.qtd} cancelados no Bling mas pagos; ${c.valor_diferente.qtd} com valor diferente; ${c.bling_sem_pagamento.qtd} no Bling sem pagamento (${brl(c.bling_sem_pagamento.valor)}); ${c.casados_por_valor.qtd} carrinhos casados por valor e data (${brl(c.casados_por_valor.valor)}).`);
    l.push('', ...f.notas.map((n) => `- ${n}`));
    if (!f.sincronizacao.mp && !f.sincronizacao.bling) l.push('', '⚠️ Mês ainda não sincronizado. Use a ferramenta sincronizar.');
    return l.join('\n');
  }

  const FERRAMENTAS = [
    { name: 'fechamento_mensal', description: 'Fechamento de um mês da Mio Peças: quantidade de vendas, bruto, taxas (por tipo), líquido recebido e a liberar por canal (Mercado Livre, Shopee, loja própria), comparado com os pedidos do Bling.', inputSchema: { type: 'object', properties: { mes: { type: 'string', description: 'Mês no formato AAAA-MM, ex.: 2026-10' } }, required: ['mes'] } },
    { name: 'divergencias_ml_bling', description: 'Lista pedidos do Mercado Livre que não batem com o Bling no mês: pagos sem pedido no Bling, cancelados no Bling mas pagos, valor diferente, pedidos no Bling sem pagamento, e carrinhos casados por valor e data.', inputSchema: { type: 'object', properties: { mes: { type: 'string' }, tipo: { type: 'string', enum: ['pagos_sem_pedido_bling', 'cancelado_no_bling', 'valor_diferente', 'bling_sem_pagamento', 'casados_por_valor', 'todos'] }, limite: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['mes'] } },
    { name: 'buscar_pedido', description: 'Mostra o que existe sobre um pedido no Mercado Pago (pagamento, taxas, líquido), no Bling e no relatório da Shopee. Aceita o número do pedido do marketplace, o número do pedido no Bling ou o id do pagamento.', inputSchema: { type: 'object', properties: { numero: { type: 'string' } }, required: ['numero'] } },
    { name: 'sincronizar', description: 'Atualiza os dados de um mês a partir do Mercado Pago e do Bling. Leva de 1 a 3 minutos; consulte status_sincronizacao.', inputSchema: { type: 'object', properties: { mes: { type: 'string' } }, required: ['mes'] } },
    { name: 'status_sincronizacao', description: 'Mostra se há sincronização rodando e quando cada mês foi atualizado.', inputSchema: { type: 'object', properties: {} } },
  ];
  const ok = (texto, dados) => ({ content: [{ type: 'text', text: texto + (dados ? `\n\n\`\`\`json\n${JSON.stringify(dados, null, 1).slice(0, 60000)}\n\`\`\`` : '') }] });

  async function chamar(nome, a = {}) {
    if (nome === 'fechamento_mensal') { const f = fechamento(validarMes(a.mes)); return ok(textoFechamento(f), { total: f.total, canais: f.canais, sincronizacao: f.sincronizacao }); }
    if (nome === 'divergencias_ml_bling') {
      const c = conferirMl(validarMes(a.mes), Math.min(Number(a.limite) || 100, 500));
      const sel = !a.tipo || a.tipo === 'todos' ? c : { [a.tipo]: c[a.tipo] };
      return ok(`Divergências ML × Bling em ${a.mes}`, sel);
    }
    if (nome === 'buscar_pedido') return ok(`Pedido ${a.numero}`, buscarPedido(a.numero));
    if (nome === 'sincronizar') { validarMes(a.mes); if (!estado.rodando) sincronizar(a.mes); return ok(`Sincronização de ${a.mes} iniciada. Consulte status_sincronizacao em 1 a 3 minutos.`); }
    if (nome === 'status_sincronizacao') return ok('Status', { agora: estado, meses: db.prepare('SELECT * FROM fx_sync ORDER BY mes DESC, fonte').all() });
    throw Object.assign(new Error(`Ferramenta desconhecida: ${nome}`), { rpc: -32601 });
  }

  async function rpc(msg) {
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mio-fechamento', version: '1.0.0' }, instructions: 'Fechamento mensal da Mio Peças (online). Somente leitura, exceto sincronizar, que só atualiza o cache local. Valores em R$.' } };
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: FERRAMENTAS } };
      if (method === 'tools/call') {
        try { return { jsonrpc: '2.0', id, result: await chamar(params?.name, params?.arguments || {}) }; }
        catch (e) { if (e.rpc) throw e; return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }; }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${method}` } };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: e.rpc || -32603, message: e.message } };
    }
  }

  const igual = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
  async function rotaMcp(req, res, url) {
    if (!(url.pathname === '/mcp' || url.pathname.startsWith('/mcp/'))) return false;
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const naRota = url.pathname.startsWith('/mcp/') ? url.pathname.slice(5) : '';
    if (!CFG.mcpSecret || !((bearer && igual(bearer, CFG.mcpSecret)) || (naRota && igual(naRota, CFG.mcpSecret)))) { send(res, 401, { error: 'unauthorized' }); return true; }
    if (req.method !== 'POST') { send(res, 405, { error: 'method not allowed' }, { Allow: 'POST' }); return true; }
    let payload;
    try { payload = JSON.parse(await readBody(req, 256 * 1024)); } catch { send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }); return true; }
    const lote = Array.isArray(payload) ? payload : [payload];
    const respostas = [];
    for (const msg of lote) if (msg && msg.id !== undefined && msg.method) respostas.push(await rpc(msg));
    if (!respostas.length) { res.writeHead(202); res.end(); return true; }
    send(res, 200, Array.isArray(payload) ? respostas : respostas[0]);
    return true;
  }

  return { rotaAdmin, rotaMcp, sincronizar, fechamento, lerPagamento, converter, sugerirMapa, localizarCabecalho, _rpc: rpc };
};
