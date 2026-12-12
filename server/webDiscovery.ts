import { createHash } from 'node:crypto';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  MediaContentType,
  ReleaseStatus,
  SearchReferenceLink,
  TitleSuggestionCard,
  VideoSearchResult,
} from '../src/shared/types.ts';
import {
  detectPlatform,
  extractDailymotionId,
  extractHostnameLabel,
  extractRutubeId,
  extractRutubePlaylistId,
  extractVkVideoIds,
  formatDuration,
  isSafeHttpUrl,
} from '../src/shared/videoUtils.ts';
import {
  isFreeFormDescriptiveQuery,
  stemToken,
} from '../src/shared/searchRelevance.ts';
import {
  isBroadOrAmbiguousQuery,
  isGenericEncyclopediaTitle,
} from '../src/shared/searchDiscovery.ts';
import { safeFetch } from './security.ts';
import { fetchAndSmartParsePage } from './smartWebParser.ts';
import {
  checkRutubePlaylistPlayable,
  checkRutubeVideoPlayable,
  isRutubePaywallChannel,
} from './directSearch.ts';

function stripHtml(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NON_WATCH_DOMAINS = [
  'wikipedia.org',
  'wikiquote.org',
  'fandom.com',
  'kinopoisk.ru',
  'imdb.com',
  'rottentomatoes.com',
  'metacritic.com',
  'letterboxd.com',
  'themoviedb.org',
  'thetvdb.com',
  'myshows.me',
  'csfd.cz',
  'shikimori.one',
  'shikimori.me',
  'shikimori.org',
  'film.ru',
  'kino-teatr.ru',
  'afisha.ru',
  'kg-portal.ru',
  'mirf.ru',
  'championat.com',
  'sport-express.ru',
  'rbc.ru',
  'ria.ru',
  'lenta.ru',
  'gazeta.ru',
  'tass.ru',
  'kommersant.ru',
  'pikabu.ru',
  'habr.com',
  'reddit.com',
  'dzen.ru',
  'zen.yandex.ru',
  't.me',
  'telegram.me',
  'ozon.ru',
  'wildberries.ru',
  'market.yandex.ru',
  'avito.ru',
  'litres.ru',
  'chitai-gorod.ru',
  'justwatch.com',
  'apps.apple.com',
  'play.google.com',
  'otzovik.com',
  'irecommend.ru',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'pinterest.com',
  // Paywalled subscription cinemas (no free playback or download)
  'ivi.ru',
  'ivi.tv',
  'okko.tv',
  'wink.ru',
  'kion.ru',
  'start.ru',
  'premier.one',
  'more.tv',
  'amediateka.ru',
  'megogo.net',
  'smotrim.ru',
  'tvigle.ru',
  'tvzavr.ru',
  'kino.mail.ru',
  'kino.rambler.ru',
  'ctc.ru',
  'tnt-online.ru',
  'friday.ru',
  '1tv.ru',
  'ntv.ru',
  'tv3.ru',
  '2x2tv.ru',
  'netflix.com',
  'primevideo.com',
  'tv.apple.com',
  'disneyplus.com',
  'hulu.com',
  'max.com',
  'hbo.com',
  'paramountplus.com',
];

export function isNonWatchInfoDomain(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (NON_WATCH_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) {
      return true;
    }
    // Skip generic search engine result pages
    if (
      host.includes('google.') ||
      host.includes('yandex.') ||
      host.includes('bing.com') ||
      host.includes('duckduckgo.com') ||
      host.includes('yahoo.com')
    ) {
      return true;
    }
    // Skip Rutube tag/channel/search directory pages (keep /plst/ and /video/!)
    if (host.endsWith('rutube.ru')) {
      const path = parsed.pathname.toLowerCase();
      if (
        path.startsWith('/tags/') ||
        path.startsWith('/search') ||
        path.startsWith('/channel/') ||
        path.startsWith('/metainfo/') ||
        path === '/' ||
        path === ''
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export interface WebDiscoveryLink {
  title: string;
  url: string;
  snippet?: string;
}

export function parseDuckDuckGoHtmlResults(
  html: string,
  options: { includeInfoDomains?: boolean } = {},
): WebDiscoveryLink[] {
  const results: WebDiscoveryLink[] = [];
  const seen = new Set<string>();

  const anchorRegex =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    let href = match[1];
    const uddgMatch = href.match(/[?&]uddg=([^&]+)/i);
    if (uddgMatch?.[1]) {
      try {
        href = decodeURIComponent(uddgMatch[1]);
      } catch {
        // Keep raw
      }
    }
    if (href.startsWith('//')) {
      href = `https:${href}`;
    }
    if (!isSafeHttpUrl(href)) continue;
    if (!options.includeInfoDomains && isNonWatchInfoDomain(href)) continue;

    const norm = href.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);

    const title = stripHtml(match[2]);
    if (title.length < 3) continue;

    const afterWindow = html.slice(match.index, match.index + 900);
    const snippetMatch = afterWindow.match(
      /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i,
    );
    const snippet = snippetMatch?.[1] ? stripHtml(snippetMatch[1]).slice(0, 180) : undefined;

    results.push({ title, url: href, snippet });
    if (results.length >= 16) break;
  }

  return results;
}

/**
 * Parses organic web search results from SearXNG HTML pages (<article> blocks).
 * Pure function — extracts real titles, URLs, and snippets across Google/Yandex/Bing/DDG engines.
 */
export function parseSearxngHtmlResults(
  html: string,
  options: { includeInfoDomains?: boolean } = {},
): WebDiscoveryLink[] {
  const results: WebDiscoveryLink[] = [];
  const seen = new Set<string>();

  const articleRegex = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
  let match: RegExpExecArray | null;
  while ((match = articleRegex.exec(html)) !== null) {
    const block = match[1];
    const hrefMatch = block.match(/<a\b[^>]*href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch?.[1]) continue;

    const url = hrefMatch[1].replace(/&amp;/g, '&').trim();
    if (!isSafeHttpUrl(url)) continue;
    if (!options.includeInfoDomains && isNonWatchInfoDomain(url)) continue;

    const norm = url.toLowerCase().replace(/\/+$/, '');
    if (seen.has(norm)) continue;
    seen.add(norm);

    const headingMatch = block.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i);
    const title = headingMatch?.[1] ? stripHtml(headingMatch[1]) : extractHostnameLabel(url);
    if (title.length < 2) continue;

    const snippetMatch = block.match(/<p[^>]*class="[^"]*content[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch?.[1] ? stripHtml(snippetMatch[1]).slice(0, 220) : undefined;

    results.push({ title: title.slice(0, 140), url, snippet });
    if (results.length >= 24) break;
  }

  return results;
}

const SEED_SEARXNG_MIRRORS = [
  'https://paulgo.io',
  'https://shrt.win',
  'https://search.rhscz.eu',
  'https://searx.rhscz.eu',
  'https://searx.tsmdt.de',
];

const SEARX_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SEARX_ACCEPT_LANG = 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7';

const searxQueryCache = new Map<string, { links: WebDiscoveryLink[]; expiresAt: number }>();
const SEARX_CACHE_TTL_MS = 10 * 60 * 1000;

let cachedMirrors: string[] = [...SEED_SEARXNG_MIRRORS];
let mirrorsRefreshedAt = 0;
let mirrorCursor = 0;
const failedMirrorsUntil = new Map<string, number>();
const warmedMirrorsUntil = new Map<string, number>();
const warmUpInFlight = new Map<string, Promise<void>>();

/**
 * Performs SearXNG's link_token CSS handshake: fetches `/` to find `/client<token>.css`
 * and pings it with the exact same User-Agent + Accept-Language so SearXNG does not 302 `/search` to `/`.
 */
async function warmUpSearxngMirror(mirror: string, force = false): Promise<void> {
  const now = Date.now();
  if (!force && (warmedMirrorsUntil.get(mirror) ?? 0) > now) {
    return;
  }
  const existing = warmUpInFlight.get(mirror);
  if (existing) {
    await existing;
    return;
  }
  const task = (async () => {
    try {
      const { response: homeRes } = await safeFetch(`${mirror}/`, {
        timeoutMs: 3800,
        headers: {
          'User-Agent': SEARX_BROWSER_UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': SEARX_ACCEPT_LANG,
        },
      });
      if (!homeRes.ok) return;
      const homeHtml = await homeRes.text();
      const cssMatch = homeHtml.match(/href=["'](\/client[^"']+\.css)["']/i);
      if (cssMatch?.[1]) {
        const { response: cssRes } = await safeFetch(`${mirror}${cssMatch[1]}`, {
          timeoutMs: 3000,
          headers: {
            'User-Agent': SEARX_BROWSER_UA,
            Accept: 'text/css,*/*;q=0.1',
            'Accept-Language': SEARX_ACCEPT_LANG,
            Referer: `${mirror}/`,
          },
        });
        await cssRes.body?.cancel().catch(() => {});
      }
      warmedMirrorsUntil.set(mirror, Date.now() + 7 * 60 * 1000);
    } catch {
      // Handshake failure will fall back to next mirror
    } finally {
      warmUpInFlight.delete(mirror);
    }
  })();
  warmUpInFlight.set(mirror, task);
  await task;
}

async function getSearxngMirrors(): Promise<string[]> {
  const now = Date.now();
  // Refresh public healthy mirror list from searx.space every 30 minutes in background/on demand
  if (now - mirrorsRefreshedAt > 30 * 60 * 1000) {
    mirrorsRefreshedAt = now;
    try {
      const { response } = await safeFetch('https://searx.space/data/instances.json', {
        timeoutMs: 3500,
      });
      if (response.ok) {
        const data = (await response.json()) as {
          instances?: Record<
            string,
            {
              network_type?: string;
              error?: unknown;
              http?: { status_code?: number };
              timing?: { search?: { all?: { mean?: number } } };
            }
          >;
        };
        const dynamicMirrors = Object.entries(data.instances ?? {})
          .filter(
            ([url, meta]) =>
              url.startsWith('https://') &&
              meta?.network_type === 'normal' &&
              !meta?.error &&
              meta?.http?.status_code === 200 &&
              (meta?.timing?.search?.all?.mean ?? 99) < 3.0,
          )
          .sort(
            (a, b) =>
              (a[1].timing?.search?.all?.mean ?? 99) - (b[1].timing?.search?.all?.mean ?? 99),
          )
          .slice(0, 25)
          .map(([url]) => url.replace(/\/+$/, ''));

        const merged = Array.from(new Set([...SEED_SEARXNG_MIRRORS, ...dynamicMirrors]));
        if (merged.length > 0) {
          cachedMirrors = merged;
        }
      }
    } catch {
      // Keep seed mirrors
    }
  }
  return cachedMirrors;
}

async function querySingleSearxngMirror(
  mirror: string,
  query: string,
  page: number,
  includeInfoDomains = false,
): Promise<WebDiscoveryLink[]> {
  try {
    await warmUpSearxngMirror(mirror);
    const pagePart = page > 1 ? `&pageno=${page}` : '';
    const searchUrl = `${mirror}/search?q=${encodeURIComponent(query)}${pagePart}`;
    const fetchResults = async () =>
      safeFetch(searchUrl, {
        timeoutMs: 5500,
        headers: {
          'User-Agent': SEARX_BROWSER_UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': SEARX_ACCEPT_LANG,
          Referer: `${mirror}/`,
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        },
      });

    let { response } = await fetchResults();
    if (response.status !== 200) {
      failedMirrorsUntil.set(mirror, Date.now() + 60 * 1000);
      return [];
    }
    let html = await response.text();
    let parsed = parseSearxngHtmlResults(html, { includeInfoDomains });

    // If token expired and mirror bounced us to the homepage (<meta name="endpoint" content="index">), refresh token once
    if (parsed.length === 0 && /<meta\s+name="endpoint"\s+content="index"/i.test(html)) {
      await warmUpSearxngMirror(mirror, true);
      const retry = await fetchResults();
      if (retry.response.status === 200) {
        html = await retry.response.text();
        parsed = parseSearxngHtmlResults(html, { includeInfoDomains });
      }
    }

    if (parsed.length >= 2) {
      failedMirrorsUntil.delete(mirror);
      return parsed;
    }
    failedMirrorsUntil.set(mirror, Date.now() + 30 * 1000);
    return [];
  } catch {
    failedMirrorsUntil.set(mirror, Date.now() + 60 * 1000);
    return [];
  }
}

/**
 * Queries real metasearch engine (SearXNG) using hedged parallel pairs across verified mirrors.
 * Returns organic Russian web links from Google/Yandex/Bing/DDG with 0 API keys & 0 quota limits.
 */
async function fetchSearxngLinks(
  query: string,
  page = 1,
  preferredOffset = 0,
  includeInfoDomains = false,
): Promise<WebDiscoveryLink[]> {
  const cacheKey = `${includeInfoDomains ? 'all' : 'watch'}:${page}:${query.toLowerCase().trim()}`;
  const now = Date.now();
  const cached = searxQueryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.links;
  }

  const allMirrors = await getSearxngMirrors();
  if (allMirrors.length === 0) return [];

  const seedCount = SEED_SEARXNG_MIRRORS.length;
  const seedShift = (mirrorCursor + preferredOffset) % seedCount;
  mirrorCursor = (mirrorCursor + 1) % seedCount;

  const rotatedSeeds = [
    ...SEED_SEARXNG_MIRRORS.slice(seedShift),
    ...SEED_SEARXNG_MIRRORS.slice(0, seedShift),
  ];
  const dynamicTail = allMirrors.filter((m) => !SEED_SEARXNG_MIRRORS.includes(m));
  const ordered = [...rotatedSeeds, ...dynamicTail];

  const healthy = ordered.filter((m) => (failedMirrorsUntil.get(m) ?? 0) <= now);
  const candidates = healthy.length >= 2 ? healthy : ordered;

  // Try rotated primary mirror first (avoids 429 bursts when parallel queries hit different mirrors),
  // then fail over across up to 10 mirrors in parallel pairs if rate-limited.
  const firstMirror = candidates[0];
  if (firstMirror) {
    const firstList = await querySingleSearxngMirror(firstMirror, query, page, includeInfoDomains);
    if (firstList.length >= 2) {
      searxQueryCache.set(cacheKey, { links: firstList, expiresAt: Date.now() + SEARX_CACHE_TTL_MS });
      return firstList;
    }
  }

  for (let i = 1; i < Math.min(11, candidates.length); i += 2) {
    const batch = candidates.slice(i, i + 2);
    const outcomes = await Promise.all(
      batch.map((mirror) => querySingleSearxngMirror(mirror, query, page, includeInfoDomains)),
    );
    const merged: WebDiscoveryLink[] = [];
    const seen = new Set<string>();
    for (const list of outcomes) {
      for (const item of list) {
        const key = item.url.toLowerCase().replace(/\/+$/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    if (merged.length >= 2) {
      searxQueryCache.set(cacheKey, { links: merged, expiresAt: Date.now() + SEARX_CACHE_TTL_MS });
      return merged;
    }
  }

  return [];
}

export interface EntityReconFact {
  source: string;
  title: string;
  snippet?: string;
  url?: string;
}

export interface EntityReleaseHint {
  status: ReleaseStatus;
  episodesAired?: number;
  episodesTotal?: number;
  airedOn?: string;
  note: string;
  sourceUrl?: string;
  sourceLabel?: string;
}

export interface EntityReconResult {
  facts: EntityReconFact[];
  inferredTypeHint?: MediaContentType;
  dossierSummary?: string;
  resolvedTitles?: string[];
  referenceLinks?: SearchReferenceLink[];
  releaseHint?: EntityReleaseHint;
}

const RECON_AUTHORITY_HOSTS = [
  'wikipedia.org',
  'kinopoisk.ru',
  'shikimori',
  'myshows.me',
  'imdb.com',
  'film.ru',
  'kino-teatr.ru',
  'world-art.ru',
  'themoviedb.org',
];

const FREEFORM_FILLER_TOKENS = new Set([
  'сериал',
  'сериала',
  'сериалы',
  'фильм',
  'фильма',
  'фильмы',
  'кино',
  'мультфильм',
  'мультфильма',
  'мультсериал',
  'мультик',
  'аниме',
  'дорама',
  'про',
  'где',
  'как',
  'что',
  'это',
  'называется',
  'подскажи',
  'напомни',
  'вспомни',
  'который',
  'которая',
  'которое',
  'которые',
  'главной',
  'роли',
  'главный',
  'герой',
  'смотреть',
  'онлайн',
]);

/**
 * Extracts a clean official media title from a Wikipedia / Kinopoisk / Shikimori / IMDB search result title
 * (e.g. "Шерлок (телесериал) — Википедия" -> "Шерлок", "Монолог фармацевта (сериал, 2023) — Кинопоиск" -> "Монолог фармацевта").
 */
export function extractCleanMediaTitleFromReconTitle(rawTitle: string): string {
  let clean = rawTitle
    .replace(
      /\s*[-—–|]\s*(?:Википедия|Wikipedia|Кинопоиск|Kinopoisk|IMDb|Shikimori|Шикимори|MyShows|Film\.ru|Кино-Театр\.Ру|DoramaLive|Doramy|Дорама|ВКонтакте|Rutube).*$/i,
      '',
    )
    .replace(/\s*:\s*смотреть\s+онлайн.*$/i, '')
    .replace(/\s+смотреть\s+онлайн.*$/i, '')
    .trim();

  // Strip trailing parenthetical media/year disambiguators like "(телесериал)", "(сериал, 2010–2017)", "(фильм, 2016)"
  clean = clean
    .replace(
      /\s*\((?:(?:теле)?сериал|мини-сериал|мультсериал|мультфильм|фильм|аниме|дорама|значения|список\s+эпизодов|сезон[^)]*|tv\s+series|film|movie|\d{4}(?:\s*[-–—]\s*\d{4})?)[^)]*\)\s*$/i,
      '',
    )
    .replace(/^["«']+|["»']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (isGenericEncyclopediaTitle(clean)) {
    return '';
  }

  return clean;
}

/**
 * Pure heuristic over live web reconnaissance snippets to detect media type
 * before GigaChat Stage 1 (e.g., Wikipedia/Kinopoisk saying "телесериал, 7 сезонов" -> series).
 */
export function inferMediaTypeFromReconFacts(facts: EntityReconFact[]): MediaContentType | undefined {
  if (facts.length === 0) return undefined;
  const combined = facts
    .slice(0, 6)
    .map((f) => `${f.source} ${f.title} ${f.snippet || ''}`)
    .join(' ')
    .toLowerCase();

  if (/(?:shikimori|аниме-сериал|аниме\s*\(|манга|ранобэ|японск[а-я]+\s+аниме|anime\s+series)/i.test(combined)) {
    return 'anime';
  }
  if (/(?:мультсериал|мультфильм|анимационный\s+фильм|анимационный\s+сериал)/i.test(combined)) {
    return 'cartoon';
  }
  if (/(?:дорам[аыу]|лакорн|kdrama|cdrama|телесериал|драматический\s+сериал|детективный\s+сериал|комедийный\s+сериал|медицинский\s+сериал|(?:^|[^а-яa-z0-9])сериал(?=$|[^а-яa-z0-9])|\d+\s+сезон|серии\s+сериала|myshows\.me|tv\s+series)/i.test(combined)) {
    return 'series';
  }
  if (/(?:художественный\s+фильм|полнометражный\s+фильм|боевик|триллер|кинофильм|фильм\s*\(\d{4}\))/i.test(combined)) {
    return 'movie';
  }
  return undefined;
}

function normalizeReconText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()[\],.:!?-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function reconTokenMatchesWords(token: string, tokenStem: string, words: string[]): boolean {
  for (const w of words) {
    if (w === token || w.includes(token)) return true;
    if (tokenStem.length >= 4) {
      const wStem = stemToken(w);
      if (wStem === tokenStem || w.startsWith(tokenStem) || (wStem.length >= 4 && token.startsWith(wStem))) {
        return true;
      }
    }
  }
  return false;
}

export interface WikipediaReconItem {
  title: string;
  snippet?: string;
}

export interface ScoredWikipediaReconItem {
  item: WikipediaReconItem;
  score: number;
  matchedTokens: number;
  tokenRatio: number;
}

/**
 * Pure scorer for Russian Wikipedia search results.
 * - For normal title queries: strictly scores by article TITLE first so typos/mix-ups don't get poisoned.
 * - For free-form natural-language queries ("сериал с шерлоком холмсом современный", "аниме про девушку в аптеке"):
 *   matches stemmed descriptive tokens across BOTH title and snippet and prioritizes actual media articles.
 */
export function scoreWikipediaReconItems(
  items: WikipediaReconItem[],
  searchTerm: string,
  freeForm: boolean,
): ScoredWikipediaReconItem[] {
  const queryNorm = normalizeReconText(searchTerm);
  const allQueryTokens = queryNorm.split(' ').filter((w) => w.length >= 3);
  const queryTokens = freeForm
    ? allQueryTokens.filter((w) => !FREEFORM_FILLER_TOKENS.has(w))
    : allQueryTokens;
  const effectiveTokens = queryTokens.length > 0 ? queryTokens : allQueryTokens;
  const effectiveStems = effectiveTokens.map(stemToken);

  const wantsSeries = /(?:дорам|лакорн|сериал|телесериал|сезон|сери)/i.test(queryNorm);
  const wantsAnime = /(?:аниме|манг|ранобэ)/i.test(queryNorm);
  const wantsCartoon = /(?:мультфильм|мультик|мультсериал)/i.test(queryNorm);
  const wantsMovie = /(?:фильм|кино)/i.test(queryNorm);

  const scoredItems = items.map((item, idx) => {
    const titleNorm = normalizeReconText(item.title);
    const titleWithoutParen = normalizeReconText(item.title.replace(/\([^)]*\)/g, ''));
    const titleWords = titleNorm.split(' ').filter(Boolean);
    const snippetClean = item.snippet ? stripHtml(item.snippet) : '';
    const snippetWords = normalizeReconText(snippetClean).split(' ').filter(Boolean);
    const combinedWords = [...titleWords, ...snippetWords];

    const matchedTitleTokens = effectiveTokens.filter((t, i) =>
      reconTokenMatchesWords(t, effectiveStems[i], titleWords),
    ).length;
    const matchedCombinedTokens = effectiveTokens.filter((t, i) =>
      reconTokenMatchesWords(t, effectiveStems[i], combinedWords),
    ).length;

    const titleTokenRatio = effectiveTokens.length > 0 ? matchedTitleTokens / effectiveTokens.length : 0;
    const combinedTokenRatio =
      effectiveTokens.length > 0 ? matchedCombinedTokens / effectiveTokens.length : 0;

    const isMediaParen = /\((?:телесериал|мини-сериал|сериал|аниме|мультфильм|мультсериал|фильм[^)]*)\)/i.test(
      item.title,
    );
    const isMediaSnippet =
      /(?:телесериал|мини-сериал|сериал|фильм|мультфильм|мультсериал|аниме|дунхуа|маньхуа|дорама|веб-роман|ранобэ|манга|режисс[её]р|телеканал|bbc|netflix|hbo|disney)/i.test(
        snippetClean,
      );
    const isPersonBioParen =
      /\((?:акт[её]р|актриса|режисс[её]р|певец|певица|музыкант|писатель|персонаж|спортсмен)\)/i.test(
        item.title,
      );

    let score = 0;

    if (!freeForm) {
      const snippetNorm = normalizeReconText(snippetClean);
      const exactPhraseInSnippet =
        queryNorm.length >= 4 && snippetNorm.includes(queryNorm);

      if (titleWithoutParen === queryNorm || titleNorm === queryNorm) {
        score += 120;
      } else if (titleTokenRatio >= 1) {
        score += 95;
      } else if (
        exactPhraseInSnippet &&
        (isMediaSnippet || isMediaParen || idx <= 2)
      ) {
        // Handles Russian queries whose ru.wikipedia article uses an English/foreign title
        // (e.g. query «Аватар короля» -> article «The King’s Avatar» whose lead says «Аватар короля»).
        score += 95;
      } else if (
        effectiveTokens.length >= 2 &&
        combinedTokenRatio >= 1 &&
        (isMediaSnippet || isMediaParen)
      ) {
        score += 82;
      } else if (
        effectiveTokens.length >= 3 &&
        titleTokenRatio >= 0.65 &&
        matchedTitleTokens >= 2
      ) {
        score += 55;
      } else if (
        effectiveTokens.length >= 3 &&
        combinedTokenRatio >= 0.75 &&
        matchedCombinedTokens >= 2 &&
        (isMediaSnippet || isMediaParen)
      ) {
        score += 50;
      }

      if (score > 0) {
        if (isMediaParen) score += 35;
        if (isMediaSnippet) score += 18;
      }
    } else {
      // Free-form descriptive query: match across title + snippet and strongly favor real media articles!
      // Trust Wikipedia's own full-text ranking (which sees full article body, e.g. "современный Лондон" in Sherlock!)
      // and avoid unfairly favoring longer titles over concise official titles like «Шерлок».
      if (matchedCombinedTokens >= 1 && (combinedTokenRatio >= 0.45 || matchedTitleTokens >= 1)) {
        score += Math.round(combinedTokenRatio * 60) + Math.min(matchedTitleTokens, 1) * 16;
        if (isMediaParen) score += 45;
        if (isMediaSnippet) score += 26;
        if (wantsSeries && /(?:телесериал|мини-сериал|сериал)/i.test(`${item.title} ${snippetClean}`)) {
          score += 24;
        }
        if (wantsAnime && /(?:аниме|манга|ранобэ)/i.test(`${item.title} ${snippetClean}`)) {
          score += 24;
        }
        if (wantsCartoon && /(?:мультсериал|мультфильм|анимацион)/i.test(`${item.title} ${snippetClean}`)) {
          score += 24;
        }
        if (wantsMovie && /(?:художественный\s+фильм|фильм\s*\()/i.test(`${item.title} ${snippetClean}`)) {
          score += 20;
        }
        const wantsModern = /(?<![\p{L}\p{N}])(?:современн\p{L}*|нов(?:ый|ая|ое|ые)|modern)(?![\p{L}\p{N}])/iu.test(
          queryNorm,
        );
        if (wantsModern) {
          const itemText = `${item.title} ${snippetClean}`;
          if (/(?:19[5-9]\d|советск|ливанов|пароди)/i.test(itemText)) {
            score -= 32;
          }
          if (/(?:современн|наши\s+дни|20[12]\d|bbc|netflix|hbo|британск)/i.test(itemText)) {
            score += 18;
          }
        }
        // In free-form mode, non-media articles (plain character biographies without TV/film context) score lower
        if (!isMediaParen && !isMediaSnippet) {
          score -= 35;
        }
      }
    }

    if (score > 0) {
      if (isPersonBioParen) {
        score -= 55;
      }
      if (/список\s+(?:эпизодов|серий|персонажей)/i.test(item.title)) {
        score -= 40;
      }
      if (/значения/i.test(item.title)) {
        score -= 60;
      }
      score -= idx * (freeForm ? 7 : 2);
    }

    return {
      item,
      score,
      matchedTokens: freeForm ? matchedCombinedTokens : matchedTitleTokens,
      tokenRatio: freeForm ? combinedTokenRatio : titleTokenRatio,
    };
  });

  return scoredItems
    .filter((x) => x.score >= 45)
    .sort((a, b) => b.score - a.score);
}

async function fetchWikipediaReconData(
  cleanQuery: string,
  freeForm = false,
): Promise<{
  facts: EntityReconFact[];
  dossierSummary?: string;
  resolvedTitles: string[];
}> {
  // Strip trailing season/episode/filler hints so Wikipedia finds the main show/movie article reliably
  const baseTitle = cleanQuery
    .replace(/(?:^|[^a-zа-яё0-9])\d{1,2}\s*(?:сезон|серия|серии|сез|season|ep)(?=$|[^a-zа-яё0-9]).*$/i, ' ')
    .replace(/(?:^|[^a-zа-яё0-9])(?:смотреть|онлайн|бесплатно|все\s+серии|hd|1080p?)(?=$|[^a-zа-яё0-9])/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const searchTerm = baseTitle.length >= 2 ? baseTitle : cleanQuery;
  const wikiHeaders = {
    Accept: 'application/json',
    'User-Agent': 'VideoCatalogRecon/1.0 (https://localhost; media-entity-lookup)',
  };

  const queryWikipedia = async (term: string): Promise<WikipediaReconItem[]> => {
    const url = `https://ru.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(term)}&format=json&srlimit=8`;
    const { response } = await safeFetch(url, { timeoutMs: 4000, headers: wikiHeaders });
    if (!response.ok) return [];
    const data = (await response.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string }> };
    };
    return (data.query?.search ?? []).filter(
      (item): item is WikipediaReconItem =>
        typeof item.title === 'string' && item.title.trim().length > 0,
    );
  };

  try {
    let items = await queryWikipedia(searchTerm);
    let relevantItems = scoreWikipediaReconItems(items, searchTerm, freeForm);

    // If free-form query had too many filler words ("как называется сериал про ..."), retry with distilled keywords
    if (freeForm && relevantItems.length === 0) {
      const distilled = normalizeReconText(searchTerm)
        .split(' ')
        .filter((w) => w.length >= 3 && !FREEFORM_FILLER_TOKENS.has(w))
        .slice(0, 5)
        .join(' ');
      if (distilled && distilled !== normalizeReconText(searchTerm)) {
        const retryItems = await queryWikipedia(distilled);
        if (retryItems.length > 0) {
          items = retryItems;
          relevantItems = scoreWikipediaReconItems(items, searchTerm, true);
        }
      }
    }

    if (relevantItems.length === 0) {
      return { facts: [], resolvedTitles: [] };
    }

    const facts: EntityReconFact[] = relevantItems.slice(0, 4).map(({ item }) => {
      const slug = encodeURIComponent(item.title.trim().replace(/\s+/g, '_'));
      return {
        source: 'ru.wikipedia.org',
        title: `${item.title.trim()} — Википедия`,
        snippet: item.snippet ? stripHtml(item.snippet).slice(0, 220) : undefined,
        url: `https://ru.wikipedia.org/wiki/${slug}`,
      };
    });

    const isPersonBioArticle = (title: string, snippet?: string): boolean => {
      if (/\((?:акт[её]р|актриса|режисс[её]р|певец|певица|музыкант|писатель|персонаж|спортсмен|модель)\)/i.test(title)) {
        return true;
      }
      if (!snippet) return false;
      const snipClean = stripHtml(snippet).toLowerCase();
      return (
        /(?:^|[^а-яё])род\.\s*\d{1,2}\s+[а-яё]+\s+\d{4}/i.test(snipClean) ||
        /(?:китайск|корейск|южнокорейск|японск|американск|российск|британск|тайск|тайваньск)[а-яё]*\s+(?:акт[её]р|актрис|пев[ец]|певиц|модел|режисс[её]р)/i.test(
          snipClean,
        )
      );
    };

    const resolvedTitles: string[] = [];
    const seenResolved = new Set<string>();
    for (const { item } of relevantItems.slice(0, 4)) {
      if (
        /список\s+(?:эпизодов|серий|персонажей)|значения/i.test(item.title) ||
        isPersonBioArticle(item.title, item.snippet)
      ) {
        continue;
      }
      const clean = extractCleanMediaTitleFromReconTitle(item.title);
      if (isGenericEncyclopediaTitle(clean)) continue;
      const key = normalizeReconText(clean);
      if (clean.length >= 2 && key && !seenResolved.has(key)) {
        seenResolved.add(key);
        resolvedTitles.push(clean);
      }
    }

    const primaryArticle = relevantItems[0]?.item;

    let dossierSummary: string | undefined;
    if (primaryArticle?.title) {
      try {
        const slug = encodeURIComponent(primaryArticle.title.trim().replace(/\s+/g, '_'));
        const { response: sumRes } = await safeFetch(
          `https://ru.wikipedia.org/api/rest_v1/page/summary/${slug}`,
          { timeoutMs: 3200, headers: wikiHeaders },
        );
        if (sumRes.ok) {
          const sumJson = (await sumRes.json()) as {
            title?: string;
            description?: string;
            extract?: string;
          };
          const extract = (sumJson.extract || '').replace(/\s+/g, ' ').trim();
          const desc = (sumJson.description || '').trim();
          if (extract.length >= 30) {
            dossierSummary = `${sumJson.title || primaryArticle.title}${desc ? ` (${desc})` : ''}: ${extract.slice(0, 520)}`;
          }
        }
      } catch {
        // Snippet facts are still available
      }
    }

    return { facts, dossierSummary, resolvedTitles };
  } catch {
    return { facts: [], resolvedTitles: [] };
  }
}

interface ShikimoriAnimeReconItem {
  id?: number;
  name?: string;
  russian?: string;
  kind?: string;
  status?: string;
  episodes?: number;
  episodes_aired?: number;
  aired_on?: string;
  released_on?: string;
  url?: string;
}

function extractReconSeasonNumber(query: string): number | null {
  const m =
    query.match(/(\d{1,2})\s*(?:сезон|сез(?=$|[^a-zа-яё0-9])|season)/i) ||
    query.match(/(?:сезон|season)\s*(\d{1,2})\b/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 && n <= 20 ? n : null;
  }
  return null;
}

function formatReconSourceLabel(rawSource: string): string {
  const s = rawSource.toLowerCase();
  if (s.includes('wikipedia.org')) return 'Википедия';
  if (s.includes('shikimori')) return 'Shikimori';
  if (s.includes('kinopoisk.ru')) return 'Кинопоиск';
  if (s.includes('myshows.me')) return 'MyShows';
  if (s.includes('imdb.com')) return 'IMDb';
  if (s.includes('world-art.ru')) return 'World-Art';
  if (s.includes('themoviedb.org')) return 'TMDB';
  if (s.includes('film.ru')) return 'Film.ru';
  if (s.includes('kino-teatr.ru')) return 'Кино-Театр.ру';
  return rawSource;
}

const KNOWN_ANIME_ALIASES: Array<[RegExp, string]> = [
  [/соло\s+левелинг/i, 'Поднятие уровня в одиночку'],
  [/solo\s+leveling/i, 'Solo Leveling'],
  [/атак[аеуи]\s+титанов/i, 'Атака титанов'],
  [/магическ(?:ая|ой)\s+битв/i, 'Магическая битва'],
  [/клинок\s+рассекающий/i, 'Клинок, рассекающий демонов'],
  [/монолог\s+фармацевт/i, 'Монолог фармацевта'],
  [/нет\s+игры\s*[-—–]?\s*нет\s+жизни/i, 'Нет игры — нет жизни'],
];

async function fetchShikimoriReconData(cleanQuery: string): Promise<{
  facts: EntityReconFact[];
  resolvedTitles: string[];
  releaseHint?: EntityReleaseHint;
}> {
  // Skip Shikimori when user explicitly asks for live-action dorama/Hollywood movie
  if (/(?:дорам|dorama|kdrama|cdrama|лакорн|с\s+живыми\s+акт)/i.test(cleanQuery)) {
    return { facts: [], resolvedTitles: [] };
  }
  const requestedSeason = extractReconSeasonNumber(cleanQuery);
  const baseQuery = cleanQuery
    .replace(/(?:^|[^a-zа-яё0-9])\d{1,2}\s*(?:сезон|серия|серии|сез|season)(?=$|[^a-zа-яё0-9]).*$/i, ' ')
    .replace(/(?:^|[^a-zа-яё0-9])(?:аниме|смотреть|онлайн|бесплатно|все\s+серии)(?=$|[^a-zа-яё0-9])/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (baseQuery.length < 3) return { facts: [], resolvedTitles: [] };

  let searchTerm = baseQuery;
  for (const [re, canonical] of KNOWN_ANIME_ALIASES) {
    if (re.test(baseQuery)) {
      searchTerm = canonical;
      break;
    }
  }

  try {
    const { response } = await safeFetch(
      `https://shikimori.one/api/animes?search=${encodeURIComponent(searchTerm)}&limit=6`,
      { timeoutMs: 2800 },
    );
    if (!response.ok) return { facts: [], resolvedTitles: [] };
    const list = (await response.json()) as ShikimoriAnimeReconItem[];
    if (!Array.isArray(list) || list.length === 0) return { facts: [], resolvedTitles: [] };

    const termTokens = normalizeReconText(searchTerm)
      .split(' ')
      .filter((w) => w.length >= 3);
    const termStems = termTokens.map(stemToken);
    if (termTokens.length === 0) return { facts: [], resolvedTitles: [] };

    // Strict token verification so "Соло левелинг" NEVER matches "Соломенный миллионер"
    const matching = list.filter((item) => {
      const hayWords = normalizeReconText(`${item.russian || ''} ${item.name || ''}`)
        .split(' ')
        .filter(Boolean);
      const matchedCount = termTokens.filter((tok, idx) =>
        reconTokenMatchesWords(tok, termStems[idx], hayWords),
      ).length;
      const minRequired = termTokens.length <= 2 ? termTokens.length : Math.ceil(termTokens.length * 0.75);
      return matchedCount >= minRequired;
    });

    if (matching.length === 0) return { facts: [], resolvedTitles: [] };

    // Pick best matching season entry if user asked for season N
    let picked = matching[0];
    if (requestedSeason && requestedSeason >= 2) {
      const seasonMatch = matching.find((item) => {
        const text = `${item.russian || ''} ${item.name || ''}`.toLowerCase();
        return (
          new RegExp(`(?:^|\\s)${requestedSeason}(?:\\s|$|\\.|nd|rd|th|\\s*сезон)`).test(text) ||
          text.includes(`${requestedSeason} сезон`) ||
          text.includes(`season ${requestedSeason}`)
        );
      });
      if (seasonMatch) picked = seasonMatch;
    } else if (requestedSeason === 1) {
      const s1 = matching.find((item) => {
        const text = `${item.russian || ''} ${item.name || ''}`.toLowerCase();
        return !/(?:2|3|4|5)\s*(?:сезон|season|nd|rd|th)|movie|фильм/.test(text);
      });
      if (s1) picked = s1;
    }

    const facts: EntityReconFact[] = matching.slice(0, 3).map((item) => {
      const fullUrl = item.url
        ? item.url.startsWith('http')
          ? item.url
          : `https://shikimori.one${item.url}`
        : undefined;
      const statusRu =
        item.status === 'anons'
          ? 'анонс (ещё не вышел)'
          : item.status === 'ongoing'
            ? `выходит (онгоинг: вышло ${item.episodes_aired ?? 0} из ${item.episodes || '?'} сер.)`
            : `вышел полностью (${item.episodes || item.episodes_aired || '?'} сер.)`;
      const dateStr = item.aired_on ? ` · старт: ${item.aired_on}` : '';
      return {
        source: 'shikimori.one',
        title: `${item.russian || item.name} (${item.name || ''}) — Shikimori`.replace(/\s*\(\)\s*/, ' '),
        snippet: `Аниме (${item.kind || 'tv'}): ${statusRu}${dateStr}`,
        url: fullUrl && isSafeHttpUrl(fullUrl) ? fullUrl : undefined,
      };
    });

    const pickedUrl = picked.url
      ? picked.url.startsWith('http')
        ? picked.url
        : `https://shikimori.one${picked.url}`
      : undefined;
    const safePickedUrl = pickedUrl && isSafeHttpUrl(pickedUrl) ? pickedUrl : undefined;
    const status: ReleaseStatus =
      picked.status === 'anons'
        ? 'not_released'
        : picked.status === 'ongoing'
          ? 'ongoing'
          : picked.status === 'released'
            ? 'released'
            : 'unknown';

    const titleDisplay = picked.russian || picked.name || searchTerm;
    let note = '';
    if (status === 'not_released') {
      note = picked.aired_on
        ? `«${titleDisplay}» ещё не вышел — запланированный старт по данным Shikimori: ${picked.aired_on}.`
        : `«${titleDisplay}» анонсирован, точная дата выхода пока неизвестна.`;
    } else if (status === 'ongoing') {
      const aired = picked.episodes_aired ?? 0;
      const total = picked.episodes ?? 0;
      note =
        aired > 0 && total > aired
          ? `«${titleDisplay}» выходит прямо сейчас: доступно ${aired} из ${total} серий.`
          : aired > 0
            ? `«${titleDisplay}» выходит прямо сейчас (вышло ${aired} сер.).`
            : `«${titleDisplay}» находится в статусе онгоинга (выходит не полностью).`;
    } else if (status === 'released') {
      const total = picked.episodes || picked.episodes_aired;
      note = total
        ? `«${titleDisplay}» вышел полностью (${total} сер.${picked.aired_on ? `, старт ${picked.aired_on}` : ''}).`
        : `«${titleDisplay}» вышел полностью.`;
    }

    const resolvedTitles = Array.from(
      new Set(
        matching
          .map((m) => (m.russian || m.name || '').trim())
          .filter((t) => t.length >= 2 && !isGenericEncyclopediaTitle(t)),
      ),
    ).slice(0, 3);

    return {
      facts,
      resolvedTitles,
      releaseHint: note
        ? {
            status,
            episodesAired: picked.episodes_aired && picked.episodes_aired > 0 ? picked.episodes_aired : undefined,
            episodesTotal: picked.episodes && picked.episodes > 0 ? picked.episodes : undefined,
            airedOn: picked.aired_on || undefined,
            note,
            sourceUrl: safePickedUrl,
            sourceLabel: 'Shikimori',
          }
        : undefined,
    };
  } catch {
    return { facts: [], resolvedTitles: [] };
  }
}

/**
 * Stage 0 Web Reconnaissance: queries Russian Wikipedia API (search + full intro dossier),
 * Shikimori anime database (release status + exact aired episodes + clickable link),
 * AND live search engine BEFORE planning so GigaChat knows for a fact what the title is
 * (series, movie, anime, cartoon, or video), its cast/years/seasons/release status/sources.
 */
export async function researchEntityViaSearchEngine(rawQuery: string): Promise<EntityReconResult> {
  const clean = rawQuery.trim().slice(0, 120);
  if (clean.length < 2) return { facts: [] };

  const freeForm = isFreeFormDescriptiveQuery(clean);
  const broadQuery = isBroadOrAmbiguousQuery(clean);

  // Run Wikipedia, Shikimori (for non-broad queries), AND live web recommendation searches in parallel!
  const wikiPromise = fetchWikipediaReconData(clean, freeForm || broadQuery);
  const shikiPromise =
    !broadQuery && !freeForm
      ? fetchShikimoriReconData(clean).catch(() => ({
          facts: [] as EntityReconFact[],
          resolvedTitles: [] as string[],
          releaseHint: undefined,
        }))
      : Promise.resolve({
          facts: [] as EntityReconFact[],
          resolvedTitles: [] as string[],
          releaseHint: undefined,
        });
  const webReconPromise =
    freeForm || broadQuery
      ? Promise.all([
          fetchSearxngLinks(`${clean} википедия кинопоиск`, 1, 3, true).catch(() => []),
          broadQuery
            ? fetchSearxngLinks(`${clean} лучшие список названия`, 2, 4, true).catch(() => [])
            : Promise.resolve<WebDiscoveryLink[]>([]),
        ]).then(([a, b]) => [...a, ...b])
      : Promise.resolve<WebDiscoveryLink[] | null>(null);

  const [wikiData, shikiData, initialWebLinks] = await Promise.all([
    wikiPromise,
    shikiPromise,
    webReconPromise,
  ]);
  const wikiInferred = inferMediaTypeFromReconFacts([...shikiData.facts, ...wikiData.facts]);

  let webLinks: WebDiscoveryLink[] = initialWebLinks ?? [];

  // For non-freeform queries, run SearXNG recon if Wikipedia/Shikimori lacked a clear media dossier
  if (!freeForm && !broadQuery && (!wikiData.dossierSummary || !wikiInferred)) {
    webLinks = await fetchSearxngLinks(`${clean} википедия кинопоиск`, 1, 3, true).catch(() => []);
  }

  // For free-form/broad queries, if both Wikipedia and SearXNG returned sparse results, fall back to DuckDuckGo HTML
  if ((freeForm || broadQuery) && wikiData.resolvedTitles.length === 0 && webLinks.length < 2) {
    const ddgLinks = await fetchDuckDuckGoLinks(
      broadQuery ? `${clean} лучшие список кинопоиск` : `${clean} википедия кинопоиск`,
      true,
    ).catch(() => []);
    if (ddgLinks.length > 0) {
      webLinks = [...webLinks, ...ddgLinks];
    }
  }

  // Prioritize encyclopedia & cinema database entries (Wikipedia, Kinopoisk, Shikimori, MyShows, IMDB)
  const sortedSearx = [...webLinks].sort((a, b) => {
    const score = (u: string) => {
      const host = extractHostnameLabel(u).toLowerCase();
      if (host.includes('kinopoisk.ru') || host.includes('shikimori') || host.includes('myshows.me')) return 100;
      if (host.includes('wikipedia.org')) return broadQuery ? 75 : 95;
      if (RECON_AUTHORITY_HOSTS.some((h) => host.includes(h))) return 80;
      if (broadQuery && /(?:подборк|лучш|топ|список|дорам|сериал|фильм)/i.test(`${a.title} ${b.title}`)) return 65;
      return 35;
    };
    return score(b.url) - score(a.url);
  });

  const mergedFacts: EntityReconFact[] = [];
  const seenTitles = new Set<string>();
  const pushFact = (fact: EntityReconFact) => {
    const key = fact.title.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!key || seenTitles.has(key)) return;
    seenTitles.add(key);
    mergedFacts.push(fact);
  };

  for (const sf of shikiData.facts) pushFact(sf);
  for (const wf of wikiData.facts) pushFact(wf);
  for (const l of sortedSearx) {
    pushFact({
      source: extractHostnameLabel(l.url),
      title: l.title,
      snippet: l.snippet,
      url: isSafeHttpUrl(l.url) ? l.url : undefined,
    });
    if (mergedFacts.length >= 10) break;
  }

  // Collect verified clickable reference links from authority databases (never LLM-invented URLs!)
  const referenceLinks: SearchReferenceLink[] = [];
  const seenRefUrls = new Set<string>();
  const seenRefSources = new Set<string>();
  for (const f of mergedFacts) {
    if (!f.url || !isSafeHttpUrl(f.url)) continue;
    const host = extractHostnameLabel(f.url).toLowerCase();
    const isAuthority = RECON_AUTHORITY_HOSTS.some((h) => host.includes(h));
    if (!isAuthority) continue;
    if (/\/name\/\d+/i.test(f.url)) continue;
    const normUrl = f.url.toLowerCase().replace(/\/+$/, '');
    const sourceLabel = formatReconSourceLabel(f.source || host);
    if (seenRefUrls.has(normUrl) || seenRefSources.has(sourceLabel)) continue;
    seenRefUrls.add(normUrl);
    seenRefSources.add(sourceLabel);
    referenceLinks.push({
      title: f.title.slice(0, 90),
      url: f.url,
      source: sourceLabel,
    });
    if (referenceLinks.length >= 4) break;
  }

  // Collect clean resolved media titles from Shikimori + Wikipedia + authority cinema/anime sites
  const resolvedTitles: string[] = [...shikiData.resolvedTitles, ...wikiData.resolvedTitles];
  const seenResolved = new Set<string>(resolvedTitles.map(normalizeReconText));
  for (const l of sortedSearx) {
    const host = extractHostnameLabel(l.url).toLowerCase();
    if (!RECON_AUTHORITY_HOSTS.some((h) => host.includes(h))) continue;
    if (
      /список\s+(?:эпизодов|серий|персонажей)|значения|подборк|лучших|топ\s+\d|\d+\s*сери[яи]\s*\d+\s*сезон|сезон\s*\d+\s*сери[яи]\s*\d/i.test(
        l.title,
      )
    ) {
      continue;
    }
    if (
      l.snippet &&
      /(?:(?:^|[^а-яё])род\.\s*\d{1,2}\s+[а-яё]+\s+\d{4}|(?:китайск|корейск|южнокорейск|японск|американск|российск|британск)[а-яё]*\s+(?:акт[её]р|актрис|модел|пев[ец]|певиц))/i.test(
        l.snippet,
      )
    ) {
      continue;
    }
    if (/\/name\/\d+/i.test(l.url)) {
      continue;
    }
    const extracted = extractCleanMediaTitleFromReconTitle(l.title);
    if (isGenericEncyclopediaTitle(extracted)) continue;
    const key = normalizeReconText(extracted);
    if (
      extracted.length >= 2 &&
      extracted.length <= 75 &&
      key &&
      !seenResolved.has(key) &&
      !isFreeFormDescriptiveQuery(extracted) &&
      !isBroadOrAmbiguousQuery(extracted)
    ) {
      seenResolved.add(key);
      resolvedTitles.push(extracted);
      if (resolvedTitles.length >= 5) break;
    }
  }

  return {
    facts: mergedFacts.slice(0, 10),
    inferredTypeHint: inferMediaTypeFromReconFacts(mergedFacts),
    dossierSummary: wikiData.dossierSummary,
    resolvedTitles: resolvedTitles.length > 0 ? resolvedTitles : undefined,
    referenceLinks: referenceLinks.length > 0 ? referenceLinks : undefined,
    releaseHint: shikiData.releaseHint,
  };
}

const NON_STILL_FRAME_RE =
  /(?:прохождение|gameplay|walkthrough|летсплей|let'?s\s+play|обзор|разбор|реакц|стрим|стример|vkplay|twitch|твич|трейлер|trailer|клип\s+(?:к|на)|игра\s+по|euronews|новости|маги[яию]|астральн|shorts|tiktok|измен[аыуе]|подруг|подборка|топ[\s-]?\d+|прям(?:ая|ой)\s+(?:трансляци|эфир)|интервью|бэкстейдж|backstage|фанкам|опенинг|эндинг|саундтрек|\bost\b|amv|edit|эдит)/i;

const NON_STILL_CHANNEL_RE =
  /(?:euronews|новости|news|маги[яи]|астрал|vkplay|vk[\s_-]?play|стример|twitch|твич|shorts|tiktok|обзор|реакц|клип)/i;

export function suggestionMatchesCandidateTitle(
  suggestion: Pick<TitleSuggestionCard, 'title' | 'originalTitle'>,
  candidateTitle: string,
): boolean {
  const hay = normalizeReconText(candidateTitle);
  if (!hay) return false;
  const hayWords = hay.split(' ').filter(Boolean);
  const check = (title?: string) => {
    if (!title) return false;
    const tokens = normalizeReconText(title)
      .split(' ')
      .filter((w) => w.length >= 3);
    if (tokens.length === 0) return false;
    const stems = tokens.map(stemToken);
    const matched = tokens.filter((t, i) => reconTokenMatchesWords(t, stems[i], hayWords)).length;
    const minRequired =
      tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.75);
    return matched >= minRequired;
  };
  return check(suggestion.title) || check(suggestion.originalTitle);
}

const WIKI_MEDIA_CONFIRM_RE =
  /(?:телесериал|мини-сериал|сериал|дорама|лакорн|фильм|кинофильм|мультфильм|мультсериал|аниме|дунхуа|манга|маньхуа|ранобэ|веб-роман|tv\s+series|television\s+series|drama|anime|manga|animated|film|movie|sitcom)/i;

const WIKI_NON_MEDIA_REJECT_RE =
  /(?:приветств|жест|ритуал|политик|президент|министр|депутат|учёный|акт[её]р|актриса|певец|певица|город\s+в|река\s+в|деревня|значения|дисамбиг)/i;

async function fetchWikipediaImageForTitle(
  card: Pick<TitleSuggestionCard, 'title' | 'originalTitle' | 'contentType' | 'country' | 'year'>,
  lang: 'ru' | 'en',
): Promise<{ poster?: string; description?: string; verifiedMedia?: boolean }> {
  try {
    const rawTitle = lang === 'ru' ? card.title : card.originalTitle || card.title;
    if (!rawTitle) return {};
    const wikiHeaders = {
      Accept: 'application/json',
      'User-Agent': 'VideoCatalogRecon/1.0 (https://localhost; media-stills)',
    };
    const isAsianDorama =
      card.contentType === 'series' &&
      /(?:китай|корея|япония|таиланд|тайвань)/i.test(card.country || '');
    const suffix =
      lang === 'ru'
        ? card.contentType === 'anime'
          ? ' аниме'
          : card.contentType === 'movie'
            ? ' фильм'
            : card.contentType === 'cartoon'
              ? ' мультфильм'
              : isAsianDorama
                ? ' дорама сериал'
                : card.contentType === 'series'
                  ? ' сериал'
                  : ''
        : card.contentType === 'anime'
          ? ' anime'
          : card.contentType === 'movie'
            ? ' film'
            : card.contentType === 'series'
              ? ' television series'
              : '';

    const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(`${rawTitle}${suffix}`)}&format=json&srlimit=5`;
    const { response } = await safeFetch(searchUrl, { timeoutMs: 2800, headers: wikiHeaders });
    if (!response.ok) return {};
    const data = (await response.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string }> };
    };
    const top = (data.query?.search ?? []).find((item) => {
      if (!item.title) return false;
      if (isGenericEncyclopediaTitle(item.title)) return false;
      const cleanArticleTitle = extractCleanMediaTitleFromReconTitle(item.title);
      if (!suggestionMatchesCandidateTitle(card, cleanArticleTitle || item.title)) return false;
      const snip = stripHtml(item.snippet || '');
      // Must actually look like a media article (never a generic gesture "Рукопожатие" or politician!)
      if (!WIKI_MEDIA_CONFIRM_RE.test(`${item.title} ${snip}`)) return false;
      if (WIKI_NON_MEDIA_REJECT_RE.test(item.title)) return false;
      return true;
    });
    if (!top?.title) return {};

    const slug = encodeURIComponent(top.title.trim().replace(/\s+/g, '_'));
    const { response: sumRes } = await safeFetch(
      `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${slug}`,
      { timeoutMs: 2600, headers: wikiHeaders },
    );
    if (!sumRes.ok) return {};
    const sum = (await sumRes.json()) as {
      title?: string;
      description?: string;
      thumbnail?: { source?: string };
      originalimage?: { source?: string };
      extract?: string;
    };
    const summaryText = `${sum.title || ''} ${sum.description || ''} ${sum.extract || ''}`;
    if (!WIKI_MEDIA_CONFIRM_RE.test(summaryText)) return {};
    // Reject cross-country/cross-type mismatches (e.g. US Oscar movie "Moonlight" for a South Korean dorama!)
    if (
      card.contentType === 'series' &&
      /(?:художественный\s+фильм|американский\s+фильм|american\s+coming-of-age|feature\s+film)/i.test(
        summaryText,
      ) &&
      !/(?:телесериал|сериал|дорама|television\s+series|drama\s+series)/i.test(summaryText)
    ) {
      return {};
    }
    const img = sum.originalimage?.source || sum.thumbnail?.source;
    const cleanImg =
      img &&
      isSafeHttpUrl(img) &&
      !/\.svg(?:$|\?)/i.test(img) &&
      !/flag_of_|coat_of_arms|handshake/i.test(img)
        ? img
        : undefined;
    return {
      poster: cleanImg,
      description:
        lang === 'ru' && typeof sum.extract === 'string' && sum.extract.trim().length >= 35
          ? sum.extract.replace(/\s+/g, ' ').trim().slice(0, 240)
          : undefined,
      verifiedMedia: true,
    };
  } catch {
    return {};
  }
}

async function fetchRutubeFramesForTitle(
  suggestion: TitleSuggestionCard,
  limit = 4,
): Promise<string[]> {
  try {
    const isAsianDorama =
      suggestion.contentType === 'series' &&
      (/(?:китай|корея|япония|таиланд|тайвань)/i.test(suggestion.country || '') ||
        /дорам/i.test(`${suggestion.searchQuery} ${suggestion.description}`));
    const querySuffix =
      suggestion.contentType === 'anime'
        ? ' аниме 1 серия'
        : suggestion.contentType === 'movie'
          ? ' фильм'
          : suggestion.contentType === 'cartoon'
            ? ' мультфильм'
            : isAsianDorama
              ? ' дорама 1 серия'
              : suggestion.contentType === 'series'
                ? ' сериал 1 серия'
                : '';
    const q = `${suggestion.title}${querySuffix}`.trim();
    const { response } = await safeFetch(
      `https://rutube.ru/api/search/video/?query=${encodeURIComponent(q)}&page_size=10&format=json`,
      { timeoutMs: 3200 },
    );
    if (!response.ok) return [];
    const data = (await response.json()) as {
      results?: Array<{
        title?: string;
        thumbnail_url?: string;
        duration?: number;
        author?: { name?: string };
      }>;
    };
    const ANIME_FRAME_RE =
      /(?:^|[^a-zа-яё0-9])(?:аниме(?:-[a-zа-яё]+)?|anime|дунхуа|donghua|мультфильм|мультсериал|ова|ova|amv)(?=$|[^a-zа-яё0-9])/i;
    const DORAMA_FRAME_RE =
      /(?:^|[^a-zа-яё0-9])(?:дорам[аыуе]?|dorama|kdrama|cdrama|лакорн)(?=$|[^a-zа-яё0-9])/i;
    const frames: string[] = [];
    const seen = new Set<string>();
    for (const item of data.results ?? []) {
      if (!item.thumbnail_url || !isSafeHttpUrl(item.thumbnail_url)) continue;
      if (item.title && NON_STILL_FRAME_RE.test(item.title)) continue;
      if (item.author?.name && NON_STILL_CHANNEL_RE.test(item.author.name)) continue;
      if (suggestion.contentType === 'series' && item.title && ANIME_FRAME_RE.test(item.title)) continue;
      if (suggestion.contentType === 'anime' && item.title && DORAMA_FRAME_RE.test(item.title)) continue;
      if (item.title && !suggestionMatchesCandidateTitle(suggestion, item.title)) continue;
      // Require full episodes / full movies (>= 10 min) so 2-minute TikTok memes, news clips, and shorts NEVER become frames!
      if (typeof item.duration !== 'number' || item.duration < 600) continue;
      const key = item.thumbnail_url.split('?')[0].toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      frames.push(item.thumbnail_url);
      if (frames.length >= limit) break;
    }
    return frames;
  } catch {
    return [];
  }
}

