import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoSearchResult } from '../src/shared/types.ts';
import {
  findFreePlayableMirror,
  isPaywallOrBlockedError,
  parseMirrorSearchSpec,
  scoreMirrorCandidate,
} from './freeMirror.ts';

test('isPaywallOrBlockedError detects Rutube paywall and copyright/region blocks without matching generic timeouts', () => {
  assert.equal(
    isPaywallOrBlockedError('Смотрите по подписке RUTUBE — Оформить можно на сайте'),
    true,
  );
  assert.equal(
    isPaywallOrBlockedError('Это видео на Rutube доступно только по платной подписке'),
    true,
  );
  assert.equal(
    isPaywallOrBlockedError('Видео на Rutube недоступно по решению правообладателя'),
    true,
  );
  assert.equal(isPaywallOrBlockedError('blocking_rule_12360901'), true);
  assert.equal(isPaywallOrBlockedError('ECONNRESET socket hang up'), false);
});

test('parseMirrorSearchSpec extracts base title, subtitle alternatives, season, and episode cleanly', () => {
  const cyber = parseMirrorSearchSpec('Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия', 2823);
  assert.equal(cyber.baseTitle, 'Киберкраш: Влюбиться в твою улыбку');
  assert.equal(cyber.seasonNumber, 1);
  assert.equal(cyber.episodeNumber, 24);
  assert.ok(cyber.altTitles.includes('Влюбиться в твою улыбку'));
  assert.ok(cyber.altTitles.includes('Киберкраш'));
  assert.ok(cyber.directQueries.some((q) => q.includes('Влюбиться в твою улыбку 24 серия')));

  const mentalist = parseMirrorSearchSpec(
    'Менталист (сериал, 2008-2015) — Серия 1 (Менталист 1 сезон 1 серия «Пилот»)',
    2709,
  );
  assert.equal(mentalist.baseTitle, 'Менталист');
  assert.equal(mentalist.seasonNumber, 1);
  assert.equal(mentalist.episodeNumber, 1);
});

test('scoreMirrorCandidate ranks exact VK episode mirror first and rejects wrong episode, wrong franchise, clips, and paywalls', () => {
  const blockedUrl = 'https://rutube.ru/video/099fe6c5fb867d5c0bbb5f9f697821e4/';
  const spec = parseMirrorSearchSpec('Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия', 2823);

  const exactVkMirror: VideoSearchResult = {
    id: 'vk_mirror_ep24',
    title: 'Влюбиться 24 серия (озвучка DubLik TV) - Видео от Мир дорам',
    url: 'https://m.vkvideo.ru/video-225728793_456240071',
    platform: 'vk',
    channel: 'Мир дорам',
    duration: '44:17',
    durationSeconds: 2657,
    downloadableHint: 'extractor',
  };

  const wrongEpisode: VideoSearchResult = {
    id: 'rt_ep1',
    title: '🎬 Дорама "Киберкраш: Влюбиться в твою улыбку" / 1 серия',
    url: 'https://rutube.ru/video/ebb9968415216b660c0867d147067eb1/',
    platform: 'rutube',
    channel: 'Мастер ремонта',
    duration: '54:13',
    durationSeconds: 3253,
    downloadableHint: 'extractor',
  };

  const unrelatedAnime: VideoSearchResult = {
    id: 'vk_cyber_coil',
    title: 'Кибер-виток / Cyber Coil / Dennou Coil - 24 серия (Озвучка)',
    url: 'https://vkvideo.ru/video-38890380_163675117',
    platform: 'vk',
    channel: 'Anime Heaven',
    duration: '24:59',
    durationSeconds: 1499,
    downloadableHint: 'extractor',
  };

  const shortClip: VideoSearchResult = {
    id: 'vk_clip_50s',
    title: 'Влюбиться в твою улыбку 24 серия',
    url: 'https://vkvideo.ru/video-219257812_456248665',
    platform: 'vk',
    channel: 'Клипы',
    duration: '0:50',
    durationSeconds: 50,
    downloadableHint: 'extractor',
  };

  const paywallStart: VideoSearchResult = {
    id: 'rt_start_other',
    title: 'Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия',
    url: 'https://rutube.ru/video/11111111111111111111111111111111/',
    platform: 'rutube',
    channel: 'START',
    duration: '47:03',
    durationSeconds: 2823,
    downloadableHint: 'extractor',
  };

  assert.ok(scoreMirrorCandidate(exactVkMirror, spec, blockedUrl) >= 150);
  assert.ok(scoreMirrorCandidate(wrongEpisode, spec, blockedUrl) < 0);
  assert.ok(scoreMirrorCandidate(unrelatedAnime, spec, blockedUrl) < 0);
  assert.ok(scoreMirrorCandidate(shortClip, spec, blockedUrl) < 0);
  assert.ok(scoreMirrorCandidate(paywallStart, spec, blockedUrl) < 0);

  // Also ensure "Менталист" rejects "Менталистка"
  const mentalistSpec = parseMirrorSearchSpec('Менталист 1 сезон 1 серия', 2709);
  const mentalistka: VideoSearchResult = {
    id: 'rt_mentalistka',
    title: 'Менталистка | 1 сезон 1 серия | Новый детектив ТВ-3',
    url: 'https://rutube.ru/video/80ff8e99d1c6f02881126d6baf68e4b8/',
    platform: 'rutube',
    channel: 'Ремонтный акулант',
    duration: '52:01',
    durationSeconds: 3121,
    downloadableHint: 'extractor',
  };
  const realMentalist: VideoSearchResult = {
    id: 'vk_mentalist_1',
    title: 'Менталист 1 Сезон 1 Серия (Pilot) 1080 р/ The Mentalist',
    url: 'https://vkvideo.ru/video-240380927_456240208',
    platform: 'vk',
    channel: 'CINEMA',
    duration: '45:09',
    durationSeconds: 2709,
    downloadableHint: 'extractor',
  };
  assert.ok(scoreMirrorCandidate(mentalistka, mentalistSpec, blockedUrl) < 0);
  assert.ok(scoreMirrorCandidate(realMentalist, mentalistSpec, blockedUrl) >= 200);
});

