import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractDatavexEmbedUrl,
  isDatavexEmbedUrl,
  isKinovibeUrl,
  parseDatavexPlayerHtml,
  parseKinogoSearchHtml,
  parseKinovibeSearchHtml,
  parsePlayerJsConfig,
  parsePlayerJsMediaFile,
  pickEpisodeFromPlayerJsPlaylist,
  scoreCatalogHit,
} from './catalogMirrors.ts';
import { findFreePlayableMirror, parseMirrorSearchSpec } from './freeMirror.ts';

test('parseKinogoSearchHtml extracts film links and strips HTML tags cleanly', () => {
  const html = `
    <div class="shortstory__title">
      <h2><a href="https://kinogo.ec/57799--kiberkrash-vljubitsja-v-tvoju-ulybku.html">Киберкраш: Влюбиться в твою улыбку (1 сезон)</a></h2>
    </div>
    <div class="shortstory__title">
      <h2><a href="https://kinogo.ec/82385--slovo-pacana.html">Слово пацана. Кровь на асфальте (1 сезон)</a></h2>
    </div>
  `;
  const hits = parseKinogoSearchHtml(html, 'https://kinogo.ec');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].url, 'https://kinogo.ec/57799--kiberkrash-vljubitsja-v-tvoju-ulybku.html');
  assert.equal(hits[0].title, 'Киберкраш: Влюбиться в твою улыбку (1 сезон)');
  assert.equal(hits[0].source, 'kinogo');
});

test('parseKinovibeSearchHtml extracts search cards with titles', () => {
  const html = `
    <a class="sres-wrap clearfix" href="https://kinovibe.cc/18464-vlyubitsya-v-tvoyu-ulybku-1-sezon-2021.html">
      <div class="sres-text"><h2>Влюбиться в твою улыбку 1 Сезон (2021)</h2></div>
    </a>
    <a class="sres-wrap clearfix" href="https://kinovibe.cc/11966-vampiry-sredney-polosy-1-sezon-2021-tv.html">
      <div class="sres-text"><h2>Вампиры средней полосы 1 Сезон (2021)</h2></div>
    </a>
  `;
  const hits = parseKinovibeSearchHtml(html);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, 'Влюбиться в твою улыбку 1 Сезон (2021)');
  assert.equal(hits[1].url, 'https://kinovibe.cc/11966-vampiry-sredney-polosy-1-sezon-2021-tv.html');
});

test('scoreCatalogHit strictly matches exact titles and seasons while rejecting lookalikes and wrong seasons', () => {
  const cyberSpec = parseMirrorSearchSpec('Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия', 2823);
  assert.ok(scoreCatalogHit('Киберкраш: Влюбиться в твою улыбку (1 сезон)', cyberSpec) >= 180);
  assert.ok(scoreCatalogHit('Влюбиться в твою улыбку 1 Сезон (2021)', cyberSpec) >= 180);
  assert.ok(scoreCatalogHit('Кибер-виток (1 сезон)', cyberSpec) < 0);
  assert.ok(scoreCatalogHit('Влюбиться в твою улыбку. Фильм о фильме (2021)', cyberSpec) < 0);

  const mentalistSpec = parseMirrorSearchSpec('Менталист 1 сезон 1 серия', 2700);
  assert.ok(scoreCatalogHit('Менталист (1 сезон)', mentalistSpec) >= 150);
  assert.ok(scoreCatalogHit('Менталистка (1 сезон)', mentalistSpec) < 0);

  const vampSpec = parseMirrorSearchSpec('Вампиры средней полосы, 2 сезон, 3 серия', 3000);
  const s2Score = scoreCatalogHit('Вампиры средней полосы 2 Сезон (2022)', vampSpec);
  const s1Score = scoreCatalogHit('Вампиры средней полосы 1 Сезон (2021)', vampSpec);
  assert.ok(s2Score > s1Score + 100);
});

