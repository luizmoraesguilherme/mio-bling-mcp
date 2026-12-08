// Aba "Fechamento" do painel: bruto, taxas e líquido por canal, conferência com o Bling e importação da Shopee.
(function () {
  const COR = { tarifa: '#0a4e9b', envio: '#25aae1', mp: '#93d4f0', outras: '#9aa6b0' };
  let ctx, el, poll, ultimo = null;
  const hojeSp = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const mesPassado = () => { const d = new Date(Date.now() - 3 * 3600e3); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
  // Visão escolhida: dia, semana ou mês. Lembrada neste navegador.
  let vis = { tipo: 'mes', data: hojeSp(), mes: mesPassado() };
  try { const v = JSON.parse(localStorage.getItem('mio_fx_vis') || 'null'); if (v && ['dia', 'semana', 'mes'].includes(v.tipo)) vis = { ...vis, tipo: v.tipo }; } catch {}
  const guardar = () => { try { localStorage.setItem('mio_fx_vis', JSON.stringify({ tipo: vis.tipo })); } catch {} };
  const consulta = () => (vis.tipo === 'mes' ? `tipo=mes&mes=${vis.mes}` : `tipo=${vis.tipo}&data=${vis.data}`);

  const mesNome = (m) => { const [a, n] = m.split('-'); return new Date(+a, +n - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }); };
  const pct = (v) => `${(Number(v) || 0).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
  const quando = (s) => (s ? new Date(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'nunca');
  const diaCurto = (d) => d.split('-').reverse().slice(0, 2).join('/');

  async function render(alvo, c) {
    ctx = c; el = alvo;
    const { api, esc } = ctx;
    const info = await api('/api/admin/fechamento/meses');
    const opcoes = new Set(info.meses);
    for (let i = 0; i < 12; i++) { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i); opcoes.add(d.toISOString().slice(0, 7)); }
    el.innerHTML = `
      <div class="fx-topo">
        <h2>Fechamento</h2>
        <div class="fx-visao" role="group" aria-label="Visão">
          ${[['dia', 'Dia'], ['semana', 'Semana'], ['mes', 'Mês']].map(([k, n]) => `<button type="button" data-vis="${k}" aria-pressed="${vis.tipo === k}">${n}</button>`).join('')}
        </div>
        <div class="fx-nav">
          <button type="button" class="fx-seta" id="fx-ant" aria-label="Período anterior">‹</button>
          <input type="date" id="fx-data" max="${hojeSp()}" aria-label="Escolher dia">
          <select id="fx-mes" aria-label="Escolher mês">${[...opcoes].sort().reverse().map((m) => `<option value="${m}">${esc(mesNome(m))}</option>`).join('')}</select>
          <button type="button" class="fx-seta" id="fx-prox" aria-label="Próximo período">›</button>
          <button type="button" class="btn btn-pequeno" id="fx-hoje"></button>
        </div>
        <button class="btn btn-pequeno btn-primario" id="fx-sync">Atualizar dados</button>
        <span class="fx-sync" id="fx-sync-txt"></span>
      </div>
      <p class="fx-rotulo" id="fx-rotulo"></p>
      <div id="fx-corpo"><div class="carregando">Carregando…</div></div>`;
    el.querySelectorAll('[data-vis]').forEach((b) => (b.onclick = () => { vis.tipo = b.dataset.vis; if (vis.tipo !== 'mes') vis.data = vis.data > hojeSp() ? hojeSp() : vis.data; guardar(); controles(); carregar(); }));
    el.querySelector('#fx-data').onchange = (e) => { if (e.target.value) { vis.data = e.target.value; carregar(); } };
    el.querySelector('#fx-mes').onchange = (e) => { vis.mes = e.target.value; carregar(); };
    el.querySelector('#fx-ant').onclick = () => andar(-1);
    el.querySelector('#fx-prox').onclick = () => andar(1);
    el.querySelector('#fx-hoje').onclick = () => { vis.data = hojeSp(); vis.mes = hojeSp().slice(0, 7); carregar(); };
    el.querySelector('#fx-sync').onclick = sincronizar;
    controles();
    if (info.estado.rodando) acompanhar();
    carregar();
  }
  function controles() {
    el.querySelectorAll('[data-vis]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.vis === vis.tipo)));
    const d = el.querySelector('#fx-data'), m = el.querySelector('#fx-mes');
    d.hidden = vis.tipo === 'mes'; m.hidden = vis.tipo !== 'mes';
    d.value = vis.data;
    if (![...m.options].some((o) => o.value === vis.mes)) m.insertAdjacentHTML('afterbegin', `<option value="${vis.mes}">${mesNome(vis.mes)}</option>`);
    m.value = vis.mes;
    el.querySelector('#fx-hoje').textContent = { dia: 'Hoje', semana: 'Esta semana', mes: 'Este mês' }[vis.tipo];
    const hoje = hojeSp();
    el.querySelector('#fx-prox').disabled = vis.tipo === 'mes' ? vis.mes >= hoje.slice(0, 7) : (ultimo?.periodo?.fim || vis.data) >= hoje;
  }
  function andar(n) {
    if (vis.tipo === 'mes') { const [a, m] = vis.mes.split('-').map(Number); vis.mes = new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7); }
    else { const d = new Date(`${vis.data}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n * (vis.tipo === 'semana' ? 7 : 1)); vis.data = d.toISOString().slice(0, 10); if (vis.data > hojeSp()) vis.data = hojeSp(); }
    carregar();
  }

  async function sincronizar() {
    const { api, toast } = ctx;
    const P = ultimo?.periodo;
    const body = vis.tipo === 'mes' ? { mes: vis.mes } : { ini: P?.ini || vis.data, fim: P?.fim || vis.data };
    try { await api('/api/admin/fechamento/sincronizar', { method: 'POST', body }); toast('Atualizando Mercado Pago e Bling…'); acompanhar(); }
    catch (e) { toast(e.message, true); }
  }
  function acompanhar() {
    const { api, toast } = ctx;
    const btn = el.querySelector('#fx-sync'), txt = el.querySelector('#fx-sync-txt');
    btn.disabled = true;
    clearInterval(poll);
    poll = setInterval(async () => {
      const e = await api('/api/admin/fechamento/estado').catch(() => null);
      if (!e) return;
      txt.textContent = e.rodando ? `Lendo ${e.etapa || '…'} (${/^\d{4}-\d{2}$/.test(e.mes || '') ? mesNome(e.mes) : e.rotulo || ''})` : '';
      if (!e.rodando) { clearInterval(poll); btn.disabled = false; toast(e.erro ? `Terminou com erro: ${e.erro}` : 'Dados atualizados', !!e.erro); carregar(); }
    }, 2500);
  }

  async function carregar() {
    const { api, esc, brl } = ctx;
    const corpo = el.querySelector('#fx-corpo');
    corpo.innerHTML = '<div class="carregando">Calculando…</div>';
    let f;
    controles();
    try { f = await api('/api/admin/fechamento?' + consulta()); } catch (e) { corpo.innerHTML = `<div class="aviso aviso-erro">${esc(e.message)}</div>`; return; }
    ultimo = f; controles();
    const P = f.periodo;
    el.querySelector('#fx-rotulo').innerHTML = `<b>${esc(f.rotulo.charAt(0).toUpperCase() + f.rotulo.slice(1))}</b>${P.em_andamento ? ' <span class="chip chip-a">em andamento</span>' : ''}`;
    const s = f.sincronizacao;
    el.querySelector('#fx-sync-txt').textContent = s.mp || s.bling ? `Mercado Pago: ${quando(s.mp?.em)}${s.mp?.parcial ? ' (parcial)' : ''} · Bling: ${quando(s.bling?.em)}${s.bling?.parcial ? ' (parcial)' : ''}` : '';
    const ml = f.canais.find((c) => c.canal === 'ml'), sh = f.canais.find((c) => c.canal === 'shopee'), lj = f.canais.find((c) => c.canal === 'loja');
    const semDados = !s.mp && !s.bling;
    const parcial = !semDados && (s.mp?.parcial || s.bling?.parcial);
    const a = f.anterior;
    const varia = (v, b) => { if (!b) return ''; const x = ((v - b) / Math.abs(b)) * 100; return `<span class="fx-var ${x >= 0 ? 'sobe' : 'desce'}">${x >= 0 ? '▲' : '▼'} ${pct(Math.abs(x))}</span>`; };
    const nomeAnt = { dia: 'o dia anterior', semana: 'a semana anterior', mes: P.em_andamento ? 'o mesmo trecho do mês anterior' : 'o mês anterior' }[P.tipo] || 'o período anterior';
    const lib = f.liberado_no_periodo;
    const erros = Object.values(s).filter((x) => x.erro).map((x) => `${x.fonte === 'mp' ? 'Mercado Pago' : 'Bling'}: ${x.erro}`);
    const dif = (v) => difTxt(v);
    const linha = (c, sub) => `<tr class="${sub ? 'sub' : ''}">
        <td>${esc(c.nome)}${!sub && c.fonte ? `<br><small style="color:var(--texto-2)">${esc(c.fonte)}</small>` : ''}</td>
        <td class="num">${(c.qtd || 0).toLocaleString('pt-BR')}</td>
        <td class="num">${brl(c.bruto)}</td>
        <td class="num">${brl(c.taxas)} <small style="color:var(--texto-2)">${pct(c.pct_taxas)}</small></td>
        <td class="num"><b>${brl(c.liquido)}</b></td>
        <td class="num">${sub || !c.bling ? '' : `${c.bling.qtd.toLocaleString('pt-BR')} · ${brl(c.bling.total_produtos)}`}</td>
        <td class="num">${sub ? '' : dif(c.dif_bling)}</td></tr>`;

    const taxasMl = [['Tarifa de venda ML', ml.tarifa_venda, COR.tarifa], ['Envio / Full', ml.envio, COR.envio], ['Taxas Mercado Pago', ml.taxa_mp, COR.mp], ['Outras', ml.outras, COR.outras]];
    const somaT = taxasMl.reduce((a, x) => a + x[1], 0) || 1;
    const cf = f.conferencia_ml;
    const NOME_MOTIVO = { devolucao: 'devolução', cancelado: 'cancelado no ML', pendente: 'pagamento pendente', mediacao: 'em mediação' };
    const selo = (g) => (g.explicados && g.explicados.qtd ? `<small class="fx-selo">${Object.entries(g.explicados.por_motivo).map(([m, x]) => `${x.qtd} ${NOME_MOTIVO[m] || m}`).join(' · ')}${g.investigar.qtd ? ` · <b>${g.investigar.qtd} para investigar</b>` : ''}</small>` : '');

    corpo.innerHTML = `
      ${semDados ? `<div class="aviso aviso-info">Este período ainda não foi carregado. Clique em <b>Atualizar dados</b>: leva de 1 a 3 minutos.</div>` : ''}
      ${parcial ? `<div class="aviso aviso-info">Parte deste período ainda não foi atualizada do Mercado Pago e do Bling. Clique em <b>Atualizar dados</b> para garantir que está completo.</div>` : ''}
      ${erros.length ? `<div class="aviso aviso-erro">${erros.map(esc).join('<br>')}</div>` : ''}
      <div class="fx-kpis">
        <div class="fx-kpi"><div class="l">Vendido (bruto)</div><div class="v">${brl(f.total.bruto)}</div><div class="s">${f.total.qtd.toLocaleString('pt-BR')} vendas ${varia(f.total.bruto, a.bruto)}</div></div>
        <div class="fx-kpi"><div class="l">Taxas</div><div class="v">${brl(f.total.taxas)}</div><div class="s">${pct(f.total.pct_taxas)} do bruto · devoluções ML ${brl(ml.devolucoes)}</div></div>
        <div class="fx-kpi liquido"><div class="l">Líquido das vendas</div><div class="v">${brl(f.total.liquido)}</div><div class="s">${varia(f.total.liquido, a.liquido)} ML: ${brl(ml.a_liberar)} ainda a liberar</div></div>
        <div class="fx-kpi"><div class="l">Liberado no Mercado Pago</div><div class="v">${brl(lib.total)}</div><div class="s">${lib.qtd.toLocaleString('pt-BR')} pagamentos ficaram disponíveis para saque</div></div>
      </div>

      <p class="fx-comp">Comparando com ${nomeAnt} (${diaCurto(a.ini)}${a.ini !== a.fim ? ` a ${diaCurto(a.fim)}` : ''}): bruto ${brl(a.bruto)}, líquido ${brl(a.liquido)}, ${a.qtd.toLocaleString('pt-BR')} ${a.qtd === 1 ? 'venda' : 'vendas'}.</p>

      <div class="tab-wrap" style="max-height:none"><table class="tabela fx-tab">
        <thead><tr><th>Canal</th><th class="num">Vendas</th><th class="num">Bruto</th><th class="num">Taxas</th><th class="num">Líquido</th><th class="num">Bling (pedidos · produtos)</th><th class="num">Diferença com o Bling</th></tr></thead>
        <tbody>
          ${linha(ml)}${ml.sub.map((x) => linha(x, true)).join('')}
          ${sh.qtd ? linha(sh) : `<tr><td>Shopee<br><small style="color:var(--alerta)">${P.tipo === 'mes' ? 'Falta importar o relatório do mês' : 'Sem pedidos do relatório nestes dias'}</small></td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">${sh.bling.qtd.toLocaleString('pt-BR')} · ${brl(sh.bling.total_produtos)}</td><td class="num">${dif(null)}</td></tr>`}
          ${lj.qtd || lj.bling.qtd ? linha(lj) : ''}
          ${f.canais.filter((c) => c.canal === 'outros').map((c) => linha(c)).join('')}
          <tr class="total"><td>Total</td><td class="num">${f.total.qtd.toLocaleString('pt-BR')}</td><td class="num">${brl(f.total.bruto)}</td><td class="num">${brl(f.total.taxas)}</td><td class="num">${brl(f.total.liquido)}</td><td></td><td></td></tr>
        </tbody></table></div>

      ${f.por_dia ? diaADia(f.por_dia) : ''}

      <div class="fx-grade">
        <div class="painel-box">
          <h2>Para onde foram as taxas do Mercado Livre</h2>
          <div class="fx-barra" role="img" aria-label="Composição das taxas do Mercado Livre">${taxasMl.map(([n, v, cor]) => `<span title="${esc(n)}" style="width:${(v / somaT) * 100}%;background:${cor}"></span>`).join('')}</div>
          <div class="fx-leg">${taxasMl.map(([n, v, cor]) => `<div><span><i style="background:${cor}"></i>${esc(n)}</span><b>${brl(v)}</b></div>`).join('')}</div>
          <div class="fx-leg" style="margin-top:12px;border-top:1px solid var(--linha);padding-top:10px">
            <div><span>Frete pago pelo comprador (entra no líquido)</span><b>${brl(ml.frete_comprador)}</b></div>
            <div><span>Juros de parcelamento recebidos</span><b>${brl(ml.juros)}</b></div>
          </div>
        </div>
        <div class="painel-box">
          <h2>Conferência Mercado Livre × Bling</h2>
          <div class="fx-confere">
            <button data-tipo="pagos_sem_pedido_bling"><span>Pagos no ML sem pedido no Bling${selo(cf.pagos_sem_pedido_bling)}</span><b>${cf.pagos_sem_pedido_bling.qtd} · ${brl(cf.pagos_sem_pedido_bling.valor)}</b></button>
            <button data-tipo="cancelado_no_bling"><span>Pagos no ML, cancelados no Bling</span><b>${cf.cancelado_no_bling.qtd} · ${brl(cf.cancelado_no_bling.valor)}</b></button>
            <button data-tipo="devolvido_ativo_no_bling"><span>Devolvidos no ML, ativos no Bling${selo(cf.devolvido_ativo_no_bling)}</span><b>${cf.devolvido_ativo_no_bling.qtd} · ${brl(cf.devolvido_ativo_no_bling.valor)}</b></button>
            <button data-tipo="valor_diferente"><span>Valor diferente entre ML e Bling${selo(cf.valor_diferente)}</span><b>${cf.valor_diferente.qtd} · ${brl(cf.valor_diferente.diferenca)}</b></button>
            <button data-tipo="bling_sem_pagamento"><span>No Bling sem pagamento no ML${selo(cf.bling_sem_pagamento)}</span><b>${cf.bling_sem_pagamento.qtd} · ${brl(cf.bling_sem_pagamento.valor)}</b></button>
            <button data-tipo="casados_por_valor"><span>Carrinhos casados por valor e data <small style="color:var(--texto-2)">(conferir)</small></span><b>${cf.casados_por_valor.qtd} · ${brl(cf.casados_por_valor.valor)}</b></button>
          </div>
          <p style="margin:12px 0 0;display:flex;gap:8px;flex-wrap:wrap">
            <a class="btn btn-pequeno" href="/api/admin/fechamento/exportar?${consulta()}&base=divergencias">Baixar divergências</a>
            <a class="btn btn-pequeno" href="/api/admin/fechamento/exportar?${consulta()}&base=mp">Baixar vendas no Mercado Pago (taxa por venda)</a>
            <a class="btn btn-pequeno" href="/api/admin/fechamento/exportar?${consulta()}&base=bling">Baixar pedidos Bling</a>
            ${f.por_dia ? `<a class="btn btn-pequeno" href="/api/admin/fechamento/exportar?${consulta()}&base=dias">Baixar dia a dia</a>` : ''}
          </p>
        </div>
      </div>

      <div class="painel-box" style="margin-top:16px">
        <h2>Shopee</h2>
        ${sh.qtd ? `<p style="margin:0 0 10px">Importado: ${sh.qtd.toLocaleString('pt-BR')} pedido(s) neste período${sh.arquivos ? ` (${esc(sh.arquivos)}, em ${quando(sh.importado_em)})` : ''}. Comissão ${brl(sh.detalhe_taxas.comissao)} · serviço ${brl(sh.detalhe_taxas.servico)} · transação ${brl(sh.detalhe_taxas.transacao)} · outras ${brl(sh.detalhe_taxas.outras)}.</p>` : '<p style="margin:0 0 10px">A API da Shopee ainda não foi liberada. No Seller Center, vá em <b>Minha Renda → Relatório de renda</b>, exporte o mês (Excel) e envie aqui. Pode enviar de novo quando quiser: os pedidos são atualizados, não duplicados.</p>'}
        <label class="btn btn-pequeno" style="cursor:pointer">Enviar relatório da Shopee<input type="file" id="fx-arq" accept=".xlsx,.xls,.csv" hidden></label>
        <div id="fx-shopee"></div>
      </div>
      <ul class="fx-notas">${f.notas.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;

    corpo.querySelectorAll('[data-tipo]').forEach((b) => (b.onclick = () => verLista(b.dataset.tipo, b.querySelector('span').firstChild.textContent)));
    corpo.querySelectorAll('[data-dia]').forEach((b) => (b.onclick = () => { vis.tipo = 'dia'; vis.data = b.dataset.dia; guardar(); carregar(); window.scrollTo({ top: 0, behavior: 'smooth' }); }));
    corpo.querySelector('#fx-arq').onchange = (e) => e.target.files[0] && enviarShopee(e.target.files[0]);
  }

  // Diferença com o Bling, em palavras: positivo = o Bling tem mais; negativo = falta lançar no Bling.
  function difTxt(v, temAlgo = true) {
    const { brl } = ctx;
    if (v === null || v === undefined || !temAlgo) return '<span style="color:var(--texto-2)">—</span>';
    if (Math.abs(v) < 0.01) return '<span class="fx-dif zero">bate</span>';
    return v > 0 ? `<span class="fx-dif pos" title="O Bling tem ${brl(v)} a mais do que foi vendido">sobra ${brl(v)}</span>` : `<span class="fx-dif neg" title="Foi vendido ${brl(-v)} a mais do que está no Bling">falta ${brl(-v)}</span>`;
  }

  function diaADia(dias) {
    const { esc, brl } = ctx;
    const hoje = hojeSp();
    const lista = dias.filter((d) => d.dia <= hoje);
    const dif = (v, temVenda) => difTxt(v, temVenda);
    const semShopee = dias.length && !dias[0].shopee_na_comparacao && dias.some((d) => d.bling.shopee.qtd);
    const celula = (c) => (c.qtd ? `${brl(c.bruto)}<br><small style="color:var(--texto-2)">${c.qtd}</small>` : '<span style="color:var(--texto-2)">—</span>');
    const max = Math.max(1, ...lista.map((d) => d.total.bruto));
    return `
      <div class="painel-box" style="margin-top:16px">
        <h2>Dia a dia</h2>
        <div class="tab-wrap" style="max-height:60vh"><table class="tabela fx-tab fx-dias">
          <thead><tr><th>Dia</th><th class="num">Mercado Livre</th><th class="num">Shopee</th><th class="num">Loja própria</th><th class="num">Bruto</th><th class="num">Taxas</th><th class="num">Líquido</th><th class="num">Bling (produtos)</th><th class="num">Diferença com o Bling</th></tr></thead>
          <tbody>${lista.map((d) => `<tr class="${d.semana === 'domingo' || d.semana === 'sábado' ? 'fds' : ''}">
            <td><button type="button" class="fx-link" data-dia="${d.dia}">${diaCurto(d.dia)}</button> <small style="color:var(--texto-2)">${esc(d.semana.slice(0, 3))}</small></td>
            <td class="num">${celula(d.ml)}</td><td class="num">${celula(d.shopee)}</td><td class="num">${celula(d.loja)}</td>
            <td class="num"><b>${brl(d.total.bruto)}</b><span class="fx-mini" style="width:${(d.total.bruto / max) * 100}%"></span></td>
            <td class="num">${brl(d.total.taxas)}</td><td class="num">${brl(d.total.liquido)}</td>
            <td class="num">${d.bling_comparado || d.bling.qtd ? `${brl(d.bling_comparado)}<br><small style="color:var(--texto-2)">${d.bling.ml.qtd + d.bling.loja.qtd + (d.shopee_na_comparacao ? d.bling.shopee.qtd : 0)}</small>` : '<span style="color:var(--texto-2)">—</span>'}</td>
            <td class="num">${dif(d.dif_bling, d.total.qtd || d.bling.qtd)}${d.ml.devolucoes ? `<br><small style="color:var(--texto-2)">devoluções ${brl(d.ml.devolucoes)} fora</small>` : ''}</td></tr>`).join('')}</tbody>
        </table></div>
        <p style="font-size:12.5px;color:var(--texto-2);margin:8px 0 0"><b>Diferença com o Bling:</b> “sobra” = o Bling tem mais do que foi vendido; “falta” = vendeu mais do que está no Bling. Devoluções ficam fora da conta, porque o Bling cancela o pedido devolvido.
          ${semShopee ? ' <b>A Shopee está fora da comparação</b> até o relatório deste período ser importado.' : ''}
          Diferença que aparece num dia e some no seguinte costuma ser venda perto da meia-noite. Para ver os pedidos, use a conferência abaixo. Clique no dia para abrir o fechamento dele.</p>
      </div>`;
  }

  async function verLista(tipo, titulo) {
    const { api, esc, brl } = ctx;
    const c = await api('/api/admin/fechamento/conferencia?' + consulta());
    const g = c[tipo];
    const cols = { pagos_sem_pedido_bling: [['pedido', 'Pedido ML'], ['aprovado', 'Aprovado'], ['valor', 'Valor'], ['descricao', 'Produto']], cancelado_no_bling: [['pedido', 'Pedido ML'], ['bling', 'Pedido Bling'], ['valor', 'Valor']],
      devolvido_ativo_no_bling: [['pedido', 'Pedido ML'], ['bling', 'Pedido Bling'], ['data', 'Data no Bling'], ['valor', 'Valor'], ['devolvido', 'Devolvido']],
      valor_diferente: [['pedido', 'Pedido ML'], ['bling', 'Pedido Bling'], ['valor_ml', 'ML'], ['valor_bling', 'Bling'], ['diferenca', 'Diferença']], bling_sem_pagamento: [['bling', 'Pedido Bling'], ['pedido', 'Nº no ML'], ['data', 'Data'], ['valor', 'Valor']], casados_por_valor: [['bling', 'Pedido Bling'], ['pacote', 'Nº do pacote'], ['pedidos_ml', 'Pedidos ML'], ['data', 'Data'], ['valor', 'Valor'], ['como', 'Como']] }[tipo];
    const NOME_MOTIVO = { devolucao: ['chip-a', 'Devolução'], cancelado: ['chip-p', 'Cancelado no ML'], pendente: ['chip-p', 'Pagamento pendente'], mediacao: ['chip-a', 'Em mediação'] };
    if (['pagos_sem_pedido_bling', 'devolvido_ativo_no_bling', 'valor_diferente', 'bling_sem_pagamento'].includes(tipo)) cols.push(['motivo', 'Motivo']);
    const fmt = (k, v, x) => k === 'motivo' ? (v ? `<span class="chip ${NOME_MOTIVO[v]?.[0] || 'chip-p'}" title="${esc(x.motivo_txt || '')}">${NOME_MOTIVO[v]?.[1] || esc(v)}</span><br><small style="color:var(--texto-2)">${esc(x.motivo_txt || '')}</small>` : '<span class="chip chip-b">Investigar</span>') : (/valor|diferenca|devolvido/.test(k) ? brl(v) : k === 'aprovado' ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : esc(v ?? ''));
    document.getElementById('dlg-titulo').textContent = `${titulo.trim()} — ${ultimo?.rotulo || ''}`;
    const resumoMotivo = g.explicados && g.explicados.qtd ? `<p class="aviso aviso-ok">${g.explicados.qtd} de ${g.qtd} pedidos são cancelamento, devolução ou pagamento pendente no Mercado Livre (marcados na lista). ${g.investigar.qtd ? `<b>${g.investigar.qtd} ficam para investigar</b> (${brl(g.investigar.valor)}), no topo da lista.` : 'Nada sobra para investigar.'}</p>` : (g.qtd && cols.some(([k]) => k === 'motivo') ? '<p class="aviso aviso-info">Nenhum destes pedidos tem cancelamento ou devolução registrado no Mercado Pago: todos ficam para investigar.</p>' : '');
    document.getElementById('dlg-corpo').innerHTML = resumoMotivo + (g.obs ? `<p class="aviso aviso-info">${esc(g.obs)}</p>` : '') + (g.itens.length
      ? `<table class="tabela fx-tab"><thead><tr>${cols.map(([, n]) => `<th class="${/Valor|ML$|Bling$|Diferença/.test(n) && n !== 'Pedido Bling' && n !== 'Nº no ML' ? 'num' : ''}">${n}</th>`).join('')}</tr></thead><tbody>${g.itens.map((x) => `<tr>${cols.map(([k]) => `<td class="${/valor|diferenca|devolvido/.test(k) ? 'num' : ''}">${fmt(k, x[k], x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      : '<p>Nada aqui neste período.</p>');
    document.getElementById('dlg').showModal();
  }

  // ---------- Shopee: prévia, mapeamento de colunas e confirmação ----------
  const CAMPOS = [['pedido', 'Nº do pedido', true], ['data', 'Data (define o mês)', true], ['bruto', 'Valor bruto do produto', true], ['comissao', 'Taxa de comissão'], ['servico', 'Taxa de serviço'], ['transacao', 'Taxa de transação'], ['outras', 'Outras taxas'], ['liquido', 'Valor líquido liberado', true], ['status', 'Status']];
  let previa = null;

  async function enviarShopee(arquivo) {
    const { api, esc, toast } = ctx;
    const alvo = el.querySelector('#fx-shopee');
    if (arquivo.size > 15 * 1024 * 1024) return toast('Arquivo maior que 15 MB.', true);
    alvo.innerHTML = '<p class="carregando">Lendo o arquivo…</p>';
    const conteudo = await new Promise((ok, falha) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = falha; r.readAsDataURL(arquivo); });
    try { previa = await api('/api/admin/fechamento/shopee/previa', { method: 'POST', body: { arquivo: arquivo.name, conteudo } }); }
    catch (e) { alvo.innerHTML = `<div class="aviso aviso-erro">${esc(e.message)}</div>`; return; }
    const mapa = previa.mapa_anterior && previa.mapa_anterior.pedido !== undefined ? previa.mapa_anterior : previa.mapa;
    alvo.innerHTML = `
      <p style="margin:14px 0 4px">Confira se cada informação está ligada à coluna certa do relatório${previa.abas.length > 1 ? ` (aba “${esc(previa.aba)}”)` : ''}:</p>
      <div class="fx-map">${CAMPOS.map(([k, n, obrig]) => `<label>${n}${obrig ? ' *' : ''}<select data-campo="${k}"><option value="">— não usar —</option>${previa.cabecalho.map((h, i) => `<option value="${i}" ${String(mapa[k]) === String(i) ? 'selected' : ''}>${esc(h || `Coluna ${i + 1}`)}</option>`).join('')}</select></label>`).join('')}</div>
      <div id="fx-prev"></div>
      <p style="display:flex;gap:8px"><button class="btn btn-primario btn-pequeno" id="fx-conf">Importar</button><button class="btn btn-pequeno" id="fx-canc">Cancelar</button></p>`;
    const lerMapa = () => Object.fromEntries([...alvo.querySelectorAll('[data-campo]')].map((s) => [s.dataset.campo, s.value === '' ? '' : Number(s.value)]));
    const atualizar = async () => {
      const r = await api('/api/admin/fechamento/shopee/remapear', { method: 'POST', body: { id: previa.id, mapa: lerMapa() } }).catch((e) => ({ erro: e.message }));
      mostrarPrevia(r.erro ? null : r, r.erro);
    };
    alvo.querySelectorAll('[data-campo]').forEach((s) => (s.onchange = atualizar));
    alvo.querySelector('#fx-canc').onclick = () => { alvo.innerHTML = ''; el.querySelector('#fx-arq').value = ''; };
    alvo.querySelector('#fx-conf').onclick = async (ev) => {
      ev.target.disabled = true;
      try { const r = await api('/api/admin/fechamento/shopee/confirmar', { method: 'POST', body: { id: previa.id, mapa: lerMapa() } }); toast(`${r.importados} pedidos da Shopee importados`); carregar(); }
      catch (e) { toast(e.message, true); ev.target.disabled = false; }
    };
    if (mapa !== previa.mapa) atualizar(); else mostrarPrevia(previa);
  }
  function mostrarPrevia(r, erro) {
    const { esc, brl } = ctx;
    const alvo = el.querySelector('#fx-prev');
    if (erro || !r) { alvo.innerHTML = `<div class="aviso aviso-erro">${esc(erro || 'Não consegui ler.')}</div>`; return; }
    const meses = Object.entries(r.resumo.por_mes).sort();
    alvo.innerHTML = `
      <table class="tabela fx-tab" style="margin:8px 0"><thead><tr><th>Mês</th><th class="num">Pedidos</th><th class="num">Bruto</th><th class="num">Taxas</th><th class="num">Líquido</th></tr></thead>
      <tbody>${meses.map(([m, x]) => `<tr><td>${m === 'sem data' ? '<span style="color:var(--erro)">sem data (não entra)</span>' : esc(mesNome(m))}</td><td class="num">${x.qtd}</td><td class="num">${brl(x.bruto)}</td><td class="num">${brl(x.taxas)}</td><td class="num">${brl(x.liquido)}</td></tr>`).join('')}</tbody></table>
      <details><summary style="cursor:pointer;font-size:14px">Ver as primeiras linhas</summary>
      <table class="tabela fx-tab" style="margin-top:8px"><thead><tr><th>Pedido</th><th>Data</th><th class="num">Bruto</th><th class="num">Comissão</th><th class="num">Serviço</th><th class="num">Transação</th><th class="num">Líquido</th></tr></thead>
      <tbody>${r.amostra.map((x) => `<tr><td>${esc(x.pedido)}</td><td>${esc(x.data || '—')}</td><td class="num">${brl(x.bruto)}</td><td class="num">${brl(x.comissao)}</td><td class="num">${brl(x.servico)}</td><td class="num">${brl(x.transacao)}</td><td class="num">${brl(x.liquido)}</td></tr>`).join('')}</tbody></table></details>`;
  }

  window.MioFechamento = { render };
})();
