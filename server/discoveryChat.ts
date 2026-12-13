import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  DiscoveryChatHistoryTurn,
  DiscoveryChatTurnRequest,
  DiscoveryChatTurnResponse,
  DiscoveryTitleCard,
  MediaContentType,
  SearchScope,
} from '../src/shared/types.ts';
import {
  getDiscoveryCardKeys,
  normalizeDiscoveryTitleKey,
  parseDiscoveryModelOutput,
} from '../src/shared/discoveryChat.ts';
import { detectExplicitContentTypeOverride } from '../src/shared/searchDiscovery.ts';
import {
  callGigaChatCompletion,
  isGigaChatConfigured,
  type GigaChatMessage,
} from './gigachatSearch.ts';
import { formatGeminiError } from './geminiSearch.ts';
import { getFavorites, getWatchHistory, recordSearchUsage } from './storage.ts';
import { enrichTitleSuggestionsWithMedia } from './webDiscovery.ts';

function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY;
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'Не настроен API-ключ нейросети. Укажите GIGACHAT_AUTH_KEY или GEMINI_API_KEY в Settings → Secrets.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function inferFallbackContentType(
  scope: SearchScope,
  messages: DiscoveryChatHistoryTurn[],
): MediaContentType {
  if (scope === 'anime') return 'anime';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role !== 'user') continue;
    const explicit = detectExplicitContentTypeOverride(messages[i].text);
    if (explicit) return explicit;
  }
  return 'movie';
}

