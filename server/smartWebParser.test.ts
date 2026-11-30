import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractHostnameLabel,
  extractRutubePlaylistId,
} from '../src/shared/videoUtils.ts';
import {
  inferMediaTypeFromReconFacts,
  isNonWatchInfoDomain,
  parseDuckDuckGoHtmlResults,
  parseSearxngHtmlResults,
} from './webDiscovery.ts';
import {
  decodeResponseHtml,
  parseWebPageHtml,
} from './smartWebParser.ts';

test('parseSearxngHtmlResults extracts organic links, Rutube playlists, and strips non-watch domains', () => {
  const html = `
    <article class="result result-default">
      <h3><a href="https://rutube.ru/plst/607023/">Менталист — плейлист 149 серий</a></h3>
      <p class="content">Все сезоны сериала Менталист на Rutube.</p>
    </article>
    <article class="result result-default">
      <h3><a href="https://rutube.ru/tags/video/1336889/">Тег менталист</a></h3>
      <p class="content">Служебная страница тегов.</p>
    </article>
    <article class="result result-default">
      <h3><a href="https://serial.doktorhaus.top/">Доктор Хаус смотреть онлайн</a></h3>
      <p class="content">Специализированный сайт всех сезонов сериала.</p>
    </article>
  `;

  const parsed = parseSearxngHtmlResults(html);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].url, 'https://rutube.ru/plst/607023/');
  assert.equal(parsed[1].url, 'https://serial.doktorhaus.top/');
});

test('extractRutubePlaylistId and extractHostnameLabel parse URLs accurately', () => {
  assert.equal(extractRutubePlaylistId('https://rutube.ru/plst/345272/'), '345272');
  assert.equal(extractRutubePlaylistId('https://www.rutube.ru/plst/881712?page=2'), '881712');
  assert.equal(extractRutubePlaylistId('https://rutube.ru/video/abc123/'), null);

  assert.equal(extractHostnameLabel('https://www.dh-online.ru/season-2/'), 'dh-online.ru');
  assert.equal(extractHostnameLabel('https://dokhousetv.ru/episodes'), 'dokhousetv.ru');
});

test('isNonWatchInfoDomain filters encyclopedias/shops while allowing watch sites and Rutube playlists', () => {
  assert.equal(isNonWatchInfoDomain('https://ru.wikipedia.org/wiki/Менталист'), true);
  assert.equal(isNonWatchInfoDomain('https://www.kinopoisk.ru/series/412342/'), true);
  assert.equal(isNonWatchInfoDomain('https://www.ozon.ru/product/123'), true);

  assert.equal(isNonWatchInfoDomain('https://dh-online.ru/season-1/'), false);
  assert.equal(isNonWatchInfoDomain('https://rutube.ru/plst/345272/'), false);
});

test('parseDuckDuckGoHtmlResults decodes uddg redirects and strips non-watch domains', () => {
  const sampleHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frutube.ru%2Fplst%2F345272%2F&rut=abc">Менталист 2 сезон — Rutube</a>
      <a class="result__snippet">Все 23 серии второго сезона в плейлисте.</a>
    </div>
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fru.wikipedia.org%2Fwiki%2F%D0%9C%D0%B5%D0%BD%D1%82%D0%B0%D0%BB%D0%B8%D1%81%D1%82">Менталист — Википедия</a>
    </div>
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdh-online.ru%2F">Доктор Хаус смотреть онлайн</a>
      <div class="result__snippet">Специализированный сайт всех сезонов сериала.</div>
    </div>
  `;

  const parsed = parseDuckDuckGoHtmlResults(sampleHtml);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].url, 'https://rutube.ru/plst/345272/');
  assert.match(parsed[0].snippet ?? '', /23 серии/);
  assert.equal(parsed[1].url, 'https://dh-online.ru/');
});

test('parseWebPageHtml extracts poster, embedded players, season links, and episode list from dedicated series website', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <title>Доктор Хаус 2 сезон — смотреть онлайн бесплатно в хорошем качестве HD 1080</title>
        <meta property="og:title" content="Доктор Хаус 2 сезон — смотреть онлайн бесплатно" />
        <meta property="og:image" content="/posters/house-s2.jpg" />
        <meta property="og:description" content="Все серии 2 сезона сериала Доктор Хаус в озвучке LostFilm." />
      </head>
      <body>
        <h1>Доктор Хаус 2 сезон</h1>
        <div class="video-player">
          <iframe data-src="https://rutube.ru/play/embed/abcdef1234567890abcdef1234567890"></iframe>
        </div>
        <nav class="seasons">
          <a href="/season-1/">1 сезон</a>
          <a href="/season-2/">2 сезон</a>
          <a href="/season-3/">3 сезон</a>
        </nav>
        <ul class="episodes">
          <li><a href="/season-2/episode-1.html">2 сезон 1 серия — Принятие</a></li>
          <li><a href="/season-2/episode-2.html">2 сезон 2 серия — Аутопсия</a></li>
          <li><a href="/season-2/episode-3.html">2 сезон 3 серия — Шалтай-Болтай</a></li>
        </ul>
      </body>
    </html>
  `;

  const result = parseWebPageHtml(html, 'https://dh-online.ru/season-2/', 200);
  assert.equal(result.title, 'Доктор Хаус 2 сезон');
  assert.equal(result.poster, 'https://dh-online.ru/posters/house-s2.jpg');
  assert.equal(result.hasVideoPlayer, true);
  assert.equal(result.playableEmbeds[0], 'https://rutube.ru/video/abcdef1234567890abcdef1234567890/');
  assert.equal(result.seasonLinks.length, 3);
  assert.equal(result.episodes.length, 3);
  assert.equal(result.episodes[0].season, 2);
  assert.equal(result.episodes[0].number, 1);
  assert.equal(result.episodes[0].url, 'https://dh-online.ru/season-2/episode-1.html');
  assert.ok(result.watchabilityScore >= 80);
  assert.match(result.parsedInfo ?? '', /найдено 3 сер\./i);
  assert.match(result.parsedInfo ?? '', /LostFilm/i);
  assert.match(result.parsedInfo ?? '', /1080p/i);
});

