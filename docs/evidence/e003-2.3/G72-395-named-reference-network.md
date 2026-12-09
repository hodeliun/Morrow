# E003-G72 (#395) — Rede de referências nomeadas

Controles nomeados e resultados calculados podem ser escolhidos em outras páginas. A fórmula grava página e ID do objeto; renomear mantém o vínculo e excluir deixa um erro determinístico. A escolha mostra origem e tipo e acrescenta IDs quando nomes repetidos exigem distinção. Duplicar uma página cria IDs próprios e remapeia apenas referências internas; conteúdo original permanece intacto.

## Cenários verificados

- Em `MemoryVault`, o editor de fórmula seleciona `Forecast` da linha Robin em outra tabela. Salvar grava `pageId: row-robin` e `controlId: forecast`; a fórmula retorna `0.5` e conserva o vínculo após fechar e reabrir o vault.
- Uma fórmula de resultado em uma página lê um controle de outra página e outro resultado por IDs. Renomear o controle preserva o cálculo; excluir o controle ou o resultado vinculado produz erro estável.
- O NodeView React de resultado calculado seleciona um controle de outra página, mantém os offsets ao inserir texto antes dele, salva o marcador e continua calculando após fechar e reabrir o vault em memória.
- Dois controles locais chamados `Tally` viram binding ambíguo. O avaliador não seleciona um dos dois. O picker distingue nomes repetidos no mesmo documento pelo ID do objeto e títulos de página repetidos pelo ID da página.
- Dois resultados que formam um ciclo entre páginas retornam erro de ciclo com nome determinado. IDs duplicados de resultado não aparecem no picker; avaliar ou duplicar esse documento retorna erro em vez de escolher um marcador.
- A duplicação em `MemoryVault` clona o controle e dois resultados, remapeando as referências internas ao clone. O teste compara bytes da página original antes e depois, fecha/reabre o vault e confere os IDs nos dois lados.
- Fórmulas oficiais `prop("Nome")` continuam por nome sem bindings automáticos. Seleções existentes de tabelas e propriedades seguem o fluxo explícito por ID.
- Quando tabelas têm o mesmo título, a sugestão de fórmula mostra os IDs e cada opção guarda o `databaseId` escolhido.

## Verificações

- `npm test` — 170 arquivos e 1.383 testes aprovados.
- `npm run typecheck` — aprovado.
- `npx eslint` nos arquivos TypeScript alterados — aprovado.
- `git diff --check` — whitespace.

Os cenários de interface usam `happy-dom` e `MemoryVault`; esta evidência não substitui inspeção em WebView2/Tauri ou navegador real. Fixtures com tags YAML `!future` emitem avisos durante os testes para confirmar conteúdo futuro protegido.

## Correções do pin composto sobre #392

- Assinaturas de dependências nomeadas agora armazenam cada nó de resultado uma vez e representam arestas pelo ID da referência. Um grafo com 12 níveis de `Prev + Prev` fica abaixo de 20 KB; ciclo e IDs repetidos não expandem o DAG recursivamente. O limite é 256 nós e 64 KiB serializados. Ao exceder qualquer limite, a assinatura usa a revisão imutável do workspace inteira; ela nunca trunca uma parte e mantém cache potencialmente antigo.
- A revisão do workspace também compõe assinaturas regulares. Uma nota sintética `Summary` liga `Sum(Inventory.Amount)` pelos IDs da tabela `inventory` e coluna `amount`; uma coluna calculada Dados que referencia esse resultado mostra `42` nas visões de origem e vinculada e atualiza para `52` depois de `Inventory.Amount` mudar de `40` para `50`.
- O binding da coluna reconhece o literal `"Amount"` somente como chave da expressão `__index` produzida por `thisRow["Amount"]`. Um binding na string livre de `1 + "Amount"` continua inválido, assim como um binding em qualquer literal numérico.
- O picker de resultado substitui os bindings que cruzam a seleção antes de recalcular offsets. O cenário com duas tabelas chamadas `Inventory` troca a tabela e a coluna pelos IDs da segunda, mantém `Forecast` adjacente e salva/reabre o marcador. Os esquemas e valores das quatro páginas de tabela continuam iguais antes e depois da gravação.
- Regressão nativa `join`, codec inline, formatos condicionais, DAG/ciclos, reassociação e atualização remota: 8 arquivos focais, 90 testes aprovados, execução serial com máximo de 1 worker.
- `npm run typecheck`, `npm run lint` e `npm run build:web` aprovados para o pin corretivo.

## Orçamento de execução de resultados nomeados

- Resultados concluídos são memoizados somente durante a avaliação raiz. A chave separa página, resultado e fórmula persistida ou rascunho; a pilha ativa de ciclo usa apenas `[pageId, resultId]`, evitando que um preview ignore ciclo ao apontar ao próprio resultado salvo. O contexto mantém o snapshot imutável e o mesmo instante `now`. Não há memo global entre documentos, revisões de cofre ou chamadas.
- O orçamento por raiz permite até 64 resultados únicos e até 64 resultados ativos, alinhado ao limite do avaliador legado. Ao ultrapassar o orçamento de trabalho, a fórmula retorna o erro determinístico `This formula references too many calculated results.`; erros concluídos também só ficam no memo daquela raiz.
- Instrumentação do resolver: a rede `R0` a `R12`, com cada resultado apontando duas vezes ao seguinte, retornou `4096` com 13 avaliações. A rede de 40 resultados retornou `2^39` com 40 avaliações. Um grafo de 65 resultados parou em 64 avaliações com o diagnóstico de orçamento.
- Preview de `Stable + 1` apontando ao próprio resultado `Stable` salvo em `1` retorna erro de ciclo, enquanto o preview encadeado `Derived = Stable + 2` calcula `3`.
- No runtime Dados, `RemoteTotal + RemoteTotal + 2` mostra `82` para soma remota `40`, e `102` após a linha da tabela mudar para `50`, tanto na origem quanto na visão vinculada. O cenário de notas também verifica que rascunho e fórmula salva, snapshots de workspace distintos e horários diferentes não compartilham cache.
- Execução focal combinada após esse delta: 12 arquivos, 120 testes aprovados. `npm run typecheck`, `npm run lint` e `npm run build:web` também aprovados.
