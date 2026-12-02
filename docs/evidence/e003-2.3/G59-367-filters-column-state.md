# E003-G59 (#367) — Filtros Salvos E/OU, Separação de Filtro Rápido e Estado de Colunas por View

**Ticket:** `#367` — E003 · Salvar filtros e ordem independentes da view  
**Grupo:** `E003-G59` (P1 · 3 pontos · Família `#199` · Especificação `#354` · Contratos `PAR-006`, `PAR-007`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#366` (`147aedd`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Codec `polarisDadosView` v1 retrocompatível (`src/core/polarisDadosView.ts`, `src/app/editor/PolarisDadosView.ts`, `src/storage/pilotLinkedViews.ts`, `src/app/plugins/linkedViewApi.ts`)
- Estende `PolarisDadosViewData` (`v1`) e `LinkedViewConfig` mantendo retrocompatibilidade integral com marcadores legados (`filter: { propertyId, op: 'gte', value } | null`) e omitindo valores padrão na serialização canônica:
  - `filterGroups?: PolarisDadosFilterGroupSet` — conjunto `AND`/`OR` de grupos `AND`/`OR` com regras tipadas (`contains`, `not_contains`, `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `before`, `after`, `is_true`, `is_false`, `is_empty`, `is_not_empty`).
  - `columnWidths?: Record<string, number>` — larguras por coluna (`80..1200` px, omitido quando vazio).
  - `hiddenColumns?: string[]` — IDs de colunas ocultadas na view (omitido quando vazio).
  - `columnAlign?: Record<string, 'left' | 'center' | 'right'>` — alinhamento por coluna (default `left` omitido).
  - `columnWrap?: Record<string, 'wrap' | 'nowrap'>` — quebra de texto por coluna (default `nowrap` omitido).
- `PolarisDadosView.ts` registra os novos atributos no nó TipTap `polarisDadosView`.
- `pilotLinkedViews.ts` valida, normaliza, aplica histórico contextual (10 passos `undo`/`redo` por view) e permite `row-title` em `columnOrder` e `filterGroups` sem falsos diagnósticos de coluna ausente.
- `src/core/databaseDependencies.ts` e `src/app/dados/linkedViewHost.ts` contabilizam referências de `filterGroups` (ignorando `row-title`) e preservam `filterGroups`, `columnWidths`, `hiddenColumns`, `columnAlign` e `columnWrap` em troca compatível de fonte.

### 1.2 Avaliador Puro Tipado E/OU e Projeção por View (`src/app/dados/linkedViewFilters.ts`, `src/app/dados/linkedView.ts`)
- `linkedViewFilters.ts`:
  - `filterOperatorsForType(type)` define operadores tipados para `text`/`url`/`row-title`, `number`, `checkbox`, `select`/`multiSelect`/`relation`, `date` e `formula`.
  - `evaluateSavedFilterGroups(rows, config, properties, scope)` avalia retrocompatibilidade com `filter` simples + grupos `AND`/`OR` com semântica tipada (incluindo distinção entre `0`, `false` e vazio `is_empty`/`is_not_empty`, opções por ID/nome em `select`/`multiSelect`, datas ISO e fórmulas) e sinaliza `filterUnavailable` sem quebrar a renderização quando uma propriedade foi removida.
- `linkedView.ts`:
  - `projectLinkedView` posiciona `row-title` conforme `columnOrder` (ou no início por padrão), filtra `hiddenColumns`, resolve `width`, `align` e `wrap` por coluna e separa contagem/estado de **filtros salvos** (`savedFilterCount`) e **filtro rápido** (`quickFilterActive`).
  - `reorderColumnOrder` e `moveColumnByStep` reordenam colunas visíveis (incluindo `row-title`) preservando slots ocultos/desconhecidos.

### 1.3 Interface de Filtros, Filtro Rápido e Controles de Coluna por Teclado e Mouse (`src/app/dados/mount.ts`, `src/app/dados/locale.ts`, `src/app/styles/features.css`)
- **Separação filtro rápido vs. filtro salvo (`PAR-006`):**
  - Barra exibe badges distintos para `[data-view-saved-filter="true"]` e `[data-view-quick-filter="true"]`.
  - Botão `view-clear-quick-filter` (`Limpar filtro rápido`) limpa apenas a busca/filtro rápido sem apagar `filter` ou `filterGroups` salvos; `view-clear-saved-filters` limpa apenas os filtros salvos.
  - Construtor de grupos `AND`/`OR` em **Opções** (`[data-view-filter-groups]`) com seletor de combinador raiz e por grupo, adicionar/remover grupo e regra, propriedade (`row-title` + propriedades do esquema), operador tipado dinâmico e campo de valor tipado.
- **Colunas por teclado e mouse (`PAR-007`):**
  - **Ordem:** arraste HTML5 nos cabeçalhos `<th>`, atalho `Alt+ArrowLeft`/`Alt+ArrowRight` nos botões de cabeçalho (`col-header-menu`), menu de coluna (`col-move-left`/`col-move-right`) e seção **Colunas da visualização** (`[data-view-columns-panel]`).
  - **Largura:** divisória `.polaris-dados-col-resize` (`role="separator"`, `tabIndex=0`) com arraste por ponteiro (`pointerdown`/`pointermove`/`pointerup`), duplo clique para resetar e ajuste por teclado (`ArrowLeft`/`ArrowRight`, `Shift+Arrow*` e `Home` para reset).
  - **Ocultação, alinhamento e quebra de texto:** via menu de cabeçalho (`col-hide`, `col-align`, `col-wrap-toggle`) e seção **Colunas da visualização** em Opções (`view-col-visible`, `view-col-align`, `view-col-wrap`, `view-col-width`, `view-show-all-columns`), refletidos em `<colgroup>`, `<th>` e `<td>`.
- Traduções completas em `pt`, `en` e `es` em `src/app/dados/locale.ts` e estilos em `src/app/styles/features.css`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/polarisDadosView.test.ts` (**4 testes**, `+1` novo):
  - Round-trip do codec `v1` com `filterGroups`, `columnWidths`, `hiddenColumns`, `columnAlign` e `columnWrap`, omissão canônica de defaults (`left`, `nowrap`, arrays/objetos vazios), rejeição de payloads não-canônicos/inválidos e retrocompatibilidade `v1`.
- `src/app/dados/linkedViewFilters.test.ts` (**4 testes**, `+4` novos):
  - Operadores tipados por tipo de coluna (`text`, `number`, `checkbox`, `select`, `multiSelect`, `date`).
  - Avaliação pura de todos os operadores (incluindo `0`, `false`, vazio/não vazio, `row-title`, opções por ID/nome e fórmula).
  - Combinações aninhadas `AND`/`OR`, grupos vazios, retrocompatibilidade com `filter` simples e propriedade ausente.
  - Projeção independente de filtro rápido vs. filtro salvo e helpers `moveColumnByStep` / `reorderColumnOrder`.
- `src/app/dados/linkedViewFiltersAndLayout.e003.test.ts` (**4 testes**, `+4` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Configuração pela UI de grupos `AND`/`OR` salvos em `lv-1`, limpeza do filtro rápido (`view-clear-quick-filter`) preservando o filtro salvo intacto, isolamento de `lv-2` e da origem (`DatabaseView`), persistência após `flush` + fechar + reabrir cofre, e limpeza explícita via `view-clear-saved-filters`.
  2. Alteração em `lv-1` de ordem (`Alt+ArrowRight` no teclado e `dragstart`/`drop` no mouse), largura (arraste `pointerdown`→`pointermove`→`pointerup` no mouse e `ArrowRight` no teclado), alinhamento (`right`), quebra de texto (`wrap`) e ocultação/reexibição de coluna, confirmando isolamento total de `lv-2` e da origem e reidratação exata após salvar e reabrir.
  3. Traduções `pt`/`en`/`es` e bloqueio de mutações em modo somente leitura com filtro rápido local sem gravação em disco.
  4. **Regressão Rodada B:** digitação em `view-quick-search` seguida de `blur` + clique em `view-settings-toggle` (**Opções**) mantém `quickSearchDraft` transitório sem persistir `search` no Markdown após `session.flush()`, sem roubar foco e sem bloquear a abertura imediata de **Opções**, preservando o filtro rápido localmente até ser limpo por `view-clear-quick-filter` (com compatibilidade mantida para `Enter` em `linkedViewCompactToolbar.e003.test.ts`).

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3` (após correção da Rodada B):
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **55 arquivos de teste passados (55)**, **441 testes passados (441)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4620` módulos transformados no renderer, `dist/index.html` `2.26 kB` | gzip `0.75 kB`; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,972.82 kB` | gzip `543.78 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** não utilizada nesta entrega (sem alterações em `src-tauri/`).
2. **Ambiente sintético sem janela desktop real:** toda validação de UI, TipTap, `DatabaseView`, `PageEditor` e persistência foi executada via Vitest (`happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`), sem abrir aplicativo pessoal nem cofres reais.
