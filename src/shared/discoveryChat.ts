import type {
  DiscoveryTitleCard,
  MediaContentType,
  SearchClarificationOption,
  TitleSuggestionCard,
} from './types';
import {
  isBroadOrAmbiguousQuery,
  isGenericEncyclopediaTitle,
} from './searchDiscovery';

export const DISCOVERY_STARTER_OPTIONS: SearchClarificationOption[] = [
  {
    label: 'Лёгкая комедия на вечер',
    answer: 'Хочу лёгкую смешную комедию или сериал на вечер без тяжелой драмы',
  },
  {
    label: 'Захватывающий триллер',
    answer: 'Посоветуй напряжённый триллер или детектив с неожиданным финалом',
  },
  {
    label: 'Атмосферное аниме',
    answer: 'Подбери сильное атмосферное аниме с хорошим сюжетом',
  },
  {
    label: 'Сильный сериал или дорама',
    answer: 'Хочу затягивающий сериал или дораму, от которой сложно оторваться',
  },
  {
    label: 'Семейный мультфильм',
    answer: 'Посоветуй добрый и красивый мультфильм для семейного просмотра',
  },
];

/**
 * Determines whether a search query is an open-ended "what to watch" discovery request
 * that should automatically launch the dedicated Discovery Chat Mode.
 *
 * Returns `false` for concrete title searches (e.g. "Интерстеллар", "Шрек 2",
 * "Монолог фармацевта 1 сезон", "Магическая битва 2 сезон 5 серия").
 */