const PLACEHOLDER_IMAGE_URL_RE =
  /(?:\/missing_(?:original|preview|x96|x48|main)|\/assets\/globals\/missing|no[-_]?image|no[-_]?poster|placeholder|default[-_]?avatar|\/404\.(?:jpg|jpeg|png|webp))/i;

export function isRealMediaImageUrl(url?: string): boolean {
  if (!url || !isSafeHttpUrl(url)) return false;
  return !PLACEHOLDER_IMAGE_URL_RE.test(url);
}

async function fetchShikimoriFramesForAnime(
  suggestion: TitleSuggestionCard,
): Promise<{ poster?: string; frames: string[]; verifiedMedia?: boolean }> {
  try {
    const q = suggestion.originalTitle || suggestion.title;
    const { response } = await safeFetch(
      `https://shikimori.one/api/animes?search=${encodeURIComponent(q)}&limit=4`,
      { timeoutMs: 3000 },
    );
    if (!response.ok) return { frames: [] };
    const list = (await response.json()) as Array<{
      id?: number;
      name?: string;
      russian?: string;
      image?: { original?: string; preview?: string };
    }>;
    // Strictly verify the Shikimori entry actually matches the suggested title!
    const match = list.find(
      (entry) =>
        entry.id &&
        suggestionMatchesCandidateTitle(suggestion, `${entry.russian || ''} ${entry.name || ''}`),
    );
    if (!match?.id) return { frames: [] };
    const rawPoster = match.image?.original || match.image?.preview;
    const poster = rawPoster
      ? rawPoster.startsWith('http')
        ? rawPoster
        : `https://shikimori.one${rawPoster}`
      : undefined;

    const frames: string[] = [];
    try {
      const { response: scrRes } = await safeFetch(
        `https://shikimori.one/api/animes/${match.id}/screenshots`,
        { timeoutMs: 2500 },
      );
      if (scrRes.ok) {
        const shots = (await scrRes.json()) as Array<{ original?: string; preview?: string }>;
        for (const s of shots.slice(0, 3)) {
          const raw = s.original || s.preview;
          if (!raw) continue;
          const url = raw.startsWith('http') ? raw : `https://shikimori.one${raw}`;
          if (isRealMediaImageUrl(url)) frames.push(url);
        }
      }
    } catch {
      // Poster is still useful
    }

    return {
      poster: isRealMediaImageUrl(poster) ? poster : undefined,
      frames,
      verifiedMedia: true,
    };
  } catch {
    return { frames: [] };
  }
}

