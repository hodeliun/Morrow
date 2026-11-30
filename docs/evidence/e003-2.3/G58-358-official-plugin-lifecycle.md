# E003-G58 (#358) — Ciclo de Plugin Oficial 2.3.0, Cancelamento (#231) e Polaris Embutido

**Ticket:** `#358` — E003 · Validar o ciclo de um plugin oficial no app integrado  
**Grupo:** `E003-G58` (P0 · 2 pontos · Família `#196` · Especificação `#354` · Contratos `PAR-090`, `PAR-091`, `PAR-096`, `PAR-101`, `PAR-113`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#357` (`2ce3189`) / `#355` (`e00d99c`) / Morrow oficial `2.3.0` (`3a90fd2`)

---

## 1. Resumo Técnico das Alterações

### 1.1 Endurecimento do Loader e Registro Oficial (`#231` adaptado ao SDK oficial 2.3.0)
- `src/app/plugins/index.ts`:
  - Mantém integralmente o contrato oficial da 2.3.0 (`PLUGINS.md`: `version`, `plugin`, `commands.add`, `slash.add`, `pages.{list,get,read,current,open,create,write}`, `editor.{insert,selectedText}`, `onChange`, `notice`, `styles.add`, `storage.{get,set}`, `register`), **sem** exigir extensões do SDK Polaris.
  - Porta o cercamento por geração (`ownerGenerations`, `pluginActionGenerations`, `pluginLifecycleGeneration`, `lastStartedLifecycleGeneration`, `LoadAttempt`, `StartOperation`, `PendingPluginSetting`, `isCurrentLoad`, `registerCleanup`, `unloadState`, `invalidatePlugin`, `cancelPendingLoad`) do piloto (`fb131b8` / `68fad1c`).
  - Adiciona isolamento explícito por contexto de cofre/sessão (`PluginContext` com `vault`, `session` e `sessionGeneration`; `isSameContext`; assinatura em `subscribeWorkspaceSession` limpando `pendingPluginSettings` e invocando `stopPlugins()`; assinatura em `session.onClose` cancelando cargas em voo e descarregando instâncias ativas).
  - Endurece `readManifest` para rejeitar JSON não-objeto (ex.: arrays/primitivos) e valida `readManifest` antes de carregar `main.js` em `loadAttempt`, contendo erros de manifest inválido ou ativação sem quebrar o workspace nem outros plugins.
  - Revoga o objeto `morrow` capturado após desativação, recarga ou troca de cofre (`ownerIsActive` / `assertActive` lançando `'The plugin instance is no longer active.'`) e executa o disposer retornado tardiamente no máximo uma vez, sem remover recursos de uma geração substituta.
- `src/app/plugins/registry.ts`:
  - `addPluginAction` e `addPluginBlock` vinculam o cleanup à identidade exata da entrada (`actions.get(action.id) === entry` / `blocks.get(block.id) === entry`), impedindo que o cleanup tardio de uma geração anterior remova comandos/blocos de uma geração mais nova do mesmo plugin e evitando notificações redundantes após remoção prévia.
- `src/storage/session.ts` & `src/app/workspace.ts`:
  - `WorkspaceSession` passa a expor `isClosed` e `onClose(listener)` com `close()` idempotente que notifica os listeners registrados antes de encerrar fila e repositório.
  - `src/app/workspace.ts` passa a expor `getWorkspaceSessionGeneration()` e `subscribeWorkspaceSession(listener)` quando `setSession(next)` troca a sessão ativa.

---

## 2. Cobertura de Testes Sintéticos Adicionados (100% sintéticos, Vitest)

- `src/app/plugins/index.lifecycle.test.ts` (**13 testes**, `happy-dom`):
  - Deduplicação de `startPlugins()` antes de I/O de `.morrow/plugins.json` e cancelamento via `stopPlugins()`.
  - Invalidação imediata de leitura em voo de `main.js` ao chamar `setPluginEnabled(id, false)`, preservando a inicialização de outros plugins habilitados no mesmo lote.
  - Reconciliação de `setPluginEnabled(id, true)` pendente após ciclo `stopPlugins()` → `startPlugins()` e restauração do estado persistido quando uma escrita de desativação falha durante reinício.
  - Supressão de erro obsoleto quando cleanup reentrante invoca `stopPlugins()` ou `reloadPlugin(id)`.
  - Revogação da API oficial (`commands`, `slash`, `styles`, `onChange`) após desativação e descarte único de disposer tardio.
  - Preservação de instância ativa quando `setPluginEnabled(id, false)` falha ao gravar `.morrow/plugins.json`.
  - Respeito a `preferences.plugins = false` e estado persistido desabilitado em `reloadPlugin` e `startPlugins`.
  - Preservação de comandos/slash de nova geração e isolamento de erros após `reloadPlugin` concorrente com ativação anterior ainda suspensa.
- `src/app/plugins/official.e003.test.ts` (**4 testes**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. **Ciclo completo oficial (`word-count` em `.morrow/plugins/word-count/{manifest.json,main.js}`):** instalação descoberta como desabilitada (`listPlugins`), habilitação (`plugins.json`, `storage.{get,set}` em `data.json`, `commands.add`, `slash.add`, `styles.add`, `onChange`, `pages.list`/`read`), recarga após atualização de `main.js` (limpeza da v1, substituição de `<style>`/comando/slash/listener na v2) e desativação completa.
  2. **Cancelamento em voo e isolamento entre cofres (Cofre A → Cofre B):** troca de sessão/cofre durante `activate()` assíncrono suspenso no Cofre A; confirmação de limpeza imediata de comandos, slash, `<style>` e erros do Cofre A, revogação da API capturada pelo plugin do Cofre A e carregamento isolado apenas do plugin `beta` no Cofre B.
  3. **Contenção de falhas:** manifests inválidos (JSON quebrado e array JSON) ignorados com segurança em `listPlugins()` e recusados em `loadAttempt` sem executar `main.js`, export default ausente e erro em `activate()` com rollback de registros parciais (`commands`, `slash`, `styles`, `register`), mantendo o plugin irmão `healthy` e a edição do workspace operacionais.
  4. **Cenário Polaris Embutido sem extensões Polaris em `.morrow/plugins/`:** confirma em cofre sem nenhum plugin `polaris-*` instalado que o app integrado preserva a leitura/edição com YAML preservado em notas legadas do Piloto 2.2 (`morrowNoteStyle`) e fork Electron (`okfId`, âncoras/aliases YAML), mantém a proteção somente leitura `#357` para `polarisDados` / `morrow:polaris-dados-view` sem alterar bytes em disco e executa normalmente recursos nativos 2.3.0 (`timeline`, `form` e `automations` via `workspace.run`).

---

## 3. Comandos Executados e Resultados Reais

Execução final de `npm run check` no worktree `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, sem erros ou warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **44 arquivos de teste passados (44)**, **369 testes passados (369)**, 0 falhos, 0 pulados (`17` novos testes em `src/app/plugins/index.lifecycle.test.ts` e `src/app/plugins/official.e003.test.ts`).
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `vite build` concluído em `7.68s`; `dist-mcp/index.js` `1,936.86 kB` | gzip `535.00 kB`, `464` módulos transformados).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** Conforme registrado em `#355` e `#357`, `cargo fmt --check`, `cargo clippy`, `cargo test` e `tauri build` não foram executados localmente nesta máquina Windows; esta entrega não altera código Rust em `src-tauri/`.
2. **Ambiente sintético sem janela desktop:** Toda a verificação de plugins foi executada via Vitest (`happy-dom`, `Blob`/`URL` sintéticos com URLs `data:text/javascript`, `MemoryVault` e `WorkspaceSession`), sem abrir o aplicativo pessoal do usuário nem acessar cofres reais.
3. **Interação visual de `PluginSettings.tsx`:** A UI de configurações consome diretamente `listPlugins`, `subscribePluginList`, `setPluginEnabled`, `reloadPlugin`, `startPlugins` e `stopPlugins`, validados no nível de módulo/sessão; não houve clique interativo em WebView2.
