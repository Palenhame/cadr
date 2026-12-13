import Hls from 'hls.js';
import { computeThumbnailBucket } from '../shared/playerEnhancements';

const THUMB_WIDTH = 192;
const THUMB_HEIGHT = 108;
const MAX_CACHED_FRAMES = 64;
const SEEK_TIMEOUT_MS = 4500;
const SCRUB_DEBOUNCE_MS = 110;

export interface ThumbnailFrameResult {
  dataUrl: string | null;
  bucketIndex: number;
  isApproximate: boolean;
}

/**
 * Appends `thumb=1` to internal `/api/preview/` media URLs so the server skips
 * expensive multi-segment background read-ahead for lightweight hover thumbnail probes.
 */
function tagThumbnailUrl(rawUrl: string): string {
  if (!rawUrl.startsWith('/api/preview/')) return rawUrl;
  return rawUrl.includes('?') ? `${rawUrl}&thumb=1` : `${rawUrl}?thumb=1`;
}

/**
 * Lazy offscreen video frame extractor for interactive timeline scrubbing previews.
 * Uses a dedicated muted hidden `<video>` (and a lightweight lowest-bitrate `Hls` instance
 * when previewing `.m3u8` streams) with debounced seeks and instant `cancelPending()` on seek
 * commit so scrubbing previews never compete with main 1080p/4K playback or overflow MediaSource.
 */
export class TimelineThumbnailExtractor {
  private readonly url: string;
  private readonly kind: 'mp4' | 'hls';
  private video: HTMLVideoElement | null = null;
  private hls: Hls | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private cache = new Map<number, string>();
  private initialized = false;
  private destroyed = false;
  private metadataReady = false;
  private failed = false;
  private isBusy = false;
  private debounceTimer: number | null = null;
  private pendingTarget: { bucketIndex: number; bucketTimeSec: number } | null = null;
  private listeners = new Set<(bucketIndex: number, dataUrl: string) => void>();

  constructor(url: string, kind: 'mp4' | 'hls') {
    this.url = tagThumbnailUrl(url);
    this.kind = kind;
  }

  subscribe(listener: (bucketIndex: number, dataUrl: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Immediately cancels queued offscreen seeks and pauses thumbnail HLS loading
   * so committing a seek on the main 4K player gets 100% of browser sockets and bandwidth.
   */
  cancelPending(): void {
    this.pendingTarget = null;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.hls) {
      try {
        this.hls.stopLoad();
      } catch {
        // Ignore stopLoad race
      }
    }
  }

  /**
   * Immediately returns either the exact cached frame or the closest previously decoded
   * nearby frame (within 4 buckets) while scheduling a debounced offscreen seek for the exact bucket.
   */
  requestFrame(timeSec: number, durationSec: number): ThumbnailFrameResult {
    const { bucketIndex, bucketTimeSec } = computeThumbnailBucket(timeSec, durationSec);

    const exact = this.cache.get(bucketIndex);
    if (exact) {
      // Refresh LRU position
      this.cache.delete(bucketIndex);
      this.cache.set(bucketIndex, exact);
      return { dataUrl: exact, bucketIndex, isApproximate: false };
    }

    if (!this.destroyed && !this.failed) {
      this.pendingTarget = { bucketIndex, bucketTimeSec };
      if (this.debounceTimer !== null) {
        window.clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        if (this.destroyed || this.failed || !this.pendingTarget) return;
        this.ensureInitialized();
        void this.pumpQueue();
      }, SCRUB_DEBOUNCE_MS);
    }

    // Return nearest cached frame within 4 buckets so rapid dragging feels fluid
    let nearestUrl: string | null = null;
    let bestDist = 5;
    for (const [idx, dataUrl] of this.cache.entries()) {
      const dist = Math.abs(idx - bucketIndex);
      if (dist < bestDist) {
        bestDist = dist;
        nearestUrl = dataUrl;
      }
    }

    return {
      dataUrl: nearestUrl,
      bucketIndex,
      isApproximate: Boolean(nearestUrl),
    };
  }