export function isCandidateSuitableForSuggestionFrame(
  card: Pick<TitleSuggestionCard, 'title' | 'originalTitle' | 'contentType'>,
  cand: Pick<VideoSearchResult, 'title' | 'channel' | 'platform' | 'thumbnail' | 'durationSeconds' | 'hasEpisodes'>,
): boolean {
  if (!isRealMediaImageUrl(cand.thumbnail)) return false;
  if (cand.title && NON_STILL_FRAME_RE.test(cand.title)) return false;
  if (cand.channel && NON_STILL_CHANNEL_RE.test(cand.channel)) return false;
  const ANIME_CAND_RE =
    /(?:^|[^a-zа-яё0-9])(?:аниме(?:-[a-zа-яё]+)?|anime|дунхуа|donghua|мультфильм|мультсериал|ова|ova|amv)(?=$|[^a-zа-яё0-9])/i;
  const DORAMA_CAND_RE =
    /(?:^|[^a-zа-яё0-9])(?:дорам[аыуе]?|dorama|kdrama|cdrama|лакорн)(?=$|[^a-zа-яё0-9])/i;
  const ANIME_PLATFORMS = new Set(['anilibria', 'animevost', 'animego', 'anime365', 'anime']);
  if (card.contentType === 'series') {
    if (ANIME_PLATFORMS.has(cand.platform)) return false;
    if (cand.title && ANIME_CAND_RE.test(cand.title)) return false;
  } else if (card.contentType === 'anime') {
    if (cand.title && DORAMA_CAND_RE.test(cand.title) && !ANIME_CAND_RE.test(cand.title)) return false;
  }
  // Never harvest thumbnails from short clips (< 10 min) unless it's a multi-episode catalog/playlist
  if (!cand.hasEpisodes && !ANIME_PLATFORMS.has(cand.platform)) {
    if (typeof cand.durationSeconds === 'number' && cand.durationSeconds > 0 && cand.durationSeconds < 600) {
      return false;
    }
  }
  if (!suggestionMatchesCandidateTitle(card, cand.title)) return false;
  return true;
}

