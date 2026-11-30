import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { DriveOffloadJob, LibraryVideo } from '../src/shared/types.ts';
import { formatBytes, MAX_TOTAL_MEDIA_BYTES } from '../src/shared/videoUtils.ts';
import { SpeedTracker } from './fastDownload.ts';
import { resolveSafeVideoPath } from './security.ts';
import {
  getLibraryVideoById,
  getLibraryVideos,
  updateLibraryVideoDriveState,
  VIDEOS_DIR,
} from './storage.ts';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_FOLDER_NAME = 'Кадр — Медиатека';
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB (must be multiple of 256 KiB)
const STREAM_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

interface DriveStreamSession {
  token: string;
  driveFileId: string;
  accessToken: string;
  mimeType: string;
  fileName: string;
  expiresAt: number;
}

const offloadJobs = new Map<string, DriveOffloadJob>();
const activeUploads = new Map<string, AbortController>();
const streamSessions = new Map<string, DriveStreamSession>();

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+([^\s]{16,4096})$/i);
  return match?.[1] ?? null;
}

export function isValidDriveFileId(id: string): boolean {
  return /^[A-Za-z0-9_-]{8,128}$/.test(id);
}

export function sanitizeDriveFilename(title: string): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  const base = cleaned || 'video';
  return base.toLowerCase().endsWith('.mp4') ? base : `${base}.mp4`;
}

export function computeUploadProgress(uploadedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, uploadedBytes / totalBytes));
  return Math.min(99, Math.max(1, Math.round(ratio * 99)));
}

export function listDriveOffloadJobs(): DriveOffloadJob[] {
  return Array.from(offloadJobs.values());
}

export function getDriveOffloadJob(videoId: string): DriveOffloadJob | null {
  return offloadJobs.get(videoId) ?? null;
}

function updateOffloadJob(videoId: string, patch: Partial<DriveOffloadJob>): void {
  const current = offloadJobs.get(videoId);
  if (!current) return;
  Object.assign(current, patch, { updatedAt: new Date().toISOString() });
}

function formatDriveApiError(status: number, bodyText: string): string {
  if (status === 401) {
    return 'Сессия Google Диска истекла. Войдите через Google снова.';
  }
  if (status === 403) {
    if (bodyText.toLowerCase().includes('storagequotaexceeded')) {
      return 'На вашем Google Диске закончилось свободное место.';
    }
    return 'Нет доступа к Google Диску. Проверьте разрешение приложения и попробуйте снова.';
  }
  if (status === 404) {
    return 'Файл не найден на Google Диске (возможно, он был удалён вручную).';
  }
  return `Ошибка Google Диска (HTTP ${status})`;
}

async function findOrCreateKadrFolder(
  accessToken: string,
  signal: AbortSignal,
): Promise<string> {
  const q = `name = '${DRIVE_FOLDER_NAME.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const searchUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;

  const searchRes = await fetch(searchUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (!searchRes.ok) {
    const text = await searchRes.text().catch(() => '');
    throw new Error(formatDriveApiError(searchRes.status, text));
  }

  const searchData = (await searchRes.json()) as {
    files?: Array<{ id?: string; name?: string }>;
  };
  const existingId = searchData.files?.find((f) => f.id)?.id;
  if (existingId && isValidDriveFileId(existingId)) {
    return existingId;
  }

  const createRes = await fetch(`${DRIVE_API_BASE}/files?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      name: DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
    signal,
  });

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    throw new Error(formatDriveApiError(createRes.status, text));
  }

  const created = (await createRes.json()) as { id?: string };
  if (!created.id || !isValidDriveFileId(created.id)) {
    throw new Error('Не удалось создать папку на Google Диске');
  }
  return created.id;
}

export async function startDriveOffload(params: {
  videoId: string;
  accessToken: string;
  deleteLocalAfterUpload: boolean;
}): Promise<DriveOffloadJob> {
  const { videoId, accessToken, deleteLocalAfterUpload } = params;

  const existingActive = activeUploads.get(videoId);
  if (existingActive) {
    const current = offloadJobs.get(videoId);
    if (current) return current;
  }

  const video = await getLibraryVideoById(videoId);
  if (!video) {
    throw new Error('Видео не найдено в медиатеке');
  }
  if (video.storageLocation === 'drive') {
    throw new Error('Это видео уже перенесено на Google Диск');
  }

  const filePath = resolveSafeVideoPath(VIDEOS_DIR, video.fileName);
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw new Error('Локальный файл видео отсутствует на сервере');
  }

  const job: DriveOffloadJob = {
    videoId,
    status: 'uploading',
    progress: 1,
    uploadedBytes: 0,
    totalBytes: stat.size,
    statusDetail: 'Подготовка папки «Кадр — Медиатека» на Google Диске…',
    deleteLocalAfterUpload,
    updatedAt: new Date().toISOString(),
  };
  offloadJobs.set(videoId, job);

  const abortController = new AbortController();
  activeUploads.set(videoId, abortController);

  void runResumableUpload({
    video,
    filePath,
    totalBytes: stat.size,
    accessToken,
    deleteLocalAfterUpload,
    signal: abortController.signal,
  });

  return job;
}

