export const EDITOR_LANGUAGES = ['vn', 'en', 'zh', 'ja', 'ko'];

function normalizeSearch(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/đ/g, 'd').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// All query words must match a name or identifier; their order need not match.
// Mixed letter/number codes such as A1 must not match A10.
export function locationSearchScore(location, query, displayName = '') {
  const normalized = normalizeSearch(query);
  if (!normalized) return 0;
  const identifier = String(location.mappedinId ?? '').toLowerCase();
  const raw = String(query).trim().toLowerCase();
  if (raw === identifier) return 4;
  const names = [displayName, ...Object.values(location.names ?? {}),
    ...Object.values(location.translations ?? {}).map(item => item?.name)].map(normalizeSearch).filter(Boolean);
  if (names.includes(normalized)) return 3;
  const tokens = normalized.split(' ');
  const words = [...names, normalizeSearch(identifier)].join(' ').split(' ');
  const matches = tokens.every(token => {
    const code = /\p{L}/u.test(token) && /\p{N}/u.test(token);
    return words.some(word => code ? word === token : word.startsWith(token));
  });
  if (matches) return names.some(name => (` ${name} `).includes(` ${normalized} `)) ? 2 : 1;
  // Preserve partial raw Mappedin ID search, without treating a short gate code as an ID fragment.
  if (raw.length >= 5 && identifier.includes(raw)) return 1;
  return -1;
}

export function toLocationEditor(source = {}) {
  const translations = {};
  for (const lang of EDITOR_LANGUAGES) {
    const alternate = lang === 'vn' ? 'vi' : lang;
    translations[lang] = {
      name: source.names != null
        ? (source.names[lang] ?? source.names[alternate] ?? '')
        : (source.translations?.[lang]?.name ?? source.translations?.[alternate]?.name ?? ''),
      description: source.descriptions != null
        ? (source.descriptions[lang] ?? source.descriptions[alternate] ?? '')
        : (source.translations?.[lang]?.description ?? source.translations?.[alternate]?.description ?? ''),
      locationDetail: source.locationDetail != null
        ? (source.locationDetail[lang] ?? source.locationDetail[alternate] ?? '')
        : (source.translations?.[lang]?.locationDetail ?? source.translations?.[alternate]?.locationDetail ?? '')
    };
  }
  return {
    ...source,
    image: source.uiImage ?? source.image ?? null,
    editorImage: source.editorImage ?? null,
    phone: source.phone ?? null,
    hours: source.openingHours ?? source.hours ?? null,
    translations
  };
}

export function diffLocationEditor(before, after) {
  const patch = {};
  for (const [editorField, apiField] of [['phone', 'phone'], ['hours', 'hours'], ['image', 'uiImage'], ['editorImage', 'editorImage']]) {
    if ((before[editorField] ?? '') !== (after[editorField] ?? '')) patch[apiField] = after[editorField] ?? null;
  }
  for (const [editorField, apiField] of [['name', 'names'], ['description', 'descriptions'], ['locationDetail', 'locationDetail']]) {
    const changed = {};
    for (const lang of EDITOR_LANGUAGES) {
      const previous = before.translations?.[lang]?.[editorField] ?? '';
      const current = after.translations?.[lang]?.[editorField] ?? '';
      if (previous !== current) changed[lang] = current;
    }
    if (Object.keys(changed).length) patch[apiField] = changed;
  }
  return patch;
}

// Translate the stable Place content projection into the existing five-language dialog.
export function applyPlaceContent(location, snapshot) {
  const content = snapshot.effective;
  const names = {}, descriptions = {}, locationDetail = {};
  for (const lang of EDITOR_LANGUAGES) {
    const key = lang.toUpperCase();
    names[lang] = content[key];
    descriptions[lang] = content[`Information${lang === 'vn' ? 'VI' : key}`];
    locationDetail[lang] = content[`LocationDetail_${key}`];
  }
  return toLocationEditor({...location, names, descriptions, locationDetail,
    phone: content.Phone, openingHours: content.OpeningHours, hours: content.OpeningHours});
}

export function toPlaceContentChanges(patch) {
  const changes = {};
  for (const [field, column] of [['phone', 'Phone'], ['hours', 'OpeningHours']]) {
    if (Object.hasOwn(patch, field)) changes[column] = patch[field] || null;
  }
  for (const lang of EDITOR_LANGUAGES) {
    const key = lang.toUpperCase();
    for (const [field, column] of [['names', key], ['descriptions', `Information${lang === 'vn' ? 'VI' : key}`], ['locationDetail', `LocationDetail_${key}`]]) {
      if (Object.hasOwn(patch[field] ?? {}, lang)) changes[column] = patch[field][lang] || null;
    }
  }
  return changes;
}
