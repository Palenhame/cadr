import type {
  MediaContentType,
  SearchClarification,
  SearchClarificationOption,
  SearchClarificationTurn,
  TitleSuggestionCard,
} from './types';

const GENERIC_ENCYCLOPEDIA_TITLES = new Set([
  'википедия',
  'wikipedia',
  'кинопоиск',
  'kinopoisk',
  'imdb',
  'shikimori',
  'шикимори',
  'myshows',
  'геймеры',
  'геймер',
  'киберспорт',
  'дорама',
  'дорамы',
  'сериал',
  'сериалы',
  'фильм',
  'фильмы',
  'кино',
  'аниме',
  'мультфильм',
  'мультфильмы',
  'мультсериал',
  'видеоигры',
  'компьютерные игры',
  'онлайн-игры',
]);

/**
 * Rejects generic site names or broad dictionary concepts that Wikipedia/web recon
 * occasionally surfaces as page titles (e.g. "Кинопоиск - Википедия", "Геймеры - Википедия").
 */
export function isGenericEncyclopediaTitle(rawTitle: string): boolean {
  const clean = rawTitle
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s*[-—–|]\s*(?:википедия|wikipedia|кинопоиск|kinopoisk|imdb|shikimori).*$/i, '')
    .replace(/[«»"'`()[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length < 2) return true;
  if (GENERIC_ENCYCLOPEDIA_TITLES.has(clean)) return true;
  if (/^(?:список|категория|портал|лучшие|топ\s+\d+)(?=\s|$)/i.test(clean)) return true;
  return false;
}

/**
 * Detects broad, genre/trope, recommendation, or open-ended queries where the user
 * hasn't named one exact title yet (e.g. "дорама про геймеров", "аниме про повара",
 * "фильм про космос", "комедия на вечер") so GigaChat should:
 * 1) Offer visual Title Suggestion Cards (description + real frames) BEFORE video cards,
 * 2) Ask a smart clarifying question with clickable quick-answer chips, and
 * 3) Search across multiple candidate titles instead of forcing one narrow title.
 */
export function isBroadOrAmbiguousQuery(rawQuery: string): boolean {
  const norm = rawQuery
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm || norm.length < 4) return false;

  const hasMediaCategory =
    /(?:^|\s)(?:дорама|дорамы|дораму|лакорн|сериал|сериалы|фильм|фильмы|кино|аниме|мультфильм|мультфильмы|мультсериал|мультик|комеди[яю]|триллер|ужасы|фантастик[ау]|боевик|детектив|мелодрам[ау]|фэнтези)(?=\s|$)/i.test(
      norm,
    );
  const hasThematicConnector =
    /(?:^|\s)(?:про|о|об|с|со|где|про\s+то|в\s+котор|котор[а-я]+|похож[а-я]+|наподобие|типа|вроде|в\s+духе|в\s+стиле|подскажи|посоветуй|порекомендуй|на\s+вечер|лучш[а-я]+|интересн[а-я]+|крут[а-я]+|нов[а-я]+|корейск[а-я]+|китайск[а-я]+|японск[а-я]+|современн[а-я]+)(?=\s|$)/i.test(
      norm,
    );

  if (hasMediaCategory && hasThematicConnector) return true;
  if (/(?:посоветуй|подскажи|порекомендуй|что\s+посмотреть|как\s+называется)/i.test(norm)) {
    return true;
  }

  return false;
}

/**
 * Formats original user query plus all Q&A clarification turns into a compact context string.
 */
export function buildClarifiedQueryContext(
  query: string,
  clarifications?: SearchClarificationTurn[],
): string {
  const cleanQuery = query.trim();
  if (!clarifications || clarifications.length === 0) return cleanQuery;
  const answers = clarifications
    .map((c) => c.answer.trim())
    .filter((a) => a.length > 0)
    .slice(-4);
  if (answers.length === 0) return cleanQuery;
  return `${cleanQuery} (${answers.join(', ')})`;
}

export interface DialogueMessage {
  role: 'user' | 'assistant';
  content: string;
}

const DIALOGUE_TYPE_LABELS: Record<MediaContentType, string> = {
  movie: 'Фильм',
  anime: 'Аниме',
  cartoon: 'Мультфильм',
  series: 'Сериал',
  video: 'Видео',
  music: 'Музыка',
};

/**
 * Detects when a user's clarification explicitly switches or specifies the desired media format
 * (e.g. "нет, хочу аниме", "покажи именно фильм", "китайскую дораму").
 */