test('extractDatavexEmbedUrl and parseDatavexPlayerHtml resolve exact series episodes and movies', () => {
  const pageHtml = `<iframe src="https://api.datavex.ws/embed/movie/53110" allowfullscreen></iframe>`;
  assert.equal(extractDatavexEmbedUrl(pageHtml), 'https://api.datavex.ws/embed/movie/53110');
  assert.equal(isDatavexEmbedUrl('https://api.datavex.ws/embed/movie/53110#season=1&episode=24'), true);
  assert.equal(isKinovibeUrl('https://kinovibe.cc/18464-test.html#episode=24'), true);

  const seriesPlayerHtml = `
    <script>
      makePlayer({
        poster: "https://img.example.com/poster.jpg",
        playlist: {
          seasons: [
            {
              "season": 1,
              "blocked": false,
              "episodes": [
                {"episode": "1", "hls": "https://cdn.example.com/s1e1/master.m3u8", "duration": 2900, "title": "Киберкраш - 1 серия", "audio": {"names": ["DEEP"]}},
                {"episode": "24", "hls": "https://cdn.example.com/s1e24/master.m3u8", "duration": 2823, "title": "Киберкраш - 24 серия", "audio": {"names": ["DEEP", "Original"]}}
              ]
            }
          ]
        }
      });
    </script>
  `;
  const ep24 = parseDatavexPlayerHtml(seriesPlayerHtml, 1, 24);
  assert.ok(ep24);
  assert.equal(ep24.hlsUrl, 'https://cdn.example.com/s1e24/master.m3u8');
  assert.equal(ep24.durationSeconds, 2823);
  assert.equal(ep24.episode, 24);
  assert.deepEqual(ep24.audioNames, ['DEEP', 'Original']);

  // Missing episode should return null instead of returning episode 1
  assert.equal(parseDatavexPlayerHtml(seriesPlayerHtml, 1, 99), null);

  const moviePlayerHtml = `
    <script>
      makePlayer({
        title: "Шрек",
        poster: "https://img.example.com/shrek.jpg",
        source: {
          hls: "https://cdn.example.com/shrek/master.m3u8",
          audio: {"names": ["Рус. Дублированный"]}
        }
      });
    </script>
  `;
  const movie = parseDatavexPlayerHtml(moviePlayerHtml, null, null);
  assert.ok(movie);
  assert.equal(movie.hlsUrl, 'https://cdn.example.com/shrek/master.m3u8');
  assert.equal(movie.title, 'Шрек');
});

test('parsePlayerJsConfig, pickEpisodeFromPlayerJsPlaylist, and parsePlayerJsMediaFile handle Kinovibe playlists and multi-quality URLs', () => {
  const html = `<script>Playerjs({id:"playerjshd", file:"https://kinovibe.cc/player/playlist.php?file=FallingSmile&old=1&ext=.txt", "qualities":"480,720"});</script>`;
  const cfg = parsePlayerJsConfig(html);
  assert.equal(cfg?.file, 'https://kinovibe.cc/player/playlist.php?file=FallingSmile&old=1&ext=.txt');

  const playlistJson = {
    playlist: [
      { comment: '1 Серия<br>Unicorn', file: 'https://cdn.example.com/s01e01.mp4' },
      {
        comment: '24 Серия<br>Unicorn',
        file: '[480p]https://cdn.example.com/s01e24_480.mp4,[720p]https://cdn.example.com/s01e24_720.mp4',
      },
    ],
  };
  const picked = pickEpisodeFromPlayerJsPlaylist(playlistJson, 1, 24);
  assert.ok(picked);
  assert.ok(picked.file.includes('s01e24_720.mp4'));

  const bestMedia = parsePlayerJsMediaFile(picked.file, 'best');
  assert.equal(bestMedia?.streamUrl, 'https://cdn.example.com/s01e24_720.mp4');
  assert.equal(bestMedia?.selectedHeight, 720);
  assert.equal(bestMedia?.variants.length, 2);

  const cap480 = parsePlayerJsMediaFile(picked.file, '480p');
  assert.equal(cap480?.streamUrl, 'https://cdn.example.com/s01e24_480.mp4');
  assert.equal(cap480?.selectedHeight, 480);
});

test('findFreePlayableMirror returns verified catalog mirror ahead of fuzzy results', async () => {
  const ac = new AbortController();
  const resolved = await findFreePlayableMirror({
    blockedUrl: 'https://rutube.ru/video/099fe6c5fb867d5c0bbb5f9f697821e4/',
    title: 'Киберкраш: Влюбиться в твою улыбку, 1 сезон, 24 серия',
    durationSeconds: 2823,
    requestedQuality: 'best',
    signal: ac.signal,
    deps: {
      bypassCache: true,
      searchDirect: async () => [],
      searchOpenWeb: async () => [],
      searchCatalogMirrors: async () => ({
        mirrorUrl: 'https://api.datavex.ws/embed/movie/53110#season=1&episode=24',
        mirrorTitle: 'Киберкраш: Влюбиться в твою улыбку (1 сезон) - 24 серия',
        mirrorChannel: 'Озвучка: DEEP',
        fallbackEmbedUrl: 'https://api.datavex.ws/embed/movie/53110?season=1&episode=24',
        extracted: {
          streamUrl: 'https://cdn.example.com/master.m3u8',
          kind: 'hls',
          title: 'Киберкраш: Влюбиться в твою улыбку (1 сезон) - 24 серия',
          channel: 'Озвучка: DEEP',
          durationSeconds: 2823,
          selectedHeight: 540,
          referer: 'https://api.datavex.ws/',
        },
      }),
      extractStream: async () => {
        throw new Error('should not be called when catalog mirror already extracted');
      },
    },
  });

  assert.ok(resolved);
  assert.equal(resolved.mirrorUrl, 'https://api.datavex.ws/embed/movie/53110#season=1&episode=24');
  assert.equal(resolved.extracted.streamUrl, 'https://cdn.example.com/master.m3u8');
  assert.equal(resolved.fallbackEmbedUrl, 'https://api.datavex.ws/embed/movie/53110?season=1&episode=24');
});
