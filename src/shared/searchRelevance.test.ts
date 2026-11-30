import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeSearchQuery,
  detectTitleSeason,
  isAllEpisodesCollection,
  isFreeFormDescriptiveQuery,
  isIndividualEpisode,
  rankAndBalanceDirectResults,
  scoreSearchResult,
  stemToken,
} from './searchRelevance.ts';
import type { VideoSearchResult } from './types.ts';

function makeVideo(
  overrides: Partial<VideoSearchResult> & { title: string; url: string },
): VideoSearchResult {
  return {
    ...overrides,
    id: overrides.id ?? overrides.url,
    title: overrides.title,
    url: overrides.url,
    platform: overrides.platform ?? 'rutube',
    channel: overrides.channel ?? 'Канал',
    duration: overrides.duration ?? '24:00',
    downloadableHint: overrides.downloadableHint ?? 'extractor',
  };
}

test('stemToken normalizes Russian inflections while preserving roots', () => {
  assert.equal(stemToken('фармацевта'), stemToken('фармацевт'));
  assert.equal(stemToken('титанов'), stemToken('титан'));
  assert.equal(stemToken('электромобилей'), stemToken('электромобиль'));
  assert.equal(stemToken('космоса'), stemToken('космос'));
});

test('analyzeSearchQuery extracts Russian ordinal seasons and clean catalog queries', () => {
  const q1 = analyzeSearchQuery('первый сезон монолог фармацевта');
  assert.equal(q1.seasonNumber, 1);
  assert.equal(q1.catalogQuery, 'монолог фармацевта');
  assert.equal(q1.videoQuery, 'монолог фармацевта 1 сезон');
  assert.deepEqual(q1.coreTerms, ['монолог', 'фармацевта']);
  assert.equal(q1.wantsMetaVideo, false);

  const q2 = analyzeSearchQuery('Атака титанов 2 сезон 5 серия смотреть онлайн бесплатно');
  assert.equal(q2.seasonNumber, 2);
  assert.equal(q2.episodeNumber, 5);
  assert.equal(q2.catalogQuery, 'атака титанов');
  assert.equal(q2.videoQuery, 'атака титанов 2 сезон 5 серия');
  assert.deepEqual(q2.coreTerms, ['атака', 'титанов']);

  const q3 = analyzeSearchQuery('Документальные фильмы про космос');
  assert.equal(q3.seasonNumber, undefined);
  assert.deepEqual(q3.coreTerms, ['документальные', 'фильмы', 'космос']);
});

test('scoreSearchResult strictly rejects off-topic anime/video noise', () => {
  const q = analyzeSearchQuery('первый сезон монолог фармацевта');

  const psychoPass = makeVideo({
    title: 'Психопаспорт 3: Первый инспектор',
    url: 'https://anilibria.top/anime/releases/release/psycho-pass-3',
    platform: 'anilibria',
  });
  const mariGali = makeVideo({
    title: 'Мари и Гали',
    url: 'https://yummy-anime.ru/catalog/item/mari-gali',
    platform: 'anime',
  });
  const ippo = makeVideo({
    title: 'Первый шаг',
    url: 'https://yummy-anime.ru/catalog/item/hajime-no-ippo',
    platform: 'anime',
  });
  const badParody = makeVideo({
    title: 'МОНОЛОГ ЖМЫХНУТОЙ ЗА 33 МИНУТЫ (ПЕРЕОЗВУЧКА)',
    url: 'https://rutube.ru/video/11111111111111111111111111111111/',
    platform: 'rutube',
  });

  assert.equal(scoreSearchResult(psychoPass, q).passes, false);
  assert.equal(scoreSearchResult(mariGali, q).passes, false);
  assert.equal(scoreSearchResult(ippo, q).passes, false);
  assert.equal(scoreSearchResult(badParody, q).passes, false);

  // Also check "Атака титанов" rejects "Не издевайся, Нагаторо: Вторая атака"
  const aotQuery = analyzeSearchQuery('Атака титанов');
  const nagatoro = makeVideo({
    title: 'Не издевайся, Нагаторо: Вторая атака',
    url: 'https://anilibria.top/anime/releases/release/nagatoro-2',
    platform: 'anilibria',
  });
  assert.equal(scoreSearchResult(nagatoro, aotQuery).passes, false);
});

