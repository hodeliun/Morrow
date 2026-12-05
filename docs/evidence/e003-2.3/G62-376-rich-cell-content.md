# E003-G62 · Evidência do ticket #376 — Editar o conteúdo rico expandido de uma célula (`PAR-019`)

- **Ticket:** `#376` — *E003 · Editar o conteúdo rico expandido de uma célula*
- **Grupo:** `E003-G62` (`P2 · 3 pontos · Família #197 · Especificação #354 · Contrato PAR-019`)
- **Branch:** `e003/integrated-2.3`
- **Base antes do #376:** `ef6100e0dc165ce6e3d249d6f1f139b6095a0bbb` (inclui `#374` e `#375`)

## Resumo técnico da implementação

1. **Esquema, codec Markdown/DocNode e validação de segurança (`src/core/richCell.ts`, `src/core/model.ts`, `src/core/vault/pageFile.ts`, `src/core/commands.ts`):**
   - Adicionado `'richText'` a `PropType` e `PROP_TYPES` em `src/core/model.ts`, distinto da entidade de página `canvas`.
   - Criado `src/core/richCell.ts` reutilizando `markdownToDoc`, `docToMarkdown`, `scanMarkdownDestination`, `validateDoc` e `validateVaultFilePath` / `isVaultImageFile`:
     - Estrutura blocos de **parágrafo**, **lista com marcadores** (`bulletList`), **lista numerada** (`orderedList`), **imagem do cofre** (`image` validada estritamente dentro do cofre atual) e **link seguro** (`http:`, `https:`, `mailto:`, `tel:`).
     - `validateSafeRichLinkHref` e `scanMarkdownLinkAndImageSafety` + `validateRichCellDoc` / `validateRichCellMarkdown` bloqueiam links inseguros (`javascript:`, `data:`, `file:`, `vbscript:`, etc.) e caminhos de imagem fora do cofre (`../`, caminhos absolutos, esquemas externos, `.morrow`/`.trash`), além de impor limite de `10.000` caracteres (`MAX_RICH_CELL_LENGTH`).
     - `summarizeRichCell`, `richCellPlainText` e `richCellSearchableText` fornecem prévia legível e texto pesquisável para célula, busca, ordenação, filtros e exportação.
   - `writeProperty` e `readProperty` em `src/core/vault/pageFile.ts` preservam valores `'richText'` no YAML frontmatter sem descartar campos desconhecidos.
   - `validatePropWriteValue` em `src/core/commands.ts` aplica `validateRichCellMarkdown` em todas as mutações de propriedades `'richText'`.

2. **Criação/conversão, filtros, portabilidade e guardas `#357`:**
   - `src/core/database.ts`: suporte a `'richText'` em `formatValue`, `matchesFilter`, `matchesSearch`, `convertValue` e `parseCellValue`.
   - `src/core/propertyConversion.ts`: suporte a conversão bidirecional com `'richText'` (incluindo `text` → `richText`, `image` → `richText`, `url`/`email`/`phone` → `richText` com marcação `'invalid-rich-content'` para valores inseguros, e `richText` → `text`).
   - `src/core/portability.ts`: `referencedFileIds` inclui imagens do cofre referenciadas em células `'richText'`.
   - `src/core/polarisDadosView.ts`, `src/app/dados/linkedViewFilters.ts`, `src/app/dados/linkedView.ts`: suporte a operadores de `filterGroups` (`contains`, `not_contains`, `eq`, `neq`, `is_empty`, `is_not_empty`) e busca rápida.
   - `src/core/vault/compatibility.test.ts`: inclusão de propriedade `'richText'` na verificação dos guardas `#357`.
   - `src/app/components/database/formatCatalogs.ts`: palavras-chave pesquisáveis (`richText`, `texto rico`, `contenido enriquecido`, `markdown`, etc.).

3. **Rota única de escrita e histórico (`src/storage/session.ts`, `src/app/plugins/dataApi.ts`, `src/app/plugins/providerDataScope.ts`):**
   - `src/storage/session.ts`: habilitado `isRichTextPropType` em `isPilotDataEditableType`, validação em `validatePilotDataCellCandidate` (`validateRichCellMarkdown`) e restauração em `isPilotDataHistoryCellValueForType` (`undo`/`redo`).
   - `src/app/plugins/dataApi.ts` e `src/app/plugins/providerDataScope.ts`: adicionado `patchRichTextCell` via `captureCellPatchInput` e `patchPilotDataCell`.

