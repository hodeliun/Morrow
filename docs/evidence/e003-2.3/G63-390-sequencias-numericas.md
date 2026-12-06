# E003-G63 (#390) — Sequências numéricas

- **Contrato:** PAR-021, folha #390 de #198, especificação #354.
- **Base:** `e003/integrated-2.3` em `77a16310d8aa0f3095d91f82762e04c9e2d417f3` (#385).
- **Escopo:** configuração mínima de sequência numérica e reserva durável do próximo valor ao criar linhas. `step` continua sendo regra de formato numérico, independente do incremento da sequência.

## Cenário sintético reproduzível

`src/app/components/database/rowDefaults.e003.test.ts` monta a interface com `happy-dom`, `MemoryVault` e `WorkspaceSession`. Configura Score com início `10`, incremento `4` e `step: 0.5`; duas criações pela grade recebem `10` e `14`, enquanto `sequenceNext` fica em `18`.

Na mesma prova de interface, o importador ICS interrompe o restante do lote quando a sessão muda após criar o primeiro item, mesmo com o mesmo ID de database no cofre B; o vault B não recebe writes. Um envio A do formulário que conclui após o usuário editar o draft B não limpa o draft mais novo.

`src/storage/rowSequence.e003.test.ts` cobre:

1. Duas criações concorrentes na mesma sessão recebem `1` e `3`, fórmulas dependentes veem esses valores, e as escritas persistem o schema antes da linha.
2. Um explícito que consome o candidato avança o contador; valores explícitos independentes, inclusive `0` e `null`, não falham por causa de um candidato automático fora dos limites ou esgotado.
3. Exclusão/lixeira e reabertura não rebobinam a sequência; candidatos encontrados em linhas na lixeira são pulados. `database.set` com snapshot antigo preserva o high-water mark.
4. Um schema histórico sem `fillMode` abre como `default`, recebe o primeiro número e persiste `sequenceNext`.
5. Fórmula inválida reprova no preflight sem gravar contador ou filho. Falha antes do write do schema não cria linha; falha depois de reservar o schema mantém uma lacuna recuperável. Retry local e reabertura continuam monotônicos. Um segundo pedido B distinto conclui A pendente antes de criar B, sem confundir IDs nem títulos.
6. Uma reserva só regrava o arquivo do database; filhos existentes não são re-renderizados pelo contador.

`src/core/vault/compatibility.test.ts` aceita a forma histórica e recusa definições incompatíveis. `src/mcp/mcp.test.ts` prova que a rota MCP direta recusa criação sequencial com diagnóstico, sem criar arquivo de linha; as demais criações MCP e as rotas oficiais não sequenciais mantêm o comportamento anterior.

## Verificações do executor

- `npm.cmd test -- src/storage/rowSequence.e003.test.ts src/core/vault/compatibility.test.ts src/app/components/database/rowDefaults.e003.test.ts src/mcp/mcp.test.ts` — **4 arquivos, 30 testes aprovados**.
- `npm.cmd run typecheck -- --pretty false` — **aprovado**.
- `npm.cmd run lint -- --no-warn-ignored` — **aprovado**.
- `git diff --check` — **aprovado** (o Git avisa sobre conversão LF/CRLF em alguns arquivos do checkout Windows).
- Nenhum commit, push ou alteração de tracker foi feito.

## Limites

- O repositório aplica operações no disco em sequência e para na primeira falha; não oferece transação nativa nem rollback. O contador é gravado com CAS no schema do pai antes de gravar o filho. Se a escrita do filho falhar, fica uma lacuna monotônica aceitável, e retry/reabertura não reutiliza o número reservado.
- A rota MCP atual não persiste o schema do pai junto com a criação do filho. Ela falha fechada para bancos sequenciais, com instrução para criar pela interface do workspace.
- As provas usam fixtures sintéticas, `MemoryVault` e `happy-dom`; não verificam WebView ou cofre real.
