# E003-G71 (#454) — Colagem vinculada e edições parciais

Colar um controle nomeado com origem interna comprovada cria uma cópia independente no destino, com ID local e valores atual/default preservados. Conteúdo sem vínculo atual permanece literal. Um editor de bloco sincronizado grava sua seção dentro do documento de origem completo, preservando o conteúdo antes e depois.

## Fixture sintética e cenários

As provas usam `MemoryVault`, `WorkspaceSession`, serialização/parsing DOM do ProseMirror e fixtures locais. Nenhuma área de transferência do sistema ou cofre pessoal foi usada.

- Copiar um controle existente de uma nota e colar entre duas notas da mesma sessão cria um ID distinto, define `pageId` do destino e mantém nome, tipo, valor atual e padrão. A origem permanece intacta.
- Definição e marcador são gravados por `commitPageEditorRevision` numa única operação coordenada. Um Undo remove ambos sem apagar prefixo/sufixo; um Redo restaura o mesmo ID. Uma colagem de dois controles é um único passo de Undo.
- O fixture é salvo, a sessão fecha e o mesmo `MemoryVault` reabre numa sessão nova. Os dados persistidos, controles e marcador são lidos novamente e a nova revisão do editor permanece editável.
- Sem token interno, após mudança da definição de origem, ou com ID coincidente em outra sessão/cofre, o marcador vira rótulo literal. O limite de 100 controles do destino também literaliza a colagem sem adicionar definição.
- A origem do clipboard é um token aleatório com registro em memória, criado apenas por `transformCopied` quando a revisão do editor, marcador e definição de origem estão atuais. O token permanece comprovado após a origem sair da tela: a validação exige a mesma sessão/geração e cofre, registro de página e documento sem troca, assinatura documental e `updatedAt` atuais, marcador/definição intactos, página legível e editável e ausência de fence. Edição, troca de registro, invalidação, sessão nova ou cofre distinto literalizam o marcador. O registro expira em dois minutos e comporta até 64 controles por cópia.
- Colagem interna de controles em parágrafo vazio passa antes do handler estrutural de listas. A lista e os controles são gravados numa única revisão coordenada; sem vínculo válido, o marcador vira literal preservando a estrutura da lista. Reabrir a sessão mantém o clone e sua definição sem estado protegido.
- Substituir o último marcador de um controle definido remove a definição antiga na mesma gravação que configura os novos controles. Undo e Redo restauram/removem os pares marcador/definição em conjunto.
- Blocos sincronizados não são destinos de clone porque não têm a revisão/coordenador de página. Controles colados neles continuam texto literal. O editor parcial recusa remover o último marcador definido ou alterar atributos de controle sem coordenação de metadata; mudanças de prosa continuam editáveis e podem ser desfeitas. O salvamento confirma sessão, rota, página, âncora e slice-base, substitui a âncora no documento-fonte completo e recusa mudanças concorrentes ou conteúdo que a âncora não representa.
- Um replay React após flush e reabertura reproduziu o bloqueio de prosa no marcador Markdown. A comparação agora canonicaliza somente defaults do codec/Node (`controlId`, `label`, `pageId`, `provisional` e token nulo), com o owner resolvido pela página sincronizada; alteração de ID, owner, label ou provisional continua recusada. Prosa salva e Undo preserva prefixo, sufixo e metadata.
- Outra prova navega de fato para outra página no mesmo vault com um rascunho sincronizado pendente; o componente desmontado não grava o texto antigo.
- A prova de seção substitui uma seção com título renomeado e texto colado, preservando os parágrafos anteriores e posteriores. Outra prova recusa um rascunho sobre uma seção já alterada, uma seção de título sem título e a expansão de um bloco-âncora em múltiplos blocos, sem escrita.

## Verificações do executor

- `npx vitest run src/app/editor/namedControlClipboard.e003.test.ts src/app/editor/namedControlPaste.e003.test.ts src/app/editor/namedControlReview.e003.test.ts src/app/editor/namedControlHistory.e003.test.ts src/app/editor/namedControlHistory.review457.test.ts src/app/editor/syncedBlockCommit.e003.test.ts` — 6 arquivos, 57 testes aprovados.
- `npm run typecheck` — aprovado.
- `npx eslint` nos seis arquivos alterados — aprovado.
- `npm run check` — typecheck, lint, 139 arquivos/1.118 testes, build web e build MCP aprovados.
- `git diff --check` — aprovado.

O check completo mostrou avisos dos fixtures YAML `!future` e do script `webview-check.js` sem `type="module"`; não impediram os testes nem os builds.

## Limites e aceite

A verificação é sintética: não inclui janela Chromium/WebView2 ou Tauri, clipboard do sistema nem evidência audiovisual de interação nativa. A cópia funcional entre cofres/sessões, entre execuções do processo, sem token ou acima do limite do registro é recusada por literalização. O formato v1 de clipboard de linhas e a colagem ordinária permanecem sem alteração.

A revisão e validação independentes do candidato devem ocorrer no gate da #454. Este registro é evidência do executor, não parecer de aceite.