test('parseWebPageHtml extracts PlayerJS JSON playlist with direct HLS/MP4 streams and blocks unsafe javascript: URLs', () => {
  const html = `
    <html>
      <head><title>Менталист 2 сезон</title></head>
      <body>
        <a href="javascript:alert(1)">1 серия</a>
        <script>
          var player = new Playerjs({
            id: "player",
            file: [
              {"title":"1 серия","file":"[480p]https://cdn.example.com/s2e1_480.mp4,[720p]https://cdn.example.com/s2e1_720.mp4"},
              {"title":"2 серия","file":"https://cdn.example.com/s2e2/master.m3u8"}
            ]
          });
        </script>
      </body>
    </html>
  `;

  const result = parseWebPageHtml(html, 'https://mentalist-fan.ru/s2', 200);
  assert.equal(result.episodes.length, 2);
  assert.equal(result.episodes[0].directStreamUrl, 'https://cdn.example.com/s2e1_720.mp4');
  assert.equal(result.episodes[0].downloadable, true);
  assert.equal(result.episodes[1].directStreamUrl, 'https://cdn.example.com/s2e2/master.m3u8');
  assert.ok(result.directStreams.includes('https://cdn.example.com/s2e1_720.mp4'));
  assert.ok(!result.episodes.some((e) => e.url.startsWith('javascript:')));
});

test('parseWebPageHtml detects 404 pages and Cloudflare challenge pages properly', () => {
  const notFound = parseWebPageHtml('<title>404 Not Found</title>', 'https://example.com/missing', 404);
  assert.equal(notFound.isBlockedOrError, true);
  assert.ok(notFound.watchabilityScore < 0);

  const cf = parseWebPageHtml('<title>Just a moment...</title><div id="cf-browser-verification"></div>', 'https://rezka.ag/series', 403);
  assert.equal(cf.isCloudflareProtected, true);
  assert.equal(cf.isBlockedOrError, false);
});

test('decodeResponseHtml correctly decodes windows-1251 Russian pages', () => {
  // "Привет" in windows-1251 bytes: CF F0 E8 E2 E5 F2
  const win1251Bytes = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  const decoded = decodeResponseHtml(win1251Bytes, 'text/html; charset=windows-1251');
  assert.equal(decoded, 'Привет');
});

test('inferMediaTypeFromReconFacts classifies series, anime, cartoon, and movie accurately from search snippets', () => {
  assert.equal(
    inferMediaTypeFromReconFacts([
      {
        source: 'ru.wikipedia.org',
        title: 'Менталист (телесериал) — Википедия',
        snippet: '«Менталист» — американский телевизионный сериал (2008—2015), 7 сезонов, 151 эпизод.',
      },
      {
        source: 'kinopoisk.ru',
        title: 'Менталист (сериал 2008 – 2015) — Кинопоиск',
        snippet: 'Детективный сериал с Саймоном Бейкером.',
      },
    ]),
    'series',
  );

  assert.equal(
    inferMediaTypeFromReconFacts([
      {
        source: 'shikimori.one',
        title: 'Монолог фармацевта — аниме-сериал',
        snippet: 'Японское аниме и манга, 24 эпизода.',
      },
    ]),
    'anime',
  );

  assert.equal(
    inferMediaTypeFromReconFacts([
      {
        source: 'ru.wikipedia.org',
        title: 'Глубоководный горизонт (фильм) — Википедия',
        snippet: 'Американский художественный фильм-катастрофа 2016 года.',
      },
    ]),
    'movie',
  );
});

test('smartWebParser rejects audio themes/previews, detects Russian bot-checks, parses /episode-2-18, and blocks Shikimori', () => {
  assert.equal(isNonWatchInfoDomain('https://shikimori.one/animes/54492'), true);

  const botCheck = parseWebPageHtml(
    '<html><head><title>Проверяем, что вы не бот!</title></head><body>Подтвердите, что вы не робот</body></html>',
    'https://blocked.example/video',
    200,
  );
  assert.equal(botCheck.isBlockedOrError, true);

  const guideHtml = `
    <html>
      <head><title>Менталист 2 сезон — гид по сериям</title></head>
      <body>
        <audio src="https://mentalistserial.ru/audio/main-theme.mp4"></audio>
        <video src="https://cdn.example/VideoPreview.mp4"></video>
        <a href="/season-2/episode-2-18">Менталист 2 сезон 18 серия</a>
        <a href="/season-2/episode-2-18#comment">Незнаю, как кому, но серия отличная</a>
      </body>
    </html>
  `;
  const parsed = parseWebPageHtml(guideHtml, 'https://mentalistserial.ru/season-2', 200);
  assert.equal(parsed.directStreams.length, 0);
  assert.equal(parsed.episodes.length, 1);
  assert.equal(parsed.episodes[0].season, 2);
  assert.equal(parsed.episodes[0].number, 18);
});