function cleanLibraryTitleForPrompt(raw: string): string {
  return raw
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s*(?:\||\/|—|-)\s*(?:все\s+части|все\s+серии|\d+\s*серия|4k|4к|hd|1080p?|дубляж|озвучка).*$/i, '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function buildDiscoverySystemPrompt(params: {
  scope: SearchScope;
  shownTopTitles: string[];
  shownSecondaryTitles: string[];
  libraryTitles: string[];
}): string {
  const scopeHint =
    params.scope === 'anime'
      ? 'Пользователь сейчас в разделе Аниме — делай главный упор на аниме и дунхуа, если в диалоге не попросили другое.'
      : params.scope === 'movies'
        ? 'Пользователь в разделе Кино — ориентируйся прежде всего на фильмы и сериалы, если не попросили аниме или мультфильмы.'
        : 'Подбирай из фильмов, сериалов, дорам, аниме и мультфильмов строго в соответствии с пожеланиями пользователя.';

  const avoidList = [...params.shownTopTitles, ...params.shownSecondaryTitles]
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 32);

  const avoidRule =
    avoidList.length > 0
      ? `\n- СТРОГО НЕ ПОВТОРЯЙ уже показанные в этом диалоге тайтлы ни в topPicks, ни в secondaryPicks: ${avoidList.join(', ')}.`
      : '';

  const libraryRule =
    params.libraryTitles.length > 0
      ? `\n- В медиатеке/истории пользователя уже есть: ${params.libraryTitles.join(', ')}. Не предлагай эти тайтлы повторно (если пользователь сам не просит похожее на них), и не навязывай их жанр, если запрос о другом.`
      : '';

  return `Ты — опытный кинокритик, знаток мирового кино, сериалов, дорам и аниме, и персональный куратор сервиса «Кадр» в режиме подбора «Что посмотреть».
Твоя задача — дать по-настоящему сильные, точные и нетривиальные рекомендации на русском языке и разделить их на два уровня:
1) "topPicks" (3–4 самых сильных, точных и действительно стоящих тайтла — показываются прямо в чате).
2) "secondaryPicks" (4–5 запасных, менее очевидных или чуть более нишевых вариантов — пользователь увидит их на экране за чатом).

Жёсткие правила качества рекомендаций:
- ${scopeHint}
- БЕЗУСЛОВНОЕ СОБЛЮДЕНИЕ ОГРАНИЧЕНИЙ: каждое требование и исключение пользователя («без гарема», «без ужасов», «не заезженные хиты», «уже видел Начало и Интерстеллар», «короткий», «современный», «весёлый») ОБЯЗАТЕЛЬНО для ОБЕИХ групп — и для topPicks, и для secondaryPicks! Никогда не подсовывай в secondaryPicks тайтлы другого жанра (например, школьную комедию/повседневность или чистый боевик, если просили умные интриги, или тяжёлый артхаус 1970-х, если просили захватывающий фильм на вечер).
- АНТИ-КЛИШЕ И ВКУС: не выдавай каждый раз один и тот же банальный топ-5 Кинопоиска («Начало», «Интерстеллар», «Остров проклятых», «Семь», «Тетрадь смерти»), особенно если пользователь просит «необычное», «незаезженное» или «уже видел популярное». Сочетай сильные современные тайтлы (2015–2024), недооценённые жемчужины, европейское/азиатское кино и признанные шедевры с высоким рейтингом (IMDb/КП от 7.2+) и доступным русским дубляжом.
- ВСЕГДА НАЧИНАЙ С ОСНОВНОГО ТАЙТЛА / 1-ГО СЕЗОНА: никогда не предлагай отдельный поздний сезон или часть франшизы (например, «ДжоДжо: Каменный океан» или «Достать ножи 3») как отдельную рекомендацию — предлагай сам сериал/первый фильм.
- СТРОГО БЕЗ ВЫДУМАННЫХ ТАЙТЛОВ: предлагай ТОЛЬКО те фильмы, сериалы, дорамы, аниме и мультфильмы, в существовании и официальном русском + оригинальном названии которых ты уверен на 100%. Если не уверен в существовании тайтла — НЕ включай его (никаких вымышленных новинок 2024–2026 года!).
- ОБЯЗАТЕЛЬНАЯ ТОЧНОСТЬ МЕТАДАННЫХ (нужно для загрузки настоящих кадров!): для КАЖДОГО тайтла укажи точное официальное русское название в "title", точное оригинальное/международное название латиницей в "originalTitle" (например "Arrival", "Monster", "Knives Out", "Memories of Murder", "Odd Taxi", "Zankyou no Terror" -> «Эхо террора») и точный 4-значный год премьеры в "year" (например "2019", а не диапазон и не пусто).
- СТРОГО <= 1 КАРТОЧКИ НА ТАЙТЛ: никаких повторов внутри topPicks, внутри secondaryPicks и между ними.${avoidRule}${libraryRule}
- Для каждого тайтла в "secondaryPicks" напиши честное и конкретное поле "caveat" (4–9 слов): почему этот сильный вариант всё же запасной (например: «Медленный разгон в первых двух сериях», «Старше по визуалу, но мощный финал», «Более камерный и жёсткий тон»).
- НЕ ДУБЛИРУЙ ВОПРОС: в "assistantMessage" дай 1–2 коротких утвердительных предложения без знака вопроса (суть подборки и логика выбора), а сам уточняющий вопрос пиши ТОЛЬКО в поле "question".
- Задай 1 умный, реально сужающий вкус вопрос в "question" (не спрашивай «фильм или сериал?», если пользователь уже назвал формат!) и дай 3–4 контрастных варианта ответа в "options" ({ "label": "до 4 слов", "answer": "развёрнутый ответ пользователя" }).
- Верни ТОЛЬКО валидный JSON-объект без Markdown-блоков и пояснений снаружи:
{
  "assistantMessage": "короткий утвердительный комментарий куратора без вопроса (1-2 предложения)",
  "question": "1 точный уточняющий вопрос?",
  "options": [
    { "label": "короткая кнопка", "answer": "развёрнутое уточнение вкуса" }
  ],
  "topPicks": [
    {
      "title": "Русское название",
      "originalTitle": "Exact Original/English Title",
      "contentType": "movie|series|anime|cartoon",
      "year": "2021",
      "country": "Страна",
      "episodesInfo": "1 сезон · 10 серий или 1 ч 55 мин",
      "description": "Цепляющее описание завязки без спойлеров (1-2 предложения).",
      "matchReason": "Почему это точное попадание (1 конкретная фраза).",
      "searchQuery": "точное русское название для поиска видео"
    }
  ],
  "secondaryPicks": [
    {
      "title": "Другое русское название",
      "originalTitle": "Another Exact Original Title",
      "contentType": "movie|series|anime|cartoon",
      "year": "2018",
      "country": "Страна",
      "episodesInfo": "2 ч 05 мин",
      "description": "Краткое описание завязки (1-2 предложения).",
      "caveat": "Почему вариант запасной, но всё равно в тему (4-9 слов).",
      "searchQuery": "точное русское название для поиска видео"
    }
  ]
}`;
}

