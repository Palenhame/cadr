import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompactSearchPrompt,
  buildSearchCacheKey,
  detectPlatform,
  estimateVideoSizeBytes,
  extractAnilibriaSlug,
  extractAnime365Id,
  extractAnimeVostId,
  extractArchiveOrgId,
  extractDailymotionId,
  extractPeerTubeInfo,
  extractRutubeId,
  extractShikimoriId,
  extractVkVideoIds,
  extractYouTubeId,
  extractYummyAnimeSlug,
  formatBytes,
  formatDuration,
  formatEstimatedSize,
  interleaveByPlatform,
  isSafeHttpUrl,
  MAX_TOTAL_MEDIA_BYTES,
  mergeAndRankVideoResults,
  parseDurationLabelToSeconds,
  platformLabel,
} from './videoUtils.ts';
import type { VideoSearchResult } from './types.ts';

test('detectPlatform recognizes VK Video, Rutube, AniLibria, AnimeGO, Anime365, PeerTube, Mail.ru, and web URLs', () => {
  assert.equal(detectPlatform('https://vkvideo.ru/video-123456_789012'), 'vk');
  assert.equal(detectPlatform('https://vk.com/video-22075405_456241234'), 'vk');
  assert.equal(
    detectPlatform('https://rutube.ru/video/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/'),
    'rutube',
  );
  assert.equal(
    detectPlatform('https://anilibria.top/anime/releases/release/naruto-shippuuden'),
    'anilibria',
  );
  assert.equal(
    detectPlatform('https://aniliberty.top/anime/releases/release/bleach'),
    'anilibria',
  );
  assert.equal(detectPlatform('https://animego.org/anime/naruto-102'), 'animego');
  assert.equal(detectPlatform('https://animego.me/anime/bleach-20'), 'animego');
  assert.equal(detectPlatform('https://smotret-anime.com/catalog/cyberpunk-24515'), 'anime365');
  assert.equal(detectPlatform('https://yummy-anime.ru/catalog/item/naruto-tv-1'), 'anime');
  assert.equal(detectPlatform('https://jut.su/naruto/'), 'anime');
  assert.equal(detectPlatform('https://animevost.org/release/3093'), 'animevost');
  assert.equal(detectPlatform('https://www.dailymotion.com/video/x8abcde'), 'dailymotion');
  assert.equal(detectPlatform('https://peertube.tv/w/abc123XYZ'), 'peertube');
  assert.equal(detectPlatform('https://my.mail.ru/mail/user/video/1/2.html'), 'mailru');
  assert.equal(detectPlatform('https://archive.org/details/shrek_demo'), 'archive');
  assert.equal(detectPlatform('https://vimeo.com/123456'), 'web');
});

test('extractAnimeVostId, extractAnime365Id, extractPeerTubeInfo, extractYummyAnimeSlug, extractShikimoriId, extractDailymotionId, extractArchiveOrgId parse IDs cleanly', () => {
  assert.equal(extractAnimeVostId('https://animevost.org/release/3093?episode=2'), '3093');
  assert.equal(extractAnime365Id('https://smotret-anime.com/catalog/cyberpunk-edgerunners-24515'), '24515');
  assert.deepEqual(extractPeerTubeInfo('https://peertube.tv/w/abc123XYZ'), {
    origin: 'https://peertube.tv',
    uuid: 'abc123XYZ',
  });
  assert.equal(
    extractYummyAnimeSlug('https://yummy-anime.ru/catalog/item/kiberpank-begushchie-po-kraiu?episode=1'),
    'kiberpank-begushchie-po-kraiu',
  );
  assert.equal(extractShikimoriId('https://shikimori.one/animes/54492-kusuriya-no-hitorigoto'), '54492');
  assert.equal(extractDailymotionId('https://www.dailymotion.com/video/x8abcde'), 'x8abcde');
  assert.equal(extractDailymotionId('https://dai.ly/x9xyz12'), 'x9xyz12');
  assert.equal(extractArchiveOrgId('https://archive.org/details/classic_cartoon_1990'), 'classic_cartoon_1990');
});

