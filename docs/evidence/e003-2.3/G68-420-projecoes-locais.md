# E003-G68 (#420) — Projeções da tabela atual

A origem e a visualização vinculada usam o avaliador compartilhado. As projeções consultam o snapshot integral da tabela atual, com limite de 2.000 linhas. Os filtros de fórmula aceitam checkbox e igualdade exata por texto ou rótulo de opção. Um campo ausente, valor incompatível ou opção ambígua retorna diagnóstico.

## Roteiro sintético

1. Na tabela Calculations, abra Alpha. A soma de todas as linhas é 5. O subtotal filtrado é 2. Na view vinculada de Report, Beta está oculto e os mesmos dois números aparecem.
2. Edite Amount em Beta na tabela original. A soma muda para 9 nas duas superfícies, enquanto o subtotal permanece 2. Marque Included em Beta. O subtotal passa a 9.
3. Desfaça as duas alterações, grave e reabra. Os resultados voltam a 5 e 2. Beta segue oculto na view. O Markdown guarda Amount, Included e as expressões, sem gravar os subtotais.

## Evidências antes da validação independente

- O executor confirmou tipos, lint e 27 testes focados em seis arquivos. A cobertura inclui nomes com espaços, colunas protegidas, vazio, zero, limite, CurrentValue sombreado, caches separados, opções e fórmulas dependentes.
- A prova usa happy-dom e WorkspaceSession com MemoryVault. A projeção local conserva métodos de listas e rollups oficiais. Projeções entre bancos e recálculo transversal permanecem nas #421–422.