export function detectExplicitContentTypeOverride(text: string): MediaContentType | undefined {
  const norm = text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return undefined;

  const hasAnime = /(?:^|[^a-zа-я0-9])(?:аниме|дунхуа|anime|donghua)(?=$|[^a-zа-я0-9])/i.test(norm);
  const hasDoramaOrSeries =
    /(?:^|[^a-zа-я0-9])(?:дорам[аыуе]?|лакорн|kdrama|cdrama|dorama|сериал[ауеы]?|многосерийн[а-я]*)(?=$|[^a-zа-я0-9])/i.test(
      norm,
    );
  const hasCartoon =
    /(?:^|[^a-zа-я0-9])(?:мультфильм[ауеы]?|мультик[ауеи]?|мультсериал[ауеы]?|анимац[а-я]*)(?=$|[^a-zа-я0-9])/i.test(
      norm,
    );
  const hasMovie =
    /(?:^|[^a-zа-я0-9])(?:полнометражн[а-я]*\s+фильм[ауеы]?|полнометражк[ауеи]?|фильм[ауе]?|кино)(?=$|[^a-zа-я0-9])/i.test(
      norm,
    );

  // Respect explicit negation like "не аниме, а дорама" or "не дорама, а аниме"
  const negatedAnime = /(?:^|[^a-zа-я0-9])(?:не|без)\s+(?:аниме|дунхуа)/i.test(norm);
  const negatedDorama = /(?:^|[^a-zа-я0-9])(?:не|без)\s+(?:дорам[аыуе]?|сериал[ауеы]?)/i.test(norm);
  const negatedMovie = /(?:^|[^a-zа-я0-9])(?:не|без)\s+(?:фильм[ауе]?|кино)/i.test(norm);
  const negatedCartoon = /(?:^|[^a-zа-я0-9])(?:не|без)\s+(?:мультфильм[ауеы]?|мультик[ауеи]?)/i.test(norm);

  if (hasAnime && !negatedAnime) return 'anime';
  if (hasCartoon && !negatedCartoon) return 'cartoon';
  if (hasDoramaOrSeries && !negatedDorama) return 'series';
  if (hasMovie && !negatedMovie) return 'movie';
  return undefined;
}

const FORMAT_WORDS_RE =
  /(?:^|\s)(?:дорам[аыуе]?|лакорн|kdrama|cdrama|dorama|сериал[ауеы]?|фильм[ауеы]?|аниме|дунхуа|мультфильм[ауеы]?|мультик[ауеи]?|мультсериал[ауеы]?)(?=$|\s)/gi;

const LEADING_REJECTION_RE =
  /^(?:нет|не\s+то|не\s+это|не\s+совсем|другое|другой|другую|имел[а]?\s+в\s+виду|имею\s+в\s+виду|хочу\s+именно|покажи\s+именно|ищу\s+именно|мне\s+нужн[оаы]?|хочу|покажи|ищу|нужн[оаы]?|давай)(?=$|[^a-zа-яё0-9])[\s,.:;—–-]*/i;

/**
 * Builds a clean search-engine recon query for clarified turns without clinging to stale years
 * or conflicting media format words from the original query when the user pivots in dialogue.
 */