test('extractAnilibriaSlug parses release alias from AniLibria and AniLiberty URLs', () => {
  assert.equal(
    extractAnilibriaSlug('https://anilibria.top/anime/releases/release/naruto-shippuuden'),
    'naruto-shippuuden',
  );
  assert.equal(
    extractAnilibriaSlug('https://aniliberty.top/release/attack-on-titan.html'),
    'attack-on-titan',
  );
  assert.equal(extractAnilibriaSlug('https://rutube.ru/video/123'), null);
});

test('extractRutubeId extracts 32-char hex ID from standard, shorts, and embed URLs', () => {
  const id = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  assert.equal(extractRutubeId(`https://rutube.ru/video/${id}/`), id);
  assert.equal(extractRutubeId(`https://rutube.ru/shorts/${id}/`), id);
  assert.equal(extractRutubeId(`https://rutube.ru/play/embed/${id}`), id);
  assert.equal(extractRutubeId('https://rutube.ru/channel/123/'), null);
});

test('extractVkVideoIds extracts owner and video IDs across VK URL formats', () => {
  assert.deepEqual(extractVkVideoIds('https://vkvideo.ru/video-22075405_456241234'), {
    oid: '-22075405',
    id: '456241234',
  });
  assert.deepEqual(extractVkVideoIds('https://vk.com/clip-100_999'), {
    oid: '-100',
    id: '999',
  });
  assert.deepEqual(extractVkVideoIds('https://vk.com/video_ext.php?oid=-555&id=777'), {
    oid: '-555',
    id: '777',
  });
  assert.equal(extractVkVideoIds('https://rutube.ru/video/abc'), null);
});

test('buildSearchCacheKey normalizes whitespace and letter casing for 0-token cache hits', () => {
  const a = buildSearchCacheKey('  Обзор   Космоса  ', 'priority', 'ultra');
  const b = buildSearchCacheKey('обзор космоса', 'priority', 'ultra');
  assert.equal(a, b);
  assert.notEqual(a, buildSearchCacheKey('обзор космоса', 'anime', 'ultra'));
});

test('buildCompactSearchPrompt stays concise and prioritizes VK, Rutube, AniLibria, and AnimeGO', () => {
  const prompt = buildCompactSearchPrompt('наруто', 'priority');
  assert.ok(prompt.length < 280, `Expected compact prompt, got ${prompt.length} chars`);
  assert.ok(prompt.includes('vkvideo.ru'));
  assert.ok(prompt.includes('rutube.ru'));
  assert.ok(prompt.includes('anilibria.top'));
  assert.ok(prompt.includes('animego.org'));
});

test('mergeAndRankVideoResults prioritizes VK, Rutube, AniLibria, and AnimeGO ahead of generic web links', () => {
  const raw = [
    'Общий ролик | https://vimeo.com/999888 | Studio | 05:10',
    'Аниме на AnimeGO | https://animego.org/anime/naruto-102 | AnimeGO | 23:40',
    'Релиз AniLibria | https://anilibria.top/anime/releases/release/naruto | AniLibria | 24:00',
    'Интервью на Rutube | https://rutube.ru/video/a1b2c3d4e5f60718293a4b5c6d7e8f90/ | Канал А | 12:40',
    'Выпуск в VK Видео | https://vkvideo.ru/video-12345_67890 | Канал Б | 24:15',
  ].join('\n');

  const ranked = mergeAndRankVideoResults(raw, [], 'priority');
  assert.equal(ranked.length, 5);
  assert.equal(ranked[0].platform, 'vk');
  assert.equal(ranked[1].platform, 'rutube');
  assert.equal(ranked[2].platform, 'anilibria');
  assert.equal(ranked[3].platform, 'animego');
  assert.equal(ranked[4].platform, 'web');
  assert.equal(ranked[0].duration, '24:15');
});

