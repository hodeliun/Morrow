# E003-G59 (#361) — Embeds Vinculados Integrados e Edição Compartilhada na Origem e View Vinculada

**Ticket:** `#361` — E003 · Editar a mesma linha na origem e numa view vinculada integrada  
**Grupo:** `E003-G59` (P0 · 3 pontos · Família `#199` · Especificação `#354` · Contratos `PAR-001`, `PAR-002`, `PAR-090`, `PAR-092`, `PAR-105`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#357` (`9dd1c43` / `2ce3189`), `#360` (`f87fa69`), `#358` (`72a9815`), `#355` (`e00d99c`) / Morrow oficial `2.3.0` (`3a90fd2`)

---

## 1. Resumo Técnico das Decisões de Integração sobre 2.3.0

### 1.1 Codec Canônico e Compatibilidade de Views Vinculadas (`#134` + `#357`)
- `src/core/polarisDadosView.ts`: porta o codec versionado `<!-- morrow:polaris-dados-view:v1:<base64url> -->`, validação estrita de payload (`version`, `viewId`, `sourceDatabaseId`, `title`, `columnOrder`, `filter`) e guarda estrutural `polarisDadosViewDocIssue`.
- `src/core/model.ts`, `src/core/doc.ts`, `src/core/site.ts`, `src/core/markdown/parse.ts`, `src/core/markdown/serialize.ts`: registram o átomo `polarisDadosView` em `KNOWN_NODE_TYPES`, validação em `validateDoc`, exportação de texto/HTML fallback e round-trip lossless em Markdown com proteção de posição em listas (`hasInvalidViewListStart`).
- `src/core/vault/compatibility.ts`: passa a aceitar marcadores `<!-- morrow:polaris-dados-view:v1:... -->` válidos em posições válidas (verificando profundidade, unicidade de `viewId`, integridade do parser/validador), mantendo a recusa segura (`The page contains a Morrow block marker this version cannot safely edit.`) para payloads inválidos/incompletos, duplicados ou mal posicionados e preservando intactas as guardas `#357` para metadados legados (`polarisDados` em frontmatter).

### 1.2 Rota Única de Escrita, Sessão Revisionada e CAS (`WorkspaceSession` / `SaveQueue` / `VaultRepository`)
- `src/storage/pilotData.ts` & `src/storage/pilotDataHistory.ts`: adaptam `createPilotDataBackend` para operar nativamente sobre qualquer banco `kind: 'database'` válido no modelo 2.3.0 integrado (sem exigir marcador opt-in `polarisDados` em YAML), mantendo diagnósticos de segurança (`database-trashed`, `database-unreadable`, `ambiguous-schema`, `unrepresentable-cell`, `row-unreadable`) e histórico contextual por célula (`PilotDataHistory`).
- `src/storage/pilotLinkedViews.ts`: porta `createPilotLinkedViewBackend` para gerenciar múltiplas instâncias independentes de `polarisDadosView` na mesma nota ou em notas distintas, com revisão independente por `viewId`, histórico local de configuração (`undo`/`redo`, `MAX_HISTORY_STEPS = 10`) e persistência direta no documento da nota via `session.execute({ type: 'page.setDoc', ... })`.
- `src/storage/session.ts`, `src/storage/repository.ts`, `src/storage/saveQueue.ts`, `src/storage/vaultRepository.ts`, `src/core/vault/pageFile.ts`:
  - Integram `pilotDataRevision`, `patchPilotDataCell` (`number`, `text`, `checkbox`), `pilotDataHistoryChange`, `isMutationFenced` e `checkPages` (`op: 'check'` pré-escrita na origem com recusa não-retentável `save-conflict` em conflito externo).
  - Todas as mutações — tanto da origem (`DatabaseView`, `EmbeddedDatabase`, `TimelineView`, `FormView`, `Automations`) quanto das views vinculadas (`DataApi` / `LinkedViewApi`) — passam pela rota única `WorkspaceSession` → `applyCommand` → `SaveQueue`, atualizando `pilotDataRevisions` e notificando todos os assinantes imediatamente.
  - `writeProperty` / `readProperty` preservam valores booleanos explícitos (`true`/`false`) e suportam verificação de round-trip segura sem alterar os padrões de normalização da 2.3.0.

### 1.3 Composição Interna Built-in e Coordenação com o Editor 2.3.0 (`PAR-090`, `PAR-092`, `PAR-105`)
- `src/app/plugins/{providerApi,providerMarker,providerRegistry,providerMountState,providerDataScope,dataApi,linkedViewApi,editorApi}.ts`: portam os contratos internos de composição de provider, escopo por banco, estado transiente isolado por geração e API versionada de view vinculada / inserção no editor.
- `src/app/dados/`: embute o provider Dados diretamente no aplicativo (`builtinDados.ts`, `mount.ts`, `linkedView.ts`, `insertView.ts`, `cellEditing.ts`, `numberFormatting.ts`, `locale.ts`, `formulas.ts`), reutilizando o avaliador único 2.3.0 (`formulaResult` / `formatValue` de `src/core/database.ts`, `PAR-001`) sem exigir nenhum plugin em `.morrow/plugins/`.
- `src/app/editor/{pageEditorCoordination,editorInsertion,PolarisDadosView,extensions,PageEditor,SlashCommand}.ts`, `src/app/actions.ts`, `src/app/i18n/locales/{en,es,pt}.ts`, `src/main.tsx`, `src/app/styles/features.css`:
  - Registram `PolarisDadosView` como NodeView com ciclo de vida isolado por superfície, resolvendo o provider interno `'polaris-dados'` sem marcador opt-in.
  - Integram `registerPageEditorCoordinator` ao `PageEditor` 2.3.0 preservando integralmente os recursos oficiais 2.3.0 (`EmbeddedDatabase` por view nomeada `![[Banco#View]]`, `SyncedBlock`, `EmbeddedCanvas`, `TimelineView`, `FormView`, `Automations`, `CropDialog`, `Spelling`, `MonthPickerPopover`, `opensAtPlace` / `holdInView`).
  - Expõem a inserção nativa de view vinculada via paleta (`page.insertLinkedView`) e barra (`/linkedView`), mantendo `pluginActions()` / `pluginBlocks()` estritamente isolados para plugins externos `.morrow/plugins/`.

---

## 2. Cenário Reproduzível e Cobertura de Testes Sintéticos (Vitest)

Todos os testes adicionados são **100% sintéticos** (`MemoryVault`, `VaultRepository`, `WorkspaceSession`, `happy-dom`), sem abrir o app pessoal ou cofres reais:

- `src/core/polarisDadosView.test.ts` (**2 testes**):
  1. Round-trip completo de múltiplos marcadores `<!-- morrow:polaris-dados-view:v1:... -->` em Markdown, `validateDoc`, `polarisDadosViewDocIssue`, `docToPlainText`, `docToHtml` e `findUnrepresentablePageContent`.
  2. Rejeição de `viewId` duplicado, payloads inválidos e posição inválida em item de lista sem criar nós `polarisDadosView`.
- `src/app/dados/linkedViewEditing.e003.test.ts` (**4 testes**, `happy-dom`):
  1. **Edição compartilhada + coexistência 2.3.0 + persistência após reabertura:** Perfil novo sem nenhum plugin em `.morrow/plugins/` (`listPlugins() === []`) com banco `Projects` (`Table`, `Timeline`, `Form` + comentário/campo YAML desconhecido), 2 linhas (`Alpha` com comentários/âncoras/aliases YAML e `okfId`, `Beta`), nota `Workspace Hub` com `morrowNoteStyle`/YAML desconhecido, embed oficial por nome `![[Projects#Table]]` (`EmbeddedDatabase`) e 2 embeds vinculados independentes (`lv-1` filtrado por `score >= 10` e `lv-2` sem filtro):
     - Edita texto (`Notes`) e checkbox (`Done`) na **origem (`DatabaseView`)** e confirma propagação imediata em `lv-1`, `lv-2` e no embed oficial `![[Projects#Table]]`;
     - Edita texto e checkbox no **embed vinculado 1 (`lv-1`)** via UI DOM e confirma propagação imediata na **origem (`DatabaseView`)**, em `lv-2` e no embed oficial `![[Projects#Table]]`;
     - Altera título, ordem de colunas (`columnOrder`) e filtro local em `lv-1` confirmando ausência de contaminação em `lv-2` e nas views da origem;
     - Alterna para `Timeline` e submete nova linha `Gamma` via `Form` no mesmo banco sem regressão, confirmando atualização imediata nas views vinculadas;
     - Salva (`session.flush()`), fecha e reabre o cofre confirmando **0 linhas duplicadas**, valores atualizados, configurações locais independentes intactas e YAML desconhecido preservado byte a byte.
  2. **Inserção nativa via picker embutido:** Abre `openBuiltinLinkedViewPicker` no editor ativo, seleciona a fonte e insere novo marcador `<!-- morrow:polaris-dados-view:v1:... -->` válido em perfil sem extensões Polaris.
  3. **Proteção de banco/página protegida (`#357`):** Verifica recusa de `patchPilotDataCell`, `LinkedViewApi.patchConfig` e renderização segura somente fallback (`polaris-dados-view-fallback`) sem mutar bytes em disco.
  4. **Histórico contextual e CAS `save-conflict`:** Verifica `undo`/`redo` contextual por célula e por configuração de view vinculada, e recusa não-retentável `save-conflict` via `checkPages` quando o banco de origem muda externamente em disco antes do `flush()`.

---

## 3. Comandos Executados e Resultados Reais

Execução final de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, sem erros ou warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **50 arquivos de teste passados (50)**, **416 testes passados (416)**, 0 falhos, 0 pulados (`+6` novos testes: `2` em `src/core/polarisDadosView.test.ts` e `4` em `src/app/dados/linkedViewEditing.e003.test.ts`).
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `dist/index.html` `2.26 kB` | gzip `0.75 kB`; `dist-mcp/index.js` `1,965.50 kB` | gzip `542.39 kB`, `466` módulos transformados).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** Conforme registrado nos tickets anteriores (`#355`, `#357`, `#358`, `#360`), `rustc` e `cargo` não estão instalados nesta máquina Windows. Esta entrega não altera código Rust em `src-tauri/`, porém `cargo fmt --check`, `cargo clippy`, `cargo test` e `tauri build` dependem de runner com toolchain Rust.
2. **Ambiente sintético sem janela WebView2 real:** Toda a validação de DOM, editor TipTap, views `DatabaseView`/`TimelineView`/`FormView`/`EmbeddedDatabase` e `PolarisDadosView` foi executada via Vitest (`happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`), sem abrir o aplicativo desktop instalado nem cofres pessoais do usuário.
3. **Escopo de fórmulas avançadas e metadado legado `polarisDados:`:** Formatação tipada/fórmulas inline (`#365`–`#367`) permanecem fora do escopo de `#361`; bancos com o marcador legado `polarisDados:` em YAML permanecem protegidos pela guarda `#357` enquanto os bancos nativos 2.3.0 operam diretamente com o provider Dados embutido.
