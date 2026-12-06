# E003-G68 (#382) — Fórmulas escalares na grade integrada

A entrega reaproveita o motor puro do piloto para fórmulas legadas. O avaliador escolhe o dialeto antes de calcular e mantém prop() e rollup() oficiais. Fórmulas dependentes recebem o valor bruto ou o diagnóstico. A grade nativa e a view vinculada apresentam o resultado tipado sem gravá-lo como entrada da linha.

## Roteiro sintético

1. Abra a tabela Calculations e a visualização vinculada em Report.
2. Edite Amount de 1 para 2. Thirds muda de 0.33 para 0.67 nas duas superfícies. Dependent, que multiplica por 3, mostra 2.00 usando o valor bruto.
3. Grave e reabra. A expressão e os metadados de saída permanecem no Markdown da definição. A linha guarda a entrada editada, sem materializar as fórmulas.
4. Confirme checkbox falso, zero, texto vazio e valor ausente. Para o cofre com metadados protegidos, a escrita deve preservar os bytes. O teste também cobre chave futura, tag YAML e colunas duplicadas.

## Provas do executor

- Treze arquivos focados, 62 testes aprovados. Incluem UI sintética em happy-dom, roundtrip no MemoryVault, motor puro, formatação, rollup cruzado e regressões de compatibilidade.
- Typecheck e lint focado aprovados após os ajustes de proteção.
- Os metadados de fórmula são aceitos nos formatos escalares reconhecidos. Saída de data e edição assistida ficam respectivamente nas folhas #353 e #389. Projeções, relações e o catálogo ampliado são cobertos na #388.
- O teste de UI usa interfaces reais montadas em ambiente sintético. A prova nativa do candidato permanece na #416.

## Regressões identificadas na revisão

A tabela vinculada e a origem usam o mesmo avaliador. O teste de rollup oficial soma 70 fórmulas em 70 linhas nas duas superfícies, sem aplicar o limite do motor legado ao cálculo oficial. O teste de recursão confirma que o resultado obtido na profundidade limite não contamina uma referência mais rasa ao mesmo campo.

O executor repetiu os dois arquivos focados após a correção. Os 8 testes passaram, assim como o typecheck e o lint dos arquivos afetados.
