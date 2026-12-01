# E003-G58 (#357) — Preservação de YAML Legado, Codecs 2.3.0 e Recusa Segura

**Ticket:** `#357` — E003 · Abrir e editar uma nota legada preservando YAML e codecs 2.3  
**Grupo:** `E003-G58` (P0 · 3 pontos · Família `#196` · Especificação `#354` · Contratos `PAR-091`, `PAR-093`, `PAR-095`, `PAR-096`, `PAR-104`, `PAR-108`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#355` (`e00d99c`) / Morrow oficial `2.3.0` (`3a90fd2`)

---

## 1. Resumo Técnico das Alterações

### 1.1 Guardas de Compatibilidade e Preservação de YAML (`#119` / `#232` / `#233` sobre 2.3.0)
- `src/core/vault/compatibility.ts`:
  - `findUnrepresentablePageContent`, `hasUnrepresentableDatabaseSchema`, `findUnrepresentableVaultMetadata` adaptados para o modelo `2.3.0`:
    - Aceitam integralmente o schema 2.3.0 (`timeline` + `endProp`, `form`, `relation`, `formula` com `notify`/`notifyWhen`, `frozen`, `automations`, `MAX_COLUMNS_IN_GROUP = 5`, `toggleLevel` `h1..h6`, `<!-- toc -->`, `<!-- align: ... -->`, `<!-- background: ... -->`, `<!-- bookmark: ... -->`, `<!-- embed: no title -->`, `<!-- preview -->`, `<!-- letters -->`, `<!-- header-column -->`, `<!-- column-widths: ... -->`, blocos sincronizados/âncoras `^block-id` e RTL).
    - Bloqueiam marcadores legados/futuros não suportados (`<!-- morrow:... -->`, `<span data-morrow-control="...">`, `data-block-background`, `data-widths`, `data-block-id`, `polarisDados`, `displayPropertyId`, `titleAlias`, layouts de 1 ou 6+ colunas, atributos em `<details>`/`<summary>`, metadados futuros em `.morrow/workspace.json` e `.morrow/recent.json`).
- `src/core/vault/frontmatter.ts` & `src/core/vault/pageFile.ts`:
  - `isUnambiguousFrontmatter` + `updateFrontmatter(..., verifyUnchangedValues = true)` garantem verificação de escrita sem alterar a leitura tolerante de YAML legado.
  - `preserveEquivalentManagedValues` preserva chaves/valores equivalentes no frontmatter (incluindo `tag` legado, comentários, ordem de chaves, tipos explícitos `!!str`, âncoras/aliases YAML).
  - `UnsafeFrontmatterUpdateError` recusa modificações de metadados quando o YAML é ambíguo ou opaco.
- `src/core/vault/load.ts` & `src/core/migrations.ts`:
  - Integra `findUnrepresentablePageContent` e `hasUnrepresentableDatabaseSchema` antes da normalização, popula `protectedPages` em `LoadedVault`/`LoadedWorkspace`, propaga proteção às linhas de bancos protegidos e expõe fallback `rawBlock` somente leitura.
- `src/core/vault/plan.ts` & `src-tauri/src/vault.rs`:
  - Adiciona operação não mutante `check` (`VaultOp::Check`) para comparar arquivos de metadados (`.morrow/workspace.json` e `.morrow/recent.json`) antes de movimentos/remoções no lote.

### 1.2 Armazenamento, Fila de Salvamento, Sessão, UI e MCP
- `src/storage/repository.ts` & `src/storage/saveQueue.ts`:
  - Exportam `WorkspaceWriteError(code, message, retryable)` e `SaveStatus.errorCode`; erros não retentáveis (`unsafe-frontmatter`) interrompem o retry automático mantendo os bytes em disco intactos.
  - Diferenciam atualizações silenciosas de navegação (`quietPageIds`, ex.: `page.markOpened`) para não reserializar nem alterar notas com YAML complexo ao apenas abrir/fechar.
- `src/storage/vaultRepository.ts`:
  - Valida `.morrow/workspace.json` e `.morrow/recent.json` no `load()` e antes de cada `write()`.
  - Implementa `validateWrite`, `check` pré-escrita, propagação de `protectedReasons` em `readChanges()` (incluindo proteção e recuperação de linhas de bancos), guarda de `deleteFiles()` e `unlockPage()`, captura de `UnsafeFrontmatterUpdateError` -> `WorkspaceWriteError('unsafe-frontmatter', ..., false)`, atualização de `this.sources` somente após confirmação da escrita (`applied`), e guarda contra YAML ambíguo em conflito externo (`runOps`).
- `src/storage/session.ts` & `src/storage/memoryVault.ts`:
  - Expõe `protectedReasons`, integra `validateChanges` em `execute`/`executeAll`, bloqueia mutações/histórico/restauração/exclusão de arquivos para páginas protegidas e implementa `op: 'check'` + `modifiedTime` no `MemoryVault`.
- `src/app/components/PageView.tsx` & `src/app/components/database/EmbeddedDatabase.tsx`:
  - Páginas protegidas exibem banner de alerta com `protectionReason` + `<pre className="readonly-text">`, desabilitam menu/título/ícone/capa/edição/banco e bloqueiam edição de bancos embutidos ilegíveis.
- `src/mcp/vault.ts`:
  - `McpVaultManager` respeita `unreadable`/`protectedPages`/`metadataProtected`, recusa `editPage`/`trashPage`/criação sob página protegida antes de mutar disco e passa `page` em `composeFrontmatter(..., page)`.

---

## 2. Cobertura de Testes Sintéticos Adicionados/Adaptados

- `src/core/vault/compatibility.test.ts` (**6 testes**):
  - Validação do schema 2.3.0 (`timeline`, `form`, `relation`, `formula` com `notify`/`notifyWhen`, `frozen`, `automations`), codecs 2.3.0 (synced blocks `^sync-1`, âncoras, toggle headings `h1..h6`, 2–5 colunas, RTL, comentários oficiais) e recusa de estruturas legadas/piloto/futuras e `.morrow/*.json` inválidos.
- `src/storage/fixtures/e003-fork-compatibility.ts`:
  - Fixtures 100% sintéticas cobrindo nota editável e estruturas protegidas do fork Electron (`okfId`, comentários, `&evidence`/`*evidence`, `!!str 003`, `displayPropertyId`, `titleAlias`, `data-morrow-control`), notas do piloto 2.2 (`morrowNoteStyle`, `polarisDados`, `morrow:polaris-dados-view`), nota nativa 2.3.0 (synced block, âncoras, toggle heading, RTL, Timeline/Form/Automations) e formatos futuros.
- `src/storage/frontmatter.test.ts` (**20 testes**, +11 adicionados aos 9 existentes):
  - Preservação exata de YAML complexo, comentários, âncoras/aliases e `morrowNoteStyle` em edições de corpo e metadados; silêncio em abertura/fechamento (`page.markOpened`); recusa segura (`unsafe-frontmatter`) para YAML duplicado, remoção de âncora compartilhada, alteração de destino de alias e conflito externo com YAML ambíguo; reversão segura de lote parcial.
- `src/storage/compatibility.e003.test.ts` (**7 testes**):
  - Abertura, edição de parágrafo vizinho, gravação e reabertura de:
    1. Nota legada do fork Electron (preservação exata de campos desconhecidos, IDs, comentários e `^legacy-block-1`);
    2. Nota do piloto 2.2 (`morrowNoteStyle` e `pilotRevision`);
    3. Nota nativa 2.3.0 com synced block (`^sync-1` e `replaceAnchorSlice`), âncoras (`![[...#^sync-1]]`, `[[...#Anchored Section]]`), toggle heading, RTL e `automations` + `timeline` + `form` via `workspace.ts`;
  - Recusa segura com preservação integral de bytes em disco para formatos incompatíveis Electron/Piloto/futuros, `.morrow/workspace.json` incompatível, eventos externos e `McpVaultManager` em diretório temporário descartável.
- `src/app/components/PageViewProtection.test.ts` (**1 teste**, `happy-dom`):
  - Verifica renderização somente leitura de página protegida em `PageView` (`[role="alert"]` com motivo, `pre.readonly-text`, ausência de `.ProseMirror`, `textarea.page-title` `readOnly`).

---

## 3. Comandos Executados e Resultados Reais

Execução final de `npm run check`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, sem erros ou warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **42 arquivos de teste passados (42)**, **352 testes passados (352)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `dist-mcp/index.js` `1,936.86 kB`, 464 módulos transformados).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de `rustc` / `cargo`:** Conforme registrado no baseline `#355`, `rustc` e `cargo` não estão instalados nesta máquina Windows. O acréscimo de `VaultOp::Check` / `check_path` e seus testes unitários em `src-tauri/src/vault.rs` é fiel ao port validado no piloto (`690a100` / `68fad1c`), porém `cargo fmt --check`, `cargo clippy` e `cargo test` não puderam ser executados localmente e dependem de runner com toolchain Rust.
2. **Sem abertura de app desktop ou cofre pessoal:** Toda validação foi executada via Vitest (`MemoryVault` / `happy-dom`) e `McpVaultManager` sobre cofre sintético descartável em `os.tmpdir()`.

