import test from 'node:test';
import assert from 'node:assert/strict';
import type { SearchProgressEvent, VideoSearchResult } from '../src/shared/types.ts';
import {
  buildCandidateListForGigaChat,
  DEFAULT_GIGACHAT_MODELS,
  ensureBalancedMultiSourceResults,
  executeWithModelFallback,
  extractJsonObject,
  extractRequestedPart,
  formatGigaChatError,
  getGigaChatModelChain,
  GigaChatHttpError,
  hasContentTypeMismatchInResults,
  hasJunkVideoInResults,
  isDialogueTitleSelection,
  isFormatCompatibleWithContentType,
  isFranchiseHijackOfQuery,
  isPlayableInApp,
  matchesRequestedSeason,
  parseGigaChatFilterVerdict,
  parseGigaChatIntent,
  parseGigaChatQueryExpansion,
  resolveGigaChatCaBundle,
  sanitizeCanonicalTitle,
  searchVideosWithGigaChat,
  searchVideosWithGigaChatFast,
  stripSeasonAndFormatQualifiers,
  tokenMatchesText,
} from './gigachatSearch.ts';
import { isRutubePaywallChannel } from './directSearch.ts';
import { isCandidateSuitableForSuggestionFrame, isRealMediaImageUrl } from './webDiscovery.ts';

test('parseGigaChatQueryExpansion extracts canonical and alternate queries from JSON or fenced code blocks', () => {
  const plain = parseGigaChatQueryExpansion(
    '{"canonical":"Гарри Поттер и философский камень","alt":"Harry Potter 2001"}',
    'гари потер 1',
  );
  assert.equal(plain.correctedQuery, 'Гарри Поттер и философский камень');
  assert.equal(plain.altQuery, 'Harry Potter 2001');

  const fenced = parseGigaChatQueryExpansion(
    '```json\n{"canonical":"Монолог фармацевта 1 сезон","alt":""}\n```',
    'монолог формацевта',
  );
  assert.equal(fenced.correctedQuery, 'Монолог фармацевта 1 сезон');
  assert.equal(fenced.altQuery, undefined);

  const invalid = parseGigaChatQueryExpansion('not valid json', 'Шрек');
  assert.equal(invalid.correctedQuery, 'Шрек');
  assert.equal(invalid.altQuery, undefined);
});

test('parseGigaChatIntent classifies contentType and extracts mixed-up movie title suggestions', () => {
  const raw = JSON.stringify({
    contentType: 'movie',
    canonicalTitle: 'Глубоководный горизонт',
    originalTitle: 'Deepwater Horizon',
    didYouMean: ['Глубоководный горизонт', 'Тихоокеанский рубеж'],
    searchQueries: ['Глубоководный горизонт фильм', 'Deepwater Horizon'],
    mustHave: 'полный фильм от 90 минут',
    exclude: 'трейлеры и короткие обзоры',
  });

  const intent = parseGigaChatIntent(raw, 'глубоководный рубеж', 'priority');
  assert.equal(intent.contentType, 'movie');
  assert.equal(intent.canonicalTitle, 'Глубоководный горизонт');
  assert.equal(intent.originalTitle, 'Deepwater Horizon');
  assert.deepEqual(intent.didYouMean, ['Глубоководный горизонт', 'Тихоокеанский рубеж']);
  assert.ok(intent.searchQueries.includes('Глубоководный горизонт'));
  assert.ok(intent.searchQueries.includes('Deepwater Horizon'));

  const regularVideoIntent = parseGigaChatIntent(
    '{"contentType":"video","canonicalTitle":"Обзор iPhone 17","didYouMean":[],"searchQueries":["Обзор iPhone 17"]}',
    'обзор айфон 17',
    'priority',
  );
  assert.equal(regularVideoIntent.contentType, 'video');
});

test('matchesRequestedSeason strictly enforces requested season across series and anime', () => {
  // Anime Season 1: allow implicit Season 1 & explicit 1 сезон; reject Season 2, sequels, and movies
  assert.equal(matchesRequestedSeason('Монолог фармацевта', 1, 'anime'), true);
  assert.equal(matchesRequestedSeason('Монолог фармацевта 1 сезон (2023)', 1, 'anime'), true);
  assert.equal(matchesRequestedSeason('Монолог фармацевта | 2 сезон 1-5 серии', 1, 'anime'), false);
  assert.equal(matchesRequestedSeason('Монолог фармацевта второй сезон', 1, 'anime'), false);
  assert.equal(matchesRequestedSeason('Монолог фармацевта 2 (2025)', 1, 'anime'), false);
  assert.equal(matchesRequestedSeason('Монолог фармацевта: Фильм (2026)', 1, 'anime'), false);
  assert.equal(
    matchesRequestedSeason('Монолог фармацевта: Сокровище покойной наложницы', 1, 'anime', {
      channel: 'Фильм · 2026',
      url: 'https://smotret-anime.com/catalog/kusuriya-no-hitorigoto-movie-41110',
    }),
    false,
  );

  // Series Season 2: allow Season 2, ranges 1-7, and 148-ep full playlists; reject Season 1 or 3
  assert.equal(matchesRequestedSeason('Менталист 2 сезон 7 серия', 2, 'series'), true);
  assert.equal(matchesRequestedSeason('Менталист 1-7 сезон все серии', 2, 'series'), true);
  assert.equal(
    matchesRequestedSeason('Менталист / The Mentalist - все серии', 2, 'series', {
      hasEpisodes: true,
      episodesCount: 148,
    }),
    true,
  );
  assert.equal(matchesRequestedSeason('Менталист 1 сезон все серии', 2, 'series'), false);
  assert.equal(matchesRequestedSeason('Менталист третий сезон', 2, 'series'), false);
});

test('isPlayableInApp blocks external ad/redirect sites and Shikimori while allowing playable in-app sources', () => {
  const base = {
    id: 'x',
    title: 'Test',
    channel: 'Test',
    duration: '24:00',
  };
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://spo-25.ru/news/1',
      platform: 'web',
      downloadableHint: 'web',
    }),
    false,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://serial.mentalist-tv.top/s2/',
      platform: 'web',
      downloadableHint: 'web',
    }),
    false,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://shikimori.one/animes/54492',
      platform: 'anime',
      channel: 'Shikimori',
      downloadableHint: 'extractor',
    }),
    false,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://mentalist-direct.example/s2',
      platform: 'web',
      downloadableHint: 'extractor',
    }),
    true,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://rutube.ru/plst/607023/',
      platform: 'rutube',
      downloadableHint: 'extractor',
    }),
    true,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      url: 'https://animevost.org/tip/tv/3094.html',
      platform: 'animevost',
      channel: 'AnimeVost',
      downloadableHint: 'extractor',
    }),
    true,
  );
});

test('buildCandidateListForGigaChat formats compact sanitized lines and parseGigaChatFilterVerdict filters strictly', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'vk_1',
      title: 'Глубоководный горизонт (2016) Полный фильм HD\nс переносом',
      url: 'https://vkvideo.ru/video1_1',
      platform: 'vk',
      channel: 'Кинотека',
      duration: '1:47:12',
      durationSeconds: 6432,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_2',
      title: 'Глубоководный горизонт — официальный трейлер',
      url: 'https://vkvideo.ru/video1_2',
      platform: 'vk',
      channel: 'Трейлеры',
      duration: '2:15',
      durationSeconds: 135,
      downloadableHint: 'extractor',
    },
    {
      id: 'rt_3',
      title: 'Обзор и разбор фильма Глубоководный горизонт за 10 минут',
      url: 'https://rutube.ru/video/abc/',
      platform: 'rutube',
      channel: 'Кинокритик',
      duration: '10:05',
      durationSeconds: 605,
      downloadableHint: 'extractor',
    },
  ];

  const list = buildCandidateListForGigaChat(candidates);
  assert.equal(list.split('\n').length, 3);
  assert.ok(list.includes('1. [VK Видео | 1:47:12 | Кинотека]'));
  assert.ok(!list.includes('HD\nс переносом'));

  const verdict = parseGigaChatFilterVerdict(
    JSON.stringify({
      summary: 'Оставлен полный фильм, отсеяны трейлер и 10-минутный обзор.',
      keep: [
        { id: 1, tag: 'Полный фильм HD' },
        { id: 99, tag: 'Несуществующий ID' },
      ],
    }),
    candidates,
  );

  assert.equal(verdict.parsedSuccessfully, true);
  assert.equal(verdict.kept.length, 1);
  assert.equal(verdict.kept[0].id, 'vk_1');
  assert.equal(verdict.kept[0].aiTag, 'Полный фильм HD');
  assert.match(verdict.summary ?? '', /отсеяны трейлер/i);
});