async function runResumableUpload(params: {
  video: LibraryVideo;
  filePath: string;
  totalBytes: number;
  accessToken: string;
  deleteLocalAfterUpload: boolean;
  signal: AbortSignal;
}): Promise<void> {
  const { video, filePath, totalBytes, accessToken, deleteLocalAfterUpload, signal } = params;
  const driveFileName = sanitizeDriveFilename(video.title);

  try {
    const folderId = await findOrCreateKadrFolder(accessToken, signal);

    updateOffloadJob(video.id, {
      progress: 2,
      statusDetail: 'Открытие сессии загрузки на Google Диск…',
    });

    // Initiate Google Drive Resumable Upload session
    const initRes = await fetch(
      `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size,webViewLink`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': video.mimeType || 'video/mp4',
          'X-Upload-Content-Length': String(totalBytes),
        },
        body: JSON.stringify({
          name: driveFileName,
          parents: [folderId],
          description: `Сохранено из «Кадр» (${video.channel || video.platform})`,
        }),
        signal,
      },
    );

    if (!initRes.ok) {
      const text = await initRes.text().catch(() => '');
      throw new Error(formatDriveApiError(initRes.status, text));
    }

    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl || !uploadUrl.startsWith('https://')) {
      throw new Error('Google Диск не вернул адрес сессии загрузки');
    }

    const handle = await fs.open(filePath, 'r');
    const speedTracker = new SpeedTracker(3500);
    let offset = 0;
    let uploadedPayload: { id?: string; name?: string; webViewLink?: string } | null = null;

    try {
      while (offset < totalBytes) {
        if (signal.aborted) {
          throw new Error('Выгрузка на Google Диск отменена');
        }

        const chunkLen = Math.min(RESUMABLE_CHUNK_BYTES, totalBytes - offset);
        const buffer = Buffer.allocUnsafe(chunkLen);
        const { bytesRead } = await handle.read(buffer, 0, chunkLen, offset);
        if (bytesRead <= 0) break;

        const slice = bytesRead === chunkLen ? buffer : buffer.subarray(0, bytesRead);
        const endByte = offset + bytesRead - 1;

        let chunkRes: Response | null = null;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            chunkRes = await fetch(uploadUrl, {
              method: 'PUT',
              headers: {
                'Content-Type': video.mimeType || 'video/mp4',
                'Content-Length': String(bytesRead),
                'Content-Range': `bytes ${offset}-${endByte}/${totalBytes}`,
              },
              body: slice,
              signal,
            });
            if (chunkRes.status === 308 || chunkRes.ok) {
              break;
            }
            if (chunkRes.status >= 500 && attempt < 3) {
              await new Promise((r) => setTimeout(r, 800 * attempt));
              continue;
            }
            const errText = await chunkRes.text().catch(() => '');
            throw new Error(formatDriveApiError(chunkRes.status, errText));
          } catch (err) {
            lastErr = err;
            if (signal.aborted || attempt >= 3) throw err;
            await new Promise((r) => setTimeout(r, 800 * attempt));
          }
        }

        if (!chunkRes) {
          throw lastErr instanceof Error ? lastErr : new Error('Сбой передачи фрагмента');
        }

        offset += bytesRead;
        const speed = speedTracker.record(offset);
        updateOffloadJob(video.id, {
          progress: computeUploadProgress(offset, totalBytes),
          uploadedBytes: offset,
          speedBytesPerSec: speed > 0 ? speed : undefined,
          statusDetail: `Выгрузка на Google Диск (${formatBytes(offset)} / ${formatBytes(totalBytes)})`,
        });

        if (chunkRes.status === 200 || chunkRes.status === 201) {
          uploadedPayload = (await chunkRes.json()) as {
            id?: string;
            name?: string;
            webViewLink?: string;
          };
          break;
        }
      }
    } finally {
      await handle.close().catch(() => {});
    }

    if (!uploadedPayload?.id || !isValidDriveFileId(uploadedPayload.id)) {
      throw new Error('Google Диск не подтвердил сохранение видеофайла');
    }

    const webViewLink =
      uploadedPayload.webViewLink && uploadedPayload.webViewLink.startsWith('https://')
        ? uploadedPayload.webViewLink
        : `https://drive.google.com/file/d/${uploadedPayload.id}/view`;

    if (deleteLocalAfterUpload) {
      await fs.unlink(filePath).catch(() => {});
    }

    await updateLibraryVideoDriveState(video.id, {
      storageLocation: deleteLocalAfterUpload ? 'drive' : 'both',
      driveFileId: uploadedPayload.id,
      driveFileName: uploadedPayload.name || driveFileName,
      driveWebViewLink: webViewLink,
      uploadedToDriveAt: new Date().toISOString(),
    });

    updateOffloadJob(video.id, {
      status: 'completed',
      progress: 100,
      uploadedBytes: totalBytes,
      driveFileId: uploadedPayload.id,
      driveWebViewLink: webViewLink,
      statusDetail: deleteLocalAfterUpload
        ? 'Перенесено на Google Диск · место на сервере освобождено'
        : 'Скопировано на Google Диск',
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Не удалось выгрузить видео на Google Диск';
    updateOffloadJob(video.id, {
      status: 'error',
      errorMessage: message,
      statusDetail: message,
    });
  } finally {
    activeUploads.delete(video.id);
  }
}

