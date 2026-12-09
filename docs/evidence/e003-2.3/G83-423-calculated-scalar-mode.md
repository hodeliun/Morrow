# E003-G83 (#423) — Modo calculado em colunas escalares

Colunas escalares elegíveis podem alternar entre Manual e Calculada sem mudar o tipo YAML original. No modo calculado, a expressão usa as dependências atuais e aparece na tabela de origem e em views vinculadas; o valor derivado não é gravado na linha. Escritas diretas são recusadas, e o valor manual armazenado continua disponível ao retornar para Manual.

## Fixture sintética e cenários

O fixture vive em `src/app/dados/calculatedScalarMode.e003.test.ts` e usa `MemoryVault` com definições YAML escalares legadas `fillMode: calculated` e `formula`, além de uma view Polaris Dados vinculada. A linha começa com `Source: 3`, valor manual estacionado `Total: 123`, soma estacionada `Total Sum: 900`, soma filtrada estacionada `Filtered Sum: 901`, `Choice: option-b`, diagnósticos estacionados e `Loop: 777`.

- A abertura mantém `type: number` e a expressão YAML, sem migração para `type: formula`.
- `Total` exibe 6 na origem e na view vinculada. Editar a fórmula para `thisRow.Source * 3` atualiza ambas para 9; editar `Source` de 3 para 4 atualiza ambas para 12.
- Na projeção legado, `Calculations.Total.Sum()` e `Calculations.Filter(CurrentValue.Included).Total.Sum()` leem os valores calculados (6/9/12) em vez dos valores estacionados (900/901), na origem e na view.
- O select calculado normaliza um ID ou rótulo único para o ID canônico uma vez no resultado de `formulaResult`; IDs têm precedência quando há colisão de rótulo e origem/view exibem o mesmo rótulo. Select manual com valor bruto `option-b` exibe seu rótulo `option-a` nas duas superfícies sem alterar o valor armazenado. Rich text calculado com erro apresenta o diagnóstico também na preview da view; fórmula cíclica permanece diagnosticada.
- Select calculado com `null` é um vazio válido: não vira erro na origem, não cria detalhes de erro na view e é copiado como célula vazia. Um resultado inválido mantém o mesmo diagnóstico em ambas as superfícies. Os fallbacks `Null Choice: Alpha Choice` e `Invalid Choice: Alpha Choice` permanecem estacionados na linha.
- `Fault` exibe o diagnóstico de divisão por zero na origem e na view.
- Após as edições, a linha persiste `Total: 123`, `Total Sum: 900`, `Filtered Sum: 901`, `Choice: option-b`, `Rich Fault: manual rich`, `Loop: 777` e `Fault: 77`; uma escrita direta em `Total` é recusada. Reabrir o vault mantém esquema, entradas e resultado calculado.
- Alternar Calculada → Manual → Calculada → Manual mostra o resultado derivado ou o valor manual original nos estados correspondentes.
- Os filtros legados numéricos e os filtros em grupo de data (`before`) e select usam o valor calculado e preservam a comparação por ID/rótulo. A busca rápida encontra o resultado calculado e ignora o fallback estacionado.
- O modelo de leitura nativo usa o valor calculado para ordenação, filtro e grupos de select/checkbox. Calendário, Timeline e métricas/linhas mensais do Dashboard também recebem o schema e usam `valueOf`; Timeline não permite arrastar nem preencher data calculada.
- Igualdade de contato calculado com Markdown de contato usa o mesmo parser tipado do valor manual (`[Support](help@example.test)` corresponde a `Support`).
- O binding por ID continua válido após renomear a dependência e reabrir; a tag YAML desconhecida `!future` continua impedindo regravação destrutiva.

## Verificações do executor

- `npm.cmd exec -- vitest run src/core/grouping.test.ts src/app/dados/calculatedScalarMode.e003.test.ts src/app/components/database/views.test.ts` — 3 arquivos, 18 testes aprovados.
- `npm.cmd test` — suíte completa, 118 arquivos e 980 testes aprovados.
- `npm.cmd run typecheck` — `tsc -p tsconfig.json`, aprovado.
- `npm.cmd run lint` — `eslint .`, aprovado.
- `git diff --check` — aprovado.
- Os testes imprimiram avisos YAML esperados para a tag sintética `!future`; os testes passaram e o arquivo de origem não foi regravado.

## Limites e próximo passo

A prova de UI usa React em `happy-dom` e persistência via `MemoryVault`; não houve inspeção em Chrome nem WebView nativa. A projeção agregada legado continua restrita aos tipos de coluna já aceitos pelo adaptador; a cobertura de filtros e busca acrescenta data, select e número sintéticos. A exportação `.ics` permanece fora desta alteração: repro sintética com data calculada `2026-11-03` e valor estacionado `2026-10-20` faz Calendário/Timeline lerem a data calculada, enquanto `exportIcs` ainda lê `row.properties` diretamente; seu contrato de exportação precisa de revisão separada. O revisor e o validador devem verificar independentemente o diff antes do aceite.
