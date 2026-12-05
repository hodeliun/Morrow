# E003-G64 (#380) — Seleção Retangular de Células, Cópia TSV Calculada e Limpeza Atômica com Undo Único

**Ticket:** `#380` — E003 · Selecionar e limpar um intervalo de células com mouse e teclado  
**Grupo:** `E003-G64` (P1 · 2 pontos · Família `#200` · Especificação `#354` · Contrato `PAR-023`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#377` (`df76171`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Helper Puro Compartilhado (`src/core/cellRange.ts`)
- Define `CellCoord`, `CellRangeBounds`, `CellRangeSelection`, `IdCellCoord` e `IdCellRangeSelection`.
- Implementa `clampCellCoord`, `normalizeCellRange`, `isCellInRange`, `cellRangeSize`, `stepCellCoord`, `expandCellRange` (`Shift+ArrowUp/Down/Left/Right`), `setCellRangeFocus` (`Shift+Click` e arraste) e `resolveIdCellRange`.
- Implementa `isEditableCellPropertyType` separando campos editáveis (`text`, `number`, `checkbox`, `select`, `multiSelect`, `date`, `datetime`, `duration`, `email`, `phone`, `url`, `file`, `image`, `richText`, `relation`) de colunas somente leitura/calculadas (`title`, `row-title`, `formula`, `createdTime`, `updatedTime`).
- Implementa `escapeTsvCell`, `serializeCellRangeTsv` (`\t` entre colunas, `\n` entre linhas com escape RFC-4180 para `\t`, `\n`, `\r`, `"`) e `copyPlainTextToClipboard` (suportando `copyEvent.clipboardData`, `navigator.clipboard.writeText` e fallback `execCommand('copy')` preservando `activeElement`).

### 1.2 Histórico em Lote e Limpeza Atômica em Storage / DataApi (`src/storage/pilotDataHistory.ts`, `src/storage/session.ts`, `src/storage/pilotData.ts`, `src/app/plugins/dataApi.ts`, `src/app/plugins/providerDataScope.ts`)
- **`PilotDataHistory` (`pilotDataHistory.ts`):** passa a aceitar entradas unitárias (`PilotDataHistoryCellChange`) e entradas em lote (`PilotDataHistoryBatchEntry` com `kind: 'batch'`), congeladas de forma imutável.
- **`WorkspaceSession.clearPilotDataCells` e `pilotDataHistoryChange` (`session.ts`):**
  - Valida sessão aberta, cerca de mutação, revisão esperada, ausência de conflito de salvamento e integridade/proteção (`#357`) de todas as linhas tocadas antes de aplicar qualquer mudança.
  - Ignora com segurança colunas calculadas/não editáveis (`formula`, `createdTime`, `updatedTime`, etc.) e linhas já vazias (`clearedCount: 0` sem escrita).
  - Executa todas as limpezas (`page.setProperties` com `null`) via `executePilotDataCommands` em uma única transação atômica e registra **uma única entrada em lote** em `pilotDataHistory`, permitindo que **um único `undo` (`Ctrl+Z`) / `redo` (`Ctrl+Shift+Z`)** restaure ou reaplique todas as células limpas.
- **`PilotDataBackend` (`pilotData.ts`), `DataApi` (`dataApi.ts`) e `createProviderDataScope` (`providerDataScope.ts`):** expõem `clearCells` com captura segura de campos próprios (`captureClearCellsInput`), bloqueio em `readonly` e validação de escopo por banco.

### 1.3 Origem `DatabaseView` (`src/app/components/database/DatabaseView.tsx`)
- **`TableView`:**
  - Marca células com `data-row-id`, `data-col-id`, `data-row-index`, `data-col-index`, `data-cell-selected="true"` / `.is-cell-selected`, `data-cell-anchor="true"` / `.is-cell-anchor` e `data-cell-focus="true"` / `.is-cell-focus`, sem interferir na seleção de linhas em lote (`BulkEdit` em `.db-col-select`) nem na edição pela primeira tecla / IME (`#377`) ou `Shift+Enter` (`#370`).
  - Suporta seleção retangular por teclado (`Shift+ArrowUp/Down/Left/Right`, navegação simples por setas fora de inputs e `Escape` mantendo o foco na grade) e por mouse (`pointerdown` + arraste e `Shift+Click`, suprimindo abertura acidental de editor ao concluir arraste/`Shift+Click`).
  - **Cópia TSV (`Ctrl+C` / `Cmd+C` e evento `copy`):** serializa valores formatados e calculados (`formula` inclusive `rollup`, `createdTime`, `updatedTime`, números formatados, datas/durações, contatos, arquivos, `richText`, `select`/`multiSelect`, `relation` e título) funcionando em modo editável e `readonly`.
  - **Limpeza atômica (`Delete` / `Backspace`) + Undo único (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`):** limpa apenas campos editáveis do intervalo (ignorando `title`, `formula`, `createdTime`, `updatedTime`), recusa com segurança em `readonly` ou se qualquer linha afetada estiver protegida (`#357`), agrupa comandos em `runAll(...)` para gerar um único passo no histórico de `workspace.ts` e preserva o foco na grade sem interceptar `Delete`/`Backspace` dentro de um editor de texto 1x1 ativo.

### 1.4 `PolarisDadosView` (`src/app/dados/mount.ts`, `src/app/dados/locale.ts`, `src/app/i18n/locales/*.ts`, `src/app/styles/features.css`)
- Suporta seleção retangular por mouse (`pointerdown` + arraste e `Shift+Click`) e teclado (`Shift+ArrowUp/Down/Left/Right`, `Escape`), tanto em modo vinculado (`renderLinkedGrid` / `updateLinkedGridInPlace`) quanto em modo autônomo (`renderGrid` / `updateGridInPlace`).
- Preserva a seleção retangular e o foco da célula durante re-renderizações e operações de histórico (`focusGridTarget` protege `updatingRangeFocus`, e `applyHistory` preserva foco de célula quando originado na grade).
- Copia intervalo em TSV (`Ctrl+C` / `Cmd+C` e evento `copy`) incluindo fórmulas/rollups, `createdTime`/`updatedTime`, `row-title` e demais tipos em modo editável e `readonly`.
- Limpa campos editáveis via `data.clearCells(...)` em `Delete`/`Backspace` (ignorando `row-title`, `formula`, `createdTime`, `updatedTime` e colunas não editáveis), com recusa em `readonly` e restauração integral em um único `Ctrl+Z`.
- Adiciona mensagens traduzidas em `pt`, `en` e `es` (`src/app/dados/locale.ts`, `src/app/i18n/locales/{pt,en,es}.ts`) e estilos visuais (`.is-cell-selected`, `.is-cell-anchor`, `.is-cell-focus`, `.is-cell-dragging`) em `src/app/styles/features.css`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/app/dados/cellRangeSelection.e003.test.ts` (**4 testes**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Testes unitários do helper puro (`clampCellCoord`, `normalizeCellRange`, `expandCellRange`, `setCellRangeFocus`, `resolveIdCellRange`, `isEditableCellPropertyType`, `serializeCellRangeTsv`).
  2. Fluxo completo na **Origem (`DatabaseView`)**: seleção por teclado (`Shift+ArrowRight`/`Shift+ArrowDown`/`Escape`), mouse (`Shift+Click` e arraste), conservação do foco, cópia TSV com fórmula (`rollup`) e `createdTime` em modos editável e `readonly`, limpeza (`Delete` e `Backspace`) ignorando `title`/`formula`/`createdTime` e linhas fora do intervalo, persistência após `flush()` e reabertura (preservando comentários e âncoras YAML), restauração integral com **um único `Ctrl+Z` / `stepProperties('undo')`**, e recusa atômica em modo `readonly` e com linha protegida `#357` (0 bytes alterados).
  3. Fluxo completo na **`PolarisDadosView`** (embed vinculado via `PageEditor` e montagem autônoma `readonly`): seleção por mouse (`Shift+Click` e arraste) e teclado (`Shift+Arrow*`/`Escape`), preservação da edição na primeira tecla (`#377`), cópia TSV com fórmula (`rollup`) e `createdTime`, limpeza atômica (`Delete` e `Backspace`), **um único `Ctrl+Z` / `Ctrl+Shift+Z`** restaurando/reaplicando todas as células, persistência após `flush()` e reabertura, e recusa limpa em modo `readonly`.
  4. Fallback de clipboard sem `navigator.clipboard` preservando `document.activeElement`, traduções `pt`/`en`/`es`, coexistência com `BulkEdit` (`.db-row-checkbox`) e `DraftInput` 1x1, e guardas de `WorkspaceSession.clearPilotDataCells` (revisão obsoleta, linha protegida `#357`, no-op quando já vazio).

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, 0 erros, 0 avisos).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **68 arquivos de teste passados (68)**, **498 testes passados (498)**, 0 falhos, 0 pulados (incluindo os 4 testes de `src/app/dados/cellRangeSelection.e003.test.ts` e os 3 testes de `src/app/dados/firstKeyImeEditing.e003.test.ts`).
- `npm run build:web` (`vite build` + `npm run build:mcp`): **PASS** (exit `0`; `4630` módulos transformados no renderer em `5.63s`; `470` módulos transformados no MCP em `228ms`, `dist-mcp/index.js` `2,003.35 kB` | gzip `551.17 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os fluxos de seleção por ponteiro/teclado, conservação de foco, clipboard (`navigator.clipboard.writeText`, evento `copy` e fallback) e persistência foram verificados com `happy-dom` e `MemoryVault`, sem execução interativa em janela real WebView2/WebKitGTK com clipboard do sistema operacional.
2. **Escopo de `Paste` (`Ctrl+V`):** conforme escopo do `#380` (`PAR-023`), esta entrega cobre seleção retangular, cópia TSV com valores calculados e limpeza atômica com undo único; colagem matricial (`Ctrl+V`) não faz parte deste ticket.
3. **Toolchain Rust (`rustc` / `cargo`):** não executada pois não houve alterações em `src-tauri/`.

---

## 5. Adendo Pós-Revisão (E003-G64 `#377` + `#380`)

- **`DatabaseView.tsx`:** `focusTableCell` prioriza o controle disparador não-texto em navegação sem `Shift`, pós-`Escape` e restauração pós-`Clear`/`Undo` quando não há seleção multi-célula, mantendo foco no `<td>` em `text`/`title` para preservar `!inText` nas setas; `Escape` de intervalo multi-célula limpa `cellRange` e chama `focusTableCell` para devolver foco ao controle da célula foco; no `onKeyDown` da `<table>`, quando `target === cell`, teclas de início de edição colapsam o intervalo multi-célula e iniciam edição em `number` e `text`/`title`.
- **`mount.ts` (`openCellEditor`):** ao abrir editor com seleção multi-célula ativa, `cellRange` é colapsado para a célula em edição antes de `render` (e antes de `openRichCellModal` em `richText`), removendo `data-cell-selected="true"` das demais células do intervalo.
- **Regressões adicionadas (`cellRangeSelection.e003.test.ts` — 5 testes):** primeira tecla após setas simples e `Shift+Setas` + `Escape` em `DatabaseView` (`number` `7`, `-5` e `text`/`title` `A`) preservando navegação subsequente por setas sem `Shift`, e primeira tecla com intervalo 2×2 em `PolarisDadosView` abrindo editor e colapsando a seleção de 4 células.
- **`npm run check` pós-adendo:** `typecheck` **PASS**, `lint` **PASS**, `vitest run` **68 arquivos / 502 testes PASS** (0 falhos, 0 pulados), `build:web` (`4630` módulos) + `build:mcp` (`470` módulos) **PASS** (exit `0`).
