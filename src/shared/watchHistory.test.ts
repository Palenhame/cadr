import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWatchHistoryId,
  computeWatchPercent,
  detectWatchItemKind,
  extractEpisodeNumberFromTitle,
  findEpisodeNeighbors,
  formatRemainingWatchLabel,
  formatWatchPosition,
  getSavedEpisodeProgress,
  isWatchCompleted,
  normalizeWatchUrlKey,
  reconcileWatchHistoryWithLocalBackup,
  removeWatchHistoryItem,
  upsertWatchHistoryItem,
} from './watchHistory.ts';
import type { EpisodeItem, WatchHistoryItem } from './types.ts';

test('buildWatchHistoryId groups different episodes of the same series under one stable ID', () => {
  const seriesUrl = 'https://rutube.ru/plst/123456/';
  const ep5Id = buildWatchHistoryId({
    seriesUrl,
    activeUrl: 'https://rutube.ru/video/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
  });
  const ep6Id = buildWatchHistoryId({
    seriesUrl: 'https://www.rutube.ru/plst/123456',
    activeUrl: 'https://rutube.ru/video/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/',
  });
  const movieId = buildWatchHistoryId({
    activeUrl: 'https://vkvideo.ru/video-123_456',
  });

  assert.equal(ep5Id, ep6Id);
  assert.notEqual(ep5Id, movieId);
  assert.match(ep5Id, /^wh_[a-f0-9]{16}$/);
});

test('upsertWatchHistoryItem pins episode 5, updates progress, and preserves per-episode progress when switching to episode 6', () => {
  const seriesUrl = 'https://rutube.ru/plst/777/';
  const ep5Url = 'https://rutube.ru/video/11111111111111111111111111111111/';
  const ep6Url = 'https://rutube.ru/video/22222222222222222222222222222222/';

  // Start watching episode 5 at 8:30 out of 21:42
  const first = upsertWatchHistoryItem(
    [],
    {
      title: 'Финес и Ферб',
      platform: 'rutube',
      channel: 'Плейлист Rutube',
      seriesUrl,
      totalEpisodes: 157,
      activeUrl: ep5Url,
      activeTitle: 'Финес и Ферб — Серия 5 (Американские горки)',
      activeEpisodeNumber: 5,
      activeEpisodeTitle: 'Американские горки',
      watchedSeconds: 510,
      durationSeconds: 1302,
    },
    '2026-11-30T10:00:00.000Z',
  );

  assert.equal(first.items.length, 1);
  assert.equal(first.item.kind, 'series');
  assert.equal(first.item.activeEpisodeNumber, 5);
  assert.equal(first.item.watchedSeconds, 510);
  assert.equal(first.item.totalEpisodes, 157);
  assert.equal(first.item.completed, false);

  // Re-opening episode 5 at 0s must NOT clobber the saved 510s progress
  const reopen = upsertWatchHistoryItem(
    first.items,
    {
      title: 'Финес и Ферб',
      platform: 'rutube',
      seriesUrl,
      totalEpisodes: 157,
      activeUrl: ep5Url,
      activeEpisodeNumber: 5,
      watchedSeconds: 0,
      durationSeconds: 1302,
    },
    '2026-11-30T10:05:00.000Z',
  );
  assert.equal(reopen.item.watchedSeconds, 510);

  // Finish episode 5 (95% watched)
  const finished5 = upsertWatchHistoryItem(
    reopen.items,
    {
      title: 'Финес и Ферб',
      platform: 'rutube',
      seriesUrl,
      totalEpisodes: 157,
      activeUrl: ep5Url,
      activeEpisodeNumber: 5,
      watchedSeconds: 1250,
      durationSeconds: 1302,
    },
    '2026-11-30T10:20:00.000Z',
  );
  assert.equal(finished5.item.completed, true);

  // Switch to episode 6 at 2:00 — still ONE unified show card, with ep 5 preserved as completed!
  const ep6 = upsertWatchHistoryItem(
    finished5.items,
    {
      title: 'Финес и Ферб',
      platform: 'rutube',
      seriesUrl,
      totalEpisodes: 157,
      activeUrl: ep6Url,
      activeEpisodeNumber: 6,
      activeEpisodeTitle: 'Зимний пляж',
      watchedSeconds: 120,
      durationSeconds: 1300,
    },
    '2026-11-30T10:25:00.000Z',
  );

  assert.equal(ep6.items.length, 1);
  assert.equal(ep6.item.activeEpisodeNumber, 6);
  assert.equal(ep6.item.watchedSeconds, 120);
  const savedEp5 = getSavedEpisodeProgress(ep6.item, ep5Url, 5);
  assert.ok(savedEp5);
  assert.equal(savedEp5.completed, true);
  assert.equal(savedEp5.watchedSeconds, 1250);
  const savedEp6 = getSavedEpisodeProgress(ep6.item, ep6Url, 6);
  assert.ok(savedEp6);
  assert.equal(savedEp6.watchedSeconds, 120);
});

