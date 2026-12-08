// Notas fiscais da Mio: ocorrências acompanhadas (com pendências) e verificação automática das NF-e no Bling:
// buracos na numeração, devoluções em duplicidade e notas paradas (pendentes, rejeitadas).
'use strict';

module.exports = function criarNotas({ db, bling, evento, httpErro, send, readBody }) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS nf_notas (
    id INTEGER PRIMARY KEY, numero INTEGER, serie INTEGER, tipo INTEGER, situacao INTEGER,
    data TEXT, valor REAL, chave TEXT, contato TEXT, loja INTEGER,
    ref_chave TEXT, detalhe_em TEXT, sync_em TEXT
  );
  CREATE INDEX IF NOT EXISTS nf_num ON nf_notas(serie, numero);
  CREATE INDEX IF NOT EXISTS nf_data ON nf_notas(data);
  CREATE INDEX IF NOT EXISTS nf_ref ON nf_notas(ref_chave);
  CREATE TABLE IF NOT EXISTS nf_ocorrencias (
    id INTEGER PRIMARY KEY AUTOINCREMENT, titulo TEXT NOT NULL, resumo TEXT, detalhes TEXT,
    status TEXT NOT NULL DEFAULT 'aberta', criado_em TEXT, atualizado_em TEXT, atualizado_por TEXT
  );
  CREATE TABLE IF NOT EXISTS nf_pendencias (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ocorrencia INTEGER NOT NULL, texto TEXT NOT NULL,
    feito INTEGER DEFAULT 0, obs TEXT, atualizado_em TEXT, atualizado_por TEXT
  );
  `);

  const agora = () => new Date().toISOString();
  const hojeSp = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const SITUACAO = { 1: 'Pendente', 2: 'Cancelada', 3: 'Aguardando recibo', 4: 'Rejeitada', 5: 'Autorizada', 6: 'Emitida DANFE', 7: 'Registrada', 8: 'Aguardando protocolo', 9: 'Denegada', 10: 'Consulta situação', 11: 'Bloqueada' };
  const VALIDAS = [5, 6, 7];
  const PARADAS = [1, 3, 4, 8, 10, 11];

  // ---------------------------------------------------------------------------
  // Ocorrência já investigada: lote de devoluções do Full em 27–28/10/2026 (levantamento de 19/11).
  // ---------------------------------------------------------------------------
  if (!db.prepare('SELECT COUNT(*) n FROM nf_ocorrencias').get().n) {
    const t = agora();
    const id = db.prepare('INSERT INTO nf_ocorrencias (titulo,resumo,detalhes,status,criado_em,atualizado_em,atualizado_por) VALUES (?,?,?,?,?,?,?)').run(
      'Lote de devoluções do Full em 27 e 28/10 e buraco na numeração',
      'Faltam no Bling as notas 017765 a 018680 (916 números) da série 1. Na madrugada de 28/10, a loja "MIO - MercadoLivre Full" gerou devoluções de venda em lote, que parecem ter sido criadas, apagadas e recriadas com números novos (018681 a 018987).',
      [
        'Última venda antes do buraco: 017763, às 22:44 de 27/10 (ID 27242179432).',
        'A 017764 é uma devolução datada de 27/10 às 11:56, mas foi criada na madrugada, junto com o lote (ID 27242424856, posterior ao da 017763).',
        'Os números 018681 a 018987 foram reservados juntos e transmitidos em ordem decrescente (018987 às 01:53, 018681 às 02:11): 307 notas, 305 autorizadas e 2 pendentes (018839 e 018840).',
        'Entre o ID da 017764 e o da 018681 há cerca de 222 mil IDs: compatível com cerca de 916 notas criadas e apagadas. O Bling não apaga nota autorizada, então essas provavelmente nunca foram autorizadas.',
        'Os números 018988 a 019000 também não existem no Bling (13 números). As vendas recomeçam na 019001, às 08:08 de 28/10.',
        'Exemplo: a 018681 devolve a NF 15329, de setembro.',
        'Efeito no fechamento: os XMLs da contabilidade somam mais que as vendas do Bling em todos os meses de 2026 (outubro: R$ 32.658,68 a mais).',
      ].join('\n'),
      'aberta', t, t, 'levantamento de 19/11',
    ).lastInsertRowid;
    const ins = db.prepare('INSERT INTO nf_pendencias (ocorrencia,texto,feito,atualizado_em) VALUES (?,?,0,?)');
    for (const p of [
      'Pedir à contabilidade a lista de XMLs por série e número, e se o total é bruto ou líquido',
      'Confirmar com a contabilidade se existe algum XML entre 017765 e 018680',
      'Confirmar na SEFAZ a situação da faixa 017765–018680 (e 018988–019000); se nunca foi usada, decidir com a contabilidade sobre a inutilização',
      'Abrir chamado no Bling sobre o lote do Full de 27 e 28/10, com os IDs acima',
      'Resolver as devoluções pendentes 018839 e 018840',
      'Conferir se alguma nota de venda recebeu duas devoluções (ver verificação automática abaixo)',
    ]) ins.run(id, p, t);
  }

  // ---------------------------------------------------------------------------
  // Sincronização das NF-e (lista do Bling; detalhe só das devoluções, para achar a nota devolvida)
  // ---------------------------------------------------------------------------
  const estado = { rodando: false, etapa: '', lidas: 0, detalhadas: 0, erro: null, fim: null, ini: null, fim_periodo: null };
  const ins = db.prepare(`INSERT INTO nf_notas (id,numero,serie,tipo,situacao,data,valor,chave,contato,loja,sync_em)
    VALUES (@id,@numero,@serie,@tipo,@situacao,@data,@valor,@chave,@contato,@loja,@sync_em)
    ON CONFLICT(id) DO UPDATE SET numero=excluded.numero, serie=excluded.serie, tipo=excluded.tipo, situacao=excluded.situacao, data=excluded.data,
    valor=COALESCE(excluded.valor, nf_notas.valor), chave=excluded.chave, contato=excluded.contato, loja=excluded.loja, sync_em=excluded.sync_em`);
  // Chave de acesso: cUF(2) AAMM(4) CNPJ(14) modelo(2) série(3) número(9) ...
  const daChave = (c) => (/^\d{44}$/.test(c || '') ? { serie: Number(c.slice(22, 25)), numero: Number(c.slice(25, 34)) } : {});

  async function sincronizar(ini, fim) {
    if (estado.rodando) return estado;
    Object.assign(estado, { rodando: true, etapa: 'lista de notas', lidas: 0, detalhadas: 0, erro: null, fim: null, ini, fim_periodo: fim });
    const em = agora();
    try {
      for (const tipo of [1, 0]) {
        for (let pagina = 1; pagina < 500; pagina++) {
          const r = await bling('GET', '/nfe', { query: { pagina, limite: 100, tipo, dataEmissaoInicial: `${ini} 00:00:00`, dataEmissaoFinal: `${fim} 23:59:59` } });
          const lista = r?.data || [];
          for (const n of lista) {
            const k = daChave(n.chaveAcesso);
            ins.run({
              id: n.id, numero: Number(n.numero) || k.numero || null, serie: Number(n.serie) || k.serie || null, tipo: Number(n.tipo ?? tipo),
              situacao: Number(n.situacao) || null, data: String(n.dataEmissao || '').slice(0, 19) || null,
              valor: n.valorNota !== undefined ? Number(n.valorNota) : null, chave: n.chaveAcesso || null,
              contato: n.contato?.nome || null, loja: n.loja?.id || null, sync_em: em,
            });
            estado.lidas++;
          }
          if (lista.length < 100) break;
        }
      }
      // Devoluções (entrada) sem detalhe: busca a nota referenciada (outra chave de 44 dígitos no detalhe).
      estado.etapa = 'devoluções';
      const pend = db.prepare('SELECT id, chave FROM nf_notas WHERE tipo=0 AND detalhe_em IS NULL AND substr(data,1,10) BETWEEN ? AND ?').all(ini, fim);
      for (const n of pend) {
        try {
          const d = (await bling('GET', `/nfe/${n.id}`))?.data || {};
          const chaves = [...new Set(JSON.stringify(d).match(/\b\d{44}\b/g) || [])].filter((c) => c !== n.chave);
          db.prepare('UPDATE nf_notas SET ref_chave=?, valor=COALESCE(?, valor), detalhe_em=? WHERE id=?').run(chaves[0] || null, d.valorNota !== undefined ? Number(d.valorNota) : null, em, n.id);
          estado.detalhadas++;
        } catch (e) { if (/403|insufficient|escopo|scope/i.test(e.message)) throw e; }
      }
      db.prepare("INSERT INTO kv(k,v) VALUES('nf_ultimo_sync',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify({ em, ini, fim, lidas: estado.lidas }));
    } catch (e) {
      estado.erro = /403|insufficient_scope|escopo/i.test(e.message)
        ? 'O app da loja no Bling não tem permissão para ler notas fiscais. No Bling, em Central de extensões → Área do integrador → app "Loja Mio Peça", marque o escopo de leitura de Notas Fiscais Eletrônicas e depois clique em "Reconectar" na Visão geral do painel.'
        : e.message;
      evento('notas_sync_erro', { erro: e.message.slice(0, 300) });
    } finally {
      Object.assign(estado, { rodando: false, etapa: '', fim: agora() });
    }
    return estado;
  }

  // ---------------------------------------------------------------------------
  // Verificações
  // ---------------------------------------------------------------------------
  function verificar(ini, fim) {
    const notas = db.prepare('SELECT * FROM nf_notas WHERE substr(data,1,10) BETWEEN ? AND ? ORDER BY serie, numero').all(ini, fim);
    const fmt = (n) => ({ id: n.id, numero: n.numero, serie: n.serie, tipo: n.tipo === 0 ? 'Entrada/devolução' : 'Saída', situacao: SITUACAO[n.situacao] || String(n.situacao ?? ''), data: n.data, valor: n.valor, contato: n.contato });
    // Buracos: números que faltam entre o menor e o maior da série no período (só as séries com movimento).
    const buracos = [];
    const porSerie = {};
    for (const n of notas) if (n.numero) (porSerie[n.serie] ||= new Set()).add(n.numero);
    for (const [serie, set] of Object.entries(porSerie)) {
      const nums = [...set].sort((a, b) => a - b);
      for (let i = 1; i < nums.length; i++) {
        if (nums[i] - nums[i - 1] > 1) {
          const de = nums[i - 1] + 1, ate = nums[i] - 1;
          const antes = notas.find((x) => String(x.serie) === serie && x.numero === nums[i - 1]), depois = notas.find((x) => String(x.serie) === serie && x.numero === nums[i]);
          buracos.push({ serie: Number(serie), de, ate, qtd: ate - de + 1, antes: antes?.data, depois: depois?.data });
        }
      }
    }
    // Devoluções em duplicidade: duas ou mais devoluções válidas apontando para a mesma nota.
    const grupos = {};
    for (const n of notas) if (n.tipo === 0 && n.ref_chave && VALIDAS.includes(n.situacao)) (grupos[n.ref_chave] ||= []).push(n);
    const duplicadas = Object.entries(grupos).filter(([, l]) => l.length > 1).map(([chave, l]) => {
      const k = daChave(chave);
      return { nota_devolvida: k.numero ? String(k.numero).padStart(6, '0') : chave, serie: k.serie, devolucoes: l.map(fmt), valor_a_mais: Math.round(l.slice(1).reduce((s, x) => s + (x.valor || 0), 0) * 100) / 100 };
    });
    const paradas = notas.filter((n) => PARADAS.includes(n.situacao)).map(fmt);
    const devolucoesSemRef = db.prepare('SELECT COUNT(*) n FROM nf_notas WHERE tipo=0 AND substr(data,1,10) BETWEEN ? AND ? AND detalhe_em IS NULL').get(ini, fim).n;
    const resumo = db.prepare(`SELECT tipo, situacao, COUNT(*) n, SUM(valor) v FROM nf_notas WHERE substr(data,1,10) BETWEEN ? AND ? GROUP BY tipo, situacao`).all(ini, fim)
      .map((r) => ({ tipo: r.tipo === 0 ? 'Entrada/devolução' : 'Saída', situacao: SITUACAO[r.situacao] || String(r.situacao), qtd: r.n, valor: Math.round((r.v || 0) * 100) / 100 }));
    return { ini, fim, total: notas.length, resumo, buracos, duplicadas, paradas: paradas.slice(0, 300), qtd_paradas: paradas.length, devolucoes_sem_detalhe: devolucoesSemRef, ultimo_sync: JSON.parse(db.prepare("SELECT v FROM kv WHERE k='nf_ultimo_sync'").get()?.v || 'null'), estado };
  }

  // ---------------------------------------------------------------------------
  // Rotas do painel (/api/admin/notas/...)
  // ---------------------------------------------------------------------------
  const lerJson = async (req) => { const t = await readBody(req); try { return t ? JSON.parse(t) : {}; } catch { throw httpErro(400, 'JSON inválido.'); } };
  const data = (d, padrao) => { const v = d || padrao; if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw httpErro(400, 'Data inválida.'); return v; };
  const ocorrencias = () => db.prepare("SELECT * FROM nf_ocorrencias ORDER BY status='resolvida', id DESC").all().map((o) => ({ ...o, pendencias: db.prepare('SELECT * FROM nf_pendencias WHERE ocorrencia=? ORDER BY feito, id').all(o.id) }));

  async function rotaAdmin(req, res, url, usuario) {
    const p = url.pathname, m = req.method;
    if (!p.startsWith('/api/admin/notas')) return false;
    const por = usuario?.nome || '';
    let mm;
    if (p === '/api/admin/notas' && m === 'GET') {
      const q = url.searchParams;
      const fim = data(q.get('fim'), hojeSp()), ini = data(q.get('ini'), `${fim.slice(0, 7)}-01`);
      send(res, 200, { ocorrencias: ocorrencias(), verificacao: verificar(ini, fim) }); return true;
    }
    if (p === '/api/admin/notas/sincronizar' && m === 'POST') {
      const b = await lerJson(req);
      const fim = data(b.fim, hojeSp()), ini = data(b.ini, `${fim.slice(0, 7)}-01`);
      if ((new Date(fim) - new Date(ini)) / 864e5 > 93) throw httpErro(400, 'Atualize no máximo 3 meses por vez.');
      if (!estado.rodando) sincronizar(ini, fim);
      send(res, 202, { ...estado, rodando: true }); return true;
    }
    if (p === '/api/admin/notas/estado' && m === 'GET') { send(res, 200, estado); return true; }
    if (p === '/api/admin/notas/ocorrencias' && m === 'POST') {
      const b = await lerJson(req);
      const titulo = String(b.titulo || '').trim().slice(0, 160);
      if (titulo.length < 4) throw httpErro(400, 'Dê um título para a ocorrência.');
      const t = agora();
      const id = db.prepare('INSERT INTO nf_ocorrencias (titulo,resumo,detalhes,status,criado_em,atualizado_em,atualizado_por) VALUES (?,?,?,?,?,?,?)')
        .run(titulo, String(b.resumo || '').slice(0, 2000), String(b.detalhes || '').slice(0, 8000), 'aberta', t, t, por).lastInsertRowid;
      for (const x of (Array.isArray(b.pendencias) ? b.pendencias : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 30)) db.prepare('INSERT INTO nf_pendencias (ocorrencia,texto,atualizado_em,atualizado_por) VALUES (?,?,?,?)').run(id, x.slice(0, 400), t, por);
      evento('nf_ocorrencia_criada', { titulo, por });
      send(res, 201, { ok: true, id }); return true;
    }
    if ((mm = /^\/api\/admin\/notas\/ocorrencias\/(\d+)$/.exec(p)) && m === 'PATCH') {
      const b = await lerJson(req);
      const o = db.prepare('SELECT * FROM nf_ocorrencias WHERE id=?').get(Number(mm[1]));
      if (!o) throw httpErro(404, 'Ocorrência não encontrada.');
      const status = ['aberta', 'em_andamento', 'resolvida'].includes(b.status) ? b.status : o.status;
      db.prepare('UPDATE nf_ocorrencias SET status=?, detalhes=?, atualizado_em=?, atualizado_por=? WHERE id=?').run(status, b.detalhes !== undefined ? String(b.detalhes).slice(0, 8000) : o.detalhes, agora(), por, o.id);
      if (b.nova_pendencia) db.prepare('INSERT INTO nf_pendencias (ocorrencia,texto,atualizado_em,atualizado_por) VALUES (?,?,?,?)').run(o.id, String(b.nova_pendencia).trim().slice(0, 400), agora(), por);
      evento('nf_ocorrencia_editada', { titulo: o.titulo, status, por });
      send(res, 200, { ok: true }); return true;
    }
    if ((mm = /^\/api\/admin\/notas\/pendencias\/(\d+)$/.exec(p)) && m === 'PATCH') {
      const b = await lerJson(req);
      const x = db.prepare('SELECT * FROM nf_pendencias WHERE id=?').get(Number(mm[1]));
      if (!x) throw httpErro(404, 'Pendência não encontrada.');
      db.prepare('UPDATE nf_pendencias SET feito=?, obs=?, atualizado_em=?, atualizado_por=? WHERE id=?')
        .run(b.feito === undefined ? x.feito : (b.feito ? 1 : 0), b.obs !== undefined ? String(b.obs).slice(0, 1000) : x.obs, agora(), por, x.id);
      db.prepare('UPDATE nf_ocorrencias SET atualizado_em=?, atualizado_por=? WHERE id=?').run(agora(), por, x.ocorrencia);
      send(res, 200, { ok: true }); return true;
    }
    return false;
  }

  return { rotaAdmin, verificar, sincronizar, estado };
};
