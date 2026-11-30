import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { formatBytes } from '../src/shared/videoUtils.ts';
import { assertSafeExternalUrl, safeFetch } from './security.ts';

export interface ByteRange {
  index: number;
  start: number;
  end: number;
}

export interface HlsSegment {
  url: string;
  duration: number;
}

export interface ParsedHlsPlaylist {
  segments: HlsSegment[];
  totalDuration: number;
  canFastDownload: boolean;
  reason?: string;
}

export interface DownloadProgressInfo {
  progress: number;
  downloadedBytes: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
  etaSeconds?: number;
  statusDetail: string;
}

const MP4_PARALLEL_WORKERS = 16;
const MP4_PARALLEL_MIN_BYTES = 2 * 1024 * 1024; // 2 MB threshold for segmented parallel download
const HLS_PARALLEL_WORKERS = 16;
const HLS_MAX_LOOKAHEAD_SEGMENTS = 32;
const MAX_RETRIES = 3;
const MAX_RATE_LIMIT_RETRIES = 6;
const PROGRESS_THROTTLE_MS = 250;

export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = header.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!match?.[1]) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

export function chooseChunkSize(totalBytes: number): number {
  if (totalBytes >= 2 * 1024 * 1024 * 1024) {
    return 12 * 1024 * 1024; // 12 MB chunks for 2GB+ files
  }
  if (totalBytes >= 512 * 1024 * 1024) {
    return 8 * 1024 * 1024; // 8 MB chunks for 512MB–2GB files
  }
  if (totalBytes >= 64 * 1024 * 1024) {
    return 4 * 1024 * 1024; // 4 MB chunks for 64MB–512MB files
  }
  return 2 * 1024 * 1024; // 2 MB chunks for < 64MB files to saturate all workers
}

export function mapTransferProgress(
  fraction: number,
  progressStart = 0,
  progressEnd = 99,
): number {
  const start = Math.max(0, Math.min(progressEnd, Math.round(progressStart)));
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  return Math.min(progressEnd, Math.max(start, Math.round(start + clamped * (progressEnd - start))));
}

export function buildByteChunks(totalBytes: number, chunkSize: number): ByteRange[] {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || chunkSize <= 0) {
    return [];
  }
  const chunks: ByteRange[] = [];
  let start = 0;
  let index = 0;
  while (start < totalBytes) {
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    chunks.push({ index, start, end });
    start = end + 1;
    index += 1;
  }
  return chunks;
}

export function parseHlsMediaPlaylist(
  playlistText: string,
  baseUrl: string,
): ParsedHlsPlaylist {
  const lines = playlistText.split(/\r?\n/).map((line) => line.trim());

  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'))) {
    return {
      segments: [],
      totalDuration: 0,
      canFastDownload: false,
      reason: 'master-playlist',
    };
  }

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      if (!/METHOD=NONE/i.test(line)) {
        return {
          segments: [],
          totalDuration: 0,
          canFastDownload: false,
          reason: 'encrypted',
        };
      }
    }
    if (line.startsWith('#EXT-X-MAP:') || line.startsWith('#EXT-X-BYTERANGE:')) {
      return {
        segments: [],
        totalDuration: 0,
        canFastDownload: false,
        reason: 'fmp4-or-byterange',
      };
    }
  }

  const segments: HlsSegment[] = [];
  let totalDuration = 0;
  let pendingDuration = 0;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const durMatch = line.match(/^#EXTINF:\s*([\d.]+)/i);
      pendingDuration = durMatch ? Number(durMatch[1]) || 0 : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      const resolved = new URL(line, baseUrl).toString();
      segments.push({ url: resolved, duration: pendingDuration });
      totalDuration += pendingDuration;
      pendingDuration = 0;
    } catch {
      return {
        segments: [],
        totalDuration: 0,
        canFastDownload: false,
        reason: 'invalid-segment-url',
      };
    }
  }

  if (segments.length === 0) {
    return {
      segments: [],
      totalDuration: 0,
      canFastDownload: false,
      reason: 'empty-playlist',
    };
  }

  return {
    segments,
    totalDuration,
    canFastDownload: true,
  };
}

export class SpeedTracker {
  private readonly samples: Array<{ time: number; bytes: number }> = [];
  private readonly windowMs: number;

  constructor(windowMs = 3000) {
    this.windowMs = windowMs;
  }

