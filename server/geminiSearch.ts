import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  EconomyMode,
  SearchClarificationTurn,
  SearchProgressEvent,
  SearchResponse,
  SearchScope,
  SelectedTitlePick,
  VideoSearchResult,
} from '../src/shared/types.ts';
import {
  AVG_TOKENS_WITHOUT_OPTIMIZATION,
  buildCompactSearchPrompt,
  buildSearchCacheKey,
  extractRutubeId,
  extractVkVideoIds,
  formatDuration,
  isSafeHttpUrl,
  mergeAndRankVideoResults,
  type GroundingChunkLike,
} from '../src/shared/videoUtils.ts';
import { safeFetch } from './security.ts';
import {
  getCachedSearch,
  recordSearchUsage,
  setCachedSearch,
} from './storage.ts';
import { isRutubePaywallChannel, runDirectMultiSearch } from './directSearch.ts';
import { isFreeFormDescriptiveQuery } from '../src/shared/searchRelevance.ts';
import { isBroadOrAmbiguousQuery } from '../src/shared/searchDiscovery.ts';
import {
  filterPlayableRutubeResults,
  hasContentTypeMismatchInResults,
  hasJunkVideoInResults,
  isFranchiseHijackOfQuery,
  isGigaChatConfigured,
  isPlayableInApp,
  searchVideosWithGigaChat,
  searchVideosWithGigaChatFast,
  suggestTitlesWithGigaChat,
} from './gigachatSearch.ts';
import {
  researchEntityViaSearchEngine,
  searchOpenWebForMedia,
} from './webDiscovery.ts';

function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY;
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'API-ключ Gemini не настроен. Укажите GEMINI_API_KEY в настройках проекта (Settings > Secrets).',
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

async function resolveGroundingRedirect(uri: string): Promise<string> {
  try {
    const parsed = new URL(uri);
    if (!parsed.hostname.includes('vertexaisearch.cloud.google.com')) {
      return uri;
    }
    const { finalUrl, response } = await safeFetch(uri, {
      method: 'GET',
      timeoutMs: 4500,
      maxRedirects: 5,
    });
    await response.body?.cancel().catch(() => {});
    return isSafeHttpUrl(finalUrl) ? finalUrl : uri;
  } catch {
    return uri;
  }
}

function extractMetaTag(html: string, property: string): string | undefined {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const reversePattern = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
    'i',
  );
  const raw = html.match(pattern)?.[1] ?? html.match(reversePattern)?.[1];
  if (!raw) return undefined;
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/**
 * Enriches Rutube and VK Video results directly using their public metadata endpoints.
 * Consumes 0 LLM tokens while adding accurate thumbnails, real durations, and channel names.
 */
async function enrichVideoMetadata(
  item: VideoSearchResult,
): Promise<VideoSearchResult> {
  const rutubeId = extractRutubeId(item.url);
  if (rutubeId) {
    try {
      const { response } = await safeFetch(
        `https://rutube.ru/api/video/${rutubeId}/?format=json`,
        { timeoutMs: 5000 },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          title?: string;
          thumbnail_url?: string;
          duration?: number;
          author?: { name?: string };
          publication_ts?: string;
        };
        return {
          ...item,
          title: data.title?.trim() || item.title,
          thumbnail:
            data.thumbnail_url && isSafeHttpUrl(data.thumbnail_url)
              ? data.thumbnail_url
              : item.thumbnail,
          durationSeconds:
            typeof data.duration === 'number' ? data.duration : item.durationSeconds,
          duration:
            typeof data.duration === 'number'
              ? formatDuration(data.duration)
              : item.duration,
          channel: data.author?.name?.trim() || item.channel,
          publishedAt: data.publication_ts || item.publishedAt,
        };
      }
    } catch {
      return item;
    }
  }

  const vkIds = extractVkVideoIds(item.url);
  if (vkIds) {
    try {
      const targetUrl = `https://vkvideo.ru/video${vkIds.oid}_${vkIds.id}`;
      const { response } = await safeFetch(targetUrl, { timeoutMs: 5000 });
      if (response.ok) {
        const html = (await response.text()).slice(0, 120_000);
        const ogTitle = extractMetaTag(html, 'og:title');
        const ogImage = extractMetaTag(html, 'og:image');
        const ogDuration = extractMetaTag(html, 'og:video:duration');
        const durationSeconds = ogDuration ? Number(ogDuration) : undefined;
        return {
          ...item,
          title: ogTitle && ogTitle.length > 2 ? ogTitle : item.title,
          thumbnail:
            ogImage && isSafeHttpUrl(ogImage) ? ogImage : item.thumbnail,
          durationSeconds:
            durationSeconds && Number.isFinite(durationSeconds)
              ? durationSeconds
              : item.durationSeconds,
          duration:
            durationSeconds && Number.isFinite(durationSeconds)
              ? formatDuration(durationSeconds)
              : item.duration,
        };
      }
    } catch {
      return item;
    }
  }

  return item;
}

