import {
  extractDailymotionId,
  extractHostnameLabel,
  extractRutubeId,
  extractRutubePlaylistId,
  extractVkVideoIds,
  isSafeHttpUrl,
} from '../src/shared/videoUtils.ts';
import { safeFetch } from './security.ts';

export interface ParsedWebEpisode {
  season?: number;
  number: number;
  title: string;
  url: string;
  directStreamUrl?: string;
  embedUrl?: string;
  downloadable: boolean;
}

export interface ParsedSeasonLink {
  season: number;
  title: string;
  url: string;
}

export interface SmartParsedPage {
  url: string;
  hostname: string;
  statusCode?: number;
  title: string;
  poster?: string;
  description?: string;
  directStreams: string[];
  playableEmbeds: string[];
  rutubePlaylists: string[];
  playerIframes: string[];
  hasVideoPlayer: boolean;
  playerSummary?: string;
  episodes: ParsedWebEpisode[];
  seasonLinks: ParsedSeasonLink[];
  isBlockedOrError: boolean;
  isCloudflareProtected: boolean;
  isJsShellOrChallenge: boolean;
  watchabilityScore: number;
  parsedInfo?: string;
}

const MAX_HTML_BYTES = 350_000;

const VIDEO_PLAYER_HOSTS = [
  'kodik',
  'alloha',
  'allohacdn',
  'hdvb',
  'collaps',
  'voidboost',
  'ashdi',
  'tortuga',
  'bazon',
  'videocdn',
  'lumex',
  'kinobox',
  'cdnmovies',
  'pladform',
  'iframe.video',
  'svetacdn',
  'turbo-cdn',
  'flixcdn',
  'ustore',
  'vibix',
  'ok.ru/videoembed',
  'my.mail.ru/video/embed',
  'rutube.ru/play/embed',
  'vk.com/video_ext',
  'vkvideo.ru/video_ext',
  'dailymotion.com/embed',
  'player.',
  '/embed/',
];

const AD_OR_TRACKER_IFRAMES = [
  'google',
  'yandex',
  'doubleclick',
  'facebook',
  'twitter',
  'mc.yandex',
  'vk.com/widget',
  'disqus',
  'cackle',
  'recaptcha',
  'cloudflare',
  'challenges.',
  'ads.',
  'adfox',
  'banner',
  'analytics',
  'metrics',
];

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSeoTitle(rawTitle: string): string {
  const cleaned = decodeHtmlEntities(rawTitle)
    .replace(/\s+/g, ' ')
    .replace(
      /\s*[-–—|:]\s*(?:смотреть\s+онлайн|бесплатно|в\s+хорошем\s+качестве|hd\s*\d*|все\s+серии\s+подряд)[\s\S]*$/i,
      '',
    )
    .replace(/\s+смотреть\s+онлайн\s+бесплатно[\s\S]*$/i, '')
    .trim();
  return cleaned.length >= 2 ? cleaned.slice(0, 140) : rawTitle.trim().slice(0, 140);
}

function resolveSafeAbsoluteUrl(rawRef: string, baseUrl: string): string | null {
  let trimmed = decodeHtmlEntities(rawRef)
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('data:') || trimmed.startsWith('mailto:') || trimmed.startsWith('#')) {
    return null;
  }
  if (trimmed.startsWith('//')) {
    trimmed = `https:${trimmed}`;
  }
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    return isSafeHttpUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function extractMetaContent(html: string, names: string[]): string | undefined {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const p1 = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      'i',
    );
    const p2 = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      'i',
    );
    const match = html.match(p1)?.[1] ?? html.match(p2)?.[1];
    if (match && match.trim().length > 0) {
      return decodeHtmlEntities(match).trim();
    }
  }
  return undefined;
}

function canonicalizePlayableEmbed(rawUrl: string): string | null {
  const rtId = extractRutubeId(rawUrl);
  if (rtId) {
    return `https://rutube.ru/video/${rtId}/`;
  }
  const vk = extractVkVideoIds(rawUrl);
  if (vk) {
    return `https://vkvideo.ru/video${vk.oid}_${vk.id}`;
  }
  const dmId = extractDailymotionId(rawUrl);
  if (dmId) {
    return `https://www.dailymotion.com/video/${dmId}`;
  }
  return null;
}

