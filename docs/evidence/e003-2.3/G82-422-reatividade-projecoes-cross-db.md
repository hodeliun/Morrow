# E003-G82 (#422) — Reatividade de projeções cross-db

A montagem first-party do Polaris Dados agora escuta mudanças da `WorkspaceSession` por um callback interno. A scope de fórmulas registra fingerprints dos bancos consultados, inclusive leituras indisponíveis, e os conjuntos de IDs encontrados em buscas por título, inclusive quando não há candidatos. A montagem compara apenas essas dependências antes de invalidar a projeção. A assinatura e a revisão da DataApi da origem permanecem próprias do banco de origem.

Quando uma dependência muda durante um rascunho, a atualização troca somente o conteúdo de células derivadas existentes na grade, na lista ou na galeria. O controle editável e sua seleção permanecem no mesmo nó; alterações estruturais da projeção continuam para o fluxo vigente de save/cancel. A atualização não grava valores calculados.

## Cenários sintéticos verificados

- Alterar `Amount` no banco `Projects` atualiza `Projected balance` de 42 para 60 na grade de origem e na view vinculada; undo restaura 42. Uma view vinculada em lista também atualiza para 50 e retorna a 42 ao desfazer.
- Com um rascunho de texto ativo na view vinculada, a mudança do alvo atualiza a fórmula sem substituir o textarea, perder foco ou alterar a seleção. O rascunho pode ser salvo.
- Durante alterações somente no alvo, a revisão do snapshot da origem e a notificação da assinatura da DataApi da origem não mudam; a revisão da configuração da view vinculada também permanece igual.
- Renomear a linha alvo faz a relação por título exibir diagnóstico nas duas superfícies; restaurar o título recupera 42. Renomear o banco quebra a fórmula não vinculada pelo nome `Projects`; restaurar o nome recupera o cálculo.
- Uma view sem dependência mantém a tabela montada durante a edição do alvo. Um teste unitário confirma que ID de banco indisponível e busca por título sem candidatos ficam registrados para invalidação posterior.
- Após salvar, fechar e reabrir o cofre sintético, a projeção volta a 42; outra alteração do alvo atualiza a origem e a view para 62.
- O texto persistido da linha de origem contém somente o rascunho de texto salvo, sem resultado calculado; a linha alvo permanece com `Amount: 21` após o undo.

## Provas do executor

- Base: `95e3ae98af7f137f9bd34603c76bb8c8ec69c88f` (`e003/integrated-2.3`).
- `npm.cmd exec -- vitest run src/app/dados/formulaRelationProjection.e003.test.ts src/app/dados/formulaRelationProjectionUi.e003.test.ts`: 15 testes aprovados.
- `npm.cmd run typecheck`: aprovado.
- `npm.cmd exec -- eslint` nos seis arquivos TypeScript alterados: aprovado.
- `git diff --check`: aprovado.

Todos os registros usados nos testes são sintéticos (`MemoryVault`/`happy-dom`).
