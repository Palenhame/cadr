import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type {
  DiscoveryChatHistoryTurn,
  EconomyMode,
  SearchClarificationTurn,
  SearchScope,
  SelectedTitlePick,
  VideoPlatform,
  VideoQuality,
  WatchItemKind,
} from './src/shared/types.ts';
import { detectPlatform, isSafeHttpUrl } from './src/shared/videoUtils.ts';
import { runDiscoveryChatTurn } from './server/discoveryChat.ts';
import { fetchReleaseEpisodes } from './server/episodes.ts';
import { searchVideosWithAI } from './server/geminiSearch.ts';
import { getGigaChatConfig } from './server/gigachatSearch.ts';
import {
  createDriveStreamSession,
  deleteDriveFile,
  extractBearerToken,
  fetchDriveMediaRange,
  getDriveStreamSession,
  isValidDriveFileId,
  listDriveOffloadJobs,
  restoreLibraryVideoFromDrive,
  revokeDriveStreamSessions,
  startDriveOffload,
} from './server/googleDrive.ts';
import {
  buildMp4RangeCacheKey,
  buildWarmUrlKey,
  getPreviewSession,
  getWarmPreviewEntry,
  prefetchMp4RangeInBackground,
  prefetchNextHlsSegments,
  prefetchPreviewSession,
  registerHlsPlaylistSegments,
  resolvePreviewSession,
  rewriteHlsManifest,
  setWarmPreviewEntry,
} from './server/preview.ts';
import {
  computeAdaptiveRangeWindow,
  computeNextSequentialRange,
  parseContentRangeTotalBytes,
  WarmMediaCache,
} from './server/streamFastStart.ts';
import {
  assertSafeExternalUrl,
  isValidFavoriteId,
  isValidSafeId,
  isValidWatchHistoryId,
  resolveSafeVideoPath,
  safeFetch,
} from './server/security.ts';
import {
  clearSearchCache,
  deleteFavoriteEntry,
  deleteLibraryVideo,
  deleteWatchHistoryEntry,
  ensureStorageDirs,
  getFavorites,
  getLibraryVideoById,
  getLibraryVideos,
  getTokenStats,
  getWatchHistory,
  updateLibraryVideoProgress,
  upsertFavoriteEntry,
  upsertWatchHistoryEntry,
  VIDEOS_DIR,
} from './server/storage.ts';
import {
  cancelDownloadJob,
  clearFinishedDownloadJobs,
  getDownloadJob,
  listDownloadJobs,
  startVideoDownload,
} from './server/videoDownloader.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  await ensureStorageDirs();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '128kb' }));

  const thumbnailCache = new WarmMediaCache({
    maxTotalBytes: 16 * 1024 * 1024,
    maxEntryBytes: 1 * 1024 * 1024,
    ttlMs: 30 * 60 * 1000,
  });

  const VALID_MEDIA_TYPES = new Set(['movie', 'anime', 'cartoon', 'series', 'video', 'music']);

  const parseSearchDepthAndExcludes = (body: Record<string, unknown>) => {
    const rawDepth = typeof body.depth === 'number' ? Math.floor(body.depth) : 1;
    const depth = Number.isFinite(rawDepth) ? Math.max(1, Math.min(5, rawDepth)) : 1;
    const excludeUrls: string[] = [];
    if (Array.isArray(body.excludeUrls)) {
      for (const item of body.excludeUrls) {
        if (typeof item === 'string') {
          const clean = item.trim();
          if (clean.length > 0 && clean.length <= 500) {
            excludeUrls.push(clean);
          }
        }
        if (excludeUrls.length >= 200) break;
      }
    }
    const clarifications: SearchClarificationTurn[] = [];
    if (Array.isArray(body.clarifications)) {
      for (const entry of body.clarifications) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const question = typeof rec.question === 'string' ? rec.question.trim().slice(0, 240) : '';
        const answer = typeof rec.answer === 'string' ? rec.answer.trim().slice(0, 240) : '';
        if (answer.length > 0) {
          const assistantSummary =
            typeof rec.assistantSummary === 'string' && rec.assistantSummary.trim().length > 0
              ? rec.assistantSummary.trim().slice(0, 320)
              : undefined;
          const shownTitles = Array.isArray(rec.shownTitles)
            ? rec.shownTitles
                .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                .map((t) => t.trim().slice(0, 110))
                .slice(0, 6)
            : undefined;
          const shownVideoTitles = Array.isArray(rec.shownVideoTitles)
            ? rec.shownVideoTitles
                .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                .map((t) => t.trim().slice(0, 120))
                .slice(0, 6)
            : undefined;
          const contentType =
            typeof rec.contentType === 'string' && VALID_MEDIA_TYPES.has(rec.contentType)
              ? (rec.contentType as SearchClarificationTurn['contentType'])
              : undefined;

          clarifications.push({
            question: question || 'Уточнение пользователя',
            answer,
            ...(assistantSummary ? { assistantSummary } : {}),
            ...(shownTitles && shownTitles.length > 0 ? { shownTitles } : {}),
            ...(shownVideoTitles && shownVideoTitles.length > 0 ? { shownVideoTitles } : {}),
            ...(contentType ? { contentType } : {}),
          });
        }
        if (clarifications.length >= 6) break;
      }
    }
    let selectedTitle: SelectedTitlePick | undefined;
    if (body.selectedTitle && typeof body.selectedTitle === 'object') {
      const st = body.selectedTitle as Record<string, unknown>;
      const title = typeof st.title === 'string' ? st.title.trim().slice(0, 140) : '';
      if (title.length >= 2) {
        const originalTitle =
          typeof st.originalTitle === 'string' && st.originalTitle.trim().length > 0
            ? st.originalTitle.trim().slice(0, 140)
            : undefined;
        const contentType =
          typeof st.contentType === 'string' && VALID_MEDIA_TYPES.has(st.contentType)
            ? (st.contentType as SelectedTitlePick['contentType'])
            : undefined;
        const year =
          typeof st.year === 'string' && st.year.trim().length > 0
            ? st.year.trim().slice(0, 24)
            : undefined;
        const country =
          typeof st.country === 'string' && st.country.trim().length > 0
            ? st.country.trim().slice(0, 60)
            : undefined;
        const episodesInfo =
          typeof st.episodesInfo === 'string' && st.episodesInfo.trim().length > 0
            ? st.episodesInfo.trim().slice(0, 60)
            : undefined;
        const description =
          typeof st.description === 'string' && st.description.trim().length > 0
            ? st.description.trim().slice(0, 360)
            : undefined;
        const matchReason =
          typeof st.matchReason === 'string' && st.matchReason.trim().length > 0
            ? st.matchReason.trim().slice(0, 160)
            : undefined;
        const searchQuery =
          typeof st.searchQuery === 'string' && st.searchQuery.trim().length > 0
            ? st.searchQuery.trim().slice(0, 140)
            : undefined;
        selectedTitle = {
          title,
          ...(originalTitle ? { originalTitle } : {}),
          ...(contentType ? { contentType } : {}),
          ...(year ? { year } : {}),
          ...(country ? { country } : {}),
          ...(episodesInfo ? { episodesInfo } : {}),
          ...(description ? { description } : {}),
          ...(matchReason ? { matchReason } : {}),
          ...(searchQuery ? { searchQuery } : {}),
        };
      }
    }
    return { depth, excludeUrls, clarifications, selectedTitle };
  };

  // --- AI Video Search (with VK Video & Rutube Priority + Token Cache) ---
  app.post('/api/search', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      const rawScope = body.scope;
      const scope: SearchScope =
        rawScope === 'vk' ||
        rawScope === 'rutube' ||
        rawScope === 'movies' ||
        rawScope === 'anime' ||
        rawScope === 'all'
          ? rawScope
          : 'priority';
      const economyMode: EconomyMode =
        body.economyMode === 'gigachat'
          ? 'gigachat'
          : body.economyMode === 'gigachat_fast'
            ? 'gigachat_fast'
            : body.economyMode === 'balanced'
              ? 'balanced'
              : body.economyMode === 'direct' || body.economyMode === 'direct_rutube'
                ? 'direct'
                : 'ultra';
      const forceRefresh = body.forceRefresh === true;
      const { depth, excludeUrls, clarifications, selectedTitle } = parseSearchDepthAndExcludes(body);

      if (!query) {
        res.status(400).json({ error: 'Введите запрос для поиска видео' });
        return;
      }

      const result = await searchVideosWithAI({
        query,
        scope,
        economyMode,
        forceRefresh,
        depth,
        excludeUrls,
        clarifications,
        selectedTitle,
      });
      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Ошибка поиска видео через нейросеть';
      const status =
        message.includes('API-ключ') || message.includes('API_KEY')
          ? 503
          : message.includes('429') || message.includes('RESOURCE_EXHAUSTED')
            ? 429
            : 500;
      res.status(status).json({ error: message });
    }
  });

  // --- Dedicated "What to Watch" Discovery Chat Mode ---
  app.post('/api/discovery/chat', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const rawScope = body.scope;
      const scope: SearchScope =
        rawScope === 'vk' ||
        rawScope === 'rutube' ||
        rawScope === 'movies' ||
        rawScope === 'anime' ||
        rawScope === 'all'
          ? rawScope
          : 'priority';

      const messages: DiscoveryChatHistoryTurn[] = [];
      if (Array.isArray(body.messages)) {
        for (const item of body.messages) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const role = rec.role === 'assistant' ? 'assistant' : rec.role === 'user' ? 'user' : null;
          const text = typeof rec.text === 'string' ? rec.text.trim().slice(0, 500) : '';
          if (!role || !text) continue;
          const topTitles = Array.isArray(rec.topTitles)
            ? rec.topTitles
                .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                .map((t) => t.trim().slice(0, 110))
                .slice(0, 6)
            : undefined;
          messages.push({
            role,
            text,
            ...(topTitles && topTitles.length > 0 ? { topTitles } : {}),
          });
          if (messages.length >= 16) break;
        }
      }

      if (messages.length === 0) {
        res.status(400).json({ error: 'Напишите, что вы хотели бы посмотреть' });
        return;
      }

      const sanitizeTitleArray = (raw: unknown, max: number): string[] =>
        Array.isArray(raw)
          ? raw
              .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
              .map((t) => t.trim().slice(0, 110))
              .slice(0, max)
          : [];

      const shownTopTitles = sanitizeTitleArray(body.shownTopTitles, 30);
      const shownSecondaryTitles = sanitizeTitleArray(body.shownSecondaryTitles, 40);

      const result = await runDiscoveryChatTurn({
        messages,
        scope,
        shownTopTitles,
        shownSecondaryTitles,
      });

      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось подобрать тайтлы в чате';
      const status =
        message.includes('API-ключ') || message.includes('API_KEY')
          ? 503
          : message.includes('429') || message.includes('RESOURCE_EXHAUSTED')
            ? 429
            : 500;
      res.status(status).json({ error: message });
    }
  });

  // --- Streaming Search Progress (NDJSON) for GigaChat Deep Search & Live Status ---
  app.post('/api/search/stream', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const rawScope = body.scope;
    const scope: SearchScope =
      rawScope === 'vk' ||
      rawScope === 'rutube' ||
      rawScope === 'movies' ||
      rawScope === 'anime' ||
      rawScope === 'all'
        ? rawScope
        : 'priority';
    const economyMode: EconomyMode =
      body.economyMode === 'gigachat'
        ? 'gigachat'
        : body.economyMode === 'gigachat_fast'
          ? 'gigachat_fast'
          : body.economyMode === 'balanced'
            ? 'balanced'
            : body.economyMode === 'direct' || body.economyMode === 'direct_rutube'
              ? 'direct'
              : 'ultra';
    const forceRefresh = body.forceRefresh === true;
    const { depth, excludeUrls, clarifications, selectedTitle } = parseSearchDepthAndExcludes(body);

    if (!query) {
      res.status(400).json({ error: 'Введите запрос для поиска видео' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    res.on('close', () => {
      closed = true;
    });

    const writeLine = (payload: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`${JSON.stringify(payload)}\n`);
    };

    try {
      const result = await searchVideosWithAI({
        query,
        scope,
        economyMode,
        forceRefresh,
        depth,
        excludeUrls,
        clarifications,
        selectedTitle,
        onProgress: (event) => {
          writeLine({ type: 'progress', event });
        },
      });
      writeLine({ type: 'result', data: result });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Ошибка поиска видео через нейросеть';
      writeLine({ type: 'error', error: message });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // --- Episode List Provider (0 LLM tokens: AniLibria, AnimeVost, YummyAnime) ---
  app.get('/api/episodes', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Укажите ссылку на релиз' });
      return;
    }
    try {
      await assertSafeExternalUrl(rawUrl);
      const payload = await fetchReleaseEpisodes(rawUrl);
      res.json(payload);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить список серий';
      res.status(400).json({ error: message });
    }
  });

  // --- Ad-Free Video Preview (resolve + adaptive Range MP4 proxy + warm-cached HLS proxy) ---
  app.get('/api/preview/prefetch', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl || !isSafeHttpUrl(rawUrl)) {
      res.status(200).json({ ok: false });
      return;
    }

    const rawQuality = typeof req.query.quality === 'string' ? req.query.quality.trim() : '';
    const requestedQuality: VideoQuality =
      rawQuality === '480p' || rawQuality === '720p' ? rawQuality : 'best';
    const hintTitle =
      typeof req.query.title === 'string' && req.query.title.trim().length > 0
        ? req.query.title.trim().slice(0, 200)
        : undefined;
    const rawDuration = typeof req.query.duration === 'string' ? Number(req.query.duration) : NaN;
    const hintDuration =
      Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration < 86400
        ? Math.round(rawDuration)
        : undefined;
    const rawStart = typeof req.query.start === 'string' ? Number(req.query.start) : NaN;
    const hintStart =
      Number.isFinite(rawStart) && rawStart > 0 && rawStart < 86400
        ? Math.floor(rawStart)
        : undefined;

    try {
      await assertSafeExternalUrl(rawUrl);
      const started = prefetchPreviewSession(rawUrl, requestedQuality, {
        title: hintTitle,
        durationSeconds: hintDuration,
        startSeconds: hintStart,
      });
      res.status(202).json({ ok: true, started });
    } catch {
      res.status(200).json({ ok: false });
    }
  });

  app.get('/api/preview/resolve', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Укажите ссылку на видео для предпросмотра' });
      return;
    }

    const rawQuality = typeof req.query.quality === 'string' ? req.query.quality.trim() : '';
    const requestedQuality: VideoQuality =
      rawQuality === '480p' || rawQuality === '720p' ? rawQuality : 'best';
    const hintTitle =
      typeof req.query.title === 'string' && req.query.title.trim().length > 0
        ? req.query.title.trim().slice(0, 200)
        : undefined;
    const rawDuration = typeof req.query.duration === 'string' ? Number(req.query.duration) : NaN;
    const hintDuration =
      Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration < 86400
        ? Math.round(rawDuration)
        : undefined;
    const rawStart = typeof req.query.start === 'string' ? Number(req.query.start) : NaN;
    const hintStart =
      Number.isFinite(rawStart) && rawStart > 0 && rawStart < 86400
        ? Math.floor(rawStart)
        : undefined;

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const info = await resolvePreviewSession(rawUrl, controller.signal, requestedQuality, {
        title: hintTitle,
        durationSeconds: hintDuration,
        startSeconds: hintStart,
      });
      res.json(info);
    } catch (err) {
      if (controller.signal.aborted) return;
      const message =
        err instanceof Error ? err.message : 'Не удалось подготовить предпросмотр видео';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/preview/media/:token', async (req, res) => {
    const session = getPreviewSession(req.params.token);
    if (!session) {
      res.status(404).json({ error: 'Сессия предпросмотра истекла' });
      return;
    }

    const variantKey = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const selectedVariant =
      variantKey && session.variants?.[variantKey] ? session.variants[variantKey] : undefined;
    const activeStreamUrl = selectedVariant?.streamUrl ?? session.streamUrl;
    const activeKind = selectedVariant?.kind ?? session.kind;

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      await assertSafeExternalUrl(activeStreamUrl);
      const baseHeaders: Record<string, string> = {};
      if (session.referer) {
        baseHeaders.Referer = session.referer;
      }

      if (activeKind === 'hls') {
        let manifestBody: string | null = null;
        let manifestFinalUrl = activeStreamUrl;

        // Fast path 1: Already fetched during extraction or warmed in background cache
        if (
          activeStreamUrl === session.streamUrl &&
          session.prefetchedManifestText &&
          session.prefetchedManifestText.includes('#EXTM3U')
        ) {
          manifestBody = session.prefetchedManifestText;
          manifestFinalUrl = session.prefetchedManifestUrl || activeStreamUrl;
        } else {
          const warmHit = await getWarmPreviewEntry(
            session.token,
            buildWarmUrlKey(session.token, activeStreamUrl),
          );
          if (warmHit) {
            const text = warmHit.body.toString('utf8');
            if (text.includes('#EXTM3U')) {
              manifestBody = text;
              manifestFinalUrl = warmHit.finalUrl || activeStreamUrl;
            }
          }
        }

        if (!manifestBody) {
          const candidateManifestUrls = [
            activeStreamUrl,
            ...(selectedVariant?.fallbackStreamUrls ?? session.fallbackStreamUrls ?? []),
          ];

          for (const candidateUrl of candidateManifestUrls) {
            try {
              await assertSafeExternalUrl(candidateUrl);
              const { response, finalUrl } = await safeFetch(candidateUrl, {
                signal: controller.signal,
                timeoutMs: 14000,
                headers: baseHeaders,
              });
              if (response.ok) {
                const text = await response.text();
                if (text.includes('#EXTM3U')) {
                  manifestBody = text;
                  manifestFinalUrl = finalUrl;
                  setWarmPreviewEntry(buildWarmUrlKey(session.token, activeStreamUrl), {
                    body: Buffer.from(text, 'utf8'),
                    contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
                    finalUrl,
                    status: 200,
                  });
                  break;
                }
              } else {
                await response.body?.cancel().catch(() => {});
              }
            } catch {
              // Try next CDN mirror
            }
          }
        }

        if (!manifestBody) {
          res.status(502).end();
          return;
        }
        const isThumbProbe = req.query.thumb === '1';
        if (!isThumbProbe) {
          registerHlsPlaylistSegments(session, manifestBody, manifestFinalUrl);
        }
        const rewritten = rewriteHlsManifest(manifestBody, manifestFinalUrl, session.token, {
          thumb: isThumbProbe,
        });
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'private, max-age=120');
        res.send(rewritten);
        return;
      }

      // Adaptive Range MP4 proxy: 512 KiB initial probe + 4 MiB steady chunks with sequential RAM read-ahead
      const rangeWindow = computeAdaptiveRangeWindow({
        rangeHeader: req.headers.range,
        mode: 'remote',
      });
      if (rangeWindow.invalid) {
        res.status(416).end();
        return;
      }
      const { start, end } = rangeWindow;

      // Fast path: serve any pre-warmed or read-ahead MP4 Range chunk straight from RAM
      const rangeCacheKey = buildMp4RangeCacheKey(session.token, activeStreamUrl, start, end);
      const warmChunk = await getWarmPreviewEntry(session.token, rangeCacheKey);
      if (warmChunk) {
        const totalBytes = parseContentRangeTotalBytes(warmChunk.contentRange);
        const nextRange = computeNextSequentialRange(
          start,
          start + warmChunk.body.byteLength - 1,
          totalBytes,
        );
        if (nextRange) {
          prefetchMp4RangeInBackground(session, activeStreamUrl, nextRange.start, nextRange.end);
        }
        res.status(warmChunk.status === 206 ? 206 : 200);
        res.setHeader('Content-Type', warmChunk.contentType || 'video/mp4');
        res.setHeader('Accept-Ranges', 'bytes');
        if (warmChunk.contentRange) res.setHeader('Content-Range', warmChunk.contentRange);
        res.setHeader('Content-Length', String(warmChunk.body.byteLength));
        res.setHeader('Cache-Control', 'private, max-age=120');
        res.send(warmChunk.body);
        return;
      }

      const candidateMp4Urls = [
        activeStreamUrl,
        ...(selectedVariant?.fallbackStreamUrls ?? session.fallbackStreamUrls ?? []),
      ];

      let fetchedMp4Response: Response | null = null;
      let resolvedMp4Url = activeStreamUrl;
      let lastMp4Status = 502;

      for (const candidateUrl of candidateMp4Urls) {
        try {
          await assertSafeExternalUrl(candidateUrl);
          const { response: attemptRes } = await safeFetch(candidateUrl, {
            signal: controller.signal,
            timeoutMs: 25000,
            headers: {
              ...baseHeaders,
              Range: `bytes=${start}-${end}`,
            },
          });
          const ct = (attemptRes.headers.get('content-type') || '').toLowerCase();
          const isErrorHtml = ct.includes('text/html') || ct.includes('application/json');
          if ((attemptRes.ok || attemptRes.status === 206) && !isErrorHtml) {
            fetchedMp4Response = attemptRes;
            resolvedMp4Url = candidateUrl;
            break;
          }
          lastMp4Status = attemptRes.status;
          await attemptRes.body?.cancel().catch(() => {});
          if (attemptRes.status === 416) {
            break;
          }
        } catch {
          if (controller.signal.aborted) break;
        }
      }

      if (!fetchedMp4Response) {
        res.status(lastMp4Status === 416 ? 416 : 502).end();
        return;
      }

      const response = fetchedMp4Response;
      res.status(response.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', response.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      const contentRange = response.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const contentLength = response.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      res.setHeader('Cache-Control', 'private, max-age=120');

      // Kick off background read-ahead for the next sequential MP4 chunk while streaming this chunk
      const totalBytes = parseContentRangeTotalBytes(contentRange);
      const servedEnd =
        contentLength && Number.isFinite(Number(contentLength)) && Number(contentLength) > 0
          ? start + Number(contentLength) - 1
          : end;
      const nextRange = computeNextSequentialRange(start, servedEnd, totalBytes);
      if (nextRange) {
        prefetchMp4RangeInBackground(session, resolvedMp4Url, nextRange.start, nextRange.end);
      }

      if (!response.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
      );
      res.on('error', () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      });
      res.on('close', () => {
        if (!res.writableEnded && !nodeStream.destroyed) nodeStream.destroy();
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  app.get('/api/preview/hls/:token', async (req, res) => {
    const session = getPreviewSession(req.params.token);
    if (!session) {
      res.status(404).end();
      return;
    }

    const rawTarget = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    if (!rawTarget) {
      res.status(400).end();
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      await assertSafeExternalUrl(rawTarget);

      const isThumbProbe = req.query.thumb === '1';

      // Fast path: serve warmed sub-playlist or read-ahead segment directly from RAM
      const warmEntry = await getWarmPreviewEntry(
        session.token,
        buildWarmUrlKey(session.token, rawTarget),
      );
      if (warmEntry) {
        const warmCt = (warmEntry.contentType || '').toLowerCase();
        const warmIsPlaylist =
          warmCt.includes('mpegurl') ||
          new URL(warmEntry.finalUrl || rawTarget).pathname.toLowerCase().endsWith('.m3u8');
        if (warmIsPlaylist) {
          const playlistText = warmEntry.body.toString('utf8');
          const playlistBase = warmEntry.finalUrl || rawTarget;
          if (!isThumbProbe) {
            registerHlsPlaylistSegments(session, playlistText, playlistBase);
          }
          const rewritten = rewriteHlsManifest(playlistText, playlistBase, session.token, {
            thumb: isThumbProbe,
          });
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=120');
          res.send(rewritten);
          return;
        }
        if (!isThumbProbe) {
          prefetchNextHlsSegments(session, rawTarget);
        }
        res.setHeader('Content-Type', warmCt || 'video/mp2t');
        res.setHeader('Content-Length', String(warmEntry.body.byteLength));
        res.setHeader('Cache-Control', 'private, max-age=600');
        res.send(warmEntry.body);
        return;
      }

      let fetched: Awaited<ReturnType<typeof safeFetch>> | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await safeFetch(rawTarget, {
            signal: controller.signal,
            timeoutMs: 28000,
            headers: session.referer ? { Referer: session.referer } : undefined,
          });
          if (result.response.ok) {
            fetched = result;
            break;
          }
          await result.response.body?.cancel().catch(() => {});
          if (result.response.status < 500 && result.response.status !== 429) {
            break;
          }
        } catch {
          if (controller.signal.aborted || attempt === 1) throw new Error('HLS fetch failed');
        }
        await new Promise((r) => setTimeout(r, 220));
      }
      if (!fetched || !fetched.response.ok) {
        res.status(502).end();
        return;
      }
      const { response, finalUrl } = fetched;

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const isPlaylist =
        contentType.includes('mpegurl') ||
        new URL(finalUrl).pathname.toLowerCase().endsWith('.m3u8');

      if (isPlaylist) {
        const text = await response.text();
        setWarmPreviewEntry(buildWarmUrlKey(session.token, rawTarget), {
          body: Buffer.from(text, 'utf8'),
          contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
          finalUrl,
          status: 200,
        });
        if (!isThumbProbe) {
          registerHlsPlaylistSegments(session, text, finalUrl);
        }
        const rewritten = rewriteHlsManifest(text, finalUrl, session.token, {
          thumb: isThumbProbe,
        });
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'private, max-age=120');
        res.send(rewritten);
        return;
      }

      const lenHeader = response.headers.get('content-length');
      if (lenHeader && Number(lenHeader) > 48 * 1024 * 1024) {
        await response.body?.cancel().catch(() => {});
        res.status(413).end();
        return;
      }

      // Immediately prefetch the next 2 segments in parallel while streaming this segment
      if (!isThumbProbe) {
        prefetchNextHlsSegments(session, rawTarget);
      }

      res.setHeader('Content-Type', contentType || 'video/mp2t');
      if (lenHeader) res.setHeader('Content-Length', lenHeader);
      res.setHeader('Cache-Control', 'private, max-age=600');

      if (!response.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
      );
      res.on('error', () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      });
      res.on('close', () => {
        if (!res.writableEnded && !nodeStream.destroyed) nodeStream.destroy();
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  // --- Safe Thumbnail Proxy (avoids hotlink/referrer failures on VK/Rutube, with RAM LRU cache) ---
  app.get('/api/thumbnail', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }

    try {
      await assertSafeExternalUrl(rawUrl);
      const cachedThumb = await thumbnailCache.getOrLoad(rawUrl, async () => {
        const { response, finalUrl } = await safeFetch(rawUrl, { timeoutMs: 7000 });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (!contentType.startsWith('image/')) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.byteLength === 0 || buffer.byteLength > 5 * 1024 * 1024) {
          return null;
        }
        return {
          body: buffer,
          contentType,
          finalUrl,
          status: 200,
        };
      });

      if (!cachedThumb) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', cachedThumb.contentType);
      res.setHeader('Content-Length', String(cachedThumb.body.byteLength));
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(cachedThumb.body);
    } catch {
      res.status(404).end();
    }
  });

  // --- Downloads Queue ---
  app.get('/api/downloads', (_req, res) => {
    res.json({ jobs: listDownloadJobs() });
  });

  app.post('/api/downloads', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      if (!url) {
        res.status(400).json({ error: 'Укажите ссылку на видео для скачивания' });
        return;
      }

      const title = typeof body.title === 'string' ? body.title.slice(0, 180) : undefined;
      const channel =
        typeof body.channel === 'string' ? body.channel.slice(0, 100) : undefined;
      const thumbnail =
        typeof body.thumbnail === 'string' ? body.thumbnail.slice(0, 1000) : undefined;
      const quality: VideoQuality =
        body.quality === '480p' || body.quality === '720p' ? body.quality : 'best';

      const job = await startVideoDownload({
        url,
        title,
        channel,
        thumbnail,
        quality,
      });
      res.status(202).json({ job });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось начать скачивание';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/downloads/:jobId', (req, res) => {
    const job = getDownloadJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Задача загрузки не найдена' });
      return;
    }
    res.json({ job });
  });

  app.delete('/api/downloads/finished', (_req, res) => {
    const removed = clearFinishedDownloadJobs();
    res.json({ removed });
  });

  app.delete('/api/downloads/:jobId', (req, res) => {
    const ok = cancelDownloadJob(req.params.jobId);
    if (!ok) {
      res.status(404).json({ error: 'Задача загрузки не найдена' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Offline Ad-Free Video Library ---
  app.get('/api/library', async (_req, res) => {
    const videos = await getLibraryVideos();
    res.json({ videos });
  });

  const handleLibraryProgressUpdate = async (
    req: express.Request,
    res: express.Response,
  ) => {
    const id = String(req.params.id || '');
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const watchedSeconds =
      typeof body.watchedSeconds === 'number' && Number.isFinite(body.watchedSeconds)
        ? body.watchedSeconds
        : 0;
    const updated = await updateLibraryVideoProgress(id, watchedSeconds);
    if (!updated) {
      res.status(404).json({ error: 'Видео не найдено в медиатеке' });
      return;
    }
    res.json({ video: updated });
  };

  app.patch('/api/library/:id', handleLibraryProgressUpdate);
  app.post('/api/library/:id/progress', handleLibraryProgressUpdate);

  app.delete('/api/library/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }

    const deleteFromDrive =
      req.query.deleteFromDrive === '1' || req.query.deleteFromDrive === 'true';
    if (deleteFromDrive) {
      const video = await getLibraryVideoById(id);
      if (!video) {
        res.status(404).json({ error: 'Видео не найдено' });
        return;
      }
      if (video.driveFileId) {
        const token = extractBearerToken(req.headers.authorization);
        if (!token) {
          res
            .status(401)
            .json({ error: 'Войдите через Google, чтобы удалить файл с Google Диска' });
          return;
        }
        try {
          await deleteDriveFile(video.driveFileId, token);
        } catch (err) {
          const message =
            err instanceof Error ? err.message : 'Не удалось удалить файл с Google Диска';
          res.status(502).json({ error: message });
          return;
        }
      }
    }

    const deleted = await deleteLibraryVideo(id);
    if (!deleted) {
      res.status(404).json({ error: 'Видео не найдено' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Continue Watching / Pinned Media History ---
  app.get('/api/watch-history', async (_req, res) => {
    const items = await getWatchHistory();
    res.json({ items });
  });

  const handleUpsertWatchHistory = async (
    req: express.Request,
    res: express.Response,
  ) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const activeUrl = typeof body.activeUrl === 'string' ? body.activeUrl.trim() : '';
    if (!activeUrl || !isSafeHttpUrl(activeUrl)) {
      res.status(400).json({ error: 'Укажите корректную ссылку на видео' });
      return;
    }

    const seriesUrlRaw = typeof body.seriesUrl === 'string' ? body.seriesUrl.trim() : '';
    const seriesUrl = seriesUrlRaw && isSafeHttpUrl(seriesUrlRaw) ? seriesUrlRaw : undefined;
    const thumbnailRaw = typeof body.thumbnail === 'string' ? body.thumbnail.trim() : '';
    const thumbnail = thumbnailRaw && isSafeHttpUrl(thumbnailRaw) ? thumbnailRaw : undefined;

    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 240)
        : 'Видео';
    const activeTitle =
      typeof body.activeTitle === 'string' && body.activeTitle.trim()
        ? body.activeTitle.trim().slice(0, 240)
        : title;
    const activeEpisodeTitle =
      typeof body.activeEpisodeTitle === 'string' && body.activeEpisodeTitle.trim()
        ? body.activeEpisodeTitle.trim().slice(0, 200)
        : undefined;
    const channel =
      typeof body.channel === 'string' && body.channel.trim()
        ? body.channel.trim().slice(0, 120)
        : undefined;
    const watchedSeconds =
      typeof body.watchedSeconds === 'number' && Number.isFinite(body.watchedSeconds)
        ? Math.max(0, body.watchedSeconds)
        : 0;
    const durationSeconds =
      typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds)
        ? Math.max(0, body.durationSeconds)
        : undefined;
    const totalEpisodes =
      typeof body.totalEpisodes === 'number' &&
      Number.isFinite(body.totalEpisodes) &&
      body.totalEpisodes > 0
        ? Math.floor(body.totalEpisodes)
        : undefined;
    const activeEpisodeNumber =
      typeof body.activeEpisodeNumber === 'number' &&
      Number.isFinite(body.activeEpisodeNumber) &&
      body.activeEpisodeNumber > 0
        ? Math.floor(body.activeEpisodeNumber)
        : undefined;
    const kind: WatchItemKind | undefined =
      body.kind === 'series' || body.kind === 'movie' ? body.kind : undefined;
    const allowReset = body.allowReset === true;
    const VALID_PLATFORMS = new Set<VideoPlatform>([
      'vk',
      'rutube',
      'youtube',
      'anilibria',
      'animevost',
      'animego',
      'anime365',
      'anime',
      'dailymotion',
      'peertube',
      'mailru',
      'archive',
      'web',
    ]);
    const rawPlatform = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : '';
    const platform: VideoPlatform = VALID_PLATFORMS.has(rawPlatform as VideoPlatform)
      ? (rawPlatform as VideoPlatform)
      : detectPlatform(seriesUrl || activeUrl);
    const id =
      typeof body.id === 'string' && isValidWatchHistoryId(body.id) ? body.id : undefined;

    const saved = await upsertWatchHistoryEntry({
      id,
      kind,
      title,
      platform,
      channel,
      thumbnail,
      seriesUrl,
      totalEpisodes,
      activeUrl,
      activeTitle,
      activeEpisodeNumber,
      activeEpisodeTitle,
      watchedSeconds,
      durationSeconds,
      allowReset,
    });
    res.json(saved);
  };

  app.put('/api/watch-history', handleUpsertWatchHistory);
  app.post('/api/watch-history', handleUpsertWatchHistory);

  app.delete('/api/watch-history/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidWatchHistoryId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор записи' });
      return;
    }
    await deleteWatchHistoryEntry(id);
    res.json({ ok: true });
  });

  // --- Favorites (persistent across reloads) ---
  app.get('/api/favorites', async (_req, res) => {
    const items = await getFavorites();
    res.json({ items });
  });

  app.post('/api/favorites', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!url || !isSafeHttpUrl(url)) {
      res.status(400).json({ error: 'Укажите корректную ссылку на видео' });
      return;
    }

    const VALID_PLATFORMS = new Set<VideoPlatform>([
      'vk',
      'rutube',
      'youtube',
      'anilibria',
      'animevost',
      'animego',
      'anime365',
      'anime',
      'dailymotion',
      'peertube',
      'mailru',
      'archive',
      'web',
    ]);
    const rawPlatform = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : '';
    const platform: VideoPlatform = VALID_PLATFORMS.has(rawPlatform as VideoPlatform)
      ? (rawPlatform as VideoPlatform)
      : detectPlatform(url);

    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 240)
        : 'Видео';
    const channel =
      typeof body.channel === 'string' && body.channel.trim()
        ? body.channel.trim().slice(0, 120)
        : '';
    const duration =
      typeof body.duration === 'string' && body.duration.trim()
        ? body.duration.trim().slice(0, 32)
        : '—';
    const durationSeconds =
      typeof body.durationSeconds === 'number' &&
      Number.isFinite(body.durationSeconds) &&
      body.durationSeconds > 0
        ? Math.floor(body.durationSeconds)
        : undefined;
    const thumbnailRaw = typeof body.thumbnail === 'string' ? body.thumbnail.trim() : '';
    const thumbnail = thumbnailRaw && isSafeHttpUrl(thumbnailRaw) ? thumbnailRaw : undefined;
    const hasEpisodes = typeof body.hasEpisodes === 'boolean' ? body.hasEpisodes : undefined;
    const episodesCount =
      typeof body.episodesCount === 'number' &&
      Number.isFinite(body.episodesCount) &&
      body.episodesCount > 0
        ? Math.floor(body.episodesCount)
        : undefined;
    const id = typeof body.id === 'string' && isValidFavoriteId(body.id) ? body.id : undefined;

    const saved = await upsertFavoriteEntry({
      id,
      title,
      url,
      platform,
      channel,
      duration,
      durationSeconds,
      thumbnail,
      hasEpisodes,
      episodesCount,
    });
    res.json(saved);
  });

  app.delete('/api/favorites/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidFavoriteId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор избранного' });
      return;
    }
    const result = await deleteFavoriteEntry(id);
    res.json({ ok: true, items: result.items });
  });

  // --- Google Drive Offloading & Ad-Free Cloud Streaming ---
  app.get('/api/drive/offloads', (_req, res) => {
    res.json({ jobs: listDriveOffloadJobs() });
  });

  app.post('/api/drive/offload/:id', async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res
        .status(401)
        .json({ error: 'Войдите через Google, чтобы выгружать видео на Google Диск' });
      return;
    }
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const deleteLocalAfterUpload = body.deleteLocalAfterUpload !== false;

    try {
      const job = await startDriveOffload({
        videoId: id,
        accessToken: token,
        deleteLocalAfterUpload,
      });
      res.status(202).json({ job });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось запустить выгрузку на Google Диск';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/drive/restore/:id', async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res
        .status(401)
        .json({ error: 'Войдите через Google, чтобы вернуть файл с Google Диска' });
      return;
    }
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }

    try {
      const video = await restoreLibraryVideoFromDrive({ videoId: id, accessToken: token });
      res.json({ video });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить видео с Google Диска';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/drive/stream-session/:id', async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res
        .status(401)
        .json({ error: 'Войдите через Google для воспроизведения с Google Диска' });
      return;
    }
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }

    const video = await getLibraryVideoById(id);
    if (!video || !video.driveFileId || !isValidDriveFileId(video.driveFileId)) {
      res.status(404).json({ error: 'Видео на Google Диске не найдено' });
      return;
    }

    const sessionToken = createDriveStreamSession({
      driveFileId: video.driveFileId,
      accessToken: token,
      mimeType: video.mimeType || 'video/mp4',
      fileName: video.driveFileName || `${video.title}.mp4`,
    });

    res.json({
      streamUrl: `/api/drive/stream/${sessionToken}`,
      downloadUrl: `/api/drive/file/${sessionToken}`,
    });
  });

  app.post('/api/drive/revoke-sessions', (_req, res) => {
    revokeDriveStreamSessions();
    res.json({ ok: true });
  });

  app.get('/api/drive/stream/:sessionToken', async (req, res) => {
    const session = getDriveStreamSession(req.params.sessionToken);
    if (!session) {
      res.status(401).json({ error: 'Сессия воспроизведения с Google Диска истекла' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const driveRes = await fetchDriveMediaRange({
        session,
        rangeHeader: req.headers.range,
        signal: controller.signal,
      });

      if (!driveRes.ok && driveRes.status !== 206) {
        await driveRes.body?.cancel().catch(() => {});
        res.status(driveRes.status === 401 ? 401 : driveRes.status === 416 ? 416 : 502).end();
        return;
      }

      res.status(driveRes.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', driveRes.headers.get('content-type') || session.mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      const contentRange = driveRes.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const contentLength = driveRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      res.setHeader('Cache-Control', 'no-store');

      if (!driveRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        driveRes.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
      );
      res.on('close', () => nodeStream.destroy());
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  app.get('/api/drive/file/:sessionToken', async (req, res) => {
    const session = getDriveStreamSession(req.params.sessionToken);
    if (!session) {
      res.status(401).json({ error: 'Сессия Google Диска истекла' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const driveRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(session.driveFileId)}?alt=media`,
        {
          headers: { Authorization: `Bearer ${session.accessToken}` },
          signal: controller.signal,
        },
      );
      if (!driveRes.ok || !driveRes.body) {
        await driveRes.body?.cancel().catch(() => {});
        res.status(driveRes.status === 401 ? 401 : 502).end();
        return;
      }

      const safeName = `${session.fileName.replace(/[^\p{L}\p{N}\s_.-]+/gu, '').trim().slice(0, 64) || 'video.mp4'}`;
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="video.mp4"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      );
      res.setHeader('Content-Type', 'video/mp4');
      const contentLength = driveRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);

      const nodeStream = Readable.fromWeb(
        driveRes.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
      );
      res.on('close', () => nodeStream.destroy());
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  // HTTP Range Streaming for smooth ad-free playback & seeking
  app.get('/api/library/:id/stream', async (req, res) => {
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }
    const video = await getLibraryVideoById(id);
    if (!video) {
      res.status(404).json({ error: 'Видео не найдено' });
      return;
    }

    try {
      const filePath = resolveSafeVideoPath(VIDEOS_DIR, video.fileName);
      const stat = await fsPromises.stat(filePath);
      const fileSize = stat.size;
      // Adaptive local Range chunking: 512 KiB fast initial metadata probe, 2 MiB steady chunks
      // for instant startup & seeking on large downloaded MP4s (50 MB–5 GB).
      const range = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', video.mimeType || 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=3600');

      if (range) {
        const window = computeAdaptiveRangeWindow({
          rangeHeader: range,
          fileSize,
          mode: 'local',
        });
        if (window.invalid) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${window.start}-${window.end}/${fileSize}`);
        res.setHeader('Content-Length', window.end - window.start + 1);
        const fileStream = fs.createReadStream(filePath, { start: window.start, end: window.end });
        res.on('close', () => fileStream.destroy());
        fileStream.pipe(res);
      } else if (fileSize > 512 * 1024) {
        const end = Math.min(512 * 1024 - 1, fileSize - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes 0-${end}/${fileSize}`);
        res.setHeader('Content-Length', end + 1);
        const fileStream = fs.createReadStream(filePath, { start: 0, end });
        res.on('close', () => fileStream.destroy());
        fileStream.pipe(res);
      } else {
        res.status(200);
        res.setHeader('Content-Length', fileSize);
        const fileStream = fs.createReadStream(filePath);
        res.on('close', () => fileStream.destroy());
        fileStream.pipe(res);
      }
    } catch {
      res.status(404).json({ error: 'Файл видео отсутствует на диске' });
    }
  });

  // Direct MP4 file export to user's device
  app.get('/api/library/:id/file', async (req, res) => {
    const { id } = req.params;
    if (!isValidSafeId(id)) {
      res.status(400).json({ error: 'Некорректный идентификатор видео' });
      return;
    }
    const video = await getLibraryVideoById(id);
    if (!video) {
      res.status(404).json({ error: 'Видео не найдено' });
      return;
    }
    try {
      const filePath = resolveSafeVideoPath(VIDEOS_DIR, video.fileName);
      const safeDownloadName = `${video.title.replace(/[^\p{L}\p{N}\s_-]+/gu, '').trim().slice(0, 60) || 'video'}.mp4`;
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="video.mp4"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`,
      );
      res.setHeader('Content-Type', 'video/mp4');
      fs.createReadStream(filePath).pipe(res);
    } catch {
      res.status(404).json({ error: 'Файл не найден' });
    }
  });

  // --- Token Economy & Cache Stats ---
  app.get('/api/stats', async (_req, res) => {
    const stats = await getTokenStats();
    const giga = getGigaChatConfig();
    const geminiKey = process.env.GEMINI_API_KEY;
    res.json({
      ...stats,
      aiProviders: {
        gigachatConfigured: giga.configured,
        gigachatScope: giga.scope,
        geminiConfigured: Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY'),
      },
    });
  });

  app.delete('/api/cache', async (_req, res) => {
    const cleared = await clearSearchCache();
    res.json({ cleared });
  });

  // --- Frontend Serving (Vite dev middleware or Production dist) ---
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
    console.log(`Кадр server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