function isLikelyPosterImage(url: string): boolean {
  const lower = url.toLowerCase();
  if (
    lower.includes('favicon') ||
    lower.includes('logo') ||
    lower.includes('sprite') ||
    lower.includes('counter') ||
    lower.includes('pixel') ||
    lower.includes('1x1') ||
    lower.includes('avatar') ||
    lower.endsWith('.svg') ||
    lower.endsWith('.ico')
  ) {
    return false;
  }
  return true;
}

function extractSeasonAndEpisode(
  text: string,
  urlPath: string,
): { season?: number; episode?: number } {
  const combinedText = text.replace(/\s+/g, ' ').trim();

  // Check explicit "2 сезон 5 серия" or "S02E05" in text first
  const sxeText = combinedText.match(/s(\d{1,2})\s*[ex]\s*(\d{1,3})/i);
  if (sxeText) {
    return { season: Number(sxeText[1]), episode: Number(sxeText[2]) };
  }

  const ruBoth = combinedText.match(
    /(\d{1,2})\s*сезон\b[\s\S]{0,24}?(\d{1,3})\s*(?:серия|серии|эпизод|выпуск)/i,
  );
  if (ruBoth) {
    return { season: Number(ruBoth[1]), episode: Number(ruBoth[2]) };
  }

  const ruEpOnly =
    combinedText.match(/\b(\d{1,3})\s*(?:серия|серии|сер\.|эпизод|выпуск)\b/i) ??
    combinedText.match(/\b(?:серия|эпизод|выпуск|episode|ep\.?)\s*#?(\d{1,3})\b/i);
  const seasonFromText =
    combinedText.match(/\b(\d{1,2})\s*сезон\b/i) ??
    combinedText.match(/\b(?:сезон|season)\s*(\d{1,2})\b/i);

  if (ruEpOnly) {
    return {
      season: seasonFromText ? Number(seasonFromText[1]) : undefined,
      episode: Number(ruEpOnly[1]),
    };
  }

  // Fallback: inspect URL path (/season-2/episode-2-18, /season-2/episode-5, /2-sezon/5-seriya, /s02e05, /seriya-12)
  const pathSxe = urlPath.match(/s(\d{1,2})e(\d{1,3})/i);
  if (pathSxe) {
    return { season: Number(pathSxe[1]), episode: Number(pathSxe[2]) };
  }

  const pathPairEp = urlPath.match(/(?:episode|seriya|seria|ep)[-_](\d{1,2})[-_](\d{1,3})\b/i);
  if (pathPairEp) {
    return { season: Number(pathPairEp[1]), episode: Number(pathPairEp[2]) };
  }

  const pathSeason =
    urlPath.match(/(?:season|sezon)[-_\/]?(\d{1,2})\b/i) ??
    urlPath.match(/\b(\d{1,2})[-_]?(?:season|sezon)\b/i);
  const pathEp =
    urlPath.match(/(?:episode|seriya|seria|ep)[-_\/]?(\d{1,3})\b/i) ??
    urlPath.match(/\b(\d{1,3})[-_]?(?:episode|seriya|seria)\b/i);

  if (pathEp) {
    return {
      season: pathSeason ? Number(pathSeason[1]) : undefined,
      episode: Number(pathEp[1]),
    };
  }

  return {};
}

function extractDirectStreamUrlsFromPlayerJsValue(
  rawFileField: string,
  baseUrl: string,
): string | undefined {
  // PlayerJS supports quality tags like "[720p]https://.../720.mp4,[480p]https://.../480.mp4"
  const candidates: Array<{ quality: number; url: string }> = [];
  for (const part of rawFileField.split(/\s*,\s*|\s+or\s+/i)) {
    const trimmed = part.trim();
    const qMatch = trimmed.match(/\[(\d{3,4})p?\]/i);
    const quality = qMatch ? Number(qMatch[1]) : 720;
    const urlMatch = trimmed.match(/(https?:\/\/[^\s"'<>]+|\/\/[^\s"'<>]+)/i);
    if (!urlMatch) continue;
    const resolved = resolveSafeAbsoluteUrl(urlMatch[1], baseUrl);
    if (!resolved) continue;
    if (/\.(?:m3u8|mp4|webm)(?:\?|$)/i.test(resolved)) {
      candidates.push({ quality, url: resolved });
    }
  }
  if (candidates.length === 0) return undefined;
  // Prefer 720p or closest available
  candidates.sort((a, b) => Math.abs(a.quality - 720) - Math.abs(b.quality - 720));
  return candidates[0].url;
}

/**
 * Decodes raw HTTP response bytes using the declared charset (supporting UTF-8 and windows-1251,
 * which is still widespread on Russian dedicated series websites).
 */
export function decodeResponseHtml(buffer: Uint8Array, contentTypeHeader?: string | null): string {
  const headerLower = (contentTypeHeader || '').toLowerCase();
  let charset = 'utf-8';
  const headerMatch = headerLower.match(/charset\s*=\s*["']?([a-z0-9_-]+)/i);
  if (headerMatch?.[1]) {
    charset = headerMatch[1];
  } else {
    // Peek first 2 KB ASCII for <meta charset="...">
    const headAscii = new TextDecoder('latin1').decode(buffer.subarray(0, 2048));
    const metaMatch = headAscii.match(/charset\s*=\s*["']?([a-z0-9_-]+)/i);
    if (metaMatch?.[1]) {
      charset = metaMatch[1].toLowerCase();
    }
  }

  const normalized = charset.replace(/[^a-z0-9]/g, '');
  if (normalized === 'windows1251' || normalized === 'cp1251' || normalized === 'win1251') {
    try {
      return new TextDecoder('windows-1251').decode(buffer);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

/**
 * Pure, deterministic smart HTML parser for discovered watch websites.
 * Extracts real title, poster, embedded video streams/players (Rutube/VK/HLS/MP4/balancers),
 * season links, and episode lists without ever executing untrusted scripts.
 */
export function parseWebPageHtml(html: string, pageUrl: string, statusCode?: number): SmartParsedPage {
  const hostname = extractHostnameLabel(pageUrl);
  const sliced = html.length > MAX_HTML_BYTES ? html.slice(0, MAX_HTML_BYTES) : html;
  // Remove <script>/<style>/<noscript> strictly for safe text/heading extraction (keeps raw `sliced` for PlayerJS/JSON parsing)
  const htmlWithoutScripts = sliced
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ');

  const rawTitleTag = htmlWithoutScripts.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  const ogTitle = extractMetaContent(htmlWithoutScripts, ['og:title', 'twitter:title']);
  const h1Raw = htmlWithoutScripts.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const h1Text = h1Raw ? stripTags(h1Raw) : '';

  const lowerHead = `${rawTitleTag} ${sliced.slice(0, 6000)}`.toLowerCase();
  const isCloudflareProtected =
    statusCode === 403 ||
    statusCode === 503 ||
    lowerHead.includes('just a moment') ||
    lowerHead.includes('cf-browser-verification') ||
    lowerHead.includes('challenge-platform') ||
    lowerHead.includes('attention required! | cloudflare') ||
    lowerHead.includes('ddos-guard') ||
    lowerHead.includes('проверяем, что вы не бот') ||
    lowerHead.includes('подтвердите, что вы не робот') ||
    lowerHead.includes('verify you are human');

  const is404 =
    statusCode === 404 ||
    statusCode === 410 ||
    /\b404\b.*(?:not found|страница не найдена|ошибка)/i.test(rawTitleTag) ||
    /проверяем,\s*что\s*вы\s*не\s*бот|подтвердите,\s*что\s*вы\s*не\s*робот/i.test(rawTitleTag);

  const visibleTextLen = stripTags(htmlWithoutScripts).length;
  const isJsShellOrChallenge =
    !is404 &&
    (visibleTextLen < 120 ||
      /(?:window\.location|__NEXT_DATA__|id=["'](?:root|app|__next)["'])/i.test(sliced));

  const safeH1 =
    !isCloudflareProtected && h1Text.length >= 3 && h1Text.length <= 120 && !/[{};]/.test(h1Text)
      ? h1Text
      : '';
  const rawTitle = isCloudflareProtected
    ? hostname
    : ogTitle || safeH1 || stripTags(rawTitleTag) || hostname;
  const title = cleanSeoTitle(rawTitle);

  const description = isCloudflareProtected
    ? undefined
    : extractMetaContent(htmlWithoutScripts, ['og:description', 'description', 'twitter:description'])?.slice(0, 220);

  // 1. Poster image extraction
  let poster: string | undefined;
  const metaPoster = extractMetaContent(sliced, ['og:image', 'twitter:image', 'vk:image']);
  if (metaPoster) {
    const resolved = resolveSafeAbsoluteUrl(metaPoster, pageUrl);
    if (resolved && isLikelyPosterImage(resolved)) {
      poster = resolved;
    }
  }
  if (!poster) {
    const posterImgMatch = sliced.match(
      /<img[^>]+(?:class|id|itemprop)=["'][^"']*(?:poster|cover|thumb|image)[^"']*["'][^>]+(?:src|data-src)=["']([^"']+)["']/i,
    );
    if (posterImgMatch?.[1]) {
      const resolved = resolveSafeAbsoluteUrl(posterImgMatch[1], pageUrl);
      if (resolved && isLikelyPosterImage(resolved)) {
        poster = resolved;
      }
    }
  }

  // 2. Direct video streams (.m3u8 / .mp4 / .webm), excluding audio themes/previews/promos
  const NON_VIDEO_STREAM_RE =
    /(?:\/audio\/|main[-_]?theme|soundtrack|videopreview|\/preview[-_./]|trailer|teaser|\/intro[-_./]|\/promo[-_./]|banner|\/logo[-_./]|background)/i;
  const directStreamsSet = new Set<string>();
  const addDirectStream = (raw: string) => {
    const resolved = resolveSafeAbsoluteUrl(raw, pageUrl);
    if (!resolved) return;
    if (NON_VIDEO_STREAM_RE.test(resolved)) return;
    if (/\.(?:m3u8|mp4|webm)(?:\?|$)/i.test(resolved)) {
      directStreamsSet.add(resolved);
    }
  };

  const ogVideo = extractMetaContent(sliced, ['og:video', 'og:video:url', 'og:video:secure_url']);
  if (ogVideo) addDirectStream(ogVideo);

  for (const m of sliced.matchAll(/<(?:video|source)[^>]+(?:src|data-src)=["']([^"']+)["']/gi)) {
    if (m[1]) addDirectStream(m[1]);
  }
  for (const m of sliced.matchAll(/"(?:contentUrl|hls|mp4|stream|video_url)"\s*:\s*"([^"]+)"/gi)) {
    if (m[1]) addDirectStream(m[1]);
  }
  // Inline PlayerJS / VideoJS direct media URLs
  for (const m of sliced.matchAll(/(?:https?:\/\/|\\\/\\\/)[^\s"'<>\\,\[\]]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\,\[\]]*)?/gi)) {
    const raw = m[0].replace(/\\\//g, '/');
    if (raw.length <= 500) addDirectStream(raw);
  }

  // 3. Playable embeds (Rutube, VK, Dailymotion) + Rutube Playlists + Video Balancers
  const playableEmbedsSet = new Set<string>();
  const rutubePlaylistsSet = new Set<string>();
  const playerIframesSet = new Set<string>();

  const inspectPotentialEmbed = (rawUrl: string) => {
    const resolved = resolveSafeAbsoluteUrl(rawUrl, pageUrl);
    if (!resolved) return;
    const lower = resolved.toLowerCase();
    if (AD_OR_TRACKER_IFRAMES.some((ad) => lower.includes(ad))) return;

    const plstId = extractRutubePlaylistId(resolved);
    if (plstId) {
      rutubePlaylistsSet.add(`https://rutube.ru/plst/${plstId}/`);
      return;
    }

    const canonicalPlayable = canonicalizePlayableEmbed(resolved);
    if (canonicalPlayable) {
      playableEmbedsSet.add(canonicalPlayable);
      playerIframesSet.add(resolved);
      return;
    }

    if (VIDEO_PLAYER_HOSTS.some((hint) => lower.includes(hint))) {
      playerIframesSet.add(resolved);
    }
  };

  for (const m of sliced.matchAll(/<iframe[^>]+(?:src|data-src|data-lazy-src)=["']([^"']+)["']/gi)) {
    if (m[1]) inspectPotentialEmbed(m[1]);
  }
  // Also scan raw JS / attributes for embedded Rutube or VK video URLs
  for (const m of sliced.matchAll(/https?:\/\/(?:www\.)?(?:rutube\.ru\/(?:play\/embed|video|plst)\/[a-zA-Z0-9_-]+|vk(?:video)?\.(?:com|ru)\/video_ext\.php\?[^\s"'<>]+)/gi)) {
    inspectPotentialEmbed(m[0]);
  }

  // 4. Smart Episode Extraction (Pattern A: PlayerJS JSON playlists; Pattern B: HTML episode links)
  const episodesMap = new Map<string, ParsedWebEpisode>();
  const seasonLinksMap = new Map<number, ParsedSeasonLink>();

  const pageOriginHost = (() => {
    try {
      return new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return hostname;
    }
  })();

  // Pattern A: Inline JSON playlists like [{"title":"1 серия","file":"https://..."}]
  for (const m of sliced.matchAll(/\{\s*"(?:title|comment|name)"\s*:\s*"([^"]{1,90})"\s*,\s*"file"\s*:\s*"([^"]{8,600})"/gi)) {
    const rawEpTitle = decodeHtmlEntities(m[1]).trim();
    const rawFile = m[2].replace(/\\\//g, '/');
    const streamUrl = extractDirectStreamUrlsFromPlayerJsValue(rawFile, pageUrl);
    if (!streamUrl) continue;
    const { season, episode } = extractSeasonAndEpisode(rawEpTitle, streamUrl);
    const num = episode ?? episodesMap.size + 1;
    const key = `${season ?? 0}:${num}`;
    if (!episodesMap.has(key)) {
      episodesMap.set(key, {
        season,
        number: num,
        title: rawEpTitle,
        url: pageUrl,
        directStreamUrl: streamUrl,
        downloadable: true,
      });
    }
    if (episodesMap.size >= 150) break;
  }

  // Pattern B: HTML <a> links for episodes and seasons
  const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let aMatch: RegExpExecArray | null;
  while ((aMatch = anchorRegex.exec(sliced)) !== null) {
    const href = aMatch[1];
    const resolved = resolveSafeAbsoluteUrl(href, pageUrl);
    if (!resolved) continue;

    // Catch Rutube playlist links on fan pages
    const plstId = extractRutubePlaylistId(resolved);
    if (plstId) {
      rutubePlaylistsSet.add(`https://rutube.ru/plst/${plstId}/`);
      continue;
    }

    const linkText = stripTags(aMatch[2]);
    if (linkText.length > 140) continue;

    let parsedLink: URL;
    try {
      parsedLink = new URL(resolved);
    } catch {
      continue;
    }

    const linkHost = parsedLink.hostname.toLowerCase().replace(/^www\./, '');
    const sameSite = linkHost === pageOriginHost || linkHost.endsWith(`.${pageOriginHost}`);
    const playableEmbed = canonicalizePlayableEmbed(resolved);

    if (!sameSite && !playableEmbed) continue;

    const { season, episode } = extractSeasonAndEpisode(linkText, parsedLink.pathname + parsedLink.search);

    if (typeof episode === 'number' && episode >= 1 && episode <= 500) {
      // Skip comment previews or viewership-rating wiki links masquerading as episode anchors
      if (/(?:подробнее|комментар|миллион|незнаю|отзыв)/i.test(linkText)) {
        continue;
      }
      const key = `${season ?? 0}:${episode}`;
      const existing = episodesMap.get(key);
      // Prefer direct playable embed or clean episode title
      if (!existing || (!existing.embedUrl && playableEmbed)) {
        const cleanEpLabel =
          linkText.length >= 2 && linkText.length <= 100
            ? linkText
            : season
              ? `${season} сезон · ${episode} серия`
              : `Серия ${episode}`;
        episodesMap.set(key, {
          season,
          number: episode,
          title: cleanEpLabel,
          url: resolved,
          embedUrl: playableEmbed ?? undefined,
          downloadable: Boolean(playableEmbed),
        });
      }
      continue;
    }

    // Check if this is a season selector link (e.g., "2 сезон" / "/season-2/")
    if (sameSite && linkText.length <= 60) {
      const seasonOnlyText =
        linkText.match(/^(?:сезон\s*(\d{1,2})|(\d{1,2})\s*сезон)\b/i) ??
        parsedLink.pathname.match(/\/(?:season|sezon)[-_]?(\d{1,2})\/?$/i);
      if (seasonOnlyText) {
        const sNum = Number(seasonOnlyText[1] || seasonOnlyText[2]);
        if (Number.isFinite(sNum) && sNum >= 1 && sNum <= 40 && !seasonLinksMap.has(sNum)) {
          seasonLinksMap.set(sNum, {
            season: sNum,
            title: linkText || `${sNum} сезон`,
            url: resolved,
          });
        }
      }
    }
  }

  const episodes = Array.from(episodesMap.values()).sort((a, b) => {
    const sa = a.season ?? 0;
    const sb = b.season ?? 0;
    if (sa !== sb) return sa - sb;
    return a.number - b.number;
  });

  const seasonLinks = Array.from(seasonLinksMap.values()).sort((a, b) => a.season - b.season);

  const directStreams = Array.from(directStreamsSet).slice(0, 6);
  const playableEmbeds = Array.from(playableEmbedsSet).slice(0, 6);
  const rutubePlaylists = Array.from(rutubePlaylistsSet).slice(0, 4);
  const playerIframes = Array.from(playerIframesSet).slice(0, 6);

  const hasPlayerContainer =
    /(?:id|class)=["'][^"']*(?:video-?player|player-?box|playerjs|kinobox|alloha|kodik|videojs|jwplayer|tabs-?b)[^"']*["']/i.test(
      sliced,
    ) || /new\s+Playerjs\s*\(/i.test(sliced);

  const hasVideoPlayer =
    directStreams.length > 0 ||
    playableEmbeds.length > 0 ||
    playerIframes.length > 0 ||
    hasPlayerContainer;

  // Watchability score
  let watchabilityScore = 0;
  if (directStreams.length > 0) watchabilityScore += 55;
  if (playableEmbeds.length > 0) watchabilityScore += 50;
  if (rutubePlaylists.length > 0) watchabilityScore += 50;
  if (playerIframes.length > 0) watchabilityScore += 38;
  if (episodes.length >= 2) watchabilityScore += 42;
  else if (seasonLinks.length >= 2) watchabilityScore += 24;
  if (hasPlayerContainer) watchabilityScore += 20;
  if (poster) watchabilityScore += 8;
  if (/смотреть\s+онлайн/i.test(sliced.slice(0, 8000))) watchabilityScore += 12;
  if (is404) watchabilityScore = -100;

  // Extract voiceover/dubbing studios & quality hints from visible text (scripts already stripped in visibleHtml)
  const studioPatterns: Array<[RegExp, string]> = [
    [/\blostfilm\b|лостфильм/i, 'LostFilm'],
    [/кубик\s+в\s+кубе/i, 'Кубик в Кубе'],
    [/\bnovafilm\b|новафильм/i, 'Novafilm'],
    [/\bhdrezka\b|rezka/i, 'HDRezka'],
    [/\bred\s*head\s*sound\b|\brhs\b/i, 'Red Head Sound'],
    [/\btv-?3\b|тв-?3/i, 'ТВ-3'],
    [/\banilibria\b|анилибрия/i, 'AniLibria'],
    [/\banidub\b|анидаб/i, 'AniDUB'],
    [/\bnewstudio\b/i, 'NewStudio'],
    [/\bamedia\b|амедиа/i, 'Amedia'],
    [/дубляж|дублирован/i, 'Дубляж'],
    [/субтитр/i, 'Субтитры'],
  ];
  const visibleSample = sliced
    .slice(0, 80_000)
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, ' ');
  const detectedDubs: string[] = [];
  for (const [re, label] of studioPatterns) {
    if (re.test(visibleSample)) {
      detectedDubs.push(label);
      if (detectedDubs.length >= 2) break;
    }
  }
  const hasFullHd = /\b(?:1080p?|full\s*hd|fhd)\b/i.test(visibleSample);

  // Concise human-readable Russian summary of what smart parser found
  let playerSummary: string | undefined;
  const infoParts: string[] = [];

  if (episodes.length >= 3) {
    infoParts.push(`найдено ${episodes.length} сер.`);
  } else if (seasonLinks.length >= 2) {
    infoParts.push(`${seasonLinks.length} сезонов`);
  }

  if (directStreams.length > 0) {
    playerSummary = 'Прямой видеопоток';
    infoParts.push('прямой поток');
  } else if (playableEmbeds.some((u) => u.includes('rutube.ru'))) {
    playerSummary = 'Rutube-плеер';
    infoParts.push('встроенный Rutube');
  } else if (playableEmbeds.some((u) => u.includes('vk'))) {
    playerSummary = 'VK-плеер';
    infoParts.push('встроенный VK');
  } else if (playerIframes.length > 0 || hasPlayerContainer) {
    playerSummary = 'Плеер на сайте';
    infoParts.push('онлайн-плеер');
  } else if (isCloudflareProtected) {
    playerSummary = 'Сайт (проверка браузера)';
  }

  if (hasFullHd) {
    infoParts.push('1080p');
  }
  if (detectedDubs.length > 0) {
    infoParts.push(detectedDubs.join(', '));
  }

  const parsedInfo =
    infoParts.length > 0
      ? `Разобрано: ${infoParts.join(' · ')}`
      : isCloudflareProtected
        ? 'Откройте в браузере (защита сайта)'
        : undefined;

  return {
    url: pageUrl,
    hostname,
    statusCode,
    title,
    poster,
    description,
    directStreams,
    playableEmbeds,
    rutubePlaylists,
    playerIframes,
    hasVideoPlayer,
    playerSummary,
    episodes,
    seasonLinks,
    isBlockedOrError: is404,
    isCloudflareProtected,
    isJsShellOrChallenge,
    watchabilityScore,
    parsedInfo,
  };
}

// Bounded in-memory LRU cache (10 min TTL, max 200 parsed pages)
interface CachedParseEntry {
  data: SmartParsedPage;
  expiresAt: number;
}
const PARSE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PARSE_CACHE = 200;
const parseCache = new Map<string, CachedParseEntry>();

function getCachedParse(url: string): SmartParsedPage | null {
  const key = url.trim().toLowerCase().replace(/\/+$/, '');
  const entry = parseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    parseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedParse(url: string, data: SmartParsedPage): void {
  const key = url.trim().toLowerCase().replace(/\/+$/, '');
  if (parseCache.size >= MAX_PARSE_CACHE) {
    const oldest = parseCache.keys().next().value;
    if (oldest) parseCache.delete(oldest);
  }
  parseCache.set(key, { data, expiresAt: Date.now() + PARSE_CACHE_TTL_MS });
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Safely fetches a discovered website (with SSRF validation & bounded size)
 * and smartly parses its poster, video players, embedded streams, and episode list.
 */
export async function fetchAndSmartParsePage(
  rawUrl: string,
  options: { timeoutMs?: number; skipCache?: boolean; signal?: AbortSignal } = {},
): Promise<SmartParsedPage | null> {
  if (!isSafeHttpUrl(rawUrl)) return null;

  if (!options.skipCache) {
    const cached = getCachedParse(rawUrl);
    if (cached) return cached;
  }

  try {
    const { response, finalUrl } = await safeFetch(rawUrl, {
      timeoutMs: options.timeoutMs ?? 5500,
      maxRedirects: 4,
      signal: options.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.7,en;q=0.5',
      },
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    // Skip non-HTML binary assets
    if (
      contentType &&
      !contentType.includes('text/html') &&
      !contentType.includes('application/xhtml') &&
      !contentType.includes('text/plain')
    ) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const bytes = await readBoundedBytes(response, MAX_HTML_BYTES);
    const html = decodeResponseHtml(bytes, contentType);
    const parsed = parseWebPageHtml(html, finalUrl, response.status);
    setCachedParse(rawUrl, parsed);
    if (finalUrl !== rawUrl) {
      setCachedParse(finalUrl, parsed);
    }
    return parsed;
  } catch {
    return null;
  }
}
