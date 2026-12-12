import type { ParsedStreamVariant } from '../src/shared/streamQuality.ts';
import {
  canonicalResolutionHeight,
  formatResolutionHeight,
  selectStreamVariantForQuality,
} from '../src/shared/streamQuality.ts';
import type { VideoQuality } from '../src/shared/types.ts';
import { isSafeHttpUrl } from '../src/shared/videoUtils.ts';
import type { MirrorSearchSpec } from './freeMirror.ts';
import { assertSafeExternalUrl, safeFetch } from './security.ts';
import { resolveHlsVariants, type ExtractedStream } from './videoDownloader.ts';

export interface CatalogSearchHit {
  url: string;
  title: string;
  source: 'kinogo' | 'kinovibe';
}

export interface ParsedDatavexEpisode {
  season: number;
  episode: number;
  hls: string;
  title?: string;
  durationSeconds?: number;
  poster?: string;
  audioNames?: string[];
}

export interface ParsedDatavexStream {
  hlsUrl: string;
  title?: string;
  durationSeconds?: number;
  poster?: string;
  audioNames?: string[];
  season?: number;
  episode?: number;
}

export interface CatalogMirrorResult {
  mirrorUrl: string;
  mirrorTitle: string;
  mirrorChannel: string;
  extracted: ExtractedStream;
  fallbackEmbedUrl?: string;
}

const KINOGO_HOSTS = ['https://kinogo.ec', 'https://kinogo.biz'] as const;
const KINOVIBE_ORIGIN = 'https://kinovibe.cc';

function decodeBasicEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCatalogText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()[\].,!?:;—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CATALOG_STOP_WORDS = new Set([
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
  'все',
  'rus',
  'hd',
  'the',
  'and',
  'of',
  'in',
  'to',
]);

function meaningfulCatalogTokens(raw: string): string[] {
  return normalizeCatalogText(raw)
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !CATALOG_STOP_WORDS.has(tok));
}

function extractSeasonFromCatalogTitle(text: string): number | null {
  const m =
    text.match(/(?<![a-zа-яё0-9])(\d{1,2})\s*(?:сезон|сез\b|season)/i) ||
    text.match(/(?:сезон|season)\s*(\d{1,2})(?![a-zа-яё0-9])/i);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 40 ? n : null;
}

/**
 * Parses Kinogo (DLE) search results HTML into deduplicated film/series hits.
 */
export function parseKinogoSearchHtml(html: string, baseOrigin: string): CatalogSearchHit[] {
  const hits: CatalogSearchHit[] = [];
  const seen = new Set<string>();
  const originHost = baseOrigin.replace(/^https?:\/\//i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const patterns = [
    new RegExp(
      `<div[^>]+class="[^"]*shortstory__title[^"]*"[^>]*>[\\s\\S]*?<a[^>]+href="(https?:\\/\\/${originHost}\\/\\d+[^"]+\\.html)"[^>]*>([\\s\\S]*?)<\\/a>`,
      'gi',
    ),
    new RegExp(
      `<h2[^>]*>\\s*<a[^>]+href="(https?:\\/\\/${originHost}\\/\\d+[^"]+\\.html)"[^>]*>([\\s\\S]*?)<\\/a>`,
      'gi',
    ),
  ];

  for (const re of patterns) {
    for (const match of html.matchAll(re)) {
      const url = match[1]?.trim();
      const title = decodeBasicEntities(match[2] || '');
      if (!url || !title || title.length < 2 || !isSafeHttpUrl(url)) continue;
      if (/^смотреть\s+онлайн$/i.test(title)) continue;
      const key = url.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ url, title, source: 'kinogo' });
    }
    if (hits.length > 0) break;
  }

  return hits;
}

/**
 * Parses Kinovibe (DLE) search results HTML into deduplicated film/series hits.
 */
export function parseKinovibeSearchHtml(html: string): CatalogSearchHit[] {
  const hits: CatalogSearchHit[] = [];
  const seen = new Set<string>();

  const cardRe =
    /<a[^>]+class="[^"]*sres-wrap[^"]*"[^>]+href="(https?:\/\/kinovibe\.cc\/\d+[^"]+\.html)"[^>]*>[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  for (const match of html.matchAll(cardRe)) {
    const url = match[1]?.trim();
    const title = decodeBasicEntities(match[2] || '');
    if (!url || !title || title.length < 2 || !isSafeHttpUrl(url)) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ url, title, source: 'kinovibe' });
  }

  return hits;
}

