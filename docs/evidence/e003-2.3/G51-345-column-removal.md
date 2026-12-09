# E003-G51 (#345) — Remover coluna preservando blocos

**Base do executor:** `41660212b8fa2c2bfb3dbc47288b91a680079467` (`#449`)

**Data:** 2026-12-07

## Comportamento implementado

- O menu do bloco oferece **Remover coluna** apenas para grupos editáveis de 2 a 7 colunas quando a estrutura resultante cabe no pai.
- Uma coluna com apenas o parágrafo vazio padrão é removida sem confirmação. Nos demais casos, a confirmação mostra uma prévia e o destino do conteúdo.
- A confirmação fecha e perde validade quando a edição fica indisponível, o editor é destruído, ou uma transação altera o documento ou a seleção. A confirmação revalida identidade da coluna e compatibilidade do pai antes de gravar.
- A transação mantém os nós movidos e seus atributos, conserva os tokens originais de largura das colunas restantes e cria um único passo de histórico. Ao dissolver um grupo de duas colunas, grava primeiro os blocos sobreviventes e depois os movidos.
- Metadados de parágrafo sem representação confiável em Markdown bloqueiam a ação. Os textos do menu e da confirmação existem em inglês, espanhol e português.
- Antes de pedir confirmação, a sequência direta de blocos deslocados precisa sobreviver ao codec Markdown no pai e posição exatos do destino, sem perdas ou fusões. O preflight ignora normalizações preexistentes em blocos alheios, como um tamanho de PDF que Markdown não serializa ou um parágrafo vazio final fora do grupo. Listas bullet, numeradas e de tarefas contíguas do mesmo tipo se fundem ao reabrir; o menu veta esses casos no destino, inclusive diante de uma lista adjacente. Um parágrafo vazio alinhado/colorido movido para o fim também é vetado porque o serializador o remove. No recorte verificado, parágrafos, citações, callouts, blocos de código e regras horizontais contíguos preservam suas fronteiras.
- Confirmações fechadas ou substituídas programaticamente revogam callbacks antigos. A aceitação valida que a confirmação ainda é a ativa antes de fechá-la; callbacks obsoletos não alteram o documento nem fecham a confirmação substituta.

## Verificação automatizada local

- `npm.cmd test -- --maxWorkers=1 src/app/editor/columnRemoval.test.ts` — 15 testes passaram; inclui grupos aninhados de duas colunas, grupo de sete, pesos, âncoras, formatação, atributos, round-trip Markdown, veto de colisões do codec no destino e cauda vazia, normalizações preexistentes fora do alvo, confirmação obsoleta, cancelamento, alvo obsoleto, modo somente leitura e undo/redo.
- `npm.cmd run typecheck` — passou.
- `npm.cmd run lint` — passou.
- `git diff --check` — passou.

## Verificação manual

A validação física do fluxo no Chromium integrado da base exata está a cargo da integração do escopo #345.