/**
 * Enriches GigaChat's proposed Title Suggestion Cards (shown BEFORE videos) with verified stills/frames
 * and official posters in parallel from Shikimori (for anime), verified Wikipedia articles, long-form
 * Rutube episodes, and clean video candidates — rejecting news clips, TikTok memes, shorts, and black/junk frames.
 */
export async function enrichTitleSuggestionsWithMedia(
  suggestions: TitleSuggestionCard[],
  videoCandidates: VideoSearchResult[] = [],
  maxItems = 6,
): Promise<TitleSuggestionCard[]> {
  if (suggestions.length === 0) return [];

  const limit = Math.max(1, Math.min(16, Math.floor(maxItems)));
  const enriched = await Promise.all(
    suggestions.slice(0, limit).map(async (card) => {
      const candidateFrames: string[] = [];
      const seenFrameKeys = new Set<string>();
      const pushUnique = (target: string[], rawUrl?: string) => {
        if (!isRealMediaImageUrl(rawUrl)) return;
        const key = rawUrl!.split('?')[0].toLowerCase();
        if (seenFrameKeys.has(key)) return;
        seenFrameKeys.add(key);
        target.push(rawUrl!);
      };

      // 1. Harvest matching thumbnails strictly from verified long-form / playlist candidates
      for (const cand of videoCandidates) {
        if (!isCandidateSuitableForSuggestionFrame(card, cand)) continue;
        pushUnique(candidateFrames, cand.thumbnail);
        if (candidateFrames.length >= 3) break;
      }

      // Check if card looks like anime even if GigaChat mislabeled it as series (e.g. "No Game No Life", "Япония" + "Аниме")
      const looksLikeAnime =
        card.contentType === 'anime' ||
        /(?:аниме|манг|дунхуа|anime)/i.test(`${card.description} ${card.matchReason || ''}`);

      // 2. Fetch official verified posters & clean stills in parallel
      const [animeMedia, wikiRu, rutubeFrames] = await Promise.all([
        looksLikeAnime
          ? fetchShikimoriFramesForAnime(card)
          : Promise.resolve<{ poster?: string; frames: string[]; verifiedMedia?: boolean }>({
              frames: [],
            }),
        fetchWikipediaImageForTitle(card, 'ru'),
        candidateFrames.length < 3
          ? fetchRutubeFramesForTitle(card, 3)
          : Promise.resolve([]),
      ]);

      let posterUrl = animeMedia.poster || wikiRu.poster;
      let verifiedByEncyclopedia = Boolean(animeMedia.verifiedMedia || wikiRu.verifiedMedia);
      if (!posterUrl && card.originalTitle) {
        const wikiEn = await fetchWikipediaImageForTitle(card, 'en');
        if (wikiEn.poster) posterUrl = wikiEn.poster;
        if (wikiEn.verifiedMedia) verifiedByEncyclopedia = true;
      }

      // Assemble final clean frames:
      // Put verified official poster or Shikimori screenshots FIRST so solid-black intro frames from episodes never take slot 1/3!
      const orderedFrames: string[] = [];
      seenFrameKeys.clear();
      if (looksLikeAnime && animeMedia.frames.length > 0) {
        for (const f of animeMedia.frames) pushUnique(orderedFrames, f);
        if (posterUrl) pushUnique(orderedFrames, posterUrl);
      } else {
        if (posterUrl) pushUnique(orderedFrames, posterUrl);
        for (const f of candidateFrames) pushUnique(orderedFrames, f);
        for (const f of rutubeFrames) pushUnique(orderedFrames, f);
      }

      const description =
        card.description && card.description !== 'Подходящий вариант по вашему запросу.'
          ? card.description
          : wikiRu.description || card.description;

      const hasAnyRealEvidence =
        verifiedByEncyclopedia || candidateFrames.length > 0 || rutubeFrames.length > 0;

      return {
        card: {
          ...card,
          contentType: looksLikeAnime ? ('anime' as const) : card.contentType,
          description,
          posterUrl: posterUrl || orderedFrames[0],
          frames: orderedFrames.slice(0, 3),
        },
        verified: hasAnyRealEvidence,
      };
    }),
  );

  // Drop hallucinated titles with zero real encyclopedia/video evidence when we already have >= 2 verified titles!
  const verifiedOnly = enriched.filter((e) => e.verified).map((e) => e.card);
  if (verifiedOnly.length >= 2) {
    return verifiedOnly;
  }
  return enriched.map((e) => e.card);
}