test('upsertWatchHistoryItem handles standalone movies and keeps most recently watched first', () => {
  const show = upsertWatchHistoryItem(
    [],
    {
      title: 'Финес и Ферб',
      platform: 'rutube',
      seriesUrl: 'https://rutube.ru/plst/777/',
      totalEpisodes: 157,
      activeUrl: 'https://rutube.ru/video/11111111111111111111111111111111/',
      activeEpisodeNumber: 5,
      watchedSeconds: 300,
      durationSeconds: 1300,
    },
    '2026-11-30T10:00:00.000Z',
  );

  const movie = upsertWatchHistoryItem(
    show.items,
    {
      title: 'Интерстеллар (2014)',
      platform: 'vk',
      channel: 'КиноHD',
      activeUrl: 'https://vkvideo.ru/video-100_200',
      watchedSeconds: 2535,
      durationSeconds: 10140,
    },
    '2026-11-30T11:00:00.000Z',
  );

  assert.equal(movie.items.length, 2);
  assert.equal(movie.items[0].title, 'Интерстеллар (2014)');
  assert.equal(movie.items[0].kind, 'movie');
  assert.equal(movie.items[1].title, 'Финес и Ферб');

  const afterDelete = removeWatchHistoryItem(movie.items, movie.item.id);
  assert.equal(afterDelete.length, 1);
  assert.equal(afterDelete[0].title, 'Финес и Ферб');
});

test('findEpisodeNeighbors finds previous and next episodes by URL or episode number', () => {
  const episodes: EpisodeItem[] = [
    {
      number: 4,
      title: 'Серия 4',
      duration: '21:40',
      durationSeconds: 1300,
      downloadUrl: 'https://rutube.ru/video/ep4/',
      sourceUrl: 'https://rutube.ru/video/ep4/',
      downloadable: true,
    },
    {
      number: 5,
      title: 'Серия 5',
      duration: '21:42',
      durationSeconds: 1302,
      downloadUrl: 'https://rutube.ru/video/ep5/',
      sourceUrl: 'https://rutube.ru/video/ep5/',
      downloadable: true,
    },
    {
      number: 6,
      title: 'Серия 6',
      duration: '21:30',
      durationSeconds: 1290,
      downloadUrl: 'https://rutube.ru/video/ep6/',
      sourceUrl: 'https://rutube.ru/video/ep6/',
      downloadable: true,
    },
  ];

  const mid = findEpisodeNeighbors(episodes, 5, 'https://rutube.ru/video/ep5');
  assert.equal(mid.currentIndex, 1);
  assert.equal(mid.prev?.number, 4);
  assert.equal(mid.current?.number, 5);
  assert.equal(mid.next?.number, 6);

  const first = findEpisodeNeighbors(episodes, 4);
  assert.equal(first.prev, null);
  assert.equal(first.next?.number, 5);

  const last = findEpisodeNeighbors(episodes, 6);
  assert.equal(last.prev?.number, 5);
  assert.equal(last.next, null);
});