test('rankAndBalanceDirectResults ranks Season 1 matches ahead of Season 2/3 and recaps, and drops garbage sources', () => {
  const q = analyzeSearchQuery('первый сезон монолог фармацевта');

  const output = rankAndBalanceDirectResults(
    [
      {
        sourceName: 'VK Видео',
        items: [
          {
            result: makeVideo({
              title: 'Монолог фармацевта | 1 сезон 1-4 серии',
              url: 'https://vkvideo.ru/video-211239401_456239390',
              platform: 'vk',
            }),
          },
          {
            result: makeVideo({
              title: 'Монолог фармацевта | 1 сезон 15-24 серии',
              url: 'https://vkvideo.ru/video-211239401_456239393',
              platform: 'vk',
            }),
          },
        ],
      },
      {
        sourceName: 'Rutube',
        items: [
          {
            result: makeVideo({
              title: 'Монолог Фармацевта (озвучка 1-11 глав)',
              url: 'https://rutube.ru/video/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
              platform: 'rutube',
            }),
          },
          {
            result: makeVideo({
              title: 'Обзор сериала "Монолог фармацевта" 1 сезон 1 серия',
              url: 'https://rutube.ru/video/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/',
              platform: 'rutube',
            }),
          },
          {
            result: makeVideo({
              title: 'Монолог фармацевта 2 сезон 11 серия аниме',
              url: 'https://rutube.ru/video/cccccccccccccccccccccccccccccccc/',
              platform: 'rutube',
            }),
          },
        ],
      },
      {
        sourceName: 'AniLibria',
        items: [
          {
            result: makeVideo({
              title: 'Психопаспорт 3: Первый инспектор',
              url: 'https://anilibria.top/anime/releases/release/psycho-pass-3',
              platform: 'anilibria',
            }),
          },
        ],
      },
      {
        sourceName: 'YummyAnime',
        items: [
          {
            result: makeVideo({
              title: 'Монолог фармацевта',
              url: 'https://yummy-anime.ru/catalog/item/monolog-farmatsevta',
              platform: 'anime',
              downloadableHint: 'web',
            }),
          },
          {
            result: makeVideo({
              title: 'Монолог фармацевта 2',
              url: 'https://yummy-anime.ru/catalog/item/monolog-farmatsevta-2',
              platform: 'anime',
              downloadableHint: 'web',
            }),
          },
          {
            result: makeVideo({
              title: 'Мари и Гали',
              url: 'https://yummy-anime.ru/catalog/item/mari-gali',
              platform: 'anime',
              downloadableHint: 'web',
            }),
          },
        ],
      },
    ],
    q,
  );

  // AniLibria had only garbage so it must not appear in sourcesUsed or results
  assert.deepEqual(output.sourcesUsed, ['VK Видео', 'Rutube', 'YummyAnime']);
  assert.equal(
    output.results.some((r) => r.title.includes('Психопаспорт') || r.title.includes('Мари')),
    false,
  );

  // Top results must be Season 1 VK episode & YummyAnime Season 1 catalog entry
  const top3Titles = output.results.slice(0, 3).map((r) => r.title);
  assert.ok(top3Titles.includes('Монолог фармацевта | 1 сезон 1-4 серии'));
  assert.ok(top3Titles.includes('Монолог фармацевта'));

  // Season 2 must rank below Season 1
  const s1Idx = output.results.findIndex((r) => r.title === 'Монолог фармацевта');
  const s2Idx = output.results.findIndex((r) => r.title === 'Монолог фармацевта 2');
  assert.ok(s1Idx !== -1 && s2Idx !== -1 && s1Idx < s2Idx);
});

test('detectTitleSeason recognizes explicit and catalog-implicit seasons', () => {
  assert.equal(detectTitleSeason('Монолог фармацевта | 1 сезон 1-4 серии', 'vk'), 1);
  assert.equal(detectTitleSeason('Монолог фармацевта 2', 'anime'), 2);
  assert.equal(detectTitleSeason('Монолог фармацевта', 'anime'), 'implicit_1');
  assert.equal(detectTitleSeason('Монолог фармацевта 3 сезон 1 серия', 'rutube'), 3);
});

test('wantsAllEpisodes boosts full-season compilations and ranks Season 1 above sequels', () => {
  const q = analyzeSearchQuery('киберпанк аниме все серии');
  assert.equal(q.wantsAllEpisodes, true);

  const compilation = makeVideo({
    title: 'Киберпанк: Бегущие по краю [все серии подряд] [FlarrowFilms]',
    url: 'https://vkvideo.ru/video-100_200',
    platform: 'vk',
    durationSeconds: 13132,
  });
  const s2Catalog = makeVideo({
    title: 'Киберпанк: Бегущие по краю 2',
    url: 'https://yummy-anime.ru/catalog/item/kiberpank-2',
    platform: 'anime',
    hasEpisodes: true,
    durationSeconds: 1500,
  });

  const compScore = scoreSearchResult(compilation, q);
  const s2Score = scoreSearchResult(s2Catalog, q);
  assert.equal(compScore.passes, true);
  assert.ok(compScore.score > s2Score.score, `Expected compilation (${compScore.score}) > s2 (${s2Score.score})`);
});

