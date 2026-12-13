import type { PreviewSkipSegments } from '../src/shared/types.ts';
import { normalizeSkipSegments } from '../src/shared/playerEnhancements.ts';
import { safeFetch } from './security.ts';

interface ShikimoriAnimeSearchRow {
  id?: number;
  name?: string;
  russian?: string | null;
  kind?: string | null;
  episodes?: number;
}

interface AniSkipResultItem {
  interval?: { startTime?: number; endTime?: number };
  skipType?: string;
  episodeLength?: number;
}

interface AniSkipResponse {
  found?: boolean;
  results?: AniSkipResultItem[];
}

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_CACHE_ENTRIES = 300;
const malIdCache = new Map<string, { malId: number | null; at: number }>();
const skipTimesCache = new Map<string, { segments: PreviewSkipSegments | null; at: number }>();

function pruneCache<V extends { at: number }>(map: Map<string, V>): void {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (now - v.at > CACHE_TTL_MS) map.delete(k);
  }
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeMatchKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

/**
 * Extracts clean anime title search candidates (preferring Latin/Romaji over Russian)
 * from raw titles like `"Вперед! Няруко-сан / Haiyore! Nyaruko-san [1-12 из 12] — Серия 7"`.
 */
export function extractAnimeSearchCandidates(rawTitle: string, originalTitle?: string): string[] {
  const cleanPart = (raw: string): string =>
    raw
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
      .replace(/\s*[—–-]\s*(?:серия|эпизод|episode|ep\.?)\s*\d+.*$/i, '')
      .replace(/\b(?:серия|эпизод|episode)\s*\d+.*$/i, '')
      .replace(/\b(?:1080p|720p|480p|hd|fhd|full\s*hd|озвучка|субтитры|anilibria|animevost|yummyanime)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const candidates: string[] = [];
  const pushUnique = (val: string) => {
    const cleaned = cleanPart(val);
    if (cleaned.length < 2) return;
    const key = normalizeMatchKey(cleaned);
    if (!key) return;
    if (!candidates.some((c) => normalizeMatchKey(c) === key)) {
      candidates.push(cleaned);
    }
  };

  if (originalTitle) {
    for (const part of originalTitle.split('/')) {
      pushUnique(part);
    }
  }
  for (const part of rawTitle.split('/')) {
    pushUnique(part);
  }

  // Prefer Latin/Romaji titles first because Shikimori / MAL match them with near-100% precision
  return candidates.sort((a, b) => {
    const aLatin = /[a-z]{3,}/i.test(a) ? 0 : 1;
    const bLatin = /[a-z]{3,}/i.test(b) ? 0 : 1;
    return aLatin - bLatin;
  });
}

/**
 * Extracts episode number from a URL query param (`?episode=7`) or episode title (`— Серия 7`).
 */
export function extractEpisodeNumberForSkip(url: string, title: string): number | null {
  try {
    const parsed = new URL(url);
    const epParam = parsed.searchParams.get('episode') || parsed.searchParams.get('ep');
    if (epParam) {
      const n = Number(epParam);
      if (Number.isInteger(n) && n > 0 && n <= 2500) return n;
    }
  } catch {
    // Ignore invalid URL
  }
  const match = title.match(/(?:серия|эпизод|episode|ep\.?)\s*(\d{1,4})\b/i);
  if (match?.[1]) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0 && n <= 2500) return n;
  }
  return null;
}

/**
 * Picks the best matching anime from Shikimori search results, preferring exact title match and TV series.
 */
export function pickBestShikimoriAnimeId(
  rows: ShikimoriAnimeSearchRow[],
  query: string,
): number | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const qNorm = normalizeMatchKey(query);
  if (!qNorm) return null;
  const qTokens = qNorm.split(' ').filter((t) => t.length >= 2);
  const queryWantsSpecial = /\b(ova|ona|special|movie|film|спецвыпуск|фильм|ова)\b/i.test(query);

  let bestId: number | null = null;
  let bestScore = -1;

  for (const row of rows) {
    if (!row.id || !Number.isInteger(row.id)) continue;
    const names = [row.name, row.russian]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map(normalizeMatchKey);
    if (names.length === 0) continue;

    let score = 0;
    for (const n of names) {
      if (n === qNorm) {
        score = Math.max(score, 100);
      } else if (n.startsWith(qNorm) || qNorm.startsWith(n)) {
        score = Math.max(score, 78);
      } else if (qTokens.length > 0) {
        const matched = qTokens.filter((t) => n.includes(t)).length;
        const ratio = matched / qTokens.length;
        if (ratio >= 0.7) {
          score = Math.max(score, Math.round(ratio * 65));
        }
      }
    }

    if (score === 0) continue;

    const kind = (row.kind || '').toLowerCase();
    if (!queryWantsSpecial) {
      if (kind === 'tv') score += 18;
      else if (kind === 'special' || kind === 'ova' || kind === 'ona') score -= 12;
    }

    if (score > bestScore) {
      bestScore = score;
      bestId = row.id;
    }
  }

  return bestScore >= 45 ? bestId : null;
}

