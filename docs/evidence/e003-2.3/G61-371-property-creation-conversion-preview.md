# E003-G61 (#371) — Criação de Propriedade com Busca, Descrição por Teclado e Prévia de Conversão

**Ticket:** `#371` — E003 · Criar e converter uma propriedade com prévia legível  
**Grupo:** `E003-G61` (P1 · 2 pontos · Família `#197` · Especificação `#354` · Contratos `PAR-011`, `PAR-012`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#369` (`57ef6b9`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Metadados Retrocompatíveis de Propriedade (`PAR-011`)
- **`src/core/model.ts`, `src/core/migrations.ts`, `src/core/vault/pageFile.ts`, `src/core/vault/compatibility.ts`:**
  - Adiciona `icon?: string`, `description?: string`, `display?: 'bar' | 'currency'`, `currency?: string` e `timezone?: string` a `PropDef`, junto com `MAX_PROP_DESCRIPTION_LENGTH = 500`, `isValidCurrencyCode` e `isValidTimeZone`.
  - `normalizeProp` e `databaseToYaml` normalizam limites/formatos e omitem defaults (`icon` vazio, `description` vazia, `display` padrão, `currency` não moeda, `timezone` ausente ou fora de `date`), preservando 100% da retrocompatibilidade 2.3.0.
  - `compatibility.ts` (`#357`) aceita apenas metadados válidos nos respectivos tipos e continua recusando propriedades inválidas (ex.: `timezone` fora de `date`, `currency` inválido ou combinado com `display: 'bar'`, `icon` com caracteres de controle/acima do limite, `description` vazia/acima de `500`).

### 1.2 Painéis Legíveis de Criação e Configuração + Descrição pelo Teclado (`PAR-011`)
- **`src/app/components/Select.tsx`, `src/app/components/database/formatCatalogs.ts`, `src/app/components/database/PropertyIconPicker.tsx`:**
  - `Select` passa a suportar `keywords` pesquisáveis (via `foldText`) e `searchable` explícito.
  - `formatCatalogs.ts` fornece catálogos pesquisáveis para tipos de propriedade (`en`/`pt`/`es` simultaneamente, permitindo pesquisar `"number"`, `"date"`, `"select"`, `"número"`, `"data"`, `"fecha"`), moedas ISO (`currencyCatalog`, ex.: `USD`, `BRL`, `EUR`, `GBP`, `JPY`), fusos IANA (`timeZoneCatalog`, ex.: `UTC`, `America/Sao_Paulo`, `America/New_York`, `Europe/London`) e ícones `FLAT_ICONS` (`propertyIconCatalog`).
  - `PropertyIconPicker.tsx` permite pesquisar e escolher `prop.icon` ou restaurar o ícone padrão omitindo `icon` do YAML.
- **`src/app/components/database/PropertyValue.tsx`, `src/app/components/database/DatabaseView.tsx`, `src/app/components/PageProperties.tsx`, `src/app/components/database/PropertySettings.tsx`:**
  - `PropertyCreationForm` unifica `NewProperty` (`Toolbar` / `+` da tabela / `PageProperties`) e `InsertColumnPopover` (mantendo o `<select data-action="col-insert-type">` sincronizado para compatibilidade com `#369`) com busca de tipo, seleção de ícone, moeda para `number` e fuso para `date`.
  - `PropertySettings` oferece busca de tipo, busca de ícone, descrição editável (`data-action="prop-description"`), formato `Currency` com catálogo pesquisável de moedas em `number`, catálogo pesquisável de fusos em `date`, e formatação em `PropertyDisplay` / `formatDay` / `src/app/dados/mount.ts` (`PolarisDadosView`).
  - `ColumnDescription` renderiza botão de info focável por `Tab` nos cabeçalhos da tabela (`DatabaseView.tsx`) e em `PageProperties.tsx`, alternando tooltip/popover (`role="tooltip"`, `aria-describedby`) via `Enter`/`Space`/clique e fechando com `Escape`.
  - Traduções completas em `en`, `pt` e `es` (`src/app/i18n/locales/{en,pt,es}.ts`) e estilos em `src/app/styles/features.css`.

### 1.3 Prévia Legível e Aplicação Atômica de Conversão de Tipo (`PAR-012`)
- **`src/core/propertyConversion.ts`:**
  - Módulo puro com `previewPropertyConversion` e `planPropertyConversion`, classificando cada linha em `converted` (com amostra legível antes → depois), `empty` (inalterada) ou `incompatible` (ex.: `"abc"` para `number`, data inválida `"2026-02-30"` para `date`, `multiSelect` com múltiplos itens para `select`, conversão para `formula` que descartaria valores manuais), além de detectar proteção `#357` e reutilizar `inspectPropertyDeletionImpact` (`databaseDependencies.ts`).
  - Recusa conversão quando inválida (`protected`, `all-incompatible` com linhas preenchidas, ou `loss-unconfirmed` sem confirmação explícita).
- **`src/app/components/database/PropertySettings.tsx`, `src/app/dados/mount.ts`:**
  - Troca de tipo abre painel de prévia (`data-conversion-preview="true"`) exibindo contagens, amostras antes → depois, impacto dependente e confirmação explícita (`data-action="prop-convert-ack-loss"`) quando há perda parcial.
  - Cancelar ou tentar conversão inválida mantém 100% intactos esquema e arquivos no disco. Conversão válida e confirmada aplica esquema + valores convertidos em lote único (`runAll`) preservando YAML desconhecido e atualizando `PolarisDadosView` (`mount.ts` invalida `patchRenderedTable` quando o tipo/formato da coluna muda).

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/propertyConversion.test.ts` (**7 testes**, `+7` novos):
  - Classificação `text` → `number` (válidos, vazios, `"abc"`), recusa quando todas as linhas preenchidas são incompatíveis, `text` → `date` (datas válidas vs. `"2026-02-30"`), `select` → `multiSelect` / `text`, perda `multiSelect` → `select`, bloqueio de `formula` quando há valores manuais, proteção `#357`, impacto dependente (`sourceViews`, `formulas`, `linkedViews`), roundtrip YAML omitindo defaults e guardas `#357`.
- `src/app/dados/propertyCreationAndConversion.e003.test.ts` (**3 testes**, `+3` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Criação de propriedades buscando tipo (`"number"`, `"date"` no locale `pt`), ícone (`icon:coins`), moeda (`BRL`) e fuso (`America/Sao_Paulo`); edição de `description` e abertura/fechamento pelo teclado (`Enter`, `Space`, `Escape` com `aria-describedby`/`role="tooltip"`); persistência após salvar e reabrir, e omissão no YAML ao restaurar defaults.
  2. Prévia legível de conversão exibindo contagens, amostras e impacto; recusa de conversão inválida (`all-incompatible`) e cancelamento sem mutação em disco; aplicação atômica confirmada preservando comentários/âncoras/chaves YAML desconhecidas e refletindo em `PolarisDadosView`.
  3. Recusa segura `#357` em banco com linha protegida (`E003_FUTURE_MARKER`) e traduções `en`/`pt`/`es`.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **61 arquivos de teste passados (61)**, **467 testes passados (467)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4623` módulos transformados no renderer; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,979.13 kB` | gzip `545.24 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de interface e persistência foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura do aplicativo desktop nem de cofres reais.
2. **Toolchain Rust (`rustc` / `cargo`):** não utilizada nesta entrega (sem alterações em `src-tauri/`).
3. **Semântica de data civil (`YYYY-MM-DD`) com `prop.timezone`:** como valores `date` do modelo 2.3.0 são armazenados como chaves de dia civil (`YYYY-MM-DD` sem componente de hora), `prop.timezone` é persistido em YAML de forma retrocompatível e aplicado na formatação de exibição (`formatDay`), mantendo o armazenamento `YYYY-MM-DD` compatível com o 2.3.0.