export interface SearchVideosInput {
  query: string;
  scope: SearchScope;
  economyMode: EconomyMode;
  forceRefresh?: boolean;
  depth?: number;
  excludeUrls?: string[];
  clarifications?: SearchClarificationTurn[];
  selectedTitle?: SelectedTitlePick;
  onProgress?: (event: SearchProgressEvent) => void;
}

export function formatGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('403')
  ) {
    return 'Недействительный или отсутствующий API-ключ Gemini. Проверьте ключ в панели Settings → Secrets.';
  }

  if (
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('quota')
  ) {
    return 'Превышена квота API нейросети (429). Подключите ключ с расширенным тарифом в Settings → Secrets или используйте прямой поиск по VK Видео, Rutube и AniLibria (0 токенов).';
  }

  if (lower.includes('not_found') || lower.includes('404')) {
    return 'Выбранная модель нейросети временно недоступна (404). Попробуйте переключить режим поиска.';
  }

  if (lower.includes('abort') || lower.includes('timeout') || lower.includes('fetch failed')) {
    return 'Не удалось связаться с сервером нейросети. Проверьте подключение и попробуйте снова.';
  }

  // Strip raw JSON envelopes if present
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) {
      return parsed.error.message;
    }
  } catch {
    // Plain text message
  }

  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}