  record(totalDownloadedBytes: number, now = Date.now()): number {
    this.samples.push({ time: now, bytes: totalDownloadedBytes });
    const cutoff = now - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length < 2) return 0;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dtSec = (last.time - first.time) / 1000;
    if (dtSec < 0.15) return 0;
    const deltaBytes = last.bytes - first.bytes;
    return deltaBytes > 0 ? Math.round(deltaBytes / dtSec) : 0;
  }

  estimateEtaSeconds(
    downloadedBytes: number,
    totalBytes: number | undefined,
    speedBytesPerSec: number,
  ): number | undefined {
    if (!totalBytes || totalBytes <= downloadedBytes || speedBytesPerSec <= 0) {
      return undefined;
    }
    return Math.max(1, Math.round((totalBytes - downloadedBytes) / speedBytesPerSec));
  }
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Загрузка отменена');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Загрузка отменена'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface FastMp4Options {
  streamUrl: string;
  referer?: string;
  outputPath: string;
  maxFileSizeBytes: number;
  singleStreamOnly?: boolean;
  progressStart?: number;
  signal: AbortSignal;
  onProgress: (info: DownloadProgressInfo) => void;
}

/**
 * High-speed MP4 downloader: probes Range support and uses up to 16 parallel HTTP
 * Range connections writing directly to file offsets (zero RAM bloat).
 * Falls back cleanly to a zero-overhead single-stream writer when Range is unsupported
 * or when singleStreamOnly is set (e.g. one-time download URLs).
 */