export function shouldTriggerDiscoveryMode(rawQuery: string): boolean {
  const norm = rawQuery
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();

  if (!norm || norm.length < 4) return false;

  // Never trigger on URLs
  if (/^https?:\/\//i.test(norm)) return false;

  // Never trigger when user specifies an exact season/episode/part of a known show
  if (
    /(?:^|\s)(?:\d+\s*(?:сезон|серия|серии|выпуск|часть)|(?:сезон|серия|эпизод)\s*\d+|s\d+e\d+|все\s+серии)(?=$|\s)/i.test(
      norm,
    )
  ) {
    return false;
  }

  // Explicit recommendation / "what to watch" intent phrases
  if (
    /(?:что\s+посмотреть|чего\s+посмотреть|что\s+глянуть|посоветуй|порекомендуй|подбери|подскажи\s+(?:фильм|сериал|аниме|дораму|мульт|что|кино)|не\s+знаю\s+что\s+посмотреть|хочу\s+посмотреть\s+что[\s-]+нибудь|что[\s-]+нибудь\s+(?:посмотреть|на\s+вечер|интересн|лёгк|легк|смешн|страшн|классн|крут))/i.test(
      norm,
    )
  ) {
    return true;
  }

  // "похожее на ..." / "в духе ..." / "типа ..." recommendation queries
  if (/(?:^|\s)(?:похож[а-я]+\s+на|наподобие|в\s+духе|в\s+стиле|аналог[и]?\s)/i.test(norm)) {
    return true;
  }

  // Broad thematic / genre / mood queries already recognized as broad discovery
  if (isBroadOrAmbiguousQuery(norm)) {
    // Reject purely descriptive "как называется фильм где ..." identification only if it's clearly looking for 1 forgotten title?
    // Actually discovery chat is ALSO great for "как называется" — keep broad queries triggering!
    return true;
  }

  // Standalone genre + occasion/mood (e.g. "фантастика на вечер", "комедия для компании", "ужасы 2024")
  const hasStandaloneGenre =
    /^(?:комеди[яю]|триллер[ы]?|ужас[ы]?|фантастик[ау]|фэнтези|детектив[ы]?|мелодрам[ау]|боевик[и]?|драм[ау]|дорама|дорамы|аниме|мультфильмы|сериалы|фильмы)(?=$|[^\p{L}\p{N}])/iu.test(
      norm,
    );
  const wordCount = norm.split(' ').filter(Boolean).length;
  if (hasStandaloneGenre && wordCount <= 6) {
    const hasMoodOrFilter =
      /(?:на\s+вечер|на\s+выходные|для\s+компании|с\s+девушкой|с\s+парнем|всей\s+семьей|семей|под\s+настроение|лучш|топ|нов|свеж|про\s+|о\s+|просто|смешн|страшн|легк|добр|коротк|20\d{2})/i.test(
        norm,
      );
    if (hasMoodOrFilter || wordCount === 1) {
      return true;
    }
  }

  return false;
}

/**
 * Normalizes a title into a canonical deduplication key so that variations like
 * «Начало (2010)», «Начало — фильм», «Начало 1 сезон», and ««Начало»» collapse
 * into the exact same key — enforcing strictly <= 1 card per unique title.
 */
export function normalizeDiscoveryTitleKey(rawTitle: string): string {
  return rawTitle
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\((?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)?\d{2,4})?\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[«»"'`]/g, '')
    .replace(
      /(?:^|[^\p{L}\p{N}])(?:\d+\s*(?:сезон|часть|серия|серии)|(?:сезон|часть)\s*\d+|season\s*\d+|part\s*\d+|ova|ona)(?=$|[^\p{L}\p{N}])/giu,
      ' ',
    )
    .replace(
      /\s*[-—–:|]\s*(?:фильм|сериал|аниме|дорама|мультфильм|мультсериал|movie|series|anime)\s*$/i,
      ' ',
    )
    .replace(/^(?:фильм|сериал|аниме|дорама|мультфильм|мультсериал)\s+/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getDiscoveryCardKeys(
  card: Pick<TitleSuggestionCard, 'title' | 'originalTitle'>,
): string[] {
  const keys: string[] = [];
  const mainKey = normalizeDiscoveryTitleKey(card.title);
  if (mainKey) keys.push(mainKey);
  if (card.originalTitle) {
    const origKey = normalizeDiscoveryTitleKey(card.originalTitle);
    if (origKey && origKey !== mainKey) {
      keys.push(origKey);
    }
  }
  return keys;
}

/**
 * Enforces strictly at most 1 card per unique title (matching both Russian title
 * and originalTitle) while excluding any titles already present in `blockedKeys`.
 */
export function dedupeDiscoveryCards<
  T extends Pick<TitleSuggestionCard, 'title' | 'originalTitle'>,
>(cards: T[], blockedKeys?: ReadonlySet<string>): T[] {
  const seen = new Set<string>(blockedKeys ? Array.from(blockedKeys) : []);
  const result: T[] = [];

  for (const card of cards) {
    const keys = getDiscoveryCardKeys(card);
    if (keys.length === 0) continue;
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) {
      seen.add(k);
    }
    result.push(card);
  }

  return result;
}

/**
 * Merges newly suggested secondary (less-promising/backup) titles into the background
 * closed-chat pool while maintaining two strict invariants:
 * 1. Strictly <= 1 card per unique title across the entire backup list.
 * 2. Zero overlap with ANY title that appeared as a top pick in the chat
 *    (if a backup title is promoted to topPicks in a later turn, it is removed here).
 */
export function mergeDiscoverySecondaryPool(
  existingSecondary: DiscoveryTitleCard[],
  newSecondary: DiscoveryTitleCard[],
  allTopPicks: DiscoveryTitleCard[],
): DiscoveryTitleCard[] {
  const topKeys = new Set<string>();
  for (const top of allTopPicks) {
    for (const key of getDiscoveryCardKeys(top)) {
      topKeys.add(key);
    }
  }

  // Keep newer backup cards first (freshly tailored to the latest turn), then older ones
  const combined: DiscoveryTitleCard[] = [
    ...newSecondary.map((c) => ({ ...c, tier: 'secondary' as const })),
    ...existingSecondary.map((c) => ({ ...c, tier: 'secondary' as const })),
  ];

  return dedupeDiscoveryCards(combined, topKeys);
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function parseContentType(raw: unknown, fallback: MediaContentType): MediaContentType {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (norm === 'anime' || norm === 'аниме' || norm === 'дунхуа') return 'anime';
  if (
    norm === 'cartoon' ||
    norm === 'animation' ||
    norm === 'мультфильм' ||
    norm === 'мультсериал' ||
    norm === 'мультик'
  ) {
    return 'cartoon';
  }
  if (norm === 'movie' || norm === 'film' || norm === 'фильм' || norm === 'кино') {
    return 'movie';
  }
  if (
    norm === 'series' ||
    norm === 'tv' ||
    norm === 'сериал' ||
    norm === 'дорама' ||
    norm === 'dorama' ||
    norm === 'kdrama' ||
    norm === 'cdrama'
  ) {
    return 'series';
  }
  if (norm === 'music' || norm === 'клип') return 'music';
  if (norm === 'video' || norm === 'видео') return 'video';
  return fallback;
}

function buildDiscoveryCardId(tier: 'top' | 'secondary', title: string, idx: number): string {
  const slug = normalizeDiscoveryTitleKey(title)
    .replace(/[^a-zа-я0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return `disc_${tier}_${idx + 1}_${slug || 'title'}`;
}

function extractRawJsonObject(rawContent: string): Record<string, unknown> | null {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return null;
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParse(cleaned.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return null;
}

function parseRawDiscoveryCards(
  rawList: unknown,
  tier: 'top' | 'secondary',
  fallbackType: MediaContentType,
  limit: number,
  blockedKeys: Set<string>,
): DiscoveryTitleCard[] {
  if (!Array.isArray(rawList)) return [];

  const cards: DiscoveryTitleCard[] = [];

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawTitle = sanitizeText(rec.title ?? rec.name, 110)
      .replace(/^["«']+|["»']+$/g, '')
      .trim();

    if (rawTitle.length < 2 || isGenericEncyclopediaTitle(rawTitle)) continue;

    const originalTitleRaw = sanitizeText(rec.originalTitle ?? rec.origTitle, 110);
    const originalTitle =
      originalTitleRaw && originalTitleRaw.toLowerCase() !== rawTitle.toLowerCase()
        ? originalTitleRaw
        : undefined;

    const keys = getDiscoveryCardKeys({ title: rawTitle, originalTitle });
    if (keys.length === 0 || keys.some((k) => blockedKeys.has(k))) continue;
    for (const k of keys) {
      blockedKeys.add(k);
    }

    const rawYear =
      typeof rec.year === 'number'
        ? String(rec.year)
        : sanitizeText(rec.year ?? rec.releaseYear, 20);
    const year = /^\d{4}(?:\s*[-–—]\s*\d{4})?$/.test(rawYear) ? rawYear : undefined;

    const country = sanitizeText(rec.country, 48) || undefined;
    const episodesInfo = sanitizeText(rec.episodesInfo ?? rec.seasonsInfo, 48) || undefined;
    const description =
      sanitizeText(rec.description ?? rec.synopsis ?? rec.summary, 280) ||
      'Интересный вариант под ваш запрос.';
    const matchReason = sanitizeText(rec.matchReason ?? rec.reason ?? rec.hook, 130) || undefined;
    const caveat =
      tier === 'secondary'
        ? sanitizeText(rec.caveat ?? rec.whySecondary ?? rec.note, 130) ||
          'Запасной вариант: чуть дальше от основного запроса'
        : undefined;
    const searchQuery = sanitizeText(rec.searchQuery, 120) || rawTitle;

    cards.push({
      id: buildDiscoveryCardId(tier, rawTitle, cards.length),
      title: rawTitle,
      originalTitle,
      contentType: parseContentType(rec.contentType ?? rec.type, fallbackType),
      year,
      country,
      episodesInfo,
      description,
      matchReason,
      caveat,
      tier,
      frames: [],
      searchQuery,
    });

    if (cards.length >= limit) break;
  }

  return cards;
}

function parseDiscoveryOptions(rawOptions: unknown): SearchClarificationOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: SearchClarificationOption[] = [];
  const seen = new Set<string>();

  for (const item of rawOptions) {
    let label = '';
    let answer = '';
    let hint: string | undefined;

    if (typeof item === 'string') {
      label = sanitizeText(item, 68);
      answer = label;
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      label = sanitizeText(rec.label ?? rec.title ?? rec.text, 68);
      answer = sanitizeText(rec.answer ?? rec.value ?? label, 130) || label;
      hint = sanitizeText(rec.hint ?? rec.description, 80) || undefined;
    }

    if (label.length < 2) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ label, answer, hint });
    if (options.length >= 4) break;
  }

  return options;
}

export interface ParsedDiscoveryOutput {
  assistantMessage: string;
  question?: string;
  options: SearchClarificationOption[];
  topPicks: DiscoveryTitleCard[];
  secondaryPicks: DiscoveryTitleCard[];
}

/**
 * Removes a trailing question sentence from `assistantMessage` when the model
 * repeats its follow-up question both inside `assistantMessage` and in `question`.
 */
export function stripDuplicateQuestionFromMessage(
  assistantMessage: string,
  question?: string,
): string {
  const cleanMsg = assistantMessage.trim();
  if (!cleanMsg || !question || !question.trim()) return cleanMsg;
  if (!cleanMsg.includes('?')) return cleanMsg;

  // Split into sentences preserving punctuation
  const sentences = cleanMsg
    .match(/[^.!?]+[.!?]+|[^.!?]+$/g)
    ?.map((s) => s.trim())
    .filter(Boolean);
  if (!sentences || sentences.length <= 1) return cleanMsg;

  // Drop trailing question sentence(s) if at least one non-question sentence remains
  let end = sentences.length;
  while (end > 1 && sentences[end - 1].endsWith('?')) {
    end -= 1;
  }
  const kept = sentences.slice(0, end).join(' ').trim();
  return kept.length >= 12 ? kept : cleanMsg;
}

/**
 * Parses structured JSON from the LLM discovery curator into strictly deduplicated
 * topPicks (for the chat) and secondaryPicks (for the closed-chat background grid),
 * guaranteeing zero overlap between topPicks and secondaryPicks and <= 1 card per title.
 */
export function parseDiscoveryModelOutput(
  rawContent: string,
  fallbackType: MediaContentType = 'movie',
  alreadyShownKeys?: ReadonlySet<string>,
): ParsedDiscoveryOutput {
  const obj = extractRawJsonObject(rawContent);
  if (!obj) {
    throw new Error('Модель вернула ответ в неожиданном формате. Попробуйте отправить сообщение ещё раз.');
  }

  const blocked = new Set<string>(alreadyShownKeys ? Array.from(alreadyShownKeys) : []);

  const topPicks = parseRawDiscoveryCards(
    obj.topPicks ?? obj.top ?? obj.recommendations,
    'top',
    fallbackType,
    4,
    blocked,
  );

  // `blocked` now contains all topPicks keys too, guaranteeing zero overlap with secondaryPicks
  const secondaryPicks = parseRawDiscoveryCards(
    obj.secondaryPicks ?? obj.secondary ?? obj.backupPicks ?? obj.alternatives,
    'secondary',
    fallbackType,
    7,
    blocked,
  );

  const rawAssistantMessage =
    sanitizeText(obj.assistantMessage ?? obj.message ?? obj.summary, 420) ||
    (topPicks.length > 0
      ? 'Подобрал самые точные варианты под ваш запрос — и отложил запасные на экран за чатом.'
      : 'Расскажите чуть подробнее о настроении, жанре или формате — подберу точные тайтлы.');

  const question = sanitizeText(obj.question ?? obj.followUpQuestion, 200) || undefined;
  const assistantMessage = stripDuplicateQuestionFromMessage(rawAssistantMessage, question);
  const options = parseDiscoveryOptions(obj.options ?? obj.quickReplies);

  return {
    assistantMessage,
    question,
    options,
    topPicks,
    secondaryPicks,
  };
}