test('fuzzy matching handles typos like "гари потер" -> "Гарри Поттер" and ranks full movies highest', () => {
  const q = analyzeSearchQuery('гари потер');

  const fullMovie = makeVideo({
    title: 'Гарри Поттер и Философский камень (2001) смотреть онлайн HD',
    url: 'https://rutube.ru/video/11111111111111111111111111111112/',
    platform: 'rutube',
    channel: 'Кинотека HD',
    duration: '2:32:10',
    durationSeconds: 9130,
  });
  const shortClip = makeVideo({
    title: 'Гарри Поттер момент в поезде',
    url: 'https://rutube.ru/video/11111111111111111111111111111113/',
    platform: 'rutube',
    channel: 'КиноМоменты',
    duration: '10:00',
    durationSeconds: 600,
  });

  const fullScore = scoreSearchResult(fullMovie, q);
  const clipScore = scoreSearchResult(shortClip, q);
  assert.equal(fullScore.passes, true);
  assert.equal(clipScore.passes, true);
  assert.ok(fullScore.score > clipScore.score, `Expected full movie (${fullScore.score}) > short clip (${clipScore.score})`);
});

test('strictly rejects gaming letsplays, reactions, short clips, and Archive.org game uploads', () => {
  const q = analyzeSearchQuery('гарри поттер');

  const letsPlay = makeVideo({
    title: 'Гарри Поттер 1 Серия (PC)',
    url: 'https://vkvideo.ru/video-100_1',
    platform: 'vk',
    channel: 'Просто играю',
    duration: '22:12',
    durationSeconds: 1332,
  });
  const reactionShort = makeVideo({
    title: 'ТОГДА СЕЙЧАС ГАРИ ПОТЕР',
    url: 'https://rutube.ru/video/22222222222222222222222222222221/',
    platform: 'rutube',
    channel: 'Реакции персонажей',
    duration: '1:12',
    durationSeconds: 72,
  });
  const dwNews = makeVideo({
    title: 'Играй, как Гарри Поттер',
    url: 'https://www.dailymotion.com/video/x8abcde',
    platform: 'dailymotion',
    channel: 'DW (на русском)',
    duration: '4:20',
    durationSeconds: 260,
  });
  const archiveGame = makeVideo({
    title: 'Гарри Поттер и тайная комната',
    url: 'https://archive.org/details/hp_oleggamechannel',
    platform: 'archive',
    channel: 'OlegGameChannel · 2020',
    duration: '45:00',
    durationSeconds: 2700,
  });
  const archiveJunk = makeVideo({
    title: 'Гарри Поттер Архивные видеозаписи',
    url: 'https://rutube.ru/video/22222222222222222222222222222222/',
    platform: 'rutube',
    channel: 'kinoplace',
    duration: '1:04:33',
    durationSeconds: 3873,
  });

  const badComedian = makeVideo({
    title: '[BadComedian] - Дети против Волшебников (РПЦ против Гарри Поттера)',
    url: 'https://peertube.tv/videos/watch/12345678-1234-1234-1234-1234567890ab',
    platform: 'peertube',
    channel: 'BadComedian (неофициальный канал)',
    duration: '43:44',
    durationSeconds: 2624,
  });

  assert.equal(scoreSearchResult(letsPlay, q).passes, false);
  assert.equal(scoreSearchResult(reactionShort, q).passes, false);
  assert.equal(scoreSearchResult(dwNews, q).passes, false);
  assert.equal(scoreSearchResult(archiveGame, q).passes, false);
  assert.equal(scoreSearchResult(archiveJunk, q).passes, false);
  assert.equal(scoreSearchResult(badComedian, q).passes, false);
});

test('isFreeFormDescriptiveQuery detects natural-language descriptions without triggering on direct titles', () => {
  assert.equal(isFreeFormDescriptiveQuery('сериал с шерлоком холмсом современный'), true);
  assert.equal(isFreeFormDescriptiveQuery('аниме про девушку которая разбирается в ядах'), true);
  assert.equal(isFreeFormDescriptiveQuery('мультфильм про двух братьев летом'), true);
  assert.equal(isFreeFormDescriptiveQuery('как называется фильм где человек застрял на марсе'), true);

  assert.equal(isFreeFormDescriptiveQuery('Шерлок'), false);
  assert.equal(isFreeFormDescriptiveQuery('Финес и Ферб'), false);
  assert.equal(isFreeFormDescriptiveQuery('Монолог фармацевта 1 сезон'), false);
  assert.equal(isFreeFormDescriptiveQuery('Доктор Хаус 2 сезон 5 серия'), false);
});