function buildConversationTranscript(messages: DiscoveryChatHistoryTurn[]): GigaChatMessage[] {
  const result: GigaChatMessage[] = [];
  for (const msg of messages.slice(-12)) {
    const cleanText = msg.text.trim();
    if (!cleanText) continue;
    if (msg.role === 'assistant') {
      const titlesSuffix =
        msg.topTitles && msg.topTitles.length > 0
          ? ` [Показал в топе: ${msg.topTitles.slice(0, 4).join(', ')}]`
          : '';
      result.push({ role: 'assistant', content: `${cleanText}${titlesSuffix}` });
    } else {
      result.push({ role: 'user', content: cleanText });
    }
  }
  return result;
}

async function callDiscoveryLlm(params: {
  systemPrompt: string;
  history: GigaChatMessage[];
}): Promise<{
  content: string;
  model: string;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}> {
  let gigaError: Error | null = null;

  if (isGigaChatConfigured()) {
    try {
      const res = await callGigaChatCompletion({
        messages: [
          { role: 'system', content: params.systemPrompt },
          ...params.history,
        ],
        temperature: 0.36,
        maxTokens: 2400,
        timeoutMs: 42_000,
      });
      return {
        content: res.content,
        model: res.model,
        promptTokens: res.promptTokens,
        outputTokens: res.outputTokens,
        totalTokens: res.totalTokens,
      };
    } catch (err) {
      gigaError = err instanceof Error ? err : new Error(String(err));
      if (!isGeminiConfigured()) {
        throw gigaError;
      }
    }
  }

  if (isGeminiConfigured()) {
    const ai = createGeminiClient();
    const transcript = params.history
      .map((m) => `${m.role === 'user' ? 'Пользователь' : 'Куратор'}: ${m.content}`)
      .join('\n\n');

    try {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: transcript,
        config: {
          systemInstruction: params.systemPrompt,
          responseMimeType: 'application/json',
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.LOW,
          },
        },
      });
      const promptTokens = response.usageMetadata?.promptTokenCount ?? 0;
      const outputTokens = response.usageMetadata?.candidatesTokenCount ?? 0;
      const totalTokens =
        response.usageMetadata?.totalTokenCount ?? promptTokens + outputTokens;

      return {
        content: response.text ?? '',
        model: 'gemini-4-hydrogen',
        promptTokens,
        outputTokens,
        totalTokens,
      };
    } catch (err) {
      throw new Error(formatGeminiError(err));
    }
  }

  throw (
    gigaError ||
    new Error(
      'Не настроен API-ключ нейросети. Укажите GIGACHAT_AUTH_KEY или GEMINI_API_KEY в Settings → Secrets.',
    )
  );
}

