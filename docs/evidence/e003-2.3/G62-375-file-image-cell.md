# E003-G62 · Evidência do ticket #375 — Selecionar imagem ou arquivo como valor de uma célula (`PAR-018`)

- **Ticket:** `#375` — *E003 · Selecionar imagem ou arquivo como valor de uma célula*
- **Grupo:** `E003-G62` (`P2 · 2 pontos · Família #197 · Especificação #354 · Contrato PAR-018`)
- **Branch:** `e003/integrated-2.3`
- **Base antes do #375:** `da2ad16ce273f4c18eb7530226c86d26af7314c1` (`#374`)

## Resumo técnico da implementação

1. **Esquema, codec YAML e validação estrita no mesmo cofre (`src/core/vaultFiles.ts`, `src/core/model.ts`, `src/core/vault/pageFile.ts`, `src/core/commands.ts`):**
   - Adicionados os tipos `'file'` e `'image'` a `PropType` e `PROP_TYPES` em `src/core/model.ts`.
   - Criado `src/core/vaultFiles.ts` com `VaultFilePropType`, `isVaultFilePropType`, `validateVaultFilePath`, `vaultFileLabel` e `isVaultImageFile`.
   - `validateVaultFilePath` normaliza e aceita exclusivamente caminhos relativos válidos dentro do mesmo cofre, rejeitando path traversal (`../`), caminhos absolutos (`C:\...`, `/etc/...`), esquemas (`file://`, `javascript:`, `http:`, etc.) e caminhos internos ocultos/lixeira (`.morrow` via `isHiddenPath` e `.trash` via `isInTrash`).
   - `writeProperty` e `readProperty` em `src/core/vault/pageFile.ts` preservam valores `'file'` e `'image'` válidos no YAML sem descartar caminhos cujos arquivos estejam ausentes em disco (permitindo estado ausente sem perda de dados).
   - `validatePropWriteValue` em `src/core/commands.ts` aplica `validateVaultFilePath` para propriedades `'file'` e `'image'`.

2. **Formatação, filtros, busca, criação/conversão e compatibilidade `#357`:**
   - `src/core/database.ts`: suporte a `'file'` e `'image'` em `formatValue`, `matchesFilter`, `matchesSearch`, `convertValue` e `parseCellValue`.
   - `src/core/propertyConversion.ts`: suporte a `'file'` e `'image'` (razão `'invalid-file'`, preservação do caminho bruto ao converter para `text`).
   - `src/core/portability.ts`: `referencedFileIds` inclui caminhos válidos armazenados em propriedades `'file'` e `'image'`.
   - `src/core/polarisDadosView.ts`: `polarisDadosFilterOperatorsForType` mapeia `'file'` e `'image'` para `TEXT_FILTER_OPERATORS`.
   - `src/core/vault/compatibility.test.ts`: incluídas propriedades `'file'` e `'image'` nos testes de compatibilidade de esquema (`#357`).
   - `src/app/components/database/formatCatalogs.ts`: palavras-chave pesquisáveis para criação/conversão em `TYPE_KEYWORDS`.
   - `src/app/dados/linkedViewFilters.ts`, `src/app/dados/linkedView.ts`, `src/app/dados/builtinDados.ts`: filtragem e busca rápida para `'file'` e `'image'`.