test('findFreePlayableMirror skips short extracted clips and returns first valid full-length playable mirror', async () => {
  const ac = new AbortController();
  const resolved = await findFreePlayableMirror({
    blockedUrl: 'https://rutube.ru/video/099fe6c5fb867d5c0bbb5f9f697821e4/',
    title: 'Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия',
    durationSeconds: 2823,
    requestedQuality: 'best',
    signal: ac.signal,
    deps: {
      bypassCache: true,
      searchDirect: async () => [
        {
          id: 'vk_short_unknown_dur',
          title: 'Влюбиться в твою улыбку 24 серия',
          url: 'https://vkvideo.ru/video-1_111',
          platform: 'vk',
          channel: 'Fan',
          duration: '—',
          downloadableHint: 'extractor',
        },
      ],
      searchOpenWeb: async () => [
        {
          id: 'vk_real_ep24',
          title: 'Влюбиться 24 серия (озвучка DubLik TV) - Видео от Мир дорам',
          url: 'https://m.vkvideo.ru/video-225728793_456240071',
          platform: 'vk',
          channel: 'm.vkvideo.ru',
          duration: '—',
          downloadableHint: 'extractor',
        },
      ],
      extractStream: async (url) => {
        if (url.includes('-1_111')) {
          // Unknown duration prior to extraction, turns out to be a 45-sec clip -> must be skipped!
          return {
            streamUrl: 'https://cdn.example.com/short.mp4',
            kind: 'mp4',
            title: 'Короткий ролик',
            channel: 'Fan',
            durationSeconds: 45,
          };
        }
        return {
          streamUrl: 'https://cdn.example.com/ep24_720p.mp4',
          kind: 'mp4',
          title: 'Влюбиться 24 серия (озвучка DubLik TV)',
          channel: 'Мир дорам',
          durationSeconds: 2657,
          selectedHeight: 720,
        };
      },
    },
  });

  assert.ok(resolved);
  assert.equal(resolved.mirrorUrl, 'https://vkvideo.ru/video-225728793_456240071');
  assert.equal(resolved.mirrorPlatform, 'vk');
  assert.equal(resolved.extracted.durationSeconds, 2657);
});