---

## 5. Adendo Pós-Revisão — Recusa Segura Pré-I/O em `src/mcp/vault.ts`

1. **`assertMetadataWritable()` pré-I/O:** Adicionada guarda `private assertMetadataWritable(): void` executada antes de `applyCommand`, mutação de `this.state`/`this.layout` ou escrita/rename em `createPage`, `todaysNote` (após o retorno read-only de nota já existente e incluindo verificação de `journal` protegido em `this.unreadable`) e `trashPage`.
2. **Detecção de JSON corrompido/ilegível ou `null` em `.morrow/*.json`:** `scanDisk()` agora distingue `ENOENT` de erros de leitura, `JSON.parse` inválido ou literal `null`, ativando `metadataProtected = true` sem sobrescrever bytes em `reload()`.
3. **Bloqueio de `trashPage` sobre descendente protegido:** `trashPage` calcula `nextLayout = placePages(...)` antes de mutar `this.state`/`this.layout` ou renomear arquivos e recusa se qualquer `id` em `this.unreadable` mudar de `file` ou `folder`.
4. **Regressões adicionadas e verificação final:** 3 novos testes em `src/storage/compatibility.e003.test.ts` (total de 10 testes no arquivo). `npm run check` completo executado após as alterações com exit `0` (`typecheck`, `lint`, `vitest run` com **48 arquivos / 410 testes passados**, `vite build` e `build:mcp` com `dist-mcp/index.js` `1,952.52 kB`).