export function deriveEffectiveClarifiedReconQuery(
  query: string,
  clarifications?: SearchClarificationTurn[],
): string {
  const cleanQuery = query.trim();
  if (!clarifications || clarifications.length === 0) return cleanQuery;

  const latestAnswer = clarifications[clarifications.length - 1]?.answer.trim() || '';
  if (!latestAnswer) return cleanQuery;

  const stripYears = (text: string) =>
    text
      .replace(/(?:^|\s)(?:19\d{2}|20\d{2})(?=$|\s)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const isExplicitPivot =
    /^(?:нет|не\s+то|не\s+это|другое|другой|другую|имел[а]?\s+в\s+виду|имею\s+в\s+виду|хочу\s+именно|покажи\s+именно|ищу\s+именно)(?=$|[^a-zа-яё0-9])/i.test(
      latestAnswer,
    );

  let cleanedLatest = latestAnswer;
  for (let i = 0; i < 2; i += 1) {
    const next = cleanedLatest.replace(LEADING_REJECTION_RE, '').trim();
    if (!next || next === cleanedLatest) break;
    cleanedLatest = next;
  }

  const latestWords = cleanedLatest.split(/\s+/).filter((w) => w.length >= 2);
  // If user rejected the previous direction and gave a self-contained replacement (>= 3 words),
  // recon directly on the user's new direction instead of mixing old conflicting words.
  if (isExplicitPivot && latestWords.length >= 3) {
    return cleanedLatest.slice(0, 140);
  }

  const latestType = detectExplicitContentTypeOverride(latestAnswer);
  const initialType = detectExplicitContentTypeOverride(cleanQuery);
  let baseForRecon = stripYears(cleanQuery);
  if (latestType && initialType && latestType !== initialType) {
    baseForRecon = baseForRecon.replace(FORMAT_WORDS_RE, ' ').replace(/\s+/g, ' ').trim();
  }

  if (!baseForRecon) {
    return (cleanedLatest || latestAnswer).slice(0, 140);
  }

  // Avoid duplicating words that are already contained in cleanedLatest
  const baseNorm = baseForRecon.toLowerCase().replace(/ё/g, 'е');
  const latestNorm = (cleanedLatest || latestAnswer).toLowerCase().replace(/ё/g, 'е');
  if (latestNorm.includes(baseNorm) && latestNorm.length >= baseNorm.length) {
    return (cleanedLatest || latestAnswer).slice(0, 140);
  }

  return `${baseForRecon} ${cleanedLatest || latestAnswer}`.replace(/\s+/g, ' ').trim().slice(0, 140);
}

/**
 * Builds true alternating multi-turn conversation messages (`user` -> `assistant` -> `user` ...)
 * for GigaChat API so the model remembers what it previously understood, proposed, and showed
 * before interpreting the user's latest clarification.
 */
export function buildGigaChatDialogueMessages(params: {
  query: string;
  scopeHint: string;
  clarifications?: SearchClarificationTurn[];
  latestReconBlock?: string;
}): DialogueMessage[] {
  const cleanQuery = params.query.trim();
  const validTurns = (params.clarifications ?? [])
    .filter((t) => t.answer.trim().length > 0)
    .slice(-5);
  const reconBlock = (params.latestReconBlock ?? '').trim();

  if (validTurns.length === 0) {
    return [
      {
        role: 'user',
        content: [
          `Фильтр площадок: ${params.scopeHint}`,
          `Запрос пользователя: ${cleanQuery}`,
          reconBlock,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ];
  }

  const messages: DialogueMessage[] = [
    {
      role: 'user',
      content: [
        `Фильтр площадок: ${params.scopeHint}`,
        `Исходный запрос пользователя: ${cleanQuery}`,
      ].join('\n'),
    },
  ];

  validTurns.forEach((turn, idx) => {
    const isLast = idx === validTurns.length - 1;
    const assistantParts: string[] = [];

    if (turn.contentType) {
      assistantParts.push(`Определённый тип: ${DIALOGUE_TYPE_LABELS[turn.contentType]}`);
    }
    if (turn.assistantSummary && turn.assistantSummary.trim().length > 0) {
      assistantParts.push(`Мой прошлый вывод: ${sanitizeShortText(turn.assistantSummary, 280)}`);
    }
    if (turn.shownTitles && turn.shownTitles.length > 0) {
      const cleanTitles = turn.shownTitles
        .map((t) => sanitizeShortText(t, 90))
        .filter(Boolean)
        .slice(0, 6);
      if (cleanTitles.length > 0) {
        assistantParts.push(`Предложенные мной тайтлы: ${cleanTitles.join(', ')}`);
      }
    }
    if (turn.shownVideoTitles && turn.shownVideoTitles.length > 0) {
      const cleanVideos = turn.shownVideoTitles
        .map((v) => sanitizeShortText(v, 95))
        .filter(Boolean)
        .slice(0, 4);
      if (cleanVideos.length > 0) {
        assistantParts.push(`Показанные видео: ${cleanVideos.join(' | ')}`);
      }
    }
    const cleanQuestion = sanitizeShortText(turn.question, 220);
    if (cleanQuestion) {
      assistantParts.push(`Мой вопрос пользователю: ${cleanQuestion}`);
    }

    messages.push({
      role: 'assistant',
      content:
        assistantParts.length > 0
          ? assistantParts.join('\n')
          : 'Я показал первичные результаты и предложил уточнить поиск.',
    });

    const userAnswer = sanitizeShortText(turn.answer, 240);
    if (isLast) {
      messages.push({
        role: 'user',
        content: [
          `Новое уточнение пользователя: ${userAnswer}`,
          reconBlock,
          'Учти всю историю диалога выше (включая уже показанные варианты и возможный отказ пользователя от них) и верни СТРОГО валидный JSON по требуемой схеме.',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    } else {
      messages.push({
        role: 'user',
        content: `Уточнение пользователя: ${userAnswer}`,
      });
    }
  });

  return messages;
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseSuggestionContentType(
  raw: unknown,
  fallback: MediaContentType,
): MediaContentType {
  if (typeof raw !== 'string') return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === 'movie' || norm === 'film' || norm === 'фильм') return 'movie';
  if (norm === 'anime' || norm === 'аниме') return 'anime';
  if (norm === 'cartoon' || norm === 'мультфильм' || norm === 'мультик') return 'cartoon';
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

function buildSuggestionId(title: string, idx: number): string {
  const slug = title
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return `sug_${idx + 1}_${slug || 'item'}`;
}

/**
 * Safely parses GigaChat's visual title suggestions (displayed BEFORE videos with descriptions & stills).
 */
export function parseGigaChatTitleSuggestions(
  raw: unknown,
  fallbackType: MediaContentType,
): TitleSuggestionCard[] {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const cards: TitleSuggestionCard[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawTitle = sanitizeShortText(rec.title ?? rec.name, 110)
      .replace(/^["«']+|["»']+$/g, '')
      .trim();
    if (rawTitle.length < 2 || isGenericEncyclopediaTitle(rawTitle)) continue;

    const dedupeKey = rawTitle.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const originalTitleRaw = sanitizeShortText(rec.originalTitle ?? rec.origTitle, 110);
    const originalTitle =
      originalTitleRaw &&
      originalTitleRaw.toLowerCase() !== rawTitle.toLowerCase()
        ? originalTitleRaw
        : undefined;

    const rawYear =
      typeof rec.year === 'number'
        ? String(rec.year)
        : sanitizeShortText(rec.year ?? rec.releaseYear, 20);
    const year = /^\d{4}(?:\s*[-–—]\s*\d{4})?$/.test(rawYear) ? rawYear : undefined;

    const country = sanitizeShortText(rec.country, 48) || undefined;
    const episodesInfo = sanitizeShortText(rec.episodesInfo ?? rec.seasonsInfo, 48) || undefined;
    const description =
      sanitizeShortText(rec.description ?? rec.synopsis ?? rec.summary, 280) ||
      'Подходящий вариант по вашему запросу.';
    const matchReason = sanitizeShortText(rec.matchReason ?? rec.reason ?? rec.hook, 120) || undefined;
    const searchQuery =
      sanitizeShortText(rec.searchQuery, 120) ||
      rawTitle;

    cards.push({
      id: buildSuggestionId(rawTitle, cards.length),
      title: rawTitle,
      originalTitle,
      contentType: parseSuggestionContentType(rec.contentType ?? rec.type, fallbackType),
      year,
      country,
      episodesInfo,
      description,
      matchReason,
      frames: [],
      searchQuery,
    });

    if (cards.length >= 6) break;
  }

  return cards;
}

/**
 * Safely parses GigaChat's clarifying question and clickable quick-answer chips.
 */
export function parseGigaChatClarification(raw: unknown): SearchClarification | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const question = sanitizeShortText(rec.question ?? rec.prompt, 220);
  if (question.length < 6) return undefined;

  const options: SearchClarificationOption[] = [];
  const seenLabels = new Set<string>();
  const rawOptions = Array.isArray(rec.options)
    ? rec.options
    : Array.isArray(rec.choices)
      ? rec.choices
      : [];

  for (const item of rawOptions) {
    let label = '';
    let answer = '';
    let hint: string | undefined;

    if (typeof item === 'string') {
      label = sanitizeShortText(item, 68);
      answer = label;
    } else if (item && typeof item === 'object') {
      const optRec = item as Record<string, unknown>;
      label = sanitizeShortText(optRec.label ?? optRec.title ?? optRec.text, 68);
      answer = sanitizeShortText(optRec.answer ?? optRec.value ?? label, 120) || label;
      hint = sanitizeShortText(optRec.hint ?? optRec.description, 80) || undefined;
    }

    if (label.length < 2) continue;
    const key = label.toLowerCase();
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    options.push({ label, answer, hint });
    if (options.length >= 5) break;
  }

  return {
    question,
    options,
    allowFreeText: rec.allowFreeText !== false,
  };
}