test('mergeAndRankVideoResults filters strictly for anime scope', () => {
  const raw = [
    'Rutube видео | https://rutube.ru/video/a1b2c3d4e5f60718293a4b5c6d7e8f90/ | Канал | 03:20',
    'AniLibria | https://anilibria.top/anime/releases/release/bleach | AniLibria | 24:00',
    'AnimeGO | https://animego.org/anime/bleach-20 | AnimeGO | 24:00',
    'VK видео | https://vkvideo.ru/video-12345_67890 | Канал | 04:00',
  ].join('\n');

  const onlyAnime = mergeAndRankVideoResults(raw, [], 'anime');
  assert.equal(onlyAnime.length, 2);
  assert.equal(onlyAnime[0].platform, 'anilibria');
  assert.equal(onlyAnime[1].platform, 'animego');
});

test('interleaveByPlatform mixes results evenly across parallel sources', () => {
  const make = (id: string, platform: VideoSearchResult['platform']): VideoSearchResult => ({
    id,
    title: id,
    url: `https://example.com/${id}`,
    platform,
    channel: platform,
    duration: '10:00',
    downloadableHint: 'extractor',
  });
  const mixed = interleaveByPlatform([
    [make('vk1', 'vk'), make('vk2', 'vk')],
    [make('rt1', 'rutube'), make('rt2', 'rutube')],
    [make('al1', 'anilibria')],
  ]);
  assert.deepEqual(
    mixed.map((m) => m.id),
    ['vk1', 'rt1', 'al1', 'vk2', 'rt2'],
  );
});

test('isSafeHttpUrl rejects javascript and data schemes', () => {
  assert.equal(isSafeHttpUrl('https://rutube.ru/video/123'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
});

test('formatDuration and formatBytes format numbers cleanly', () => {
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatDuration(0), '—');
  assert.equal(formatBytes(512), '512 Б');
  assert.equal(formatBytes(1024 * 1024 * 12.5), '12.5 МБ');
});

test('detectPlatform and extractYouTubeId parse youtu.be, watch, shorts, and embed URLs', () => {
  assert.equal(
    detectPlatform('https://youtu.be/jjdSgIXKIf4?si=CxvtIY4nV2mf5Iup'),
    'youtube',
  );
  assert.equal(detectPlatform('https://www.youtube.com/watch?v=jjdSgIXKIf4'), 'youtube');
  assert.equal(platformLabel('youtube'), 'YouTube');
  assert.equal(
    extractYouTubeId('https://youtu.be/jjdSgIXKIf4?si=CxvtIY4nV2mf5Iup'),
    'jjdSgIXKIf4',
  );
  assert.equal(
    extractYouTubeId('https://www.youtube.com/watch?v=jjdSgIXKIf4&t=12s'),
    'jjdSgIXKIf4',
  );
  assert.equal(
    extractYouTubeId('https://youtube.com/shorts/jjdSgIXKIf4'),
    'jjdSgIXKIf4',
  );
  assert.equal(extractYouTubeId('https://rutube.ru/video/123'), null);
});

test('parseDurationLabelToSeconds and estimateVideoSizeBytes scale monotonically by quality', () => {
  assert.equal(MAX_TOTAL_MEDIA_BYTES, 20 * 1024 * 1024 * 1024);
  assert.equal(parseDurationLabelToSeconds('24:00'), 1440);
  assert.equal(parseDurationLabelToSeconds('~24:00'), 1440);
  assert.equal(parseDurationLabelToSeconds('2:00:00'), 7200);
  assert.equal(parseDurationLabelToSeconds('—'), undefined);

  const sz480 = estimateVideoSizeBytes(1440, '480p')!;
  const sz720 = estimateVideoSizeBytes(1440, '720p')!;
  const szBest = estimateVideoSizeBytes(1440, 'best')!;
  assert.ok(sz480 > 0 && sz480 < sz720 && sz720 < szBest);

  assert.match(formatEstimatedSize(1440, '24:00', '720p'), /^~\d+ МБ$/);
  assert.match(formatEstimatedSize(undefined, '2:00:00', 'best'), /^~\d+\.\d{2} ГБ$/);
  assert.equal(formatEstimatedSize(undefined, '—', '720p'), '');
});
