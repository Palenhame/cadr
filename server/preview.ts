import crypto from 'node:crypto';
import type { PreviewInfo } from '../src/shared/types.ts';
import { detectPlatform, formatDuration } from '../src/shared/videoUtils.ts';
import { assertSafeExternalUrl } from './security.ts';
import { extractStreamForUrl } from './videoDownloader.ts';

export interface PreviewSession {
  token: string;
  streamUrl: string;
  kind: 'mp4' | 'hls';
  referer?: string;
  createdAt: number;
}

const PREVIEW_TTL_MS = 20 * 60 * 1000;
const MAX_PREVIEW_SESSIONS = 150;
const sessions = new Map<string, PreviewSession>();

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (now - session.createdAt > PREVIEW_TTL_MS) {
      sessions.delete(token);
    }
  }
  while (sessions.size > MAX_PREVIEW_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

export function getPreviewSession(token: string): PreviewSession | null {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() - session.createdAt > PREVIEW_TTL_MS) {
    sessions.delete(token);
    return null;
  }
  return session;
}

/**
 * Rewrites an HLS playlist (.m3u8) so every segment, sub-playlist, and URI="..." tag
 * routes cleanly through the server-authenticated preview proxy (avoiding browser CORS/Referer blocks).
 */
export function rewriteHlsManifest(
  manifestText: string,
  baseUrl: string,
  token: string,
): string {
  const proxyPrefix = `/api/preview/hls/${encodeURIComponent(token)}?u=`;

  const toProxyUrl = (rawRef: string): string => {
    try {
      const resolved = new URL(rawRef.trim(), baseUrl).toString();
      return `${proxyPrefix}${encodeURIComponent(resolved)}`;
    } catch {
      return rawRef;
    }
  };

  return manifestText
    .split(/\r?\n/)
    .map((rawLine) => {
      const line = rawLine.trim();
      if (!line) return rawLine;
      if (line.startsWith('#')) {
        return rawLine.replace(/URI="([^"]+)"/gi, (_, uri: string) => {
          return `URI="${toProxyUrl(uri)}"`;
        });
      }
      return toProxyUrl(line);
    })
    .join('\n');
}

export async function resolvePreviewSession(
  rawUrl: string,
  signal: AbortSignal,
): Promise<PreviewInfo> {
  await assertSafeExternalUrl(rawUrl);
  pruneExpiredSessions();

  // Extract a fast 480p stream for instant preview scrubbing (falls back to 720p/std automatically)
  const extracted = await extractStreamForUrl(rawUrl, '480p', signal);
  await assertSafeExternalUrl(extracted.streamUrl);

  const token = crypto.randomBytes(16).toString('hex');
  sessions.set(token, {
    token,
    streamUrl: extracted.streamUrl,
    kind: extracted.kind,
    referer: extracted.referer,
    createdAt: Date.now(),
  });

  return {
    token,
    kind: extracted.kind,
    mediaUrl: `/api/preview/media/${token}`,
    title: extracted.title,
    channel: extracted.channel,
    platform: detectPlatform(rawUrl),
    durationSeconds: extracted.durationSeconds,
    durationLabel: formatDuration(extracted.durationSeconds),
    thumbnail: extracted.thumbnail,
    sourceUrl: rawUrl,
  };
}