export async function searchVideosWithAI(
  input: SearchVideosInput,
): Promise<SearchResponse> {
  const cleanQuery = input.query.trim();
  const emit = input.onProgress ?? (() => {});
  const depth = Math.max(1, Math.min(5, input.depth ?? 1));
  const excludeUrls = input.excludeUrls ?? [];
  const excludeSet = new Set(
    excludeUrls.map((u) => u.trim().toLowerCase().replace(/\/+$/, '')),
  );
  const hasClarifications = Boolean(input.clarifications && input.clarifications.length > 0);
  const skipCache = Boolean(
    input.forceRefresh || depth > 1 || excludeSet.size > 0 || hasClarifications,
  );

  if (!cleanQuery) {
    throw new Error('Введите поисковый запрос');
  }
  if (cleanQuery.length > 200) {
    throw new Error('Запрос слишком длинный (максимум 200 символов)');
  }

  if (input.economyMode === 'direct') {
    const cacheKey = buildSearchCacheKey(cleanQuery, input.scope, 'direct');
    if (!skipCache) {
      const cached = await getCachedSearch(cacheKey);
      const hasBrokenCachedItems = cached?.results.some((r) => !isPlayableInApp(r)) ?? false;
      const hasPaywallRutubeCached =
        cached?.results.some(
          (r) => r.platform === 'rutube' && isRutubePaywallChannel(r.channel),
        ) ?? false;
      if (cached && !hasBrokenCachedItems && !hasPaywallRutubeCached) {
        const filteredCachedResults = await filterPlayableRutubeResults(cached.results);
        if (filteredCachedResults.length > 0 || cached.results.length === 0) {
          emit({
            stage: 'cache',
            step: 1,
            totalSteps: 1,
            title: 'Загружаем сохранённый результат из кэша (0 токенов)',
          });
          await recordSearchUsage({
            query: cleanQuery,
            scope: input.scope,
            model: 'direct-multi-search',
            promptTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cached: true,
            estimatedTokensSaved: AVG_TOKENS_WITHOUT_OPTIMIZATION,
            resultCount: filteredCachedResults.length,
          });
          return {
            ...cached,
            results: filteredCachedResults,
            usage: {
              ...cached.usage,
              cached: true,
            },
          };
        }
      }
    }

    emit({
      stage: 'searching',
      step: 1,
      totalSteps: depth > 1 ? 3 : 2,
      title:
        depth > 1
          ? `Раунд ${depth} · Ищем через поисковик новые сайты и плейлисты`
          : 'Прямой поиск по 11 видеоплощадкам (0 токенов)',
      detail:
        depth > 1
          ? 'Ищем специализированные сайты, плейлисты Rutube и разбираем страницы на наличие плеера и серий…'
          : 'Проверяем опечатки и опрашиваем VK Видео, Rutube, AniLibria, AnimeVost и др.…',
    });

    let results: VideoSearchResult[] = [];
    let sourcesUsed: string[] = [];
    let correctedQuery: string | undefined;
    let suggestedTitles: string[] | undefined;

    if (depth > 1) {
      const webRes = await searchOpenWebForMedia({
        canonicalTitle: cleanQuery,
        webQueries: [
          `${cleanQuery} смотреть онлайн все серии сайт`,
          `${cleanQuery} rutube плейлист`,
        ],
        contentType: input.scope === 'anime' ? 'anime' : 'series',
        depth,
        excludeUrls: excludeSet,
        onSmartParseStart: (sitesCount) => {
          emit({
            stage: 'parsing',
            step: 2,
            totalSteps: 3,
            title: `Умный парсинг ${sitesCount} найденных сайтов`,
            detail: 'Проверяем страницы на встроенный плеер, постеры и список серий…',
          });
        },
      });
      results = webRes.candidates.filter(
        (r) => !excludeSet.has(r.url.trim().toLowerCase().replace(/\/+$/, '')),
      );
      sourcesUsed = webRes.sourcesUsed;
    } else {
      const isFreeForm = isFreeFormDescriptiveQuery(cleanQuery);
      let effectiveSearchQuery = cleanQuery;
      let usedWebRecon = false;
      let inferredMediaType: import('../src/shared/types.ts').MediaContentType | undefined;

      if (isFreeForm) {
        emit({
          stage: 'analyzing',
          step: 1,
          totalSteps: 2,
          title: 'Ищем в интернете, о каком фильме или сериале речь…',
          detail: `Определяем точное название по описанию «${cleanQuery}» через Википедию и поисковик…`,
        });
        const recon = await researchEntityViaSearchEngine(cleanQuery).catch(() => ({
          facts: [],
          resolvedTitles: undefined,
          inferredTypeHint: undefined,
        }));
        if (recon.inferredTypeHint) {
          inferredMediaType = recon.inferredTypeHint;
        }
        if (recon.resolvedTitles && recon.resolvedTitles.length > 0) {
          effectiveSearchQuery = recon.resolvedTitles[0];
          correctedQuery = recon.resolvedTitles[0];
          suggestedTitles = recon.resolvedTitles.slice(0, 4);
          usedWebRecon = true;
        }
      }

      const directOut = await runDirectMultiSearch(effectiveSearchQuery, input.scope, {
        inferredMediaType,
      });
      results = directOut.results;
      sourcesUsed = usedWebRecon
        ? ['Разведка (поисковик)', ...directOut.sourcesUsed]
        : directOut.sourcesUsed;
      if (!correctedQuery) {
        correctedQuery = directOut.correctedQuery;
      }

      // If non-freeform direct search returned 0 results, also try free internet recon before giving up
      if (results.length === 0 && !usedWebRecon) {
        const recon = await researchEntityViaSearchEngine(cleanQuery).catch(() => ({
          facts: [],
          resolvedTitles: undefined,
          inferredTypeHint: undefined,
        }));
        const fallbackTitle = recon.resolvedTitles?.[0];
        if (
          fallbackTitle &&
          fallbackTitle.toLowerCase().trim() !== cleanQuery.toLowerCase().trim()
        ) {
          const retryOut = await runDirectMultiSearch(fallbackTitle, input.scope, {
            inferredMediaType: recon.inferredTypeHint,
          });
          if (retryOut.results.length > 0) {
            results = retryOut.results;
            sourcesUsed = ['Разведка (поисковик)', ...retryOut.sourcesUsed];
            correctedQuery = fallbackTitle;
            suggestedTitles = recon.resolvedTitles?.slice(0, 4);
          } else if (recon.resolvedTitles && recon.resolvedTitles.length > 0) {
            suggestedTitles = recon.resolvedTitles.slice(0, 4);
          }
        }
      }
    }

    if (!suggestedTitles && correctedQuery) {
      suggestedTitles = [correctedQuery];
    }

    // If direct search found nothing and GigaChat is configured, ask it for likely real movie/anime spellings
    if (results.length === 0 && depth === 1 && isGigaChatConfigured()) {
      emit({
        stage: 'refining',
        step: 2,
        totalSteps: 2,
        title: 'Подбираем возможные правильные названия…',
        detail: 'Точных совпадений не нашлось — проверяем, не перепутано ли название фильма или аниме.',
      });
      const aiSuggestions = await suggestTitlesWithGigaChat(cleanQuery, input.scope);
      if (aiSuggestions.length > 0) {
        suggestedTitles = aiSuggestions;
      }
    }

    const saved = AVG_TOKENS_WITHOUT_OPTIMIZATION;
    const directPayload: SearchResponse = {
      query: cleanQuery,
      correctedQuery,
      suggestedTitles,
      scope: input.scope,
      economyMode: 'direct',
      results,
      sourcesUsed,
      searchDepth: depth,
      usage: {
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        model: depth > 1 ? 'web-smart-parser' : 'direct-multi-search',
        cached: false,
        estimatedTokensSaved: saved,
      },
      searchedAt: new Date().toISOString(),
    };

    if (results.length > 0 && !skipCache) {
      await setCachedSearch(cacheKey, directPayload);
    }

    await recordSearchUsage({
      query: cleanQuery,
      scope: input.scope,
      model: depth > 1 ? 'web-smart-parser' : 'direct-multi-search',
      promptTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cached: false,
      estimatedTokensSaved: saved,
      resultCount: results.length,
    });

    emit({
      stage: 'done',
      step: depth > 1 ? 3 : 2,
      totalSteps: depth > 1 ? 3 : 2,
      title: depth > 1 ? `Раунд ${depth} завершён` : 'Поиск завершён',
      detail: `Найдено ${results.length} вариантов.`,
    });

    return directPayload;
  }

  // GigaChat Fast mode (GigaChat-2 Lite — fast clean search without recon, frames, or dialogue)
  if (input.economyMode === 'gigachat_fast') {
    const fastCacheKey = buildSearchCacheKey(cleanQuery, input.scope, 'gigachat_fast');
    if (!skipCache) {
      const cached = await getCachedSearch(fastCacheKey);
      const hasBrokenCachedItems = cached?.results.some((r) => !isPlayableInApp(r)) ?? false;
      const hasFormatMismatchCache = Boolean(
        cached?.deepAnalysis &&
          hasContentTypeMismatchInResults(cached.results, cached.deepAnalysis.contentType),
      );
      const hasJunkCache = Boolean(
        cached?.deepAnalysis &&
          hasJunkVideoInResults(cached.results, cached.deepAnalysis.contentType),
      );
      if (cached && !hasBrokenCachedItems && !hasFormatMismatchCache && !hasJunkCache) {
        const filteredCachedResults = await filterPlayableRutubeResults(cached.results);
        if (filteredCachedResults.length > 0 || cached.results.length === 0) {
          emit({
            stage: 'cache',
            step: 2,
            totalSteps: 2,
            title: 'Загружаем быстрый результат из кэша (0 токенов)',
          });
          const saved = Math.max(cached.usage.totalTokens, 350);
          await recordSearchUsage({
            query: cleanQuery,
            scope: input.scope,
            model: cached.usage.model || 'GigaChat-2',
            promptTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cached: true,
            estimatedTokensSaved: saved,
            resultCount: filteredCachedResults.length,
          });
          return {
            ...cached,
            results: filteredCachedResults,
            usage: {
              ...cached.usage,
              promptTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              cached: true,
              estimatedTokensSaved: saved,
            },
          };
        }
      }
    }

    const fastPayload = await searchVideosWithGigaChatFast(cleanQuery, input.scope, {
      depth,
      excludeUrls,
      selectedTitle: input.selectedTitle,
      onProgress: emit,
    });

    if (fastPayload.results.length > 0 && !skipCache) {
      await setCachedSearch(fastCacheKey, fastPayload);
    }

    await recordSearchUsage({
      query: cleanQuery,
      scope: input.scope,
      model: fastPayload.usage.model,
      promptTokens: fastPayload.usage.promptTokens,
      outputTokens: fastPayload.usage.outputTokens,
      totalTokens: fastPayload.usage.totalTokens,
      cached: false,
      estimatedTokensSaved: fastPayload.usage.estimatedTokensSaved,
      resultCount: fastPayload.results.length,
    });

    return fastPayload;
  }

  // GigaChat Deep Search mode (or automatic route when clarifications are provided or Gemini isn't configured)
  const useGigaChat =
    input.economyMode === 'gigachat' ||
    (hasClarifications && isGigaChatConfigured()) ||
    (!isGeminiConfigured() && isGigaChatConfigured());

  if (useGigaChat) {
    const isExactPick = Boolean(input.selectedTitle?.title?.trim());
    const cacheQueryBasis = isExactPick
      ? `${cleanQuery}|exact:${input.selectedTitle!.title.trim()}|${input.selectedTitle!.contentType || ''}|${input.selectedTitle!.year || ''}|${input.selectedTitle!.originalTitle || ''}`
      : cleanQuery;
    const gigaCacheKey = buildSearchCacheKey(cacheQueryBasis, input.scope, 'gigachat');
    if (!skipCache) {
      const cached = await getCachedSearch(gigaCacheKey);
      const isStaleDiscoveryCache =
        !isExactPick &&
        isBroadOrAmbiguousQuery(cleanQuery) &&
        (!cached?.titleSuggestions || cached.titleSuggestions.length === 0);
      const hasUnexpectedSuggestionsOnExactPick = Boolean(
        isExactPick && cached?.titleSuggestions && cached.titleSuggestions.length > 0,
      );
      const hasSelectedTypeMismatchCache = Boolean(
        isExactPick &&
          input.selectedTitle?.contentType &&
          cached?.deepAnalysis?.contentType &&
          cached.deepAnalysis.contentType !== input.selectedTitle.contentType,
      );
      const hasBrokenCachedItems = cached?.results.some((r) => !isPlayableInApp(r)) ?? false;
      const hasHijackedCachedTitle = Boolean(
        cached?.deepAnalysis?.canonicalTitle &&
          !cached.deepAnalysis.isBroadQuery &&
          !isFreeFormDescriptiveQuery(cleanQuery) &&
          isFranchiseHijackOfQuery(cleanQuery, cached.deepAnalysis.canonicalTitle),
      );
      const isLegacyLiteCache = /^gigachat-2(?::|$)/i.test((cached?.usage?.model || '').trim());
      const hasFormatMismatchCache = Boolean(
        cached?.deepAnalysis &&
          hasContentTypeMismatchInResults(cached.results, cached.deepAnalysis.contentType),
      );
      const hasJunkCache = Boolean(
        cached?.deepAnalysis &&
          hasJunkVideoInResults(cached.results, cached.deepAnalysis.contentType),
      );
      const hasStaleAnimeCatalogCache = Boolean(
        cached?.results.some(
          (r) =>
            ((r.platform === 'anime365' || r.platform === 'anime') && !r.releaseStatus) ||
            (r.platform === 'rutube' &&
              /^(?:start|premier|viju|иви|ivi|amediateka|амедиатека|wink|kion|more\.?tv|okko|кинопоиск)$/i.test(
                (r.channel || '').trim(),
              )),
        ) ||
          cached?.titleSuggestions?.some((s) =>
            [s.posterUrl, ...(s.frames ?? [])].some((u) => Boolean(u && /\/missing_|\/assets\/globals\/missing/i.test(u))),
          ),
      );
      // Only reuse cached GigaChat entries that were produced by Deep Search (with deepAnalysis),
      // contain exclusively playable in-app URLs, did not hijack the query into another franchise,
      // match their declared format (no anime inside dorama/series), have zero actor-livestream/junk items,
      // were not generated by legacy GigaChat-2 Lite, respect exact-pick suggestion suppression,
      // include accurate ongoing Anime365/YummyAnime metadata without 404 placeholders, and include visual titleSuggestions for broad queries.
      if (
        cached &&
        cached.deepAnalysis &&
        !isStaleDiscoveryCache &&
        !hasUnexpectedSuggestionsOnExactPick &&
        !hasSelectedTypeMismatchCache &&
        !hasBrokenCachedItems &&
        !hasHijackedCachedTitle &&
        !isLegacyLiteCache &&
        !hasFormatMismatchCache &&
        !hasJunkCache &&
        !hasStaleAnimeCatalogCache
      ) {
        const filteredCachedResults = await filterPlayableRutubeResults(cached.results);
        if (filteredCachedResults.length > 0 || cached.results.length === 0) {
          emit({
            stage: 'cache',
            step: 4,
            totalSteps: 4,
            title: 'Найден готовый результат глубокого поиска в кэше',
            detail: 'Открываем мгновенно без повторного расхода токенов GigaChat.',
            mediaType: cached.deepAnalysis.contentType,
            mediaTypeLabel: cached.deepAnalysis.contentTypeLabel,
          });
          const saved = Math.max(cached.usage.totalTokens, 450);
          await recordSearchUsage({
            query: cleanQuery,
            scope: input.scope,
            model: cached.usage.model || 'GigaChat',
            promptTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            cached: true,
            estimatedTokensSaved: saved,
            resultCount: filteredCachedResults.length,
          });
          return {
            ...cached,
            results: filteredCachedResults,
            usage: {
              ...cached.usage,
              promptTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              cached: true,
              estimatedTokensSaved: saved,
            },
          };
        }
      }
    }

    const gigaPayload = await searchVideosWithGigaChat(cleanQuery, input.scope, {
      depth,
      excludeUrls,
      clarifications: input.clarifications,
      selectedTitle: input.selectedTitle,
      onProgress: emit,
    });
    if ((gigaPayload.results.length > 0 || (gigaPayload.titleSuggestions?.length ?? 0) > 0) && !skipCache) {
      await setCachedSearch(gigaCacheKey, gigaPayload);
    }
    await recordSearchUsage({
      query: cleanQuery,
      scope: input.scope,
      model: gigaPayload.usage.model,
      promptTokens: gigaPayload.usage.promptTokens,
      outputTokens: gigaPayload.usage.outputTokens,
      totalTokens: gigaPayload.usage.totalTokens,
      cached: false,
      estimatedTokensSaved: gigaPayload.usage.estimatedTokensSaved,
      resultCount: gigaPayload.results.length,
    });
    return gigaPayload;
  }

  const cacheKey = buildSearchCacheKey(cleanQuery, input.scope, input.economyMode);

  if (!skipCache) {
    const cached = await getCachedSearch(cacheKey);
    if (cached) {
      emit({
        stage: 'cache',
        step: 1,
        totalSteps: 1,
        title: 'Загружаем результат из кэша (0 токенов)',
      });
      const saved = Math.max(cached.usage.totalTokens, 350);
      await recordSearchUsage({
        query: cleanQuery,
        scope: input.scope,
        model: cached.usage.model,
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cached: true,
        estimatedTokensSaved: saved,
        resultCount: cached.results.length,
      });

      return {
        ...cached,
        usage: {
          ...cached.usage,
          promptTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cached: true,
          estimatedTokensSaved: saved,
        },
      };
    }
  }

  let effectiveGeminiQuery = cleanQuery;
  let geminiCorrectedQuery: string | undefined;
  let geminiSuggestedTitles: string[] | undefined;

  if (isFreeFormDescriptiveQuery(cleanQuery)) {
    emit({
      stage: 'analyzing',
      step: 1,
      totalSteps: 2,
      title: 'Ищем в интернете, о чём ваш запрос…',
      detail: `Уточняем официальное название для «${cleanQuery}» через Википедию и поисковик…`,
    });
    const recon = await researchEntityViaSearchEngine(cleanQuery).catch(() => ({
      facts: [],
      resolvedTitles: undefined,
    }));
    if (recon.resolvedTitles && recon.resolvedTitles.length > 0) {
      effectiveGeminiQuery = recon.resolvedTitles[0];
      geminiCorrectedQuery = recon.resolvedTitles[0];
      geminiSuggestedTitles = recon.resolvedTitles.slice(0, 4);
    }
  }

  emit({
    stage: 'searching',
    step: 1,
    totalSteps: 2,
    title: 'Ищем видео через ИИ-поиск',
    detail: geminiCorrectedQuery
      ? `Уточнили название «${geminiCorrectedQuery}» — подбираем ссылки на VK Видео, Rutube и др.…`
      : 'Подбираем ссылки на VK Видео, Rutube, AniLibria и AnimeGO…',
  });

  const ai = createGeminiClient();
  const prompt = buildCompactSearchPrompt(effectiveGeminiQuery, input.scope);

  // Ultra mode uses gemini-3.1-flash-lite (MINIMAL thinking = 0 reasoning tokens),
  // Balanced mode uses gemini-4-hydrogen (LOW thinking).
  const preferredModel =
    input.economyMode === 'ultra' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

  let usedModel = preferredModel;
  let response;

  try {
    response = await ai.models.generateContent({
      model: preferredModel,
      contents: prompt,
      config: {
        systemInstruction:
          'Ты поисковик видео. Отвечай предельно кратко, только списком найденных ссылок без вступлений и комментариев.',
        tools: [{ googleSearch: {} }],
        thinkingConfig: {
          thinkingLevel:
            preferredModel === 'gemini-3.1-flash-lite'
              ? ThinkingLevel.MINIMAL
              : ThinkingLevel.LOW,
        },
      },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isQuotaOrAuth =
      rawMsg.includes('429') ||
      rawMsg.includes('RESOURCE_EXHAUSTED') ||
      rawMsg.includes('403') ||
      rawMsg.includes('API_KEY');

    // Only fall back from Flash Lite to Hydrogen on unsupported-tool/model errors (400/404), never on 429/auth
    if (preferredModel === 'gemini-3.1-flash-lite' && !isQuotaOrAuth) {
      usedModel = 'gemini-4-hydrogen';
      try {
        response = await ai.models.generateContent({
          model: usedModel,
          contents: prompt,
          config: {
            systemInstruction:
              'Ты поисковик видео. Отвечай предельно кратко, только списком найденных ссылок без вступлений и комментариев.',
            tools: [{ googleSearch: {} }],
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.LOW,
            },
          },
        });
      } catch (fallbackErr) {
        throw new Error(formatGeminiError(fallbackErr));
      }
    } else {
      throw new Error(formatGeminiError(err));
    }
  }

  const rawText = response.text ?? '';
  const rawChunks = (response.candidates?.[0]?.groundingMetadata?.groundingChunks ??
    []) as GroundingChunkLike[];

  // Resolve up to 10 grounding redirect URIs in parallel so real VK/Rutube URLs are captured
  const resolvedChunks: GroundingChunkLike[] = await Promise.all(
    rawChunks.slice(0, 10).map(async (chunk) => {
      if (!chunk.web?.uri) return chunk;
      const resolvedUri = await resolveGroundingRedirect(chunk.web.uri);
      return {
        web: {
          uri: resolvedUri,
          title: chunk.web.title,
        },
      };
    }),
  );

  const merged = mergeAndRankVideoResults(
    rawText,
    resolvedChunks,
    input.scope,
    cleanQuery,
  );

  // On deeper rounds in Gemini modes, also run open-web discovery + smart HTML parsing!
  let extraWebCandidates: VideoSearchResult[] = [];
  let extraSources: string[] = [];
  if (depth > 1 && input.scope !== 'vk') {
    const webRes = await searchOpenWebForMedia({
      canonicalTitle: cleanQuery,
      webQueries: [
        `${cleanQuery} смотреть онлайн все серии сайт`,
        `${cleanQuery} rutube плейлист`,
      ],
      contentType: input.scope === 'anime' ? 'anime' : 'series',
      depth,
      excludeUrls: excludeSet,
      onSmartParseStart: (sitesCount) => {
        emit({
          stage: 'parsing',
          step: 2,
          totalSteps: 2,
          title: `Умный парсинг ${sitesCount} найденных сайтов`,
          detail: 'Извлекаем постеры, встроенные плееры и списки серий…',
        });
      },
    }).catch(() => ({ candidates: [], sourcesUsed: [], parsedSitesCount: 0, parsedWithEpisodesCount: 0 }));
    extraWebCandidates = webRes.candidates;
    extraSources = webRes.sourcesUsed;
  }

  // Enrich top 8 results via free public platform endpoints (0 LLM tokens)
  const enriched = await Promise.all(
    merged.slice(0, 8).map((item) => enrichVideoMetadata(item)),
  );
  const combined = [...extraWebCandidates, ...enriched, ...merged.slice(8)];
  const seenKeys = new Set<string>(excludeSet);
  const finalResults: VideoSearchResult[] = [];
  for (const item of combined) {
    const key = item.url.trim().toLowerCase().replace(/\/+$/, '');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    finalResults.push(item);
  }

  const usageMeta = response.usageMetadata;
  const promptTokens = usageMeta?.promptTokenCount ?? 0;
  const outputTokens = usageMeta?.candidatesTokenCount ?? 0;
  const totalTokens = usageMeta?.totalTokenCount ?? promptTokens + outputTokens;
  const estimatedTokensSaved = Math.max(
    0,
    AVG_TOKENS_WITHOUT_OPTIMIZATION - totalTokens,
  );

  const resultPayload: SearchResponse = {
    query: cleanQuery,
    correctedQuery: geminiCorrectedQuery,
    suggestedTitles: geminiSuggestedTitles,
    scope: input.scope,
    economyMode: input.economyMode,
    results: finalResults,
    sourcesUsed:
      geminiCorrectedQuery
        ? ['Разведка (поисковик)', ...extraSources]
        : extraSources.length > 0
          ? extraSources
          : undefined,
    searchDepth: depth,
    usage: {
      promptTokens,
      outputTokens,
      totalTokens,
      model: usedModel,
      cached: false,
      estimatedTokensSaved,
    },
    searchedAt: new Date().toISOString(),
  };

  if (finalResults.length > 0 && !skipCache) {
    await setCachedSearch(cacheKey, resultPayload);
  }

  await recordSearchUsage({
    query: cleanQuery,
    scope: input.scope,
    model: usedModel,
    promptTokens,
    outputTokens,
    totalTokens,
    cached: false,
    estimatedTokensSaved,
    resultCount: finalResults.length,
  });

  return resultPayload;
}
