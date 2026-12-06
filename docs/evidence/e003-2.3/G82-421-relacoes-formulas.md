# E003-G82 (#421) — Vínculos e projeções entre bancos

Fórmulas legadas guardam vínculos de banco e coluna por ID e intervalo exato da expressão. O codec preserva vínculos representáveis e protege YAML com alvos de controle, resultado ou ambíguos, ainda não suportados. A projeção sem vínculo reconhece uma relação pelo schema somente quando um membro seguinte é lido; o acesso à relação isolada continua retornando seu valor armazenado. A resolução encontra os títulos gravados dentro do banco alvo da relação e conserva a ordem. Propriedades vinculadas usam o ID mesmo se a coluna for renomeada para `Name`; o pseudo-campo de título continua disponível quando não há coluna homônima. Snapshots são somente leitura, obtidos pela sessão confiável, com proteção para bancos e linhas ilegíveis, criptografados, na lixeira ou canvas e limite de 2.000 linhas.

O leitor de snapshot está em `formulaDatabaseSnapshot.ts`, sem importar `workspace.ts`, e é usado pela grade oficial e pelo provider interno sem ampliar snapshot, assinatura, escrita ou controles do `ProviderDataScope`. Projeções do banco montado continuam atrás da guarda #420. As referências calculadas entre bancos reutilizam o estado do `formulaResult` da avaliação raiz, mantendo o limite de 64 fórmulas legadas e a detecção de ciclo; o contador não é compartilhado entre avaliações raiz. A semântica de rollup nativo permanece igual, e o teste de relações mantém o subtotal 30.

## Cenários verificados

- Relação isolada permanece como lista de títulos; projeção sem binding e projeção com binding retornam 42 na grade de origem e no linked view.
- Index textual `thisRow.Project["Balance"]` projeta a relação sem binding nos dois hosts; `thisRow["Amount"]`, índice numérico e índice numérico em string preservam o acesso comum fora de relações.
- Relações múltiplas projetam em ordem gravada; propriedade calculada do banco relacionado e tabela nomeada com `.Sum()`.
- Binding de coluna continua apontando ao mesmo ID depois que `Balance` é renomeada para `Name`; pseudo-campo de título sem coluna `Name`.
- Relação única vazia continua retornando `null` sem binding; binding explícito a coluna removida agora produz diagnóstico mesmo para o pseudo-campo `Name`.
- Cadeia e projeção de 65 colunas calculadas atingem o limite por avaliação raiz sem depender de ciclo.
- Alvos `control`, `result` e `ambiguous` são protegidos nas guardas de conteúdo e schema; campos futuros no binding continuam rejeitados.
- Snapshot por ID com nomes de schema duplicados, banco/linha protegidos, linha ilegível, banco na lixeira e limite de 2.000 linhas.
- Roundtrip de `formulaBindings`, preservação de frontmatter/comentário na edição do corpo, regressões #420 e rollup nativo #379.

## Provas do executor

- `npm.cmd run typecheck`: aprovado.
- `npm.cmd exec -- eslint` nos arquivos alterados: aprovado.
- Nove arquivos focados: 33 testes aprovados, incluindo os dois probes finais e regressões de projeção, compatibilidade YAML, #420, rollup e índice legado.
- `git diff --check`: aprovado.

O editor que cria vínculos segue em #389; o recálculo depois de alteração em outro banco segue em #422; controles e resultados seguem em #395.