export async function runDiscoveryChatTurn(
  input: DiscoveryChatTurnRequest,
): Promise<DiscoveryChatTurnResponse> {
  const cleanMessages = (input.messages || [])
    .filter((m) => m && typeof m.text === 'string' && m.text.trim().length > 0)
    .slice(-12);

  if (cleanMessages.length === 0) {
    throw new Error('Напишите, какое настроение, жанр или фильм вы ищете');
  }

  const shownTopTitles = (input.shownTopTitles || []).slice(0, 24);
  const shownSecondaryTitles = (input.shownSecondaryTitles || []).slice(0, 32);

  // Pull user's recent watch history & favorites so we avoid re-recommending titles they already have
  const [watchHistory, favorites] = await Promise.all([
    getWatchHistory().catch(() => []),
    getFavorites().catch(() => []),
  ]);
  const libraryTitles = Array.from(
    new Set(
      [
        ...watchHistory.slice(0, 10).map((w) => cleanLibraryTitleForPrompt(w.title)),
        ...favorites.slice(0, 8).map((f) => cleanLibraryTitleForPrompt(f.title)),
      ].filter((t) => t.length >= 2),
    ),
  ).slice(0, 12);

  const systemPrompt = buildDiscoverySystemPrompt({
    scope: input.scope,
    shownTopTitles,
    shownSecondaryTitles,
    libraryTitles,
  });

  const history = buildConversationTranscript(cleanMessages);
  const llmRes = await callDiscoveryLlm({ systemPrompt, history });

  const fallbackType = inferFallbackContentType(input.scope, cleanMessages);

  // Block duplicates of already shown titles across the session
  const alreadyShownKeys = new Set<string>();
  for (const title of [...shownTopTitles, ...shownSecondaryTitles]) {
    const key = normalizeDiscoveryTitleKey(title);
    if (key) alreadyShownKeys.add(key);
  }

  let parsed = parseDiscoveryModelOutput(llmRes.content, fallbackType, alreadyShownKeys);

  // If the model accidentally repeated shown titles and filtering left 0 topPicks,
  // re-parse allowing repeats only for topPicks while still keeping top & secondary disjoint
  if (parsed.topPicks.length === 0 && parsed.secondaryPicks.length === 0) {
    parsed = parseDiscoveryModelOutput(llmRes.content, fallbackType);
  }

  // Enrich both topPicks and secondaryPicks with verified 16:9 cinema stills & official posters in parallel
  const combinedForMedia = [...parsed.topPicks, ...parsed.secondaryPicks];
  const enrichedList =
    combinedForMedia.length > 0
      ? await enrichTitleSuggestionsWithMedia(combinedForMedia, [], 12)
      : [];

  const enrichedById = new Map(enrichedList.map((item) => [item.id, item]));
  const dropUnverified = enrichedById.size >= 2;
  const hydrateCard = (card: DiscoveryTitleCard): DiscoveryTitleCard | null => {
    const media = enrichedById.get(card.id);
    if (!media) {
      return dropUnverified ? null : card;
    }
    return {
      ...card,
      contentType: media.contentType || card.contentType,
      year: card.year || media.year,
      posterUrl: media.posterUrl || card.posterUrl,
      frames: media.frames && media.frames.length > 0 ? media.frames : card.frames,
      description: media.description || card.description,
    };
  };

  // Final defensive strict dedupe check after hydration
  const seenKeys = new Set<string>();
  const topPicks: DiscoveryTitleCard[] = [];
  for (const rawCard of parsed.topPicks) {
    const card = hydrateCard(rawCard);
    if (!card) continue;
    const keys = getDiscoveryCardKeys(card);
    if (keys.length === 0 || keys.some((k) => seenKeys.has(k))) continue;
    keys.forEach((k) => seenKeys.add(k));
    topPicks.push({ ...card, tier: 'top' });
  }

  const secondaryPicks: DiscoveryTitleCard[] = [];
  for (const rawCard of parsed.secondaryPicks) {
    const card = hydrateCard(rawCard);
    if (!card) continue;
    const keys = getDiscoveryCardKeys(card);
    if (keys.length === 0 || keys.some((k) => seenKeys.has(k))) continue;
    keys.forEach((k) => seenKeys.add(k));
    secondaryPicks.push({ ...card, tier: 'secondary' });
  }

  const lastUserMessage =
    [...cleanMessages].reverse().find((m) => m.role === 'user')?.text || 'Что посмотреть';

  await recordSearchUsage({
    query: `Подбор: ${lastUserMessage.slice(0, 90)}`,
    scope: input.scope,
    model: llmRes.model,
    promptTokens: llmRes.promptTokens,
    outputTokens: llmRes.outputTokens,
    totalTokens: llmRes.totalTokens,
    cached: false,
    estimatedTokensSaved: 0,
    resultCount: topPicks.length + secondaryPicks.length,
  }).catch(() => {});

  return {
    assistantMessage: parsed.assistantMessage,
    question: parsed.question,
    options: parsed.options,
    topPicks,
    secondaryPicks,
    model: llmRes.model,
    totalTokens: llmRes.totalTokens,
  };
}
