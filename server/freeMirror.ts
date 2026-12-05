import type {
  MediaContentType,
  VideoPlatform,
  VideoQuality,
  VideoSearchResult,
} from '../src/shared/types.ts';
import {
  detectPlatform,
  extractRutubeId,
  extractVkVideoIds,
  isSafeHttpUrl,
} from '../src/shared/videoUtils.ts';
import { searchCatalogMirrors, type CatalogMirrorResult } from './catalogMirrors.ts';
import { isRutubePaywallChannel, runDirectMultiSearch } from './directSearch.ts';
import { safeFetch } from './security.ts';
import type { ExtractedStream } from './videoDownloader.ts';
import { searchOpenWebForMedia } from './webDiscovery.ts';

export interface MirrorSearchSpec {
  rawTitle: string;
  baseTitle: string;
  altTitles: string[];
  seasonNumber: number | null;
  episodeNumber: number | null;
  expectedDurationSeconds?: number;
  contentType: MediaContentType;
  directQueries: string[];
  webQueries: string[];
}

export interface FreeMirrorResolution {
  mirrorUrl: string;
  mirrorPlatform: VideoPlatform;
  mirrorTitle: string;
  mirrorChannel: string;
  extracted: ExtractedStream;
  replacedReason: string;
  fallbackEmbedUrl?: string;
}

interface CachedMirrorEntry {
  mirrorUrl: string;
  mirrorPlatform: VideoPlatform;
  mirrorTitle: string;
  mirrorChannel: string;
  fallbackEmbedUrl?: string;
  cachedAt: number;
}

const MIRROR_CACHE_TTL_MS = 30 * 60 * 1000;
const resolvedMirrorCache = new Map<string, CachedMirrorEntry>();

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()[\].,!?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeUrlIdentity(rawUrl: string): string {
  const rt = extractRutubeId(rawUrl);
  if (rt) return `rutube:${rt}`;
  const vk = extractVkVideoIds(rawUrl);
  if (vk) return `vk:${vk.oid}_${vk.id}`;
  return rawUrl.trim().toLowerCase().replace(/^https?:\/\/(m\.|www\.)?/, '').replace(/\/+$/, '');
}

const PAYWALL_OR_BLOCKED_RE =
  /подписк|оформить\s+можно\s+на\s+сайте|subscription|paywall|правообладател|blocking_rule|регион|ограничен|блокир|недоступн|drm|vpn|платн|forbidden|403|404/i;

export function isPaywallOrBlockedError(errorMessage: string): boolean {
  return PAYWALL_OR_BLOCKED_RE.test(errorMessage);
}

const JUNK_MIRROR_TITLE_RE =
  /(?<![a-zа-яё])(?:трейлер|тизер|анонс|обзор|реакци[яию]|разбор|нарезк[аи]|клип|музык[аи]|ost|amv|edit|shorts|подпишись|стрим|прям(?:ой|ая)\s+эфир|бэкстейдж|бихайнд|behind|teaser|trailer|review|reaction|учим\s+китайский|на\s+китайском)(?![a-zа-яё])/i;

const STOP_WORDS = new Set([
  'сериал',
  'дорама',
  'аниме',
  'фильм',
  'мультфильм',
  'сезон',
  'серия',
  'серии',
  'смотреть',
  'онлайн',
  'бесплатно',
  'озвучка',
  'субтитры',
  'полная',
  'версия',
  'видео',
  'от',
  'все',
  'в',
  'на',
  'и',
  'с',
  'по',
  'из',
  'за',
  'для',
  'the',
  'and',
  'of',
  'in',
  'to',
  'hd',
  '1080p',
  '720p',
  '4k',
]);

function extractMeaningfulTokens(text: string): string[] {
  return normalizeText(text)
    .replace(/[-–—:|/]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !STOP_WORDS.has(tok));
}