4. **Editor expandido modal/painel compartilhado, Origem, `PolarisDadosView`, `readonly` e i18n (`pt`/`en`/`es`):**
   - `src/app/components/database/richCellModal.ts`: controlador modal compartilhado (`openRichCellModal`), prévia compacta (`renderRichCellPreviewElement`) e renderizador seguro sem `innerHTML` (`renderRichCellDocument`).
     - No modo editável: permite compor/editar parágrafo, lista com marcadores, lista numerada, imagem do cofre (seletor pesquisável + upload) e link seguro (com pré-visualização ao vivo).
     - Ao acionar **Cancelar** ou **`Escape`** (ou clique no backdrop), fecha o modal sem despachar comando, sem sujar histórico e mantendo os bytes em disco 100% inalterados.
     - No modo `readonly`: permite abrir e inspecionar todo o conteúdo rico formatado (parágrafos, listas, imagens resolvidas via `fileUrl` e links seguros clicáveis) sem controles de gravação.
   - `src/app/components/database/PropertyValue.tsx`, `src/app/components/database/data.ts`, `src/app/components/database/FormView.tsx`, `src/app/components/database/BulkEdit.tsx`: integração completa na Origem (`DatabaseView` / `PageProperties` / `FormView` / `BulkEdit`).
   - `src/app/dados/mount.ts`: `RichTextDraft`, prévia legível na célula, abertura do editor expandido (`[data-action="edit"]`) ou leitor `readonly` (`[data-action="rich-view"]`), salvamento via `patchRichTextCell` + `SaveQueue` e histórico (`undo`/`redo`).
   - `src/app/styles/features.css`, `src/app/i18n/labels.ts`, `src/app/i18n/locales/{en,pt,es}.ts` e `src/app/dados/locale.ts`: estilos e traduções completas em `pt`, `en` e `es`.

## Arquivos criados e alterados

### Criados (4 arquivos)
- `src/core/richCell.ts`
- `src/app/components/database/richCellModal.ts`
- `src/app/dados/richCellContent.e003.test.ts`
- `docs/evidence/e003-2.3/G62-376-rich-cell-content.md`

### Alterados (25 arquivos)
- `src/core/model.ts`
- `src/core/vault/pageFile.ts`
- `src/core/commands.ts`
- `src/core/database.ts`
- `src/core/propertyConversion.ts`
- `src/core/portability.ts`
- `src/core/polarisDadosView.ts`
- `src/core/vault/compatibility.test.ts`
- `src/storage/session.ts`
- `src/app/plugins/dataApi.ts`
- `src/app/plugins/providerDataScope.ts`
- `src/app/i18n/labels.ts`
- `src/app/i18n/locales/en.ts`
- `src/app/i18n/locales/pt.ts`
- `src/app/i18n/locales/es.ts`
- `src/app/dados/locale.ts`
- `src/app/components/database/formatCatalogs.ts`
- `src/app/components/database/data.ts`
- `src/app/components/database/PropertyValue.tsx`
- `src/app/components/database/FormView.tsx`
- `src/app/components/database/BulkEdit.tsx`
- `src/app/dados/linkedViewFilters.ts`
- `src/app/dados/linkedView.ts`
- `src/app/dados/mount.ts`
- `src/app/styles/features.css`

## Suíte sintética e verificações executadas

- **Suíte dedicada (`Vitest` + `happy-dom`, 100% sintética):**
  - `npx vitest run src/app/dados/richCellContent.e003.test.ts` — `4` testes aprovados cobrindo:
    1. Edição e salvamento de parágrafo, lista com marcadores, lista numerada, imagem do cofre e link seguro na Origem e na `PolarisDadosView`, prévia legível na célula, histórico `undo`/`redo` em ambas as superfícies, preservação de YAML desconhecido (comentários e âncoras) e reabertura completa;
    2. **Cancelar** e **`Escape`** após alterações no rascunho (incluindo **Limpar**) na Origem e na `PolarisDadosView`, comprovando zero comandos despachados, zero sujeira no histórico e preservação **byte-a-byte** dos arquivos `.md` em disco;
    3. Bloqueio de links inseguros (`javascript:`, `data:`, `file:`, `vbscript:`) e imagens inseguras (`../`, caminhos absolutos, URLs externas, `.morrow`), visualização expandida em modo `readonly` e proteção `#357`;
    4. Criação/conversão pesquisável, guardas `#357`, `propertyConversion`, `filterGroups`, `FormView`/`BulkEdit`, `portability` e traduções `pt`/`en`/`es`.
- **Pipeline completo (`npm run check`):**
  - Executado após a última edição de código/teste (`npm run typecheck && npm run lint && npm test && npm run build:web` -> `build:mcp`), encerrando com código `0`:
    - `typecheck` (`tsc -p tsconfig.json`): sem erros;
    - `lint` (`eslint .`): sem erros;
    - `vitest run`: `Test Files  66 passed (66)`, `Tests  489 passed (489)` (`12.54s`), incluindo `src/app/dados/richCellContent.e003.test.ts (4 tests) 3570ms`;
    - `build:web`: `4629 modules transformed.`, `built in 5.72s`;
    - `build:mcp`: `470 modules transformed.`, `dist-mcp/index.js 2,003.35 kB`, `built in 229ms`.

## Limitações / observações honestas

- Toda a validação automatizada foi executada em ambiente sintético (`happy-dom` + `MemoryVault`) sem abrir aplicativos pessoais, perfis reais ou cofres do usuário.
- Nenhum arquivo em `src-tauri/` foi alterado, portanto a suíte Rust/Cargo não foi necessária nem executada nesta entrega.
- O pipeline completo `npm run check` (`489` testes em `66` arquivos) foi executado após a última edição de código/teste e antes apenas da criação deste documento de evidência em `docs/evidence/e003-2.3/G62-376-rich-cell-content.md`.