test('progress formatting and episode title parsing handle edge cases cleanly', () => {
  assert.equal(extractEpisodeNumberFromTitle('Финес и Ферб. 1 сезон. 5 серия'), 5);
  assert.equal(extractEpisodeNumberFromTitle('Шерлок S01E03'), 3);
  assert.equal(extractEpisodeNumberFromTitle('Финес и Ферб 1 сезон Все серии 1-26'), undefined);
  assert.equal(detectWatchItemKind({ title: 'Интерстеллар (2014)' }), 'movie');
  assert.equal(detectWatchItemKind({ title: 'Шерлок 1 сезон 2 серия' }), 'series');

  assert.equal(computeWatchPercent(510, 1302), 39);
  assert.equal(isWatchCompleted(1210, 1302), true);
  assert.equal(isWatchCompleted(510, 1302), false);
  assert.equal(formatWatchPosition(510, 1302), '8:30 / 21:42');
  assert.equal(formatWatchPosition(0, 122), '0:00 / 2:02');
  assert.equal(formatRemainingWatchLabel(510, 1302), 'Осталось 13 мин');
  assert.equal(formatRemainingWatchLabel(1250, 1302), 'Просмотрено');
  assert.equal(
    normalizeWatchUrlKey('https://www.Rutube.ru/plst/12345/#top'),
    'rutube.ru/plst/12345',
  );
  const generatedId = buildWatchHistoryId({ activeUrl: 'https://rutube.ru/video/abc123/' });
  assert.match(generatedId, /^wh_[a-f0-9]{12,32}$/i);
  const emptyList: WatchHistoryItem[] = [];
  assert.equal(removeWatchHistoryItem(emptyList, 'wh_missing').length, 0);
});

test('upsertWatchHistoryItem protects saved progress from pre-resume 1..4s overwrites unless allowReset is true', () => {
  const activeUrl = 'https://vkvideo.ru/video-100_200';
  const saved = upsertWatchHistoryItem(
    [],
    {
      title: 'Интерстеллар (2014)',
      platform: 'vk',
      activeUrl,
      watchedSeconds: 2535,
      durationSeconds: 10140,
    },
    '2026-12-12T10:00:00.000Z',
  );
  assert.equal(saved.item.watchedSeconds, 2535);

  // Accidental pre-resume event at 2s must NOT overwrite 2535s
  const preResumeNoise = upsertWatchHistoryItem(
    saved.items,
    {
      title: 'Интерстеллар (2014)',
      platform: 'vk',
      activeUrl,
      watchedSeconds: 2,
      durationSeconds: 10140,
    },
    '2026-12-12T10:01:00.000Z',
  );
  assert.equal(preResumeNoise.item.watchedSeconds, 2535);

  // Explicit user "Restart from 0:00" with allowReset: true MUST reset to 0
  const explicitReset = upsertWatchHistoryItem(
    preResumeNoise.items,
    {
      title: 'Интерстеллар (2014)',
      platform: 'vk',
      activeUrl,
      watchedSeconds: 0,
      durationSeconds: 10140,
      allowReset: true,
    },
    '2026-12-12T10:02:00.000Z',
  );
  assert.equal(explicitReset.item.watchedSeconds, 0);
});

test('reconcileWatchHistoryWithLocalBackup adopts newer local progress when server lags behind', () => {
  const activeUrl = 'https://vkvideo.ru/video-999_888';
  const initial = upsertWatchHistoryItem(
    [],
    {
      title: 'Начало (2010)',
      platform: 'vk',
      activeUrl,
      watchedSeconds: 420,
      durationSeconds: 8880,
    },
    '2026-12-12T10:00:00.000Z',
  );

  const reconciled = reconcileWatchHistoryWithLocalBackup(initial.items, {
    [initial.item.id]: {
      id: initial.item.id,
      activeUrl,
      watchedSeconds: 1845,
      durationSeconds: 8880,
      updatedAt: '2026-12-12T10:05:00.000Z',
    },
  });

  assert.equal(reconciled[0].watchedSeconds, 1845);
  assert.equal(reconciled[0].updatedAt, '2026-12-12T10:05:00.000Z');

  // Older local backup must NOT downgrade newer server progress
  const staleBackup = reconcileWatchHistoryWithLocalBackup(reconciled, {
    [initial.item.id]: {
      id: initial.item.id,
      activeUrl,
      watchedSeconds: 600,
      durationSeconds: 8880,
      updatedAt: '2026-12-12T10:01:00.000Z',
    },
  });
  assert.equal(staleBackup[0].watchedSeconds, 1845);
});
