# E003-G68 (#389) — Edição assistida de fórmulas

A edição da fórmula fica no painel da coluna de origem. O texto e os vínculos escolhidos são um rascunho até Save; Cancel restaura a definição carregada. `prop("Name")` continua sendo resolvido pelo nome conforme a fórmula oficial. Sugestões de identificadores e tabelas legadas guardam vínculos por ID apenas após a escolha explícita. O editor não acrescenta o marcador Polaris Dados a bancos nativos.

## Cenários verificados

- Coluna marcada: tipo explícito percent, expressão ``thisRow.`Amount Due` / 4``, prévia `25%` e resultado bruto `0.25`.
- Digitação de `thisRow.Am` e aceite por Tab/Enter: a sugestão selecionada completa o nome com espaços, mantém o caret, fecha o menu e grava o vínculo de propriedade por ID no Save.
- Cancel descarta o rascunho. Save mantém a expressão e o vínculo após `flush` e reabertura do `MemoryVault`.
- Banco nativo sem marcador: saída fica em Auto; sugestão dentro de `prop("...")` é apenas o nome e não grava binding nem `formulaResultType`.
- Duas colunas `Amount Due` no contexto pós-ponto exibem rótulos com IDs distintos; aceitar cada sugestão cria o vínculo correspondente.
- Salvar uma fórmula mantém byte a byte a linha histórica com relação escalar `Person: Robin`. Um rename pendente de coluna seguido de nota externa é preservado; se a gravação parcial já atualizou o YAML do banco e uma fórmula muda antes do retry, as linhas ainda são gravadas com a coluna renomeada.
- Erro de avaliação aparece no alerta de prévia e não impede Save por si só. Uma edição externa da fórmula conserva o rascunho local, informa conflito e desativa Save.
- Ctrl/Meta+Enter em estado limpo não altera o banco. Após aceitar uma sugestão por Tab, o segundo Tab não é interceptado pelo menu.
- A entrada respeita o limite do parser de 2.000 unidades UTF-16.

## Provas do executor

- `npm.cmd exec -- vitest run src/storage/vault.test.ts src/app/components/database/FormulaEditor.e003.test.ts src/app/dados/scalarFormulas.e003.test.ts src/core/legacyScalarFormulas.e003.test.ts src/core/formulaBindings.e003.test.ts` — cinco arquivos e 43 testes aprovados.
- `npm.cmd run typecheck` — aprovado.
- `npm.cmd exec -- eslint --` nos cinco arquivos TypeScript alterados — aprovado.
- `git diff --check` — aprovado.
- A UI foi montada em `happy-dom` com `MemoryVault`. Esta evidência não substitui a inspeção no navegador real.
- O `textarea` de fórmula usa `display: block` para remover o espaço de baseline do inline-block e alinhar o campo ao overlay.
- Limite: o fluxo em páginas criptografadas não foi exercitado; a gravação continua usando o comando oficial `database.set` e suas guardas, sem comprovação específica de um caso criptografado nesta entrega.

## Roteiro de navegador real — pendente

No Chrome isolado com zoom de página em 125%, abrir o painel de uma coluna fórmula e conferir alinhamento do texto, caret, quebra de linha, rolagem e tokens coloridos sobre o campo. Digitar `thisRow.Am`, aceitar com Tab, confirmar que o caret continua no campo e que o Tab seguinte move o foco. Comparar preview e célula para resultado percent `0.25` (exibição `25%`) sem alterar o valor bruto; salvar, reabrir e confirmar expressão portátil e vínculo. Repetir em banco nativo sem marcador para conferir Auto, sugestão oficial por nome e ausência de metadado tipado. Registrar a captura e o recibo do navegador após a validação.

O roteiro aguarda a validação do principal no Chrome a 125%; não há aprovação de navegador real registrada neste snapshot.