3. **Listagem e resolução no mesmo cofre + abertura segura (`src/storage/*`, `src/app/platform/attachments.ts`, `src/app/plugins/*`, `src/app/dados/linkedViewHost.ts`):**
   - `src/storage/repository.ts`, `src/storage/vaultRepository.ts`, `src/storage/session.ts`: adicionados `listVaultFiles()`, `hasVaultFile(id)` e `onFilesChange(listener)` (notificando em `putFiles`, `deleteFiles` e `readChanges`), além de suporte a `'file'`/`'image'` em `isPilotDataEditableType`, `validatePilotDataCellCandidate` e `isPilotDataHistoryCellValueForType`.
   - `src/app/platform/attachments.ts`: adicionados `VaultFileResolution`, `VaultFileOpener`, `registerVaultFileOpener`, `resolveVaultFileInfo`, `openVaultFile` (com validação estrita no mesmo cofre e checagem de existência), além de suporte opcional a `targetSession` em `fileUrl` / `downloadFile`.
   - `src/app/plugins/dataApi.ts` e `src/app/plugins/providerDataScope.ts`: adicionado `patchFileCell` (`'file'`) via rota única de escrita e `captureCellPatchInput`.
   - `src/app/dados/linkedViewHost.ts`: exposição das ações `vaultFiles` para a `PolarisDadosView`.

4. **UI na Origem, `PolarisDadosView`, Formulário, Edição em Lote e i18n (`pt`/`en`/`es`):**
   - `src/app/components/database/PropertyValue.tsx`: `useVaultFileResolution`, `VaultFileChip`, `VaultFileCell`, `VaultPickerThumb` e `VaultFilePicker` (seletor pesquisável de arquivos do cofre com filtro de imagens para tipo `'image'`, seleção, troca, limpeza e upload; prévia de imagem quando resolvida no cofre; clique no rótulo/chip acionando `openVaultFile`; estado `data-missing="true"` preservando o valor armazenado quando ausente).
   - `src/app/dados/mount.ts`: `FileDraft`, `renderFileEditor` (listbox pesquisável), `renderCellValue` (resolução assíncrona, miniatura, botão clicável de abertura, `data-missing="true"` + badge traduzido), `renderEditableCellControl` (`polaris-dados-file-cell`), `linkedRowDisplayLabel`, `saveDraft` (`patchFileCell`) e `subscribeVaultFiles`.
   - `src/app/components/database/FormView.tsx` e `src/app/components/database/BulkEdit.tsx`: entradas e validação para `'file'` e `'image'`.
   - `src/app/styles/features.css`: estilos para `.polaris-dados-file-cell`, `.prop-file-cell`, `.prop-file-chip`, `.prop-file-chip.is-missing`, `.prop-file-thumb`, `.prop-file-label`, `.prop-file-missing-badge` e `.db-file-picker`.
   - `src/app/i18n/labels.ts`, `src/app/i18n/locales/en.ts`, `src/app/i18n/locales/pt.ts`, `src/app/i18n/locales/es.ts`, `src/app/dados/locale.ts`: traduções completas em `pt`, `en` e `es`.

## Arquivos criados e alterados

### Criados
- `src/core/vaultFiles.ts`
- `src/app/dados/fileImageCell.e003.test.ts`
- `docs/evidence/e003-2.3/G62-375-file-image-cell.md`

### Alterados (29 arquivos)
- `src/core/model.ts`
- `src/core/vault/pageFile.ts`
- `src/core/commands.ts`
- `src/core/database.ts`
- `src/core/propertyConversion.ts`
- `src/core/portability.ts`
- `src/core/polarisDadosView.ts`
- `src/core/vault/compatibility.test.ts`
- `src/storage/repository.ts`
- `src/storage/session.ts`
- `src/storage/vaultRepository.ts`
- `src/app/platform/attachments.ts`
- `src/app/plugins/dataApi.ts`
- `src/app/plugins/providerDataScope.ts`
- `src/app/i18n/labels.ts`
- `src/app/i18n/locales/en.ts`
- `src/app/i18n/locales/pt.ts`
- `src/app/i18n/locales/es.ts`
- `src/app/dados/locale.ts`
- `src/app/components/database/formatCatalogs.ts`
- `src/app/components/database/PropertyValue.tsx`
- `src/app/components/database/FormView.tsx`
- `src/app/components/database/BulkEdit.tsx`
- `src/app/dados/linkedViewFilters.ts`
- `src/app/dados/linkedView.ts`
- `src/app/dados/linkedViewHost.ts`
- `src/app/dados/builtinDados.ts`
- `src/app/dados/mount.ts`
- `src/app/styles/features.css`