  private ensureInitialized(): void {
    if (this.initialized || this.destroyed || typeof document === 'undefined') return;
    this.initialized = true;

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.crossOrigin = 'anonymous';
    this.video = video;

    const canvas = document.createElement('canvas');
    canvas.width = THUMB_WIDTH;
    canvas.height = THUMB_HEIGHT;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });

    const onLoadedMeta = () => {
      if (this.destroyed) return;
      this.metadataReady = true;
      void this.pumpQueue();
    };
    const onError = () => {
      if (this.destroyed) return;
      // Ignore HLS teardown errors; mark MP4 preview extractor failed cleanly
      if (this.kind === 'mp4') {
        this.failed = true;
      }
    };
    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    video.addEventListener('error', onError);

    if (this.kind === 'hls' && Hls.isSupported()) {
      try {
        const hls = new Hls({
          enableWorker: false,
          startLevel: 0,
          autoStartLoad: false,
          testBandwidth: false,
          maxBufferLength: 1,
          maxMaxBufferLength: 2,
          maxBufferSize: 8 * 1000 * 1000,
          backBufferLength: 0,
          fragLoadingMaxRetry: 1,
          manifestLoadingMaxRetry: 1,
          levelLoadingMaxRetry: 1,
        });
        this.hls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, (_ev, data) => {
          if (this.destroyed) return;
          // Lock to lowest-height quality level for minimal bandwidth & RAM footprint
          if (data.levels && data.levels.length > 1) {
            let lowestIdx = 0;
            let lowestHeight = data.levels[0]?.height || 9999;
            for (let i = 1; i < data.levels.length; i += 1) {
              const h = data.levels[i]?.height || 9999;
              if (h < lowestHeight) {
                lowestHeight = h;
                lowestIdx = i;
              }
            }
            hls.currentLevel = lowestIdx;
          } else {
            hls.currentLevel = 0;
          }
          this.metadataReady = true;
          void this.pumpQueue();
        });
        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            this.failed = true;
            this.destroyHls();
          }
        });
        hls.loadSource(this.url);
        hls.attachMedia(video);
      } catch {
        this.failed = true;
      }
    } else {
      video.src = this.url;
      try {
        video.load();
      } catch {
        // Ignore load errors
      }
    }
  }

  private async pumpQueue(): Promise<void> {
    if (this.isBusy || this.destroyed || this.failed || !this.video || !this.metadataReady) {
      return;
    }

    while (this.pendingTarget && !this.destroyed && !this.failed) {
      const target = this.pendingTarget;
      this.pendingTarget = null;

      if (this.cache.has(target.bucketIndex)) {
        continue;
      }

      this.isBusy = true;
      try {
        if (this.hls) {
          this.hls.startLoad(target.bucketTimeSec);
        }
        const dataUrl = await this.captureFrameAt(target.bucketTimeSec);
        if (dataUrl && !this.destroyed) {
          this.storeInCache(target.bucketIndex, dataUrl);
          for (const listener of this.listeners) {
            listener(target.bucketIndex, dataUrl);
          }
        }
      } catch {
        // Skip failed frame without breaking future scrubs
      } finally {
        this.isBusy = false;
      }
    }

    // Stop background segment loading immediately once no more scrub frames are queued
    if (!this.pendingTarget && this.hls && !this.destroyed) {
      try {
        this.hls.stopLoad();
      } catch {
        // Ignore stopLoad race
      }
    }
  }

  private captureFrameAt(timeSec: number): Promise<string | null> {
    const video = this.video;
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!video || !canvas || !ctx || this.destroyed) {
      return Promise.resolve(null);
    }

    return new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (result: string | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onErr);
        resolve(result);
      };

      const drawCurrentFrame = () => {
        if (this.destroyed || video.videoWidth <= 0 || video.videoHeight <= 0) {
          finish(null);
          return;
        }
        try {
          const vw = video.videoWidth;
          const vh = video.videoHeight;
          const aspect = vw / vh;
          const targetAspect = THUMB_WIDTH / THUMB_HEIGHT;
          let sx = 0;
          let sy = 0;
          let sw = vw;
          let sh = vh;
          if (aspect > targetAspect) {
            sw = vh * targetAspect;
            sx = (vw - sw) / 2;
          } else if (aspect < targetAspect) {
            sh = vw / targetAspect;
            sy = (vh - sh) / 2;
          }
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
          ctx.drawImage(video, sx, sy, sw, sh, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
          finish(dataUrl);
        } catch {
          // SecurityError if a remote source lacked CORS headers — disable extractor gracefully
          this.failed = true;
          finish(null);
        }
      };

      const onSeeked = () => {
        if (video.readyState >= 2 && video.videoWidth > 0) {
          drawCurrentFrame();
        } else {
          const onData = () => drawCurrentFrame();
          video.addEventListener('loadeddata', onData, { once: true });
          window.setTimeout(() => {
            video.removeEventListener('loadeddata', onData);
            drawCurrentFrame();
          }, 250);
        }
      };

      const onErr = () => finish(null);

      const timer = window.setTimeout(() => finish(null), SEEK_TIMEOUT_MS);
      video.addEventListener('seeked', onSeeked, { once: true });
      video.addEventListener('error', onErr, { once: true });

      try {
        const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : timeSec;
        const clamped = Math.max(0.1, Math.min(Math.max(0.1, dur - 0.25), timeSec));
        if (Math.abs(video.currentTime - clamped) < 0.15 && video.readyState >= 2) {
          drawCurrentFrame();
          return;
        }
        video.currentTime = clamped;
      } catch {
        finish(null);
      }
    });
  }

  private storeInCache(bucketIndex: number, dataUrl: string): void {
    if (this.cache.has(bucketIndex)) {
      this.cache.delete(bucketIndex);
    }
    this.cache.set(bucketIndex, dataUrl);
    while (this.cache.size > MAX_CACHED_FRAMES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private destroyHls(): void {
    const hls = this.hls;
    this.hls = null;
    if (hls) {
      try {
        hls.destroy();
      } catch {
        // Ignore teardown race
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelPending();
    this.listeners.clear();
    this.destroyHls();
    const video = this.video;
    this.video = null;
    if (video) {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.canvas = null;
    this.ctx = null;
    this.cache.clear();
  }
}