export function extractSeasonNumberFromTitle(text: string): number | null {
  const m =
    text.match(/(?<![a-zа-яё0-9])(\d{1,2})\s*(?:сезон|сез\b|season)/i) ||
    text.match(/(?:сезон|season)\s*(\d{1,2})(?![a-zа-яё0-9])/i) ||
    text.match(/\bS0?(\d{1,2})E\d{1,3}\b/i);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 40 ? n : null;
}

export function extractEpisodeNumberFromMirrorTitle(text: string): number | null {
  const m =
    text.match(/(?<![a-zа-яё0-9])(\d{1,3})\s*(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)(?![a-zа-яё0-9])/i) ||
    text.match(/(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)\s*№?\s*(\d{1,3})(?![a-zа-яё0-9])/i) ||
    text.match(/\bS\d{1,2}E0?(\d{1,3})\b/i);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 2000 ? n : null;
}

function cleanBaseTitle(raw: string): string {
  // Handle titles like "Менталист (сериал, 2008-2015) — Серия 1 (Менталист 1 сезон 1 серия «Пилот»)"
  let s = raw.trim();
  const dashEpIdx = s.search(/\s+[—–-]\s*(?:сери[яи]|эпизод|episode|\d+\s*сери)/i);
  if (dashEpIdx >= 3) {
    s = s.slice(0, dashEpIdx).trim();
  }
  // Remove parenthetical metadata like "(сериал, 2008-2015)" or "(озвучка ...)"
  s = s.replace(/\s*\([^)]*(?:сериал|фильм|дорама|аниме|озвучк|субтитр|19\d{2}|20\d{2}|pilot|пилот)[^)]*\)/gi, ' ');
  // Remove trailing season / episode / year / quality qualifiers
  s = s
    .replace(
      /[,\s/|-]*(?:\d{1,2}\s*(?:сезон|сез\b|season)|(?:сезон|season)\s*\d{1,2})/gi,
      ' ',
    )
    .replace(
      /[,\s/|-]*(?:\d{1,3}\s*(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)|(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)\s*№?\s*\d{1,3})/gi,
      ' ',
    )
    .replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ')
    .replace(/(?<![a-zа-яё0-9])(?:смотреть\s+онлайн|все\s+серии|полная\s+версия|в\s+высоком\s+качестве|1080p?|720p?|hd|18\+)(?![a-zа-яё0-9])/gi, ' ')
    .replace(/(?<![a-zа-яё0-9])(?:19\d{2}|20\d{2})(?![a-zа-яё0-9])/g, ' ')
    .replace(/^[🎬🔥⭐\s]+/, '')
    .replace(/^(?:дорама|сериал|аниме|фильм|мультфильм)\s+/i, '')
    .replace(/^["«']+|["»']+$/g, '')
    .replace(/[,\s—–-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return s || raw.trim();
}

export function parseMirrorSearchSpec(
  rawTitle: string,
  expectedDurationSeconds?: number,
): MirrorSearchSpec {
  const seasonNumber = extractSeasonNumberFromTitle(rawTitle);
  const episodeNumber = extractEpisodeNumberFromMirrorTitle(rawTitle);
  const baseTitle = cleanBaseTitle(rawTitle);

  const altTitles: string[] = [];
  const seenAlt = new Set<string>([normalizeText(baseTitle)]);

  // Split colon/slash subtitles: "Киберкраш: Влюбиться в твою улыбку" -> ["Влюбиться в твою улыбку", "Киберкраш"]
  const parts = baseTitle
    .split(/\s*[:/|]\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 3);
  if (parts.length >= 2) {
    // Prefer the longer subtitle first (e.g. "Влюбиться в твою улыбку" before "Киберкраш")
    const sortedParts = [...parts].sort((a, b) => b.length - a.length);
    for (const part of sortedParts) {
      const k = normalizeText(part);
      if (k && !seenAlt.has(k)) {
        seenAlt.add(k);
        altTitles.push(part);
      }
    }
  }

  const contentType: MediaContentType =
    /аниме|anime|ова|ova/i.test(rawTitle)
      ? 'anime'
      : episodeNumber !== null || seasonNumber !== null || /сериал|дорама|серия/i.test(rawTitle)
        ? 'series'
        : 'movie';

  const epTag =
    seasonNumber !== null && episodeNumber !== null
      ? `${seasonNumber} сезон ${episodeNumber} серия`
      : episodeNumber !== null
        ? `${episodeNumber} серия`
        : seasonNumber !== null
          ? `${seasonNumber} сезон`
          : '';
  const epShortTag = episodeNumber !== null ? `${episodeNumber} серия` : epTag;

  const directQueries: string[] = [];
  const pushDirect = (q: string) => {
    const clean = q.replace(/\s+/g, ' ').trim();
    if (clean.length < 2) return;
    if (!directQueries.some((x) => normalizeText(x) === normalizeText(clean))) {
      directQueries.push(clean);
    }
  };

  if (altTitles.length > 0 && epShortTag) {
    pushDirect(`${altTitles[0]} ${epShortTag}`);
    pushDirect(`${baseTitle} ${epTag}`.trim());
    if (altTitles[1]) pushDirect(`${altTitles[1]} ${epShortTag}`);
  } else {
    pushDirect(`${baseTitle} ${epTag}`.trim());
    if (epShortTag && epShortTag !== epTag) {
      pushDirect(`${baseTitle} ${epShortTag}`.trim());
    }
  }

  const webQueries: string[] = [];
  const pushWeb = (q: string) => {
    const clean = q.replace(/\s+/g, ' ').trim();
    if (clean.length < 2) return;
    if (!webQueries.some((x) => normalizeText(x) === normalizeText(clean))) {
      webQueries.push(clean);
    }
  };

  const primarySearchTitle = altTitles[0] || baseTitle;
  if (episodeNumber !== null) {
    pushWeb(`${primarySearchTitle} ${episodeNumber} серия озвучка vkvideo`);
    pushWeb(`${baseTitle} ${epShortTag} смотреть онлайн`.trim());
  } else {
    pushWeb(`${baseTitle} смотреть онлайн vkvideo`);
    pushWeb(`${primarySearchTitle} полностью смотреть онлайн`);
  }

  return {
    rawTitle,
    baseTitle,
    altTitles,
    seasonNumber,
    episodeNumber,
    expectedDurationSeconds,
    contentType,
    directQueries: directQueries.slice(0, 3),
    webQueries: webQueries.slice(0, 2),
  };
}

function tokenMatchesCandidate(token: string, normTitle: string): boolean {
  if (normTitle.includes(token)) return true;
  if (token.length >= 6) {
    const stem = token.slice(0, Math.max(5, token.length - 2));
    // Require word-start boundary so "кибер" does NOT falsely match unrelated "кибер-виток" if token was "киберкраш"
    const re = new RegExp(`(?<![a-zа-яё])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
    if (re.test(normTitle)) return true;
  }
  return false;
}

export function scoreMirrorCandidate(
  candidate: VideoSearchResult,
  spec: MirrorSearchSpec,
  blockedUrl: string,
): number {
  if (!candidate.url || !isSafeHttpUrl(candidate.url)) return -1000;

  // Never pick the exact same blocked URL / video ID again
  if (normalizeUrlIdentity(candidate.url) === normalizeUrlIdentity(blockedUrl)) {
    return -1000;
  }

  // Never pick Rutube subscription partner channels (START, PREMIER, etc.)
  if (candidate.platform === 'rutube' && isRutubePaywallChannel(candidate.channel)) {
    return -1000;
  }

  // Skip playlists when we need a single specific episode URL (unless it's an anime release handled elsewhere)
  if (candidate.hasEpisodes && /rutube\.ru\/plst\//i.test(candidate.url)) {
    return -1000;
  }

  const title = candidate.title || '';
  const normTitle = normalizeText(title);

  // Reject trailers, clips, edits, OSTs, reactions, shorts
  if (JUNK_MIRROR_TITLE_RE.test(title)) {
    return -1000;
  }

  // Reject tiny clips when we know the episode/movie duration is >= 18 minutes
  const expectedDur = spec.expectedDurationSeconds ?? (spec.episodeNumber !== null ? 1800 : undefined);
  if (
    typeof candidate.durationSeconds === 'number' &&
    candidate.durationSeconds > 0 &&
    expectedDur &&
    expectedDur >= 1080
  ) {
    const minAcceptable = Math.min(720, Math.round(expectedDur * 0.4));
    if (candidate.durationSeconds < minAcceptable) {
      return -1000;
    }
    // If looking for a single episode (e.g. 45 min), reject giant 5+ hour full-season compilations
    if (spec.episodeNumber !== null && candidate.durationSeconds > Math.max(7200, expectedDur * 2.6)) {
      return -1000;
    }
  }

  // Strict episode-number verification when looking for a specific episode
  const candEp = extractEpisodeNumberFromMirrorTitle(title);
  if (spec.episodeNumber !== null) {
    if (candEp !== null && candEp !== spec.episodeNumber) {
      return -1000;
    }
    // Also reject bare numbers that clearly indicate another episode like "1 серия" or "ep 5"
    if (candEp === null) {
      // Check if the candidate title at least contains the standalone episode number
      const epNumRe = new RegExp(`(?<!\\d)${spec.episodeNumber}(?!\\d)`);
      if (!epNumRe.test(title)) {
        return -500;
      }
    }
  }

  // Strict season verification when candidate explicitly states a conflicting season
  const candSeason = extractSeasonNumberFromTitle(title);
  if (spec.seasonNumber !== null && candSeason !== null && candSeason !== spec.seasonNumber) {
    // Allow multi-season ranges like "1-2 сезон"
    const rangeRe = new RegExp(`${spec.seasonNumber}\\s*[-–—]\\s*\\d|\\d\\s*[-–—]\\s*${spec.seasonNumber}`);
    if (!rangeRe.test(title)) {
      return -1000;
    }
  }

  // Title token matching across baseTitle and altTitles
  const titleVariants = [spec.baseTitle, ...spec.altTitles];
  let bestMatchedTokens = 0;
  let bestVariantRatio = 0;
  let matchedExactFullVariant = false;

  for (const variant of titleVariants) {
    const normVariant = normalizeText(variant);
    if (normVariant.length >= 4 && normTitle.includes(normVariant)) {
      matchedExactFullVariant = true;
    }
    const tokens = extractMeaningfulTokens(variant);
    if (tokens.length === 0) continue;
    const matched = tokens.filter((t) => tokenMatchesCandidate(t, normTitle)).length;
    const ratio = matched / tokens.length;
    if (matched > bestMatchedTokens || (matched === bestMatchedTokens && ratio > bestVariantRatio)) {
      bestMatchedTokens = matched;
      bestVariantRatio = ratio;
    }
  }

  // Must match at least 1 meaningful word from the title (strictly rejects "Кибер-виток / Cyber Coil" for "Киберкраш"!)
  if (bestMatchedTokens === 0 && !matchedExactFullVariant) {
    return -1000;
  }

  // If the title has a single word (e.g. "Менталист"), reject lookalike Russian clones like "Менталистка"!
  const baseTokens = extractMeaningfulTokens(spec.baseTitle);
  if (baseTokens.length === 1 && baseTokens[0].length >= 5) {
    const exactWordRe = new RegExp(
      `(?<![a-zа-яё])${baseTokens[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![а-яё]*к[аиуой])(?![a-zа-яё])`,
      'i',
    );
    if (!exactWordRe.test(normTitle)) {
      return -1000;
    }
  }

  let score = 0;
  if (matchedExactFullVariant) score += 70;
  score += bestMatchedTokens * 28;
  score += Math.round(bestVariantRatio * 40);

  if (spec.episodeNumber !== null && candEp === spec.episodeNumber) {
    score += 130;
  }
  if (spec.seasonNumber !== null && candSeason === spec.seasonNumber) {
    score += 40;
  }
  if (/озвучк|дубляж|dublik|lostfilm|hdrezka|тв3|tv3|1080|720/i.test(title)) {
    score += 18;
  }

  // Prefer close duration match
  if (
    typeof candidate.durationSeconds === 'number' &&
    candidate.durationSeconds > 0 &&
    expectedDur &&
    expectedDur >= 600
  ) {
    const diffRatio = Math.abs(candidate.durationSeconds - expectedDur) / expectedDur;
    if (diffRatio <= 0.25) score += 55;
    else if (diffRatio <= 0.45) score += 25;
  }

  // Prefer fast, reliable ad-free direct stream platforms
  if (candidate.platform === 'vk') score += 35;
  else if (
    candidate.platform === 'animevost' ||
    candidate.platform === 'anilibria' ||
    candidate.platform === 'anime365' ||
    candidate.platform === 'anime'
  ) {
    score += 30;
  } else if (candidate.platform === 'rutube') {
    score += 20;
  } else if (candidate.platform === 'dailymotion' || candidate.platform === 'peertube') {
    score += 15;
  }

  return score;
}

export async function fetchBlockedSourceMetadata(
  blockedUrl: string,
  signal: AbortSignal,
): Promise<{ title?: string; durationSeconds?: number; thumbnail?: string }> {
  const rutubeId = extractRutubeId(blockedUrl);
  if (!rutubeId) return {};

  // /api/video/{id}/ always exposes real title, duration, and thumbnail even for START/PREMIER paywalled videos,
  // whereas /api/play/options/{id}/ omits title/duration when returning a subscription stub.
  try {
    const { response } = await safeFetch(
      `https://rutube.ru/api/video/${rutubeId}/?format=json`,
      { signal, timeoutMs: 6000 },
    );
    if (response.ok) {
      const data = (await response.json()) as {
        title?: string;
        duration?: number;
        thumbnail_url?: string;
      };
      const rawDur =
        typeof data.duration === 'number' && data.duration > 0
          ? Math.round(data.duration / (data.duration > 100000 ? 1000 : 1))
          : undefined;
      if (data.title?.trim()) {
        return {
          title: data.title.trim(),
          durationSeconds: rawDur,
          thumbnail:
            data.thumbnail_url && isSafeHttpUrl(data.thumbnail_url)
              ? data.thumbnail_url
              : undefined,
        };
      }
    }
  } catch {
    // Fall through to play/options fallback
  }

  try {
    const { response } = await safeFetch(
      `https://rutube.ru/api/play/options/${rutubeId}/?format=json&no_404=true&referer=https://rutube.ru`,
      { signal, timeoutMs: 6000 },
    );
    if (!response.ok) return {};
    const data = (await response.json()) as {
      title?: string;
      duration?: number;
      thumbnail_url?: string;
    };
    const rawDur =
      typeof data.duration === 'number' && data.duration > 0
        ? Math.round(data.duration / (data.duration > 100000 ? 1000 : 1))
        : undefined;
    return {
      title: data.title?.trim() || undefined,
      durationSeconds: rawDur,
      thumbnail:
        data.thumbnail_url && isSafeHttpUrl(data.thumbnail_url) ? data.thumbnail_url : undefined,
    };
  } catch {
    return {};
  }
}

export interface FindFreeMirrorDeps {
  searchDirect?: (query: string) => Promise<VideoSearchResult[]>;
  searchOpenWeb?: (spec: MirrorSearchSpec) => Promise<VideoSearchResult[]>;
  searchCatalogMirrors?: (
    spec: MirrorSearchSpec,
    quality: VideoQuality,
    signal: AbortSignal,
  ) => Promise<CatalogMirrorResult | null>;
  extractStream: (
    url: string,
    quality: VideoQuality,
    signal: AbortSignal,
  ) => Promise<ExtractedStream>;
  fetchMetadata?: (
    url: string,
    signal: AbortSignal,
  ) => Promise<{ title?: string; durationSeconds?: number; thumbnail?: string }>;
  bypassCache?: boolean;
}

export async function findFreePlayableMirror(params: {
  blockedUrl: string;
  title?: string;
  durationSeconds?: number;
  requestedQuality: VideoQuality;
  signal: AbortSignal;
  deps: FindFreeMirrorDeps;
}): Promise<FreeMirrorResolution | null> {
  const { blockedUrl, requestedQuality, signal, deps } = params;
  const cacheKey = normalizeUrlIdentity(blockedUrl);

  // Fast path: reuse verified free mirror URL from 30-min cache
  if (!deps.bypassCache) {
    const cached = resolvedMirrorCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < MIRROR_CACHE_TTL_MS) {
      try {
        const extracted = await deps.extractStream(cached.mirrorUrl, requestedQuality, signal);
        return {
          mirrorUrl: cached.mirrorUrl,
          mirrorPlatform: cached.mirrorPlatform,
          mirrorTitle: extracted.title || cached.mirrorTitle,
          mirrorChannel: extracted.channel || cached.mirrorChannel,
          extracted,
          fallbackEmbedUrl: cached.fallbackEmbedUrl,
          replacedReason:
            'Исходный источник ограничен (подписка / правообладатель) — автоматически подключён бесплатный источник без рекламы',
        };
      } catch {
        resolvedMirrorCache.delete(cacheKey);
      }
    }
  }

  let effectiveTitle = params.title?.trim();
  let effectiveDuration = params.durationSeconds;

  if (!effectiveTitle || effectiveTitle === 'Предпросмотр видео' || effectiveTitle === 'Видео') {
    const metaFetcher = deps.fetchMetadata ?? fetchBlockedSourceMetadata;
    const meta = await metaFetcher(blockedUrl, signal);
    if (meta.title) effectiveTitle = meta.title;
    if (!effectiveDuration && meta.durationSeconds) {
      effectiveDuration = meta.durationSeconds;
    }
  }

  if (!effectiveTitle || effectiveTitle.length < 2) {
    return null;
  }

  const spec = parseMirrorSearchSpec(effectiveTitle, effectiveDuration);

  const searchDirectFn =
    deps.searchDirect ??
    (async (q: string) => {
      const res = await runDirectMultiSearch(q, 'priority');
      return res.results;
    });

  const searchOpenWebFn =
    deps.searchOpenWeb ??
    (async (s: MirrorSearchSpec) => {
      const res = await searchOpenWebForMedia({
        webQueries: s.webQueries,
        contentType: s.contentType,
        canonicalTitle: s.baseTitle,
        maxSitesToParse: 6,
      });
      return res.candidates;
    });

  const searchCatalogFn =
    deps.searchCatalogMirrors ??
    (deps.searchDirect || deps.searchOpenWeb
      ? async () => null
      : (s: MirrorSearchSpec, q: VideoQuality, sig: AbortSignal) =>
          searchCatalogMirrors(s, q, sig));

  // Start Russian catalog mirrors (Kinogo/Datavex HLS + Kinovibe MP4) and direct multi-platform search
  // in parallel. Await catalog mirrors first so exact-episode verified streams start in ~1-2 seconds
  // without waiting on slow open-web search-engine timeouts.
  const catalogPromise = searchCatalogFn(spec, requestedQuality, signal).catch(() => null);
  const directPromise = Promise.all(
    spec.directQueries.slice(0, 2).map((q) => searchDirectFn(q).catch(() => [] as VideoSearchResult[])),
  );

  const catalogMirror = await catalogPromise;
  if (signal.aborted) return null;

  // Prefer verified exact-episode Russian catalog mirror (direct HLS/MP4, Russian dubbing, zero paywall)
  if (catalogMirror && isSafeHttpUrl(catalogMirror.extracted.streamUrl)) {
    const mirrorPlatform = detectPlatform(catalogMirror.mirrorUrl);
    if (!deps.bypassCache) {
      resolvedMirrorCache.set(cacheKey, {
        mirrorUrl: catalogMirror.mirrorUrl,
        mirrorPlatform,
        mirrorTitle: catalogMirror.mirrorTitle,
        mirrorChannel: catalogMirror.mirrorChannel,
        fallbackEmbedUrl: catalogMirror.fallbackEmbedUrl,
        cachedAt: Date.now(),
      });
    }
    return {
      mirrorUrl: catalogMirror.mirrorUrl,
      mirrorPlatform,
      mirrorTitle: catalogMirror.mirrorTitle,
      mirrorChannel: catalogMirror.mirrorChannel,
      extracted: catalogMirror.extracted,
      fallbackEmbedUrl: catalogMirror.fallbackEmbedUrl,
      replacedReason:
        'Исходный источник ограничен (подписка / правообладатель) — автоматически подключён бесплатный источник без рекламы',
    };
  }

  const [directBatches, webCandidates] = await Promise.all([
    directPromise,
    searchOpenWebFn(spec).catch(() => [] as VideoSearchResult[]),
  ]);

  if (signal.aborted) return null;

  const allCandidates: VideoSearchResult[] = [];
  const seenIds = new Set<string>([cacheKey]);

  for (const cand of [...directBatches.flat(), ...webCandidates]) {
    const id = normalizeUrlIdentity(cand.url);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    allCandidates.push(cand);
  }

  const ranked = allCandidates
    .map((candidate) => ({
      candidate,
      score: scoreMirrorCandidate(candidate, spec, blockedUrl),
    }))
    .filter((entry) => entry.score >= 50)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  const minExtractedDuration =
    spec.expectedDurationSeconds && spec.expectedDurationSeconds >= 1080
      ? Math.min(720, Math.round(spec.expectedDurationSeconds * 0.4))
      : spec.episodeNumber !== null
        ? 600
        : 0;

  for (const { candidate } of ranked) {
    if (signal.aborted) return null;
    try {
      // Normalize mobile VK URLs (m.vkvideo.ru -> vkvideo.ru) for clean extraction
      const normalizedMirrorUrl = candidate.url.replace(
        /^https?:\/\/m\.vkvideo\.ru\//i,
        'https://vkvideo.ru/',
      );
      const extracted = await deps.extractStream(normalizedMirrorUrl, requestedQuality, signal);
      if (!isSafeHttpUrl(extracted.streamUrl)) continue;

      // Reject short clips whose duration was unknown prior to stream extraction
      if (
        minExtractedDuration > 0 &&
        typeof extracted.durationSeconds === 'number' &&
        extracted.durationSeconds > 0 &&
        extracted.durationSeconds < minExtractedDuration
      ) {
        continue;
      }

      const mirrorPlatform = detectPlatform(normalizedMirrorUrl);
      const mirrorTitle = extracted.title || candidate.title || effectiveTitle;
      const mirrorChannel = extracted.channel || candidate.channel || mirrorPlatform;

      if (!deps.bypassCache) {
        resolvedMirrorCache.set(cacheKey, {
          mirrorUrl: normalizedMirrorUrl,
          mirrorPlatform,
          mirrorTitle,
          mirrorChannel,
          cachedAt: Date.now(),
        });
      }

      return {
        mirrorUrl: normalizedMirrorUrl,
        mirrorPlatform,
        mirrorTitle,
        mirrorChannel,
        extracted,
        replacedReason:
          'Исходный источник ограничен (подписка / правообладатель) — автоматически подключён бесплатный источник без рекламы',
      };
    } catch {
      // Try next ranked mirror candidate
    }
  }

  return null;
}