export async function enrichRutubePlaylistCandidate(
  playlistId: string,
  fallbackTitle?: string,
): Promise<VideoSearchResult | null> {
  const canonicalUrl = `https://rutube.ru/plst/${playlistId}/`;
  try {
    const { response } = await safeFetch(
      `https://rutube.ru/api/playlist/custom/${encodeURIComponent(playlistId)}/?format=json`,
      { timeoutMs: 6500 },
    );
    if (!response.ok) return null;
    const meta = (await response.json()) as {
      id?: number;
      title?: string;
      description?: string;
      videos_count?: number;
      thumbnail_url?: string;
    };
    const count =
      typeof meta.videos_count === 'number' && meta.videos_count > 0
        ? meta.videos_count
        : undefined;
    if (meta.videos_count === 0) return null;

    // A 1-video Rutube playlist (common for movies) should be unwrapped into a direct playable Rutube video
    // instead of cluttering the UI as «Плейлист · 1 сер.».
    if (count === 1) {
      try {
        const { response: vRes } = await safeFetch(
          `https://rutube.ru/api/playlist/custom/${encodeURIComponent(playlistId)}/videos/?format=json&page=1`,
          { timeoutMs: 5000 },
        );
        if (vRes.ok) {
          const vData = (await vRes.json()) as {
            results?: Array<{
              id?: string;
              title?: string;
              duration?: number;
              video_url?: string;
              thumbnail_url?: string;
              author?: { name?: string };
            }>;
          };
          const first = vData.results?.[0];
          if (first && (first.id || first.video_url)) {
            if (isRutubePaywallChannel(first.author?.name)) return null;
            if (first.id && !(await checkRutubeVideoPlayable(first.id))) return null;
            const videoUrl =
              first.video_url && isSafeHttpUrl(first.video_url)
                ? first.video_url
                : `https://rutube.ru/video/${first.id}/`;
            const durSec =
              typeof first.duration === 'number' && first.duration > 0 ? first.duration : undefined;
            return {
              id: `rt_${first.id || playlistId}`,
              title: first.title?.trim() || meta.title?.trim() || fallbackTitle || 'Видео на Rutube',
              url: videoUrl,
              platform: 'rutube',
              channel: first.author?.name?.trim() || 'Rutube',
              duration: formatDuration(durSec),
              durationSeconds: durSec,
              thumbnail:
                (first.thumbnail_url && isSafeHttpUrl(first.thumbnail_url)
                  ? first.thumbnail_url
                  : undefined) ||
                (meta.thumbnail_url && isSafeHttpUrl(meta.thumbnail_url)
                  ? meta.thumbnail_url
                  : undefined),
              downloadableHint: 'extractor',
            };
          }
        }
      } catch {
        // Fall through and skip 1-item playlist wrapper
      }
      return null;
    }

    // Verify the playlist actually contains playable (non-geoblocked, non-START/PREMIER paywalled) videos!
    const playlistPlayable = await checkRutubePlaylistPlayable(playlistId);
    if (!playlistPlayable) {
      return null;
    }

    return {
      id: `rt_plst_${playlistId}`,
      title: meta.title?.trim() || fallbackTitle || `Плейлист Rutube #${playlistId}`,
      url: canonicalUrl,
      platform: 'rutube',
      channel: count ? `Плейлист Rutube · ${count} сер.` : 'Плейлист Rutube',
      duration: count ? `${count} сер.` : 'Плейлист',
      thumbnail:
        meta.thumbnail_url && isSafeHttpUrl(meta.thumbnail_url)
          ? meta.thumbnail_url
          : undefined,
      snippet: meta.description?.trim().slice(0, 180),
      episodesCount: count,
      hasEpisodes: true,
      downloadableHint: 'extractor',
      parsedInfo: count ? `Плейлист Rutube: ${count} серий готово к загрузке` : 'Плейлист Rutube с сериями',
    };
  } catch {
    return fallbackTitle
      ? {
          id: `rt_plst_${playlistId}`,
          title: fallbackTitle,
          url: canonicalUrl,
          platform: 'rutube',
          channel: 'Плейлист Rutube',
          duration: 'Плейлист',
          hasEpisodes: true,
          downloadableHint: 'extractor',
          parsedInfo: 'Плейлист Rutube с сериями',
        }
      : null;
  }
}