test('searchVideosWithGigaChat runs full 3-stage deep search, emits live progress, pre-cleans junk, and sums tokens', async () => {
  const events: SearchProgressEvent[] = [];
  let chatCallIndex = 0;

  const mockCandidates: VideoSearchResult[] = [
    {
      id: 'vk_trailer',
      title: 'Глубоководный горизонт — Трейлер',
      url: 'https://vkvideo.ru/video-1_100',
      platform: 'vk',
      channel: 'Trailers',
      duration: '2:20',
      durationSeconds: 140,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_full',
      title: 'Глубоководный горизонт (2016) HD 1080p',
      url: 'https://vkvideo.ru/video-1_200',
      platform: 'vk',
      channel: 'Кино HD',
      duration: '1:47:00',
      durationSeconds: 6420,
      downloadableHint: 'extractor',
    },
    {
      id: 'rt_review',
      title: 'Краткий пересказ фильма Глубоководный горизонт',
      url: 'https://rutube.ru/video/rev123/',
      platform: 'rutube',
      channel: 'Пересказы',
      duration: '12:30',
      durationSeconds: 750,
      downloadableHint: 'extractor',
    },
  ];

  const response = await searchVideosWithGigaChat('глубоководный рубеж', 'priority', {
    onProgress: (ev) => events.push(ev),
    deps: {
      callChat: async () => {
        chatCallIndex += 1;
        if (chatCallIndex === 1) {
          return {
            content: JSON.stringify({
              contentType: 'movie',
              canonicalTitle: 'Глубоководный горизонт',
              originalTitle: 'Deepwater Horizon',
              didYouMean: ['Глубоководный горизонт', 'Тихоокеанский рубеж'],
              searchQueries: ['Глубоководный горизонт'],
              mustHave: 'полный фильм',
              exclude: 'трейлеры и пересказы',
            }),
            model: 'GigaChat:2.0.28.2',
            promptTokens: 80,
            outputTokens: 45,
            totalTokens: 125,
          };
        }
        // Only vk_full survives pre-cleaning -> it is ID 1 in candidatesForReview!
        return {
          content: JSON.stringify({
            summary: 'Оставлен полный фильм 2016 года, убраны трейлер и пересказ.',
            keep: [{ id: 1, tag: 'Полный фильм HD' }],
          }),
          model: 'GigaChat:2.0.28.2',
          promptTokens: 210,
          outputTokens: 40,
          totalTokens: 250,
        };
      },
      collectCandidates: async ({ onSourceDone }) => {
        onSourceDone?.('VK Видео', 2);
        onSourceDone?.('Rutube', 1);
        return {
          candidates: mockCandidates,
          sourcesUsed: ['VK Видео', 'Rutube'],
        };
      },
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  // Verify live progress stages emitted in sequence
  const stages = events.map((e) => e.stage);
  assert.ok(stages.includes('analyzing'));
  assert.ok(stages.includes('searching'));
  assert.ok(stages.includes('filtering'));
  assert.equal(stages[stages.length - 1], 'done');

  // Verify semantic filtering kept only the real movie and stripped trailer + review
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'vk_full');
  assert.equal(response.results[0].aiTag, 'Полный фильм HD');

  // Verify title spelling suggestions & deep analysis receipt
  assert.equal(response.correctedQuery, 'Глубоководный горизонт');
  assert.deepEqual(response.suggestedTitles, ['Глубоководный горизонт', 'Тихоокеанский рубеж']);
  assert.equal(response.deepAnalysis?.contentType, 'movie');
  assert.equal(response.deepAnalysis?.contentTypeLabel, 'Фильм');
  assert.equal(response.deepAnalysis?.candidatesChecked, 3);
  assert.equal(response.deepAnalysis?.keptCount, 1);
  assert.equal(response.deepAnalysis?.filteredOutCount, 2);

  // Verify tokens summed across both GigaChat stages
  assert.equal(response.usage.promptTokens, 290);
  assert.equal(response.usage.outputTokens, 85);
  assert.equal(response.usage.totalTokens, 375);
});

test('searchVideosWithGigaChat depth=2 excludes already-shown URLs, blocks external non-playable sites, and prioritizes in-app Rutube playlists', async () => {
  const events: SearchProgressEvent[] = [];
  let chatCallIndex = 0;

  const response = await searchVideosWithGigaChat('менталист 2 сезон', 'priority', {
    depth: 2,
    excludeUrls: ['https://vkvideo.ru/video-1_old/'],
    onProgress: (ev) => events.push(ev),
    deps: {
      callChat: async () => {
        chatCallIndex += 1;
        if (chatCallIndex === 1) {
          return {
            content: JSON.stringify({
              contentType: 'series',
              canonicalTitle: 'Менталист 2 сезон',
              originalTitle: 'The Mentalist Season 2',
              didYouMean: [],
              searchQueries: ['Менталист 2 сезон'],
              webQueries: ['Менталист 2 сезон rutube плейлист'],
              mustHave: 'плейлисты с сериями и видео VK',
              exclude: 'трейлеры и рекламные сайты',
            }),
            model: 'GigaChat',
            promptTokens: 60,
            outputTokens: 30,
            totalTokens: 90,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Найден плейлист Rutube с 23 сериями и прямой поток серий.',
            keep: [
              { id: 1, tag: 'Плейлист · 23 серии' },
              { id: 2, tag: 'Прямой поток · 23 сер.' },
            ],
          }),
          model: 'GigaChat',
          promptTokens: 150,
          outputTokens: 40,
          totalTokens: 190,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'vk_old',
            title: 'Менталист 2 сезон (уже показан)',
            url: 'https://vkvideo.ru/video-1_old',
            platform: 'vk',
            channel: 'VK',
            duration: '42:00',
            durationSeconds: 2520,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['VK Видео'],
      }),
      discoverOpenWeb: async ({ onSmartParseStart, onSmartParseDone }) => {
        onSmartParseStart?.(3);
        onSmartParseDone?.(3, 2, 2);
        return {
          candidates: [
            {
              id: 'rt_plst_345272',
              title: 'Менталист 2 сезон',
              url: 'https://rutube.ru/plst/345272/',
              platform: 'rutube',
              channel: 'Плейлист Rutube · 23 сер.',
              duration: '23 сер.',
              episodesCount: 23,
              hasEpisodes: true,
              downloadableHint: 'extractor',
              parsedInfo: 'Плейлист Rutube: 23 серий готово к загрузке',
            },
            {
              id: 'web_ad_site',
              title: 'Менталист 2 сезон — смотреть на сайте с рекламой',
              url: 'https://serial.mentalist-tv.top/season-2/',
              platform: 'web',
              channel: 'serial.mentalist-tv.top',
              duration: 'Онлайн-сайт',
              downloadableHint: 'web',
            },
            {
              id: 'web_direct_extractor',
              title: 'Менталист 2 сезон — прямой поток MP4',
              url: 'https://direct-mentalist.example/season-2/',
              platform: 'web',
              channel: 'direct-mentalist.example',
              duration: '23 сер.',
              episodesCount: 23,
              hasEpisodes: true,
              downloadableHint: 'extractor',
              parsedInfo: 'Прямой поток: 23 серий готово к загрузке',
            },
          ],
          sourcesUsed: ['Плейлисты Rutube'],
          parsedSitesCount: 3,
          parsedWithEpisodesCount: 2,
        };
      },
    },
  });

  assert.equal(response.searchDepth, 2);
  assert.ok(events.some((e) => e.stage === 'parsing'));
  // External ad site (`downloadableHint: 'web'`) MUST be completely stripped!
  assert.equal(response.results.length, 2);
  assert.equal(response.results[0].url, 'https://rutube.ru/plst/345272/');
  assert.equal(response.results[1].url, 'https://direct-mentalist.example/season-2/');
  assert.ok(!response.results.some((r) => r.url.includes('mentalist-tv.top')));
  // Already-shown VK URL must be excluded even without trailing slash
  assert.ok(!response.results.some((r) => r.url.includes('video-1_old')));
});

test('ensureBalancedMultiSourceResults prioritizes playable anime platforms, blocks Shikimori/reaction streams/wrong seasons, and caps streamer channels', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'vk_eleonora_1',
      title: 'Монолог фармацевта | 1 сезон 15-24 серии',
      url: 'https://vkvideo.ru/video-1_1',
      platform: 'vk',
      channel: 'Элеонора FM',
      duration: '3:55:39',
      durationSeconds: 14139,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_eleonora_2',
      title: 'Монолог фармацевта | 2 сезон 1-5 серии',
      url: 'https://vkvideo.ru/video-1_2',
      platform: 'vk',
      channel: 'Элеонора FM',
      duration: '2:12:14',
      durationSeconds: 7934,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_eleonora_3',
      title: 'Монолог фармацевта | 1 сезон 10-14 серии',
      url: 'https://vkvideo.ru/video-1_3',
      platform: 'vk',
      channel: 'Элеонора FM',
      duration: '2:06:52',
      durationSeconds: 7612,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_kinka_watchalong',
      title: 'Смотрим Аниме Монолог фармацевта 1 сезон в озвучке AniLibria 7-14',
      url: 'https://vkvideo.ru/video-1_4',
      platform: 'vk',
      channel: 'kinka_kinka',
      duration: '52:58',
      durationSeconds: 3178,
      downloadableHint: 'extractor',
    },
    {
      id: 'shikimori_card',
      title: 'Монолог фармацевта',
      url: 'https://shikimori.one/animes/54492',
      platform: 'anime',
      channel: 'Shikimori · 2023 · 24 сер.',
      duration: '~24:00',
      downloadableHint: 'extractor',
    },
    {
      id: 'animevost_s1',
      title: 'Монолог фармацевта',
      url: 'https://animevost.org/tip/tv/3094.html',
      platform: 'animevost',
      channel: 'AnimeVost',
      duration: '24 сер.',
      episodesCount: 24,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'yummy_s1',
      title: 'Монолог фармацевта',
      url: 'https://yummy-anime.ru/catalog/item/monolog-farmacevta',
      platform: 'anime',
      channel: 'YummyAnime',
      duration: '24 сер.',
      episodesCount: 24,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'anime365_s1',
      title: 'Монолог фармацевта',
      url: 'https://smotret-anime.com/catalog/kusuriya-no-hitorigoto-1234',
      platform: 'anime365',
      channel: 'Anime365',
      duration: '24 сер.',
      episodesCount: 24,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'animevost_s2_wrong',
      title: 'Монолог фармацевта 2',
      url: 'https://animevost.org/tip/tv/4000.html',
      platform: 'animevost',
      channel: 'AnimeVost',
      duration: '24 сер.',
      episodesCount: 24,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
  ];

  // Even if GigaChat mistakenly kept Eleonora FM + Shikimori + kinka_kinka + Season 2
  const balanced = ensureBalancedMultiSourceResults({
    kept: candidates,
    candidates,
    query: 'Монолог фармацевта 1 сезон',
    canonicalTitle: 'Монолог фармацевта 1 сезон',
    originalTitle: 'Kusuriya no Hitorigoto',
    contentType: 'anime',
    scope: 'priority',
  });

  // Top 3 MUST be playable anime platforms (AnimeVost, Anime365, YummyAnime), NOT Eleonora FM!
  assert.deepEqual(
    balanced.slice(0, 3).map((r) => r.id),
    ['animevost_s1', 'anime365_s1', 'yummy_s1'],
  );
  // Shikimori, kinka_kinka ("Смотрим Аниме"), and Season 2 MUST be completely blocked!
  assert.ok(!balanced.some((r) => r.id === 'shikimori_card'));
  assert.ok(!balanced.some((r) => r.id === 'vk_kinka_watchalong'));
  assert.ok(!balanced.some((r) => r.id === 'vk_eleonora_2'));
  assert.ok(!balanced.some((r) => r.id === 'animevost_s2_wrong'));
  // Per-channel cap: at most 1 video from Элеонора FM
  assert.ok(balanced.filter((r) => r.channel === 'Элеонора FM').length <= 1);
});

test('ensureBalancedMultiSourceResults prioritizes Rutube playlists & VK Video for series and drops non-playable web cards', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'rt_plst_1',
      title: 'Сериал Доктор Хаус — 1 сезон',
      url: 'https://rutube.ru/plst/111/',
      platform: 'rutube',
      channel: 'Плейлист Rutube · 22 сер.',
      duration: '22 сер.',
      episodesCount: 22,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'web_non_playable',
      title: 'Доктор Хаус 1 сезон — все серии',
      url: 'https://dh-online.ru/season-1/',
      platform: 'web',
      channel: 'dh-online.ru',
      duration: 'Онлайн-сайт',
      downloadableHint: 'web',
    },
    {
      id: 'vk_s1_all',
      title: 'Доктор Хаус 1 сезон все серии подряд Full HD',
      url: 'https://vkvideo.ru/video-1_101',
      platform: 'vk',
      channel: 'Кино',
      duration: '15:56:41',
      durationSeconds: 57401,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_s1_ep1',
      title: 'Доктор Хаус 1 сезон 1 серия',
      url: 'https://vkvideo.ru/video-1_102',
      platform: 'vk',
      channel: 'Кино',
      duration: '43:28',
      durationSeconds: 2608,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_s3_wrong',
      title: 'Доктор Хаус 3 сезон все серии',
      url: 'https://vkvideo.ru/video-1_103',
      platform: 'vk',
      channel: 'Кино',
      duration: '16:10:00',
      durationSeconds: 58200,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_trailer',
      title: 'Доктор Хаус 1 сезон трейлер',
      url: 'https://vkvideo.ru/video-1_104',
      platform: 'vk',
      channel: 'Трейлеры',
      duration: '02:15',
      durationSeconds: 135,
      downloadableHint: 'extractor',
    },
  ];

  const balanced = ensureBalancedMultiSourceResults({
    kept: [candidates[0], candidates[1]],
    candidates,
    query: 'доктор хаус 1 сезон',
    canonicalTitle: 'Доктор Хаус 1 сезон',
    originalTitle: 'House M.D.',
    contentType: 'series',
    scope: 'priority',
  });

  // Non-playable web site must be dropped
  assert.equal(balanced.filter((r) => r.platform === 'web').length, 0);
  // Both matching Season 1 VK Video items must be rescued (max 2 per channel for series)
  const vkIds = balanced.filter((r) => r.platform === 'vk').map((r) => r.id);
  assert.deepEqual(vkIds, ['vk_s1_all', 'vk_s1_ep1']);
  // Wrong season (Season 3) and trailer must NOT be rescued
  assert.ok(!balanced.some((r) => r.id === 'vk_s3_wrong'));
  assert.ok(!balanced.some((r) => r.id === 'vk_trailer'));
  // For TV series: Rutube playlist #1, VK Video right after!
  assert.equal(balanced[0].id, 'rt_plst_1');
  assert.equal(balanced[1].id, 'vk_s1_all');
});

