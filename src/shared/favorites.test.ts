import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFavoriteId,
  favoriteFromSearchResult,
  favoriteFromWatchHistory,
  isUrlFavorited,
  removeFavoriteItem,
  toggleFavoriteItem,
  upsertFavoriteItem,
} from './favorites.ts';
import type { FavoriteItem, VideoSearchResult, WatchHistoryItem } from './types.ts';

test('buildFavoriteId normalizes trailing slashes and www for deduplication', () => {
  const a = buildFavoriteId('https://www.rutube.ru/plst/330157/');
  const b = buildFavoriteId('https://rutube.ru/plst/330157');
  assert.equal(a, b);
  assert.match(a, /^fav_[a-f0-9]{16}$/);
});

test('toggleFavoriteItem adds then removes cleanly without duplicates', () => {
  const payload = {
    title: 'Финес и Ферб',
    url: 'https://rutube.ru/plst/330157/',
    platform: 'rutube' as const,
    channel: 'Плейлист Rutube',
    hasEpisodes: true,
    episodesCount: 157,
  };

  const added = toggleFavoriteItem([], payload, '2026-11-30T10:00:00.000Z');
  assert.equal(added.added, true);
  assert.equal(added.items.length, 1);
  assert.equal(isUrlFavorited(added.items, 'https://www.rutube.ru/plst/330157'), true);

  const removed = toggleFavoriteItem(
    added.items,
    { ...payload, url: 'https://www.rutube.ru/plst/330157' },
    '2026-11-30T10:05:00.000Z',
  );
  assert.equal(removed.added, false);
  assert.equal(removed.items.length, 0);
  assert.equal(isUrlFavorited(removed.items, payload.url), false);
});

test('upsertFavoriteItem preserves addedAt and updates metadata on repeat upsert', () => {
  const first = upsertFavoriteItem(
    [],
    {
      title: 'Монолог фармацевта',
      url: 'https://animevost.org/tip/tv/3000.html',
      platform: 'animevost',
      hasEpisodes: true,
      episodesCount: 12,
    },
    '2026-11-30T08:00:00.000Z',
  );

  const updated = upsertFavoriteItem(
    first.items,
    {
      title: 'Монолог фармацевта (полный сезон)',
      url: 'https://animevost.org/tip/tv/3000.html/',
      platform: 'animevost',
      hasEpisodes: true,
      episodesCount: 24,
    },
    '2026-11-30T09:00:00.000Z',
  );

  assert.equal(updated.items.length, 1);
  assert.equal(updated.item.addedAt, '2026-11-30T08:00:00.000Z');
  assert.equal(updated.item.episodesCount, 24);
  assert.equal(updated.item.title, 'Монолог фармацевта (полный сезон)');
});

test('favoriteFromSearchResult and favoriteFromWatchHistory produce matching IDs for the same series', () => {
  const sr: VideoSearchResult = {
    id: 'res_1',
    title: 'Финес и Ферб',
    url: 'https://rutube.ru/plst/330157/',
    platform: 'rutube',
    channel: 'Rutube',
    duration: '—',
    hasEpisodes: true,
    episodesCount: 157,
    downloadableHint: 'extractor',
  };
  const wh: WatchHistoryItem = {
    id: 'wh_1234567890abcdef',
    kind: 'series',
    title: 'Финес и Ферб',
    platform: 'rutube',
    channel: 'Rutube',
    seriesUrl: 'https://rutube.ru/plst/330157',
    totalEpisodes: 157,
    activeUrl: 'https://rutube.ru/video/1ef360c8f958e93715e87e28199960fc/',
    activeTitle: 'Финес и Ферб — Серия 5',
    activeEpisodeNumber: 5,
    watchedSeconds: 120,
    durationSeconds: 675,
    pinnedAt: '2026-11-30T08:00:00.000Z',
    updatedAt: '2026-11-30T08:05:00.000Z',
  };

  const p1 = favoriteFromSearchResult(sr);
  const p2 = favoriteFromWatchHistory(wh);
  assert.equal(buildFavoriteId(p1.url), buildFavoriteId(p2.url));

  const list: FavoriteItem[] = upsertFavoriteItem([], p1).items;
  assert.equal(isUrlFavorited(list, p2.url), true);
  assert.equal(removeFavoriteItem(list, list[0].id).length, 0);
});