interface EnrichedLinkBundle {
  primary: VideoSearchResult | null;
  discoveredRutubePlaylists: string[];
}

async function enrichDiscoveredLink(
  link: WebDiscoveryLink,
  enableSmartParse: boolean,
): Promise<EnrichedLinkBundle> {
  if (!isSafeHttpUrl(link.url) || isNonWatchInfoDomain(link.url)) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }

  // 1. Rutube Playlist -> fetch real metadata & episode count so it opens in Episode Picker!
  const rtPlstId = extractRutubePlaylistId(link.url);
  if (rtPlstId) {
    return {
      primary: await enrichRutubePlaylistCandidate(rtPlstId, link.title),
      discoveredRutubePlaylists: [],
    };
  }

  // 2. Single Rutube video -> enrich real duration & thumbnail (skip paywalled / copyright-blocked videos)
  const rtVidId = extractRutubeId(link.url);
  if (rtVidId) {
    try {
      const { response } = await safeFetch(
        `https://rutube.ru/api/video/${rtVidId}/?format=json`,
        { timeoutMs: 5000 },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          title?: string;
          thumbnail_url?: string;
          duration?: number;
          is_paid?: boolean;
          is_hidden?: boolean;
          is_deleted?: boolean;
          author?: { name?: string };
        };
        const authorName = data.author?.name?.trim() || 'Rutube';
        if (
          data.is_paid === true ||
          data.is_hidden === true ||
          data.is_deleted === true ||
          isRutubePaywallChannel(authorName)
        ) {
          return { primary: null, discoveredRutubePlaylists: [] };
        }
        const playable = await checkRutubeVideoPlayable(rtVidId);
        if (!playable) {
          return { primary: null, discoveredRutubePlaylists: [] };
        }
        const durSec =
          typeof data.duration === 'number' && data.duration > 0 ? data.duration : undefined;
        return {
          primary: {
            id: `rt_${rtVidId}`,
            title: data.title?.trim() || link.title,
            url: `https://rutube.ru/video/${rtVidId}/`,
            platform: 'rutube',
            channel: authorName,
            duration: formatDuration(durSec),
            durationSeconds: durSec,
            thumbnail:
              data.thumbnail_url && isSafeHttpUrl(data.thumbnail_url)
                ? data.thumbnail_url
                : undefined,
            snippet: link.snippet,
            downloadableHint: 'extractor',
          },
          discoveredRutubePlaylists: [],
        };
      }
    } catch {
      // Fall through
    }
  }

  const platform = detectPlatform(link.url);
  const hostLabel = extractHostnameLabel(link.url);

  // Skip raw YouTube channels/profiles
  if (platform === 'youtube' && /\/(?:channel|c|user|@)/i.test(link.url)) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }

  const isExtractorPlatform =
    platform === 'vk' ||
    platform === 'rutube' ||
    platform === 'dailymotion' ||
    platform === 'peertube' ||
    platform === 'archive' ||
    platform === 'anilibria' ||
    platform === 'animevost' ||
    platform === 'anime365' ||
    (platform === 'anime' && hostLabel.toLowerCase().includes('yummy'));

  // 3. Smart HTML Parsing for discovered websites:
  // This app exists so the user watches & downloads AD-FREE IN-APP without ever visiting external ad sites!
  // Therefore we ONLY harvest real in-app playable media from external web pages:
  //   (a) Rutube playlists embedded/linked on the page
  //   (b) Embedded Rutube/VK/Dailymotion players -> converted into direct in-app playable cards
  //   (c) Verified PlayerJS playlists with >= 3 directly downloadable MP4/HLS episodes
  // External JS-player / ad-site pages ("Открыть сайт" / "Плеер на сайте" / "Онлайн-сайт") are NEVER emitted!
  if (platform === 'web' && enableSmartParse) {
    const parsed = await fetchAndSmartParsePage(link.url, { timeoutMs: 5500 });
    if (!parsed || parsed.isBlockedOrError) {
      return { primary: null, discoveredRutubePlaylists: [] };
    }

    const downloadableEpisodes = parsed.episodes.filter((ep) => ep.downloadable);
    if (downloadableEpisodes.length >= 3) {
      const cleanTitle =
        !parsed.isCloudflareProtected &&
        !parsed.isJsShellOrChallenge &&
        parsed.title &&
        parsed.title.length >= 3 &&
        parsed.title !== hostLabel
          ? parsed.title
          : link.title.slice(0, 140);

      return {
        primary: {
          id: `web_${createHash('sha256').update(parsed.url).digest('base64url').slice(0, 16)}`,
          title: cleanTitle,
          url: parsed.url,
          platform: 'web',
          channel: hostLabel,
          duration: `${downloadableEpisodes.length} сер.`,
          thumbnail: parsed.poster,
          snippet: parsed.description || link.snippet,
          episodesCount: downloadableEpisodes.length,
          hasEpisodes: true,
          downloadableHint: 'extractor',
          parsedInfo: `Прямые потоки: ${downloadableEpisodes.length} сер. для просмотра без рекламы`,
        },
        discoveredRutubePlaylists: parsed.rutubePlaylists,
      };
    }

    // If the site embeds a real Rutube or VK player, turn that embed directly into an in-app playable card!
    const embedUrl = parsed.playableEmbeds[0];
    if (embedUrl) {
      const embedPlatform = detectPlatform(embedUrl);
      const hasValidEmbedId =
        (embedPlatform === 'vk' && Boolean(extractVkVideoIds(embedUrl))) ||
        (embedPlatform === 'rutube' &&
          Boolean(extractRutubeId(embedUrl) || extractRutubePlaylistId(embedUrl))) ||
        (embedPlatform === 'dailymotion' && Boolean(extractDailymotionId(embedUrl)));
      if (hasValidEmbedId) {
        const cleanTitle =
          parsed.title && parsed.title.length >= 3 && parsed.title !== hostLabel
            ? parsed.title
            : link.title.slice(0, 140);
        return {
          primary: {
            id: `emb_${createHash('sha256').update(embedUrl).digest('base64url').slice(0, 16)}`,
            title: cleanTitle,
            url: embedUrl,
            platform: embedPlatform,
            channel: `${hostLabel} (${embedPlatform === 'rutube' ? 'Rutube' : embedPlatform === 'vk' ? 'VK' : 'Dailymotion'})`,
            duration: '—',
            thumbnail: parsed.poster,
            snippet: parsed.description || link.snippet,
            downloadableHint: 'extractor',
          },
          discoveredRutubePlaylists: parsed.rutubePlaylists,
        };
      }
    }

    // Do NOT return non-playable external site cards — still return any harvested Rutube playlists!
    return { primary: null, discoveredRutubePlaylists: parsed.rutubePlaylists };
  }

  // Never emit raw non-playable web links ("Открыть сайт")
  if (!isExtractorPlatform) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }

  // Strictly validate extractor platform URLs so landing/catalog/series pages
  // (e.g. vkvideo.ru/series/..., vkvideo.ru/catalog/..., rutube.ru/channel/...)
  // are never emitted as playable cards that fail in the preview player.
  if (platform === 'vk' && !extractVkVideoIds(link.url)) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }
  if (
    platform === 'rutube' &&
    !extractRutubeId(link.url) &&
    !extractRutubePlaylistId(link.url)
  ) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }
  if (platform === 'dailymotion' && !extractDailymotionId(link.url)) {
    return { primary: null, discoveredRutubePlaylists: [] };
  }

  return {
    primary: {
      id: `ext_${createHash('sha256').update(link.url).digest('base64url').slice(0, 16)}`,
      title: link.title.slice(0, 140),
      url: link.url,
      platform,
      channel: hostLabel,
      duration: '—',
      snippet: link.snippet,
      downloadableHint: 'extractor',
    },
    discoveredRutubePlaylists: [],
  };
}

