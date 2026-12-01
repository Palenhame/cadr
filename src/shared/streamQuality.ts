import type { VideoQuality } from './types';

export interface ParsedStreamVariant {
  id: string;
  label: string;
  height?: number;
  bandwidth?: number;
  kind: 'mp4' | 'hls';
  streamUrl: string;
  fallbackStreamUrls?: string[];
}

/**
 * Formats a pixel height into an honest, standard video resolution label.
 */
export function formatResolutionHeight(height?: number): string {
  if (!height || !Number.isFinite(height) || height <= 0) return 'Авто';
  if (height >= 2000) return '2160p (4K)';
  if (height >= 1350) return '1440p';
  if (height >= 1000) return '1080p';
  if (height >= 680) return '720p';
  if (height >= 520) return '576p';
  if (height >= 440) return '480p';
  if (height >= 320) return '360p';
  if (height >= 210) return '240p';
  return `${Math.round(height)}p`;
}

/**
 * Normalizes a raw pixel height to a canonical bucket (e.g. 1088 -> 1080, 718 -> 720)
 * so duplicate codec/bitrate tracks of the same visual quality collapse cleanly.
 */
export function canonicalResolutionHeight(height?: number): number {
  if (!height || !Number.isFinite(height) || height <= 0) return 0;
  if (height >= 2000) return 2160;
  if (height >= 1350) return 1440;
  if (height >= 1000) return 1080;
  if (height >= 680) return 720;
  if (height >= 520) return 576;
  if (height >= 440) return 480;
  if (height >= 320) return 360;
  if (height >= 210) return 240;
  return Math.round(height);
}

/**
 * Parses an HLS master manifest (#EXT-X-STREAM-INF) into deduplicated quality variants
 * sorted from highest resolution/bandwidth to lowest, preserving backup CDN mirrors per height.
 */
export function parseHlsMasterVariants(
  manifestText: string,
  masterUrl: string,
): ParsedStreamVariant[] {
  if (!manifestText || !manifestText.includes('#EXT-X-STREAM-INF')) {
    return [];
  }

  const lines = manifestText.split(/\r?\n/);
  const raw: Array<{ height: number; bandwidth: number; url: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    // Skip blank/comment lines between EXT-X-STREAM-INF and its URI if any
    let uriLine = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (candidate.startsWith('#')) {
        if (candidate.startsWith('#EXT-X-STREAM-INF:')) break;
        continue;
      }
      uriLine = candidate;
      break;
    }
    if (!uriLine) continue;

    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = line.match(/(?:AVERAGE-)?BANDWIDTH=(\d+)/i);
    const width = resMatch ? Number(resMatch[1]) : 0;
    const rawHeight = resMatch ? Number(resMatch[2]) : 0;
    // Handle portrait/vertical videos by taking the shorter side as nominal quality height
    const nominalHeight =
      width > 0 && rawHeight > 0 ? Math.min(width, rawHeight) : rawHeight;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;

    let absolute: string;
    try {
      absolute = new URL(uriLine, masterUrl).toString();
    } catch {
      continue;
    }

    raw.push({
      height: canonicalResolutionHeight(nominalHeight),
      bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
      url: absolute,
    });
  }

  if (raw.length === 0) return [];

  // Deduplicate by canonical height, keeping the highest-bandwidth stream AND backup CDN mirrors per resolution
  const byBucket = new Map<
    number,
    { height: number; bandwidth: number; url: string; mirrors: string[] }
  >();
  for (const entry of raw) {
    const bucket = entry.height;
    const existing = byBucket.get(bucket);
    if (!existing) {
      byBucket.set(bucket, { ...entry, mirrors: [] });
    } else if (entry.bandwidth > existing.bandwidth) {
      const mirrors = [existing.url, ...existing.mirrors].filter((u) => u !== entry.url);
      byBucket.set(bucket, { ...entry, mirrors: Array.from(new Set(mirrors)).slice(0, 3) });
    } else if (entry.url !== existing.url && !existing.mirrors.includes(entry.url)) {
      if (existing.mirrors.length < 3) {
        existing.mirrors.push(entry.url);
      }
    }
  }

  return Array.from(byBucket.values())
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
    .map((entry, idx) => {
      const id = entry.height > 0 ? `${entry.height}p` : `auto-${idx + 1}`;
      return {
        id,
        label: formatResolutionHeight(entry.height),
        height: entry.height > 0 ? entry.height : undefined,
        bandwidth: entry.bandwidth > 0 ? entry.bandwidth : undefined,
        kind: 'hls' as const,
        streamUrl: entry.url,
        fallbackStreamUrls: entry.mirrors.length > 0 ? entry.mirrors : undefined,
      };
    });
}

/**
 * Deduplicates and sorts a list of stream variants from highest quality to lowest.
 */
export function normalizeStreamVariants(
  variants: ParsedStreamVariant[],
): ParsedStreamVariant[] {
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const deduped: ParsedStreamVariant[] = [];

  const sorted = [...variants].sort(
    (a, b) =>
      (b.height ?? 0) - (a.height ?? 0) ||
      (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );

  for (const item of sorted) {
    if (!item.streamUrl || seenUrls.has(item.streamUrl)) continue;
    const key = item.height ? `${canonicalResolutionHeight(item.height)}p` : item.id;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    seenUrls.add(item.streamUrl);
    const canonH = item.height ? canonicalResolutionHeight(item.height) : undefined;
    deduped.push({
      ...item,
      id: canonH ? `${canonH}p` : item.id,
      height: canonH,
      label: canonH ? formatResolutionHeight(canonH) : item.label,
    });
  }

  return deduped;
}

/**
 * Target max height for a requested VideoQuality preset.
 * 'best' returns Infinity so 1080p, 1440p, and 4K streams are never artificially capped.
 */
export function targetHeightForVideoQuality(quality: VideoQuality): number {
  if (quality === '480p') return 480;
  if (quality === '720p') return 720;
  return Number.POSITIVE_INFINITY;
}

/**
 * Picks the best matching variant for the requested VideoQuality preset.
 */
export function selectStreamVariantForQuality(
  variants: ParsedStreamVariant[],
  quality: VideoQuality,
): ParsedStreamVariant | undefined {
  if (variants.length === 0) return undefined;
  const sorted = normalizeStreamVariants(variants);
  if (quality === 'best') {
    return sorted[0];
  }

  const target = targetHeightForVideoQuality(quality);
  const withinTarget = sorted.filter(
    (v) => typeof v.height === 'number' && v.height > 0 && v.height <= target,
  );
  if (withinTarget.length > 0) {
    return withinTarget[0];
  }

  // If every variant is higher than target (e.g., only 720p and 1080p exist and user asked for 480p),
  // pick the lowest available resolution rather than jumping to 4K.
  const withHeight = sorted.filter((v) => typeof v.height === 'number' && v.height > 0);
  if (withHeight.length > 0) {
    return withHeight[withHeight.length - 1];
  }
  return sorted[0];
}

/**
 * Maps a concrete pixel height to the closest global VideoQuality preset.
 */
export function heightToVideoQualityPreset(height?: number): VideoQuality {
  if (!height || height >= 900) return 'best';
  if (height >= 600) return '720p';
  return '480p';
}
