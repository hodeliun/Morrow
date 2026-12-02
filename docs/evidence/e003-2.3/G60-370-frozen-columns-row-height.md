# E003-G60 (#370) — Congelamento de Colunas (1–4), Altura de Linha e Expansão com Foco na Grade

**Ticket:** `#370` — E003 · Congelar colunas mantendo altura, expansão e foco na grade  
**Grupo:** `E003-G60` (P1 · 2 pontos · Família `#199` · Especificação `#354` · Contrato `PAR-008`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#367` (`45dd4e3`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Congelamento Nativo na Origem (`DatabaseView`) e `ViewDef.rowHeight`
- **`src/core/model.ts`, `src/core/migrations.ts`, `src/core/vault/pageFile.ts`, `src/core/vault/compatibility.ts`:**
  - Adiciona `RowHeight = 'compact' | 'normal' | 'tall'` opcional em `ViewDef` (`rowHeight?: RowHeight`), omitido do frontmatter YAML quando `'normal'` (default), preservando integralmente a retrocompatibilidade com cofres oficiais Morrow 2.3.0.
- **`src/app/components/database/DatabaseView.tsx`, `src/app/components/database/PropertyValue.tsx`, `src/app/styles/features.css`:**
  - Reusa o mecanismo nativo `ViewDef.frozen` (`0..4`) em `TableView` com separação explícita de `zIndex` entre cabeçalhos congelados (`zIndex: 3`) e células congeladas do corpo (`zIndex: 2`), garantindo opacidade e precedência sobre células roladas (inclusive em linhas selecionadas e bancos embutidos `.prose .inline-database`).
  - Adiciona seletor `db-row-height` (`compact` / `normal` / `tall`) isolado por view no painel **Opções → Layout** (desabilitado em modo somente leitura) e aplica `.is-row-compact` / `.is-row-normal` / `.is-row-tall` + `data-row-height` em `table.db-table`.
  - Adiciona expansão/recolhimento de linha por botão (`[data-action="db-row-expand"]`) e atalho `Shift+Enter` na linha (`DraftInput` preserva `Shift+Enter` sem commitar/desfocar), revelando texto longo em `<WrappedText>` mantendo colunas congeladas alinhadas com `vertical-align: top`.

### 1.2 Codec Retrocompatível `polarisDadosView` v1 e Views Vinculadas (`PolarisDadosView`)
- **`src/core/polarisDadosView.ts`, `src/app/editor/PolarisDadosView.ts`, `src/app/plugins/linkedViewApi.ts`, `src/storage/pilotLinkedViews.ts`, `src/app/dados/linkedViewHost.ts`, `src/app/dados/linkedView.ts`:**
  - Estende `PolarisDadosViewData` (`v1`) e `LinkedViewConfig` com:
    - `frozenColumns?: 0 | 1 | 2 | 3 | 4` (default `0` omitido na serialização canônica);
    - `rowHeight?: 'compact' | 'normal' | 'tall'` (default `'normal'` omitido na serialização canônica).
  - Atualiza validação/normalização no backend `pilotLinkedViews.ts` (com histórico `undo`/`redo` por view), atributos TipTap em `PolarisDadosView.ts`, preservação em troca compatível de fonte (`linkedViewHost.ts`) e projeção em `linkedView.ts`.
- **`src/app/dados/mount.ts`, `src/app/styles/features.css`:**
  - Adiciona seletores `view-frozen-columns` (`0..4`) e `view-row-height` (`compact`/`normal`/`tall`) em **Opções** para layout `table`, respeitando `readonly` (controles desabilitados).
  - Calcula offsets `left` cumulativos a partir da ordem efetiva e larguras reais/configuradas das colunas visíveis (atualizando em tempo real durante redimensionamento por ponteiro), aplicando `position: sticky`, `.is-frozen`, `.is-frozen-last`, `zIndex: 3` em `<th>` e `zIndex: 2` em `<td>`.
  - Mantém sincronização em `updateLinkedGridInPlace` (forçando rebuild quando `frozenColumns`/`rowHeight` mudam e preservando classes/offsets sticky ao atualizar células individuais).
  - Suporta expansão/recolhimento de célula/linha via botão dedicado (`button[data-action="toggle-expand"]`) em células longas/multilinha e via atalho `Shift+Enter` em qualquer célula da grade, inclusive em modo `readonly` (estado visual transitório sem gravação em disco), preservando o foco exato e o alinhamento das colunas congeladas na mesma `<tr>`.
  - Ajusta contenção de barra/painel e scroll horizontal (`.polaris-dados-grid-wrap`, `.db-table-wrap` com `max-width: 100%; min-width: 0; overflow-x: auto`) para viewports estreitos / zoom `125%`.
- **`src/app/dados/locale.ts`, `src/app/i18n/locales/{pt,en,es}.ts`:**
  - Traduções completas em `pt`, `en` e `es`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/polarisDadosView.test.ts` (**5 testes**, `+1` novo):
  - Round-trip `v1` com `frozenColumns` (`1..4`) e `rowHeight` (`compact`/`tall`), omissão canônica de defaults (`0` / `normal`), rejeição de payloads não-canônicos e valores inválidos, e retrocompatibilidade `v1`.
- `src/core/vault/compatibility.test.ts` (**6 testes**, asserções ampliadas):
  - Aceita `ViewDef.rowHeight` (`compact`/`normal`/`tall`) no guarda 2.3.0 e rejeita valores inválidos (`giant`).
- `src/app/dados/linkedViewFrozenAndRowHeight.e003.test.ts` (**5 testes**, `+5` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Origem (`DatabaseView`): congelamento `frozen = 3`, offsets `left` crescentes (`0px`, `34px`, `254px`, `454px`), `zIndex` distinto (`3` vs `2`), `rowHeight = 'tall'`, expansão de linha por clique e `Shift+Enter` com preservação de foco, isolamento entre `tbl-1` e `tbl-2` e persistência após `flush` e reabertura.
  2. View vinculada (`PolarisDadosView`): `frozenColumns = 3` (também validando `1`, `2` e reset para `0` com omissão canônica) após reordenação e redimensionamento de colunas, atualização dinâmica de `left` em arraste de largura, rolagem horizontal, `rowHeight = 'compact'`, expansão de célula/linha por clique e `Shift+Enter` preservando foco e navegação por setas, isolamento completo frente a `lv-2` e origem, e persistência após salvar/reabrir.
  3. Localização `pt`/`en`/`es`, bloqueio de mutações em `readonly` permitindo expansão visual local sem sujar a sessão, e layout em viewport estreito (`720px` / zoom `125%`) com 4 colunas congeladas.
  4. **Regressão Bug 1 (`DatabaseView`):** `Shift+Enter` em célula `text` sem `wrap: true` (`td[data-prop-type="text"]` com `<DraftInput>`) não dispara `toggleExpandedRow`, mantendo `<DraftInput>` montado, rascunho não confirmado e foco preservados.
  5. **Regressão Bug 2 (`PolarisDadosView`):** recolher via `Shift+Enter` uma célula encurtada (`< 24` chars) enquanto o foco estava em `button[data-action="toggle-expand"]` aciona `restoreGridFocus(gridFocus)` em `render()`, devolvendo o foco para a célula / botão `edit` em vez de cair para `document.body`.

### Adendo de Correção pós-Revisão (Bugs 1 e 2)
- `src/app/components/database/DatabaseView.tsx`: adiciona `data-prop-type={column.type}` nas células `<td>` de propriedades e ignora `Shift+Enter` em `tr.onKeyDown` quando `target instanceof HTMLInputElement && target.closest('td')?.dataset.propType === 'text'`.
- `src/app/dados/mount.ts`: em `render()`, substitui `if (!focusOverride && gridFocus)` por `if (gridFocus)` para restaurar foco na célula de origem quando o botão de `focusOverride` desaparece após recolher célula `< 24` chars.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **57 arquivos de teste passados (57)**, **450 testes passados (450)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4620` módulos transformados no renderer; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,974.00 kB` | gzip `544.05 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de UI, estilos sticky/offsets, foco, expansão e viewport estreito (`720px`) foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura de janela desktop Electron/Tauri real nem medição de pixels reais de reflow do motor Chromium/WebView2.
2. **Toolchain Rust (`rustc` / `cargo`):** não utilizada nesta entrega (sem alterações em `src-tauri/`).
