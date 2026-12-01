import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCleanMediaTitleFromReconTitle,
  scoreWikipediaReconItems,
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