export async function restoreLibraryVideoFromDrive(params: {
  videoId: string;
  accessToken: string;
}): Promise<LibraryVideo> {
  const { videoId, accessToken } = params;
  const video = await getLibraryVideoById(videoId);
  if (!video || !video.driveFileId || !isValidDriveFileId(video.driveFileId)) {
    throw new Error('Видео на Google Диске не найдено');
  }

  const allVideos = await getLibraryVideos();
  const localUsedBytes = allVideos
    .filter((v) => v.storageLocation !== 'drive')
    .reduce((sum, v) => sum + Math.max(0, v.fileSizeBytes || 0), 0);
  if (localUsedBytes + video.fileSizeBytes > MAX_TOTAL_MEDIA_BYTES) {
    throw new Error(
      `Недостаточно места на сервере для возврата файла (${formatBytes(video.fileSizeBytes)}).`,
    );
  }

  const targetPath = resolveSafeVideoPath(VIDEOS_DIR, video.fileName);
  const tempPath = resolveSafeVideoPath(VIDEOS_DIR, `${video.id}.restore.mp4`);

  const res = await fetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(video.driveFileId)}?alt=media`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(formatDriveApiError(res.status, text));
  }

  try {
    const nodeStream = Readable.fromWeb(
      res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    const writer = createWriteStream(tempPath);
    await new Promise<void>((resolve, reject) => {
      nodeStream.on('error', reject);
      writer.on('error', reject);
      writer.on('finish', resolve);
      nodeStream.pipe(writer);
    });
    await fs.rename(tempPath, targetPath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }

  const updated = await updateLibraryVideoDriveState(video.id, {
    storageLocation: 'both',
  });
  if (!updated) {
    throw new Error('Не удалось обновить запись в медиатеке');
  }
  return updated;
}

export async function deleteDriveFile(
  driveFileId: string,
  accessToken: string,
): Promise<void> {
  if (!isValidDriveFileId(driveFileId)) {
    throw new Error('Некорректный идентификатор файла Google Диска');
  }
  const res = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text().catch(() => '');
    throw new Error(formatDriveApiError(res.status, text));
  }
}

export function createDriveStreamSession(params: {
  driveFileId: string;
  accessToken: string;
  mimeType: string;
  fileName: string;
}): string {
  cleanupExpiredStreamSessions();
  const token = crypto.randomBytes(24).toString('hex');
  streamSessions.set(token, {
    token,
    driveFileId: params.driveFileId,
    accessToken: params.accessToken,
    mimeType: params.mimeType || 'video/mp4',
    fileName: params.fileName || 'video.mp4',
    expiresAt: Date.now() + STREAM_SESSION_TTL_MS,
  });
  return token;
}

export function getDriveStreamSession(token: string): DriveStreamSession | null {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const session = streamSessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    streamSessions.delete(token);
    return null;
  }
  return session;
}

export function revokeDriveStreamSessions(): void {
  streamSessions.clear();
}

function cleanupExpiredStreamSessions(): void {
  const now = Date.now();
  for (const [token, session] of streamSessions.entries()) {
    if (now > session.expiresAt) {
      streamSessions.delete(token);
    }
  }
}

export async function fetchDriveMediaRange(params: {
  session: DriveStreamSession;
  rangeHeader?: string;
  signal: AbortSignal;
}): Promise<Response> {
  const { session, rangeHeader, signal } = params;
  const MAX_CHUNK = 2 * 1024 * 1024;
  let start = 0;
  let end = MAX_CHUNK - 1;
  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      start = match[1] ? Number(match[1]) : 0;
      const requestedEnd = match[2] ? Number(match[2]) : start + MAX_CHUNK - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      end = Number.isFinite(requestedEnd)
        ? Math.min(requestedEnd, start + MAX_CHUNK - 1)
        : start + MAX_CHUNK - 1;
      if (end < start) end = start + MAX_CHUNK - 1;
    }
  }

  return fetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(session.driveFileId)}?alt=media`,
    {
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Range: `bytes=${start}-${end}`,
      },
      signal,
    },
  );
}