/**
 * Converts AniSkip v2 response items into normalized `{ opening, ending }` skip segments.
 */
export function parseAniSkipResults(
  results: AniSkipResultItem[] | undefined,
  durationSeconds?: number,
): PreviewSkipSegments | undefined {
  if (!Array.isArray(results) || results.length === 0) return undefined;

  const pickBest = (skipType: 'op' | 'ed'): { start: number; end: number } | undefined => {
    const matching = results.filter(
      (r) =>
        r.skipType === skipType &&
        typeof r.interval?.startTime === 'number' &&
        typeof r.interval?.endTime === 'number' &&
        r.interval.endTime > r.interval.startTime + 5,
    );
    if (matching.length === 0) return undefined;
    matching.sort((a, b) => {
      if (durationSeconds && durationSeconds > 0) {
        const diffA =
          typeof a.episodeLength === 'number' && a.episodeLength > 0
            ? Math.abs(a.episodeLength - durationSeconds)
            : 9999;
        const diffB =
          typeof b.episodeLength === 'number' && b.episodeLength > 0
            ? Math.abs(b.episodeLength - durationSeconds)
            : 9999;
        return diffA - diffB;
      }
      return 0;
    });
    const best = matching[0];
    return {
      start: best.interval!.startTime!,
      end: best.interval!.endTime!,
    };
  };

  return normalizeSkipSegments({
    opening: pickBest('op'),
    ending: pickBest('ed'),
  });
}

async function resolveMalIdViaShikimori(
  candidates: string[],
  signal: AbortSignal,
): Promise<number | null> {
  pruneCache(malIdCache);

  for (const candidate of candidates.slice(0, 2)) {
    const cacheKey = normalizeMatchKey(candidate);
    const cached = malIdCache.get(cacheKey);
    if (cached) {
      if (cached.malId !== null) return cached.malId;
      continue;
    }

    try {
      const searchUrl = `https://shikimori.one/api/animes?search=${encodeURIComponent(candidate)}&limit=6`;
      const { response } = await safeFetch(searchUrl, {
        signal,
        timeoutMs: 2200,
        headers: {
          'User-Agent': 'KadrMediaApp/1.0',
          Accept: 'application/json',
        },
      });
      if (!response.ok) continue;
      const rows = (await response.json()) as ShikimoriAnimeSearchRow[];
      const malId = pickBestShikimoriAnimeId(rows, candidate);
      malIdCache.set(cacheKey, { malId, at: Date.now() });
      if (malId !== null) return malId;
    } catch {
      // Non-fatal: continue to next candidate
    }
  }

  return null;
}

/**
 * Fetches verified crowd-sourced Opening & Ending timestamps from AniSkip API (using Shikimori -> MAL ID).
 * Bounded by a tight timeout (~2.8s total) and cached in RAM so it never delays playback.
 */
export async function fetchVerifiedAnimeSkipSegments(params: {
  title: string;
  originalTitle?: string;
  sourceUrl: string;
  durationSeconds?: number;
  signal?: AbortSignal;
}): Promise<PreviewSkipSegments | undefined> {
  const episodeNumber = extractEpisodeNumberForSkip(params.sourceUrl, params.title);
  if (!episodeNumber) return undefined;

  const candidates = extractAnimeSearchCandidates(params.title, params.originalTitle);
  if (candidates.length === 0) return undefined;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  const onParentAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const malId = await resolveMalIdViaShikimori(candidates, controller.signal);
    if (!malId) return undefined;

    pruneCache(skipTimesCache);
    const skipKey = `${malId}:${episodeNumber}`;
    const cachedSkip = skipTimesCache.get(skipKey);
    if (cachedSkip) {
      return cachedSkip.segments ?? undefined;
    }

    const skipUrl = `https://api.aniskip.com/v2/skip-times/${malId}/${episodeNumber}?types=op&types=ed&episodeLength=0`;
    const { response } = await safeFetch(skipUrl, {
      signal: controller.signal,
      timeoutMs: 2200,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      if (response.status === 404) {
        skipTimesCache.set(skipKey, { segments: null, at: Date.now() });
      }
      return undefined;
    }

    const json = (await response.json()) as AniSkipResponse;
    const segments = parseAniSkipResults(json.results, params.durationSeconds);
    skipTimesCache.set(skipKey, { segments: segments ?? null, at: Date.now() });
    return segments;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}
