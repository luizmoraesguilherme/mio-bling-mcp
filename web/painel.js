// Painel da Mio Peça: conexão com o Bling, curadoria do catálogo e pedidos.
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const data = (s) => (s ? new Date(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
  const STATUS = { aguardando_pagamento: 'Aguardando pagamento', pago: 'Pago', enviado: 'Enviado', entregue: 'Entregue', cancelado: 'Cancelado' };

  async function api(caminho, opts = {}) {
    const res = await fetch(caminho, { method: opts.method || 'GET', headers: opts.body ? { 'Content-Type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin' });
    let d = null; try { d = await res.json(); } catch {}
    if (res.status === 401 && !caminho.endsWith('/login')) { mostrarLogin(); throw new Error('Sessão expirada.'); }
    if (!res.ok) throw new Error(d?.erro || `Erro ${res.status}`);
    return d;
  }
  function toast(msg, erro) {
    let t = $('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
    t.textContent = msg; t.style.background = erro ? 'var(--erro)' : ''; t.classList.add('on');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 3200);
  }
  function mostrarLogin() { $('#tela-login').hidden = false; $('#app').hidden = true; }

  $('#form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/api/admin/login', { method: 'POST', body: { login: $('#login').value, senha: $('#senha').value } }); $('#senha').value = ''; $('#login-erro').hidden = true; $('#tela-login').hidden = true; iniciar(); }
    catch (err) { $('#login-erro').textContent = err.message; $('#login-erro').hidden = false; }
  });
  $('#sair').addEventListener('click', async () => { await api('/api/admin/logout', { method: 'POST' }).catch(() => {}); location.reload(); });

  let status = null, abaAtual = 'geral', eu = null;
  $('#abas').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) abrir(b.dataset.aba); });
  function abrir(aba) {
    abaAtual = aba;
    document.querySelectorAll('#abas button').forEach((b) => b.classList.toggle('ativo', b.dataset.aba === aba));
    document.querySelectorAll('[data-painel]').forEach((s) => { s.hidden = s.dataset.painel !== aba; });
    ({ geral: renderGeral, produtos: renderProdutos, pedidos: renderPedidos, cupons: renderCupons, usuarios: renderUsuarios, notas: () => window.MioNotas && window.MioNotas.render($('[data-painel=notas]'), { api, toast, esc, brl }), fechamento: () => window.MioFechamento && window.MioFechamento.render($('[data-painel=fechamento]'), { api, toast, esc, brl }) })[aba]();
  }

  // ---------------- Visão geral ----------------
  let pollSync = null;
  async function renderGeral() {
    const el = $('[data-painel=geral]');
    status = await api('/api/admin/status');
    const s = status, ped = Object.fromEntries(s.pedidos.map((p) => [p.status, p]));
    const pagos = ['pago', 'enviado', 'entregue'].reduce((a, k) => a + (ped[k]?.v || 0), 0);
    const ok = (b) => (b ? '<span class="chip chip-ok">ok</span>' : '<span class="chip chip-b">pendente</span>');
    el.innerHTML = `
      ${new URLSearchParams(location.search).get('bling') === 'ok' ? '<div class="aviso aviso-ok" style="margin-top:16px">Bling conectado. A primeira sincronização começou e leva alguns minutos (o Bling limita a 3 consultas por segundo).</div>' : ''}
      <div class="kpis">
        <div class="kpi"><div class="v">${s.produtos.publicados || 0}</div><div class="l">produtos no ar</div></div>
        <div class="kpi"><div class="v">${s.produtos.ativos || 0}</div><div class="l">produtos ativos no Bling</div></div>
        <div class="kpi"><div class="v">${ped.aguardando_pagamento?.n || 0}</div><div class="l">pedidos aguardando pagamento</div></div>
        <div class="kpi"><div class="v">${ped.pago?.n || 0}</div><div class="l">pedidos pagos para separar</div></div>
        ${eu.permissoes.includes('fechamento') || eu.papel === 'admin' ? `<div class="kpi"><div class="v">${brl(pagos)}</div><div class="l">vendido na loja própria (pagos)</div></div>` : ''}
      </div>
      <div class="painel-box">
        <h2>Integrações</h2>
        <div class="config-lista">
          <div class="l"><div><b>Bling</b> ${ok(s.bling.conectado)}<br><small style="color:var(--texto-2)">${s.bling.conectado ? `${esc(s.bling.empresa?.nome || '')} · ${esc(s.bling.empresa?.cnpj || '')}` : s.bling.configurado ? 'Credenciais configuradas. Falta autorizar.' : 'Faltam BLING_CLIENT_ID e BLING_CLIENT_SECRET no servidor.'}</small><br><small>URL de retorno do app no Bling: <code>${esc(s.bling.callback)}</code></small></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">${s.bling.configurado && eu.papel === 'admin' ? `<a class="btn btn-pequeno ${s.bling.conectado ? '' : 'btn-primario'}" href="/api/admin/bling/conectar">${s.bling.conectado ? 'Reconectar' : 'Conectar Bling'}</a>` : ''}</div></div>
          <div class="l"><div><b>Sincronização do catálogo</b><br><small style="color:var(--texto-2)" id="sync-txt"></small></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap" ${eu.permissoes.includes('produtos') ? '' : 'hidden'}><button class="btn btn-pequeno" id="sync-rapido" ${s.bling.conectado ? '' : 'disabled'}>Atualizar preço e estoque</button><button class="btn btn-pequeno" id="sync-completo" ${s.bling.conectado ? '' : 'disabled'}>Reler tudo (fotos e descrições)</button></div></div>
          <div class="l"><div><b>Mercado Pago</b> ${ok(s.mp.configurado)}<br><small style="color:var(--texto-2)">${s.mp.configurado ? (s.mp.webhook ? `Notificações: <code>${esc(s.mp.webhook)}</code>` : 'Sem HTTPS: o status do pagamento é conferido quando o cliente volta ao site ou pelo botão “Conferir pagamento” no pedido.') : 'Sem MP_ACCESS_TOKEN: pedidos ficam registrados e o pagamento é combinado pelo WhatsApp.'}</small></div></div>
          <div class="l"><div><b>Pedido no Bling</b><br><small style="color:var(--texto-2)">${s.bling.pedidoAuto ? 'Automático: pedido pago vira pedido de venda no Bling.' : 'Manual: em cada pedido pago, clique em “Enviar ao Bling”.'}</small></div></div>
          <div class="l"><div><b>Frete</b><br><small style="color:var(--texto-2)">Retirada grátis · Entrega em São José dos Campos ${brl(s.frete.local)} · Correios/transportadoras ${s.frete.melhorEnvio ? 'via Melhor Envio' : '<b>desligado</b> (falta MELHOR_ENVIO_TOKEN)'}</small></div></div>
        </div>
      </div>
      <div class="painel-box"><h2>Últimos eventos</h2><div id="eventos" style="font-size:13px"></div></div>`;
    $('#sync-rapido')?.addEventListener('click', () => dispararSync(false));
    $('#sync-completo')?.addEventListener('click', () => dispararSync(true));
    atualizarSyncTxt(s.sync);
    if (s.sync.rodando) acompanharSync();
    const ev = await api('/api/admin/eventos');
    $('#eventos').innerHTML = ev.length ? ev.slice(0, 25).map((e) => `<div style="padding:5px 0;border-bottom:1px solid var(--linha)"><span style="color:var(--texto-2)">${data(e.em)}</span> · <b>${esc(e.tipo)}</b> <span style="color:var(--texto-2)">${esc(e.dados).slice(0, 160)}</span></div>`).join('') : '<p style="color:var(--texto-2)">Nada ainda.</p>';
  }
  function atualizarSyncTxt(sy) {
    const t = $('#sync-txt'); if (!t) return;
    t.textContent = sy.rodando ? `Rodando: ${sy.etapa} (${sy.lidos} lidos, ${sy.detalhados} detalhados)…`
      : `${sy.ultimo ? `Última: ${data(sy.ultimo.em)} (${sy.ultimo.lidos} produtos)` : 'Ainda não sincronizou.'} · Automática a cada ${sy.intervaloMin} min${sy.erro ? ` · Último erro: ${sy.erro}` : ''}`;
  }
  async function dispararSync(completo) {
    try { await api('/api/admin/sync', { method: 'POST', body: { completo } }); toast('Sincronização iniciada'); acompanharSync(); } catch (e) { toast(e.message, true); }
  }
  function acompanharSync() {
    clearInterval(pollSync);
    pollSync = setInterval(async () => {
      const s = await api('/api/admin/status').catch(() => null); if (!s) return;
      atualizarSyncTxt(s.sync);
      if (!s.sync.rodando) { clearInterval(pollSync); if (abaAtual === 'geral') renderGeral(); toast(s.sync.erro ? 'Sincronização terminou com erro' : 'Catálogo sincronizado', !!s.sync.erro); }
    }, 3000);
  }

  // ---------------- Produtos ----------------
  const filtroProd = { q: '', filtro: 'prontos', cat: '', pagina: 1 };
  async function renderProdutos() {
    const el = $('[data-painel=produtos]');
    if (!status) status = await api('/api/admin/status');
    const cats = status.categorias;
    if (!el.dataset.montado) {
      el.dataset.montado = '1';
      el.innerHTML = `
        <div class="aviso aviso-info" style="margin-top:16px">O catálogo do Bling da Mio é uma lista de candidatos: nada vai ao ar sozinho. Ligue “No ar” só nos produtos que fazem sentido vender online. Itens com <span class="chip chip-b">bloqueio</span> precisam ser corrigidos no Bling primeiro (preço, foto ou descrição).</div>
        <div class="filtros">
          <input id="f-q" type="search" placeholder="Buscar por nome ou código" style="min-width:240px">
          <select id="f-filtro">
            <option value="prontos">Prontos para publicar</option>
            <option value="publicados">No ar</option>
            <option value="bloqueados">Com bloqueio</option>
            <option value="todos">Todos</option>
          </select>
          <select id="f-cat"><option value="">Todas as categorias</option>${cats.map((c) => `<option value="${c.slug}">${esc(c.nome)}</option>`).join('')}</select>
          <span id="f-total" style="color:var(--texto-2);font-size:14px"></span>
        </div>
        <div class="tab-wrap"><table class="tabela"><thead><tr>
          <th></th><th>Produto</th><th class="num">Preço</th><th class="num">Estoque</th><th>Categoria no site</th><th>Higiene</th><th>Destaque</th><th>No ar</th>
        </tr></thead><tbody id="prod-corpo"></tbody></table></div>
        <div class="paginacao" id="prod-pag"></div>`;
      let t;
      $('#f-q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { filtroProd.q = e.target.value; filtroProd.pagina = 1; carregarProdutos(); }, 300); });
      $('#f-filtro').addEventListener('change', (e) => { filtroProd.filtro = e.target.value; filtroProd.pagina = 1; carregarProdutos(); });
      $('#f-cat').addEventListener('change', (e) => { filtroProd.cat = e.target.value; filtroProd.pagina = 1; carregarProdutos(); });
      $('#prod-corpo').addEventListener('change', async (e) => {
        const tr = e.target.closest('tr'); if (!tr) return;
        const id = tr.dataset.id, campo = e.target.dataset.campo;
        const valor = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
        try {
          await api(`/api/admin/produtos/${id}`, { method: 'PATCH', body: { [campo]: valor } });
          toast(campo === 'publicado' ? (valor ? 'Produto no ar' : 'Produto fora do ar') : 'Salvo');
        } catch (err) { toast(err.message, true); if (e.target.type === 'checkbox') e.target.checked = !valor; }
      });
      $('#prod-corpo').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-acao=reler]'); if (!b) return;
        b.disabled = true; b.textContent = 'Lendo…';
        try { await api(`/api/admin/produtos/${b.closest('tr').dataset.id}/atualizar`, { method: 'POST' }); toast('Produto relido do Bling'); carregarProdutos(); } catch (err) { toast(err.message, true); b.disabled = false; b.textContent = 'Reler'; }
      });
      $('#prod-pag').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; filtroProd.pagina = Number(b.dataset.p); carregarProdutos(); });
    }
    $('#f-filtro').value = filtroProd.filtro;
    carregarProdutos();
  }
  async function carregarProdutos() {
    const corpo = $('#prod-corpo');
    corpo.innerHTML = '<tr><td colspan="8" class="carregando">Carregando…</td></tr>';
    const p = new URLSearchParams({ q: filtroProd.q, filtro: filtroProd.filtro, cat: filtroProd.cat, pagina: filtroProd.pagina });
    const r = await api('/api/admin/produtos?' + p);
    $('#f-total').textContent = `${r.total} produto(s)`;
    const cats = status.categorias;
    corpo.innerHTML = r.itens.length ? r.itens.map((x) => `
      <tr data-id="${x.id}">
        <td>${x.imagem ? `<img src="${esc(x.imagem)}" alt="">` : '<div style="width:48px;height:48px;border:1px dashed var(--linha);border-radius:6px"></div>'}</td>
        <td style="min-width:260px"><div>${esc(x.nome)}</div><small style="color:var(--texto-2)">${esc(x.codigo || 'sem código')} · Bling ${x.id}</small><br>
          <input type="text" data-campo="titulo_site" placeholder="Título no site (opcional)" value="${esc(x.titulo_site || '')}" style="margin-top:4px;max-width:320px;width:100%"></td>
        <td class="num">${brl(x.preco)}${x.custo ? `<br><small style="color:var(--texto-2)">custo ${brl(x.custo)}</small>` : ''}</td>
        <td class="num">${Math.floor(x.estoque)}</td>
        <td><select data-campo="categoria_site">${cats.map((c) => `<option value="${c.slug}" ${c.slug === x.categoria_site ? 'selected' : ''}>${esc(c.nome)}</option>`).join('')}</select></td>
        <td style="min-width:180px">${x.bloqueios.map((b) => `<span class="chip chip-b">${esc(b)}</span>`).join('')}${x.avisos.map((a) => `<span class="chip chip-a">${esc(a)}</span>`).join('')}${!x.bloqueios.length && !x.avisos.length ? '<span class="chip chip-ok">ok</span>' : ''}
          ${!x.detalhado || x.bloqueios.includes('sem imagem') ? '<br><button class="btn btn-pequeno" data-acao="reler" style="margin-top:4px;padding:3px 10px">Reler</button>' : ''}</td>
        <td><label class="interruptor"><input type="checkbox" data-campo="destaque" ${x.destaque ? 'checked' : ''} aria-label="Destaque"><span></span></label></td>
        <td><label class="interruptor"><input type="checkbox" data-campo="publicado" ${x.publicado ? 'checked' : ''} ${x.bloqueios.length && !x.publicado ? 'disabled' : ''} aria-label="No ar"><span></span></label></td>
      </tr>`).join('') : `<tr><td colspan="8" class="carregando">${status.bling.conectado ? 'Nenhum produto neste filtro.' : 'Conecte o Bling na Visão geral para trazer o catálogo.'}</td></tr>`;
    const paginas = Math.ceil(r.total / 50);
    $('#prod-pag').innerHTML = paginas > 1 ? Array.from({ length: paginas }, (_, i) => `<button class="${i + 1 === filtroProd.pagina ? 'ativo' : ''}" data-p="${i + 1}">${i + 1}</button>`).join('') : '';
  }

  // ---------------- Pedidos ----------------
  let pedidos = [];
  async function renderPedidos() {
    const el = $('[data-painel=pedidos]');
    el.innerHTML = `<div class="filtros"><select id="f-st"><option value="">Todos os status</option>${Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
      <div class="tab-wrap"><table class="tabela"><thead><tr><th>Pedido</th><th>Data</th><th>Cliente</th><th>Entrega</th><th class="num">Total</th><th>Status</th><th>Bling</th><th></th></tr></thead><tbody id="ped-corpo"></tbody></table></div>`;
    $('#f-st').addEventListener('change', carregarPedidos);
    $('#ped-corpo').addEventListener('click', (e) => { const b = e.target.closest('[data-ver]'); if (b) verPedido(Number(b.dataset.ver)); });
    carregarPedidos();
  }
  async function carregarPedidos() {
    const st = $('#f-st').value;
    pedidos = await api('/api/admin/pedidos' + (st ? `?status=${st}` : ''));
    $('#ped-corpo').innerHTML = pedidos.length ? pedidos.map((p) => `
      <tr><td><b>${esc(p.codigo)}</b></td><td>${data(p.criado_em)}</td><td>${esc(p.cliente.nome)}<br><small style="color:var(--texto-2)">${esc(p.cliente.telefone)}</small></td>
        <td>${esc(p.frete_nome || '')}</td><td class="num">${brl(p.total)}${p.cupom ? `<br><small style="color:var(--verde)">${esc(p.cupom)}</small>` : ''}</td><td><span class="st st-${p.status}">${STATUS[p.status] || p.status}</span></td>
        <td>${p.bling_pedido_id ? `<span class="chip chip-ok">nº ${esc(p.bling_numero || p.bling_pedido_id)}</span>` : p.bling_erro ? '<span class="chip chip-b">erro</span>' : '—'}</td>
        <td><button class="btn btn-pequeno" data-ver="${p.id}">Abrir</button></td></tr>`).join('') : '<tr><td colspan="8" class="carregando">Nenhum pedido ainda.</td></tr>';
  }
  function verPedido(id) {
    const p = pedidos.find((x) => x.id === id); if (!p) return;
    const end = p.endereco ? `${esc(p.endereco.rua)}, ${esc(p.endereco.numero)} ${esc(p.endereco.complemento || '')}<br>${esc(p.endereco.bairro)} · ${esc(p.endereco.cidade)}/${esc(p.endereco.uf)} · CEP ${esc(p.endereco.cep)}` : 'Retirada na loja';
    const whats = `https://wa.me/55${String(p.cliente.telefone).replace(/^55/, '')}?text=${encodeURIComponent(`Olá, ${p.cliente.nome.split(' ')[0]}! Aqui é da Mio Peça, sobre o seu pedido ${p.codigo}.`)}`;
    $('#dlg-titulo').textContent = `Pedido ${p.codigo}`;
    $('#dlg-corpo').innerHTML = `
      <p><b>${esc(p.cliente.nome)}</b> · CPF ${esc(p.cliente.cpf)}<br>${esc(p.cliente.email)} · <a href="${whats}" target="_blank" rel="noopener">${esc(p.cliente.telefone)}</a></p>
      <p><b>Entrega:</b> ${esc(p.frete_nome || '')}<br>${end}</p>
      <table class="tabela" style="margin:10px 0">${p.itens.map((i) => `<tr><td>${i.qtd}×</td><td>${esc(i.nome)}<br><small style="color:var(--texto-2)">${esc(i.codigo)}</small></td><td class="num">${brl(i.preco * i.qtd)}</td></tr>`).join('')}
        ${p.desconto > 0 ? `<tr><td></td><td>Cupom ${esc(p.cupom)}</td><td class="num" style="color:var(--verde)">− ${brl(p.desconto)}</td></tr>` : ''}
        <tr><td></td><td>Frete${p.desconto_frete > 0 ? ` <small style="color:var(--verde)">(grátis com ${esc(p.cupom)}, era ${brl(p.desconto_frete)})</small>` : ''}</td><td class="num">${brl(p.frete)}</td></tr><tr><td></td><td><b>Total</b></td><td class="num"><b>${brl(p.total)}</b></td></tr></table>
      <p><b>Mercado Pago:</b> ${p.mp_pagamento ? `pagamento ${esc(p.mp_pagamento)} (${esc(p.mp_status)})` : p.mp_preferencia ? 'link gerado, sem pagamento ainda' : 'sem link (pagamento a combinar)'}</p>
      ${p.bling_erro ? `<div class="aviso aviso-erro">Erro ao enviar ao Bling: ${esc(p.bling_erro)}</div>` : ''}
      <div class="campos" style="margin-top:10px">
        <div class="campo m3"><label for="d-st">Status</label><select id="d-st">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === p.status ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="campo"><label for="d-obs">Observação interna</label><textarea id="d-obs" rows="2">${esc(p.obs_interna || '')}</textarea></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
        <button class="btn btn-primario btn-pequeno" id="d-salvar">Salvar</button>
        ${p.mp_preferencia ? '<button class="btn btn-pequeno" id="d-conferir">Conferir pagamento</button>' : ''}
        ${p.status === 'pago' && !p.bling_pedido_id ? '<button class="btn btn-comprar btn-pequeno" id="d-bling">Enviar ao Bling</button>' : ''}
      </div>
      ${p.status === 'pago' && !p.bling_pedido_id ? '<p style="font-size:12.5px;color:var(--texto-2)">“Enviar ao Bling” cria o pedido de venda na conta da Mio (com o cliente cadastrado pelo CPF). A nota fiscal continua sendo emitida por você no Bling.</p>' : ''}`;
    $('#d-salvar').onclick = async () => {
      if ($('#d-st').value === 'pago' && p.status !== 'pago' && !confirm('Marcar como pago manualmente? Use só se o pagamento foi confirmado fora do Mercado Pago.')) return;
      try { await api(`/api/admin/pedidos/${p.id}`, { method: 'PATCH', body: { status: $('#d-st').value, obs_interna: $('#d-obs').value } }); toast('Pedido salvo'); $('#dlg').close(); carregarPedidos(); } catch (e) { toast(e.message, true); }
    };
    if ($('#d-conferir')) $('#d-conferir').onclick = async () => {
      try { const r = await api(`/api/admin/pedidos/${p.id}/conferir-pagamento`, { method: 'POST' }); toast(r.encontrado ? `Pagamento: ${r.status}` : 'Nenhum pagamento encontrado'); $('#dlg').close(); carregarPedidos(); } catch (e) { toast(e.message, true); }
    };
    if ($('#d-bling')) $('#d-bling').onclick = async (ev) => {
      if (!confirm(`Criar o pedido de venda ${p.codigo} (${brl(p.total)}) no Bling da Mio?`)) return;
      ev.target.disabled = true; ev.target.textContent = 'Enviando…';
      try { await api(`/api/admin/pedidos/${p.id}/bling`, { method: 'POST' }); toast('Pedido criado no Bling'); $('#dlg').close(); carregarPedidos(); } catch (e) { toast(e.message, true); ev.target.disabled = false; ev.target.textContent = 'Enviar ao Bling'; }
    };
    $('#dlg').showModal();
  }


  // ---------------- Cupons ----------------
  const SIT = { valendo: ['chip-ok', 'Valendo'], agendado: ['chip-ag', 'Agendado'], expirado: ['chip-b', 'Expirado'], esgotado: ['chip-a', 'Esgotado'], pausado: ['chip-p', 'Pausado'] };
  const dataCurta = (d) => (d ? d.split('-').reverse().join('/') : '');
  const hojeSP = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  let cupons = [];
  function formCupom(c = {}) {
    const tipo = c.tipo || 'percentual';
    return `
      <div class="cp-form">
        <div class="campo"><label for="cp-codigo">Código</label><input id="cp-codigo" value="${esc(c.codigo || '')}" maxlength="30" placeholder="NATAL10" style="text-transform:uppercase" ${c.pedidos ? 'disabled title="Já usado em pedidos"' : ''}></div>
        <div class="campo"><label for="cp-tipo">Tipo</label><select id="cp-tipo">
          <option value="percentual" ${tipo === 'percentual' ? 'selected' : ''}>% nos produtos</option>
          <option value="valor" ${tipo === 'valor' ? 'selected' : ''}>R$ nos produtos</option>
          <option value="frete_gratis" ${tipo === 'frete_gratis' ? 'selected' : ''}>Frete grátis</option></select></div>
        <div class="campo" id="cp-valor-c"><label for="cp-valor" id="cp-valor-l">${tipo === 'valor' ? 'Desconto (R$)' : 'Desconto (%)'}</label><input id="cp-valor" inputmode="decimal" value="${c.valor ? String(c.valor).replace('.', ',') : ''}" placeholder="${tipo === 'valor' ? '20,00' : '10'}"></div>
        <div class="campo"><label for="cp-inicio">Começa em</label><input id="cp-inicio" type="date" value="${esc(c.inicio || '')}"></div>
        <div class="campo"><label for="cp-expira">Expira em (vale até o fim do dia)</label><input id="cp-expira" type="date" value="${esc(c.expira || '')}"></div>
        <div class="campo"><label for="cp-minimo">Pedido mínimo em produtos (R$)</label><input id="cp-minimo" inputmode="decimal" value="${c.minimo ? String(c.minimo).replace('.', ',') : ''}" placeholder="sem mínimo"></div>
        <div class="campo"><label for="cp-limite">Limite de usos no total</label><input id="cp-limite" type="number" min="1" value="${c.limite_usos || ''}" placeholder="sem limite"></div>
        <div class="campo"><label class="cp-check"><input type="checkbox" id="cp-cpf" ${c.um_por_cpf ? 'checked' : ''}> Uma vez por CPF</label></div>
        <div class="campo"><label class="cp-check"><input type="checkbox" id="cp-ativo" ${c.ativo === 0 ? '' : 'checked'}> Ativo</label></div>
        <div class="campo l6"><label for="cp-desc">Texto para o cliente (opcional)</label><input id="cp-desc" maxlength="140" value="${esc(c.descricao || '')}" placeholder="Se vazio, mostramos a regra, ex.: 10% de desconto nos produtos"></div>
      </div>`;
  }
  function ligarForm(raiz) {
    const tipo = $('#cp-tipo', raiz), valorC = $('#cp-valor-c', raiz);
    const ajustar = () => { valorC.style.visibility = tipo.value === 'frete_gratis' ? 'hidden' : ''; $('#cp-valor-l', raiz).textContent = tipo.value === 'valor' ? 'Desconto (R$)' : 'Desconto (%)'; };
    tipo.addEventListener('change', ajustar); ajustar();
  }
  const lerForm = (raiz) => ({
    codigo: $('#cp-codigo', raiz).disabled ? undefined : $('#cp-codigo', raiz).value, tipo: $('#cp-tipo', raiz).value, valor: $('#cp-valor', raiz).value || 0,
    inicio: $('#cp-inicio', raiz).value || null, expira: $('#cp-expira', raiz).value || null, minimo: $('#cp-minimo', raiz).value || 0,
    limite_usos: $('#cp-limite', raiz).value || null, um_por_cpf: $('#cp-cpf', raiz).checked, ativo: $('#cp-ativo', raiz).checked, descricao: $('#cp-desc', raiz).value,
  });
  async function renderCupons() {
    const el = $('[data-painel=cupons]');
    el.innerHTML = `
      <div class="painel-box" style="margin-top:16px">
        <h2>Novo cupom</h2>
        <form id="cp-novo">${formCupom()}
          <div id="cp-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div>
          <button class="btn btn-primario" style="margin-top:14px">Criar cupom</button></form>
      </div>
      <div class="tab-wrap"><table class="tabela"><thead><tr><th>Código</th><th>Desconto</th><th>Validade</th><th class="num">Usos</th><th class="num">Vendido com o cupom</th><th>Situação</th><th>Ativo</th><th></th></tr></thead><tbody id="cp-corpo"></tbody></table></div>
      <p style="font-size:13px;color:var(--texto-2)">Um uso conta quando o pedido é pago (ou fica reservado por 48 h enquanto aguarda o pagamento). Cupom já usado não pode ser excluído: pause para tirar do ar.
        Para divulgar, use o link do cupom: ele já aplica o desconto no carrinho.</p>`;
    const novo = $('#cp-novo'); ligarForm(novo);
    $('#cp-expira', novo).min = hojeSP();
    novo.addEventListener('submit', async (e) => {
      e.preventDefault(); $('#cp-erro').hidden = true;
      try { const c = await api('/api/admin/cupons', { method: 'POST', body: lerForm(novo) }); toast(`Cupom ${c.codigo} criado`); renderCupons(); }
      catch (err) { $('#cp-erro').textContent = err.message; $('#cp-erro').hidden = false; }
    });
    $('#cp-corpo').addEventListener('change', async (e) => {
      if (!e.target.matches('[data-ativo]')) return;
      try { await api(`/api/admin/cupons/${e.target.dataset.ativo}`, { method: 'PATCH', body: { ativo: e.target.checked } }); toast(e.target.checked ? 'Cupom ativado' : 'Cupom pausado'); carregarCupons(); }
      catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
    });
    $('#cp-corpo').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-acao]'); if (!b) return;
      const c = cupons.find((x) => x.id === Number(b.dataset.id)); if (!c) return;
      if (b.dataset.acao === 'editar') editarCupom(c);
      if (b.dataset.acao === 'link') {
        const link = `${location.origin}/?cupom=${encodeURIComponent(c.codigo)}`;
        try { await navigator.clipboard.writeText(link); toast('Link copiado'); } catch { prompt('Copie o link do cupom:', link); }
      }
      if (b.dataset.acao === 'excluir') {
        if (!confirm(`Excluir o cupom ${c.codigo}? Isso não pode ser desfeito.`)) return;
        try { await api(`/api/admin/cupons/${c.id}`, { method: 'DELETE' }); toast('Cupom excluído'); carregarCupons(); } catch (err) { toast(err.message, true); }
      }
    });
    carregarCupons();
  }
  async function carregarCupons() {
    cupons = await api('/api/admin/cupons');
    $('#cp-corpo').innerHTML = cupons.length ? cupons.map((c) => {
      const [cls, rot] = SIT[c.situacao] || SIT.pausado;
      const validade = c.inicio || c.expira ? `${c.inicio ? `de ${dataCurta(c.inicio)} ` : ''}${c.expira ? `até ${dataCurta(c.expira)}` : 'sem fim'}` : 'Sem data de expiração';
      return `<tr>
        <td><span class="cp-cod">${esc(c.codigo)}</span>${c.descricao ? `<br><small style="color:var(--texto-2)">${esc(c.descricao)}</small>` : ''}</td>
        <td>${esc(c.regra)}${c.um_por_cpf ? '<br><small style="color:var(--texto-2)">uma vez por CPF</small>' : ''}</td>
        <td>${validade}</td>
        <td class="num">${c.usos}${c.limite_usos ? ` / ${c.limite_usos}` : ''}${c.reservados ? `<br><small style="color:var(--texto-2)">+${c.reservados} aguardando</small>` : ''}</td>
        <td class="num">${brl(c.vendas)}${c.descontos ? `<br><small style="color:var(--texto-2)">desconto ${brl(c.descontos)}</small>` : ''}</td>
        <td><span class="chip ${cls}">${rot}</span></td>
        <td><label class="interruptor"><input type="checkbox" data-ativo="${c.id}" ${c.ativo ? 'checked' : ''} aria-label="Ativo"><span></span></label></td>
        <td><div class="cp-acoes"><button class="btn btn-pequeno" data-acao="editar" data-id="${c.id}">Editar</button><button class="btn btn-pequeno" data-acao="link" data-id="${c.id}">Copiar link</button>${c.pedidos ? '' : `<button class="btn btn-pequeno" data-acao="excluir" data-id="${c.id}">Excluir</button>`}</div></td>
      </tr>`;
    }).join('') : '<tr><td colspan="8" class="carregando">Nenhum cupom ainda. Crie o primeiro acima.</td></tr>';
  }
  function editarCupom(c) {
    $('#dlg-titulo').textContent = `Editar cupom ${c.codigo}`;
    $('#dlg-corpo').innerHTML = `${formCupom(c)}<div id="cp-e-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div><button class="btn btn-primario btn-pequeno" id="cp-salvar" style="margin-top:14px">Salvar</button>`;
    const raiz = $('#dlg-corpo'); ligarForm(raiz);
    $('#cp-salvar').onclick = async () => {
      try { await api(`/api/admin/cupons/${c.id}`, { method: 'PATCH', body: lerForm(raiz) }); toast('Cupom salvo'); $('#dlg').close(); carregarCupons(); }
      catch (err) { $('#cp-e-erro').textContent = err.message; $('#cp-e-erro').hidden = false; }
    };
    $('#dlg').showModal();
  }


  // ---------------- Usuários ----------------
  let usuarios = [];
  const gerarSenha = () => { const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'; const r = crypto.getRandomValues(new Uint32Array(12)); return Array.from(r, (n) => a[n % a.length]).join(''); };
  function formUsuario(u = {}) {
    const areas = eu.areas, nomes = eu.nomes_areas, perms = u.permissoes || ['pedidos'];
    return `
      <div class="campos">
        <div class="campo m3"><label for="us-nome">Nome</label><input id="us-nome" value="${esc(u.nome || '')}" maxlength="80" autocomplete="off"></div>
        <div class="campo m3"><label for="us-login">Usuário (para entrar)</label><input id="us-login" value="${esc(u.login || '')}" maxlength="30" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="ex.: raquel"></div>
        <div class="campo m3"><label for="us-email">E-mail (opcional, só para contato)</label><input id="us-email" type="email" value="${esc(u.email || '')}" autocomplete="off"></div>
        <div class="campo m3"><label for="us-senha">${u.id ? 'Nova senha (deixe em branco para manter)' : 'Senha inicial (mínimo 8 caracteres)'}</label>
          <div class="us-senha"><input id="us-senha" type="text" autocomplete="new-password" spellcheck="false" placeholder="${u.id ? 'manter a atual' : ''}"><button type="button" class="btn btn-pequeno" id="us-gerar">Gerar</button></div></div>
        <div class="campo m3"><label for="us-papel">Perfil</label><select id="us-papel">
          <option value="equipe" ${u.papel !== 'admin' ? 'selected' : ''}>Equipe: só as áreas marcadas</option>
          <option value="admin" ${u.papel === 'admin' ? 'selected' : ''}>Administrador: tudo, inclusive usuários</option></select></div>
        <div class="campo" id="us-areas-c"><label>Áreas que pode acessar</label><div class="us-areas">${areas.map((a) => `<label><input type="checkbox" value="${a}" ${perms.includes(a) ? 'checked' : ''}> ${esc(nomes[a])}</label>`).join('')}</div></div>
      </div>`;
  }
  function ligarUsuario(raiz) {
    const papel = $('#us-papel', raiz), c = $('#us-areas-c', raiz);
    const ajustar = () => { c.hidden = papel.value === 'admin'; };
    papel.onchange = ajustar; ajustar();
    $('#us-gerar', raiz).onclick = () => { $('#us-senha', raiz).value = gerarSenha(); };
    const nome = $('#us-nome', raiz), login = $('#us-login', raiz);
    let mexeu = !!login.value;
    login.addEventListener('input', () => { mexeu = true; login.value = login.value.toLowerCase().replace(/\s+/g, '.'); });
    nome.addEventListener('input', () => { if (!mexeu) login.value = nome.value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.').replace(/[^a-z0-9._-]/g, '').slice(0, 30); });
  }
  const lerFormUsuario = (raiz) => ({
    nome: $('#us-nome', raiz).value, login: $('#us-login', raiz).value, email: $('#us-email', raiz).value, senha: $('#us-senha', raiz).value,
    papel: $('#us-papel', raiz).value, permissoes: [...raiz.querySelectorAll('#us-areas-c input:checked')].map((x) => x.value),
  });
  async function renderUsuarios() {
    const el = $('[data-painel=usuarios]');
    el.innerHTML = `
      <div class="painel-box" style="margin-top:16px">
        <h2>Novo usuário</h2>
        <form id="us-novo" autocomplete="off">${formUsuario()}
          <div id="us-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div>
          <button class="btn btn-primario" style="margin-top:14px">Criar usuário</button></form>
        <p style="font-size:13px;color:var(--texto-2);margin:12px 0 0">Passe o usuário e a senha inicial para a pessoa por um canal privado. Ela pode trocar a senha depois, clicando no próprio nome no topo do painel.</p>
      </div>
      <div class="tab-wrap"><table class="tabela"><thead><tr><th>Nome</th><th>Usuário</th><th>Perfil e acesso</th><th>Último acesso</th><th>Ativo</th><th></th></tr></thead><tbody id="us-corpo"></tbody></table></div>
      ${eu.id === 0 ? '<p class="aviso aviso-info" style="margin-top:12px">Você entrou com o acesso principal (senha do servidor). Crie um usuário administrador para você e passe a entrar com ele. O acesso principal fica para emergências.</p>' : ''}`;
    const f = $('#us-novo'); ligarUsuario(f);
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); $('#us-erro').hidden = true;
      const dados = lerFormUsuario(f);
      try { const u = await api('/api/admin/usuarios', { method: 'POST', body: dados }); toast(`Usuário ${u.nome} criado`); mostrarCredencial(u, dados.senha); renderUsuarios(); }
      catch (err) { $('#us-erro').textContent = err.message; $('#us-erro').hidden = false; }
    });
    $('#us-corpo').addEventListener('change', async (e) => {
      if (!e.target.matches('[data-ativo]')) return;
      try { await api(`/api/admin/usuarios/${e.target.dataset.ativo}`, { method: 'PATCH', body: { ativo: e.target.checked } }); toast(e.target.checked ? 'Usuário ativado' : 'Usuário desativado'); carregarUsuarios(); }
      catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
    });
    $('#us-corpo').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-acao]'); if (!b) return;
      const u = usuarios.find((x) => x.id === Number(b.dataset.id)); if (!u) return;
      if (b.dataset.acao === 'editar') editarUsuario(u);
      if (b.dataset.acao === 'excluir') {
        if (!confirm(`Excluir o usuário ${u.nome}? Isso não pode ser desfeito. Para só bloquear o acesso, desligue "Ativo".`)) return;
        try { await api(`/api/admin/usuarios/${u.id}`, { method: 'DELETE' }); toast('Usuário excluído'); carregarUsuarios(); } catch (err) { toast(err.message, true); }
      }
    });
    carregarUsuarios();
  }
  function mostrarCredencial(u, senha) {
    $('#dlg-titulo').textContent = 'Acesso criado';
    $('#dlg-corpo').innerHTML = `<p>Envie para <b>${esc(u.nome)}</b> por um canal privado:</p>
      <pre style="background:var(--gelo);padding:12px;border-radius:8px;white-space:pre-wrap">Painel: ${esc(location.origin)}/painel.html\nUsuário: ${esc(u.login)}\nSenha: ${esc(senha)}</pre>
      <p style="font-size:13px;color:var(--texto-2)">Esta senha não aparece de novo. Se perder, defina outra em "Editar".</p>
      <button class="btn btn-pequeno" id="cred-copiar">Copiar</button>`;
    $('#cred-copiar').onclick = async () => { try { await navigator.clipboard.writeText($('#dlg-corpo pre').textContent); toast('Copiado'); } catch { toast('Selecione o texto e copie', true); } };
    $('#dlg').showModal();
  }
  async function carregarUsuarios() {
    usuarios = await api('/api/admin/usuarios');
    const nomes = eu.nomes_areas;
    $('#us-corpo').innerHTML = usuarios.length ? usuarios.map((u) => `<tr>
      <td><b>${esc(u.nome)}</b>${u.id === eu.id ? ' <span class="chip chip-ok">você</span>' : ''}</td>
      <td><b>${esc(u.login)}</b>${u.email ? `<br><small style="color:var(--texto-2)">${esc(u.email)}</small>` : ''}</td>
      <td>${u.papel === 'admin' ? '<span class="chip chip-ok">Administrador</span>' : `<span class="chip chip-p">Equipe</span> ${u.permissoes.length ? u.permissoes.map((a) => esc(nomes[a])).join(', ') : '<span style="color:var(--erro)">nenhuma área</span>'}`}</td>
      <td>${u.ultimo_acesso ? data(u.ultimo_acesso) : '<span style="color:var(--texto-2)">nunca entrou</span>'}</td>
      <td><label class="interruptor"><input type="checkbox" data-ativo="${u.id}" ${u.ativo ? 'checked' : ''} ${u.id === eu.id ? 'disabled' : ''} aria-label="Ativo"><span></span></label></td>
      <td><div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn btn-pequeno" data-acao="editar" data-id="${u.id}">Editar</button>${u.id === eu.id ? '' : `<button class="btn btn-pequeno" data-acao="excluir" data-id="${u.id}">Excluir</button>`}</div></td></tr>`).join('')
      : '<tr><td colspan="6" class="carregando">Nenhum usuário ainda. Crie o primeiro acima.</td></tr>';
  }
  function editarUsuario(u) {
    $('#dlg-titulo').textContent = `Editar ${u.nome}`;
    $('#dlg-corpo').innerHTML = `${formUsuario(u)}<div id="us-e-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div>
      <p style="font-size:13px;color:var(--texto-2)">Mudar a senha ou o acesso encerra as sessões abertas dessa pessoa.</p>
      <button class="btn btn-primario btn-pequeno" id="us-salvar">Salvar</button>`;
    const raiz = $('#dlg-corpo'); ligarUsuario(raiz);
    if (u.id === eu.id) $('#us-papel', raiz).disabled = true;
    $('#us-salvar').onclick = async () => {
      const dados = lerFormUsuario(raiz);
      if (!dados.senha) delete dados.senha;
      if (u.id === eu.id) delete dados.papel;
      try { await api(`/api/admin/usuarios/${u.id}`, { method: 'PATCH', body: dados }); toast('Usuário salvo'); $('#dlg').close(); if (dados.senha) mostrarCredencial({ ...u, ...dados }, dados.senha); carregarUsuarios(); }
      catch (err) { $('#us-e-erro').textContent = err.message; $('#us-e-erro').hidden = false; }
    };
    $('#dlg').showModal();
  }
  function minhaConta() {
    $('#dlg-titulo').textContent = eu.nome;
    if (eu.id === 0) {
      $('#dlg-corpo').innerHTML = '<p>Você entrou com o acesso principal, que usa a senha do servidor. Para ter login próprio, crie um usuário na aba Usuários.</p>';
      return $('#dlg').showModal();
    }
    $('#dlg-corpo').innerHTML = `<p style="margin-top:0">Usuário <b>${esc(eu.login)}</b> · ${eu.papel === 'admin' ? 'Administrador' : `Equipe (${eu.permissoes.map((a) => esc(eu.nomes_areas[a])).join(', ') || 'sem áreas'})`}</p>
      <form id="ms-form"><div class="campos">
        <input autocomplete="username" value="${esc(eu.login)}" hidden>
        <div class="campo m3"><label for="ms-atual">Senha atual</label><input id="ms-atual" type="password" autocomplete="current-password" required></div>
        <div class="campo m3"><label for="ms-nova">Nova senha (mínimo 8)</label><input id="ms-nova" type="password" autocomplete="new-password" minlength="8" required></div>
      </div><div id="ms-erro" class="aviso aviso-erro" hidden style="margin-top:12px"></div>
      <button class="btn btn-primario btn-pequeno" style="margin-top:12px">Trocar senha</button></form>`;
    $('#ms-form').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('/api/admin/minha-senha', { method: 'POST', body: { atual: $('#ms-atual').value, nova: $('#ms-nova').value } }); toast('Senha trocada'); $('#dlg').close(); }
      catch (err) { $('#ms-erro').textContent = err.message; $('#ms-erro').hidden = false; }
    };
    $('#dlg').showModal();
  }

  async function iniciar() {
    try { eu = await api('/api/admin/me'); status = await api('/api/admin/status'); } catch { return; }
    // Mostra só as abas que o usuário pode abrir.
    document.querySelectorAll('#abas button').forEach((b) => { const a = b.dataset.aba; b.hidden = a === 'geral' ? false : a === 'usuarios' ? eu.papel !== 'admin' : !eu.permissoes.includes(a); });
    $('#eu').textContent = eu.nome; $('#eu').onclick = minhaConta;
    $('#app').hidden = false;
    abrir('geral');
  }
  iniciar();
})();