test('searchVideosWithGigaChat runs Stage 0 web recon before planning, grounds series classification, and strips lookalikes/ad-sites', async () => {
  const capturedPrompts: string[] = [];
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('Менталист', 'priority', {
    deps: {
      reconEntity: async () => ({
        inferredTypeHint: 'series',
        dossierSummary:
          'Менталист (телесериал): американский детективный телесериал CBS (2008—2015), 7 сезонов, Патрик Джейн (Саймон Бейкер).',
        facts: [
          {
            source: 'ru.wikipedia.org',
            title: 'Менталист (телесериал) — Википедия',
            snippet: 'Американский детективный телесериал 2008—2015, 7 сезонов.',
          },
        ],
      }),
      callChat: async ({ messages }) => {
        chatCalls += 1;
        capturedPrompts.push(messages.map((m) => m.content).join('\n'));
        if (chatCalls === 1) {
          // Simulate a weak model mistakenly saying "movie" — Stage 0 recon grounding must override to "series"!
          return {
            content: JSON.stringify({
              contentType: 'movie',
              canonicalTitle: 'Менталист',
              originalTitle: 'The Mentalist',
              releaseYear: '2008-2015',
              seasonsInfo: '7 сезонов',
              didYouMean: [],
              searchQueries: ['Менталист сериал'],
              webQueries: ['Менталист rutube плейлист'],
              mustHave: 'серии сериала',
              exclude: 'трейлеры и Менталистка',
            }),
            model: 'GigaChat',
            promptTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Американский сериал CBS (2008–2015). В топе плейлист Rutube и VK Видео.',
            keep: [
              { id: 1, tag: 'Плейлист · 148 сер.' },
              { id: 2, tag: 'VK Видео · 1 сезон' },
            ],
          }),
          model: 'GigaChat',
          promptTokens: 180,
          outputTokens: 45,
          totalTokens: 225,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'vk_s1',
            title: 'Менталист 1 сезон все серии подряд',
            url: 'https://vkvideo.ru/video-10_1',
            platform: 'vk',
            channel: 'Сериалы',
            duration: '15:00:00',
            durationSeconds: 54000,
            downloadableHint: 'extractor',
          },
          {
            id: 'rt_lookalike',
            title: 'Менталистка, 1 сезон, 1 серия',
            url: 'https://rutube.ru/video/lookalike1/',
            platform: 'rutube',
            channel: 'PREMIER',
            duration: '51:31',
            durationSeconds: 3091,
            downloadableHint: 'extractor',
          },
          {
            id: 'rt_junk',
            title: 'РОЛИК КОТОРЫЙ НЕ ПРОШЕЛ ЦЕНЗУРУ ЮТУБ',
            url: 'https://rutube.ru/video/junk1/',
            platform: 'rutube',
            channel: 'Spam',
            duration: '8:54',
            durationSeconds: 534,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['VK Видео', 'Rutube'],
      }),
      discoverOpenWeb: async ({ contentType, deep, releaseYear }) => {
        assert.equal(contentType, 'series');
        assert.equal(deep, true);
        assert.equal(releaseYear, '2008-2015');
        return {
          candidates: [
            {
              id: 'rt_plst_all',
              title: 'Менталист / The Mentalist - все серии',
              url: 'https://rutube.ru/plst/607023/',
              platform: 'rutube',
              channel: 'Плейлист Rutube · 148 сер.',
              duration: '148 сер.',
              hasEpisodes: true,
              episodesCount: 148,
              downloadableHint: 'extractor',
              parsedInfo: 'Плейлист Rutube: 148 серий готово к загрузке',
            },
            {
              id: 'web_external_ad',
              title: 'Менталист (2008-2015) смотреть онлайн бесплатно',
              url: 'https://lordserial-mentalist.top/',
              platform: 'web',
              channel: 'lordserial-mentalist.top',
              duration: 'Онлайн-сайт',
              downloadableHint: 'web',
            },
          ],
          sourcesUsed: ['Плейлисты Rutube'],
          parsedSitesCount: 1,
          parsedWithEpisodesCount: 0,
        };
      },
    },
  });

  // Stage 0 recon facts AND Wikipedia dossier were injected into BOTH Stage 1 and Stage 3 prompts!
  assert.match(capturedPrompts[0], /ru\.wikipedia\.org/);
  assert.match(capturedPrompts[0], /Саймон Бейкер/);
  assert.match(capturedPrompts[1], /Проверенное досье/);
  assert.match(capturedPrompts[1], /Саймон Бейкер/);
  // Recon grounding corrected contentType to 'series'
  assert.equal(response.deepAnalysis?.contentType, 'series');
  // Rutube playlist #1, VK Video #2; external non-playable web site, lookalike "Менталистка", and spam all stripped!
  assert.equal(response.results.length, 2);
  assert.equal(response.results[0].id, 'rt_plst_all');
  assert.equal(response.results[1].id, 'vk_s1');
  assert.ok(!response.results.some((r) => r.id === 'web_external_ad'));
  assert.ok(!response.results.some((r) => r.id === 'rt_lookalike'));
  assert.ok(!response.results.some((r) => r.id === 'rt_junk'));
  assert.ok(response.sourcesUsed?.includes('Разведка (поисковик)'));
});

test('formatGigaChatError maps auth, quota, and network failures to readable Russian messages', () => {
  assert.match(formatGigaChatError(new Error('HTTP 401 unauthorized')), /GIGACHAT_AUTH_KEY/);
  assert.match(formatGigaChatError(new Error('HTTP 429 quota exceeded')), /лимит/i);
  assert.match(formatGigaChatError(new Error('GigaChat timeout')), /подключиться/i);
});

test('resolveGigaChatCaBundle loads bundled Russian Trusted CA certs alongside Node roots by default', () => {
  const bundle = resolveGigaChatCaBundle('');
  assert.ok(Array.isArray(bundle));
  assert.ok(bundle.length > 1);
  assert.match(bundle[bundle.length - 1], /-----BEGIN CERTIFICATE-----/);
});

test('sanitizeCanonicalTitle strips descriptive parentheticals so free-form queries never reject real videos', () => {
  assert.equal(sanitizeCanonicalTitle('Шерлок (современный)'), 'Шерлок');
  assert.equal(sanitizeCanonicalTitle('Шерлок (телесериал, BBC, 2010–2017)'), 'Шерлок');
  assert.equal(sanitizeCanonicalTitle('Финес и Ферб (мультсериал)'), 'Финес и Ферб');

  const intent = parseGigaChatIntent(
    JSON.stringify({
      contentType: 'series',
      canonicalTitle: 'Шерлок (современный)',
      originalTitle: 'Sherlock (TV Series)',
      didYouMean: ['Шерлок (современный)', 'Элементарно'],
      searchQueries: ['Шерлок сериал'],
    }),
    'сериал с шерлоком холмсом современный',
    'priority',
  );
  assert.equal(intent.canonicalTitle, 'Шерлок');
  assert.equal(intent.originalTitle, 'Sherlock');
  assert.deepEqual(intent.didYouMean, ['Шерлок', 'Элементарно']);
});

test('ensureBalancedMultiSourceResults for cartoon series keeps BOTH all-episodes (ranked higher) and individual episodes (below)', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'vk_all_s1',
      title: 'Финес и Ферб. 1 сезон. Все серии',
      url: 'https://vkvideo.ru/video-1_1',
      platform: 'vk',
      channel: 'Анимация',
      duration: '9:22:54',
      durationSeconds: 33774,
      downloadableHint: 'extractor',
    },
    {
      id: 'rt_plst_pf',
      title: 'Финес и Ферб — все серии',
      url: 'https://rutube.ru/plst/999001/',
      platform: 'rutube',
      channel: 'Плейлист Rutube · 45 сер.',
      duration: '45 сер.',
      episodesCount: 45,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_ep1',
      title: 'Финес и Ферб 1 сезон 1 серия',
      url: 'https://vkvideo.ru/video-1_2',
      platform: 'vk',
      channel: 'Анимация',
      duration: '11:20',
      durationSeconds: 680,
      downloadableHint: 'extractor',
    },
    {
      id: 'rt_ep2',
      title: 'Финес и Ферб 1 сезон 2 серия',
      url: 'https://rutube.ru/video/11112222333344445555666677778888/',
      platform: 'rutube',
      channel: 'МультКлуб',
      duration: '11:05',
      durationSeconds: 665,
      downloadableHint: 'extractor',
    },
  ];

  // Even if GigaChat only kept the giant marathon compilation, rescue BOTH playlist AND individual episodes!
  const balanced = ensureBalancedMultiSourceResults({
    kept: [candidates[0]],
    candidates,
    query: 'финис и ферб',
    canonicalTitle: 'Финес и Ферб',
    originalTitle: 'Phineas and Ferb',
    contentType: 'cartoon',
    scope: 'priority',
  });

  const ids = balanced.map((r) => r.id);
  assert.ok(ids.includes('rt_plst_pf'));
  assert.ok(ids.includes('vk_all_s1'));
  assert.ok(ids.includes('vk_ep1'));
  assert.ok(ids.includes('rt_ep2'));

  // Playlist & "все серии" MUST rank above individual episodes!
  assert.equal(ids[0], 'rt_plst_pf');
  assert.equal(ids[1], 'vk_all_s1');
  assert.ok(ids.indexOf('vk_all_s1') < ids.indexOf('vk_ep1'));
  assert.ok(ids.indexOf('vk_all_s1') < ids.indexOf('rt_ep2'));
});

test('tokenMatchesText matches Russian case inflections via stemming while still blocking derivational lookalikes', () => {
  assert.equal(tokenMatchesText('король', 'аватар короля (аниме-сериал, 2017)'), true);
  assert.equal(tokenMatchesText('короля', 'великий аватар король игры'), true);
  assert.equal(tokenMatchesText('геймеров', 'дорама про геймера и киберспорт'), true);
  assert.equal(tokenMatchesText('менталист', 'менталистка, 1 сезон, 1 серия'), false);
});

