# E003-G67 (#379) — Relações inversas e edição atômica

- **Ticket:** `#379` — E003 · relações bidirecionais
- **Grupo:** `E003-G67` · Especificação `#354` · contrato `PAR-028`
- **Branch / base:** `e003/integrated-2.3` sobre `#361` (`f489892`)

---

## 1. Resumo técnico

- `src/core/relations.ts` reúne os planejadores para criar, alterar, vincular, desvincular, excluir e converter relações inversas, validando cardinalidade, integridade e proteção antes das gravações.
- `WorkspaceSession` aplica comandos sobre os dois bancos numa única transação de histórico. Criar, editar, reatribuir, limpar ou desfazer vínculo restaura os dois lados sem apagar colunas ou outros dados das linhas. Operações que deixariam metadados recíprocos órfãos em banco protegido são bloqueadas por inteiro.
- A criação e as configurações de propriedade oferecem alvo, limite `single`/`multiple`, criação da propriedade inversa e nome/limite dela. Vincular uma inversa existente e desfazer o vínculo também passam pelos planejadores transacionais.
- `DatabaseView` e o seletor de relações resolvem linhas no banco de destino declarado e mostram seu campo de exibição. `PolarisDadosView` mantém o título persistido para filtro, mas apresenta o campo de exibição do destino; a busca no seletor nativo também usa esse campo.
- Relações preservam suporte ao rollup nativo. O codec Markdown guarda IDs e limites das propriedades e mantém campos YAML desconhecidos.

## 2. Cobertura sintética

`src/app/dados/reciprocalRelations.e003.test.ts` contém **3 testes** usando `happy-dom`, `MemoryVault`, `VaultRepository` e `WorkspaceSession`:

1. Cria a propriedade inversa pela UI, verifica um único undo/redo nos dois bancos, pesquisa no seletor pelo rótulo `T-B`, sincroniza cardinalidade múltipla/única e confirma o rollup nativo `rollup('Relation', 'Amount', 'sum')`. Exercita mudança para `single`, reatribuição da relação inversa e undo/redo. No embed de Dados, filtra pelo valor persistido `Task C` e confirma que a apresentação é `T-C`, tanto no embed quanto na grade nativa. Desvincula mantendo colunas e conteúdo das células e restaura metadados com undo. Também cobre criação pelo formulário, persistência após `flush()` e reabertura, IDs/cardinalidades/valores e preservação de YAML desconhecido.
2. Cobre títulos dangling em cardinalidade única, bloqueios atômicos para bancos protegidos, limpeza ao excluir/converter propriedade, ajuste de cardinalidade ao trocar alvo e guardas de metadados/limites inválidos.
3. Simula dados históricos com duas linhas de origem `Alpha`/`aLPHa` linkadas a `Task A`. A limpeza recíproca é rejeitada sem mudar valores ou bytes do vault; a reatribuição em inversa `single` e a promoção/backfill também são bloqueadas. Pares com alvos `Task A`/`task a` são rejeitados tanto ao vincular quanto ao promover uma inversa. A detecção compara títulos sem diferenciar caixa e considera somente linhas live.

O filtro do embed compara o título persistido (`Task C`); `T-C` é o rótulo de exibição do destino. A busca do seletor e a apresentação resolvem a linha somente dentro do banco de destino configurado. A guarda para ambiguidade aplica-se somente a planners de relações inversas; relações sem inversa mantêm o lookup existente.

## 3. Verificações executadas

Execução completa de `npm run check` no checkout `e003-2.3`:

- `npm run typecheck`: **PASS** (`tsc -p tsconfig.json`, exit `0`).
- `npm run lint`: **PASS** (`eslint .`, exit `0`).
- `npm test`: **PASS** — 69 arquivos e 505 testes, 0 falhas.
- `npm run build:web`: **PASS** — 4631 módulos transformados.
- `npm run build:mcp`: **PASS** — 470 módulos transformados.
- `git diff --check`: **PASS** (avisos de conversão LF/CRLF do Git em cinco arquivos Windows).
- Gates Rust executados pelo principal no checkout: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` e `cargo test` (**15/15 PASS**). A candidata não altera arquivos Rust.

## 4. Limitações

- A cobertura de UI é sintética (`happy-dom` e vault em memória). Não houve execução manual numa janela real WebView2/WebKitGTK nem num vault de usuário.
- O seletor, o filtro, o rollup, o undo/redo e a reabertura foram exercitados por teste automatizado; esta evidência não inclui captura audiovisual de uma sessão interativa.
- A resolução continua baseada no título persistido conforme o modelo existente; a resolução de apresentação usa o campo de exibição na linha encontrada no banco de destino declarado.
