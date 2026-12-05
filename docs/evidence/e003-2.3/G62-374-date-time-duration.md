# E003-G62 (#374) — Data Civil, Data e Hora com Fuso, Duração, Criado em e Última Edição

**Ticket:** `#374` — E003 · Editar data, hora e duração em propriedade manual  
**Grupo:** `E003-G62` (P1 · 2 pontos · Família `#197` · Especificação `#354` · Contrato `PAR-016`)  
**Branch / Base:** `e003/integrated-2.3` sobre `E003-G61` (`dfa76ae`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Modelo, Validação Temporal/Duração, Persistência YAML e Guardas `#357` (`PAR-016`)
- **`src/core/model.ts`:**
  - Adiciona os tipos `datetime`, `duration`, `createdTime` e `updatedTime` a `PropType` e `PROP_TYPES`.
  - Adiciona `DurationUnit` (`'seconds' | 'minutes' | 'hours' | 'days'`), `DURATION_UNITS` e o campo opcional `durationUnit?: DurationUnit` em `PropDef` (omitido quando padrão composto automático).
- **`src/core/dateTimeDuration.ts`:**
  - **Data civil (`date`):** `isValidCivilDate` valida datas reais de calendário (rejeitando `2026-02-30` e `2025-02-29`) e `formatCivilDate` formata `YYYY-MM-DD` em `UTC` sem deslocamento de fuso.
  - **Timestamp com fuso (`datetime`):** `isValidIsoDateTime`, `zonedWallClockToUtcMs`, `parseDateTimeInput`, `formatDateTimeForInput`, `formatTimestampDisplay` e `dateTimeCalendarDay` armazenam timestamps ISO UTC (`...Z`), exibem e editam conforme `prop.timezone` (ou fuso do sistema quando omitido) e preservam o mesmo instante em roundtrips entre fusos distintos (ex.: `UTC` ↔ `America/Sao_Paulo` ↔ `Asia/Tokyo`).
  - **Duração (`duration`):** `parseDurationInput`, `validateDurationValue` e `formatDuration` aceitam formatos legíveis (`1h 30m`, `90m`, `01:30:00`, `45s`, etc.), armazenam segundos canônicos não negativos e rejeitam valores negativos, relógios inválidos (`01:75:00`), texto malformado e estouro acima de `MAX_DURATION_SECONDS`.
- **`src/core/migrations.ts`, `src/core/vault/pageFile.ts`, `src/core/vault/compatibility.ts`, `src/core/propertyConversion.ts`:**
  - `normalizeProp` e `databaseToYaml` normalizam e persistem `timezone` (para `date`, `datetime`, `createdTime` e `updatedTime`) e `durationUnit` (para `duration`), omitindo defaults no YAML.
  - `compatibility.ts` inclui `durationUnit` em `PROPERTY_KEYS` e valida `timezone`/`durationUnit` nos guardas `#357`.
  - `pageFile.ts` nunca grava `createdTime`/`updatedTime` no frontmatter das linhas (`writeProperty` retorna `undefined` e `takeProperties` os ignora como campos computados de `page.createdAt`/`page.updatedAt`), e valida `date`, `datetime` e `duration` na leitura/escrita.
  - `propertyConversion.ts` e `database.ts` suportam conversões, ordenação, filtros, fórmulas (`formula.ts`), busca e `displayPropertyId` para os novos tipos.

### 1.2 Origem (`DatabaseView`), View Vinculada (`PolarisDadosView`) e Contratos de Dados
- **`src/core/commands.ts`, `src/app/plugins/dataApi.ts`, `src/app/plugins/providerDataScope.ts`, `src/storage/pilotData.ts`, `src/storage/session.ts`:**
  - `commands.ts` valida valores de `date`, `datetime`, `duration` e bloqueia escrita em `createdTime`/`updatedTime`.
  - `DataApiRow` expõe `createdAt` e `updatedAt`; `DataApi` e `ProviderDataScope` adicionam `patchDateCell` e `patchDurationCell`; `WorkspaceSession.patchPilotDataCell` valida e grava `date`/`datetime`/`duration`, mantendo `createdTime`/`updatedTime` somente leitura e incluídos no fingerprint reativo do banco.
- **`src/app/components/database/` (`formatCatalogs.ts`, `PropertyValue.tsx`, `PropertySettings.tsx`, `FormView.tsx`, `BulkEdit.tsx`, `DatabaseView.tsx`, `TimelineView.tsx`):**
  - Criação pesquisável e configurações por propriedade (`timezone` para temporais e `durationUnit` para duração), `DateTimeCell` e `DurationCell` com validação inline e feedback acessível (`role="alert"`), `createdTime`/`updatedTime` somente leitura, suporte em `FormView`, `BulkEdit`, `CalendarView` e `TimelineView`.
- **`src/app/dados/` (`mount.ts`, `formulas.ts`, `linkedView.ts`, `linkedViewFilters.ts`, `locale.ts`) & `src/app/i18n/` (`labels.ts`, `locales/{en,pt,es}.ts`):**
  - Edição e exibição alinhadas na `PolarisDadosView`, filtros salvos (`eq`/`neq`/`before`/`after` para temporais e `eq`/`neq`/`gt`/`gte`/`lt`/`lte` com parsing de duração para `duration`), `evaluateCell` para `createdTime`/`updatedTime`, e traduções completas em `pt`, `en` e `es`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- **`src/app/dados/dateTimeDuration.e003.test.ts` (4 testes em `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):**
  1. Separação entre data civil (`date` `YYYY-MM-DD` sem deslocamento de fuso) e `datetime` com fuso explícito, incluindo troca de fuso em tempo real via `PropertySettings` (`UTC` → `America/Sao_Paulo` → `Asia/Tokyo`), edição de wall-clock e roundtrip exato para o mesmo instante UTC sem drift.
  2. Validação de limites rejeitando datas civis inválidas (`2026-02-30`, `2025-02-29`) e durações inválidas/negativas (`-15m`, `-1h`, `01:75:00`, overflow) e bloqueando mutação em `createdTime`/`updatedTime` no core, `session.patchPilotDataCell`, Origem (`DatabaseView`) e `PolarisDadosView`.
  3. Edição ponta a ponta de `date`, `datetime` e `duration` (`01:45:00`, `2h 15m`) na Origem e na `PolarisDadosView`, preservação de `createdTime` sem sobrescrita ao editar e atualização de `updatedTime`, persistência YAML preservando comentários/âncoras/chaves desconhecidas e reabertura limpa sem drift.
  4. Preservação sem regressão de tarefas recorrentes (`🔁 every week`) e templates recorrentes (`repeat: daily`) oficiais 2.3.0, guardas `#357`, catálogo pesquisável, conversão `date` → `datetime`, `FormView`, `BulkEdit`, filtros salvos (`evaluateSavedFilterGroups`) e traduções `pt`/`en`/`es`.
- **`src/core/vault/compatibility.test.ts`:**
  - Ampliação do esquema compatível com propriedades `datetime` (`timezone`), `duration` (`durationUnit`), `createdTime` (`timezone`) e `updatedTime`.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **64 arquivos de teste passados (64)**, **481 testes passados (481)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4626` módulos transformados no renderer em `7.20s`; `468` módulos transformados no MCP em `225ms`, `dist-mcp/index.js` `1,995.76 kB` | gzip `548.94 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de UI e persistência foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura do aplicativo empacotado nem de cofres reais do usuário.
2. **Entrada de data/hora na célula:** o editor inline de `datetime` utiliza `<input type="text">` (`YYYY-MM-DD HH:mm` / `YYYY-MM-DDTHH:mm` ou offset ISO explícito) em vez de `<input type="datetime-local">` nativo para preservar entradas parciais/inválidas até a validação explícita sem que o controle do navegador zere o rascunho silenciosamente.

---

## 5. Adendo Pós-Revisão — Bug A (`TimelineView.tsx`)

- **`src/app/components/database/TimelineView.tsx`:**
  - Adicionado o helper puro exportado `timelineValueForDay(day, prop, existingValue?)`, que mantém `YYYY-MM-DD` (`dateKey`) para `date` e converte para timestamp ISO UTC (`...Z`) no fuso da propriedade (`prop.timezone`) para `datetime`, preservando o horário local (`HH:mm` ou `HH:mm:ss` via `formatDateTimeForInput`) quando há timestamp ISO válido existente ou usando `09:00` como padrão quando ausente (`unplaced` / `endProp` vazio).
  - Atualizado `saveSpan` para receber `row`, `startProp` e `endProp`, formatando início e fim individualmente via `timelineValueForDay`.
  - Atualizado o handler de itens `unplaced` para despachar `{ [startProp.id]: timelineValueForDay(new Date(), startProp) }`.
- **`src/app/dados/dateTimeDuration.e003.test.ts` (5º teste):**
  - Cobertura de regressão para `timelineValueForDay`, drag (`move`, `start`, `end`) em timeline `datetime` com fusos explícitos (`America/Sao_Paulo` / `Asia/Tokyo`), posicionamento de linha `unplaced` e combinações mistas (`date` + `datetime` e `datetime` + `date`), validando os valores resultantes contra `applyCommand` (`page.setProperties`).