export async function downloadMp4Fast(options: FastMp4Options): Promise<void> {
  const {
    streamUrl,
    referer,
    outputPath,
    maxFileSizeBytes,
    singleStreamOnly = false,
    progressStart = 0,
    signal,
    onProgress,
  } = options;
  const baseHeaders: Record<string, string> = {};
  if (referer) {
    baseHeaders.Referer = referer;
  }

  // Probe Range support & resolve final CDN URL once (skipped for one-time single-stream URLs)
  let resolvedUrl = streamUrl;
  let totalBytes: number | undefined;
  let supportsRange = false;

  if (!singleStreamOnly) {
    try {
      const probe = await safeFetch(streamUrl, {
        signal,
        timeoutMs: 20_000,
        headers: { ...baseHeaders, Range: 'bytes=0-0' },
      });
      resolvedUrl = probe.finalUrl;

      if (probe.response.status === 206) {
        supportsRange = true;
        totalBytes = parseContentRangeTotal(probe.response.headers.get('content-range')) ?? undefined;
      } else if (probe.response.ok) {
        const len = Number(probe.response.headers.get('content-length'));
        if (Number.isFinite(len) && len > 0) totalBytes = len;
        if ((probe.response.headers.get('accept-ranges') || '').toLowerCase().includes('bytes')) {
          supportsRange = true;
        }
      }
      await probe.response.body?.cancel().catch(() => {});
    } catch (err) {
      if (signal.aborted) throw err;
      // Probe failed — proceed to single-stream download below
    }
  }

  if (totalBytes && totalBytes > maxFileSizeBytes) {
    throw new Error(`Размер файла превышает лимит ${formatBytes(maxFileSizeBytes)}`);
  }

  // Multi-connection parallel segmented download for Range-capable files >= 4 MB
  if (supportsRange && totalBytes && totalBytes >= MP4_PARALLEL_MIN_BYTES) {
    const chunkSize = chooseChunkSize(totalBytes);
    const chunks = buildByteChunks(totalBytes, chunkSize);
    const workerCount = Math.min(MP4_PARALLEL_WORKERS, chunks.length);
    const speedTracker = new SpeedTracker();
    let downloadedBytes = 0;
    let nextChunkIdx = 0;
    let lastReportTime = 0;

    const reportProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReportTime < PROGRESS_THROTTLE_MS) return;
      lastReportTime = now;
      const speed = speedTracker.record(downloadedBytes, now);
      const eta = speedTracker.estimateEtaSeconds(downloadedBytes, totalBytes, speed);
      const progress = mapTransferProgress(downloadedBytes / totalBytes!, progressStart, 99);
      onProgress({
        progress,
        downloadedBytes,
        totalBytes,
        speedBytesPerSec: speed > 0 ? speed : undefined,
        etaSeconds: eta,
        statusDetail: `Многопоточное скачивание (${workerCount} потоков)`,
      });
    };

    const fileHandle = await fs.open(outputPath, 'w');
    const localAbort = new AbortController();
    const onOuterAbort = () => localAbort.abort();
    signal.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const worker = async () => {
        while (!localAbort.signal.aborted) {
          const idx = nextChunkIdx;
          if (idx >= chunks.length) break;
          nextChunkIdx += 1;

          const chunk = chunks[idx];
          const expectedLen = chunk.end - chunk.start + 1;
          let attempt = 0;

          while (true) {
            attempt += 1;
            let writtenInAttempt = 0;
            try {
              const { response } = await safeFetch(resolvedUrl, {
                signal: localAbort.signal,
                timeoutMs: 30_000,
                headers: {
                  ...baseHeaders,
                  Range: `bytes=${chunk.start}-${chunk.end}`,
                },
              });

              if (response.status !== 206 && response.status !== 200) {
                await response.body?.cancel().catch(() => {});
                throw new Error(`HTTP ${response.status}`);
              }
              if (!response.body) {
                throw new Error('Пустой ответ сервера');
              }

              let writeOffset = chunk.start;
              const reader = response.body.getReader();
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (localAbort.signal.aborted) {
                    await reader.cancel().catch(() => {});
                    throw new Error('Загрузка отменена');
                  }
                  const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                  const remaining = expectedLen - writtenInAttempt;
                  const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
                  if (slice.length > 0) {
                    await fileHandle.write(slice, 0, slice.length, writeOffset);
                    writeOffset += slice.length;
                    writtenInAttempt += slice.length;
                    downloadedBytes += slice.length;
                    reportProgress();
                  }
                  if (writtenInAttempt >= expectedLen) {
                    await reader.cancel().catch(() => {});
                    break;
                  }
                }
              } finally {
                reader.releaseLock();
              }

              if (writtenInAttempt < expectedLen) {
                throw new Error(`Неполный фрагмент (${writtenInAttempt}/${expectedLen})`);
              }
              break;
            } catch (err) {
              // Roll back partial bytes from failed attempt before retrying
              downloadedBytes = Math.max(0, downloadedBytes - writtenInAttempt);
              if (localAbort.signal.aborted || attempt >= MAX_RETRIES) {
                localAbort.abort();
                throw err;
              }
              await sleep(350 * attempt, localAbort.signal);
            }
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      reportProgress(true);
      return;
    } finally {
      signal.removeEventListener('abort', onOuterAbort);
      await fileHandle.close().catch(() => {});
    }
  }

  // Single-stream zero-overhead fallback for servers without Range support or small files
  const { response } = await safeFetch(resolvedUrl, {
    signal,
    timeoutMs: 60_000,
    headers: baseHeaders,
  });

  if (!response.ok || !response.body) {
    throw new Error(`Ошибка загрузки видеофайла (HTTP ${response.status})`);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    await response.body.cancel().catch(() => {});
    throw new Error('Сервер вернул HTML-страницу вместо видеофайла');
  }

  const totalHeader = response.headers.get('content-length');
  const streamTotal = totalHeader ? Number(totalHeader) : totalBytes;
  if (streamTotal && streamTotal > maxFileSizeBytes) {
    await response.body.cancel().catch(() => {});
    throw new Error(`Размер файла превышает лимит ${formatBytes(maxFileSizeBytes)}`);
  }

  const fileHandle = await fs.open(outputPath, 'w');
  const reader = response.body.getReader();
  const speedTracker = new SpeedTracker();
  let downloadedBytes = 0;
  let checkedFirstChunk = false;
  let lastReportTime = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error('Загрузка отменена');
      }
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!checkedFirstChunk && buf.length > 0) {
        checkedFirstChunk = true;
        const headText = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
        if (headText.startsWith('<!doctype') || headText.startsWith('<html')) {
          await reader.cancel().catch(() => {});
          throw new Error('Сервер вернул HTML-страницу вместо видеофайла');
        }
      }
      downloadedBytes += value.byteLength;
      if (downloadedBytes > maxFileSizeBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Размер файла превышает лимит ${formatBytes(maxFileSizeBytes)}`);
      }
      await fileHandle.write(buf);

      const now = Date.now();
      if (now - lastReportTime >= PROGRESS_THROTTLE_MS) {
        lastReportTime = now;
        const speed = speedTracker.record(downloadedBytes, now);
        const eta = speedTracker.estimateEtaSeconds(downloadedBytes, streamTotal, speed);
        const progress =
          streamTotal && streamTotal > 0
            ? mapTransferProgress(downloadedBytes / streamTotal, progressStart, 99)
            : mapTransferProgress(downloadedBytes / (15 * 1024 * 1024), progressStart, 95);
        onProgress({
          progress,
          downloadedBytes,
          totalBytes: streamTotal,
          speedBytesPerSec: speed > 0 ? speed : undefined,
          etaSeconds: eta,
          statusDetail: 'Скачивание видеопотока без рекламы',
        });
      }
    }
  } finally {
    reader.releaseLock();
    await fileHandle.close().catch(() => {});
  }
}

export interface FastHlsOptions {
  playlistUrl: string;
  referer?: string;
  outputPath: string;
  maxFileSizeBytes: number;
  signal: AbortSignal;
  onProgress: (info: DownloadProgressInfo) => void;
  onSpawnFfmpeg?: (proc: ChildProcess) => void;
}

export interface FastHlsResult {
  usedFastPath: boolean;
  durationSeconds?: number;
}

async function remuxLocalTsToMp4(
  tsPath: string,
  outputPath: string,
  signal: AbortSignal,
  onSpawnFfmpeg?: (proc: ChildProcess) => void,
): Promise<void> {
  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    tsPath,
    '-c',
    'copy',
    '-bsf:a',
    'aac_adtstoasc',
    '-movflags',
    '+faststart',
    outputPath,
  ];

  await new Promise<void>((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { shell: false });
    onSpawnFfmpeg?.(proc);

    const onAbort = () => {
      if (!proc.killed) proc.kill('SIGTERM');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-800);
    });

    proc.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error(`Не удалось запустить ffmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) {
        reject(new Error('Загрузка отменена'));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Ошибка сборки MP4 (код ${code}): ${stderr.trim() || 'неизвестная ошибка'}`));
      }
    });
  });
}

/**
 * Parallel HLS downloader: downloads up to 16 `.ts` segments concurrently using a
 * bounded sliding window (so RAM stays low even on 3-hour movies), streams them
 * sequentially to a local `.ts` file, and remuxes locally into faststart MP4 in ~1–2s.
 * Returns `{ usedFastPath: false }` if the playlist is encrypted/fMP4 so caller falls back to ffmpeg.
 */
export async function downloadHlsFast(options: FastHlsOptions): Promise<FastHlsResult> {
  const {
    playlistUrl,
    referer,
    outputPath,
    maxFileSizeBytes,
    signal,
    onProgress,
    onSpawnFfmpeg,
  } = options;

  const headers: Record<string, string> = {};
  if (referer) {
    headers.Referer = referer;
  }

  const { response: plRes, finalUrl } = await safeFetch(playlistUrl, {
    signal,
    timeoutMs: 15_000,
    headers,
  });
  if (!plRes.ok) {
    return { usedFastPath: false };
  }

  const playlistText = await plRes.text();
  const parsed = parseHlsMediaPlaylist(playlistText, finalUrl);
  if (!parsed.canFastDownload || parsed.segments.length === 0) {
    return { usedFastPath: false };
  }

  // Validate unique segment hosts once upfront (cached via security.ts DNS cache)
  const validatedHosts = new Set<string>();
  for (const seg of parsed.segments) {
    const host = new URL(seg.url).hostname.toLowerCase();
    if (!validatedHosts.has(host)) {
      await assertSafeExternalUrl(seg.url);
      validatedHosts.add(host);
    }
  }

  const tsPath = `${outputPath}.ts`;
  const writer = createWriteStream(tsPath);
  const completedBuffers = new Map<number, Buffer>();
  const totalSegments = parsed.segments.length;
  const workerCount = Math.min(HLS_PARALLEL_WORKERS, totalSegments);
  const speedTracker = new SpeedTracker();

  let nextFetchIndex = 0;
  let nextWriteIndex = 0;
  let completedSegments = 0;
  let downloadedBytes = 0;
  let lastReportTime = 0;
  let flushing = false;
  let activeWorkerLimit = workerCount;
  let rateLimitUntil = 0;

  const localAbort = new AbortController();
  const onOuterAbort = () => localAbort.abort();
  signal.addEventListener('abort', onOuterAbort, { once: true });

  const writeChunkToStream = (buf: Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      const ok = writer.write(buf, (err) => {
        if (err) reject(err);
      });
      if (ok) {
        resolve();
      } else {
        writer.once('drain', resolve);
      }
    });

  const flushReadySegments = async () => {
    if (flushing) return;
    flushing = true;
    try {
      while (completedBuffers.has(nextWriteIndex)) {
        const buf = completedBuffers.get(nextWriteIndex)!;
        completedBuffers.delete(nextWriteIndex);
        nextWriteIndex += 1;
        await writeChunkToStream(buf);
      }
    } finally {
      flushing = false;
    }
  };

  const reportProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastReportTime < PROGRESS_THROTTLE_MS) return;
    lastReportTime = now;
    const speed = speedTracker.record(downloadedBytes, now);
    const ratio = completedSegments / totalSegments;
    const estimatedTotalBytes =
      completedSegments >= 3 && ratio > 0 ? Math.round(downloadedBytes / ratio) : undefined;
    const eta = speedTracker.estimateEtaSeconds(downloadedBytes, estimatedTotalBytes, speed);
    const progress = Math.min(95, Math.max(1, Math.round(ratio * 95)));
    onProgress({
      progress,
      downloadedBytes,
      totalBytes: estimatedTotalBytes,
      speedBytesPerSec: speed > 0 ? speed : undefined,
      etaSeconds: eta,
      statusDetail: `Ускоренная загрузка (${activeWorkerLimit} потоков · ${completedSegments}/${totalSegments})`,
    });
  };

  try {
    const worker = async (workerId: number) => {
      while (!localAbort.signal.aborted) {
        // If CDN signaled rate limiting, excess workers step back cleanly
        if (workerId >= activeWorkerLimit) {
          break;
        }

        // Respect global rate-limit cooldown
        const now = Date.now();
        if (rateLimitUntil > now) {
          await sleep(rateLimitUntil - now, localAbort.signal);
        }

        // Respect bounded sliding window so memory stays low
        while (
          !localAbort.signal.aborted &&
          nextFetchIndex - nextWriteIndex >= HLS_MAX_LOOKAHEAD_SEGMENTS
        ) {
          await flushReadySegments();
          await sleep(25, localAbort.signal);
        }

        const segIndex = nextFetchIndex;
        if (segIndex >= totalSegments) break;
        nextFetchIndex += 1;

        const seg = parsed.segments[segIndex];
        let networkErrors = 0;
        let rateLimitHits = 0;

        while (true) {
          try {
            const waitNow = Date.now();
            if (rateLimitUntil > waitNow) {
              await sleep(rateLimitUntil - waitNow, localAbort.signal);
            }

            const { response } = await safeFetch(seg.url, {
              signal: localAbort.signal,
              timeoutMs: 25_000,
              headers,
            });
            if (response.status === 429 || response.status === 503) {
              const retryAfterRaw = response.headers.get('retry-after');
              const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
              await response.body?.cancel().catch(() => {});
              rateLimitHits += 1;
              if (rateLimitHits > MAX_RATE_LIMIT_RETRIES) {
                throw new Error(`HTTP ${response.status}`);
              }
              activeWorkerLimit = Math.max(3, Math.floor(activeWorkerLimit * 0.6));
              const backoffMs =
                Number.isFinite(retryAfterSec) && retryAfterSec > 0
                  ? Math.min(8000, retryAfterSec * 1000)
                  : Math.min(5000, 1000 * rateLimitHits);
              rateLimitUntil = Math.max(rateLimitUntil, Date.now() + backoffMs);
              await sleep(backoffMs, localAbort.signal);
              continue;
            }
            if (!response.ok) {
              await response.body?.cancel().catch(() => {});
              throw new Error(`HTTP ${response.status}`);
            }
            const arrBuf = await response.arrayBuffer();
            const buf = Buffer.from(arrBuf);
            downloadedBytes += buf.byteLength;
            if (downloadedBytes > maxFileSizeBytes) {
              localAbort.abort();
              throw new Error(`Размер файла превышает лимит ${formatBytes(maxFileSizeBytes)}`);
            }

            completedBuffers.set(segIndex, buf);
            completedSegments += 1;
            reportProgress();
            await flushReadySegments();
            break;
          } catch (err) {
            networkErrors += 1;
            if (localAbort.signal.aborted || networkErrors >= MAX_RETRIES) {
              localAbort.abort();
              throw err;
            }
            await sleep(400 * networkErrors, localAbort.signal);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, (_, idx) => worker(idx)));
    await flushReadySegments();

    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    onProgress({
      progress: 97,
      downloadedBytes,
      totalBytes: downloadedBytes,
      statusDetail: 'Сборка финального MP4…',
    });

    await remuxLocalTsToMp4(tsPath, outputPath, signal, onSpawnFfmpeg);
    return {
      usedFastPath: true,
      durationSeconds: parsed.totalDuration > 0 ? Math.round(parsed.totalDuration) : undefined,
    };
  } finally {
    signal.removeEventListener('abort', onOuterAbort);
    writer.destroy();
    await fs.unlink(tsPath).catch(() => {});
  }
}
