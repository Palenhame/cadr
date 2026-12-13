import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDisambiguatedWikiReconTerm,
  extractCleanMediaTitleFromReconTitle,
  pickBestImdbSuggestion,
  pickBestWikipediaSearchItem,
  scoreWikipediaReconItems,
  shouldSkipShikimoriRecon,
} from './webDiscovery.ts';

test('extractCleanMediaTitleFromReconTitle strips site suffixes and media disambiguators', () => {
  assert.equal(extractCleanMediaTitleFromReconTitle('Шерлок (телесериал) — Википедия'), 'Шерлок');
  assert.equal(
    extractCleanMediaTitleFromReconTitle('Монолог фармацевта (сериал, 2023) — Кинопоиск'),
    'Монолог фармацевта',
  );
  assert.equal(
    extractCleanMediaTitleFromReconTitle('Финес и Ферб (мультсериал) — Википедия'),
    'Финес и Ферб',
  );
  assert.equal(
    extractCleanMediaTitleFromReconTitle('Глубоководный горизонт (фильм, 2016) — Википедия'),
    'Глубоководный горизонт',
  );
});

test('scoreWikipediaReconItems resolves free-form descriptive queries to the matching TV series', () => {
  const wikiItems = [
    {
      title: 'Шерлок Холмс',
      snippet: 'Литературный персонаж, созданный Артуром Конан Дойлом.',
    },
    {
      title: 'Шерлок (телесериал)',
      snippet:
        '«Ше́рлок», также «Шерлок Холмс» (англ. Sherlock) — британский сериал в жанре детективной криминальной драмы.',
    },
    {
      title: 'Приключения Шерлока Холмса и доктора Ватсона (телесериал)',
      snippet:
        'являющегося пародией на Шерлока Холмса, — озвучил Ливанов. В 1985 году на экраны вышел мультфильм.',
    },
    {
      title: 'Список эпизодов телесериала «Шерлок»',
      snippet: 'Список серий британского телесериала Шерлок.',
    },
  ];

  const ranked = scoreWikipediaReconItems(
    wikiItems,
    'сериал с шерлоком холмсом современный',
    true,
  );
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].item.title, 'Шерлок (телесериал)');
  assert.equal(extractCleanMediaTitleFromReconTitle(ranked[0].item.title), 'Шерлок');
});

test('scoreWikipediaReconItems in strict mode still rejects unrelated articles for mixed-up titles', () => {
  const unrelatedItems = [
    {
      title: 'Безоар',
      snippet: 'Инородное тело в желудке, упоминается в сериале.',
    },
  ];

  const ranked = scoreWikipediaReconItems(unrelatedItems, 'тиокеанский горизонт', false);
  assert.equal(ranked.length, 0);
});

test('extractCleanMediaTitleFromReconTitle strips ASCII hyphen site suffixes and rejects generic encyclopedia titles', () => {
  assert.equal(extractCleanMediaTitleFromReconTitle('Геймеры - Википедия'), '');
  assert.equal(extractCleanMediaTitleFromReconTitle('Кинопоиск - Википедия'), '');
  assert.equal(extractCleanMediaTitleFromReconTitle('Киберспорт — Википедия'), '');
  assert.equal(
    extractCleanMediaTitleFromReconTitle('Аватар короля (телесериал) - Википедия'),
    'Аватар короля',
  );
  assert.equal(
    extractCleanMediaTitleFromReconTitle('Влюбиться в твою улыбку (сериал, 2021) - Кинопоиск'),
    'Влюбиться в твою улыбку',
  );
});

test('pickBestImdbSuggestion matches exact type and year while rejecting sequels, wrong eras, and actors', () => {
  const mindhunter = pickBestImdbSuggestion(
    [
      { id: 'nm999999', l: 'Mindhunter', y: 2017, qid: 'actor' },
      { id: 'tt1332560', l: 'Mindhunter', y: 2008, qid: 'tvMovie' },
      { id: 'tt5290382', l: 'Mindhunter', y: 2017, qid: 'tvSeries' },
    ],
    { title: 'Охотник за разумом', originalTitle: 'Mindhunter', contentType: 'series', year: '2017' },
  );
  assert.equal(mindhunter?.id, 'tt5290382');

  const seven = pickBestImdbSuggestion(
    [
      { id: 'tt0114369', l: 'Seven', y: 1995, qid: 'movie' },
      { id: 'tt9990001', l: 'Seven Samurai', y: 1954, qid: 'movie' },
    ],
    { title: 'Семь', originalTitle: 'Se7en', contentType: 'movie', year: '1995' },
  );
  assert.equal(seven?.id, 'tt0114369');
});

test('pickBestWikipediaSearchItem prefers exact title and year over a newer sequel', () => {
  const best = pickBestWikipediaSearchItem(
    [
      {
        title: 'Достать ножи: Воскрешение покойника',
        snippet: 'Американский детективный фильм 2025 года режиссёра Райана Джонсона.',
      },
      {
        title: 'Достать ножи',
        snippet: '«Достать ножи» (англ. Knives Out) — американский детективный фильм 2019 года.',
      },
    ],
    { title: 'Достать ножи', originalTitle: 'Knives Out', contentType: 'movie', year: '2019' },
  );
  assert.equal(best?.title, 'Достать ножи');
});

test('shouldSkipShikimoriRecon skips Shikimori for selected cartoons/movies/series while allowing anime', () => {
  assert.equal(shouldSkipShikimoriRecon('Вперёд', { expectedContentType: 'cartoon', year: '2020' }), true);
  assert.equal(shouldSkipShikimoriRecon('Начало', { expectedContentType: 'movie', year: '2010' }), true);
  assert.equal(shouldSkipShikimoriRecon('Шерлок', { expectedContentType: 'series' }), true);
  assert.equal(shouldSkipShikimoriRecon('Вперёд мультфильм 2020'), true);
  assert.equal(shouldSkipShikimoriRecon('Монолог фармацевта', { expectedContentType: 'anime' }), false);
  assert.equal(shouldSkipShikimoriRecon('Соло левелинг 2 сезон'), false);
});

test('buildDisambiguatedWikiReconTerm appends format and year hints without duplicating existing terms', () => {
  assert.equal(
    buildDisambiguatedWikiReconTerm('Вперёд', { expectedContentType: 'cartoon', year: '2020' }),
    'Вперёд мультфильм 2020',
  );
  assert.equal(
    buildDisambiguatedWikiReconTerm('Вперёд мультфильм 2020', { expectedContentType: 'cartoon', year: '2020' }),
    'Вперёд мультфильм 2020',
  );
  assert.equal(
    buildDisambiguatedWikiReconTerm('Начало', { expectedContentType: 'movie', year: '2010' }),
    'Начало фильм 2010',
  );
});
