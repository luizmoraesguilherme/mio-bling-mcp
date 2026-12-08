// Aba "Notas fiscais" do painel: ocorrências acompanhadas e verificação automática das NF-e no Bling.
(function () {
  let ctx, el, poll;
  const hojeSp = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const periodo = { ini: `${hojeSp().slice(0, 7)}-01`, fim: hojeSp() };
  const STATUS = { aberta: 'Aberta', em_andamento: 'Em andamento', resolvida: 'Resolvida' };
  const quando = (s) => (s ? new Date(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
  const dataBr = (d) => (d ? String(d).slice(0, 10).split('-').reverse().join('/') : '');
  const num = (n) => String(n ?? '').padStart(6, '0');

  async function render(alvo, c) {
    ctx = c; el = alvo;
    el.innerHTML = `
      <div class="fx-topo">
        <h2>Notas fiscais</h2>
        <label class="nf-per">De <input type="date" id="nf-ini" value="${periodo.ini}"></label>
        <label class="nf-per">até <input type="date" id="nf-fim" value="${periodo.fim}" max="${hojeSp()}"></label>
        <button class="btn btn-pequeno btn-primario" id="nf-sync">Atualizar notas do Bling</button>
        <span class="fx-sync" id="nf-sync-txt"></span>
      </div>
      <div id="nf-corpo"><div class="carregando">Carregando…</div></div>`;
    el.querySelector('#nf-ini').onchange = (e) => { periodo.ini = e.target.value; carregar(); };
    el.querySelector('#nf-fim').onchange = (e) => { periodo.fim = e.target.value; carregar(); };
    el.querySelector('#nf-sync').onclick = sincronizar;
    carregar();
  }

  async function sincronizar() {
    const { api, toast } = ctx;
    try { await api('/api/admin/notas/sincronizar', { method: 'POST', body: periodo }); toast('Lendo as notas no Bling…'); acompanhar(); }
    catch (e) { toast(e.message, true); }
  }
  function acompanhar() {
    const { api, toast } = ctx;
    const btn = el.querySelector('#nf-sync'), txt = el.querySelector('#nf-sync-txt');
    btn.disabled = true; clearInterval(poll);
    poll = setInterval(async () => {
      const e = await api('/api/admin/notas/estado').catch(() => null); if (!e) return;
      txt.textContent = e.rodando ? `Lendo ${e.etapa}: ${e.lidas} notas, ${e.detalhadas} devoluções detalhadas…` : '';
      if (!e.rodando) { clearInterval(poll); btn.disabled = false; toast(e.erro ? 'Não deu para ler as notas' : 'Notas atualizadas', !!e.erro); carregar(); }
    }, 2500);
  }

  async function carregar() {
    const { api, esc, brl } = ctx;
    const corpo = el.querySelector('#nf-corpo');
    let d;
    try { d = await api(`/api/admin/notas?ini=${periodo.ini}&fim=${periodo.fim}`); } catch (e) { corpo.innerHTML = `<div class="aviso aviso-erro">${esc(e.message)}</div>`; return; }
    const v = d.verificacao;
    if (v.estado.rodando) acompanhar();
    el.querySelector('#nf-sync-txt').textContent = v.ultimo_sync ? `Última leitura: ${quando(v.ultimo_sync.em)} (${dataBr(v.ultimo_sync.ini)} a ${dataBr(v.ultimo_sync.fim)})` : '';
    const faltam = v.buracos.reduce((s, b) => s + b.qtd, 0);
    const aMais = v.duplicadas.reduce((s, x) => s + (x.valor_a_mais || 0), 0);

    corpo.innerHTML = `
      <h3 class="nf-sec">Ocorrências em acompanhamento</h3>
      ${d.ocorrencias.map(ocorrencia).join('')}
      <p><button class="btn btn-pequeno" id="nf-nova">Registrar nova ocorrência</button></p>

      <h3 class="nf-sec">Verificação automática · ${dataBr(v.ini)} a ${dataBr(v.fim)}</h3>
      ${v.estado.erro ? `<div class="aviso aviso-erro">${esc(v.estado.erro)}</div>` : ''}
      ${!v.total && !v.estado.erro ? '<div class="aviso aviso-info">Nenhuma nota lida neste período. Clique em <b>Atualizar notas do Bling</b>: lê as notas de saída e as devoluções, e leva alguns minutos por mês (o Bling limita a 3 consultas por segundo).</div>' : ''}
      ${v.total ? `
      <div class="fx-kpis">
        <div class="fx-kpi"><div class="l">Notas lidas</div><div class="v">${v.total.toLocaleString('pt-BR')}</div><div class="s">saída e devolução</div></div>
        <div class="fx-kpi ${faltam ? 'nf-alerta' : ''}"><div class="l">Números faltando</div><div class="v">${faltam.toLocaleString('pt-BR')}</div><div class="s">${v.buracos.length} buraco(s) na numeração</div></div>
        <div class="fx-kpi ${v.duplicadas.length ? 'nf-alerta' : ''}"><div class="l">Devoluções em duplicidade</div><div class="v">${v.duplicadas.length}</div><div class="s">${aMais ? `${brl(aMais)} devolvidos a mais` : 'nenhuma nota devolvida duas vezes'}</div></div>
        <div class="fx-kpi ${v.qtd_paradas ? 'nf-alerta' : ''}"><div class="l">Notas paradas</div><div class="v">${v.qtd_paradas}</div><div class="s">pendentes, rejeitadas ou em consulta</div></div>
      </div>
      ${v.devolucoes_sem_detalhe ? `<p class="fx-comp">${v.devolucoes_sem_detalhe} devolução(ões) ainda sem a nota de origem identificada. Atualize de novo para completar.</p>` : ''}

      <div class="painel-box"><h2>Buracos na numeração</h2>
        ${v.buracos.length ? `<table class="tabela fx-tab"><thead><tr><th>Série</th><th>Números que faltam</th><th class="num">Quantidade</th><th>Última nota antes</th><th>Primeira nota depois</th></tr></thead><tbody>
          ${v.buracos.map((b) => `<tr><td>${b.serie}</td><td><b>${num(b.de)}${b.ate !== b.de ? ` a ${num(b.ate)}` : ''}</b></td><td class="num">${b.qtd.toLocaleString('pt-BR')}</td><td>${quando(b.antes)}</td><td>${quando(b.depois)}</td></tr>`).join('')}
        </tbody></table><p class="fx-comp" style="margin-top:8px">Número que não existe no Bling pode ter sido apagado antes de autorizar, ou usado em outro sistema. Se nunca foi usado na SEFAZ, a contabilidade pode precisar inutilizar a faixa.</p>` : '<p>Nenhum buraco: a numeração está completa no período.</p>'}
      </div>

      <div class="painel-box"><h2>Devoluções em duplicidade</h2>
        ${v.duplicadas.length ? `<table class="tabela fx-tab"><thead><tr><th>Nota devolvida</th><th>Devoluções emitidas</th><th class="num">Valor a mais</th></tr></thead><tbody>
          ${v.duplicadas.map((x) => `<tr><td><b>${esc(x.nota_devolvida)}</b>${x.serie ? ` <small style="color:var(--texto-2)">série ${x.serie}</small>` : ''}</td><td>${x.devolucoes.map((n) => `${num(n.numero)} · ${dataBr(n.data)} · ${n.valor !== null ? brl(n.valor) : ''} <small style="color:var(--texto-2)">${esc(n.situacao)}</small>`).join('<br>')}</td><td class="num">${brl(x.valor_a_mais)}</td></tr>`).join('')}
        </tbody></table><p class="fx-comp" style="margin-top:8px">A mesma venda foi devolvida em mais de uma nota. A devolução a mais reduz o faturamento sem ter havido devolução de verdade: normalmente precisa ser cancelada (dentro do prazo) ou corrigida com a contabilidade.</p>` : '<p>Nenhuma nota de venda recebeu mais de uma devolução no período.</p>'}
      </div>

      <div class="painel-box"><h2>Notas paradas</h2>
        ${v.paradas.length ? `<table class="tabela fx-tab"><thead><tr><th>Número</th><th>Tipo</th><th>Situação</th><th>Data</th><th>Destinatário</th><th class="num">Valor</th></tr></thead><tbody>
          ${v.paradas.map((n) => `<tr><td><b>${num(n.numero)}</b> <small style="color:var(--texto-2)">série ${n.serie}</small></td><td>${esc(n.tipo)}</td><td><span class="chip chip-a">${esc(n.situacao)}</span></td><td>${quando(n.data)}</td><td>${esc(n.contato || '')}</td><td class="num">${n.valor !== null ? brl(n.valor) : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p>Nenhuma nota pendente ou rejeitada no período.</p>'}
      </div>

      <div class="painel-box"><h2>Resumo por situação</h2>
        <table class="tabela fx-tab"><thead><tr><th>Tipo</th><th>Situação</th><th class="num">Notas</th><th class="num">Valor</th></tr></thead><tbody>
        ${v.resumo.map((r) => `<tr><td>${esc(r.tipo)}</td><td>${esc(r.situacao)}</td><td class="num">${r.qtd.toLocaleString('pt-BR')}</td><td class="num">${brl(r.valor)}</td></tr>`).join('')}</tbody></table>
      </div>` : ''}`;
    ligar(d.ocorrencias);
  }

  function ocorrencia(o) {
    const { esc } = ctx;
    const feitas = o.pendencias.filter((p) => p.feito).length;
    return `
      <div class="painel-box nf-oc" data-oc="${o.id}">
        <div class="nf-oc-topo">
          <div><h2 style="margin:0 0 4px">${esc(o.titulo)}</h2>
            <small style="color:var(--texto-2)">${feitas} de ${o.pendencias.length} pendências resolvidas · atualizado ${quando(o.atualizado_em)}${o.atualizado_por ? ` por ${esc(o.atualizado_por)}` : ''}</small></div>
          <select data-status aria-label="Situação da ocorrência">${Object.entries(STATUS).map(([k, n]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${n}</option>`).join('')}</select>
        </div>
        ${o.resumo ? `<p>${esc(o.resumo)}</p>` : ''}
        ${o.detalhes ? `<details><summary>O que já foi levantado</summary><ul class="nf-det">${o.detalhes.split('\n').filter(Boolean).map((l) => `<li>${esc(l)}</li>`).join('')}</ul></details>` : ''}
        <ul class="nf-pend">
          ${o.pendencias.map((p) => `<li data-pend="${p.id}" class="${p.feito ? 'feito' : ''}">
            <label><input type="checkbox" ${p.feito ? 'checked' : ''} data-feito> <span>${esc(p.texto)}</span></label>
            <input class="nf-obs" data-obs value="${esc(p.obs || '')}" placeholder="Anotação (andamento, protocolo, resposta)">
            ${p.feito && p.atualizado_por ? `<small>feito por ${esc(p.atualizado_por)} em ${quando(p.atualizado_em)}</small>` : ''}
          </li>`).join('')}
        </ul>
        <div class="nf-nova-pend"><input data-nova placeholder="Nova pendência"><button class="btn btn-pequeno" data-add>Adicionar</button></div>
      </div>`;
  }

  function ligar() {
    const { api, toast } = ctx;
    el.querySelectorAll('[data-oc]').forEach((box) => {
      const id = box.dataset.oc;
      box.querySelector('[data-status]').onchange = async (e) => { try { await api(`/api/admin/notas/ocorrencias/${id}`, { method: 'PATCH', body: { status: e.target.value } }); toast('Situação atualizada'); } catch (err) { toast(err.message, true); } };
      box.querySelectorAll('[data-pend]').forEach((li) => {
        const pid = li.dataset.pend;
        li.querySelector('[data-feito]').onchange = async (e) => {
          try { await api(`/api/admin/notas/pendencias/${pid}`, { method: 'PATCH', body: { feito: e.target.checked } }); li.classList.toggle('feito', e.target.checked); toast(e.target.checked ? 'Pendência resolvida' : 'Pendência reaberta'); }
          catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
        };
        const obs = li.querySelector('[data-obs]');
        obs.onchange = async () => { try { await api(`/api/admin/notas/pendencias/${pid}`, { method: 'PATCH', body: { obs: obs.value } }); toast('Anotação salva'); } catch (err) { toast(err.message, true); } };
      });
      const nova = box.querySelector('[data-nova]');
      const add = async () => { if (!nova.value.trim()) return; try { await api(`/api/admin/notas/ocorrencias/${id}`, { method: 'PATCH', body: { nova_pendencia: nova.value } }); toast('Pendência adicionada'); carregar(); } catch (err) { toast(err.message, true); } };
      box.querySelector('[data-add]').onclick = add;
      nova.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
    });
    el.querySelector('#nf-nova').onclick = novaOcorrencia;
  }

  function novaOcorrencia() {
    const { api, toast } = ctx;
    document.getElementById('dlg-titulo').textContent = 'Nova ocorrência';
    document.getElementById('dlg-corpo').innerHTML = `
      <div class="campos">
        <div class="campo"><label for="oc-titulo">Título</label><input id="oc-titulo" maxlength="160" placeholder="Ex.: Notas da Shopee de novembro duplicadas"></div>
        <div class="campo"><label for="oc-resumo">O que aconteceu</label><textarea id="oc-resumo" rows="3"></textarea></div>
        <div class="campo"><label for="oc-pend">Pendências (uma por linha)</label><textarea id="oc-pend" rows="4"></textarea></div>
      </div>
      <div id="oc-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div>
      <button class="btn btn-primario btn-pequeno" id="oc-salvar" style="margin-top:12px">Registrar</button>`;
    document.getElementById('oc-salvar').onclick = async () => {
      try {
        await api('/api/admin/notas/ocorrencias', { method: 'POST', body: { titulo: document.getElementById('oc-titulo').value, resumo: document.getElementById('oc-resumo').value, pendencias: document.getElementById('oc-pend').value.split('\n') } });
        toast('Ocorrência registrada'); document.getElementById('dlg').close(); carregar();
      } catch (e) { const er = document.getElementById('oc-erro'); er.textContent = e.message; er.hidden = false; }
    };
    document.getElementById('dlg').showModal();
  }

  window.MioNotas = { render };
})();