/**
 * Strictly scores how well a Kinogo/Kinovibe catalog title matches the requested media item.
 */
export function scoreCatalogHit(hitTitle: string, spec: MirrorSearchSpec): number {
  const normHit = normalizeCatalogText(hitTitle);
  if (!normHit) return -1000;

  // Reject making-of / behind-the-scenes / trailers unless explicitly requested
  if (
    /(?:фильм\s+о\s+фильме|бэкстейдж|трейлер|тизер|анонс|о\s+съемках)/i.test(hitTitle) &&
    !/(?:фильм\s+о\s+фильме|бэкстейдж|трейлер)/i.test(spec.rawTitle)
  ) {
    return -1000;
  }

  const variants = [spec.baseTitle, ...spec.altTitles].filter((v) => v.trim().length >= 2);
  let bestMatched = 0;
  let bestRatio = 0;
  let exactPhrase = false;

  // Clean season/year suffix from hitTitle for exact comparison: "Шрек (2001)" -> "шрек"
  const cleanHitCore = normalizeCatalogText(
    hitTitle
      .replace(/\(\s*(?:\d{1,2}\s*сезон|19\d{2}|20\d{2}|[\d\s,-]+)\s*\)/gi, ' ')
      .replace(/\b\d{1,2}\s*сезон\b/gi, ' ')
      .replace(/\b\d{1,3}\s*[-–,]\s*\d{1,3}\s*сери[яий]\b/gi, ' '),
  );

  for (const variant of variants) {
    const normVar = normalizeCatalogText(variant);
    if (!normVar) continue;
    if (normVar.length >= 4 && (normHit.includes(normVar) || cleanHitCore === normVar)) {
      exactPhrase = true;
    }
    const tokens = meaningfulCatalogTokens(variant);
    if (tokens.length === 0) continue;
    const matched = tokens.filter((tok) => {
      if (normHit.includes(tok)) return true;
      if (tok.length >= 6) {
        const stem = tok.slice(0, Math.max(5, tok.length - 2));
        const re = new RegExp(`(?<![a-zа-яё])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
        return re.test(normHit);
      }
      return false;
    }).length;
    const ratio = matched / tokens.length;
    if (matched > bestMatched || (matched === bestMatched && ratio > bestRatio)) {
      bestMatched = matched;
      bestRatio = ratio;
    }
  }

  if (bestMatched === 0 && !exactPhrase) {
    return -1000;
  }

  // Require at least 60% of tokens on multi-word variants (or exact phrase match)
  if (!exactPhrase && bestRatio < 0.6) {
    return -1000;
  }

  // Single-word titles (e.g. "Менталист", "Шрек") must match as an exact whole word, not "Менталистка" or "Шрекенштайн"
  const baseTokens = meaningfulCatalogTokens(spec.baseTitle);
  if (baseTokens.length === 1 && baseTokens[0].length >= 4) {
    const escaped = baseTokens[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactWordRe = new RegExp(`(?<![a-zа-яё])${escaped}(?![a-zа-яё])`, 'i');
    if (!exactWordRe.test(normHit)) {
      return -1000;
    }
  }

  let score = 0;
  if (exactPhrase) score += 90;
  if (variants.some((v) => normalizeCatalogText(v) === cleanHitCore)) {
    score += 75;
  }
  score += bestMatched * 30 + Math.round(bestRatio * 45);

  // Penalize spin-offs / extra subtitle words when searching for a shorter core title (e.g. "Шрек: Хэллоуин" for "Шрек")
  const hitTokens = meaningfulCatalogTokens(cleanHitCore);
  const maxVarTokens = Math.max(1, ...variants.map((v) => meaningfulCatalogTokens(v).length));
  const extraTokens = Math.max(0, hitTokens.length - maxVarTokens);
  if (extraTokens > 0) {
    score -= extraTokens * 22;
  }

  // Season alignment
  const hitSeason = extractSeasonFromCatalogTitle(hitTitle);
  if (spec.seasonNumber !== null && hitSeason !== null) {
    if (hitSeason === spec.seasonNumber) {
      score += 55;
    } else {
      // Kinovibe has separate pages per season, so wrong season on a multi-season page is a strong mismatch
      score -= 120;
    }
  } else if (spec.episodeNumber !== null && hitSeason !== null && spec.seasonNumber === null) {
    if (hitSeason === 1) score += 20;
  }

  return score;
}

/**
 * Extracts a Collaps/Datavex VenomPlayer embed URL from a Kinogo film page HTML.
 */
export function extractDatavexEmbedUrl(pageHtml: string): string | null {
  const m =
    pageHtml.match(/https:\/\/api\.datavex\.ws\/embed\/movie\/\d+(?:\?[^"'\s<>]*)?/i) ||
    pageHtml.match(/https:\/\/(?:api\.)?(?:collaps|apicollaps|embess|datavex)\.[a-z]{2,6}\/embed\/(?:movie|kp)\/\d+(?:\?[^"'\s<>]*)?/i);
  if (!m?.[0]) return null;
  const clean = m[0].replace(/&amp;/g, '&');
  return isSafeHttpUrl(clean) ? clean : null;
}

/**
 * Extracts a balanced JSON array literal starting at the first '[' after `startIndex`.
 */
function extractBalancedJsonArray(source: string, startIndex: number): string | null {
  const openIdx = source.indexOf('[', startIndex);
  if (openIdx < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Parses a Datavex / Collaps VenomPlayer embed HTML (`makePlayer({ ... })`)
 * and resolves the exact HLS `master.m3u8` URL for a requested season/episode or movie.
 */
export function parseDatavexPlayerHtml(
  html: string,
  seasonNumber: number | null,
  episodeNumber: number | null,
): ParsedDatavexStream | null {
  const callIdx = html.lastIndexOf('makePlayer(');
  const body = callIdx >= 0 ? html.slice(callIdx) : html;

  const posterMatch = body.match(/poster\s*:\s*"(https?:\/\/[^"]+)"/i);
  const poster = posterMatch?.[1] && isSafeHttpUrl(posterMatch[1]) ? posterMatch[1] : undefined;

  // 1. Series playlist path (`seasons: [...]`)
  const seasonsKeyMatch = body.match(/seasons\s*:\s*\[/);
  if (seasonsKeyMatch && typeof seasonsKeyMatch.index === 'number') {
    const arrayRaw = extractBalancedJsonArray(body, seasonsKeyMatch.index);
    if (arrayRaw) {
      try {
        const seasons = JSON.parse(arrayRaw) as Array<{
          season?: number | string;
          blocked?: boolean;
          episodes?: Array<{
            episode?: number | string;
            hls?: string;
            duration?: number;
            title?: string;
            audio?: { names?: string[] };
          }>;
        }>;

        if (Array.isArray(seasons) && seasons.length > 0) {
          const targetSeason = seasonNumber ?? 1;
          const matchedSeason =
            seasons.find((s) => Number(s.season) === targetSeason && !s.blocked) ??
            (seasonNumber === null ? seasons.find((s) => !s.blocked) ?? seasons[0] : undefined);

          if (matchedSeason && Array.isArray(matchedSeason.episodes) && matchedSeason.episodes.length > 0) {
            const targetEp = episodeNumber ?? 1;
            const ep = matchedSeason.episodes.find((item) => {
              const epNum = Number(item.episode);
              if (Number.isFinite(epNum) && epNum === targetEp) return true;
              if (typeof item.title === 'string') {
                const tm = item.title.match(/(?<![0-9])(\d{1,3})\s*сери/i);
                if (tm?.[1] && Number(tm[1]) === targetEp) return true;
              }
              return false;
            });

            if (ep?.hls) {
              const cleanHls = ep.hls.replace(/\\\//g, '/').trim();
              if (isSafeHttpUrl(cleanHls)) {
                return {
                  hlsUrl: cleanHls,
                  title: ep.title?.trim() || undefined,
                  durationSeconds:
                    typeof ep.duration === 'number' && ep.duration > 0
                      ? Math.round(ep.duration)
                      : undefined,
                  poster,
                  audioNames: Array.isArray(ep.audio?.names) ? ep.audio.names : undefined,
                  season: Number(matchedSeason.season) || targetSeason,
                  episode: targetEp,
                };
              }
            }
          }
          // If this is clearly a series embed and the requested episode does NOT exist in it, do not return a wrong episode
          if (episodeNumber !== null) {
            return null;
          }
        }
      } catch {
        // Fall through to movie source parsing
      }
    }
  }

  // 2. Single movie path (`source: { hls: "..." }`)
  if (episodeNumber === null) {
    const titleMatch = body.match(/title\s*:\s*"([^"]{1,200})"/i);
    const hlsMatch = body.match(/source\s*:\s*\{[\s\S]{0,600}?hls\s*:\s*"(https?:[^"]+)"/i);
    const audioNamesMatch = body.match(/audio\s*:\s*\{\s*"names"\s*:\s*(\[[^\]]+\])/i);
    let audioNames: string[] | undefined;
    if (audioNamesMatch?.[1]) {
      try {
        const parsed = JSON.parse(audioNamesMatch[1]);
        if (Array.isArray(parsed)) audioNames = parsed.map(String);
      } catch {
        // Ignore
      }
    }
    if (hlsMatch?.[1]) {
      const cleanHls = hlsMatch[1].replace(/\\\//g, '/').trim();
      if (isSafeHttpUrl(cleanHls)) {
        return {
          hlsUrl: cleanHls,
          title: titleMatch?.[1]?.trim() || undefined,
          poster,
          audioNames,
        };
      }
    }
  }

  return null;
}

/**
 * Extracts `Playerjs({ ... file: "..." ... })` configuration from a Kinovibe page.
 */
export function parsePlayerJsConfig(pageHtml: string): { file?: string; title?: string } | null {
  const m = pageHtml.match(/Playerjs\s*\(\s*(\{[\s\S]{10,1600}?\})\s*\)/i);
  if (!m?.[1]) return null;
  const block = m[1];
  const fileMatch = block.match(/(?:^|[,{\s])["']?file["']?\s*:\s*["']([^"']+)["']/i);
  const titleMatch = block.match(/(?:^|[,{\s])["']?title["']?\s*:\s*["']([^"']+)["']/i);
  if (!fileMatch?.[1]) return null;
  return {
    file: fileMatch[1].replace(/\\\//g, '/').trim(),
    title: titleMatch?.[1]?.trim(),
  };
}

/**
 * Parses a Playerjs media string — either a direct URL or `[480p]url,[720p]url` quality list.
 */
export function parsePlayerJsMediaFile(
  rawFile: string,
  quality: VideoQuality,
): {
  streamUrl: string;
  kind: 'mp4' | 'hls';
  variants: ParsedStreamVariant[];
  selectedHeight?: number;
} | null {
  const cleaned = rawFile.replace(/\\\//g, '/').trim();
  if (!cleaned) return null;

  // Playerjs multi-quality format: "[480p]https://...mp4,[720p]https://...mp4"
  const taggedMatches = [...cleaned.matchAll(/\[(\d{3,4})p?\](https?:\/\/[^,\s"']+)/gi)];
  if (taggedMatches.length > 0) {
    const byHeight = new Map<number, ParsedStreamVariant>();
    for (const m of taggedMatches) {
      const height = canonicalResolutionHeight(Number(m[1]));
      const rawUrl = m[2].split(/\s+or\s+/i)[0].trim();
      if (!height || !isSafeHttpUrl(rawUrl)) continue;
      const kind: 'mp4' | 'hls' = /\.m3u8(\?|$)/i.test(rawUrl) ? 'hls' : 'mp4';
      const existing = byHeight.get(height);
      if (!existing) {
        byHeight.set(height, {
          id: `${height}p`,
          label: formatResolutionHeight(height),
          height,
          streamUrl: rawUrl,
          kind,
        });
      }
    }
    const variants = Array.from(byHeight.values()).sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
    if (variants.length > 0) {
      const chosen = selectStreamVariantForQuality(variants, quality) ?? variants[0];
      return {
        streamUrl: chosen.streamUrl,
        kind: chosen.kind,
        variants,
        selectedHeight: chosen.height,
      };
    }
  }

  // Single direct URL (may contain " or " failover separated URLs)
  const firstUrl = cleaned.split(/\s+or\s+/i)[0].trim();
  if (!isSafeHttpUrl(firstUrl)) return null;
  const kind: 'mp4' | 'hls' = /\.m3u8(\?|$)/i.test(firstUrl) ? 'hls' : 'mp4';
  return {
    streamUrl: firstUrl,
    kind,
    variants: [],
  };
}

interface PlayerJsPlaylistNode {
  comment?: string;
  title?: string;
  file?: string;
  folder?: PlayerJsPlaylistNode[];
}

function extractEpisodeNumberFromNode(node: PlayerJsPlaylistNode): number | null {
  const label = `${node.comment || ''} ${node.title || ''}`;
  const m =
    label.match(/(?<![a-zа-яё0-9])(\d{1,3})\s*(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)/i) ||
    label.match(/(?:сери[яиюй]|сер\.?|ep(?:isode)?\.?)\s*№?\s*(\d{1,3})/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 2000) return n;
  }
  if (typeof node.file === 'string') {
    const fm = node.file.match(/\bs\d{1,2}e0?(\d{1,3})\b/i);
    if (fm?.[1]) {
      const n = Number(fm[1]);
      if (Number.isFinite(n) && n >= 1 && n <= 2000) return n;
    }
  }
  return null;
}

/**
 * Picks the exact episode entry from a Playerjs JSON playlist (supporting both flat lists and season folders).
 */
export function pickEpisodeFromPlayerJsPlaylist(
  playlistJson: unknown,
  seasonNumber: number | null,
  episodeNumber: number | null,
): { file: string; comment: string } | null {
  const rawList: PlayerJsPlaylistNode[] = Array.isArray(playlistJson)
    ? playlistJson
    : playlistJson &&
        typeof playlistJson === 'object' &&
        Array.isArray((playlistJson as { playlist?: unknown }).playlist)
      ? ((playlistJson as { playlist: PlayerJsPlaylistNode[] }).playlist)
      : [];

  if (rawList.length === 0) return null;

  // Check if top-level nodes are season/dubbing folders
  const folderNodes = rawList.filter((n) => Array.isArray(n.folder) && n.folder.length > 0);
  const candidateLists: PlayerJsPlaylistNode[][] = [];

  if (folderNodes.length > 0) {
    if (seasonNumber !== null) {
      const matchingSeasonFolders = folderNodes.filter(
        (f) => extractSeasonFromCatalogTitle(`${f.comment || ''} ${f.title || ''}`) === seasonNumber,
      );
      if (matchingSeasonFolders.length > 0) {
        for (const f of matchingSeasonFolders) candidateLists.push(f.folder!);
      }
    }
    for (const f of folderNodes) {
      if (!candidateLists.includes(f.folder!)) {
        candidateLists.push(f.folder!);
      }
    }
  } else {
    candidateLists.push(rawList);
  }

  const targetEp = episodeNumber ?? 1;

  for (const list of candidateLists) {
    // Flatten one additional dubbing-folder nesting level if present
    const leafItems: PlayerJsPlaylistNode[] = [];
    for (const item of list) {
      if (Array.isArray(item.folder) && item.folder.length > 0) {
        leafItems.push(...item.folder);
      } else {
        leafItems.push(item);
      }
    }

    const exact = leafItems.find(
      (item) => typeof item.file === 'string' && extractEpisodeNumberFromNode(item) === targetEp,
    );
    if (exact?.file) {
      return {
        file: exact.file,
        comment: decodeBasicEntities(exact.comment || exact.title || `Серия ${targetEp}`),
      };
    }

    // If looking for a movie / unspecified episode and there's a single playable file
    if (episodeNumber === null && leafItems.length === 1 && leafItems[0]?.file) {
      return {
        file: leafItems[0].file,
        comment: decodeBasicEntities(leafItems[0].comment || leafItems[0].title || ''),
      };
    }
  }

  return null;
}

function parseHashSeasonEpisode(rawUrl: string): {
  cleanUrl: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
} {
  try {
    const parsed = new URL(rawUrl);
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
    const rawS = hashParams.get('season') || parsed.searchParams.get('season');
    const rawE = hashParams.get('episode') || parsed.searchParams.get('episode');
    const seasonNumber = rawS && /^\d{1,2}$/.test(rawS) ? Number(rawS) : null;
    const episodeNumber = rawE && /^\d{1,3}$/.test(rawE) ? Number(rawE) : null;
    parsed.hash = '';
    return { cleanUrl: parsed.toString(), seasonNumber, episodeNumber };
  } catch {
    return { cleanUrl: rawUrl, seasonNumber: null, episodeNumber: null };
  }
}

export function isDatavexEmbedUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return /^(?:api\.)?(?:datavex\.ws|collaps\.org|apicollaps\.cc|embess\.ws)$/i.test(u.hostname) &&
      /^\/embed\/(?:movie|kp)\/\d+/i.test(u.pathname);
  } catch {
    return false;
  }
}

export function isKinovibeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return /(?:^|\.)kinovibe\.cc$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Extracts a verified direct HLS stream from a Datavex/Collaps embed URL
 * (optionally parameterized with `#season=1&episode=24`).
 */
export async function extractDatavexStreamByUrl(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
  referer = 'https://kinogo.ec/',
): Promise<ExtractedStream> {
  const { cleanUrl, seasonNumber, episodeNumber } = parseHashSeasonEpisode(url);
  await assertSafeExternalUrl(cleanUrl);

  const { response } = await safeFetch(cleanUrl, {
    signal,
    timeoutMs: 9000,
    headers: { Referer: referer },
  });
  if (!response.ok) {
    throw new Error(`Плеер Datavex вернул ошибку ${response.status}`);
  }
  const html = await response.text();
  const parsed = parseDatavexPlayerHtml(html, seasonNumber, episodeNumber);
  if (!parsed) {
    throw new Error('Не удалось найти нужную серию в плеере Datavex');
  }

  const embedOrigin = `${new URL(cleanUrl).origin}/`;
  const resolvedHls = await resolveHlsVariants(parsed.hlsUrl, quality, signal, embedOrigin);
  await assertSafeExternalUrl(resolvedHls.streamUrl);

  let prefetchedManifestText =
    resolvedHls.manifestUrl === resolvedHls.streamUrl ? resolvedHls.manifestText : undefined;
  let prefetchedManifestUrl =
    resolvedHls.manifestUrl === resolvedHls.streamUrl ? resolvedHls.manifestUrl : undefined;

  // Only perform a verification fetch if resolveHlsVariants did not already read the target #EXTM3U
  if (!prefetchedManifestText || !prefetchedManifestText.includes('#EXTM3U')) {
    const check = await safeFetch(resolvedHls.streamUrl, {
      signal,
      timeoutMs: 7000,
      headers: { Referer: embedOrigin },
    });
    if (!check.response.ok) {
      await check.response.body?.cancel().catch(() => {});
      throw new Error(`HLS поток Datavex недоступен (${check.response.status})`);
    }
    const checkText = await check.response.text();
    if (!checkText.includes('#EXTM3U')) {
      throw new Error('Поток Datavex вернул некорректный HLS-манифест');
    }
    prefetchedManifestText = checkText;
    prefetchedManifestUrl = check.finalUrl || resolvedHls.streamUrl;
  }

  return {
    streamUrl: resolvedHls.streamUrl,
    kind: 'hls',
    title: parsed.title || 'Видео (бесплатный источник)',
    channel: parsed.audioNames?.[0] ? `Озвучка: ${parsed.audioNames[0]}` : 'Кинокаталог HD',
    durationSeconds: parsed.durationSeconds,
    thumbnail: parsed.poster,
    referer: embedOrigin,
    selectedHeight: resolvedHls.selectedHeight,
    variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    prefetchedManifestText,
    prefetchedManifestUrl,
  };
}

/**
 * Extracts a verified direct MP4/HLS stream from a Kinovibe film/series page URL
 * (optionally parameterized with `#season=1&episode=24`).
 */
export async function extractKinovibeStreamByUrl(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const { cleanUrl, seasonNumber, episodeNumber } = parseHashSeasonEpisode(url);
  await assertSafeExternalUrl(cleanUrl);

  const { response } = await safeFetch(cleanUrl, {
    signal,
    timeoutMs: 9000,
    headers: { Referer: `${KINOVIBE_ORIGIN}/` },
  });
  if (!response.ok) {
    throw new Error(`Kinovibe вернул ошибку ${response.status}`);
  }
  const html = await response.text();
  const cfg = parsePlayerJsConfig(html);
  if (!cfg?.file) {
    throw new Error('Плеер на странице Kinovibe не найден');
  }

  const pageTitleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const pageTitle = pageTitleMatch?.[1] ? decodeBasicEntities(pageTitleMatch[1]) : undefined;
  const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1];
  const poster = ogImg && isSafeHttpUrl(ogImg) ? ogImg : undefined;

  let mediaFileString = cfg.file;
  let episodeComment = '';

  if (/playlist\.php|\.txt(\?|$)|\.json(\?|$)/i.test(cfg.file)) {
    const playlistUrl = new URL(cfg.file, cleanUrl).toString();
    await assertSafeExternalUrl(playlistUrl);
    const plRes = await safeFetch(playlistUrl, {
      signal,
      timeoutMs: 8000,
      headers: { Referer: cleanUrl },
    });
    if (!plRes.response.ok) {
      throw new Error(`Плейлист Kinovibe вернул ошибку ${plRes.response.status}`);
    }
    const plText = await plRes.response.text();
    const plJson = JSON.parse(plText) as unknown;
    const picked = pickEpisodeFromPlayerJsPlaylist(plJson, seasonNumber, episodeNumber);
    if (!picked?.file) {
      throw new Error('Нужная серия не найдена в плейлисте Kinovibe');
    }
    mediaFileString = picked.file;
    episodeComment = picked.comment;
  }

  const parsedMedia = parsePlayerJsMediaFile(mediaFileString, quality);
  if (!parsedMedia) {
    throw new Error('Не удалось извлечь прямую ссылку на видео из Kinovibe');
  }

  let finalStreamUrl = parsedMedia.streamUrl;
  let finalSelectedHeight = parsedMedia.selectedHeight;
  let finalVariants = parsedMedia.variants;

  if (parsedMedia.kind === 'hls') {
    const resolvedHls = await resolveHlsVariants(parsedMedia.streamUrl, quality, signal, cleanUrl);
    finalStreamUrl = resolvedHls.streamUrl;
    finalSelectedHeight = resolvedHls.selectedHeight ?? finalSelectedHeight;
    if (resolvedHls.variants.length > 0) {
      finalVariants = resolvedHls.variants;
    }
  }

  await assertSafeExternalUrl(finalStreamUrl);

  // Verify the direct stream actually responds with 200/206 before returning it
  const headCheck = await safeFetch(finalStreamUrl, {
    method: 'HEAD',
    signal,
    timeoutMs: 7000,
    headers: { Referer: cleanUrl },
  });
  await headCheck.response.body?.cancel().catch(() => {});
  if (!headCheck.response.ok && headCheck.response.status !== 206) {
    throw new Error(`Поток Kinovibe недоступен (${headCheck.response.status})`);
  }

  const combinedTitle = [pageTitle, episodeComment].filter(Boolean).join(' — ') || 'Видео (Kinovibe)';

  return {
    streamUrl: finalStreamUrl,
    kind: parsedMedia.kind,
    title: combinedTitle,
    channel: 'Kinovibe HD',
    thumbnail: poster,
    referer: cleanUrl,
    selectedHeight: finalSelectedHeight,
    variants: finalVariants.length > 0 ? finalVariants : undefined,
  };
}

function buildCatalogQueryCandidates(spec: MirrorSearchSpec): string[] {
  const rawList = [spec.baseTitle, ...spec.altTitles];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const clean = item.replace(/[:/|]+/g, ' ').replace(/\s+/g, ' ').trim();
    const key = normalizeCatalogText(clean);
    if (clean.length < 2 || seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  return unique.slice(0, 2);
}

async function searchKinogoMirror(
  spec: MirrorSearchSpec,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<CatalogMirrorResult | null> {
  const queries = buildCatalogQueryCandidates(spec);
  if (queries.length === 0) return null;

  for (const host of KINOGO_HOSTS) {
    if (signal.aborted) return null;
    const hits: CatalogSearchHit[] = [];
    const seen = new Set<string>();

    const batchResults = await Promise.all(
      queries.map(async (q) => {
        try {
          const url = `${host}/index.php?do=search&subaction=search&story=${encodeURIComponent(q)}`;
          const { response } = await safeFetch(url, { signal, timeoutMs: 6500 });
          if (!response.ok) return [] as CatalogSearchHit[];
          const html = await response.text();
          return parseKinogoSearchHtml(html, host);
        } catch {
          return [] as CatalogSearchHit[];
        }
      }),
    );

    for (const hit of batchResults.flat()) {
      const k = hit.url.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      hits.push(hit);
    }

    const ranked = hits
      .map((hit) => ({ hit, score: scoreCatalogHit(hit.title, spec) }))
      .filter((entry) => entry.score >= 85)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    for (const { hit } of ranked) {
      if (signal.aborted) return null;
      try {
        const { response } = await safeFetch(hit.url, { signal, timeoutMs: 6500 });
        if (!response.ok) continue;
        const pageHtml = await response.text();
        const embedUrl = extractDatavexEmbedUrl(pageHtml);
        if (!embedUrl) continue;

        const hashParts: string[] = [];
        if (spec.seasonNumber !== null) hashParts.push(`season=${spec.seasonNumber}`);
        if (spec.episodeNumber !== null) hashParts.push(`episode=${spec.episodeNumber}`);
        const taggedUrl = hashParts.length > 0 ? `${embedUrl}#${hashParts.join('&')}` : embedUrl;

        const extracted = await extractDatavexStreamByUrl(taggedUrl, quality, signal, `${host}/`);
        const embedQuery = hashParts.length > 0 ? `${embedUrl}${embedUrl.includes('?') ? '&' : '?'}${hashParts.join('&')}` : embedUrl;
        return {
          mirrorUrl: taggedUrl,
          mirrorTitle: extracted.title || hit.title,
          mirrorChannel: extracted.channel || 'Кинокаталог HD',
          extracted,
          fallbackEmbedUrl: embedQuery,
        };
      } catch {
        // Try next ranked hit
      }
    }

    // If this host responded with hits (even if none matched), don't redundantly hammer mirror #2
    if (hits.length > 0) break;
  }

  return null;
}

async function searchKinovibeMirror(
  spec: MirrorSearchSpec,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<CatalogMirrorResult | null> {
  const queries = buildCatalogQueryCandidates(spec);
  if (queries.length === 0) return null;

  const hits: CatalogSearchHit[] = [];
  const seen = new Set<string>();

  const batchResults = await Promise.all(
    queries.map(async (q) => {
      try {
        const url = `${KINOVIBE_ORIGIN}/index.php?do=search&subaction=search&story=${encodeURIComponent(q)}`;
        const { response } = await safeFetch(url, { signal, timeoutMs: 6500 });
        if (!response.ok) return [] as CatalogSearchHit[];
        const html = await response.text();
        return parseKinovibeSearchHtml(html);
      } catch {
        return [] as CatalogSearchHit[];
      }
    }),
  );

  for (const hit of batchResults.flat()) {
    const k = hit.url.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    hits.push(hit);
  }

  const ranked = hits
    .map((hit) => ({ hit, score: scoreCatalogHit(hit.title, spec) }))
    .filter((entry) => entry.score >= 85)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  for (const { hit } of ranked) {
    if (signal.aborted) return null;
    try {
      const hashParts: string[] = [];
      if (spec.seasonNumber !== null) hashParts.push(`season=${spec.seasonNumber}`);
      if (spec.episodeNumber !== null) hashParts.push(`episode=${spec.episodeNumber}`);
      const taggedUrl = hashParts.length > 0 ? `${hit.url}#${hashParts.join('&')}` : hit.url;

      const extracted = await extractKinovibeStreamByUrl(taggedUrl, quality, signal);
      return {
        mirrorUrl: taggedUrl,
        mirrorTitle: extracted.title || hit.title,
        mirrorChannel: extracted.channel || 'Kinovibe HD',
        extracted,
      };
    } catch {
      // Try next ranked hit
    }
  }

  return null;
}

/**
 * Searches free Russian streaming catalogs (Kinogo/Datavex HLS + Kinovibe MP4) in parallel
 * to find an exact, verified, ad-free playable stream for a paywalled or blocked movie/series/episode.
 */
export async function searchCatalogMirrors(
  spec: MirrorSearchSpec,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<CatalogMirrorResult | null> {
  if (signal.aborted) return null;

  const [kinogoRes, kinovibeRes] = await Promise.all([
    searchKinogoMirror(spec, quality, signal).catch(() => null),
    searchKinovibeMirror(spec, quality, signal).catch(() => null),
  ]);

  if (kinogoRes && kinovibeRes) {
    // Prefer higher resolution if known, otherwise Datavex HLS (multi-audio + adaptive)
    const kgH = kinogoRes.extracted.selectedHeight ?? 0;
    const kvH = kinovibeRes.extracted.selectedHeight ?? 0;
    if (kvH > kgH) return kinovibeRes;
    return kinogoRes;
  }

  return kinogoRes ?? kinovibeRes ?? null;
}
