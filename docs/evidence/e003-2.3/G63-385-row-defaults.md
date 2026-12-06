# E003-G63 (#385) — Defaults de linha literal e calculado

- **Contrato:** PAR-020, folha #385 de #198, especificação #354.
- **Base:** `e003/integrated-2.3` em `c119293af8b475f6d3369d5904600d8305a62aa8`.
- **Escopo:** modo manual/default, valor literal ou fórmula avaliada uma vez ao criar a linha. Sequências ficam em #390.

## Cenário sintético reproduzível

`src/app/components/database/rowDefaults.e003.test.ts` monta `DatabaseView` em `happy-dom` com `MemoryVault` e `WorkspaceSession`:

1. Abra as configurações da coluna `Label`, escolha Default e informe o literal `From settings`.
2. Abra `Score`, escolha Default → Formula e grave `40 + 2`.
3. Abra `Active`, escolha Default e selecione `Unchecked`. O campo inicialmente mostra “Empty”, então ausência e `false` são distintas.
4. Crie a linha pelo botão `New` da grade. O teste confirma `Label = From settings`, `Score = 42` e `Active = false`.

`src/core/commands.test.ts` prova precedência para `0`, `false`, `''`, `null` e `[]`; avalia `thisRow`, vínculos estáveis, dependências e `now` da criação; e recusa contexto externo/rollup sem linha parcial. `src/storage/rowDefaults.e003.test.ts` grava e reabre um banco sintético, confirma defaults literais e `thisRow.Score + 1`, mantém valores explícitos, desfaz/restaura o mesmo ID, e comprova que remover/alterar defaults não reexecuta fórmulas nem regrava arquivos das linhas. Inclui conflito de revisão da base e Undo antigo após troca de sessão. Campos futuros `defaultSequence`/`sequenceNext` seguem bloqueados como formato não suportado e não são interpretados.

`src/mcp/mcp.test.ts` também cobre a rota direta já existente: `McpVaultManager.createPage` passa pelo reducer compartilhado, cria a linha com default e grava o valor. Essa rota continua fora da fila de `WorkspaceSession`.

## Verificações do executor

- Os resultados abaixo registram a candidata anterior ao NO-GO na cadeia transitiva; a revalidação após a correção está na seção seguinte.
- `npm.cmd test -- src/app/components/database/rowDefaults.e003.test.ts src/app/components/database/FormulaEditor.e003.test.ts src/core/commands.test.ts src/core/vault/compatibility.test.ts src/core/vault/scalarFormulaRoundTrip.e003.test.ts src/core/vault/frontmatter.test.ts src/storage/rowDefaults.e003.test.ts src/storage/compatibility.e003.test.ts src/storage/vault.test.ts src/mcp/mcp.test.ts` — **10 arquivos, 88 testes aprovados**.
- `npm.cmd run typecheck -- --pretty false` — **aprovado**.
- `npm.cmd run lint -- --no-warn-ignored` — **aprovado**.
- `git diff --check` — **aprovado** (avisos de conversão LF/CRLF do Git em arquivos Windows).
- O `HEAD` `4212a574d173875a3a59fbf9eed927b16d7d5197` permaneceu como base sem commit novo; a correção incremental está só no worktree.

## Correção pós-revisão — dependências transitivas

A revisão de `4212a574d173875a3a59fbf9eed927b16d7d5197` encontrou que a ordem do schema podia deixar um default dependente de coluna fórmula com blank. A travessia agora segue vínculos locais por colunas fórmula contínuas e materializa defaults transitivos primeiro, usando IDs e um único conjunto ativo para detectar ciclos mistos. A fórmula contínua não é calculada por uma segunda engine: o valor final segue o avaliador oficial do campo quando o default o consome. O preflight recusa rollups mesmo em ramos não executados e referências dinâmicas locais, sem linha parcial.

`src/core/commands.test.ts` cobre as ordens `[Derived, Middle, Basis]` e `[Basis, Middle, Derived]` com Basis calculado `40 + 2`, esperando 42/85; ciclo misto; rollup oculto em `If`; referência `prop(concat(...))`; e uma fórmula oficial `join()` com três argumentos sem troca de dialeto. O formulário preserva blanks tocados apenas para colunas opt-in (`fillMode: default`), mantendo vazios manuais omitidos; os testes de formato numérico limitam a consulta ao seu radiogroup.

Verificação incremental: `npm.cmd test -- src/core/commands.test.ts src/app/components/database/views.test.ts src/storage/rowDefaults.e003.test.ts src/app/dados/numberCurrencyPercentScale.e003.test.ts` — **4 arquivos, 37 testes aprovados**; ESLint nos cinco arquivos alterados — **aprovado**; `npm.cmd run typecheck` e `git diff --check` — **aprovados**. O SHA da árvore e o pathset literal desta candidata serão enviados no handoff de freeze.

## Limites

- A UI oferece defaults literais/fórmula para texto, rich text, URL, e-mail, telefone, número, checkbox, data, data/hora e opções. Relação, arquivo e imagem ficam fora da configuração desta folha; relação inversa é recusada pela criação atômica. Duração e modo calculado contínuo não são expostos aqui.
- Fórmulas de default usam o snapshot local da criação. Contexto externo indisponível, rollup ou retorno incompatível falha com diagnóstico e não cria a linha. `mcp/vault.ts:createPage` materializa defaults pelo reducer e foi coberto no teste; como a rota grava diretamente fora de `WorkspaceSession`, o fence de revisão e o Undo da UI não se aplicam a ela nesta folha.
- Converter ou excluir uma coluna que tenha dependências em `defaultFormulaBindings` ainda não preserva esses metadados nem inclui esse vínculo no alerta de dependência. Faça essas mudanças somente sabendo que o default correspondente pode deixar de funcionar; revisão posterior pode ampliar essa proteção.
- A prova de interface usa `happy-dom` e vault em memória. WebView2/WebKit e cofre real permanecem fora desta evidência.
