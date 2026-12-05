import { isValidCurrencyCode, isValidLocaleTag, isValidTimeZone, PROP_TYPES } from '../../../core/model';
import type { PropType } from '../../../core/model';
import { propLabel } from '../../i18n/labels';
import { zoneOffsetLabel } from '../../zones';
import { FLAT_ICON_GROUPS, flatIconValue } from '../flatIcons';
import type { SelectOption } from '../Select';

export interface PropertyIconOption {
  readonly value: string;
  readonly name: string;
  readonly group: string;
  readonly keywords: string;
}

const TYPE_KEYWORDS: Record<PropType, string> = {
  text: 'text texto plain string',
  richText: 'richText rich text texto rico contenido enriquecido markdown paragraph list image link',
  number: 'number numero número decimal numeric currency percent percentual scale escala bar barra',
  select: 'select selecao seleção seleccion selección single choice',
  multiSelect: 'multiSelect multi-select multipla seleção selección múltiple tags',
  date: 'date data fecha calendar day civil',
  datetime: 'datetime timestamp data e hora fecha y hora timezone fuso zona horaria time',
  duration: 'duration duracao duração duracion elapsed hours minutes seconds tempo tiempo',
  createdTime: 'createdTime created criado em fecha creacion timestamp audit',
  updatedTime: 'updatedTime updated edited editado atualizado em ultima edicion modificacion timestamp',
  checkbox: 'checkbox caixa selecao casilla boolean check tick',
  url: 'url link enlace website http https contato contact',
  email: 'email e-mail correo mail address contato contact',
  phone: 'phone telefone telefono tel call mobile celular contato contact',
  file: 'file arquivo archivo attachment anexo document pdf docx media',
  image: 'image imagem imagen picture photo foto png jpg svg webp',
  relation: 'relation relacao relação relacion relación reference',
  formula: 'formula fórmula expression calculation rollup',
};

const FALLBACK_CURRENCIES = [
  'AUD',
  'BRL',
  'CAD',
  'CHF',
  'CNY',
  'EUR',
  'GBP',
  'INR',
  'JPY',
  'MXN',
  'NOK',
  'NZD',
  'SEK',
  'USD',
  'ZAR',
];

const FALLBACK_TIME_ZONES = [
  'America/Los_Angeles',
  'America/New_York',
  'America/Sao_Paulo',
  'America/Toronto',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Europe/Berlin',
  'Europe/London',
  'Europe/Paris',
  'UTC',
];

type CatalogKey = 'currency' | 'timeZone';
type IntlWithSupportedValues = typeof Intl & {
  supportedValuesOf?: (key: CatalogKey) => string[];
};

function supportedValues(key: CatalogKey, fallback: readonly string[]): string[] {
  try {
    const values = (Intl as IntlWithSupportedValues).supportedValuesOf?.(key);
    return [...new Set([...(values ?? []), ...fallback])].sort((a, b) => a.localeCompare(b));
  } catch {
    return [...fallback].sort((a, b) => a.localeCompare(b));
  }
}

export function propertyTypeOptions(): Array<SelectOption<PropType>> {
  return PROP_TYPES.map((type) => ({
    value: type,
    label: propLabel(type),
    keywords: `${type} ${TYPE_KEYWORDS[type]}`,
  }));
}

export function currencyCatalogCodes(): string[] {
  return supportedValues('currency', FALLBACK_CURRENCIES);
}

export function timeZoneCatalogCodes(): string[] {
  return supportedValues('timeZone', FALLBACK_TIME_ZONES);
}

export function currencyCatalog(
  locale: string,
  codes: readonly string[] = currencyCatalogCodes(),
): Array<SelectOption<string>> {
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([locale], { type: 'currency' });
  } catch {
    // Keep code-only display when locale DisplayNames is unavailable.
  }

  return [...new Set(codes)]
    .filter((code) => isValidCurrencyCode(code))
    .sort((a, b) => a.localeCompare(b))
    .map((code) => {
      const detail = names?.of(code) ?? code;
      return {
        value: code,
        label: code,
        detail,
        keywords: `${code} ${detail}`,
      };
    });
}

export function timeZoneCatalog(
  codes: readonly string[] = timeZoneCatalogCodes(),
): Array<SelectOption<string>> {
  return [...new Set(codes)]
    .filter((zone) => isValidTimeZone(zone))
    .sort((a, b) => a.localeCompare(b))
    .map((zone) => {
      const city = zone.split('/').at(-1)?.replaceAll('_', ' ') ?? zone;
      let offset = '';
      try {
        offset = zoneOffsetLabel(zone);
      } catch {
        // Ignore offset lookup failure for unusual zone names.
      }
      const detail = offset ? `${city} · ${offset}` : city;
      return {
        value: zone,
        label: zone,
        detail,
        keywords: `${zone} ${city} ${offset}`,
      };
    });
}

const FALLBACK_LOCALES = [
  'de-DE',
  'en-GB',
  'en-US',
  'es-ES',
  'es-MX',
  'fr-FR',
  'it-IT',
  'ja-JP',
  'ko-KR',
  'nl-NL',
  'pt-BR',
  'pt-PT',
  'zh-CN',
];

export function localeCatalogCodes(): string[] {
  return [...FALLBACK_LOCALES];
}

export function localeCatalog(
  uiLocale: string,
  codes: readonly string[] = localeCatalogCodes(),
): Array<SelectOption<string>> {
  let langNames: Intl.DisplayNames | null = null;
  let regionNames: Intl.DisplayNames | null = null;
  try {
    langNames = new Intl.DisplayNames([uiLocale], { type: 'language' });
    regionNames = new Intl.DisplayNames([uiLocale], { type: 'region' });
  } catch {
    // Keep tag-only display when locale DisplayNames is unavailable.
  }

  return [...new Set(codes)]
    .filter((tag) => isValidLocaleTag(tag))
    .sort((a, b) => a.localeCompare(b))
    .map((tag) => {
      const [lang, region] = tag.split('-');
      const langLabel = lang ? langNames?.of(lang) : undefined;
      const regionLabel = region ? regionNames?.of(region) : undefined;
      const detail =
        langLabel && regionLabel
          ? `${langLabel} (${regionLabel})`
          : langLabel ?? tag;
      return {
        value: tag,
        label: tag,
        detail,
        keywords: `${tag} ${detail}`,
      };
    });
}

export function withCurrentCatalogOption(
  options: readonly SelectOption<string>[],
  current: string,
  detail?: string,
): Array<SelectOption<string>> {
  if (!current || options.some((option) => option.value === current)) return [...options];
  const canonical = options.find((option) => option.value.toLowerCase() === current.toLowerCase());
  const currentDetail = canonical?.detail ?? detail;
  return [
    ...options,
    {
      value: current,
      label: current,
      ...(currentDetail ? { detail: currentDetail } : {}),
    },
  ];
}

export function propertyIconCatalog(): PropertyIconOption[] {
  const seen = new Set<string>();
  const items: PropertyIconOption[] = [];
  for (const [group, names] of Object.entries(FLAT_ICON_GROUPS)) {
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      const value = flatIconValue(name, false, null);
      items.push({
        value,
        name,
        group,
        keywords: `${name} ${name.replaceAll('-', ' ')} ${group}`,
      });
    }
  }
  return items;
}