## Suíte sintética e verificações executadas

- **Suíte dedicada (`Vitest` + `happy-dom`, 100% sintética):**
  - `npx vitest run src/app/dados/fileImageCell.e003.test.ts` — `4` testes passando em `src/app/dados/fileImageCell.e003.test.ts` cobrindo:
    - seleção de imagem e arquivo do mesmo cofre na Origem e na `PolarisDadosView`, salvamento, preservação de YAML desconhecido e reabertura;
    - renderização de prévia/rótulo e disparo de abertura segura no mesmo cofre ao clicar no rótulo;
    - estado `data-missing="true"` para arquivo ausente (estático e após remoção externa) preservando o valor armazenado ao editar outra coluna, salvar e reabrir;
    - limpeza + undo, rejeição de path traversal/caminhos absolutos/esquemas (`../fora.png`, `C:\Windows\win.ini`, `javascript:alert(1)`), guardas `#357`, `propertyConversion`, `filterGroups`, busca, `FormView`/`BulkEdit` e traduções `pt`/`en`/`es`.
- **Pipeline completo (`npm run check`):**
  - Executado após a última edição de código/teste (`npm run typecheck && npm run lint && npm test && npm run build:web` -> `build:mcp`), encerrando com código `0`:
    - `typecheck`: sem erros;
    - `lint` (`eslint .`): sem erros;
    - `vitest run`: `Test Files  65 passed (65)`, `Tests  485 passed (485)` (`12.28s`), incluindo `src/app/dados/fileImageCell.e003.test.ts (4 tests) 3962ms`;
    - `build:web`: `built in 7.38s`;
    - `build:mcp`: `469 modules transformed.`, `dist-mcp/index.js 1,998.14 kB`, `built in 236ms`.

## Limitações / observações honestas

- Toda a validação automatizada foi executada em ambiente sintético (`happy-dom` + `MemoryVault`) com `registerVaultFileOpener` simulando a abertura nativa do desktop; nenhum aplicativo Electron pessoal, perfil de usuário ou cofre real foi aberto.
- A suíte completa `npm run check` (`485` testes em `65` arquivos) foi executada logo após a última edição de código/teste e antes apenas da criação deste documento de evidência em `docs/evidence/e003-2.3/G62-375-file-image-cell.md`.

## Adendo pós-revisão — Correção Bug B (`#375`)

- **`src/app/dados/mount.ts` (`renderFileEditor` → `rebuildOptions`):** substituído `resolveSessionFileUrl(file.id)` por `vaultFiles.resolveVaultFile(file.id)`, validando `!resolved || !resolved.exists || !resolved.url || disposed || signal.aborted` antes de criar e inserir `<img class="prop-file-thumb" src={resolved.url}>`; removido o import não utilizado `fileUrl as resolveSessionFileUrl`.
- **`src/app/dados/fileImageCell.e003.test.ts`:** adicionado teste de regressão isolado montando `mountPolarisDados` com `hostActions.vaultFiles` customizado e sem chamar `setSession` para o cofre, verificando a chamada a `hostActions.vaultFiles.resolveVaultFile(file.id)`, renderização de `img.prop-file-thumb` no listbox com a URL do host, fallback de opção ausente e ausência de erros ou *Unhandled Rejections*.
- **Verificação pós-correção (`npm run check`):** executado após as edições finais de código/teste, encerrando com código `0`:
  - `typecheck`: sem erros;
  - `lint` (`eslint .`): sem erros;
  - `vitest run`: `Test Files  66 passed (66)`, `Tests  491 passed (491)` (`11.54s`), incluindo `src/app/dados/fileImageCell.e003.test.ts (5 tests) 3353ms`;
  - `build:web`: `4629 modules transformed.`, `built in 5.38s`;
  - `build:mcp`: `470 modules transformed.`, `dist-mcp/index.js 2,003.35 kB`, `built in 211ms`.
