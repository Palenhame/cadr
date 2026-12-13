import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractAnimeSearchCandidates,
  extractEpisodeNumberForSkip,
  parseAniSkipResults,
  pickBestShikimoriAnimeId,
} from './skipTimes.ts';

test('extractAnimeSearchCandidates prioritizes Latin/Romaji title from slash-delimited AnimeVost titles', () => {
  const candidates = extractAnimeSearchCandidates(
    'Вперед! Няруко-сан — Серия 7',
    'Вперед! Няруко-сан / Haiyore! Nyaruko-san [1-12 из 12]',
  );
  assert.equal(candidates[0], 'Haiyore! Nyaruko-san');
  assert.ok(candidates.includes('Вперед! Няруко-сан'));
});

test('extractEpisodeNumberForSkip reads episode query param and Russian title suffix', () => {
  assert.equal(
    extractEpisodeNumberForSkip('https://animevost.org/release/92?episode=7', 'Вперед! Няруко-сан'),
    7,
  );
  assert.equal(
    extractEpisodeNumberForSkip('https://vkvideo.ru/video-1_2', 'Вперед! Няруко-сан — Серия 12'),
    12,
  );
  assert.equal(
    extractEpisodeNumberForSkip('https://vkvideo.ru/video-1_2', 'Вперёд (2020) Мультфильм'),
    null,
  );
});

test('pickBestShikimoriAnimeId prefers exact TV series match over specials/OVAs', () => {
  const id = pickBestShikimoriAnimeId(
    [
      { id: 10477, name: 'Haiyoru! Nyaruani: Remember My Love(craft-sensei) Special', kind: 'special' },
      { id: 11785, name: 'Haiyore! Nyaruko-san', russian: 'Ползучий хаос! Няруко-сан', kind: 'tv' },
      { id: 15699, name: 'Haiyore! Nyaruko-san W', russian: 'Ползучий хаос! Няруко-сан W', kind: 'tv' },
    ],
    'Haiyore! Nyaruko-san',
  );
  assert.equal(id, 11785);
});

test('parseAniSkipResults selects op/ed intervals closest to episode duration', () => {
  const parsed = parseAniSkipResults(
    [
      { skipType: 'op', interval: { startTime: 80.485, endTime: 170.485 }, episodeLength: 1434.5 },
      { skipType: 'ed', interval: { startTime: 1320.2, endTime: 1410.1 }, episodeLength: 1434.5 },
    ],
    1455,
  );
  assert.deepEqual(parsed, {
    opening: { start: 80, end: 171 },
    ending: { start: 1320, end: 1411 },
  });
});
