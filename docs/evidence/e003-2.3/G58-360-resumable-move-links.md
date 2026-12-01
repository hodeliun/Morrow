# E003-G58 (#360) — Movimentação Retomável com Links Nativos 2.3.0 e Legados

**Ticket:** `#360` — E003 · Retomar uma movimentação interrompida com links nativos e legados  
**Grupo:** `E003-G58` (P0 · 3 pontos · Família `#196` · Especificação `#354` · Contratos `PAR-093`, `PAR-095`, `PAR-102`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#358` (`72a9815`) / `#357` (`2ce3189`) / `#355` (`e00d99c`) / Morrow oficial `2.3.0` (`3a90fd2`)

---

## 1. Resumo Técnico das Alterações

### 1.1 Preservação Lexical e Retarget de Links Markdown (`#234` / `#255` / `#256` sobre 2.3.0)
- `src/core/markdown/markdownLinkDestination.ts`:
  - Porta `scanMarkdownDestination` do piloto (`129dd2e`) para capturar destinos Markdown inline com limite de varredura (`budget`) preservando exatamente query strings (`?...`), fragmentos (`#...` / `#^block-id`), entidades HTML e escapes sem normalização destrutiva.
- `src/core/markdown/parse.ts`:
  - Adiciona `resolveMarkdownPageLink` em `ParseOptions`, o wrapper na regra `link` para capturar `markdownHref` e `morrowMarkdownHrefRange`, o wrapper na regra `table` (`attachTableCellSourceMaps` para `morrowRetargetSourceMaps`), os metadados de intervalo em `wikiLinkRule` (`morrowRetargetRange` / `morrowRetargetTargetRange`), `markdownRetargetSpans` e `markdownHrefPath`.
  - Harmoniza `inlineNodes` com o `linkMention` (`MENTION_TITLE` + `https?://`) e `bookmarks`/`dateTimes` do Morrow 2.3.0, preservando `markdownHref`, `alias` e `anchor` em `pageLink`.
- `src/core/markdown/serialize.ts`:
  - Adiciona `markdownLinkTarget` em `SerializeOptions`, `retargetMarkdownHref`, `formatMarkdownHref`, `escapeAngleDestination` e `formatLinkLabel`, reescrevendo somente o caminho do destino e preservando query strings, fragmentos e rótulos com entidades/escapes enquanto mantém `linkMention`, `bookmark`, `webEmbed` e `dateMention` da 2.3.0.
- `src/core/vault/load.ts`:
  - Adiciona `byMarkdownPath` em `Resolver`/`makeResolver` e `resolveMarkdownPageLink` em `parseOptions` para resolução estrita por caminho de arquivo único (`.md`/`.canvas`).
- `src/app/editor/PageLink.ts`:
  - Adiciona o atributo `markdownHref` (`data-markdown-href`) e prioridade `100` em `parseHTML()`, preservando integralmente `createsSubpage` e `pageLinkPaste` da 2.3.0.

### 1.2 Retomada de Movimentações Interrompidas Harmonizada com 2.3.0 e Guardas `#357` (`#257` / `#258`)
- `src/storage/vaultRepository.ts`:
  - Porta `retargetLinks` baseado em `markdownRetargetSpans` (cobrindo links Markdown e wikilinks fora de código/HTML bruto/blocos matemáticos, incluindo tabelas longas com pipes escapados `\|`).
  - Porta `pendingLinkRetargets`, `pendingTargetsForSource`, `rememberFailedLinkRetargets`, verificações pré-movimento (`op: 'check'`) para `linkReferrers` (excluindo páginas bloqueadas/protegidas `this.locked`), proteção contra conflitos externos em `linkReferrers` (`WorkspaceWriteError('save-conflict', ..., false)`), filtragem de `pendingReferrerPaths` em `readChanges` e atualização do baseline de `.morrow/workspace.json` / `.morrow/recent.json` em `applied()` (compatível com `#357`).
  - Harmoniza a recuperação parcial com o rastreamento de pastas de anexos da 2.3.0 (`fileMoves: FolderMoves`, `fileWas`/`fileAt`, `linksChange`, `cover` e nós `file` de `.canvas`) por meio de `pendingFileRetargets`: quando um lote move/renomeia uma pasta ou nota e falha antes de gravar um referenciador de anexo/capa/canvas ou a própria nota movida, a retomada recalcula e grava apenas os arquivos pendentes sem repetir `rename` nem duplicar arquivos.
  - Preserva integralmente os guardas de `#357` (`validateWrite`, `validateMetadataBeforeWrite`, `protectedReasons`/`this.locked`, `UnsafeFrontmatterUpdateError` -> `unsafe-frontmatter`, e conflito externo com YAML ambíguo/ilegível).
- **Nota sobre `src-tauri/`:** Nenhuma alteração em `src-tauri/` foi necessária para esta entrega; os commits do piloto (`129dd2e`, `2bf8240`, `0591254`) atuaram exclusivamente na camada TypeScript/core/storage, e `VaultOp::Check` já estava presente em `src-tauri/src/vault.rs` via `#357`.

---

## 2. Cobertura de Testes Sintéticos (100% sintéticos, Vitest)

- `src/app/editor/markdownLinkPersistence.test.ts` (**2 testes**, `happy-dom`):
  - Persistência de `markdownHref`, `alias` e `anchor` através do `PageLink` HTML roundtrip e destinos entre `<...>` com espaço escapado.
- `src/core/markdown/markdown.test.ts` (**+13 testes** na suíte `inline Markdown page links`):
  - `scanMarkdownDestination`, resolução estrita por caminho completo, preservação de entidades/sufixos/ângulos/parênteses, `loadVault` e isolamento em código.
- `src/storage/markdownLinkRetarget.test.ts` (**8 testes**):
  - Retarget exato de links Markdown e wikilinks em tabelas longas, blocos aninhados, CRLF, movimentação simultânea de origem e destino, variantes de caixa e recusa pré-movimento por conflito externo (`ConflictMemoryVault`).
- `src/storage/markdownLinkRetargetRecovery.test.ts` (**10 testes**):
  - Retomada após falhas parciais repetidas (`PartialFailureVault`) sem repetir `rename`, múltiplos movimentos consecutivos, desambiguação de wikilink, baseline confirmado de `.morrow/workspace.json` / `.morrow/recent.json`, movimento parcial entre origem e destino, isolamento de referenciador já gravado e conflito externo pós-falha parcial.
- `src/storage/resumableMoveLinks.e003.test.ts` (**5 testes**):
  - Movimentação/renomeação multiarquivo com anexos 2.3.0 (`beside`), capa (`cover`), `.canvas`, links Markdown relativos/bare/raiz/com espaço escapado, wikilinks e embeds `![[#^sync-1]]`, query strings, fragmentos `#^block-id`, e campos YAML desconhecidos + âncoras/aliases YAML — interrompida após a primeira gravação e retomada sem duplicação até convergência total e reabertura limpa.
  - Recuperação de referenciadores de anexo/capa (`Index.md`) quando a falha ocorre após gravar o referenciador de link de página ou em capa-only + retarget de link Markdown.
  - Recuperação de nota de origem movida com anexo relativo + link Markdown com `#^block-7` + YAML desconhecido.
  - Preservação integral de bytes/mtime de notas protegidas (`#357`) durante movimentação interrompida e recusa síncrona antes de mutar o disco ao tentar mover nota protegida ou sua pasta pai.

---

## 3. Comandos Executados e Resultados Reais

Execução final de `npm run check` no worktree `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, sem erros ou warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **48 arquivos de teste passados (48)**, **407 testes passados (407)**, 0 falhos, 0 pulados (`+38` testes adicionados: `2` em `src/app/editor/markdownLinkPersistence.test.ts`, `+13` em `src/core/markdown/markdown.test.ts`, `8` em `src/storage/markdownLinkRetarget.test.ts`, `10` em `src/storage/markdownLinkRetargetRecovery.test.ts`, `5` em `src/storage/resumableMoveLinks.e003.test.ts`).
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `vite build` em `5.76s`; `dist-mcp/index.js` `1,951.30 kB` | gzip `538.73 kB`, `465` módulos transformados).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** Conforme registrado em `#355`, `#357` e `#358`, `rustc` e `cargo` não estão instalados localmente nesta máquina Windows. Esta entrega não altera código Rust em `src-tauri/` (e `VaultOp::Check` já está integrado em `src-tauri/src/vault.rs`), porém `cargo fmt --check`, `cargo clippy`, `cargo test` e `tauri build` dependem de runner com toolchain Rust.
2. **Persistência de retomada em memória na sessão (`pendingLinkRetargets` / `pendingFileRetargets`):** Assim como no piloto (`0591254`), a intenção de retarget pendente após falha parcial permanece em memória na instância de `VaultRepository`/`WorkspaceSession` durante o ciclo de retry enquanto o app permanece aberto; se o processo for encerrado antes da retomada concluir, o arquivo movido já estará no novo destino no disco e links não gravados exigirão resolução/reedição manual após reabertura.
3. **Execução 100% sintética:** Toda a validação foi executada via Vitest (`MemoryVault` / `PartialFailureVault` / `ConflictMemoryVault` / `happy-dom`), sem abrir o aplicativo pessoal do usuário nem acessar cofres reais.
