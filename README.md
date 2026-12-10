# mio-bling-mcp

Servidor MCP **multi-loja** para o Bling, para usar como conector personalizado no claude.ai.

| Loja | Endereço MCP | Ferramentas | Trava |
|---|---|---|---|
| Mio Peças | `/mcp/<MCP_SECRET>` (ou `/mcp/<MCP_SECRET>/mio`) | devolução de NF-e | `EXPECTED_CNPJ` |
| Dafera | `/mcp/<MCP_SECRET>/dafera` | catálogo, somente leitura | `DAFERA_EXPECTED_CNPJ` (obrigatório) |

Cada loja tem app OAuth, tokens (`/data/tokens.json` e `/data/tokens-dafera.json`), trava de CNPJ e endereço próprios. **Cada endereço vira um conector separado no claude.ai**, e um conector não enxerga a outra loja. Duas lojas com o mesmo CNPJ esperado fazem o servidor recusar a subir.

- Sem dependências: Node 22, um arquivo (`server.js`).
- MCP via Streamable HTTP (JSON-RPC, respostas JSON).
- OAuth do Bling com JWT e renovação automática; tokens no volume `/data`.
- Trava de CNPJ por loja: se a conta autorizada for de outro CNPJ, a autorização é recusada e as ferramentas bloqueiam.
- Log de auditoria de toda escrita em `/data/auditoria.log`.

## Ferramentas da Dafera (catálogo)

| Ferramenta | O que faz |
|---|---|
| `conta_conectada` | Nome e CNPJ da conta Bling conectada (existe nas duas lojas) |
| `listar_produtos` | Produtos, 100 por página: preço, custo, estoque, formato, imagem |
| `ver_produto` | Detalhe por id ou SKU: custo, pesos, dimensões, GTIN, componentes do kit |
| `checar_higiene` | Custo zerado/ausente, preço zerado, preço abaixo do custo, peso ausente |

Nenhuma delas escreve no Bling.

## Ferramentas da Mio (devolução)

| Ferramenta | O que faz | Escreve? |
|---|---|---|
| `buscar_nota` | Acha a NF-e pelo número ou id e mostra itens, cliente e chave | Não |
| `listar_naturezas_operacao` | Lista as naturezas, para achar a "Devolução de venda" | Não |
| `preparar_devolucao` | `modo=previa`: monta e mostra a devolução sem gravar. `modo=criar`: grava como rascunho | Rascunho |
| `transmitir_nota` | Envia o rascunho à SEFAZ. Exige repetir o número da nota em `confirmacao` | **Sim, irreversível** |
| `lancar_estoque_nota` | Lança a entrada da devolução no estoque | Sim |

Validações de `preparar_devolucao`: a nota original precisa ser de saída e autorizada, ter chave de acesso, e cada item devolvido precisa existir na original com quantidade menor ou igual. Sem `itens`, faz devolução total.

A devolução sai como **entrada (tipo 0), finalidade 4**, com o mesmo cliente, os valores unitários da original, a nota referenciada no cabeçalho e por item (NT 2025.002-RTC). Tributação e CFOP vêm da **natureza de operação** escolhida no Bling.

## Endpoints

| Rota | Uso |
|---|---|
| `POST /mcp/<MCP_SECRET>` | Endpoint MCP (também aceita `Authorization: Bearer <MCP_SECRET>` em `/mcp`) |
| `POST /mcp/<MCP_SECRET>/<loja>` | Endpoint MCP de uma loja (`mio` ou `dafera`) |
| `GET /oauth/start?key=<MCP_SECRET>&loja=<loja>` | Inicia a autorização no Bling da loja (padrão `mio`) |
| `GET /oauth/callback` | Retorno do Bling |
| `GET /health` | Status |

## Deploy na Hostinger (sem SSH)

1. Cria o projeto Docker **`mio-bling-mcp`** com o conteúdo de `deploy/hostinger.yml` (cabe no limite de 8 KB da Hostinger) e as variáveis do `.env.example`. A imagem é construída direto deste repositório, então o VPS precisa conseguir ler o repositório.
2. (Alternativa para Compose 2.23+ sem esse limite: `node scripts/gerar-compose.js` gera `deploy/docker-compose.yml` com o código embutido.)
3. Abre `https://<PUBLIC_HOST>/oauth/start?key=<MCP_SECRET>` e autoriza no Bling da Mio.
4. No claude.ai: Configurações → Conectores → Adicionar conector personalizado → `https://<PUBLIC_HOST>/mcp/<MCP_SECRET>`.

### Ativar a Dafera

1. No Bling da Dafera, app com URL de redirecionamento `https://<PUBLIC_HOST>/oauth/callback`.
2. Na Hostinger, acrescenta `DAFERA_BLING_CLIENT_ID`, `DAFERA_BLING_CLIENT_SECRET` e `DAFERA_EXPECTED_CNPJ` e reimplanta.
3. **Logado no Bling da Dafera** (não no da Mio), abre `https://<PUBLIC_HOST>/oauth/start?key=<MCP_SECRET>&loja=dafera`. Não use o "link de convite" do Bling: o `state` dele não é reconhecido pelo servidor.
4. Confere em `/health` que `lojas.dafera.autorizada` é `true`.
5. No claude.ai, novo conector personalizado "Bling Dafera" → `https://<PUBLIC_HOST>/mcp/<MCP_SECRET>/dafera`.

O projeto usa rede e volumes próprios e ocupa as portas 80 e 443. Não altera nenhum outro projeto do VPS.

## Deploy com o repositório clonado

```bash
cp .env.example .env   # preencher
docker compose up -d --build
```

## Testes

```bash
node --test   # sem rede: o Bling é simulado
```

## Pendências antes de usar em produção

- Validar com a contabilidade a natureza de operação de devolução (CFOP 1.202/2.202, CSOSN do Simples).
- Primeira devolução real: criar o rascunho, conferir no Bling e só então transmitir.
- Devoluções do ML Full que a integração já gera sozinha **não** devem passar por aqui (risco de nota duplicada).
