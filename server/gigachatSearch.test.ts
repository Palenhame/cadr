import test from 'node:test';
import assert from 'node:assert/strict';
import type { SearchProgressEvent, VideoSearchResult } from '../src/shared/types.ts';
import {
  buildCandidateListForGigaChat,
  ensureBalancedMultiSourceResults,
  formatGigaChatError,
  isPlayableInApp,
  matchesRequestedSeason,
  parseGigaChatFilterVerdict,
  parseGigaChatIntent,
  parseGigaChatQueryExpansion,
  resolveGigaChatCaBundle,
  sanitizeCanonicalTitle,
  searchVideosWithGigaChat,
} from './gigachatSearch.ts';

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