let lastDdgRequestAt = 0;

async function fetchDuckDuckGoLinks(
  query: string,
  includeInfoDomains = false,
): Promise<WebDiscoveryLink[]> {
  const now = Date.now();
  if (now - lastDdgRequestAt < 3500) {
    return [];
  }
  lastDdgRequestAt = now;

  try {
    const { response } = await safeFetch(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`,
      {
        timeoutMs: 5500,
        headers: {
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.5',
        },
      },
    );
    if (response.status !== 200) return [];
    const html = await response.text();
    return parseDuckDuckGoHtmlResults(html, { includeInfoDomains });
  } catch {
    return [];
  }
}

async function resolveGroundingRedirect(uri: string): Promise<string> {
  try {
    const parsed = new URL(uri);
    if (!parsed.hostname.includes('vertexaisearch.cloud.google.com')) {
      return uri;
    }
    const { finalUrl, response } = await safeFetch(uri, {
      method: 'GET',
      timeoutMs: 4500,
      maxRedirects: 5,
    });
    await response.body?.cancel().catch(() => {});
    return isSafeHttpUrl(finalUrl) ? finalUrl : uri;
  } catch {
    return uri;
  }
}

async function discoverLinksViaGoogleSearchIndex(params: {
  canonicalTitle: string;
  originalTitle?: string;
  contentType: MediaContentType;
  webQueries: string[];
  depth: number;
}): Promise<WebDiscoveryLink[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return [];
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const titlePart = `«${params.canonicalTitle}»${params.originalTitle ? ` (${params.originalTitle})` : ''}`;
    const prompt = `Найди реальные сайты просмотра онлайн (включая отдельные фан-сайты этого сериала/фильма) и плейлисты rutube.ru/plst/ для ${titlePart}. Ответь кратко — только ссылки.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: prompt,
      config: {
        systemInstruction:
          'Ты поисковик видеосайтов. Используй Google Search для поиска реальных страниц просмотра и плейлистов rutube.ru/plst/.',
        tools: [{ googleSearch: {} }],
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });

    const rawChunks = (response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []) as Array<{
      web?: { uri?: string; title?: string };
    }>;

    const resolved = await Promise.all(
      rawChunks.slice(0, 12).map(async (chunk) => {
        if (!chunk.web?.uri) return null;
        const url = await resolveGroundingRedirect(chunk.web.uri);
        if (!isSafeHttpUrl(url) || isNonWatchInfoDomain(url)) return null;
        return {
          title: chunk.web.title?.trim() || extractHostnameLabel(url),
          url,
        } as WebDiscoveryLink;
      }),
    );

    return resolved.filter((x): x is WebDiscoveryLink => Boolean(x));
  } catch {
    return [];
  }
}

