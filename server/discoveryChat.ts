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
import { recordSearchUsage } from './storage.ts';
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

function buildDiscoverySystemPrompt(params: {
  scope: SearchScope;
  shownTopTitles: string[];
  shownSecondaryTitles: string[];
}): string {
  const scopeHint =
    params.scope === 'anime'
      ? 'Пользователь сейчас в разделе Аниме — делай главный упор на аниме и дунхуа, если в диалоге не попросили другое.'
      : params.scope === 'movies'
        ? 'Пользователь в разделе Кино — ориентируйся прежде всего на фильмы и сериалы, если не попросили аниме или мультфильмы.'
        : 'Подбирай из фильмов, сериалов, дорам, аниме и мультфильмов в соответствии с пожеланиями пользователя.';

  const avoidList = [...params.shownTopTitles, ...params.shownSecondaryTitles]
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 30);

  const avoidRule =
    avoidList.length > 0
      ? `\n- СТРОГО НЕ ПОВТОРЯЙ уже показанные тайтлы ни в topPicks, ни в secondaryPicks: ${avoidList.join(', ')}.`
      : '';

  return `Ты — умный кинокритик и персональный куратор сервиса «Кадр» в режиме подбора «Что посмотреть».
Твоя задача — вести живой, лаконичный диалог на русском языке, задавать точные наводящие вопросы и разделять рекомендации на два уровня:
1) "topPicks" (3–4 самых сильных и точных тайтла, которые ты показываешь прямо в чате)
2) "secondaryPicks" (4–6 менее перспективных, запасных, более нишевых или чуть дальше от идеального попадания тайтлов — пользователь увидит их на экране за чатом, когда закроет панель чата).

Правила:
- ${scopeHint}
- Предлагай ТОЛЬКО реально существующие, известные фильмы, сериалы, дорамы, аниме или мультфильмы. Никогда не выдумывай тайтлы.
- Каждый тайтл может встретиться НЕ БОЛЕЕ ОДНОГО РАЗА: никаких повторов внутри topPicks, внутри secondaryPicks и между ними (строго 1 карточка на уникальный тайтл, не предлагай разные сезоны одного сериала как разные карточки).${avoidRule}
- Для каждого тайтла в "secondaryPicks" обязательно напиши краткое поле "caveat" (4–9 слов): почему этот вариант запасной, а не в топе (например: «Неспешный старт, но сильный финал», «Старше по году, зато культовый», «Более нишевый юмор и формат», «Мрачнее запрошенного настроения»).
- Пиши "assistantMessage" дружелюбно и коротко (1–2 предложения, без воды и списков).
- Задай 1 полезный уточняющий вопрос в поле "question", чтобы сузить вкус пользователя, и предложи 3–4 коротких варианта ответа в "options" ({ "label": "до 4 слов", "answer": "развёрнутый ответ пользователя" }).
- Верни ТОЛЬКО валидный JSON-объект без Markdown-блоков и пояснений снаружи:
{
  "assistantMessage": "короткий комментарий куратора (1-2 предложения)",
  "question": "короткий уточняющий вопрос?",
  "options": [
    { "label": "короткая кнопка", "answer": "что именно хочет пользователь" }
  ],
  "topPicks": [
    {
      "title": "Русское название",
      "originalTitle": "Original Title",
      "contentType": "movie|series|anime|cartoon",
      "year": "2023",
      "country": "Страна",
      "episodesInfo": "1 сезон · 10 серий или 1 ч 55 мин",
      "description": "Живое описание завязки без спойлеров (1-2 предложения).",
      "matchReason": "Почему это точное попадание (1 короткая фраза).",
      "searchQuery": "точное название для поиска видео"
    }
  ],
  "secondaryPicks": [
    {
      "title": "Другое русское название",
      "originalTitle": "Another Title",
      "contentType": "movie|series|anime|cartoon",
      "year": "2019",
      "country": "Страна",
      "episodesInfo": "2 ч 05 мин",
      "description": "Краткое описание завязки (1-2 предложения).",
      "caveat": "Почему вариант запасной (4-9 слов).",
      "searchQuery": "точное название для поиска видео"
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
        temperature: 0.45,
        maxTokens: 2200,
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

  const systemPrompt = buildDiscoverySystemPrompt({
    scope: input.scope,
    shownTopTitles,
    shownSecondaryTitles,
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

  // Enrich both topPicks and secondaryPicks with real posters & frames in parallel
  const combinedForMedia = [...parsed.topPicks, ...parsed.secondaryPicks];
  const enrichedList =
    combinedForMedia.length > 0
      ? await enrichTitleSuggestionsWithMedia(combinedForMedia, [], 12)
      : [];

  const enrichedById = new Map(enrichedList.map((item) => [item.id, item]));
  const hydrateCard = (card: DiscoveryTitleCard): DiscoveryTitleCard => {
    const media = enrichedById.get(card.id);
    if (!media) return card;
    return {
      ...card,
      posterUrl: media.posterUrl || card.posterUrl,
      frames: media.frames && media.frames.length > 0 ? media.frames : card.frames,
      description: media.description || card.description,
    };
  };

  // Final defensive strict dedupe check after hydration
  const seenKeys = new Set<string>();
  const topPicks: DiscoveryTitleCard[] = [];
  for (const card of parsed.topPicks.map(hydrateCard)) {
    const keys = getDiscoveryCardKeys(card);
    if (keys.length === 0 || keys.some((k) => seenKeys.has(k))) continue;
    keys.forEach((k) => seenKeys.add(k));
    topPicks.push({ ...card, tier: 'top' });
  }

  const secondaryPicks: DiscoveryTitleCard[] = [];
  for (const card of parsed.secondaryPicks.map(hydrateCard)) {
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
