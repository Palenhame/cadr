import type { VideoPlatform, VideoSearchResult } from './types.ts';

export interface AnalyzedQuery {
  rawQuery: string;
  normalized: string;
  catalogQuery: string;
  videoQuery: string;
  seasonNumber?: number;
  episodeNumber?: number;
  coreTerms: string[];
  coreStems: string[];
  wantsMetaVideo: boolean;
  wantsAllEpisodes: boolean;
}

export interface ScoredCandidate {
  result: VideoSearchResult;
  extraText?: string;
}

export interface RelevanceScore {
  score: number;
  matchedCoreCount: number;
  matchedInTitle: number;
  passes: boolean;
}

const ORDINAL_TO_NUM: Record<string, number> = {
  первый: 1,
  первого: 1,
  первом: 1,
  первому: 1,
  первая: 1,
  первую: 1,
  первой: 1,
  второй: 2,
  второго: 2,
  втором: 2,
  второму: 2,
  вторая: 2,
  вторую: 2,
  третий: 3,
  третьего: 3,
  третьем: 3,
  третья: 3,
  третью: 3,
  четвертый: 4,
  четвертого: 4,
  четвертом: 4,
  четвертая: 4,
  пятый: 5,
  пятого: 5,
  пятом: 5,
  пятая: 5,
  шестой: 6,
  шестого: 6,
  седьмой: 7,
  седьмого: 7,
  восьмой: 8,
  восьмого: 8,
  девятый: 9,
  девятого: 9,
  десятый: 10,
  десятого: 10,
};

const ORDINAL_PATTERN = Object.keys(ORDINAL_TO_NUM).join('|');

const STOP_WORDS = new Set([
  'и',
  'в',
  'во',
  'на',
  'с',
  'со',
  'к',
  'ко',
  'по',
  'от',
  'до',
  'из',
  'у',
  'о',
  'об',
  'обо',
  'про',
  'для',
  'без',
  'под',
  'над',
  'при',
  'за',
  'не',
  'ни',
  'но',
  'а',
  'или',
  'как',
  'что',
  'это',
  'все',
  'всё',
  'всех',
  'весь',
  'вся',
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'and',
  'or',
  'from',
  'by',
  'at',
  'is',
  'watch',
  'online',
  'free',
  'full',
  'hd',
]);

const STREAMING_FILLER_WORDS = new Set([
  'смотреть',
  'онлайн',
  'бесплатно',
  'рекламы',
  'хорошем',
  'качестве',
  'подряд',
  'озвучка',
  'озвучке',
  'субтитры',
  'субтитрами',
  'дубляж',
  'дубляже',
  'серии',
  'серия',
  'серий',
  'сезон',
  'сезона',
  'сезоне',
  'сезонов',
  'сезоны',
  'season',
  'episode',
  'episodes',
  'sub',
  'dub',
  '1080p',
  '720p',
  '480p',
  '4k',
  'hd',
  'fullhd',
]);

const CATEGORY_WORDS = new Set([
  'аниме',
  'сериал',
  'мультфильм',
  'мультик',
  'видео',
  'ролик',
  'anime',
  'series',
  'video',
]);

const META_VIDEO_RE =
  /(?:обзор|пересказ|анонс|дата\s+выхода|трейлер|тизер|реакци|переозвучк|озвучка\s+\d|глав[аы]?|манг[аиуе]|рекап|разбор|спойлер|мнение|критика|рецензи|опенинг|эндинг|саундтрек|клип|эдит|амв|прохождени|игрофильм|катсцен|геймплей|review|recap|trailer|teaser|reaction|opening|ending|ost|amv|edit|walkthrough|gameplay|cutscene|летсплей|letsplay|челлендж|влог|киногрех|тогда\s+и?\s*сейчас|смешн(?:ой|ая)\s+(?:перевод|озвучк)|как\s+снимали|вырезанн(?:ые|ая)\s+сцен|пасхалк|асмр|asmr)/i;