test('all-episodes collections rank above individual cartoon/series episodes while keeping both', () => {
  const q = analyzeSearchQuery('Финес и Ферб');

  const allEps = makeVideo({
    id: 'all_1',
    title: 'Финес и Ферб. 1 сезон. Все серии',
    url: 'https://vkvideo.ru/video-10_1',
    platform: 'vk',
    duration: '9:22:54',
    durationSeconds: 33774,
  });
  const typoAllEps = makeVideo({
    id: 'all_2',
    title: 'Финес и Ферб ВСЕК СЕРИИ',
    url: 'https://vkvideo.ru/video-10_2',
    platform: 'vk',
    duration: '54:46:49',
    durationSeconds: 197209,
  });
  const ep1 = makeVideo({
    id: 'ep_1',
    title: 'Финес и Ферб 1 сезон 1 серия',
    url: 'https://rutube.ru/video/aaaa1111bbbb2222cccc3333dddd4444/',
    platform: 'rutube',
    duration: '11:15',
    durationSeconds: 675,
  });
  const ep2Short = makeVideo({
    id: 'ep_2',
    title: 'Финес и Ферб 2 серия',
    url: 'https://vkvideo.ru/video-10_3',
    platform: 'vk',
    duration: '07:10',
    durationSeconds: 430,
  });

  assert.equal(isAllEpisodesCollection(allEps), true);
  assert.equal(isAllEpisodesCollection(typoAllEps), true);
  assert.equal(isIndividualEpisode(ep1), true);
  assert.equal(isIndividualEpisode(ep2Short), true);
  assert.equal(isIndividualEpisode(allEps), false);

  const out = rankAndBalanceDirectResults(
    [
      { sourceName: 'Rutube', items: [{ result: ep1 }] },
      { sourceName: 'VK Видео', items: [{ result: ep2Short }, { result: allEps }, { result: typoAllEps }] },
    ],
    q,
  );

  // Both "все серии" AND individual episodes must survive!
  assert.equal(out.results.length, 4);
  const all1Idx = out.results.findIndex((r) => r.id === 'all_1');
  const all2Idx = out.results.findIndex((r) => r.id === 'all_2');
  const ep1Idx = out.results.findIndex((r) => r.id === 'ep_1');
  const ep2Idx = out.results.findIndex((r) => r.id === 'ep_2');

  assert.ok(all1Idx >= 0 && all2Idx >= 0 && ep1Idx >= 0 && ep2Idx >= 0);
  // Every "все серии" item must appear ABOVE every individual episode!
  assert.ok(Math.max(all1Idx, all2Idx) < Math.min(ep1Idx, ep2Idx));
});

test('many all-episodes compilations do not crowd out individual episodes in direct search results', () => {
  const q = analyzeSearchQuery('Финес и Ферб');
  const manyAllEps = Array.from({ length: 24 }, (_, idx) => ({
    result: makeVideo({
      id: `all_${idx}`,
      title: `Финес и Ферб ${idx + 1} сезон все серии`,
      url: `https://vkvideo.ru/video-100_${idx}`,
      platform: 'vk',
      duration: '9:00:00',
      durationSeconds: 32400,
    }),
  }));
  const episodes = Array.from({ length: 5 }, (_, idx) => ({
    result: makeVideo({
      id: `ep_${idx + 1}`,
      title: `Финес и Ферб 1 сезон ${idx + 1} серия`,
      url: `https://vkvideo.ru/video-200_${idx}`,
      platform: 'vk',
      duration: '11:20',
      durationSeconds: 680,
    }),
  }));

  const out = rankAndBalanceDirectResults(
    [{ sourceName: 'VK Видео', items: [...manyAllEps, ...episodes] }],
    q,
    20,
  );

  // Top block MUST start with "все серии"
  assert.equal(isAllEpisodesCollection(out.results[0]), true);
  // Individual episodes MUST appear inside the 20 results right after top "все серии" block!
  const firstEpIdx = out.results.findIndex((r) => isIndividualEpisode(r));
  assert.ok(firstEpIdx >= 4 && firstEpIdx <= 12, `Expected first episode around slot 5-12, got ${firstEpIdx}`);
  assert.ok(out.results.filter((r) => isIndividualEpisode(r)).length >= 5);
});
