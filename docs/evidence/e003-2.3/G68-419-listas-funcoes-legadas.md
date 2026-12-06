# E003-G68 (#419) — Listas e funções legadas

Esta fatia adiciona listas tipadas temporárias ao avaliador de fórmulas integrado. Os resultados continuam derivados: o modelo persistido `PropValue` não foi ampliado e as células de fórmula não são materializadas no YAML das linhas. Os dependentes legados leem o valor bruto; `prop()` e `rollup()` oficiais continuam escalares.

## Roteiro sintético

1. No banco `Calculations`, `Mixed = List(0, false, null, 1.5)` aparece como `0, false, null, 1.5` na tabela nativa e na view vinculada.
2. `Mapped = FormulaMap(Sequence(thisRow.Amount), CurrentValue * 2)` e `Mapped total = thisRow.Mapped.Sum()`. Com `Amount` em `1`, a grade mostra `2` e `2`. Edite `Amount` para `2`: ambas mostram `2, 4` e `6`, usando a lista numérica bruta.
3. Na fixture `Tasks` de `cellRangeSelection.e003.test.ts`, selecione as células `Mixed` de Alpha e Beta e copie pela tabela nativa e pela view vinculada. Cada clipboard produz duas linhas TSV com `0, false, null, 1.5`.
4. Grave e reabra o cofre sintético. O valor editado `Amount: 2` permanece na linha; `Mixed`, `Mapped` e `Mapped total` continuam apenas como definições no banco.
5. Filtros de listas preservam `null`. Listas com um item `""` e com um item aninhado `[]` continuam não vazias, mesmo quando a apresentação visual é vazia.
6. As fixtures exercitam lista aninhada, `List`, `Sequence`, `FormulaMap`, `ForEach`, `CurrentValue`, `WithName`, `If`, `Switch`, `IfError`, `First`, `Last`, conversões e agregações. Métodos locais aceitam no máximo 2.000 valores, validam números sem coerção e `Count()` conta todos menos `null`. A expansão recursiva é limitada a 10.000 valores; handles de linha/tabela não são devolvidos nem convertidos em texto.

## Provas executadas

- `npx vitest run src/core/legacyLists.e003.test.ts src/core/legacyScalarFormulas.e003.test.ts` — 2 arquivos, 12 testes aprovados.
- `npx vitest run src/app/dados/scalarFormulas.e003.test.ts src/app/dados/linkedViewFilters.test.ts src/app/dados/cellRangeSelection.e003.test.ts` — 3 arquivos, 12 testes aprovados. Inclui edição/reabertura no cofre `MemoryVault`, apresentação nas duas grades, filtro derivado e cópia TSV pelas rotas de seleção reais.
- `npm run typecheck` — aprovado.
- `npx eslint` nos onze arquivos TypeScript alterados — aprovado.

As interfaces foram montadas em `happy-dom`; esta prova é sintética e não representa uma abertura nativa do executável. Base do worktree: `933bebdbdbadcc576509ed85946f247e90ebd55e` (`e003/integrated-2.3`). A revisão final do snapshot congelado e a validação independente ficam pendentes antes de qualquer integração.