export interface OpenWebDiscoveryResult {
  candidates: VideoSearchResult[];
  sourcesUsed: string[];
  parsedSitesCount: number;
  parsedWithEpisodesCount: number;
}

const DEDICATED_SERIES_HOST_RE =
  /(?:serial|seasonvar|lordserial|lordfilm|kinogo|rezka|zetfix|fanserials|filmix|lostfilm|doktor-?haus|mentalist|house|hdrezka|kinobar|baskino|gidonline|zagonka|coldfilm|turkru|dorama|animego|anilibria|yummy)/i;

export async function searchOpenWebForMedia(params: {
  canonicalTitle: string;
  originalTitle?: string;
  releaseYear?: string;
  webQueries: string[];
  contentType: MediaContentType;
  depth?: number;
  deep?: boolean;
  maxSitesToParse?: number;
  excludeUrls?: Set<string>;
  onSourceDone?: (sourceName: string, foundCount: number) => void;
  onSmartParseStart?: (sitesCount: number) => void;
  onSmartParseDone?: (checked: number, kept: number, withEpisodes: number) => void;
}): Promise<OpenWebDiscoveryResult> {
  const depth = params.depth ?? 1;
  const deep = params.deep ?? false;
  const exclude = params.excludeUrls ?? new Set<string>();

  const isSeries = params.contentType === 'series';
  const isAnime = params.contentType === 'anime';
  const isCartoon = params.contentType === 'cartoon';
  const isMovie = params.contentType === 'movie';
  const yearSuffix = params.releaseYear ? ` ${params.releaseYear}` : '';

  // Build targeted multi-angle search-engine queries tailored to the web-verified contentType
  const queriesToRun: Array<{ q: string; page: number; offset: number }> = [];
  const addedQ = new Set<string>();
  const pushQuery = (q: string, page: number, offset: number) => {
    const clean = q.trim().replace(/\s+/g, ' ');
    const norm = clean.toLowerCase();
    if (clean.length < 3 || addedQ.has(norm)) return;
    addedQ.add(norm);
    queriesToRun.push({ q: clean, page, offset });
  };

  const basePage = depth >= 3 ? 2 : 1;

  if (isSeries) {
    // 3 surgical high-yield queries rotated across distinct mirrors (avoids triggering burst 429s!)
    pushQuery(
      depth === 1
        ? `${params.canonicalTitle} смотреть онлайн все серии все сезоны сайт`
        : `${params.canonicalTitle} сериал смотреть онлайн бесплатно hd 1080 все сезоны`,
      basePage,
      0,
    );
    pushQuery(
      depth === 1
        ? `${params.canonicalTitle} смотреть онлайн все серии rutube`
        : `${params.canonicalTitle} рутуб плейлист все серии`,
      1,
      1,
    );
    if (params.webQueries[0]) {
      pushQuery(params.webQueries[0], basePage, 2);
    } else if (deep) {
      pushQuery(
        params.originalTitle
          ? `${params.canonicalTitle} ${params.originalTitle} смотреть онлайн все серии`
          : `${params.canonicalTitle} сериал сайт озвучка бесплатно`,
        depth >= 2 ? 2 : 1,
        2,
      );
    }
  } else if (isAnime) {
    pushQuery(`${params.canonicalTitle} смотреть онлайн все серии аниме`, basePage, 0);
    pushQuery(`${params.canonicalTitle} аниме rutube плейлист`, 1, 1);
    if (params.webQueries[0]) pushQuery(params.webQueries[0], basePage, 2);
  } else if (isMovie || isCartoon) {
    pushQuery(
      `${params.canonicalTitle}${yearSuffix} смотреть онлайн бесплатно полностью hd`,
      basePage,
      0,
    );
    pushQuery(`${params.canonicalTitle} смотреть полностью rutube`, 1, 1);
    if (params.webQueries[0]) pushQuery(params.webQueries[0], basePage, 2);
  } else {
    pushQuery(params.webQueries[0] || `${params.canonicalTitle} смотреть онлайн видео`, basePage, 0);
    pushQuery(`${params.canonicalTitle} rutube vk`, 1, 1);
  }

  // Wave 1: Run all targeted SearXNG queries in parallel across rotated mirror pairs + optional Google fallback
  const [searxBatches, googleLinks] = await Promise.all([
    Promise.all(queriesToRun.map((item) => fetchSearxngLinks(item.q, item.page, item.offset))),
    discoverLinksViaGoogleSearchIndex({
      canonicalTitle: params.canonicalTitle,
      originalTitle: params.originalTitle,
      contentType: params.contentType,
      webQueries: params.webQueries,
      depth,
    }),
  ]);

  let allRaw: WebDiscoveryLink[] = [...searxBatches.flat(), ...googleLinks];

  // Adaptive Wave 2 in deep mode: if Wave 1 found fewer than 6 unique web domains, run a broader page-2 pass
  if (deep && (isSeries || isMovie || isAnime || isCartoon)) {
    const wave1WebHosts = new Set(
      allRaw
        .filter((l) => detectPlatform(l.url) === 'web')
        .map((l) => extractHostnameLabel(l.url).toLowerCase()),
    );
    if (wave1WebHosts.size < 6) {
      const wave2Query = isSeries
        ? `${params.canonicalTitle} смотреть онлайн бесплатно сайт`
        : `${params.canonicalTitle} смотреть онлайн бесплатно`;
      const extra = await fetchSearxngLinks(wave2Query, 2, 5);
      allRaw = [...allRaw, ...extra];
    }
  }

  const mergedLinks: WebDiscoveryLink[] = [];
  const seenUrls = new Set<string>();

  // Rank links before smart-parsing: for series, boost dedicated series sites & Rutube playlists equally!
  allRaw.sort((a, b) => {
    const score = (link: WebDiscoveryLink) => {
      if (extractRutubePlaylistId(link.url)) return isSeries ? 95 : 90;
      if (detectPlatform(link.url) === 'web') {
        const host = extractHostnameLabel(link.url).toLowerCase();
        let s = isSeries ? 80 : 65;
        if (DEDICATED_SERIES_HOST_RE.test(host)) s += 20;
        if (/все\s+серии|сезон|смотреть\s+онлайн/i.test(`${link.title} ${link.snippet || ''}`)) {
          s += 8;
        }
        return s;
      }
      return 40;
    };
    return score(b) - score(a);
  });

  const maxLinks = deep ? 28 : 18;
  const parseBudgetMax = Math.min(deep ? 20 : 12, params.maxSitesToParse ?? Infinity);

  const hostCounts = new Map<string, number>();
  for (const link of allRaw) {
    const key = link.url.toLowerCase().replace(/\/+$/, '');
    if (seenUrls.has(key) || exclude.has(key) || exclude.has(link.url.toLowerCase())) {
      continue;
    }
    const host = extractHostnameLabel(link.url);
    const isRutube = host.includes('rutube.ru');
    const maxPerHost = isRutube ? 4 : 1;
    const count = hostCounts.get(host) ?? 0;
    if (count >= maxPerHost) continue;

    hostCounts.set(host, count + 1);
    seenUrls.add(key);
    mergedLinks.push(link);
    if (mergedLinks.length >= maxLinks) break;
  }

  const webLinksCount = mergedLinks.filter((l) => detectPlatform(l.url) === 'web').length;
  const plannedParseCount = Math.min(parseBudgetMax, webLinksCount);
  if (plannedParseCount > 0) {
    params.onSmartParseStart?.(plannedParseCount);
  }

  // Smart-parse up to 20 discovered web pages in parallel (extracting posters, players, dubbings, and episode lists!)
  let webParseBudget = parseBudgetMax;
  const bundles = await Promise.all(
    mergedLinks.map((link) => {
      const isWeb = detectPlatform(link.url) === 'web';
      const allowSmartParse = isWeb && webParseBudget-- > 0;
      return enrichDiscoveredLink(link, allowSmartParse);
    }),
  );

  const candidates: VideoSearchResult[] = [];
  const addedKeys = new Set<string>();
  const extraRutubePlaylistIds = new Set<string>();

  for (const bundle of bundles) {
    for (const plstUrl of bundle.discoveredRutubePlaylists) {
      const id = extractRutubePlaylistId(plstUrl);
      if (id) extraRutubePlaylistIds.add(id);
    }
    if (bundle.primary) {
      const key = bundle.primary.url.toLowerCase().replace(/\/+$/, '');
      if (!addedKeys.has(key) && !exclude.has(key)) {
        addedKeys.add(key);
        candidates.push(bundle.primary);
      }
    }
  }

  // Enrich any Rutube playlists discovered INSIDE parsed fan sites!
  if (extraRutubePlaylistIds.size > 0) {
    const promoted = await Promise.all(
      Array.from(extraRutubePlaylistIds)
        .slice(0, 4)
        .map((id) => enrichRutubePlaylistCandidate(id)),
    );
    for (const plst of promoted) {
      if (!plst) continue;
      const key = plst.url.toLowerCase().replace(/\/+$/, '');
      if (!addedKeys.has(key) && !exclude.has(key)) {
        addedKeys.add(key);
        candidates.unshift(plst);
      }
    }
  }

  // Content-type-aware sort: for series, rank parsed series sites (with episodes/seasons/players) right at top alongside Rutube playlists
  candidates.sort((a, b) => {
    const score = (item: VideoSearchResult): number => {
      if (item.platform === 'web') {
        const host = extractHostnameLabel(item.url).toLowerCase();
        let s = 55;
        if (item.hasEpisodes && (item.episodesCount ?? 0) >= 5) s += 42;
        else if (item.hasEpisodes) s += 30;
        if (item.downloadableHint === 'extractor') s += 15;
        if (item.parsedInfo?.includes('онлайн-плеер') || item.parsedInfo?.includes('прямой поток')) {
          s += 12;
        }
        if (DEDICATED_SERIES_HOST_RE.test(host)) s += isSeries ? 14 : 6;
        if (item.thumbnail) s += 6;
        return s;
      }
      if (item.platform === 'rutube' && item.hasEpisodes) return 105;
      return 40;
    };
    return score(b) - score(a);
  });

  const webCandidates = candidates.filter((c) => c.platform === 'web');
  const parsedWithEpisodesCount = webCandidates.filter((c) => c.hasEpisodes).length;
  if (plannedParseCount > 0) {
    params.onSmartParseDone?.(
      plannedParseCount,
      webCandidates.length,
      parsedWithEpisodesCount,
    );
  }

  const sourcesUsed: string[] = [];
  const rutubePlaylistsCount = candidates.filter(
    (c) => c.platform === 'rutube' && c.hasEpisodes,
  ).length;

  if (webCandidates.length > 0) {
    sourcesUsed.push('Поисковик + умный парсинг сайтов');
    params.onSourceDone?.('Поисковик + умный парсинг сайтов', webCandidates.length);
  }
  if (rutubePlaylistsCount > 0) {
    sourcesUsed.push('Плейлисты Rutube');
    params.onSourceDone?.('Плейлисты Rutube', rutubePlaylistsCount);
  }

  return {
    candidates,
    sourcesUsed,
    parsedSitesCount: plannedParseCount,
    parsedWithEpisodesCount,
  };
}