test('searchVideosWithGigaChat preserves multi-word query ("Аватар король") instead of collapsing to James Cameron "Аватар"', async () => {
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('Аватар король', 'priority', {
    deps: {
      reconEntity: async () => ({
        inferredTypeHint: 'series',
        resolvedTitles: ['Аватар короля'],
        facts: [
          {
            source: 'ru.wikipedia.org',
            title: 'Аватар короля — Википедия',
            snippet: 'Китайское дунхуа и дорама о киберспорте (Quan Zhi Gao Shou).',
          },
        ],
      }),
      callChat: async () => {
        chatCalls += 1;
        if (chatCalls === 1) {
          // Simulate GigaChat mistakenly dropping "король" and collapsing to "Аватар"
          return {
            content: JSON.stringify({
              contentType: 'movie',
              isBroadQuery: false,
              canonicalTitle: 'Аватар',
              originalTitle: 'Avatar',
              didYouMean: ['Аватар', 'Аватар короля'],
              titleSuggestions: [
                {
                  title: 'Аватар короля',
                  originalTitle: 'The King\'s Avatar',
                  contentType: 'series',
                  year: '2019',
                  country: 'Китай',
                  episodesInfo: '40 серий',
                  description: 'Китайская дорама о легендарном киберспортсмене Е Сю.',
                  searchQuery: 'Аватар короля дорама',
                },
              ],
              clarification: {
                question: 'Вас интересует китайская дорама с актёрами или аниме-сериал?',
                options: [
                  { label: 'Китайская дорама (2019)', answer: 'Китайская дорама Аватар короля 2019 с актёрами' },
                  { label: 'Аниме-сериал (2017–2024)', answer: 'Аниме-сериал Аватар короля 2017' },
                ],
              },
              searchQueries: ['Аватар 2009 фильм'],
            }),
            model: 'GigaChat',
            promptTokens: 90,
            outputTokens: 60,
            totalTokens: 150,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Найдены плейлисты «Аватар короля» (аниме и дорама), фильм «Аватар» отсеян.',
            keep: [
              { id: 1, tag: 'Плейлист · 41 сер.' },
              { id: 2, tag: 'Дорама · 40 сер.' },
            ],
          }),
          model: 'GigaChat',
          promptTokens: 140,
          outputTokens: 40,
          totalTokens: 180,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'vk_cameron_avatar',
            title: 'Аватар (2009) Полный фильм 4K',
            url: 'https://vkvideo.ru/video-1_999',
            platform: 'vk',
            channel: 'Кино',
            duration: '2:46:43',
            durationSeconds: 10003,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['VK Видео'],
      }),
      discoverOpenWeb: async () => ({
        candidates: [
          {
            id: 'rt_plst_anime',
            title: 'Аватар короля (аниме-сериал, 2017)',
            url: 'https://rutube.ru/plst/1001/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 41 сер.',
            duration: '41 сер.',
            episodesCount: 41,
            hasEpisodes: true,
            downloadableHint: 'extractor',
          },
          {
            id: 'rt_plst_dorama',
            title: 'Аватар короля - 1 сезон / Quan zhi gao shou',
            url: 'https://rutube.ru/plst/1002/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 40 сер.',
            duration: '40 сер.',
            episodesCount: 40,
            hasEpisodes: true,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['Плейлисты Rutube'],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  // Safeguard 1 must restore "Аватар короля" instead of James Cameron's "Аватар"
  assert.equal(response.deepAnalysis?.canonicalTitle, 'Аватар короля');
  assert.equal(response.deepAnalysis?.contentType, 'series');
  assert.ok(!response.results.some((r) => r.id === 'vk_cameron_avatar'));
  assert.ok(!response.results.some((r) => r.id === 'rt_plst_anime'));
  assert.ok(response.results.some((r) => r.id === 'rt_plst_dorama'));
  assert.equal(response.clarification?.options.length, 2);
});

test('searchVideosWithGigaChat handles broad dorama query with visual titleSuggestions, frames, clarification, and Q&A context', async () => {
  const capturedPrompts: string[] = [];
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('дорама про геймеров', 'priority', {
    clarifications: [
      { question: 'Какой жанр ближе?', answer: 'Китайские дорамы про киберспорт с романтикой' },
    ],
    deps: {
      callChat: async ({ messages }) => {
        chatCalls += 1;
        capturedPrompts.push(messages.map((m) => m.content).join('\n'));
        if (chatCalls === 1) {
          return {
            content: JSON.stringify({
              contentType: 'series',
              isBroadQuery: true,
              canonicalTitle: 'Влюбиться в твою улыбку',
              originalTitle: 'Falling Into Your Smile',
              didYouMean: ['Влюбиться в твою улыбку', 'Аватар короля', 'Геймеры - Википедия'],
              titleSuggestions: [
                {
                  title: 'Влюбиться в твою улыбку',
                  originalTitle: 'Falling Into Your Smile',
                  contentType: 'series',
                  year: '2021',
                  country: 'Китай',
                  episodesInfo: '31 серия',
                  description: 'Девушка-геймер попадает в топ-команду по киберспорту и влюбляется в капитана.',
                  matchReason: 'Топ-дорама про киберспорт и романтику',
                  searchQuery: 'Влюбиться в твою улыбку дорама',
                },
                {
                  title: 'Аватар короля',
                  originalTitle: 'The King\'s Avatar',
                  contentType: 'series',
                  year: '2019',
                  country: 'Китай',
                  episodesInfo: '40 серий',
                  description: 'Легендарный про-игрок возвращается в киберспорт с новой командой.',
                  matchReason: 'Культовая китайская дорама про геймеров',
                  searchQuery: 'Аватар короля дорама',
                },
              ],
              clarification: {
                question: 'Уточнить озвучку или страну?',
                options: [
                  { label: 'С русской озвучкой', answer: 'Только с русской озвучкой', hint: 'SoftBox, Дублик и др.' },
                  { label: 'Только Южная Корея', answer: 'Южнокорейские дорамы про игры' },
                ],
              },
              searchQueries: [
                'Влюбиться в твою улыбку дорама все серии',
                'Аватар короля дорама все серии',
              ],
            }),
            model: 'GigaChat',
            promptTokens: 120,
            outputTokens: 150,
            totalTokens: 270,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Подобраны популярные китайские дорамы про киберспорт.',
            keep: [
              { id: 1, tag: 'Плейлист · 31 сер.' },
              { id: 2, tag: 'Плейлист · 40 сер.' },
            ],
          }),
          model: 'GigaChat',
          promptTokens: 150,
          outputTokens: 50,
          totalTokens: 200,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'rt_smile',
            title: 'Влюбиться в твою улыбку — все серии (дорама)',
            url: 'https://rutube.ru/plst/2001/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 31 сер.',
            duration: '31 сер.',
            episodesCount: 31,
            hasEpisodes: true,
            thumbnail: 'https://pic.rutubelist.ru/video/smile1.jpg',
            downloadableHint: 'extractor',
          },
          {
            id: 'rt_king',
            title: 'Аватар короля — 1 сезон дорама',
            url: 'https://rutube.ru/plst/2002/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 40 сер.',
            duration: '40 сер.',
            episodesCount: 40,
            hasEpisodes: true,
            thumbnail: 'https://pic.rutubelist.ru/video/king1.jpg',
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['Плейлисты Rutube'],
      }),
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
      enrichSuggestions: async (cards) =>
        cards.map((card, i) => ({
          ...card,
          frames: [`https://example.com/still_${i}_1.jpg`, `https://example.com/still_${i}_2.jpg`],
        })),
    },
  });

  // Clarifications context was injected into Stage 1 prompt
  assert.match(capturedPrompts[0], /Китайские дорамы про киберспорт с романтикой/);
  // Classified as series + broad query
  assert.equal(response.deepAnalysis?.contentType, 'series');
  assert.equal(response.deepAnalysis?.isBroadQuery, true);
  // Generic Wikipedia garbage stripped from suggestedTitles
  assert.ok(!response.suggestedTitles?.some((t) => /википедия|геймеры/i.test(t)));
  // Visual titleSuggestions enriched with frames
  assert.equal(response.titleSuggestions?.length, 2);
  assert.equal(response.titleSuggestions?.[0].frames.length, 2);
  // Multi-title results preserved BOTH doramas
  assert.equal(response.results.length, 2);
  assert.ok(response.results.some((r) => r.id === 'rt_smile'));
  assert.ok(response.results.some((r) => r.id === 'rt_king'));
  // Applied clarifications echoed back
  assert.equal(response.appliedClarifications?.length, 1);
  assert.equal(response.clarification?.options.length, 2);
});

test('extractJsonObject recovers from unescaped Russian inner quotes and truncated LLM JSON', () => {
  const withInnerQuotes = `{
    "contentType": "series",
    "isBroadQuery": true,
    "canonicalTitle": "Аватар короля",
    "titleSuggestions": [
      {
        "title": "Аватар короля",
        "description": "Китайская дорама "Аватар короля" про легендарного геймера в игре "Слава"."
      }
    ]
  }`;
  const parsed1 = extractJsonObject(withInnerQuotes);
  assert.ok(parsed1);
  assert.equal(parsed1.canonicalTitle, 'Аватар короля');
  assert.equal(Array.isArray(parsed1.titleSuggestions), true);
  assert.equal((parsed1.titleSuggestions as unknown[]).length, 1);

  const truncated = `{"contentType":"series","isBroadQuery":true,"canonicalTitle":"Влюбиться в твою улыбку","titleSuggestions":[{"title":"Влюбиться в твою улыбку","description":"Дорама про киберспорт"}],"clarification":{"question":"Какой формат?","options":[{"label":"Китай","answer":"Китайская дорама"`;
  const parsed2 = extractJsonObject(truncated);
  assert.ok(parsed2);
  assert.equal(parsed2.canonicalTitle, 'Влюбиться в твою улыбку');
  assert.equal((parsed2.titleSuggestions as unknown[]).length, 1);
});

test('isPlayableInApp rejects non-video VK/Rutube/Dailymotion landing pages and accepts real playable IDs', () => {
  const base: VideoSearchResult = {
    id: 't1',
    title: 'Киберкраш: Влюбиться в твою улыбку',
    url: 'https://vkvideo.ru/series/kiberkrash',
    platform: 'vk',
    channel: 'vkvideo.ru',
    duration: '—',
    downloadableHint: 'extractor',
  };
  assert.equal(isPlayableInApp(base), false);
  assert.equal(
    isPlayableInApp({ ...base, url: 'https://vkvideo.ru/catalog/serialy' }),
    false,
  );
  assert.equal(
    isPlayableInApp({ ...base, url: 'https://vkvideo.ru/playlist/-123_456' }),
    false,
  );
  assert.equal(
    isPlayableInApp({ ...base, url: 'https://vkvideo.ru/video-220018529_456243210' }),
    true,
  );
  assert.equal(
    isPlayableInApp({ ...base, platform: 'rutube', url: 'https://rutube.ru/channel/12345/' }),
    false,
  );
  assert.equal(
    isPlayableInApp({
      ...base,
      platform: 'rutube',
      url: 'https://rutube.ru/video/11112222333344445555666677778888/',
    }),
    true,
  );
  assert.equal(
    isPlayableInApp({ ...base, platform: 'rutube', url: 'https://rutube.ru/plst/999001/' }),
    true,
  );
  assert.equal(
    isPlayableInApp({ ...base, platform: 'dailymotion', url: 'https://www.dailymotion.com/search/test' }),
    false,
  );
  assert.equal(
    isPlayableInApp({ ...base, platform: 'dailymotion', url: 'https://www.dailymotion.com/video/x8abcde' }),
    true,
  );
});

test('ensureBalancedMultiSourceResults matches colon-split subtitles and blocks reaction channels & fan clips', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'vk_broken_landing',
      title: 'Киберкраш: Влюбиться в твою улыбку (сериал, 2021) - VK Видео',
      url: 'https://vkvideo.ru/series/kiberkrash',
      platform: 'vk',
      channel: 'vkvideo.ru',
      duration: '—',
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_streamer_reaction',
      title: 'Киберкраш влюбится в твою улыбку',
      url: 'https://vkvideo.ru/video-99_1',
      platform: 'vk',
      channel: 'ЛитОбзор / ЛитПозор (Сергей Агарков)',
      duration: '7:24:37',
      durationSeconds: 26677,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_fan_clip',
      title: 'Клип на дораму "Влюбиться в твою улыбку"',
      url: 'https://vkvideo.ru/video-99_2',
      platform: 'vk',
      channel: 'Марэ Пэт',
      duration: '13:05',
      durationSeconds: 785,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_unlabeled_short_clip',
      title: 'влюбиться в твою улыбку',
      url: 'https://vkvideo.ru/video-99_4',
      platform: 'vk',
      channel: 'Марэ Пэт',
      duration: '14:40',
      durationSeconds: 880,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_streamer_talkshow',
      title: 'Киберкраш VS Правила стрима | Актёры дубляжа, стримеры и просто хорошие люди',
      url: 'https://vkvideo.ru/video-99_5',
      platform: 'vk',
      channel: 'DEEP',
      duration: '1:44:35',
      durationSeconds: 6275,
      downloadableHint: 'extractor',
    },
    {
      id: 'rt_plst_smile',
      title: 'Влюбиться в твою улыбку — все серии',
      url: 'https://rutube.ru/plst/454545/',
      platform: 'rutube',
      channel: 'Плейлист Rutube · 31 сер.',
      duration: '31 сер.',
      episodesCount: 31,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_cybercrush_ep1',
      title: 'Киберкраш 1 сезон 1 серия',
      url: 'https://vkvideo.ru/video-99_3',
      platform: 'vk',
      channel: 'Дорама ТВ',
      duration: '46:12',
      durationSeconds: 2772,
      downloadableHint: 'extractor',
    },
  ];

  const balanced = ensureBalancedMultiSourceResults({
    kept: candidates,
    candidates,
    query: 'Киберкраш: Влюбиться в твою улыбку дорама 2024',
    canonicalTitle: 'Киберкраш: Влюбиться в твою улыбку',
    contentType: 'series',
    scope: 'priority',
  });

  const ids = balanced.map((r) => r.id);
  assert.ok(!ids.includes('vk_broken_landing'), 'broken VK landing page must be rejected');
  assert.ok(!ids.includes('vk_streamer_reaction'), 'ЛитОбзор streamer reaction must be rejected');
  assert.ok(!ids.includes('vk_fan_clip'), 'Клип на дораму fan edit must be rejected');
  assert.ok(!ids.includes('vk_unlabeled_short_clip'), 'unlabeled 14-min clip for live-action series must be rejected');
  assert.ok(!ids.includes('vk_streamer_talkshow'), 'streamer/dubbing-actor talk show must be rejected');
  assert.ok(ids.includes('rt_plst_smile'), 'colon-split subtitle Влюбиться в твою улыбку must match');
  assert.ok(ids.includes('vk_cybercrush_ep1'), 'colon-split distinctive prefix Киберкраш must match');
});

test('searchVideosWithGigaChat honors user clarifications without Safeguard 1 reverting to noisy initial query', async () => {
  let chatCalls = 0;
  let capturedReconQuery = '';
  const collectedQueries: string[] = [];

  const response = await searchVideosWithGigaChat(
    'Киберкраш: Влюбиться в твою улыбку дорама 2024',
    'priority',
    {
      clarifications: [
        {
          question: 'Уточнение',
          answer: 'Влюбиться в твою улыбку 2021 русская озвучка',
        },
      ],
      deps: {
        reconEntity: async (q) => {
          capturedReconQuery = q;
          return {
            inferredTypeHint: 'series',
            resolvedTitles: ['Влюбиться в твою улыбку'],
            facts: [
              {
                source: 'ru.wikipedia.org',
                title: 'Влюбиться в твою улыбку — Википедия',
                snippet: 'Китайская киберспортивная дорама 2021 года (31 серия).',
              },
            ],
          };
        },
        callChat: async () => {
          chatCalls += 1;
          if (chatCalls === 1) {
            return {
              content: JSON.stringify({
                contentType: 'series',
                isBroadQuery: false,
                canonicalTitle: 'Влюбиться в твою улыбку',
                originalTitle: 'Falling Into Your Smile',
                releaseYear: '2021',
                seasonsInfo: '31 серия',
                didYouMean: ['Влюбиться в твою улыбку'],
                titleSuggestions: [
                  {
                    title: 'Влюбиться в твою улыбку',
                    originalTitle: 'Falling Into Your Smile',
                    contentType: 'series',
                    year: '2021',
                    country: 'Китай',
                    episodesInfo: '31 серия',
                    description: 'Китайская дорама о первой девушке в мужской киберспортивной команде.',
                    searchQuery: 'Влюбиться в твою улыбку дорама',
                  },
                ],
                clarification: null,
                searchQueries: ['Влюбиться в твою улыбку 2021 все серии'],
                webQueries: ['Влюбиться в твою улыбку rutube плейлист'],
              }),
              model: 'GigaChat-2',
              promptTokens: 100,
              outputTokens: 60,
              totalTokens: 160,
            };
          }
          return {
            content: JSON.stringify({
              summary: 'Найдена дорама «Влюбиться в твою улыбку» (2021) с русской озвучкой.',
              keep: [{ id: 1, tag: 'Плейлист · 31 сер.' }],
            }),
            model: 'GigaChat-2',
            promptTokens: 120,
            outputTokens: 40,
            totalTokens: 160,
          };
        },
        collectCandidates: async ({ query }) => {
          collectedQueries.push(query);
          return {
            candidates: [
              {
                id: 'rt_plst_smile_2021',
                title: 'Влюбиться в твою улыбку (2021) — все 31 серии',
                url: 'https://rutube.ru/plst/777888/',
                platform: 'rutube',
                channel: 'Плейлист Rutube · 31 сер.',
                duration: '31 сер.',
                episodesCount: 31,
                hasEpisodes: true,
                downloadableHint: 'extractor',
              },
            ],
            sourcesUsed: ['Rutube'],
          };
        },
        discoverOpenWeb: async () => ({
          candidates: [],
          sourcesUsed: [],
          parsedSitesCount: 0,
          parsedWithEpisodesCount: 0,
        }),
      },
    },
  );

  // Stage 0 recon received a clean query without parentheses or stale "2024"
  assert.ok(!capturedReconQuery.includes('('));
  assert.ok(!capturedReconQuery.includes('2024'));
  assert.match(capturedReconQuery, /Влюбиться в твою улыбку/i);

  // Safeguard 1 did NOT revert canonicalTitle back to "Киберкраш: Влюбиться в твою улыбку дорама 2024"
  assert.equal(response.deepAnalysis?.canonicalTitle, 'Влюбиться в твою улыбку');

  // Safeguard 4 generated clean year-free search queries
  assert.ok(
    collectedQueries.some((q) => q === 'Влюбиться в твою улыбку все серии'),
    `expected clean year-free query in ${JSON.stringify(collectedQueries)}`,
  );

  // Playable playlist was returned!
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'rt_plst_smile_2021');
});

test('isFranchiseHijackOfQuery blocks Аватар короля -> Аватар: Легенда об Аанге while preserving genuine typo fixes', () => {
  assert.equal(isFranchiseHijackOfQuery('Аватар короля', 'Аватар: Легенда об Аанге'), true);
  assert.equal(isFranchiseHijackOfQuery('Аватар короля', 'Аватар Легенда об Аанге'), true);
  assert.equal(isFranchiseHijackOfQuery('Аватар король', 'Аватар'), true);
  assert.equal(
    isFranchiseHijackOfQuery('Аватар короля', 'The King’s Avatar', [
      'The King’s Avatar («Аватар короля») — китайский веб-роман и сериал',
    ]),
    true,
  );
  // Valid same-length typo/mixed-up title correction must STILL be allowed
  assert.equal(isFranchiseHijackOfQuery('глубоководный рубеж', 'Глубоководный горизонт'), false);
  // Exact match and valid colon-subtitle trim must be allowed
  assert.equal(isFranchiseHijackOfQuery('Аватар короля', 'Аватар короля'), false);
  assert.equal(
    isFranchiseHijackOfQuery('Киберкраш: Влюбиться в твою улыбку', 'Влюбиться в твою улыбку'),
    false,
  );
});

test('searchVideosWithGigaChat prevents Аватар короля from being hijacked into Аватар: Легенда об Аанге', async () => {
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('Аватар короля', 'priority', {
    deps: {
      reconEntity: async () => ({
        inferredTypeHint: 'series',
        resolvedTitles: ['The King’s Avatar', 'Аватар короля'],
        dossierSummary:
          'The King’s Avatar: Quan Zhi Gao Shou («Аватар короля») — китайский веб-роман, аниме и дорама о киберспорте.',
        facts: [
          {
            source: 'kinopoisk.ru',
            title: 'Аватар короля (сериал 2019) - Кинопоиск',
            snippet: 'Китайская дорама о киберспортсмене Е Сю.',
          },
        ],
      }),
      callChat: async () => {
        chatCalls += 1;
        if (chatCalls === 1) {
          return {
            content: JSON.stringify({
              contentType: 'series',
              isBroadQuery: false,
              canonicalTitle: 'Аватар: Легенда об Аанге',
              originalTitle: 'Avatar: The Last Airbender',
              didYouMean: ['Аватар: Легенда об Аанге'],
              titleSuggestions: [
                {
                  title: 'Аватар: Легенда об Аанге',
                  originalTitle: 'Avatar: The Last Airbender',
                  contentType: 'series',
                  year: '2024',
                  country: 'США',
                  description: 'История мага воздуха Аанга.',
                  searchQuery: 'Аватар: Легенда об Аанге',
                },
              ],
              searchQueries: ['Аватар: Легенда об Аанге все серии'],
            }),
            model: 'GigaChat-2',
            promptTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Найдены плейлисты «Аватар короля».',
            keep: [{ id: 1, tag: 'Плейлист · 40 сер.' }],
          }),
          model: 'GigaChat-2',
          promptTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'vk_aang',
            title: 'Аватар: Легенда об Аанге 1 сезон все серии',
            url: 'https://vkvideo.ru/video-1_777',
            platform: 'vk',
            channel: 'Кино',
            duration: '7:14:06',
            durationSeconds: 26046,
            downloadableHint: 'extractor',
          },
          {
            id: 'rt_kings_avatar',
            title: 'Аватар короля (2019) — все 40 серий',
            url: 'https://rutube.ru/plst/888999/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 40 сер.',
            duration: '40 сер.',
            episodesCount: 40,
            hasEpisodes: true,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['VK Видео', 'Rutube'],
      }),
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  assert.equal(response.deepAnalysis?.canonicalTitle, 'Аватар короля');
  assert.ok(
    !response.suggestedTitles?.some((t) => /аанг/i.test(t)),
    'Аватар: Легенда об Аанге must be stripped from suggestedTitles',
  );
  assert.ok(
    !response.titleSuggestions?.some((s) => /аанг/i.test(s.title)),
    'Hijacked Аватар: Легенда об Аанге card must be stripped from titleSuggestions',
  );
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'rt_kings_avatar');
});

test('getGigaChatModelChain prioritizes GigaChat-3-Ultra and respects custom env override', () => {
  assert.deepEqual(getGigaChatModelChain(''), [
    'GigaChat-3-Ultra',
    'GigaChat-2-Max',
    'GigaChat-2-Pro',
    'GigaChat-2',
  ]);
  assert.deepEqual(getGigaChatModelChain('GigaChat-2-Max'), [
    'GigaChat-2-Max',
    'GigaChat-3-Ultra',
    'GigaChat-2-Pro',
    'GigaChat-2',
  ]);
});

test('executeWithModelFallback falls back cleanly across Ultra -> Max -> Pro -> Lite and remembers cooldowns', async () => {
  const attempted: string[] = [];
  const cooldowns = new Map<string, number>();

  const result1 = await executeWithModelFallback({
    models: [...DEFAULT_GIGACHAT_MODELS],
    cooldownMap: cooldowns,
    cooldownMs: 60_000,
    now: 1_000,
    attempt: async (model) => {
      attempted.push(model);
      if (model === 'GigaChat-3-Ultra') {
        throw new GigaChatHttpError(model, 429, 'quota exceeded');
      }
      return { ok: true, model };
    },
  });

  assert.deepEqual(attempted, ['GigaChat-3-Ultra', 'GigaChat-2-Max']);
  assert.equal(result1.model, 'GigaChat-2-Max');
  assert.ok((cooldowns.get('GigaChat-3-Ultra') ?? 0) > 1_000);

  // Subsequent call within cooldown window jumps straight to GigaChat-2-Max without retrying Ultra
  attempted.length = 0;
  const result2 = await executeWithModelFallback({
    models: [...DEFAULT_GIGACHAT_MODELS],
    cooldownMap: cooldowns,
    cooldownMs: 60_000,
    now: 10_000,
    attempt: async (model) => {
      attempted.push(model);
      return { ok: true, model };
    },
  });

  assert.deepEqual(attempted, ['GigaChat-2-Max']);
  assert.equal(result2.model, 'GigaChat-2-Max');

  // HTTP 401 auth errors do NOT fallback across models
  await assert.rejects(
    () =>
      executeWithModelFallback({
        models: ['GigaChat-3-Ultra', 'GigaChat-2-Max'],
        cooldownMap: new Map(),
        attempt: async (model) => {
          throw new GigaChatHttpError(model, 401, 'unauthorized');
        },
      }),
    /HTTP 401/,
  );
});

test('searchVideosWithGigaChat passes true multi-turn dialogue history and honors format pivot from dorama to anime', async () => {
  const capturedStage1Messages: Array<{ role: string; content: string }> = [];
  let capturedReconQuery = '';
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('дорама про геймеров', 'priority', {
    clarifications: [
      {
        question: 'Вас интересует китайская дорама или аниме?',
        answer: 'нет, хочу аниме Аватар короля 2017',
        assistantSummary: 'Показаны китайские дорамы про киберспорт.',
        shownTitles: ['Влюбиться в твою улыбку', 'Лёгкая улыбка покоряет мир'],
        shownVideoTitles: ['Влюбиться в твою улыбку — 1 серия'],
        contentType: 'series',
      },
    ],
    deps: {
      reconEntity: async (q) => {
        capturedReconQuery = q;
        return {
          inferredTypeHint: 'anime',
          resolvedTitles: ['Аватар короля'],
          facts: [
            {
              source: 'ru.wikipedia.org',
              title: 'Аватар короля — Википедия',
              snippet: 'Китайское дунхуа-аниме 2017 года о киберспорте.',
            },
          ],
        };
      },
      callChat: async ({ messages }) => {
        chatCalls += 1;
        if (chatCalls === 1) {
          capturedStage1Messages.push(...messages);
          return {
            content: JSON.stringify({
              contentType: 'anime',
              isBroadQuery: false,
              canonicalTitle: 'Аватар короля',
              originalTitle: "The King's Avatar",
              releaseYear: '2017',
              seasonsInfo: '3 сезона',
              didYouMean: ['Аватар короля'],
              titleSuggestions: [
                {
                  title: 'Аватар короля',
                  originalTitle: "The King's Avatar",
                  contentType: 'anime',
                  year: '2017',
                  country: 'Китай',
                  episodesInfo: '41 серия',
                  description: 'Аниме-адаптация о легендарном про-игроке Е Сю в игре Слава.',
                  searchQuery: 'Аватар короля аниме',
                },
              ],
              clarification: null,
              searchQueries: ['Аватар короля аниме', 'Аватар короля все серии'],
            }),
            model: 'GigaChat-3-Ultra',
            promptTokens: 210,
            outputTokens: 120,
            totalTokens: 330,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Подобрано аниме «Аватар короля» (2017) по вашему уточнению.',
            keep: [{ id: 1, tag: 'Аниме · 41 сер.' }],
          }),
          model: 'GigaChat-3-Ultra',
          promptTokens: 160,
          outputTokens: 45,
          totalTokens: 205,
        };
      },
      collectCandidates: async () => ({
        candidates: [
          {
            id: 'rt_anime_king',
            title: 'Аватар короля (аниме-сериал, 2017) — все серии',
            url: 'https://rutube.ru/plst/454545/',
            platform: 'rutube',
            channel: 'Плейлист Rutube · 41 сер.',
            duration: '41 сер.',
            episodesCount: 41,
            hasEpisodes: true,
            downloadableHint: 'extractor',
          },
        ],
        sourcesUsed: ['Плейлисты Rutube'],
      }),
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  // Recon query pivoted cleanly without keeping conflicting "дорама про геймеров"
  assert.equal(capturedReconQuery, 'аниме Аватар короля 2017');
  // Stage 1 received real multi-turn messages: system -> user -> assistant -> user
  assert.deepEqual(
    capturedStage1Messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.match(capturedStage1Messages[2].content, /Влюбиться в твою улыбку/);
  assert.match(capturedStage1Messages[3].content, /нет, хочу аниме Аватар короля 2017/);
  // Safeguard 3 honored the explicit anime pivot instead of forcing "series" from initial "дорама"
  assert.equal(response.deepAnalysis?.contentType, 'anime');
  assert.equal(response.deepAnalysis?.canonicalTitle, 'Аватар короля');
  assert.equal(response.usage.model, 'GigaChat-3-Ultra');
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'rt_anime_king');
});

test('isFormatCompatibleWithContentType and ensureBalancedMultiSourceResults keep anime out of dorama/series results and rank dorama 2019 first', () => {
  const animePlst: VideoSearchResult = {
    id: 'rt_anime_41',
    title: 'Аватар короля (аниме-сериал, 2017)',
    url: 'https://rutube.ru/plst/111111/',
    platform: 'rutube',
    channel: 'Плейлист Rutube · 41 сер.',
    duration: '41 сер.',
    episodesCount: 41,
    hasEpisodes: true,
    downloadableHint: 'extractor',
  };
  const animePlst2: VideoSearchResult = {
    id: 'rt_anime_all',
    title: 'Аниме Аватар короля – все серии / Quan zhi gao shou',
    url: 'https://rutube.ru/plst/222222/',
    platform: 'rutube',
    channel: 'Плейлист Rutube · 41 сер.',
    duration: '41 сер.',
    episodesCount: 41,
    hasEpisodes: true,
    downloadableHint: 'extractor',
  };
  const doramaPlst: VideoSearchResult = {
    id: 'rt_dorama_40',
    title: 'Дорама Аватар короля (2019) — все серии',
    url: 'https://rutube.ru/plst/333333/',
    platform: 'rutube',
    channel: 'Плейлист Rutube · 40 сер.',
    duration: '40 сер.',
    episodesCount: 40,
    hasEpisodes: true,
    downloadableHint: 'extractor',
  };
  const vkUnlabeled2017: VideoSearchResult = {
    id: 'vk_2017_unlabeled',
    title: 'Аватар короля — 1 сезон, все серии (2017)',
    url: 'https://vkvideo.ru/video-1_2017',
    platform: 'vk',
    channel: 'ВидеоКлуб',
    duration: '4:40:00',
    durationSeconds: 16800,
    downloadableHint: 'extractor',
  };
  const vkDorama2019: VideoSearchResult = {
    id: 'vk_dorama_2019',
    title: 'Дорама АВАТАР КОРОЛЯ (2019) 1-20 СЕРИЯ',
    url: 'https://vkvideo.ru/video-1_2019',
    platform: 'vk',
    channel: 'ДорамыHD',
    duration: '14:20:00',
    durationSeconds: 51600,
    downloadableHint: 'extractor',
  };

  assert.equal(isFormatCompatibleWithContentType(animePlst, 'series'), false);
  assert.equal(isFormatCompatibleWithContentType(animePlst2, 'series'), false);
  assert.equal(isFormatCompatibleWithContentType(doramaPlst, 'series'), true);
  assert.equal(isFormatCompatibleWithContentType(doramaPlst, 'anime'), false);
  assert.equal(isFormatCompatibleWithContentType(animePlst, 'anime'), true);
  assert.equal(hasContentTypeMismatchInResults([animePlst, vkDorama2019], 'series'), true);
  assert.equal(hasContentTypeMismatchInResults([doramaPlst, vkDorama2019], 'series'), false);

  const balanced = ensureBalancedMultiSourceResults({
    kept: [animePlst, vkUnlabeled2017, vkDorama2019],
    candidates: [animePlst, animePlst2, doramaPlst, vkUnlabeled2017, vkDorama2019],
    query: 'Аватар короля дорама все серии',
    canonicalTitle: 'Аватар короля',
    originalTitle: "The King's Avatar",
    contentType: 'series',
    scope: 'priority',
    releaseYear: '2019',
  });

  const ids = balanced.map((r) => r.id);
  assert.ok(!ids.includes('rt_anime_41'), 'Anime playlist must NEVER appear in dorama results');
  assert.ok(!ids.includes('rt_anime_all'), 'Anime playlist must NEVER be rescued into dorama results');
  assert.equal(ids[0], 'rt_dorama_40', 'Dorama playlist must rank #1');
  assert.equal(ids[1], 'vk_dorama_2019', 'Dorama 2019 VK must rank ahead of unlabeled 2017 upload');
});

test('hasJunkVideoInResults flags actor livestreams, event recordings, and OST compilations while allowing real episodes', () => {
  const actorLive: VideoSearchResult = {
    id: 'vk_xukai_live',
    title: '[CC] 18.11.2026 Сюй Кай — Прямая трансляция: путешествие по карте дикой местности',
    url: 'https://vkvideo.ru/video-1_101',
    platform: 'vk',
    channel: 'Сюй Кай • В его плену',
    duration: '52:10',
    durationSeconds: 3130,
    downloadableHint: 'extractor',
  };
  const actorEvent: VideoSearchResult = {
    id: 'vk_xukai_event',
    title: 'Сюй Кай на мероприятии Hua Jian Song 21.11.27',
    url: 'https://vkvideo.ru/video-1_102',
    platform: 'vk',
    channel: 'Азиатская мечта',
    duration: '29:37',
    durationSeconds: 1777,
    downloadableHint: 'extractor',
  };
  const actorVideoFrom: VideoSearchResult = {
    id: 'vk_xukai_from',
    title: 'Видео от Сюй Кай • Xu Kai • 许凯 • RuAlaso',
    url: 'https://vkvideo.ru/video-1_103',
    platform: 'vk',
    channel: 'Сюй Кай',
    duration: '2:19:36',
    durationSeconds: 8376,
    downloadableHint: 'extractor',
  };
  const actorRecording: VideoSearchResult = {
    id: 'vk_xukai_rec',
    title: '[CC] 01.11.2026 Сюй Кай - Lee Cooper | Полная запись трансляции',
    url: 'https://vkvideo.ru/video-1_104',
    platform: 'vk',
    channel: 'Сюй Кай',
    duration: '59:55',
    durationSeconds: 3595,
    downloadableHint: 'extractor',
  };
  const realEpisode: VideoSearchResult = {
    id: 'rt_ep1',
    title: '🎬 Дорама "Киберкраш: Влюбиться в твою улыбку" / 1 серия',
    url: 'https://rutube.ru/video/ebb9968415216b660c0867d147067eb1/',
    platform: 'rutube',
    channel: 'Мастер ремонта',
    duration: '54:13',
    durationSeconds: 3253,
    downloadableHint: 'extractor',
  };

  assert.equal(hasJunkVideoInResults([actorLive], 'series'), true);
  assert.equal(hasJunkVideoInResults([actorEvent], 'series'), true);
  assert.equal(hasJunkVideoInResults([actorVideoFrom], 'series'), true);
  assert.equal(hasJunkVideoInResults([actorRecording], 'series'), true);
  assert.equal(hasJunkVideoInResults([realEpisode], 'series'), false);
});

test('searchVideosWithGigaChat in exact selectedTitle mode suppresses titleSuggestions, preserves originalTitle queries, and blocks actor livestream leakage', async () => {
  const searchedQueries: string[] = [];
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('Влюбиться в твою улыбку дорама', 'priority', {
    selectedTitle: {
      title: 'Влюбиться в твою улыбку',
      originalTitle: 'Falling Into Your Smile',
      contentType: 'series',
      year: '2021',
      country: 'Китай',
    },
    deps: {
      reconEntity: async () => ({
        inferredTypeHint: 'series',
        resolvedTitles: ['Киберкраш', 'Киберкраш: Влюбиться в твою улыбку'],
        facts: [
          {
            source: 'ru.wikipedia.org',
            title: 'Киберкраш — Википедия',
            snippet: 'Китайская киберспортивная дорама 2021 года «Киберкраш: Влюбиться в твою улыбку» (Falling Into Your Smile).',
          },
        ],
      }),
      callChat: async () => {
        chatCalls += 1;
        if (chatCalls === 1) {
          // Even if the LLM erroneously returns other titleSuggestions and actor names in didYouMean,
          // exact selectedTitle mode MUST suppress them and keep tokenGroups strictly scoped!
          return {
            content: JSON.stringify({
              contentType: 'series',
              isBroadQuery: true,
              canonicalTitle: 'Киберкраш: Влюбиться в твою улыбку',
              originalTitle: 'Falling Into Your Smile',
              releaseYear: '2021',
              didYouMean: ['Сюй Кай', 'Лёгкая улыбка покоряет мир'],
              titleSuggestions: [
                {
                  title: 'Лёгкая улыбка покоряет мир',
                  contentType: 'series',
                  description: 'Другая дорама про геймеров.',
                  searchQuery: 'Лёгкая улыбка покоряет мир дорама',
                },
              ],
              clarification: {
                question: 'Какую дораму вы ищете?',
                options: [{ label: 'Китай', answer: 'Китай' }],
              },
              searchQueries: ['Киберкраш: Влюбиться в твою улыбку'],
            }),
            model: 'GigaChat-3-Ultra',
            promptTokens: 100,
            outputTokens: 80,
            totalTokens: 180,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Найдены серии дорамы «Киберкраш: Влюбиться в твою улыбку» (Falling Into Your Smile).',
            keep: [
              { id: 1, tag: 'Rutube · 1 серия' },
              { id: 2, tag: 'Rutube · EP01' },
            ],
          }),
          model: 'GigaChat-3-Ultra',
          promptTokens: 120,
          outputTokens: 40,
          totalTokens: 160,
        };
      },
      collectCandidates: async ({ query }) => {
        searchedQueries.push(query);
        if (/Falling Into Your Smile/i.test(query)) {
          return {
            candidates: [
              {
                id: 'rt_ep01_multisub',
                title: 'MULTISUB【你微笑时很美 Falling Into Your Smile】EP01 | YOUKU',
                url: 'https://rutube.ru/video/731bcc0d7c305861bb12fc511b78af82/',
                platform: 'rutube',
                channel: 'СмартХаб',
                duration: '54:09',
                durationSeconds: 3249,
                downloadableHint: 'extractor',
              },
              {
                id: 'rt_ost_junk',
                title: 'Full OST к дораме Влюбиться в твою улыбку/Falling Into Your Smile Cdrama OST 2021',
                url: 'https://rutube.ru/video/cdcc56bcfa509cad2196a29ed730c45b/',
                platform: 'rutube',
                channel: 'Music',
                duration: '38:00',
                durationSeconds: 2280,
                downloadableHint: 'extractor',
              },
            ],
            sourcesUsed: ['Rutube'],
          };
        }
        return {
          candidates: [
            {
              id: 'vk_xukai_live',
              title: '[CC] 18.11.2026 Сюй Кай — Прямая трансляция: путешествие по карте дикой местности',
              url: 'https://vkvideo.ru/video-1_201',
              platform: 'vk',
              channel: 'Сюй Кай',
              duration: '52:10',
              durationSeconds: 3130,
              downloadableHint: 'extractor',
            },
            {
              id: 'vk_xukai_other',
              title: 'Сюй Кай интервью и фанвстреча в Пекине',
              url: 'https://vkvideo.ru/video-1_202',
              platform: 'vk',
              channel: 'Asian Dream',
              duration: '42:00',
              durationSeconds: 2520,
              downloadableHint: 'extractor',
            },
            {
              id: 'rt_ru_ep1',
              title: '🎬 Дорама "Киберкраш: Влюбиться в твою улыбку" / 1 серия',
              url: 'https://rutube.ru/video/ebb9968415216b660c0867d147067eb1/',
              platform: 'rutube',
              channel: 'Мастер ремонта',
              duration: '54:13',
              durationSeconds: 3253,
              downloadableHint: 'extractor',
            },
          ],
          sourcesUsed: ['VK Видео', 'Rutube'],
        };
      },
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  // 1. Must NOT show similar title cards, "did you mean", or clarification again
  assert.equal(response.titleSuggestions, undefined);
  assert.equal(response.suggestedTitles, undefined);
  assert.equal(response.clarification, undefined);
  assert.equal(response.deepAnalysis?.isBroadQuery, false);

  // 2. Must preserve originalTitle ("Falling Into Your Smile") in searchQueries despite colon title
  assert.ok(
    searchedQueries.some((q) => /Falling Into Your Smile/i.test(q)),
    `Expected originalTitle in searchedQueries, got: ${JSON.stringify(searchedQueries)}`,
  );

  // 3. Zero actor livestreams or OST junk; real Russian + MULTISUB episodes kept with Russian #1
  const ids = response.results.map((r) => r.id);
  assert.ok(!ids.includes('vk_xukai_live'));
  assert.ok(!ids.includes('vk_xukai_other'));
  assert.ok(!ids.includes('rt_ost_junk'));
  assert.equal(ids[0], 'rt_ru_ep1');
  assert.ok(ids.includes('rt_ep01_multisub'));
});

test('hasJunkVideoInResults and ensureBalancedMultiSourceResults block VK Play / Twitch watch-along streamers', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'vk_papaya',
      title: 'соло левелинг',
      url: 'https://vkvideo.ru/video-1_501',
      platform: 'vk',
      channel: 'papaya_vkplay',
      duration: '6:09:55',
      durationSeconds: 22195,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_seva',
      title: 'смотрим соло левелинг 2',
      url: 'https://vkvideo.ru/video-1_502',
      platform: 'vk',
      channel: 'Стримерша Сева',
      duration: '5:55:47',
      durationSeconds: 21347,
      downloadableHint: 'extractor',
    },
    {
      id: 'vk_knit',
      title: 'Вяжу И Смотрю Соло Левелинг - Поднятие уровня в одиночку',
      url: 'https://vkvideo.ru/video-1_503',
      platform: 'vk',
      channel: 'Вяжу И Смотрю всякое',
      duration: '1:27:26',
      durationSeconds: 5246,
      downloadableHint: 'extractor',
    },
    {
      id: 'anime365_solo2',
      title: 'Поднятие уровня в одиночку 2 сезон',
      url: 'https://smotret-anime.com/catalog/solo-leveling-2-40123',
      platform: 'anime365',
      channel: 'Anime365 · TV · 2025 · 13 сер.',
      duration: '13 сер.',
      episodesCount: 13,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
  ];

  assert.equal(hasJunkVideoInResults([candidates[0]], 'anime'), true);
  assert.equal(hasJunkVideoInResults([candidates[1]], 'anime'), true);
  assert.equal(hasJunkVideoInResults([candidates[2]], 'anime'), true);
  assert.equal(hasJunkVideoInResults([candidates[3]], 'anime'), false);

  const balanced = ensureBalancedMultiSourceResults({
    kept: candidates,
    candidates,
    query: 'Соло левелинг 2 сезон',
    canonicalTitle: 'Поднятие уровня в одиночку 2 сезон',
    originalTitle: 'Solo Leveling Season 2',
    contentType: 'anime',
    scope: 'priority',
  });

  const ids = balanced.map((r) => r.id);
  assert.deepEqual(ids, ['anime365_solo2']);
});

test('searchVideosWithGigaChatFast uses GigaChat-2 Lite directly without suggestions, clarification, or release links', async () => {
  const usedModels: string[] = [];
  const searchedQueries: string[] = [];

  const response = await searchVideosWithGigaChatFast('Соло левелинг 2 сезон', 'priority', {
    deps: {
      callChat: async ({ model }) => {
        usedModels.push(model ?? 'default');
        return {
          content: JSON.stringify({
            contentType: 'anime',
            canonicalTitle: 'Поднятие уровня в одиночку 2 сезон',
            originalTitle: 'Solo Leveling Season 2',
            searchQueries: ['Поднятие уровня в одиночку 2 сезон', 'Solo Leveling Season 2'],
          }),
          model: 'GigaChat-2',
          promptTokens: 85,
          outputTokens: 32,
          totalTokens: 117,
        };
      },
      collectCandidates: async ({ query }) => {
        searchedQueries.push(query);
        return {
          candidates: [
            {
              id: 'vk_streamer_bad',
              title: 'смотрим соло левелинг 2',
              url: 'https://vkvideo.ru/video-1_601',
              platform: 'vk',
              channel: 'Стримерша Сева',
              duration: '5:55:47',
              durationSeconds: 21347,
              downloadableHint: 'extractor',
            },
            {
              id: 'anime365_solo2',
              title: 'Поднятие уровня в одиночку 2 сезон',
              url: 'https://smotret-anime.com/catalog/solo-leveling-2-40123',
              platform: 'anime365',
              channel: 'Anime365 · TV · 2025 · 13 сер.',
              duration: '13 сер.',
              episodesCount: 13,
              hasEpisodes: true,
              downloadableHint: 'extractor',
            },
          ],
          sourcesUsed: ['Anime365', 'VK Видео'],
        };
      },
    },
  });

  assert.deepEqual(usedModels, ['GigaChat-2']);
  assert.equal(response.economyMode, 'gigachat_fast');
  assert.equal(response.titleSuggestions, undefined);
  assert.equal(response.clarification, undefined);
  assert.equal(response.deepAnalysis?.releaseStatus, undefined);
  assert.equal(response.deepAnalysis?.referenceLinks, undefined);
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'anime365_solo2');
  assert.ok(searchedQueries.length >= 1);
});

test('searchVideosWithGigaChat enforces anime recon safeguard, reconciles ongoing Anime365 aired counts, and exposes verified referenceLinks', async () => {
  let chatCalls = 0;

  const response = await searchVideosWithGigaChat('Монолог фармацевта 3 сезон', 'priority', {
    deps: {
      reconEntity: async () => ({
        inferredTypeHint: 'anime',
        resolvedTitles: ['Монолог фармацевта 3 сезон'],
        releaseHint: {
          status: 'ongoing',
          note: 'Выходит сейчас (онгоинг): вышло 9 из 12 серий (Shikimori).',
          episodesAired: 9,
          episodesTotal: 12,
        },
        referenceLinks: [
          {
            title: 'Монолог фармацевта 3 — Shikimori',
            url: 'https://shikimori.one/animes/60000-kusuriya-3',
            source: 'Shikimori',
          },
          {
            title: 'Монолог фармацевта — Википедия',
            url: 'https://ru.wikipedia.org/wiki/Монолог_фармацевта',
            source: 'Википедия',
          },
        ],
        facts: [
          {
            source: 'shikimori.one',
            title: 'Монолог фармацевта 3 (Shikimori · онгоинг · 9 из 12 сер.)',
            snippet: 'Выходит сейчас, вышло 9 из 12 серий.',
            url: 'https://shikimori.one/animes/60000-kusuriya-3',
          },
        ],
      }),
      callChat: async () => {
        chatCalls += 1;
        if (chatCalls === 1) {
          // Simulate LLM misclassifying anime as 'series' — recon safeguard must fix it back to 'anime'
          return {
            content: JSON.stringify({
              contentType: 'series',
              isBroadQuery: false,
              canonicalTitle: 'Монолог фармацевта 3 сезон',
              originalTitle: 'Kusuriya no Hitorigoto Season 3',
              releaseYear: '2026',
              releaseStatus: 'ongoing',
              releaseStatusNote: 'Сезон ещё выходит: доступно 9 из 12 серий.',
              searchQueries: ['Монолог фармацевта 3 сезон'],
            }),
            model: 'GigaChat-2-Max',
            promptTokens: 120,
            outputTokens: 60,
            totalTokens: 180,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Найден 3 сезон аниме «Монолог фармацевта» — сейчас в онгоинге (9 из 12 серий).',
            keep: [{ id: 1, tag: 'Anime365 · 9 из 12 сер.' }],
          }),
          model: 'GigaChat-2-Max',
          promptTokens: 140,
          outputTokens: 40,
          totalTokens: 180,
        };
      },
      collectCandidates: async ({ mediaType }) => {
        assert.equal(mediaType, 'anime');
        return {
          candidates: [
            {
              id: 'a365_mono3',
              title: 'Монолог фармацевта 3 сезон',
              url: 'https://smotret-anime.com/catalog/kusuriya-3-39868',
              platform: 'anime365',
              channel: 'Anime365 · TV · 2026 · 9 из 12 сер. · онгоинг',
              duration: '9 из 12 сер.',
              episodesCount: 9,
              episodesAired: 9,
              episodesTotal: 12,
              releaseStatus: 'ongoing',
              hasEpisodes: true,
              downloadableHint: 'extractor',
            },
          ],
          sourcesUsed: ['Anime365'],
        };
      },
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  assert.equal(response.deepAnalysis?.contentType, 'anime');
  assert.equal(response.deepAnalysis?.releaseStatus, 'ongoing');
  assert.match(response.deepAnalysis?.releaseStatusNote ?? '', /9 из 12/);
  assert.equal(response.deepAnalysis?.referenceLinks?.length, 2);
  assert.equal(response.deepAnalysis?.referenceLinks?.[0].source, 'Shikimori');
  assert.equal(response.results[0].episodesAired, 9);
  assert.equal(response.results[0].episodesTotal, 12);
});

test('isCandidateSuitableForSuggestionFrame rejects Euronews interviews, magic videos, short TikTok clips, and VK streamers', () => {
  const base = {
    platform: 'rutube' as const,
    thumbnail: 'https://pic.rutubelist.ru/video/abc.jpg',
  };

  assert.equal(
    isCandidateSuitableForSuggestionFrame(
      { title: 'Нет игры — нет жизни', originalTitle: 'No Game No Life', contentType: 'anime' },
      {
        ...base,
        title: 'Нет игры — нет жизни: интервью на Euronews',
        channel: 'euronews (на русском)',
        durationSeconds: 720,
      },
    ),
    false,
  );
  assert.equal(
    isCandidateSuitableForSuggestionFrame(
      { title: 'Лунный свет', contentType: 'series' },
      {
        ...base,
        title: 'Лунный свет — астральная магия и эзотерика',
        channel: 'Астрал ТВ',
        durationSeconds: 2100,
      },
    ),
    false,
  );
  assert.equal(
    isCandidateSuitableForSuggestionFrame(
      { title: 'Лунный свет', contentType: 'series' },
      {
        ...base,
        title: 'Лунный свет дорама момент из тикток',
        channel: 'DoramClips',
        durationSeconds: 120,
      },
    ),
    false,
  );
  assert.equal(
    isCandidateSuitableForSuggestionFrame(
      { title: 'Поднятие уровня в одиночку', originalTitle: 'Solo Leveling', contentType: 'anime' },
      {
        ...base,
        platform: 'vk',
        title: 'соло левелинг',
        channel: 'papaya_vkplay',
        durationSeconds: 22195,
      },
    ),
    false,
  );
  assert.equal(
    isCandidateSuitableForSuggestionFrame(
      { title: 'Аватар короля', originalTitle: 'The King’s Avatar', contentType: 'series' },
      {
        ...base,
        title: 'Аватар короля 1 сезон 1 серия (дорама)',
        channel: 'Дорама ТВ',
        durationSeconds: 2655,
      },
    ),
    true,
  );
});

test('extractRequestedPart and matchesRequestedSeason reject Часть 2 when user picked Часть 1 while accepting bare Season 3', () => {
  assert.equal(extractRequestedPart('Монолог фармацевта 3 сезон. Часть 1'), 1);
  assert.equal(extractRequestedPart('Монолог фармацевта 3 | Часть 2'), 2);
  assert.equal(extractRequestedPart('Kusuriya no Hitorigoto Season 3 Part 2'), 2);
  assert.equal(extractRequestedPart('Монолог фармацевта 3'), null);

  assert.equal(
    matchesRequestedSeason('Монолог фармацевта 3 | Часть 2', 3, 'anime', {
      query: 'Монолог фармацевта 3 сезон. Часть 1',
      hasEpisodes: true,
      episodesCount: 12,
    }),
    false,
  );
  assert.equal(
    matchesRequestedSeason('Монолог фармацевта 3', 3, 'anime', {
      query: 'Монолог фармацевта 3 сезон. Часть 1',
      hasEpisodes: true,
      episodesCount: 9,
    }),
    true,
  );
});

test('isDialogueTitleSelection locks concrete title picks in dialogue while allowing questions and genre refinements', () => {
  assert.equal(
    isDialogueTitleSelection(
      'Монолог фармацевта 3 сезон. Часть 1',
      ['Монолог фармацевта', 'Монолог фармацевта 2 сезон', 'Монолог фармацевта 3 сезон. Часть 1'],
      'Что именно вы хотите посмотреть сейчас?',
    ),
    true,
  );
  assert.equal(
    isDialogueTitleSelection(
      'а что уже вышло?',
      ['Монолог фармацевта 3 сезон. Часть 1'],
      'Что именно вы хотите посмотреть сейчас?',
    ),
    false,
  );
  assert.equal(
    isDialogueTitleSelection(
      'Китайские дорамы про киберспорт с романтикой',
      ['Влюбиться в твою улыбку', 'Аватар короля'],
      'Какой жанр ближе?',
    ),
    false,
  );
});

test('isRealMediaImageUrl blocks Shikimori 404 missing_original placeholder sketches', () => {
  assert.equal(isRealMediaImageUrl('https://shikimori.one/assets/globals/missing_original.jpg'), false);
  assert.equal(isRealMediaImageUrl('https://shikimori.one/assets/globals/missing_preview.jpg'), false);
  assert.equal(isRealMediaImageUrl('https://shikimori.one/uploads/poster/animes/54492/main.jpeg'), true);
});

test('parseGigaChatFilterVerdict strips hallucinated platform and wrong episode-count aiTags', () => {
  const candidates: VideoSearchResult[] = [
    {
      id: 'rt_plst_5',
      title: 'Монолог фармацевта 3 сезон — смотреть онлайн все серии',
      url: 'https://rutube.ru/plst/12345/',
      platform: 'rutube',
      channel: 'Плейлист Rutube · 5 сер.',
      duration: '5 сер.',
      episodesCount: 5,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    },
  ];
  const verdict = parseGigaChatFilterVerdict(
    JSON.stringify({
      summary: 'Подобран плейлист.',
      keep: [{ id: 1, tag: 'ПЛЕЙЛИСТ 9 сер. · YummyAnime' }],
    }),
    candidates,
  );
  assert.equal(verdict.kept.length, 1);
  assert.equal(verdict.kept[0].aiTag, undefined);
});

test('stripSeasonAndFormatQualifiers prevents redundant didYouMean for exact title with season while preserving real typo fixes', () => {
  assert.equal(
    stripSeasonAndFormatQualifiers('Монолог фармацевта 1 сезон'),
    stripSeasonAndFormatQualifiers('Монолог фармацевта'),
  );
  assert.equal(
    stripSeasonAndFormatQualifiers('Соло левелинг 2 сезон аниме'),
    stripSeasonAndFormatQualifiers('Соло левелинг'),
  );
  assert.notEqual(
    stripSeasonAndFormatQualifiers('монолог формацевта 1 сезон'),
    stripSeasonAndFormatQualifiers('Монолог фармацевта'),
  );

  // User already wrote exact title + "1 сезон" -> didYouMean must NOT suggest "Монолог фармацевта"
  const exactWithSeason = parseGigaChatIntent(
    JSON.stringify({
      contentType: 'anime',
      isBroadQuery: false,
      canonicalTitle: 'Монолог фармацевта',
      didYouMean: ['Монолог фармацевта'],
      searchQueries: ['Монолог фармацевта 1 сезон'],
    }),
    'Монолог фармацевта 1 сезон',
    'priority',
  );
  assert.deepEqual(exactWithSeason.didYouMean, []);

  // User made a real typo ("формацевта") -> didYouMean MUST suggest "Монолог фармацевта"
  const typoWithSeason = parseGigaChatIntent(
    JSON.stringify({
      contentType: 'anime',
      isBroadQuery: false,
      canonicalTitle: 'Монолог фармацевта',
      didYouMean: ['Монолог фармацевта'],
      searchQueries: ['Монолог фармацевта 1 сезон'],
    }),
    'монолог формацевта 1 сезон',
    'priority',
  );
  assert.ok(typoWithSeason.didYouMean.includes('Монолог фармацевта'));
});

test('isRutubePaywallChannel and hasJunkVideoInResults block Rutube subscription partner channels (START, PREMIER, etc.)', () => {
  assert.equal(isRutubePaywallChannel('START'), true);
  assert.equal(isRutubePaywallChannel('PREMIER'), true);
  assert.equal(isRutubePaywallChannel('Иви'), true);
  assert.equal(isRutubePaywallChannel('viju'), true);
  assert.equal(isRutubePaywallChannel('Wink'), true);
  assert.equal(isRutubePaywallChannel('Мастер ремонта'), false);
  assert.equal(isRutubePaywallChannel('Плейлист Rutube · 31 сер.'), false);

  const paywallItem: VideoSearchResult = {
    id: 'rt_start_ep24',
    title: 'Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия',
    url: 'https://rutube.ru/video/099fe6c5fb867d5c0bbb5f9f697821e4/',
    platform: 'rutube',
    channel: 'START',
    duration: '47:03',
    durationSeconds: 2823,
    downloadableHint: 'extractor',
  };
  assert.equal(hasJunkVideoInResults([paywallItem], 'series'), true);

  const freeItem: VideoSearchResult = {
    ...paywallItem,
    id: 'rt_free_ep1',
    channel: 'Мастер ремонта',
  };
  assert.equal(hasJunkVideoInResults([freeItem], 'series'), false);
});

test('searchVideosWithGigaChat preserves selected Pixar cartoon context («Вперёд» 2020), prevents Shikimori anime hijack, and builds film queries', async () => {
  const seenReconCalls: Array<{ q: string; opts?: unknown }> = [];
  const seenChatPrompts: string[] = [];
  const seenCandidateQueries: string[] = [];
  const seenCandidateMediaTypes: string[] = [];

  let callCount = 0;
  const response = await searchVideosWithGigaChat('Вперёд мультфильм 2020', 'priority', {
    selectedTitle: {
      title: 'Вперёд',
      originalTitle: 'Onward',
      contentType: 'cartoon',
      year: '2020',
      country: 'США',
      episodesInfo: 'Полнометражный · 102 мин',
      description: 'Два брата-эльфа Иэн и Барли отправляются в магическое путешествие, чтобы провести один день с отцом.',
      matchReason: 'Тёплое приключение Pixar про семью',
    },
    deps: {
      reconEntity: async (q, opts) => {
        seenReconCalls.push({ q, opts });
        // Even if a mocked/stale recon mistakenly returns an anime hint from Shikimori («Вперёд, Анпанман!»),
        // exact selected cartoon mode MUST ignore the anime hint and strip Shikimori badges/links!
        return {
          inferredTypeHint: 'anime',
          resolvedTitles: ['Вперёд, Анпанман!'],
          facts: [
            {
              source: 'shikimori.one',
              title: 'Вперёд, Анпанман! — Shikimori',
              snippet: 'Аниме (movie): вышел полностью (1 сер.)',
              url: 'https://shikimori.one/animes/10903',
            },
            {
              source: 'ru.wikipedia.org',
              title: 'Вперёд (мультфильм) — Википедия',
              snippet: 'Американский компьютерно-анимационный фэнтезийный фильм Pixar 2020 года.',
              url: 'https://ru.wikipedia.org/wiki/%D0%92%D0%BF%D0%B5%D1%80%D1%91%D0%B4_(%D0%BC%D1%83%D0%BB%D1%8C%D1%82%D1%84%D0%B8%D0%BB%D1%8C%D0%BC)',
            },
          ],
          releaseHint: {
            status: 'released',
            note: '«Вперёд, Анпанман!» вышел полностью (1 сер., старт 2011-07-02).',
            sourceLabel: 'Shikimori',
            sourceUrl: 'https://shikimori.one/animes/10903',
          },
          referenceLinks: [
            { title: 'Вперёд, Анпанман! — Shikimori', url: 'https://shikimori.one/animes/10903', source: 'Shikimori' },
            { title: 'Вперёд (мультфильм) — Википедия', url: 'https://ru.wikipedia.org/wiki/Onward', source: 'Википедия' },
          ],
        };
      },
      callChat: async ({ messages }) => {
        callCount += 1;
        seenChatPrompts.push(messages.map((m) => m.content).join('\n---\n'));
        if (callCount === 1) {
          return {
            content: JSON.stringify({
              contentType: 'cartoon',
              isBroadQuery: false,
              canonicalTitle: 'Вперёд',
              originalTitle: 'Onward',
              releaseYear: '2020',
              searchQueries: ['Вперёд мультфильм 2020', 'Вперёд Onward 2020'],
              webQueries: ['Вперёд мультфильм 2020 смотреть онлайн'],
              mustHave: 'полнометражный мультфильм Pixar 2020 года Вперёд (Onward)',
              exclude: 'аниме Вперёд Анпанман, Няруко-сан, сериалы, обзоры',
            }),
            model: 'GigaChat-2-Max',
            promptTokens: 320,
            outputTokens: 120,
            totalTokens: 440,
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Подобран полнометражный мультфильм Pixar 2020 года «Вперёд» (Onward).',
            keep: [{ id: 1, tag: 'VK Видео · Полный мультфильм' }],
          }),
          model: 'GigaChat-2-Max',
          promptTokens: 240,
          outputTokens: 60,
          totalTokens: 300,
        };
      },
      collectCandidates: async ({ query, mediaType }) => {
        seenCandidateQueries.push(query);
        seenCandidateMediaTypes.push(mediaType);
        return {
          candidates: [
            {
              id: 'vk_onward_2020',
              title: 'Вперёд (2020) — Полный мультфильм Pixar HD 1080p',
              url: 'https://vkvideo.ru/video-123456_78901234',
              platform: 'vk',
              channel: 'МультКино HD',
              duration: '1:42:15',
              durationSeconds: 6135,
              downloadableHint: 'extractor',
            },
            {
              id: 'av_nyaruko',
              title: 'Вперед! Няруко-сан',
              url: 'https://animevost.org/tip/tv/92-haiyore.html',
              platform: 'animevost',
              channel: 'AnimeVost',
              duration: '12 сер.',
              episodesCount: 12,
              hasEpisodes: true,
              downloadableHint: 'extractor',
            },
          ],
          sourcesUsed: ['VK Видео'],
        };
      },
      discoverOpenWeb: async () => ({
        candidates: [],
        sourcesUsed: [],
        parsedSitesCount: 0,
        parsedWithEpisodesCount: 0,
      }),
    },
  });

  // 1. Stage 0 recon received full disambiguation options
  assert.equal(seenReconCalls.length, 1);
  assert.deepEqual(seenReconCalls[0].opts, {
    expectedContentType: 'cartoon',
    originalTitle: 'Onward',
    year: '2020',
  });

  // 2. Stage 1 & Stage 3 prompts received the card's full plot & studio context
  assert.ok(seenChatPrompts[0].includes('Два брата-эльфа Иэн и Барли'));
  assert.ok(seenChatPrompts[0].includes('Страна: США'));
  assert.ok(seenChatPrompts[1].includes('Два брата-эльфа Иэн и Барли'));

  // 3. Content type stayed 'cartoon' (NEVER flipped to 'anime') and canonicalTitle stayed 'Вперёд'
  assert.equal(response.deepAnalysis?.contentType, 'cartoon');
  assert.equal(response.deepAnalysis?.canonicalTitle, 'Вперёд');
  assert.ok(seenCandidateMediaTypes.every((t) => t === 'cartoon'));

  // 4. Film-style cartoon queries generated (no «все серии» / «1 серия» pollution)
  assert.ok(seenCandidateQueries.some((q) => /Вперёд\s+мультфильм/i.test(q)));
  assert.ok(seenCandidateQueries.every((q) => !/все\s+серии|1\s+серия/i.test(q)));

  // 5. Shikimori release badge & Shikimori reference link completely suppressed; Wikipedia link preserved
  assert.ok(!response.deepAnalysis?.releaseStatusNote?.includes('Анпанман'));
  assert.ok(!response.deepAnalysis?.referenceLinks?.some((l) => l.source === 'Shikimori'));
  assert.ok(response.deepAnalysis?.referenceLinks?.some((l) => l.source === 'Википедия'));

  // 6. Only Pixar's Onward returned, NOT AnimeVost Nyaruko-san
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].id, 'vk_onward_2020');
});
