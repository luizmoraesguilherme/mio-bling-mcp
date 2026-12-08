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
  const hojeSp = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const dataBr = (d) => d.split('-').reverse().join('/');
  const NOME_MES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const DIA_SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  const diaDaSemana = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
  const validarData = (d) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) || Number.isNaN(new Date(`${d}T12:00:00Z`).getTime())) throw httpErro(400, 'Data inválida. Use AAAA-MM-DD.');
    return d;
  };
  // Período de fechamento: dia, semana (segunda a domingo), mês ou intervalo livre. Datas no horário de São Paulo.
  function periodo({ tipo = 'mes', data, mes, ini, fim } = {}) {
    let P;
    if (tipo === 'dia') { const d = validarData(data || hojeSp()); P = { ini: d, fim: d, rotulo: `${DIA_SEMANA[diaDaSemana(d)]}, ${dataBr(d)}`, anterior: somarDias(d, -1), proximo: somarDias(d, 1) }; }
    else if (tipo === 'semana') {
      const d = validarData(data || hojeSp());
      const seg = somarDias(d, -((diaDaSemana(d) + 6) % 7));
      P = { ini: seg, fim: somarDias(seg, 6), rotulo: `Semana de ${dataBr(seg).slice(0, 5)} a ${dataBr(somarDias(seg, 6))}`, anterior: somarDias(seg, -7), proximo: somarDias(seg, 7) };
    } else if (tipo === 'periodo') {
      validarData(ini); validarData(fim);
      if (fim < ini) throw httpErro(400, 'A data final precisa ser depois da inicial.');
      if (diasEntre(ini, fim) > 92) throw httpErro(400, 'Escolha um intervalo de até 3 meses.');
      P = { ini, fim, rotulo: `${dataBr(ini)} a ${dataBr(fim)}` };
    } else {
      tipo = 'mes';
      const m = validarMes(mes || (data ? String(data).slice(0, 7) : hojeSp().slice(0, 7)));
      const l = limitesMes(m);
      const [a, n] = m.split('-').map(Number);
      const ant = new Date(Date.UTC(a, n - 2, 1)).toISOString().slice(0, 7), prox = new Date(Date.UTC(a, n, 1)).toISOString().slice(0, 7);
      P = { ...l, rotulo: `${NOME_MES[n - 1]} de ${a}`, mes: m, anterior: ant, proximo: prox };
    }
    P.tipo = tipo;
    P.dias = diasEntre(P.ini, P.fim) + 1;
    P.meses = mesesEntre(P.ini, P.fim);
    P.em_andamento = P.fim >= hojeSp();
    return P;
  }
  const mesesEntre = (ini, fim) => { const out = []; let m = ini.slice(0, 7); while (m <= fim.slice(0, 7)) { out.push(m); const [a, n] = m.split('-').map(Number); m = new Date(Date.UTC(a, n, 1)).toISOString().slice(0, 7); } return out; };
  // Dia (São Paulo) do pagamento no Mercado Pago: data de aprovação, ou de criação se ainda não aprovado.
  const DIA_MP = "date(COALESCE(aprovado, criado), '-3 hours')";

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

  // Busca os pagamentos aprovados no intervalo, com dias de margem para casar pedidos na virada do período.
  async function syncMp(ini, fim, margem = 3) {
    if (!CFG.mpToken) throw new Error('Sem MP_ACCESS_TOKEN configurado.');
    const begin = `${somarDias(ini, -margem)}T00:00:00.000-03:00`, end = `${somarDias(fim, margem)}T23:59:59.999-03:00`;
    let n = 0;
    const em = agora();
    // 1ª passada: aprovados (pela data de aprovação). 2ª: os que nunca foram aprovados — cancelados, pendentes,
    // recusados — pela data de criação. Servem só para explicar pedidos do Bling sem pagamento; não entram nas somas.
    for (const [range, status] of [['date_approved', null], ['date_created', 'cancelled'], ['date_created', 'pending'], ['date_created', 'rejected']]) {
    let offset = 0, total = Infinity;
    while (offset < total && offset < 10000) {
      const q = new URLSearchParams({ sort: range, criteria: 'asc', range, begin_date: begin, end_date: end, limit: '100', offset: String(offset) });
      if (status) q.set('status', status);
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

  async function syncBling(ini, fim, margem = 3) {
    const em = agora();
    let n = 0;
    for (let pagina = 1; pagina < 400; pagina++) {
      const r = await bling('GET', '/pedidos/vendas', { query: { pagina, limite: 100, dataInicial: somarDias(ini, -margem), dataFinal: somarDias(fim, margem) } });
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
  // alvo: "AAAA-MM" (mês inteiro) ou { ini, fim } (intervalo; registrado como "ini..fim").
  const estado = { rodando: false, mes: null, rotulo: '', etapa: '', erro: null, fim: null };
  async function sincronizar(alvo, fontes = ['mp', 'bling']) {
    let ini, fim, chave, margem = 3;
    if (typeof alvo === 'string') { validarMes(alvo); ({ ini, fim } = limitesMes(alvo)); chave = alvo; }
    else { ({ ini, fim } = alvo); validarData(ini); validarData(fim); chave = ini === limitesMes(ini.slice(0, 7)).ini && fim === limitesMes(ini.slice(0, 7)).fim ? ini.slice(0, 7) : `${ini}..${fim}`; margem = 1; }
    const mes = chave;
    if (estado.rodando) return estado;
    Object.assign(estado, { rodando: true, mes, rotulo: chave.includes('..') ? `${dataBr(ini)} a ${dataBr(fim)}` : chave, etapa: '', erro: null, fim: null });
    const reg = db.prepare('INSERT INTO fx_sync (mes,fonte,em,qtd,erro) VALUES (?,?,?,?,?) ON CONFLICT(mes,fonte) DO UPDATE SET em=excluded.em, qtd=excluded.qtd, erro=excluded.erro');
    try {
      for (const f of fontes) {
        estado.etapa = f === 'mp' ? 'Mercado Pago' : 'Bling';
        try {
          const n = f === 'mp' ? await syncMp(ini, fim, margem) : await syncBling(ini, fim, margem);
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
  // De hora em hora (7h às 22h), atualiza os últimos 3 dias para a visão diária ficar em dia.
  setInterval(() => {
    const sp = new Date(Date.now() - 3 * 3600e3), h = sp.getUTCHours();
    if (h < 7 || h > 22 || estado.rodando || !CFG.mpToken) return;
    const chave = `${sp.toISOString().slice(0, 13)}`;
    if (db.prepare("SELECT v FROM kv WHERE k='fx_auto_h'").get()?.v === JSON.stringify(chave)) return;
    db.prepare("INSERT INTO kv(k,v) VALUES('fx_auto_h',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(chave));
    const hoje = hojeSp();
    sincronizar({ ini: somarDias(hoje, -2), fim: hoje }).catch(() => {});
  }, 5 * 60e3).unref();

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

  function somaBling(P, canal) {
    const lojas = Object.values(canalDaLoja()).filter((l) => l.canal === canal).map((l) => l.loja);
    if (!lojas.length) return { qtd: 0, total: 0, total_produtos: 0, cancelados: 0, lojas: [] };
    const ph = lojas.map(() => '?').join(',');
    const s = db.prepare(`SELECT SUM(CASE WHEN situacao_valor<>2 THEN 1 ELSE 0 END) qtd, SUM(CASE WHEN situacao_valor<>2 THEN total ELSE 0 END) total,
      SUM(CASE WHEN situacao_valor<>2 THEN total_produtos ELSE 0 END) total_produtos, SUM(CASE WHEN situacao_valor=2 THEN 1 ELSE 0 END) cancelados
      FROM fx_bling WHERE data BETWEEN ? AND ? AND loja IN (${ph})`).get(P.ini, P.fim, ...lojas);
    return { qtd: s.qtd || 0, total: r2(s.total), total_produtos: r2(s.total_produtos), cancelados: s.cancelados || 0, lojas };
  }

  function somaShopee(P) {
    const s = db.prepare(`SELECT COUNT(*) qtd, SUM(bruto) bruto, SUM(comissao) comissao, SUM(servico) servico, SUM(transacao) transacao, SUM(outras) outras,
      SUM(liquido) liquido, MAX(importado_em) importado_em, GROUP_CONCAT(DISTINCT arquivo) arquivos FROM fx_shopee WHERE substr(data,1,10) BETWEEN ? AND ?`).get(P.ini, P.fim);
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
  function conferirMl(alvo, limite = 300) {
    const P = typeof alvo === 'string' ? periodo({ tipo: 'mes', mes: alvo }) : alvo;
    const dentro = (d) => !!d && d >= P.ini && d <= P.fim;
    const lojasMl = Object.values(canalDaLoja()).filter((l) => l.canal === 'ml').map((l) => l.loja);
    const ph = lojasMl.map(() => '?').join(',') || 'NULL';
    const pagos = db.prepare(`SELECT pedido, SUM(valor) valor, SUM(reembolsado) reembolsado, MIN(aprovado) aprovado, MAX(descricao) descricao, MAX(grupo) grupo, MIN(${DIA_MP}) mes
      FROM fx_mp WHERE canal='ml' AND status IN ${PAGOS} GROUP BY pedido`).all();
    const blings = db.prepare(`SELECT numero_loja, SUM(total_produtos) tp, MIN(situacao_valor) sv, MIN(numero) numero, MIN(data) data, MIN(data) mes
      FROM fx_bling WHERE loja IN (${ph}) AND numero_loja <> '' GROUP BY numero_loja`).all(...lojasMl);
    const blingPor = new Map(blings.map((b) => [b.numero_loja, b]));
    const pagoPor = new Map(pagos.map((p) => [p.pedido, p]));
    // Pagamentos do ML que não contam como venda (cancelados, recusados, pendentes) e os devolvidos, para explicar divergências.
    const naoPagos = db.prepare(`SELECT pedido, status, status_det, valor, reembolsado, ${DIA_MP} dia FROM fx_mp WHERE canal='ml' AND (status NOT IN ${PAGOS} OR status IN ('refunded','charged_back'))`).all();
    const naoPagoPor = new Map();
    for (const x of naoPagos) { const l = naoPagoPor.get(x.pedido) || []; l.push(x); naoPagoPor.set(x.pedido, l); }
    const MOTIVO = {
      cancelled: ['cancelado', 'Venda cancelada no Mercado Livre'], rejected: ['cancelado', 'Pagamento recusado (venda não se concretizou)'],
      pending: ['pendente', 'Pagamento ainda pendente no Mercado Livre'], refunded: ['devolucao', 'Venda devolvida/reembolsada no Mercado Livre'],
      charged_back: ['devolucao', 'Contestação (chargeback) no Mercado Livre'], in_process: ['pendente', 'Pagamento em análise no Mercado Livre'],
    };
    const motivoDe = (lista) => {
      const ordem = ['refunded', 'charged_back', 'cancelled', 'rejected', 'pending', 'in_process'];
      const st = ordem.find((o) => lista.some((x) => x.status === o));
      return st ? { motivo: MOTIVO[st][0], motivo_txt: MOTIVO[st][1] } : {};
    };
    // Pedido do Bling com número de pacote: procura um pagamento não aprovado/devolvido de mesmo valor em até 2 dias.
    const usadosNp = new Set();
    const motivoPorValor = (b) => {
      const c = naoPagos.find((x) => !usadosNp.has(x) && !pagoPor.has(x.pedido) && Math.abs(r2(x.valor) - r2(b.valor)) <= 0.01 && x.dia && diasEntre(b.data, x.dia) <= 2);
      if (!c) return {};
      usadosNp.add(c);
      const m = motivoDe([c]);
      return m.motivo ? { motivo: m.motivo, motivo_txt: `${m.motivo_txt} (provável: mesmo valor e data, pedido ${c.pedido})` } : {};
    };

    const semBling = [], valorDif = [], canceladoNoBling = [], devolvidoAtivo = [];
    for (const p of pagos) {
      const vendido = r2(p.valor - p.reembolsado);
      const b = blingPor.get(p.pedido);
      if (!b) {
        if (vendido > 0) {
          const st = db.prepare('SELECT GROUP_CONCAT(DISTINCT status) s FROM fx_mp WHERE pedido=?').get(p.pedido).s || '';
          const m = st.includes('in_mediation') ? { motivo: 'mediacao', motivo_txt: 'Em mediação/reclamação no Mercado Livre' } : p.reembolsado > 0 ? { motivo: 'devolucao', motivo_txt: `Devolução parcial de ${brl(p.reembolsado)}` } : {};
          semBling.push({ pedido: p.pedido, valor: r2(p.valor), aprovado: p.aprovado, dia: diaSp(p.aprovado), descricao: p.descricao, grupo: p.grupo, mes: p.mes, ...m });
        }
        continue;
      }
      if (!dentro(p.mes)) continue;
      if (p.reembolsado > 0 && b.sv !== 2) devolvidoAtivo.push({ pedido: p.pedido, bling: b.numero, valor: r2(p.valor), devolvido: r2(p.reembolsado), data: b.data, motivo: 'devolucao', motivo_txt: vendido > 0 ? 'Devolução parcial' : 'Devolução total' });
      if (b.sv === 2 && vendido > 0) canceladoNoBling.push({ pedido: p.pedido, bling: b.numero, valor: r2(p.valor) });
      else if (Math.abs(r2(b.tp) - r2(p.valor)) > 0.01) valorDif.push({ pedido: p.pedido, bling: b.numero, valor_ml: r2(p.valor), valor_bling: r2(b.tp), diferenca: r2(b.tp - p.valor), ...(p.reembolsado > 0 ? { motivo: 'devolucao', motivo_txt: `Devolução parcial de ${brl(p.reembolsado)}` } : {}) });
    }
    let semPagamento = blings.filter((b) => b.sv !== 2 && !pagoPor.has(b.numero_loja)).map((b) => ({ bling: b.numero, pedido: b.numero_loja, data: b.data, valor: r2(b.tp), mes: b.mes, ...(naoPagoPor.has(b.numero_loja) ? motivoDe(naoPagoPor.get(b.numero_loja)) : {}) }));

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
    const restoMp = semBling.filter((x) => !usadosMp.has(x.pedido) && dentro(x.mes)).map(({ grupo, dia, mes: _m, ...x }) => x);
    semPagamento = semPagamento.filter((x) => !usadosBl.has(x.pedido) && dentro(x.mes)).map(({ mes: _m, ...x }) => (x.motivo ? x : { ...x, ...motivoPorValor(x) }));
    const casadosMes = casados.filter((x) => dentro(x.mes)).map(({ mes: _m, ...x }) => x);
    const tot = (l, k = 'valor') => r2(l.reduce((s, x) => s + x[k], 0));
    // Quanto de cada lista é explicado por cancelamento/devolução/pendência no ML (marcados) e quanto sobra para investigar.
    const marcar = (g, k = 'valor') => {
      const exp = g.itens.filter((x) => x.motivo);
      const por = {};
      for (const x of exp) { const m = (por[x.motivo] ||= { qtd: 0, valor: 0 }); m.qtd++; m.valor = r2(m.valor + (x[k] || 0)); }
      g.explicados = { qtd: exp.length, valor: tot(exp, k), por_motivo: por };
      g.investigar = { qtd: g.itens.length - exp.length, valor: r2(tot(g.itens, k) - tot(exp, k)) };
      g.itens.sort((a, b) => (a.motivo ? 1 : 0) - (b.motivo ? 1 : 0));
      return g;
    };
    const lim = (g) => ({ ...g, itens: g.itens.slice(0, limite) });
    const res = {
      pagos_sem_pedido_bling: { qtd: restoMp.length, valor: tot(restoMp), itens: restoMp },
      bling_sem_pagamento: { qtd: semPagamento.length, valor: tot(semPagamento), itens: semPagamento, obs: 'Pedido no Bling sem pagamento correspondente no Mercado Pago, nem por número, nem como carrinho de mesmo valor e data.' },
      valor_diferente: { qtd: valorDif.length, diferenca: tot(valorDif, 'diferenca'), itens: valorDif },
      cancelado_no_bling: { qtd: canceladoNoBling.length, valor: tot(canceladoNoBling), itens: canceladoNoBling },
      devolvido_ativo_no_bling: { qtd: devolvidoAtivo.length, valor: tot(devolvidoAtivo, 'devolvido'), itens: devolvidoAtivo, obs: 'Venda devolvida (reembolsada) no Mercado Livre, mas o pedido segue ativo no Bling. Normalmente precisa cancelar o pedido ou emitir a nota de devolução.' },
      casados_por_valor: { qtd: casadosMes.length, valor: tot(casadosMes), itens: casadosMes, obs: 'Pedidos do Bling com número de pacote, casados com o grupo de pagamentos do mesmo checkout ou com um pagamento de mesmo valor e data (até 2 dias). Com o app do Mercado Livre dá para confirmar pelo número do pacote.' },
    };
    for (const k of Object.keys(res)) marcar(res[k], k === 'devolvido_ativo_no_bling' ? 'devolvido' : k === 'valor_diferente' ? 'diferenca' : 'valor');
    return Object.fromEntries(Object.entries(res).map(([k, g]) => [k, lim(g)]));
  }

  // Situação da sincronização que cobre o período: a mais recente de cada fonte cujo intervalo contém o período inteiro.
  function syncDoPeriodo(P) {
    const cobre = (chave) => { const [a, b] = chave.includes('..') ? chave.split('..') : [limitesMes(chave).ini, limitesMes(chave).fim]; return a <= P.ini && b >= P.fim; };
    const toca = (chave) => { const [a, b] = chave.includes('..') ? chave.split('..') : [limitesMes(chave).ini, limitesMes(chave).fim]; return a <= P.fim && b >= P.ini; };
    const linhas = db.prepare('SELECT mes, fonte, em, qtd, erro FROM fx_sync ORDER BY em DESC').all().filter((r) => /^\d{4}-\d{2}(-\d{2}\.\.\d{4}-\d{2}-\d{2})?$/.test(r.mes) || /^\d{4}-\d{2}$/.test(r.mes));
    const out = {};
    for (const f of ['mp', 'bling']) {
      const r = linhas.find((x) => x.fonte === f && cobre(x.mes)) || null;
      // Para um período de vários meses, vale a sincronização mais antiga entre os meses.
      if (!r && P.meses.length > 1) {
        const porMes = P.meses.map((m) => linhas.find((x) => x.fonte === f && (x.mes === m || (x.mes.includes('..') && cobre(x.mes)))));
        if (porMes.every(Boolean)) { out[f] = porMes.sort((a, b) => (a.em < b.em ? -1 : 1))[0]; continue; }
      }
      out[f] = r || (linhas.find((x) => x.fonte === f && toca(x.mes)) ? { ...linhas.find((x) => x.fonte === f && toca(x.mes)), parcial: true } : undefined);
      if (!out[f]) delete out[f];
    }
    return out;
  }

  function totaisRapidos(P) {
    const mp = db.prepare(`SELECT COUNT(*) qtd, SUM(valor) bruto, SUM(tarifa_venda+envio+taxa_mp+outras) taxas, SUM(liquido) liquido FROM fx_mp WHERE status IN ${PAGOS} AND canal IN ('ml','loja') AND ${DIA_MP} BETWEEN ? AND ?`).get(P.ini, P.fim);
    const sh = somaShopee(P);
    return { qtd: (mp.qtd || 0) + sh.qtd, bruto: r2((mp.bruto || 0) + sh.bruto), taxas: r2((mp.taxas || 0) + sh.taxas), liquido: r2((mp.liquido || 0) + sh.liquido) };
  }

  // Série dia a dia do período (para semana, mês e intervalo).
  function porDia(P) {
    const mp = db.prepare(`SELECT ${DIA_MP} dia, canal, COUNT(*) qtd, SUM(valor) bruto, SUM(reembolsado) devolucoes, SUM(tarifa_venda+envio+taxa_mp+outras) taxas, SUM(liquido) liquido
      FROM fx_mp WHERE status IN ${PAGOS} AND canal IN ('ml','loja') AND ${DIA_MP} BETWEEN ? AND ? GROUP BY dia, canal`).all(P.ini, P.fim);
    const sh = db.prepare(`SELECT substr(data,1,10) dia, COUNT(*) qtd, SUM(bruto) bruto, SUM(comissao+servico+transacao+outras) taxas, SUM(liquido) liquido FROM fx_shopee WHERE substr(data,1,10) BETWEEN ? AND ? GROUP BY dia`).all(P.ini, P.fim);
    const lojas = canalDaLoja();
    const bl = db.prepare(`SELECT data dia, loja, SUM(CASE WHEN situacao_valor<>2 THEN 1 ELSE 0 END) qtd, SUM(CASE WHEN situacao_valor<>2 THEN total_produtos ELSE 0 END) total FROM fx_bling WHERE data BETWEEN ? AND ? GROUP BY data, loja`).all(P.ini, P.fim);
    const dias = new Map();
    const zb = () => ({ qtd: 0, total: 0 });
    const zc = () => ({ qtd: 0, bruto: 0, devolucoes: 0, taxas: 0, liquido: 0 });
    for (let d = P.ini; d <= P.fim; d = somarDias(d, 1)) dias.set(d, { dia: d, semana: DIA_SEMANA[diaDaSemana(d)], ml: zc(), shopee: zc(), loja: zc(), bling: { qtd: 0, total: 0, ml: zb(), shopee: zb(), loja: zb() } });
    const somar = (alvo, x) => { alvo.qtd += x.qtd || 0; alvo.bruto = r2(alvo.bruto + (x.bruto || 0)); alvo.devolucoes = r2(alvo.devolucoes + (x.devolucoes || 0)); alvo.taxas = r2(alvo.taxas + (x.taxas || 0)); alvo.liquido = r2(alvo.liquido + (x.liquido || 0)); };
    for (const x of mp) if (dias.has(x.dia)) somar(dias.get(x.dia)[x.canal], x);
    for (const x of sh) if (dias.has(x.dia)) somar(dias.get(x.dia).shopee, x);
    for (const x of bl) {
      const d = dias.get(x.dia), c = lojas[x.loja]?.canal;
      if (!d || !['ml', 'shopee', 'loja'].includes(c)) continue;
      d.bling.qtd += x.qtd || 0; d.bling.total = r2(d.bling.total + (x.total || 0));
      d.bling[c].qtd += x.qtd || 0; d.bling[c].total = r2(d.bling[c].total + (x.total || 0));
    }
    // Comparação com o Bling: o Bling cancela o pedido devolvido, então compara com o vendido menos devoluções.
    // A Shopee só entra na comparação quando o relatório do período foi importado.
    const comShopee = somaShopee(P).qtd > 0;
    return [...dias.values()].map((d) => {
      const vendas = { qtd: d.ml.qtd + d.shopee.qtd + d.loja.qtd, bruto: r2(d.ml.bruto + d.shopee.bruto + d.loja.bruto), taxas: r2(d.ml.taxas + d.shopee.taxas + d.loja.taxas), liquido: r2(d.ml.liquido + d.shopee.liquido + d.loja.liquido) };
      const vendido = r2(d.ml.bruto - d.ml.devolucoes + d.loja.bruto - d.loja.devolucoes + (comShopee ? d.shopee.bruto : 0));
      const blingComparado = r2(d.bling.ml.total + d.bling.loja.total + (comShopee ? d.bling.shopee.total : 0));
      return { ...d, total: vendas, vendido_sem_devolucoes: vendido, bling_comparado: blingComparado, shopee_na_comparacao: comShopee, dif_bling: r2(blingComparado - vendido) };
    });
  }

  // Dinheiro que ficou disponível no Mercado Pago no período (pela data de liberação).
  function liberadoNoPeriodo(P) {
    const r = db.prepare(`SELECT canal, COUNT(*) qtd, SUM(liquido) valor FROM fx_mp WHERE status IN ${PAGOS} AND liberacao IS NOT NULL AND date(liberacao, '-3 hours') BETWEEN ? AND ? AND date(liberacao, '-3 hours') <= ? GROUP BY canal`).all(P.ini, P.fim, hojeSp());
    const por = Object.fromEntries(r.map((x) => [x.canal, { qtd: x.qtd, valor: r2(x.valor) }]));
    return { total: r2(r.reduce((s, x) => s + (x.valor || 0), 0)), qtd: r.reduce((s, x) => s + x.qtd, 0), por_canal: por };
  }

  function fechamento(alvo, { detalhes = false } = {}) {
    const P = typeof alvo === 'string' ? periodo({ tipo: 'mes', mes: validarMes(alvo) }) : alvo;
    const W = `${DIA_MP} BETWEEN ? AND ?`, A = [P.ini, P.fim];
    const ml = somaMp(`canal='ml' AND ${W}`, A);
    const mlFull = somaMp(`canal='ml' AND ${W} AND envio_tipo='full'`, A);
    const loja = somaMp(`canal='loja' AND ${W}`, A);
    const outros = somaMp(`canal='outros' AND ${W}`, A);
    const shopee = somaShopee(P);
    const bl = { ml: somaBling(P, 'ml'), shopee: somaBling(P, 'shopee'), loja: somaBling(P, 'loja') };
    const sync = syncDoPeriodo(P);
    const conferencia = conferirMl(P, detalhes ? 1000 : 50);
    const canais = [
      { canal: 'ml', nome: NOMES.ml, fonte: 'Mercado Pago', ...ml, bling: bl.ml, dif_bling: r2(bl.ml.total_produtos - (ml.bruto - ml.devolucoes)),
        sub: [{ canal: 'ml_full', nome: NOMES.ml_full, ...mlFull }, { canal: 'ml_normal', nome: NOMES.ml_normal, ...somaMp(`canal='ml' AND ${W} AND (envio_tipo IS NULL OR envio_tipo<>'full')`, A) }] },
      { canal: 'shopee', nome: NOMES.shopee, fonte: shopee.qtd ? 'Relatório importado' : 'Falta importar o relatório', qtd: shopee.qtd, bruto: shopee.bruto,
        taxas: shopee.taxas, pct_taxas: shopee.pct_taxas, liquido: shopee.liquido, detalhe_taxas: { comissao: shopee.comissao, servico: shopee.servico, transacao: shopee.transacao, outras: shopee.outras },
        importado_em: shopee.importado_em, arquivos: shopee.arquivos, bling: bl.shopee, dif_bling: shopee.qtd ? r2(bl.shopee.total_produtos - shopee.bruto) : null },
      { canal: 'loja', nome: NOMES.loja, fonte: 'Mercado Pago', ...loja, bling: bl.loja, dif_bling: r2(bl.loja.total_produtos - (loja.bruto - loja.devolucoes)) },
    ];
    if (outros.qtd) canais.push({ canal: 'outros', nome: NOMES.outros, fonte: 'Mercado Pago', ...outros });
    const tot = canais.reduce((t, c) => ({ qtd: t.qtd + (c.qtd || 0), bruto: t.bruto + (c.bruto || 0), taxas: t.taxas + (c.taxas || 0), liquido: t.liquido + (c.liquido || 0) }), { qtd: 0, bruto: 0, taxas: 0, liquido: 0 });
    // Comparação com o período anterior de mesmo tamanho (mês com mês, semana com semana, dia com dia).
    const antP = P.tipo === 'mes' ? periodo({ tipo: 'mes', mes: P.anterior }) : P.tipo === 'periodo' ? { ini: somarDias(P.ini, -P.dias), fim: somarDias(P.ini, -1) } : periodo({ tipo: P.tipo, data: P.anterior });
    // Período em andamento: compara com o mesmo trecho do período anterior (ex.: 1 a 8 contra 1 a 8 do mês passado).
    if (P.em_andamento && P.tipo !== 'dia') { const corridos = diasEntre(P.ini, hojeSp()); antP.fim = somarDias(antP.ini, corridos); }
    const anterior = { ini: antP.ini, fim: antP.fim, ...totaisRapidos(antP) };
    return {
      mes: P.mes || null, periodo: P, rotulo: P.rotulo, gerado_em: agora(), sincronizacao: sync,
      total: { qtd: tot.qtd, bruto: r2(tot.bruto), taxas: r2(tot.taxas), liquido: r2(tot.liquido), pct_taxas: tot.bruto ? r2((tot.taxas / tot.bruto) * 100) : 0 },
      anterior, liberado_no_periodo: liberadoNoPeriodo(P),
      canais, conferencia_ml: conferencia, por_dia: P.dias > 1 ? porDia(P) : null,
      notas: [
        'Mercado Livre e loja própria: por data de aprovação do pagamento (horário de São Paulo), com valores do Mercado Pago (cada encargo separado).',
        'Bruto = valor dos produtos. Frete pago pelo comprador e juros de parcelamento aparecem à parte e entram no líquido.',
        'Líquido = bruto + frete do comprador + juros − devoluções − taxas. "A liberar" é o que ainda não caiu para saque.',
        'Shopee: pela data do relatório importado. Bling: pedidos de venda pela data do pedido, sem os cancelados, pelo valor dos produtos.',
        'Diferença com o Bling = valor no Bling − (vendido − devoluções). Devoluções saem da conta porque o Bling cancela o pedido devolvido. Sem o relatório da Shopee, os pedidos Shopee do Bling ficam fora da comparação.',
        'Não inclui cobranças fora da venda (armazenagem do Full, publicidade, fatura mensal do ML).',
        ...(P.tipo !== 'mes' ? ['Na visão diária e semanal, uma venda aprovada perto da meia-noite pode cair no Bling no dia seguinte. A conferência casa pedidos com até 2 dias de diferença.'] : []),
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
    const lerP = () => { const q = url.searchParams; return periodo({ tipo: q.get('tipo') || 'mes', data: q.get('data') || undefined, mes: q.get('mes') || undefined, ini: q.get('ini') || undefined, fim: q.get('fim') || undefined }); };
    if (p === '/api/admin/fechamento' && m === 'GET') { send(res, 200, fechamento(lerP())); return true; }
    if (p === '/api/admin/fechamento/sincronizar' && m === 'POST') {
      const b = await lerJson();
      const alvo = b.ini && b.fim ? { ini: validarData(b.ini), fim: validarData(b.fim) } : validarMes(b.mes);
      if (estado.rodando) { send(res, 202, estado); return true; }
      sincronizar(alvo, Array.isArray(b.fontes) && b.fontes.length ? b.fontes.filter((f) => ['mp', 'bling'].includes(f)) : ['mp', 'bling']);
      send(res, 202, { ...estado, rodando: true }); return true;
    }
    if (p === '/api/admin/fechamento/estado' && m === 'GET') { send(res, 200, estado); return true; }
    if (p === '/api/admin/fechamento/conferencia' && m === 'GET') { send(res, 200, conferirMl(lerP(), 5000)); return true; }
    if (p === '/api/admin/fechamento/exportar' && m === 'GET') {
      const P = lerP(), tipo = url.searchParams.get('base') || url.searchParams.get('tipo_arquivo') || 'mp';
      const mes = P.tipo === 'mes' ? P.mes : P.ini === P.fim ? P.ini : `${P.ini}_a_${P.fim}`;
      let linhas;
      if (tipo === 'mp') linhas = db.prepare(`SELECT id pagamento, pedido, canal, envio_tipo, aprovado, status, valor bruto, frete_comprador, juros_recebidos, reembolsado devolucao,
        tarifa_venda, envio, taxa_mp, outras, liquido, liberado, liberacao FROM fx_mp WHERE ${DIA_MP} BETWEEN ? AND ? AND status IN ${PAGOS} ORDER BY aprovado`).all(P.ini, P.fim);
      else if (tipo === 'bling') linhas = db.prepare('SELECT b.numero, b.numero_loja, b.data, b.total, b.total_produtos, b.situacao_valor, b.loja, l.canal FROM fx_bling b LEFT JOIN fx_lojas l ON l.loja=b.loja WHERE b.data BETWEEN ? AND ? ORDER BY b.data').all(P.ini, P.fim);
      else if (tipo === 'shopee') linhas = db.prepare('SELECT * FROM fx_shopee WHERE substr(data,1,10) BETWEEN ? AND ? ORDER BY data').all(P.ini, P.fim);
      else if (tipo === 'dias') linhas = (porDia(P)).map((d) => ({ dia: d.dia, semana: d.semana, ml_vendas: d.ml.qtd, ml_bruto: d.ml.bruto, ml_taxas: d.ml.taxas, ml_liquido: d.ml.liquido, shopee_vendas: d.shopee.qtd, shopee_bruto: d.shopee.bruto, shopee_taxas: d.shopee.taxas, shopee_liquido: d.shopee.liquido, loja_vendas: d.loja.qtd, loja_bruto: d.loja.bruto, loja_taxas: d.loja.taxas, loja_liquido: d.loja.liquido, total_bruto: d.total.bruto, total_taxas: d.total.taxas, total_liquido: d.total.liquido, bling_pedidos: d.bling.qtd, bling_produtos: d.bling.total, bling_menos_bruto: d.dif_bling }));
      else if (tipo === 'divergencias') {
        const c = conferirMl(P, 100000);
        linhas = [
          ...c.pagos_sem_pedido_bling.itens.map((x) => ({ tipo: 'Pago no ML sem pedido no Bling', pedido: x.pedido, bling: '', valor_ml: x.valor, valor_bling: '', data: x.aprovado, motivo: x.motivo_txt || 'investigar' })),
          ...c.cancelado_no_bling.itens.map((x) => ({ tipo: 'Pago no ML, cancelado no Bling', pedido: x.pedido, bling: x.bling, valor_ml: x.valor, valor_bling: '', data: '', motivo: '' })),
          ...c.devolvido_ativo_no_bling.itens.map((x) => ({ tipo: 'Devolvido no ML, ativo no Bling', pedido: x.pedido, bling: x.bling, valor_ml: x.valor, valor_bling: x.valor, data: x.data, motivo: x.motivo_txt })),
          ...c.valor_diferente.itens.map((x) => ({ tipo: 'Valor diferente', pedido: x.pedido, bling: x.bling, valor_ml: x.valor_ml, valor_bling: x.valor_bling, data: '', motivo: x.motivo_txt || 'investigar' })),
          ...c.bling_sem_pagamento.itens.map((x) => ({ tipo: 'No Bling sem pagamento no ML', pedido: x.pedido, bling: x.bling, valor_ml: '', valor_bling: x.valor, data: x.data, motivo: x.motivo_txt || 'investigar' })),
          ...c.casados_por_valor.itens.map((x) => ({ tipo: `Carrinho casado por ${x.como}`, pedido: x.pedidos_ml, bling: x.bling, valor_ml: x.valor, valor_bling: x.valor, data: x.data, motivo: '' })),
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
    const l = [`# Fechamento: ${f.rotulo} (${f.periodo.ini} a ${f.periodo.fim})`, '', '| Canal | Vendas | Bruto | Taxas | % | Líquido | Bling (produtos) | Diferença com o Bling |', '|---|---:|---:|---:|---:|---:|---:|---:|'];
    for (const c of f.canais) l.push(`| ${c.nome} | ${c.qtd || 0} | ${brl(c.bruto)} | ${brl(c.taxas)} | ${String(c.pct_taxas || 0).replace(".", ",")}% | ${brl(c.liquido)} | ${c.bling ? brl(c.bling.total_produtos) : '—'} | ${c.dif_bling === null || c.dif_bling === undefined ? '—' : brl(c.dif_bling)} |`);
    l.push(`| **Total** | ${f.total.qtd} | ${brl(f.total.bruto)} | ${brl(f.total.taxas)} | ${String(f.total.pct_taxas).replace(".", ",")}% | ${brl(f.total.liquido)} | | |`);
    const ml = f.canais[0];
    l.push('', `Mercado Livre: tarifa de venda ${brl(ml.tarifa_venda)}, envio ${brl(ml.envio)}, taxas MP ${brl(ml.taxa_mp)}, outras ${brl(ml.outras)}; devoluções ${brl(ml.devolucoes)}; frete do comprador ${brl(ml.frete_comprador)}; juros ${brl(ml.juros)}; liberado ${brl(ml.liberado)}, a liberar ${brl(ml.a_liberar)}.`);
    const c = f.conferencia_ml;
    l.push('', `Conferência ML × Bling: ${c.pagos_sem_pedido_bling.qtd} pagos sem pedido no Bling (${brl(c.pagos_sem_pedido_bling.valor)}); ${c.cancelado_no_bling.qtd} cancelados no Bling mas pagos; ${c.devolvido_ativo_no_bling.qtd} devolvidos no ML e ativos no Bling (${brl(c.devolvido_ativo_no_bling.valor)}); ${c.valor_diferente.qtd} com valor diferente; ${c.bling_sem_pagamento.qtd} no Bling sem pagamento (${brl(c.bling_sem_pagamento.valor)}); ${c.casados_por_valor.qtd} carrinhos casados por valor e data (${brl(c.casados_por_valor.valor)}).`);
    l.push('', ...f.notas.map((n) => `- ${n}`));
    const a = f.anterior;
    if (a) l.push('', `Período anterior (${a.ini} a ${a.fim}): bruto ${brl(a.bruto)}, líquido ${brl(a.liquido)}, ${a.qtd} vendas.`);
    if (f.liberado_no_periodo?.total) l.push(`Liberado para saque no Mercado Pago no período: ${brl(f.liberado_no_periodo.total)} (${f.liberado_no_periodo.qtd} pagamentos).`);
    if (f.por_dia) { l.push('', '| Dia | Vendas | Bruto | Taxas | Líquido | Bling (produtos) |', '|---|---:|---:|---:|---:|---:|'); for (const d of f.por_dia) l.push(`| ${d.dia} (${d.semana}) | ${d.total.qtd} | ${brl(d.total.bruto)} | ${brl(d.total.taxas)} | ${brl(d.total.liquido)} | ${brl(d.bling.total)} |`); }
    if (!f.sincronizacao.mp && !f.sincronizacao.bling) l.push('', '⚠️ Período ainda não sincronizado. Use a ferramenta sincronizar.');
    return l.join('\n');
  }

  const FERRAMENTAS = [
    { name: 'fechamento_mensal', description: 'Fechamento de um mês da Mio Peças: quantidade de vendas, bruto, taxas (por tipo), líquido recebido e a liberar por canal (Mercado Livre, Shopee, loja própria), comparado com os pedidos do Bling.', inputSchema: { type: 'object', properties: { mes: { type: 'string', description: 'Mês no formato AAAA-MM, ex.: 2026-10' } }, required: ['mes'] } },
    { name: 'fechamento_periodo', description: 'Fechamento diário, semanal (segunda a domingo) ou de um intervalo da Mio Peças: bruto, taxas e líquido por canal, comparação com o período anterior, dinheiro liberado no Mercado Pago e, para mais de um dia, a série dia a dia com o Bling.', inputSchema: { type: 'object', properties: { tipo: { type: 'string', enum: ['dia', 'semana', 'mes', 'periodo'] }, data: { type: 'string', description: 'AAAA-MM-DD (para dia ou semana; qualquer dia da semana). Padrão: hoje.' }, mes: { type: 'string', description: 'AAAA-MM (para tipo mes)' }, ini: { type: 'string' }, fim: { type: 'string' } }, required: ['tipo'] } },
    { name: 'divergencias_ml_bling', description: 'Lista pedidos do Mercado Livre que não batem com o Bling no mês: pagos sem pedido no Bling, cancelados no Bling mas pagos, valor diferente, pedidos no Bling sem pagamento, e carrinhos casados por valor e data.', inputSchema: { type: 'object', properties: { mes: { type: 'string' }, tipo: { type: 'string', enum: ['pagos_sem_pedido_bling', 'cancelado_no_bling', 'devolvido_ativo_no_bling', 'valor_diferente', 'bling_sem_pagamento', 'casados_por_valor', 'todos'] }, limite: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['mes'] } },
    { name: 'buscar_pedido', description: 'Mostra o que existe sobre um pedido no Mercado Pago (pagamento, taxas, líquido), no Bling e no relatório da Shopee. Aceita o número do pedido do marketplace, o número do pedido no Bling ou o id do pagamento.', inputSchema: { type: 'object', properties: { numero: { type: 'string' } }, required: ['numero'] } },
    { name: 'sincronizar', description: 'Atualiza os dados de um mês (mes AAAA-MM) ou de um intervalo (ini e fim AAAA-MM-DD) a partir do Mercado Pago e do Bling. Leva de 1 a 3 minutos; consulte status_sincronizacao. Os últimos 3 dias já são atualizados de hora em hora.', inputSchema: { type: 'object', properties: { mes: { type: 'string' }, ini: { type: 'string' }, fim: { type: 'string' } } } },
    { name: 'status_sincronizacao', description: 'Mostra se há sincronização rodando e quando cada mês foi atualizado.', inputSchema: { type: 'object', properties: {} } },
  ];
  const ok = (texto, dados) => ({ content: [{ type: 'text', text: texto + (dados ? `\n\n\`\`\`json\n${JSON.stringify(dados, null, 1).slice(0, 60000)}\n\`\`\`` : '') }] });

  async function chamar(nome, a = {}) {
    if (nome === 'fechamento_mensal') { const f = fechamento(validarMes(a.mes)); return ok(textoFechamento(f), { total: f.total, canais: f.canais, sincronizacao: f.sincronizacao }); }
    if (nome === 'fechamento_periodo') { const f = fechamento(periodo(a)); return ok(textoFechamento(f), { periodo: f.periodo, total: f.total, anterior: f.anterior, liberado_no_periodo: f.liberado_no_periodo, canais: f.canais, sincronizacao: f.sincronizacao }); }
    if (nome === 'divergencias_ml_bling') {
      const c = conferirMl(validarMes(a.mes), Math.min(Number(a.limite) || 100, 500));
      const sel = !a.tipo || a.tipo === 'todos' ? c : { [a.tipo]: c[a.tipo] };
      return ok(`Divergências ML × Bling em ${a.mes}`, sel);
    }
    if (nome === 'buscar_pedido') return ok(`Pedido ${a.numero}`, buscarPedido(a.numero));
    if (nome === 'sincronizar') {
      const alvo = a.ini && a.fim ? { ini: validarData(a.ini), fim: validarData(a.fim) } : validarMes(a.mes);
      if (!estado.rodando) sincronizar(alvo);
      return ok(`Sincronização de ${a.mes || `${a.ini} a ${a.fim}`} iniciada. Consulte status_sincronizacao em 1 a 3 minutos.`);
    }
    if (nome === 'status_sincronizacao') return ok('Status', { agora: estado, meses: db.prepare('SELECT * FROM fx_sync ORDER BY mes DESC, fonte').all() });
    throw Object.assign(new Error(`Ferramenta desconhecida: ${nome}`), { rpc: -32601 });
  }

  async function rpc(msg) {
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mio-fechamento', version: '1.0.0' }, instructions: 'Fechamento diário, semanal e mensal da Mio Peças (online). Somente leitura, exceto sincronizar, que só atualiza o cache local. Valores em R$.' } };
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
    const segredo = naRota.split('/')[0];
    if (!CFG.mcpSecret || !((bearer && igual(bearer, CFG.mcpSecret)) || (segredo && igual(segredo, CFG.mcpSecret)))) { send(res, 401, { error: 'unauthorized' }); return true; }
    // Consulta de diagnóstico só de leitura: GET /mcp/<segredo>/diag?tipo=mes&mes=AAAA-MM (ou tipo=dia|semana&data=...)
    if (req.method === 'GET' && naRota.endsWith('/diag')) {
      const q = url.searchParams;
      if (q.get('nfe') === '1') {
        try { const r = await bling('GET', '/nfe', { query: { pagina: 1, limite: 1, tipo: 1 } }); send(res, 200, { nfe: 'ok', exemplo: Object.keys(r?.data?.[0] || {}) }); }
        catch (e) { send(res, 200, { nfe: 'erro', erro: e.message.slice(0, 300) }); }
        return true;
      }
      const f = fechamento(periodo({ tipo: q.get('tipo') || 'mes', data: q.get('data') || undefined, mes: q.get('mes') || undefined, ini: q.get('ini') || undefined, fim: q.get('fim') || undefined }), { detalhes: true });
      const c = f.conferencia_ml;
      send(res, 200, {
        periodo: f.periodo, sincronizacao: f.sincronizacao, total: f.total,
        canais: f.canais.map((x) => ({ canal: x.canal, qtd: x.qtd, bruto: x.bruto, devolucoes: x.devolucoes, qtd_devolvidos: x.qtd_devolvidos, bling: x.bling && { qtd: x.bling.qtd, total_produtos: x.bling.total_produtos, cancelados: x.bling.cancelados }, dif_bling: x.dif_bling })),
        conferencia: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { qtd: v.qtd, valor: v.valor ?? v.diferenca, explicados: v.explicados, investigar: v.investigar, amostra: v.itens.slice(0, 8) }])),
        por_dia: (f.por_dia || []).map((d) => ({ dia: d.dia, dif: d.dif_bling, ml_dev: d.ml.devolucoes, ml: [d.ml.qtd, d.ml.bruto], bl_ml: [d.bling.ml.qtd, d.bling.ml.total], sh: [d.shopee.qtd, d.shopee.bruto], bl_sh: [d.bling.shopee.qtd, d.bling.shopee.total], lj: [d.loja.qtd, d.loja.bruto], bl_lj: [d.bling.loja.qtd, d.bling.loja.total] })),
        lojas: db.prepare('SELECT * FROM fx_lojas').all(),
        reembolsos_ml: db.prepare(`SELECT status, COUNT(*) n, SUM(valor) v, SUM(reembolsado) r FROM fx_mp WHERE canal='ml' AND ${DIA_MP} BETWEEN ? AND ? GROUP BY status`).all(f.periodo.ini, f.periodo.fim),
      });
      return true;
    }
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

  return { rotaAdmin, rotaMcp, sincronizar, fechamento, periodo, porDia, lerPagamento, converter, sugerirMapa, localizarCabecalho, _rpc: rpc };
};