const GAMING_JUNK_RE =
  /(?:\(\s*(?:pc|пк|ps[1-5]|xbox|switch|android|ios)\s*\)|gamechannel|gameplay|letsplay|walkthrough|playthrough|(?<![\p{L}\p{N}])(?:летсплей|let's\s+play|прохождени\p{L}*|проходим|игрофильм|игровой\s+фильм|катсцен\p{L}*|геймплей|просто\s+играю|играю\s+в|играем\s+в|обзор\s+игр\p{L}*|майнкрафт|minecraft|роблокс|roblox|гта|gta\s*[0-9v]?)(?![\p{L}\p{N}]))/iu;

const CLICKBAIT_JUNK_RE =
  /(?:badcomedian|тогда\s+и?\s*сейчас|как\s+изменились|реакци[ияюей]|челлендж|challenge|(?<![\p{L}\p{N}])влог\p{L}*|vlog|киногрех\p{L}*|все\s+проколы|смешн(?:ой|ая|ые)\s+(?:перевод|озвучк|момент)|переозвучк\p{L}*|пароди[яию]|прикол[ыа]?|нарезк[аиу]|лучшие\s+момент|вырезанн(?:ые|ая)\s+сцен|как\s+снимали|за\s+кадром|архивн(?:ые|ая)\s+видеозапис|факты\s+о|пасхалк\p{L}*|теори[ияй]\s+о|объяснени[ея]\s+концовк|разбор\s+сюжет|краткий\s+пересказ|(?<![\p{L}\p{N}])(?:asmr|асмр|бобы|конфеты|распаковк\p{L}*|unboxing|интервью|подкаст|репортаж|новости|dw\s*\(на\s+русском\)|аудиокниг\p{L}*|audiobook)(?![\p{L}\p{N}]))/iu;

const FREEFORM_CATEGORY_RE =
  /(?<![\p{L}\p{N}])(?:сериал[а-я]*|фильм[а-я]*|кино|мультфильм[а-я]*|мультик[а-я]*|мультсериал[а-я]*|аниме|дорам[а-я]*|шоу|передач[а-я]*|movie|series|anime|cartoon)(?![\p{L}\p{N}])/iu;

const FREEFORM_PREPOSITION_RE =
  /(?<![\p{L}\p{N}])(?:про|где|котор(?:ый|ая|ое|ые|ого|ой|ом|ым|ых)|как\s+называется|подскажи|напомни|вспомни|типа|похож(?:ий|ая|ее|ие)|с\s+участием|в\s+главной\s+роли|главн(?:ый|ая)\s+геро[йя]|о\s+том\s+как|про\s+то\s+как|about|where|featuring|starring)(?![\p{L}\p{N}])/iu;

const FREEFORM_DESCRIPTOR_RE =
  /(?<![\p{L}\p{N}])(?:современн\p{L}*|стар(?:ый|ая|ое|ые|ого)|нов(?:ый|ая|ое|ые|ого)|британск\p{L}*|английск\p{L}*|американск\p{L}*|корейск\p{L}*|японск\p{L}*|русск\p{L}*|советск\p{L}*|турецк\p{L}*|французск\p{L}*|немецк\p{L}*|испанск\p{L}*|китайск\p{L}*|детективн\p{L}*|комедийн\p{L}*|фантастическ\p{L}*|историческ\p{L}*|романтическ\p{L}*|страшн\p{L}*|смешн\p{L}*|грустн\p{L}*|популярн\p{L}*|известн\p{L}*|легендарн\p{L}*|культов\p{L}*|лучш\p{L}*|modern|british|korean|japanese|detective)(?![\p{L}\p{N}])/iu;

const ALL_EPISODES_TITLE_RE =
  /(?<![\p{L}\p{N}])(?:вс[её][кх]?\s+сери\p{L}*|сери[ияй]\s+подряд|вс[её]\s+сезон\p{L}*|полн(?:ый|ые)\s+сезон\p{L}*|вс[её]\s+част[ией]|вс[её]\s+выпуск\p{L}*|марафон|all\s+episodes|full\s+season|1\s*[-–—]\s*(?:1\d|[2-9]\d+)\s*сери\p{L}*)(?![\p{L}\p{N}])/iu;

const SINGLE_EPISODE_TITLE_RE =
  /(?:(?<![\p{L}\p{N}])(?:\d{1,3}\s*(?:-?[яй]\s*)?сери(?:я|ю|и)|сери(?:я|и)\s*\d{1,3}|эпизод\s*\d{1,3}|\d{1,3}\s*эпизод|выпуск\s*\d{1,3}|\d{1,3}\s*выпуск)(?![\p{L}\p{N}])|\bs\d{1,2}e\d{1,3}\b|\bep(?:isode)?\.?\s*\d{1,3}\b)/iu;

const MULTI_EPISODE_RANGE_RE =
  /(?:(?<![\p{L}\p{N}])\d{1,3}\s*[-–—]\s*\d{1,3}\s*(?:сери|выпуск|эпизод)|(?<![\p{L}\p{N}])(?:сери\p{L}*|выпуск\p{L}*|эпизод\p{L}*)\s*\d{1,3}\s*[-–—]\s*\d{1,3}(?![\p{L}\p{N}]))/iu;

/**
 * Detects natural-language / free-form descriptive queries where the user describes
 * what they are looking for instead of typing an exact official title
 * (e.g. "сериал с шерлоком холмсом современный", "аниме про девушку которая разбирается в ядах").
 */
export function isFreeFormDescriptiveQuery(rawQuery: string): boolean {
  const norm = normalizeText(rawQuery);
  if (!norm) return false;
  const tokens = tokenizeText(norm);
  if (tokens.length < 3) return false;

  const hasCategory = FREEFORM_CATEGORY_RE.test(norm);
  const hasPreposition = FREEFORM_PREPOSITION_RE.test(norm);
  const hasDescriptor = FREEFORM_DESCRIPTOR_RE.test(norm);

  if (hasPreposition && (hasCategory || tokens.length >= 4)) return true;
  if (hasCategory && hasDescriptor) return true;
  if (hasCategory && /(?<![\p{L}\p{N}])(?:с|со|о|об|про)(?![\p{L}\p{N}])/iu.test(norm) && tokens.length >= 4) {
    return true;
  }
  if (hasCategory && tokens.length >= 5) return true;
  return false;
}

/**
 * Identifies playlists, anime catalogs with multiple episodes, and full-season
 * "все серии" / marathon compilations that should rank above individual episodes.
 */
export function isAllEpisodesCollection(item: VideoSearchResult): boolean {
  if (item.hasEpisodes && (item.episodesCount === undefined || item.episodesCount >= 2)) {
    return true;
  }
  const titleNorm = normalizeText(item.title || '');
  if (ALL_EPISODES_TITLE_RE.test(titleNorm)) {
    return true;
  }
  const dur = item.durationSeconds ?? 0;
  if (
    dur >= 5400 &&
    /(?<![\p{L}\p{N}])(?:сезон|сери[ияй]|сборник|подряд)(?![\p{L}\p{N}])/iu.test(titleNorm) &&
    !SINGLE_EPISODE_TITLE_RE.test(titleNorm)
  ) {
    return true;
  }
  return false;
}

/**
 * Identifies an individual episode card (e.g. "1 сезон 1 серия", "Серия 5", "S01E02")
 * rather than a multi-episode playlist or full-season compilation.
 */
export function isIndividualEpisode(item: VideoSearchResult): boolean {
  if (isAllEpisodesCollection(item)) return false;
  const titleNorm = normalizeText(item.title || '');
  if (MULTI_EPISODE_RANGE_RE.test(titleNorm)) return false;
  if (SINGLE_EPISODE_TITLE_RE.test(titleNorm)) return true;
  return false;
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function collapseFuzzyKey(token: string): string {
  return token
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/э/g, 'е')
    .replace(/(.)\1+/gu, '$1');
}

function isWithinEditDistanceOne(a: string, b: string): boolean {
  if (a === b) return true;
  const lenDiff = Math.abs(a.length - b.length);
  if (lenDiff > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      if (a.length > b.length) {
        i += 1;
      } else if (b.length > a.length) {
        j += 1;
      } else {
        i += 1;
        j += 1;
      }
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function tokenizeText(text: string): string[] {
  const normalized = normalizeText(text).replace(/-/g, ' ');
  if (!normalized) return [];
  return normalized.split(' ').filter((token) => token.length > 0);
}

/**
 * Lightweight Russian & English stemmer that preserves a >= 4 character root
 * so Russian case/number inflections match reliably (e.g. "фармацевта" <-> "фармацевт",
 * "титанов" <-> "титан", "электромобилей" <-> "электромобиль").
 */
export function stemToken(raw: string): string {
  const token = raw.toLowerCase().replace(/ё/g, 'е').trim();
  if (token.length <= 4) return token;

  // Cyrillic inflection stripping (longest suffixes first)
  if (/^[а-я]+$/.test(token)) {
    const ruSuffixes = [
      'остью',
      'иями',
      'ями',
      'ами',
      'ого',
      'его',
      'ому',
      'ему',
      'ыми',
      'ими',
      'иях',
      'ах',
      'ях',
      'ов',
      'ев',
      'ей',
      'ой',
      'ий',
      'ый',
      'ая',
      'яя',
      'ое',
      'ее',
      'ые',
      'ие',
      'ом',
      'ем',
      'ам',
      'ям',
      'ую',
      'юю',
      'ию',
      'ия',
      'ии',
      'а',
      'я',
      'у',
      'ю',
      'ы',
      'и',
      'е',
      'о',
      'ь',
    ];
    for (const suffix of ruSuffixes) {
      if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
        return token.slice(0, token.length - suffix.length);
      }
    }
    return token;
  }

  // English suffix stripping
  if (/^[a-z]+$/.test(token)) {
    for (const suffix of ['ing', 'ies', 'es', 'ed', 's']) {
      if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
        return token.slice(0, token.length - suffix.length);
      }
    }
  }

  return token;
}

function parseNumberOrOrdinal(raw: string): number | undefined {
  const clean = raw.toLowerCase().replace(/ё/g, 'е').trim();
  if (ORDINAL_TO_NUM[clean] !== undefined) {
    return ORDINAL_TO_NUM[clean];
  }
  const digitMatch = clean.match(/^(\d+)(?:-?[йяе])?$/u);
  if (digitMatch?.[1]) {
    const num = Number(digitMatch[1]);
    return Number.isFinite(num) && num > 0 && num <= 30 ? num : undefined;
  }
  return undefined;
}

/**
 * Parses a user search query into:
 * - catalogQuery: clean title for anime/media catalogs (e.g. "монолог фармацевта")
 * - videoQuery: normalized query for video hostings (e.g. "монолог фармацевта 1 сезон")
 * - seasonNumber / episodeNumber: extracted modifiers
 * - coreTerms / coreStems: content tokens required for relevance matching
 */
export function analyzeSearchQuery(rawQuery: string): AnalyzedQuery {
  const trimmed = rawQuery.trim().replace(/\s+/g, ' ');
  const normalized = normalizeText(trimmed);
  const wantsMetaVideo = META_VIDEO_RE.test(normalized);
  const wantsAllEpisodes =
    /(?<![\p{L}\p{N}])(?:все\s+серии|серии\s+подряд|все\s+части|полностью|марафон)(?![\p{L}\p{N}])/iu.test(
      normalized,
    );

  let working = normalized;
  let seasonNumber: number | undefined;
  let episodeNumber: number | undefined;

  const WB_START = '(?<![\\p{L}\\p{N}])';
  const WB_END = '(?![\\p{L}\\p{N}])';

  // 1. Extract Russian ordinal or numeric season phrases
  const seasonPatterns: RegExp[] = [
    new RegExp(`${WB_START}(${ORDINAL_PATTERN})\\s+сезон(?:а|е|у|ы|ов)?${WB_END}`, 'iu'),
    new RegExp(`${WB_START}(\\d{1,2})(?:-?[йяе])?\\s*сезон(?:а|е|у|ы|ов)?${WB_END}`, 'iu'),
    new RegExp(`${WB_START}сезон(?:а|е|у)?\\s*(\\d{1,2})${WB_END}`, 'iu'),
    new RegExp(`${WB_START}сезон(?:а|е|у)?\\s*(${ORDINAL_PATTERN})${WB_END}`, 'iu'),
    /\bseason\s*(\d{1,2})\b/i,
    /\b(\d{1,2})(?:st|nd|rd|th)?\s*season\b/i,
    /\bs0?(\d{1,2})\b/i,
  ];

  for (const pattern of seasonPatterns) {
    const match = working.match(pattern);
    if (match?.[1]) {
      const parsed = parseNumberOrOrdinal(match[1]);
      if (parsed) {
        seasonNumber = parsed;
        working = working.replace(match[0], ' ');
        break;
      }
    }
  }

  // 2. Extract episode phrases
  const episodePatterns: RegExp[] = [
    new RegExp(`${WB_START}(${ORDINAL_PATTERN})\\s+сери(?:я|и|ю|й|ей)${WB_END}`, 'iu'),
    new RegExp(`${WB_START}(\\d{1,4})(?:-?[йяе])?\\s*сери(?:я|и|ю|й|ей)${WB_END}`, 'iu'),
    new RegExp(`${WB_START}сери(?:я|и|ю|й|ей)\\s*(\\d{1,4})${WB_END}`, 'iu'),
    /\b(?:ep|episode)\s*(\d{1,4})\b/i,
  ];

  for (const pattern of episodePatterns) {
    const match = working.match(pattern);
    if (match?.[1]) {
      const parsed = parseNumberOrOrdinal(match[1]);
      if (parsed) {
        episodeNumber = parsed;
        working = working.replace(match[0], ' ');
        break;
      }
    }
  }

  // 3. Remove common streaming filler phrases ("все серии подряд", "смотреть онлайн бесплатно", etc.)
  working = working
    .replace(/(?<![\p{L}\p{N}])все\s+серии(?:\s+подряд)?(?![\p{L}\p{N}])/giu, ' ')
    .replace(/(?<![\p{L}\p{N}])в\s+хорошем\s+качестве(?![\p{L}\p{N}])/giu, ' ')
    .replace(/(?<![\p{L}\p{N}])без\s+рекламы(?![\p{L}\p{N}])/giu, ' ')
    .replace(/(?<![\p{L}\p{N}])смотреть\s+онлайн(?:\s+бесплатно)?(?![\p{L}\p{N}])/giu, ' ');

  const workingTokens = tokenizeText(working);
  const withoutStreamingFiller = workingTokens.filter(
    (t) => !STREAMING_FILLER_WORDS.has(t),
  );
  const withoutCategoryWords = withoutStreamingFiller.filter(
    (t) => !CATEGORY_WORDS.has(t),
  );

  // Preserve category words if removing them leaves nothing meaningful
  const catalogTokens =
    withoutCategoryWords.filter((t) => !STOP_WORDS.has(t)).length > 0
      ? withoutCategoryWords
      : withoutStreamingFiller.length > 0
        ? withoutStreamingFiller
        : tokenizeText(normalized);

  const catalogQuery = catalogTokens.join(' ').trim() || normalized;

  // Build videoQuery for VK/Rutube: core title + numeric season/episode
  const videoParts = [catalogQuery];
  if (seasonNumber !== undefined) {
    videoParts.push(`${seasonNumber} сезон`);
  }
  if (episodeNumber !== undefined) {
    videoParts.push(`${episodeNumber} серия`);
  }
  const videoQuery = videoParts.join(' ').trim();

  // Extract meaningful core terms for strict relevance filtering
  let coreTerms = catalogTokens.filter((token) => {
    if (STOP_WORDS.has(token) || STREAMING_FILLER_WORDS.has(token)) return false;
    if (token.length >= 2) return true;
    return /^\d$/.test(token);
  });

  if (coreTerms.length === 0) {
    coreTerms = tokenizeText(normalized).filter((t) => t.length >= 2);
  }
  if (coreTerms.length === 0 && normalized) {
    coreTerms = [normalized];
  }

  // Deduplicate coreTerms while preserving order
  const uniqueCoreTerms: string[] = [];
  const seenTerms = new Set<string>();
  for (const term of coreTerms) {
    if (!seenTerms.has(term)) {
      seenTerms.add(term);
      uniqueCoreTerms.push(term);
    }
  }

  const coreStems = uniqueCoreTerms.map(stemToken);

  return {
    rawQuery: trimmed,
    normalized,
    catalogQuery,
    videoQuery,
    seasonNumber,
    episodeNumber,
    coreTerms: uniqueCoreTerms,
    coreStems,
    wantsMetaVideo,
    wantsAllEpisodes,
  };
}

function tokenMatches(queryTerm: string, queryStem: string, candToken: string): boolean {
  if (candToken === queryTerm) return true;
  const qFuzzy = collapseFuzzyKey(queryTerm);
  const cFuzzy = collapseFuzzyKey(candToken);
  if (qFuzzy === cFuzzy) return true;
  if (queryTerm.length <= 3) {
    return candToken === queryTerm;
  }
  const candStem = stemToken(candToken);
  if (candStem === queryStem) return true;
  const qStemFuzzy = collapseFuzzyKey(queryStem);
  const cStemFuzzy = collapseFuzzyKey(candStem);
  if (qStemFuzzy === cStemFuzzy) return true;
  if (queryStem.length >= 4 && candToken.startsWith(queryStem)) return true;
  if (candStem.length >= 4 && queryTerm.startsWith(candStem)) return true;
  if (qStemFuzzy.length >= 4 && cFuzzy.startsWith(qStemFuzzy)) return true;
  if (cStemFuzzy.length >= 4 && qFuzzy.startsWith(cStemFuzzy)) return true;
  if (qStemFuzzy.length >= 5 && cStemFuzzy.length >= 5 && isWithinEditDistanceOne(qStemFuzzy, cStemFuzzy)) {
    return true;
  }
  return false;
}

function isCatalogPlatform(platform: VideoPlatform): boolean {
  return (
    platform === 'anilibria' ||
    platform === 'animevost' ||
    platform === 'animego' ||
    platform === 'anime365' ||
    platform === 'anime'
  );
}

export function detectTitleSeason(
  title: string,
  platform: VideoPlatform,
): number | 'implicit_1' | undefined {
  const norm = normalizeText(title);
  const WB_START = '(?<![\\p{L}\\p{N}])';
  const WB_END = '(?![\\p{L}\\p{N}])';

  const explicitPatterns: RegExp[] = [
    new RegExp(`${WB_START}(${ORDINAL_PATTERN})\\s+сезон(?:а|е|у)?${WB_END}`, 'iu'),
    new RegExp(`${WB_START}(\\d{1,2})(?:-?[йяе])?\\s*сезон(?:а|е|у)?${WB_END}`, 'iu'),
    new RegExp(`${WB_START}сезон(?:а|е|у)?\\s*(\\d{1,2})${WB_END}`, 'iu'),
    /\bseason\s*(\d{1,2})\b/i,
    /\b(\d{1,2})(?:st|nd|rd|th)?\s*season\b/i,
    /\bs0?(\d{1,2})\b/i,
  ];

  for (const pattern of explicitPatterns) {
    const match = norm.match(pattern);
    if (match?.[1]) {
      const parsed = parseNumberOrOrdinal(match[1]);
      if (parsed) return parsed;
    }
  }

  if (isCatalogPlatform(platform)) {
    // e.g. "Монолог фармацевта 2", "Монолог фармацевта 3 | Часть 2", "Атака титанов 2"
    const trailingSeason = norm.match(/\s([2-9])(?:\s+(?:часть|part|тв|tv)(?![\p{L}\p{N}]).*)?$/iu);
    if (trailingSeason?.[1]) {
      return Number(trailingSeason[1]);
    }
    const isMovieOrSpecial = /(?<![\p{L}\p{N}])(?:фильм|movie|ova|ona|спешл|special|ова)(?![\p{L}\p{N}])/iu.test(norm);
    if (!isMovieOrSpecial) {
      return 'implicit_1';
    }
  }

  return undefined;
}

function titleMatchesEpisode(title: string, episodeNumber: number): boolean {
  const norm = normalizeText(title);
  // Exact episode mention: "5 серия", "серия 5", "ep 5"
  const exactRe = new RegExp(
    `(?:(?<![\\p{L}\\p{N}])${episodeNumber}\\s*сери|(?<![\\p{L}\\p{N}])сери[яиюй]+\\s*${episodeNumber}(?![\\p{L}\\p{N}])|\\bep(?:isode)?\\s*0?${episodeNumber}\\b)`,
    'iu',
  );
  if (exactRe.test(norm)) return true;

  // Episode range mention: "1-4 серии", "15-24 серии"
  const ranges = norm.matchAll(/(?<![\p{L}\p{N}])(\d{1,4})\s*-\s*(\d{1,4})\s*сери/giu);
  for (const match of ranges) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      episodeNumber >= start &&
      episodeNumber <= end
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Scores a candidate search result against an AnalyzedQuery and enforces a strict
 * relevance pass/fail filter so off-topic provider results are discarded.
 */
export function scoreSearchResult(
  result: VideoSearchResult,
  analyzed: AnalyzedQuery,
  extraText?: string,
): RelevanceScore {
  if (analyzed.coreTerms.length === 0) {
    return { score: 50, matchedCoreCount: 0, matchedInTitle: 0, passes: true };
  }

  const titleNormalized = normalizeText(result.title);
  const primaryText = extraText ? `${result.title} ${extraText}` : result.title;
  const primaryTokens = tokenizeText(primaryText);

  let urlSlug = '';
  try {
    urlSlug = decodeURIComponent(new URL(result.url).pathname);
  } catch {
    urlSlug = result.url;
  }
  const secondaryTokens = tokenizeText(`${result.channel} ${urlSlug}`);

  let matchedInTitle = 0;
  let matchedTotal = 0;

  for (let i = 0; i < analyzed.coreTerms.length; i += 1) {
    const term = analyzed.coreTerms[i];
    const stem = analyzed.coreStems[i];

    const inTitle = primaryTokens.some((cand) => tokenMatches(term, stem, cand));
    if (inTitle) {
      matchedInTitle += 1;
      matchedTotal += 1;
      continue;
    }

    const inSecondary = secondaryTokens.some((cand) => tokenMatches(term, stem, cand));
    if (inSecondary) {
      matchedTotal += 1;
    }
  }

  // Strict relevance gate
  const totalCore = analyzed.coreTerms.length;
  let passes = false;
  if (totalCore === 1) {
    passes = matchedTotal >= 1;
  } else if (totalCore === 2) {
    // Both core terms must match (at least 1 in title, and both across title/secondary)
    passes = matchedInTitle >= 1 && matchedTotal === 2;
  } else {
    const minRequired = Math.ceil(totalCore * 0.6);
    passes = matchedTotal >= minRequired && matchedInTitle >= Math.min(2, totalCore);
  }

  if (!passes) {
    return {
      score: 0,
      matchedCoreCount: matchedTotal,
      matchedInTitle,
      passes: false,
    };
  }

  // Strict noise & useless-video rejection unless user explicitly asked for meta/gaming/clips
  const channelNormalized = normalizeText(result.channel);
  const combinedText = `${result.title} ${result.channel}`;
  const isCatalog = isCatalogPlatform(result.platform);

  if (!analyzed.wantsMetaVideo) {
    // Reject gaming let's plays & PC walkthroughs (e.g. "Гарри Поттер 1 Серия (PC)" / "Просто играю" / "OlegGameChannel")
    if (GAMING_JUNK_RE.test(combinedText)) {
      return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
    }

    // Reject clickbait/reaction/vlog/challenge/shorts/parody/behind-the-scenes trash
    if (CLICKBAIT_JUNK_RE.test(combinedText)) {
      return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
    }

    // Reject ultra-short clips (< 3 min) on video hostings
    if (
      !isCatalog &&
      typeof result.durationSeconds === 'number' &&
      result.durationSeconds > 0 &&
      result.durationSeconds < 180
    ) {
      return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
    }

    // Dailymotion & PeerTube often return 3-7 min news/clips; require >= 8 min for actual movies/episodes
    if (
      (result.platform === 'dailymotion' || result.platform === 'peertube') &&
      typeof result.durationSeconds === 'number' &&
      result.durationSeconds > 0 &&
      result.durationSeconds < 480
    ) {
      return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
    }

    // Archive.org noise guard: require all core terms in title and reject suspicious desktop/game uploads without runtime
    if (result.platform === 'archive') {
      if (matchedInTitle < Math.min(2, totalCore)) {
        return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
      }
      if (
        !result.durationSeconds &&
        /(?:game|channel|vlog|stream|play)/i.test(channelNormalized)
      ) {
        return { score: 0, matchedCoreCount: matchedTotal, matchedInTitle, passes: false };
      }
    }
  }

  // Base relevance score (0..70)
  let score =
    Math.round((matchedInTitle / totalCore) * 60) +
    Math.round(((matchedTotal - matchedInTitle) / totalCore) * 20);

  // Exact or fuzzy catalog phrase in title bonus (+35)
  const fuzzyTitle = collapseFuzzyKey(titleNormalized);
  const fuzzyCatalog = collapseFuzzyKey(analyzed.catalogQuery);
  if (
    analyzed.catalogQuery.length >= 3 &&
    (titleNormalized.includes(analyzed.catalogQuery) || fuzzyTitle.includes(fuzzyCatalog))
  ) {
    score += 35;
  } else if (analyzed.coreStems.length >= 2) {
    // Check if all core stems appear in order in title
    let cursor = 0;
    let inOrder = true;
    for (let i = 0; i < analyzed.coreTerms.length; i += 1) {
      const idx = primaryTokens.findIndex(
        (tok, pos) => pos >= cursor && tokenMatches(analyzed.coreTerms[i], analyzed.coreStems[i], tok),
      );
      if (idx === -1) {
        inOrder = false;
        break;
      }
      cursor = idx + 1;
    }
    if (inOrder) {
      score += 20;
    }
  }

  // Season alignment bonus / mismatch penalty
  const titleSeason = detectTitleSeason(result.title, result.platform);
  if (analyzed.seasonNumber !== undefined) {
    if (titleSeason === analyzed.seasonNumber) {
      score += 28;
    } else if (analyzed.seasonNumber === 1 && titleSeason === 'implicit_1') {
      score += 22;
    } else if (typeof titleSeason === 'number' && titleSeason !== analyzed.seasonNumber) {
      score -= 35;
    }
  } else if (typeof titleSeason === 'number' && titleSeason >= 2) {
    // When user did not ask for season 2+, slightly prefer original season 1 over sequels
    score -= 14;
  }

  // Episode alignment bonus
  if (analyzed.episodeNumber !== undefined && titleMatchesEpisode(result.title, analyzed.episodeNumber)) {
    score += 18;
  }

  const isAllEps = isAllEpisodesCollection(result);
  const isSingleEp = isIndividualEpisode(result);

  // When user didn't request one specific episode, always prefer "все серии" / playlists above single episodes,
  // while still rewarding clean individual episodes so users can choose a single episode too.
  if (analyzed.episodeNumber === undefined) {
    if (isAllEps) {
      score += 22;
    } else if (isSingleEp) {
      score += 8;
    }
  }

  // When user explicitly asks for "все серии" / "все серии подряд", strongly boost full-season compilations!
  if (analyzed.wantsAllEpisodes) {
    if (ALL_EPISODES_TITLE_RE.test(titleNormalized)) {
      score += 28;
    }
    if (typeof result.durationSeconds === 'number' && result.durationSeconds >= 5400) {
      score += 12;
    }
  }

  // Demote remaining reviews/recaps/openings/trailers unless explicitly requested
  const isMetaVideo = META_VIDEO_RE.test(titleNormalized) || META_VIDEO_RE.test(channelNormalized);
  if (!analyzed.wantsMetaVideo && isMetaVideo) {
    score -= 42;
  } else if (
    analyzed.seasonNumber !== undefined &&
    /(?<![\p{L}\p{N}])сери[яийю]/iu.test(titleNormalized)
  ) {
    // Reward actual episode uploads/compilations when searching by season
    score += 14;
  }

  // Boost releases that expose full browsable episode lists (AniLibria, AnimeVost, Anime365, YummyAnime)
  if (result.hasEpisodes) {
    score += 14;
  }

  // Reward real full movies, cartoons, and episodes; strongly demote short non-episode clips
  if (
    !analyzed.wantsMetaVideo &&
    typeof result.durationSeconds === 'number' &&
    result.durationSeconds > 0
  ) {
    if (result.durationSeconds < 300) {
      score -= 28;
    } else if (result.durationSeconds < 480) {
      // 5–8 min cartoon episodes with explicit episode numbers are valid; random clips stay demoted
      score += isSingleEp ? 6 : -28;
    } else if (result.durationSeconds >= 4500) {
      // Full-length feature movie / cartoon / marathon (75+ min)
      score += 24;
    } else if (result.durationSeconds >= 2700) {
      // Full cartoon / movie / double episode (45–75 min)
      score += 18;
    } else if (result.durationSeconds >= 900 && result.durationSeconds < 2700) {
      // Standard 15–45 min episode runtime
      score += 10;
    } else if (isSingleEp) {
      // Standard 8–15 min cartoon episode runtime (e.g. Phineas and Ferb ~11 min)
      score += 8;
    }
  }

  // Slight bonus for directly downloadable platforms when relevance is tied
  if (result.downloadableHint === 'extractor' || result.downloadableHint === 'direct') {
    score += 4;
  }

  return {
    score,
    matchedCoreCount: matchedTotal,
    matchedInTitle,
    passes: true,
  };
}

function canonicalKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url.trim();
  }
}

export interface BalancedDirectSearchOutput {
  results: VideoSearchResult[];
  sourcesUsed: string[];
}

/**
 * Filters out irrelevant provider noise, sorts by relevance tier first, and
 * interleaves across active platforms within each tier so all relevant sites
 * appear cleanly without garbage polluting top slots.
 */
export function rankAndBalanceDirectResults(
  groups: Array<{ sourceName: string; items: ScoredCandidate[] }>,
  analyzed: AnalyzedQuery,
  maxItems = 42,
): BalancedDirectSearchOutput {
  interface RankedItem {
    sourceName: string;
    result: VideoSearchResult;
    score: number;
  }

  const dedup = new Map<string, RankedItem>();

  for (const group of groups) {
    for (const candidate of group.items) {
      const scored = scoreSearchResult(candidate.result, analyzed, candidate.extraText);
      if (!scored.passes) continue;

      const key = canonicalKey(candidate.result.url);
      const existing = dedup.get(key);
      if (!existing || scored.score > existing.score) {
        dedup.set(key, {
          sourceName: group.sourceName,
          result: candidate.result,
          score: scored.score,
        });
      }
    }
  }

  const surviving = Array.from(dedup.values()).sort((a, b) => b.score - a.score);
  if (surviving.length === 0) {
    return { results: [], sourcesUsed: [] };
  }

  // Group into relevance tiers so top matches (e.g. Season 1) ALWAYS appear before
  // lower-relevance matches (e.g. Season 2/3 or recaps), while still balancing platforms inside each tier.
  const topScore = surviving[0].score;
  const tier1Cutoff = Math.max(85, topScore - 22);
  const tier2Cutoff = Math.max(55, topScore - 48);

  const tiers: RankedItem[][] = [[], [], []];
  for (const item of surviving) {
    if (item.score >= tier1Cutoff) {
      tiers[0].push(item);
    } else if (item.score >= tier2Cutoff) {
      tiers[1].push(item);
    } else {
      tiers[2].push(item);
    }
  }

  const finalResults: VideoSearchResult[] = [];
  const activeSourceSet = new Set<string>();
  const sourceOrder = groups.map((g) => g.sourceName);

  const interleaveBucket = (bucket: RankedItem[]) => {
    if (bucket.length === 0 || finalResults.length >= maxItems) return;

    const bySource = new Map<string, RankedItem[]>();
    for (const item of bucket) {
      const list = bySource.get(item.sourceName) ?? [];
      list.push(item);
      bySource.set(item.sourceName, list);
    }

    const orderedSources = Array.from(bySource.entries())
      .sort((a, b) => b[1][0].score - a[1][0].score)
      .map(([, list]) => list);

    let added = true;
    while (added && finalResults.length < maxItems) {
      added = false;
      for (const queue of orderedSources) {
        const next = queue.shift();
        if (!next) continue;
        finalResults.push(next.result);
        activeSourceSet.add(next.sourceName);
        added = true;
        if (finalResults.length >= maxItems) break;
      }
    }
  };

  // When user did not request one specific episode AND both "все серии" collections and individual
  // episodes exist in surviving results, reserve clean top slots for "все серии" / playlists FIRST,
  // followed immediately by individual episodes (so 25+ duplicate compilations never crowd out episodes!).
  const survivingAllEps = surviving.filter((item) => isAllEpisodesCollection(item.result));
  const survivingSingleEps = surviving.filter(
    (item) => !isAllEpisodesCollection(item.result) && isIndividualEpisode(item.result),
  );
  const hasBothAllAndSingleEps =
    analyzed.episodeNumber === undefined &&
    survivingAllEps.length > 0 &&
    survivingSingleEps.length > 0;

  if (hasBothAllAndSingleEps) {
    // 1. Place top "все серии" / multi-episode playlists FIRST (6-8 slots = top 2-3 rows)
    const maxTopAllEps = Math.min(
      survivingAllEps.length,
      Math.max(6, Math.min(8, Math.floor(maxItems * 0.2))),
    );
    const topAllEps = survivingAllEps.slice(0, maxTopAllEps);
    const overflowAllEps = survivingAllEps.slice(maxTopAllEps);

    // 2. Place individual episodes IMMEDIATELY below "все серии" so they are visible without scrolling past 20+ duplicates
    const maxTopSingleEps = Math.min(
      survivingSingleEps.length,
      Math.max(10, Math.floor(maxItems * 0.4)),
    );
    const topSingleEps = survivingSingleEps.slice(0, maxTopSingleEps);
    const overflowSingleEps = survivingSingleEps.slice(maxTopSingleEps);

    // 3. Remaining high-tier movies/catalogs & overflow compilations/episodes
    const tier1Others = tiers[0].filter(
      (item) => !isAllEpisodesCollection(item.result) && !isIndividualEpisode(item.result),
    );
    const remainingOthers = [...tiers[1], ...tiers[2]].filter(
      (item) => !isAllEpisodesCollection(item.result) && !isIndividualEpisode(item.result),
    );

    interleaveBucket(topAllEps);
    interleaveBucket(topSingleEps);
    interleaveBucket(tier1Others);
    interleaveBucket(overflowAllEps);
    interleaveBucket(remainingOthers);
    interleaveBucket(overflowSingleEps);
  } else {
    for (const tier of tiers) {
      if (tier.length === 0 || finalResults.length >= maxItems) continue;

      if (analyzed.episodeNumber === undefined) {
        const allEpsBucket = tier.filter((item) => isAllEpisodesCollection(item.result));
        const individualEpsBucket = tier.filter(
          (item) => !isAllEpisodesCollection(item.result) && isIndividualEpisode(item.result),
        );
        const otherBucket = tier.filter(
          (item) => !isAllEpisodesCollection(item.result) && !isIndividualEpisode(item.result),
        );
        interleaveBucket(allEpsBucket);
        interleaveBucket(otherBucket);
        interleaveBucket(individualEpsBucket);
      } else {
        interleaveBucket(tier);
      }
    }
  }

  const sourcesUsed = sourceOrder.filter((name) => activeSourceSet.has(name));
  return { results: finalResults, sourcesUsed };
}
