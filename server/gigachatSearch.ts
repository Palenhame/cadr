import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import type {
  DeepSearchAnalysis,
  MediaContentType,
  SearchProgressEvent,
  SearchResponse,
  SearchScope,
  VideoSearchResult,
} from '../src/shared/types.ts';
import {
  AVG_TOKENS_WITHOUT_OPTIMIZATION,
  extractHostnameLabel,
  isAnimePlatform,
  platformLabel,
} from '../src/shared/videoUtils.ts';
import {
  isAllEpisodesCollection,
  isFreeFormDescriptiveQuery,
  isIndividualEpisode,
} from '../src/shared/searchRelevance.ts';
import {
  collectRawCandidatesForDeepSearch,
  type RawDeepSearchBatch,
} from './directSearch.ts';
import {
  researchEntityViaSearchEngine,
  searchOpenWebForMedia,
  type EntityReconResult,
  type OpenWebDiscoveryResult,
} from './webDiscovery.ts';

const GIGACHAT_OAUTH_HOST = 'ngw.devices.sberbank.ru';
const GIGACHAT_OAUTH_PORT = 9443;
const GIGACHAT_OAUTH_PATH = '/api/v2/oauth';

const GIGACHAT_API_HOST = 'api.giga.chat';
const GIGACHAT_API_PORT = 443;
const GIGACHAT_CHAT_PATH = '/v1/chat/completions';
const GIGACHAT_MODEL = 'GigaChat-2';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const bundledCaFile = path.join(moduleDir, 'certs', 'russian_trusted_ca_bundle.pem');
const sourceCaFile = path.join(moduleDir, '..', 'certs', 'russian_trusted_ca_bundle.pem');

export function resolveGigaChatCaBundle(
  envCaFile: string | undefined = process.env.GIGACHAT_CA_FILE,
): string[] | undefined {
  const explicitPath = envCaFile?.trim();
  const targetPath = explicitPath || [bundledCaFile, sourceCaFile].find((file) => existsSync(file));
  if (!targetPath) return undefined;
  return [...tls.rootCertificates, readFileSync(targetPath, 'utf8')];
}

let sberHttpsAgent: https.Agent | undefined;

function getSberHttpsAgent(): https.Agent {
  if (!sberHttpsAgent) {
    sberHttpsAgent = new https.Agent({
      keepAlive: true,
      ca: resolveGigaChatCaBundle(process.env.GIGACHAT_CA_FILE),
    });
  }
  return sberHttpsAgent;
}

interface CachedGigaChatToken {
  accessToken: string;
  expiresAt: number;
}

let cachedToken: CachedGigaChatToken | null = null;

export function getGigaChatConfig(): {
  authKey: string;
  scope: string;
  configured: boolean;
} {
  const authKey = (process.env.GIGACHAT_AUTH_KEY || '').trim();
  const scope = (process.env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS').trim() || 'GIGACHAT_API_PERS';
  return {
    authKey,
    scope,
    configured: authKey.length >= 16,
  };
}

export function isGigaChatConfigured(): boolean {
  return getGigaChatConfig().configured;
}

export function mediaTypeLabel(type: MediaContentType): string {
  switch (type) {
    case 'movie':
      return 'Фильм';
    case 'anime':
      return 'Аниме';
    case 'cartoon':
      return 'Мультфильм';
    case 'series':
      return 'Сериал';
    case 'music':
      return 'Клип / музыка';
    case 'video':
    default:
      return 'Видео / ролик';
  }
}

interface SberRequestResult {
  status: number;
  body: string;
}

function sberHttpsPost(params: {
  host: typeof GIGACHAT_OAUTH_HOST | typeof GIGACHAT_API_HOST;
  port: number;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
}): Promise<SberRequestResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: params.host,
        port: params.port,
        path: params.path,
        method: 'POST',
        agent: getSberHttpsAgent(),
        servername: params.host,
        headers: {
          ...params.headers,
          'Content-Length': Buffer.byteLength(params.body, 'utf8'),
        },
        timeout: params.timeoutMs ?? 28_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('GigaChat timeout'));
    });
    req.on('error', reject);
    req.write(params.body);
    req.end();
  });
}

async function fetchGigaChatAccessToken(): Promise<string> {
  const { authKey, scope, configured } = getGigaChatConfig();
  if (!configured) {
    throw new Error(
      'Ключ GigaChat API не настроен. Добавьте GIGACHAT_AUTH_KEY в Settings → Secrets (и при необходимости GIGACHAT_SCOPE=GIGACHAT_API_PERS).',
    );
  }

  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt - 60_000 > now) {
    return cachedToken.accessToken;
  }

  const res = await sberHttpsPost({
    host: GIGACHAT_OAUTH_HOST,
    port: GIGACHAT_OAUTH_PORT,
    path: GIGACHAT_OAUTH_PATH,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      RqUID: crypto.randomUUID(),
      Authorization: `Basic ${authKey}`,
    },
    body: `scope=${encodeURIComponent(scope)}`,
    timeoutMs: 14_000,
  });

  if (res.status !== 200) {
    throw new Error(
      formatGigaChatError(new Error(`OAuth HTTP ${res.status}`)),
    );
  }

  const parsed = JSON.parse(res.body) as {
    access_token?: string;
    expires_at?: number;
  };
  if (!parsed.access_token) {
    throw new Error('GigaChat не вернул токен доступа');
  }

  cachedToken = {
    accessToken: parsed.access_token,
    expiresAt:
      typeof parsed.expires_at === 'number' && parsed.expires_at > now
        ? parsed.expires_at
        : now + 25 * 60 * 1000,
  };
  return cachedToken.accessToken;
}

export interface GigaChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GigaChatCompletionResult {
  content: string;
  model: string;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}

async function callGigaChatCompletion(params: {
  messages: GigaChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<GigaChatCompletionResult> {
  const accessToken = await fetchGigaChatAccessToken();

  const requestBody = JSON.stringify({
    model: GIGACHAT_MODEL,
    temperature: params.temperature ?? 0.1,
    max_tokens: params.maxTokens ?? 450,
    messages: params.messages,
  });

  const chatRes = await sberHttpsPost({
    host: GIGACHAT_API_HOST,
    port: GIGACHAT_API_PORT,
    path: GIGACHAT_CHAT_PATH,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: requestBody,
    timeoutMs: params.timeoutMs ?? 30_000,
  });

  if (chatRes.status === 401) {
    cachedToken = null;
    throw new Error(formatGigaChatError(new Error('HTTP 401')));
  }
  if (chatRes.status !== 200) {
    throw new Error(
      formatGigaChatError(new Error(`HTTP ${chatRes.status}: ${chatRes.body.slice(0, 180)}`)),
    );
  }

  const chatData = JSON.parse(chatRes.body) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const promptTokens = chatData.usage?.prompt_tokens ?? 0;
  const outputTokens = chatData.usage?.completion_tokens ?? 0;
  const totalTokens = chatData.usage?.total_tokens ?? promptTokens + outputTokens;

  return {
    content: chatData.choices?.[0]?.message?.content || '',
    model: chatData.model || GIGACHAT_MODEL,
    promptTokens,
    outputTokens,
    totalTokens,
  };
}

export interface GigaChatExpansion {
  correctedQuery: string;
  altQuery?: string;
}

export interface GigaChatIntent {
  contentType: MediaContentType;
  canonicalTitle: string;
  originalTitle?: string;
  releaseYear?: string;
  seasonsInfo?: string;
  searchQueries: string[];
  webQueries: string[];
  didYouMean: string[];
  mustHave: string;
  exclude: string;
}

function normalizeTitleKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips descriptive parenthetical qualifiers that models sometimes append to titles
 * (e.g. "Шерлок (современный)" -> "Шерлок", "Шерлок (телесериал, BBC, 2010–2017)" -> "Шерлок")
 * so strict title token filtering never rejects real videos for missing "(современный)".
 */
export function sanitizeCanonicalTitle(rawTitle: string): string {
  let clean = rawTitle.trim().replace(/^["«']+|["»']+$/g, '').trim();
  const trailingQualifierRe =
    /\s*\((?:(?:теле)?сериал|мини-сериал|мультсериал|мультфильм|мультик|фильм|аниме|дорама|современн[^)]*|стар(?:ый|ая|ое)[^)]*|нов(?:ый|ая|ое)[^)]*|британск[^)]*|английск[^)]*|американск[^)]*|корейск[^)]*|японск[^)]*|русск[^)]*|советск[^)]*|bbc|netflix|hbo|disney|tv\s+series|series|movie|film|\d{4}(?:\s*[-–—]\s*\d{4})?)[^)]*\)\s*$/i;

  for (let i = 0; i < 3; i += 1) {
    const next = clean.replace(trailingQualifierRe, '').trim();
    if (next === clean || next.length < 2) break;
    clean = next;
  }

  return clean.replace(/\s+/g, ' ').trim();
}

function normalizeUrlKey(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, '');
}

function extractJsonObject(rawContent: string): Record<string, unknown> | null {
  const cleaned = rawContent
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    try {
      const relaxed = jsonMatch[0].replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(relaxed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function inferFallbackMediaType(query: string, scope: SearchScope): MediaContentType {
  if (scope === 'anime') return 'anime';
  if (scope === 'movies') return 'movie';
  const lower = query.toLowerCase();
  if (/(?:аниме|anime|озвучк|anilibria|animevost)/i.test(lower)) return 'anime';
  if (/(?:мультфильм|мультик|cartoon)/i.test(lower)) return 'cartoon';
  if (/(?:сериал|сезон|серия|серии)/i.test(lower)) return 'series';
  if (/(?:клип|песня|концерт|live|трек|music)/i.test(lower)) return 'music';
  if (
    /(?:обзор|гайд|урок|туториал|интервью|подкаст|стрим|прохождение|реакция|разбор|как сделать|видео про|топ\s+\d)/i.test(
      lower,
    )
  ) {
    return 'video';
  }
  return 'movie';
}

function parseMediaType(raw: unknown, query: string, scope: SearchScope): MediaContentType {
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'movie' || norm === 'film' || norm === 'фильм') return 'movie';
    if (norm === 'anime' || norm === 'аниме') return 'anime';
    if (norm === 'cartoon' || norm === 'мультфильм' || norm === 'мультик') return 'cartoon';
    if (norm === 'series' || norm === 'tv' || norm === 'сериал') return 'series';
    if (norm === 'music' || norm === 'clip' || norm === 'клип' || norm === 'музыка') {
      return 'music';
    }
    if (
      norm === 'video' ||
      norm === 'clip_video' ||
      norm === 'vlog' ||
      norm === 'review' ||
      norm === 'видео' ||
      norm === 'ролик'
    ) {
      return 'video';
    }
  }
  return inferFallbackMediaType(query, scope);
}

export function parseGigaChatIntent(
  rawContent: string,
  fallbackQuery: string,
  scope: SearchScope = 'priority',
): GigaChatIntent {
  const cleanFallback = fallbackQuery.trim();
  const obj = extractJsonObject(rawContent);

  if (!obj) {
    const contentType = inferFallbackMediaType(cleanFallback, scope);
    return {
      contentType,
      canonicalTitle: cleanFallback,
      searchQueries: [cleanFallback],
      webQueries: [`${cleanFallback} смотреть онлайн сайт`],
      didYouMean: [],
      mustHave: '',
      exclude: '',
    };
  }

  const contentType = parseMediaType(obj.contentType ?? obj.type, cleanFallback, scope);

  const canonicalRaw =
    typeof obj.canonicalTitle === 'string' && obj.canonicalTitle.trim().length >= 2
      ? obj.canonicalTitle.trim()
      : typeof obj.canonical === 'string' && obj.canonical.trim().length >= 2
        ? obj.canonical.trim()
        : typeof obj.corrected === 'string' && obj.corrected.trim().length >= 2
          ? obj.corrected.trim()
          : cleanFallback;
  const canonicalSanitized = sanitizeCanonicalTitle(canonicalRaw);
  const canonicalTitle = (canonicalSanitized.length >= 2 ? canonicalSanitized : canonicalRaw).slice(
    0,
    120,
  );

  const originalRaw =
    typeof obj.originalTitle === 'string' && obj.originalTitle.trim().length >= 2
      ? sanitizeCanonicalTitle(obj.originalTitle.trim()).slice(0, 120)
      : typeof obj.alt === 'string' && obj.alt.trim().length >= 2
        ? sanitizeCanonicalTitle(obj.alt.trim()).slice(0, 120)
        : undefined;
  const originalTitle =
    originalRaw && normalizeTitleKey(originalRaw) !== normalizeTitleKey(canonicalTitle)
      ? originalRaw
      : undefined;

  const didYouMeanSet = new Set<string>();
  const didYouMean: string[] = [];
  const queryKey = normalizeTitleKey(cleanFallback);

  const pushSuggestion = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const clean = sanitizeCanonicalTitle(candidate).slice(0, 120);
    if (clean.length < 2) return;
    const key = normalizeTitleKey(clean);
    if (!key || key === queryKey || didYouMeanSet.has(key)) return;
    didYouMeanSet.add(key);
    didYouMean.push(clean);
  };

  if (Array.isArray(obj.didYouMean)) {
    for (const item of obj.didYouMean) {
      pushSuggestion(item);
      if (didYouMean.length >= 4) break;
    }
  }
  if (Array.isArray(obj.suggestions)) {
    for (const item of obj.suggestions) {
      pushSuggestion(item);
      if (didYouMean.length >= 4) break;
    }
  }
  if (
    normalizeTitleKey(canonicalTitle) !== queryKey &&
    !didYouMeanSet.has(normalizeTitleKey(canonicalTitle))
  ) {
    didYouMean.unshift(canonicalTitle);
  }

  const queriesSet = new Set<string>();
  const searchQueries: string[] = [];
  const pushQuery = (q: unknown) => {
    if (typeof q !== 'string') return;
    const clean = q.trim().slice(0, 120);
    if (clean.length < 2) return;
    const key = normalizeTitleKey(clean);
    if (!key || queriesSet.has(key)) return;
    queriesSet.add(key);
    searchQueries.push(clean);
  };

  pushQuery(canonicalTitle);
  if (Array.isArray(obj.searchQueries)) {
    for (const q of obj.searchQueries) {
      pushQuery(q);
      if (searchQueries.length >= 3) break;
    }
  }
  if (Array.isArray(obj.queries)) {
    for (const q of obj.queries) {
      pushQuery(q);
      if (searchQueries.length >= 3) break;
    }
  }
  if (originalTitle && searchQueries.length < 3) {
    pushQuery(originalTitle);
  }
  if (searchQueries.length === 0) {
    pushQuery(cleanFallback);
  }

  const webQueries: string[] = [];
  const webSet = new Set<string>();
  const pushWeb = (q: unknown) => {
    if (typeof q !== 'string') return;
    const clean = q.trim().slice(0, 140);
    if (clean.length < 3) return;
    const key = normalizeTitleKey(clean);
    if (!key || webSet.has(key)) return;
    webSet.add(key);
    webQueries.push(clean);
  };

  if (Array.isArray(obj.webQueries)) {
    for (const wq of obj.webQueries) {
      pushWeb(wq);
      if (webQueries.length >= 3) break;
    }
  }
  if (webQueries.length === 0) {
    if (contentType === 'series' || contentType === 'anime') {
      pushWeb(`${canonicalTitle} смотреть онлайн все серии сайт`);
      pushWeb(`${canonicalTitle} rutube плейлист`);
    } else {
      pushWeb(`${canonicalTitle} смотреть онлайн сайт`);
    }
  }

  const mustHave = typeof obj.mustHave === 'string' ? obj.mustHave.trim().slice(0, 240) : '';
  const exclude = typeof obj.exclude === 'string' ? obj.exclude.trim().slice(0, 240) : '';

  const rawYear =
    typeof obj.releaseYear === 'number'
      ? String(obj.releaseYear)
      : typeof obj.releaseYear === 'string'
        ? obj.releaseYear.trim()
        : typeof obj.year === 'number'
          ? String(obj.year)
          : typeof obj.year === 'string'
            ? obj.year.trim()
            : '';
  const releaseYear = /^\d{4}(?:\s*[-–—]\s*\d{4})?$/.test(rawYear)
    ? rawYear.slice(0, 20)
    : undefined;

  const seasonsInfo =
    typeof obj.seasonsInfo === 'string' && obj.seasonsInfo.trim().length >= 2
      ? obj.seasonsInfo.trim().slice(0, 60)
      : undefined;

  return {
    contentType,
    canonicalTitle,
    originalTitle,
    releaseYear,
    seasonsInfo,
    searchQueries: searchQueries.slice(0, 3),
    webQueries: webQueries.slice(0, 3),
    didYouMean: didYouMean.slice(0, 4),
    mustHave,
    exclude,
  };
}

export function parseGigaChatQueryExpansion(
  rawContent: string,
  fallbackQuery: string,
): GigaChatExpansion {
  const intent = parseGigaChatIntent(rawContent, fallbackQuery, 'priority');
  const alt =
    intent.originalTitle ||
    intent.searchQueries.find(
      (q) => normalizeTitleKey(q) !== normalizeTitleKey(intent.canonicalTitle),
    );
  return {
    correctedQuery: intent.canonicalTitle,
    altQuery: alt,
  };
}

function sanitizeLineText(text: string, maxLen: number): string {
  return text
    .replace(/[\r\n\t|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Formats candidate video results (including Rutube playlists and dedicated web domains)
 * into a compact, injection-safe numbered table for GigaChat semantic review and filtering.
 */
export function buildCandidateListForGigaChat(candidates: VideoSearchResult[]): string {
  return candidates
    .map((item, idx) => {
      const num = idx + 1;
      const plat =
        item.platform === 'web'
          ? `Сайт: ${extractHostnameLabel(item.url)}`
          : platformLabel(item.platform);
      const dur = item.duration && item.duration !== '—' ? item.duration : 'неизв.';
      const eps =
        item.hasEpisodes && item.episodesCount && item.episodesCount > 0
          ? item.platform === 'web'
            ? ` | ${item.episodesCount} сер.`
            : ` | ПЛЕЙЛИСТ ${item.episodesCount} сер.`
          : item.hasEpisodes
            ? ' | список серий'
            : '';
      const channel =
        item.platform === 'web'
          ? item.parsedInfo
            ? ` | ${sanitizeLineText(item.parsedInfo, 92)}`
            : ''
          : ` | ${sanitizeLineText(item.channel || plat, 34)}`;
      const title = sanitizeLineText(item.title || 'Без названия', 115);
      return `${num}. [${plat} | ${dur}${eps}${channel}] ${title}`;
    })
    .join('\n');
}

export interface GigaChatFilterVerdict {
  kept: VideoSearchResult[];
  summary?: string;
  parsedSuccessfully: boolean;
}

export function parseGigaChatFilterVerdict(
  rawContent: string,
  candidates: VideoSearchResult[],
): GigaChatFilterVerdict {
  const obj = extractJsonObject(rawContent);
  if (!obj) {
    return { kept: [], parsedSuccessfully: false };
  }

  const rawKeep = Array.isArray(obj.keep)
    ? obj.keep
    : Array.isArray(obj.selected)
      ? obj.selected
      : Array.isArray(obj.ids)
        ? obj.ids
        : null;

  if (!rawKeep) {
    return { kept: [], parsedSuccessfully: false };
  }

  const seenIdx = new Set<number>();
  const kept: VideoSearchResult[] = [];

  for (const entry of rawKeep) {
    let idNum: number | undefined;
    let tag: string | undefined;

    if (typeof entry === 'number') {
      idNum = entry;
    } else if (typeof entry === 'string') {
      const parsed = Number.parseInt(entry.trim(), 10);
      if (Number.isFinite(parsed)) idNum = parsed;
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const rawId = rec.id ?? rec.index ?? rec.num;
      if (typeof rawId === 'number') {
        idNum = rawId;
      } else if (typeof rawId === 'string') {
        const parsed = Number.parseInt(rawId.trim(), 10);
        if (Number.isFinite(parsed)) idNum = parsed;
      }
      const rawTag = rec.tag ?? rec.label ?? rec.note ?? rec.reason;
      if (typeof rawTag === 'string' && rawTag.trim().length > 0) {
        tag = sanitizeLineText(rawTag, 46);
      }
    }

    if (!idNum || !Number.isInteger(idNum)) continue;
    const zeroIdx = idNum - 1;
    if (zeroIdx < 0 || zeroIdx >= candidates.length || seenIdx.has(zeroIdx)) continue;
    seenIdx.add(zeroIdx);

    const base = candidates[zeroIdx];
    kept.push(tag ? { ...base, aiTag: tag } : base);
  }

  const summary =
    typeof obj.summary === 'string' && obj.summary.trim().length > 0
      ? sanitizeLineText(obj.summary, 340)
      : undefined;

  return {
    kept,
    summary,
    parsedSuccessfully: true,
  };
}

export function formatGigaChatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (lower.includes('не настроен') || lower.includes('gigachat_auth_key')) {
    return raw;
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized')) {
    return 'Неверный ключ или Scope для GigaChat API. Проверьте GIGACHAT_AUTH_KEY и GIGACHAT_SCOPE (обычно GIGACHAT_API_PERS) в Settings → Secrets.';
  }
  if (lower.includes('429') || lower.includes('limit') || lower.includes('quota')) {
    return 'Превышен лимит запросов GigaChat API (429). Попробуйте прямой поиск (0 токенов) или повторите позже.';
  }
  if (lower.includes('timeout') || lower.includes('econn') || lower.includes('enotfound')) {
    return 'Не удалось подключиться к серверу GigaChat API. Попробуйте снова или используйте прямой поиск (0 токенов).';
  }
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}

function buildFilterRulesForType(contentType: MediaContentType): string {
  switch (contentType) {
    case 'movie':
      return [
        'ПОЛЬЗОВАТЕЛЬ ИЩЕТ ПОЛНОМЕТРАЖНЫЙ ФИЛЬМ для просмотра и скачивания БЕЗ РЕКЛАМЫ прямо внутри приложения.',
        'Приоритет ранжирования:',
        '1) Полные версии фильма (обычно от 60–90 минут, 4K / 1080p / Full HD) на VK Видео и Rutube.',
        '2) Альтернативные полные версии с прямой загрузкой (Archive.org, Mail.ru, Dailymotion и др.).',
        'СТРОГО отсеивай: трейлеры, тизеры, обзоры, разборы, пересказы сюжета, реакции, стримы («смотрим фильм»), концерты/оркестры/саундтреки, ASMR, нарезки, прохождения игр и чужие фильмы.',
      ].join('\n');
    case 'cartoon':
      return [
        'ПОЛЬЗОВАТЕЛЬ ИЩЕТ МУЛЬТФИЛЬМ / МУЛЬТСЕРИАЛ для просмотра и скачивания БЕЗ РЕКЛАМЫ внутри приложения.',
        'СТРОГИЙ ПРИОРИТЕТ РАНЖИРОВАНИЯ (сверху вниз):',
        '1) ПЕРВЫМИ В СПИСКЕ — плейлисты Rutube с сериями и полные подборки «все серии» / полные сезоны / полнометражные мультфильмы на VK Видео и Rutube.',
        '2) ВТОРЫМИ (СРАЗУ ПОД «ВСЕ СЕРИИ») — отдельные чистые серии мультсериала (например «1 сезон 1 серия», «2 серия» и т.п.) на VK Видео и Rutube, чтобы пользователь мог скачать одну серию вместо 10-часового сборника!',
        '3) ТРЕТЬИМИ — профильные прямые источники с сериями.',
        'СТРОГО отсеивай: трейлеры, обзоры, реакции, стримы, пародии, летсплеи и фанатские нарезки.',
      ].join('\n');
    case 'anime':
      return [
        'ПОЛЬЗОВАТЕЛЬ ИЩЕТ АНИМЕ для просмотра и скачивания БЕЗ РЕКЛАМЫ прямо внутри приложения.',
        'СТРОГИЙ ПРИОРИТЕТ РАНЖИРОВАНИЯ (сверху вниз):',
        '1) ПЕРВЫМИ В СПИСКЕ — специализированные аниме-площадки с сериями и озвучками (AniLibria, AnimeVost, YummyAnime, Anime365, AnimeGO). Обязательно выбирай именно НУЖНЫЙ сезон!',
        '2) ВТОРЫМИ — плейлисты Rutube с сериями (ПЛЕЙЛИСТ N сер.) и подборки «все серии».',
        '3) ТРЕТЬИМИ — чистые отдельные полные серии на VK Видео и Rutube (максимум 1 видео от одного канала).',
        'СТРОГО отсеивай: стримы и совместные просмотры («Смотрим аниме», стримеры вроде Элеонора FM / kinka_kinka), реакции, переозвучки/озвучки глав манги, опенинги/эндинги, AMV, эдиты, обзоры, трейлеры, фильмы-продолжения (если нужен 1 сезон) и ДРУГИЕ СЕЗОНЫ!',
      ].join('\n');
    case 'series':
      return [
        'ПОЛЬЗОВАТЕЛЬ ИЩЕТ ТЕЛЕСЕРИАЛ для просмотра и скачивания БЕЗ РЕКЛАМЫ прямо внутри приложения.',
        'СТРОГИЙ ПРИОРИТЕТ РАНЖИРОВАНИЯ (сверху вниз):',
        '1) ПЕРВЫМИ В СПИСКЕ — плейлисты Rutube с сериями (ПЛЕЙЛИСТ N сер.) и прямые потоки серий (удобный посерийный просмотр и скачивание по сезонам внутри приложения).',
        '2) ВТОРЫМИ — полные сезоны и подборки «все серии» на VK Видео и Rutube.',
        '3) ТРЕТЬИМИ (СРАЗУ ПОД «ВСЕ СЕРИИ») — отдельные чистые полные серии («1 сезон 1 серия», «2 серия» и т.д.) на VK Видео и Rutube, чтобы пользователь мог смотреть и скачивать сериал по сериям!',
        'СТРОГО отсеивай: трейлеры, обзоры, разборы, пересказы сюжета, нарезки моментов, интервью, реакции, стримы, посторонние сериалы (например «Менталистка» ≠ «Менталист») и чужие сезоны, если указан конкретный сезон.',
      ].join('\n');
    case 'music':
      return 'ПОЛЬЗОВАТЕЛЬ ИЩЕТ МУЗЫКАЛЬНЫЙ КЛИП / КОНЦЕРТ / ТРЕК. Оставляй релевантные клипы, живые выступления, концерты и аудио/видео нужного исполнителя или песни на VK Видео, Rutube и др. Отсеивай спам и несвязанные видео.';
    case 'video':
    default:
      return 'ПОЛЬЗОВАТЕЛЬ ИЩЕТ ОБЫЧНОЕ ВИДЕО (ролик, обзор, гайд, интервью, подкаст, стрим, прохождение и т.п.). НЕ требуй длительность фильма! Оставляй все действительно подходящие по теме ролики с VK Видео, Rutube и др., отсеивая только несвязанный шум и спам.';
  }
}

const JUNK_VIDEO_RE =
  /(?:трейлер|тизер|trailer|teaser|обзор|разбор|реакц|reaction|мнение|пересказ|краткий\s+пересказ|о\s+фильме|за\s+кадром|интервью|прохождение|смотрим\s+(?:аниме|фильм|сериал|мульт|вместе|на\s+стриме)|на\s+стриме|(?:^|[^a-zа-я0-9])стрим(?=$|[^a-zа-я0-9])|\bstream\b|переозвучк|озвучка\s+\d+\s*[-–]\s*\d+\s*глав|(?:^|[^a-zа-я0-9])глав[аы](?=$|[^a-zа-я0-9])|опенинг|эндинг|opening|ending|оркестр|orchestra|саундтрек|главная\s+тема|asmr|другими\s+глазами|циммер|zimmer|аудиокниг|подкаст|бред\s+меняйлова|gameplay|рецепт|tiktok|shorts|нарезк|прикол|edit|amv|\bost\b|клип\s+к|парод|parody|камеди|comedy\s*club|не\s+прошел\s+цензур|фокусник|как\s+перестать)/i;

const JUNK_CHANNEL_RE =
  /(?:оркестр|orchestra|asmr|аудиобиблиотека|красный\s+циник|интернетурок|otaku\s+melodies|реакц|\bstream\b|(?:^|[^a-zа-я0-9])стрим(?=$|[^a-zа-я0-9])|shikimori)/i;

const NON_PLAYABLE_HOST_RE = /(?:^|\.)shikimori\.(?:one|me|org)$/i;

/**
 * Enforces the core product rule: every card shown in «Кадр» must be directly playable
 * and downloadable in-app without redirecting to ad-riddled external websites.
 */
export function isPlayableInApp(item: VideoSearchResult): boolean {
  try {
    const host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '');
    if (NON_PLAYABLE_HOST_RE.test(host)) return false;
  } catch {
    return false;
  }
  if (/shikimori/i.test(item.channel || '')) return false;
  if (item.platform === 'web' && item.downloadableHint !== 'extractor') return false;
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenMatchesText(tok: string, text: string): boolean {
  if (!text.includes(tok)) return false;
  // Block Russian derivational lookalike words (e.g. "менталистка" must not match "менталист")
  if (tok.length >= 5 && /[а-я]/i.test(tok)) {
    const re = new RegExp(`(?:^|[^a-zа-я0-9])${escapeRegExp(tok)}(?!к[аиуеоя])`, 'i');
    return re.test(text);
  }
  return true;
}

function matchesTitleTokenGroup(tokens: string[], text: string): boolean {
  if (tokens.length === 0) return false;
  const matched = tokens.filter((tok) => tokenMatchesText(tok, text)).length;
  const minNeeded = tokens.length === 1 ? 1 : Math.ceil(tokens.length * 0.6);
  return matched >= minNeeded;
}

function matchesAnyTokenGroup(tokenGroups: string[][], text: string): boolean {
  const nonEmpty = tokenGroups.filter((g) => g.length > 0);
  if (nonEmpty.length === 0) return true;
  return nonEmpty.some((group) => matchesTitleTokenGroup(group, text));
}

const RUSSIAN_ORDINAL_SEASONS: Array<[RegExp, number]> = [
  [/(?:^|[^а-я])перв(?:ый|ого|ом)\s+сезон/i, 1],
  [/(?:^|[^а-я])втор(?:ой|ого|ом)\s+сезон/i, 2],
  [/(?:^|[^а-я])трет(?:ий|ьего|ьем)\s+сезон/i, 3],
  [/(?:^|[^а-я])четверт(?:ый|ого|ом)\s+сезон/i, 4],
  [/(?:^|[^а-я])пят(?:ый|ого|ом)\s+сезон/i, 5],
  [/(?:^|[^а-я])шест(?:ой|ого|ом)\s+сезон/i, 6],
  [/(?:^|[^а-я])седьм(?:ой|ого|ом)\s+сезон/i, 7],
  [/(?:^|[^а-я])восьм(?:ой|ого|ом)\s+сезон/i, 8],
];

export function extractRequestedSeason(query: string): number | null {
  const norm = normalizeTitleKey(query);
  const m =
    norm.match(/(\d{1,2})\s*(?:сезон|сез(?=$|[^a-zа-я0-9])|season)/i) ||
    norm.match(/(?:сезон|season)\s*(\d{1,2})\b/i) ||
    norm.match(/\bs0?(\d{1,2})(?:e\d|\b)/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 && n <= 40 ? n : null;
  }
  for (const [re, num] of RUSSIAN_ORDINAL_SEASONS) {
    if (re.test(norm)) return num;
  }
  return null;
}

/**
 * Pure season filter: accepts multi-season playlists covering the requested season,
 * rejects explicit wrong seasons (including Russian ordinals and anime sequels like "Тайтл 2" / "Фильм"),
 * and accepts implicit Season-1 anime titles (e.g. "Монолог фармацевта" 2023).
 */
export function matchesRequestedSeason(
  title: string,
  requestedSeason: number | null,
  contentType: MediaContentType,
  options?: {
    hasEpisodes?: boolean;
    episodesCount?: number;
    query?: string;
    channel?: string;
    url?: string;
  },
): boolean {
  if (requestedSeason === null) return true;
  const titleNorm = normalizeTitleKey(title);
  if (!titleNorm) return false;

  // 1. Multi-season ranges (e.g., "1-7 сезон", "сезоны 1-7") — must NOT match "2 сезон 1-5 серии"!
  const rangeMatch =
    titleNorm.match(/(\d{1,2})\s*[-–—]\s*(\d{1,2})\s*(?:сезон|сез(?=$|[^a-zа-я0-9])|season)/i) ||
    titleNorm.match(
      /(?:^|[^\d]\s+)(?:сезон(?:ы|ов)|seasons)\s*(\d{1,2})\s*[-–—]\s*(\d{1,2})(?!\s*(?:сери|сер(?=$|[^a-zа-я0-9])|эпизод|ep\b))/i,
    );
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) {
      return requestedSeason >= start && requestedSeason <= end;
    }
  }

  // 2. Full-series playlists covering all seasons (e.g., "Менталист - все серии" with 148 episodes)
  if (/все\s+сезон/i.test(titleNorm)) return true;
  if (
    options?.hasEpisodes &&
    (options.episodesCount ?? 0) >= 28 &&
    !/(\d{1,2})\s*(?:сезон|сез(?=$|[^a-zа-я0-9])|season)|(?:сезон|season)\s*(\d{1,2})\b/i.test(
      titleNorm,
    )
  ) {
    return true;
  }

  // 3. Collect all explicit season markers
  const foundSeasons = new Set<number>();
  const addNum = (raw: string | undefined) => {
    if (!raw) return;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && n <= 40) foundSeasons.add(n);
  };

  for (const m of titleNorm.matchAll(
    /(\d{1,2})(?:-?й)?\s*(?:сезон|сез(?=$|[^a-zа-я0-9])|season)/gi,
  )) {
    addNum(m[1]);
  }
  // Only match "сезон N" when N is NOT preceded by another season number ("2 сезон 1-5 серии")
  // and NOT followed by episode markers ("1-5 серии", "1 серия")
  const strippedPrefixedSeason = titleNorm.replace(
    /\d{1,2}(?:-?й)?\s*(?:сезон|сез(?=$|[^a-zа-я0-9])|season)/gi,
    ' ',
  );
  for (const m of strippedPrefixedSeason.matchAll(
    /(?:сезон|season)\s*(\d{1,2})\b(?!\s*(?:[-–—]\s*\d+\s*)?(?:сери[яий]|сер(?=$|[^a-zа-я0-9])|эпизод|ep\b))/gi,
  )) {
    addNum(m[1]);
  }
  for (const m of titleNorm.matchAll(/\bs0?(\d{1,2})(?:e\d|\b)/gi)) {
    addNum(m[1]);
  }
  for (const [re, num] of RUSSIAN_ORDINAL_SEASONS) {
    if (re.test(titleNorm)) foundSeasons.add(num);
  }

  // Anime-specific sequel & movie detection (e.g., "Монолог фармацевта 2", "TV-2", or channel="Фильм · 2026" / url="-movie-")
  if (contentType === 'anime') {
    const queryWantsMovie = Boolean(
      options?.query &&
        /(?:^|[^a-zа-я0-9])(?:фильм|movie|ova)(?=$|[^a-zа-я0-9])/i.test(options.query),
    );
    const movieCheckText = normalizeTitleKey(
      `${title} ${options?.channel || ''} ${options?.url || ''}`,
    );
    if (
      !queryWantsMovie &&
      /(?:^|[^a-zа-я0-9])(?:фильм|movie|полнометражн[а-я]*|ova|спешл|special)(?=$|[^a-zа-я0-9])/i.test(
        movieCheckText,
      )
    ) {
      return false;
    }
    for (const m of titleNorm.matchAll(/\btv-?([2-9])\b/gi)) {
      addNum(m[1]);
    }
    // Trailing sequel digit right after title, e.g. "монолог фармацевта 2" or "монолог фармацевта 2 / kusuriya"
    // Guard against matching episode counts ("24 серии") or years ("2023")
    const strippedForSequel = titleNorm
      .replace(
        /\b\d{1,3}\s*(?:[-–—]\s*\d{1,3}\s*)?(?:сери[яий]|эпизод[а-я]*|сер(?=$|[^a-zа-я0-9])|ep\b)/gi,
        '',
      )
      .replace(/\b(?:19|20)\d{2}\b/g, '')
      .trim();
    const trailingSequel = strippedForSequel.match(
      /(?:^|\s)([2-9])(?:\s*$|\s*[/|:–-]|\s+(?:часть|part|kusuriya|the|season))/,
    );
    if (trailingSequel?.[1]) {
      addNum(trailingSequel[1]);
    }
  }

  if (foundSeasons.size > 0) {
    return foundSeasons.has(requestedSeason);
  }

  // No explicit season marker:
  // Season 1 anime releases (e.g., "Монолог фармацевта" 2023) rarely say "1 сезон" — allow them!
  if (contentType === 'anime' && requestedSeason === 1) return true;
  // For requestedSeason > 1 on anime, a bare title without any season number is almost always Season 1 — reject unless multi-season compilation
  if (contentType === 'anime' && requestedSeason > 1) {
    return Boolean(options?.hasEpisodes && (options.episodesCount ?? 0) >= 30);
  }

  return true;
}

function extractTitleTokens(title: string): string[] {
  const stop = new Set([
    'сериал',
    'фильм',
    'мультфильм',
    'аниме',
    'сезон',
    'серия',
    'серии',
    'все',
    'смотреть',
    'онлайн',
    'бесплатно',
    'hd',
    'full',
    'the',
    'and',
    'of',
    'in',
  ]);
  return normalizeTitleKey(title)
    .split(/[^a-zа-я0-9]+/i)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !stop.has(w));
}

function normalizeChannelKey(item: VideoSearchResult): string {
  const ch = normalizeTitleKey(item.channel || '');
  if (!ch || ch === 'vk видео' || ch === 'rutube' || ch === 'сеть') return '';
  return `${item.platform}:${ch}`;
}

function isCleanCandidateForMedia(params: {
  item: VideoSearchResult;
  tokenGroups: string[][];
  requestedSeason: number | null;
  contentType: MediaContentType;
  query: string;
}): boolean {
  const { item, tokenGroups, requestedSeason, contentType, query } = params;
  if (!isPlayableInApp(item)) return false;

  const isNamedMedia =
    contentType === 'series' ||
    contentType === 'movie' ||
    contentType === 'cartoon' ||
    contentType === 'anime';

  if (!isNamedMedia) return true;

  const titleNorm = normalizeTitleKey(item.title || '');
  if (!titleNorm) return false;

  const channelNorm = normalizeTitleKey(item.channel || '');
  if (JUNK_VIDEO_RE.test(titleNorm)) return false;
  if (channelNorm && JUNK_CHANNEL_RE.test(channelNorm)) return false;

  if (
    !matchesRequestedSeason(item.title || '', requestedSeason, contentType, {
      hasEpisodes: item.hasEpisodes,
      episodesCount: item.episodesCount,
      query,
      channel: item.channel,
      url: item.url,
    })
  ) {
    return false;
  }

  const isMultiEpisodePlaylist = Boolean(item.hasEpisodes && (item.episodesCount ?? 0) >= 2);
  if (!isMultiEpisodePlaylist && !isAnimePlatform(item.platform)) {
    const dur = item.durationSeconds ?? 0;
    const isSingleEp = isIndividualEpisode(item);
    const minSec =
      contentType === 'movie'
        ? 2400
        : contentType === 'cartoon'
          ? 300
          : isSingleEp
            ? 420
            : 600;
    if (dur > 0 && dur < minSec) return false;
  }

  const haystack =
    item.platform === 'web' || isAnimePlatform(item.platform)
      ? normalizeTitleKey(`${item.title || ''} ${item.snippet || ''} ${item.url}`)
      : titleNorm;

  if (!matchesAnyTokenGroup(tokenGroups, haystack)) return false;

  return true;
}

function scoreDirectVideoRelevance(
  item: VideoSearchResult,
  tokenGroups: string[][],
  requestedSeason: number | null,
  contentType: MediaContentType,
  query: string,
): number {
  if (
    !isCleanCandidateForMedia({
      item,
      tokenGroups,
      requestedSeason,
      contentType,
      query,
    })
  ) {
    return -1;
  }

  const titleNorm = normalizeTitleKey(item.title || '');
  const dur = item.durationSeconds ?? 0;

  let score = 50;
  if (requestedSeason !== null) {
    const seasonRe = new RegExp(
      `(?:\\b${requestedSeason}\\s*(?:сезон|сез|season)|(?:сезон|season)\\s*${requestedSeason}\\b|\\bs0?${requestedSeason}e\\d)`,
      'i',
    );
    if (seasonRe.test(titleNorm)) {
      score += 40;
    }
  }

  // Prefer full-season compilations & full episodes / full movies
  if (contentType === 'movie') {
    if (dur >= 5400) score += 35;
    else if (dur >= 3600) score += 25;
    if (/4k|2160|1080|full\s*hd/i.test(titleNorm)) score += 12;
  } else {
    if (/все\s+серии|полная\s+версия|полностью/i.test(titleNorm) || dur >= 7200) {
      score += 25;
    } else if (dur >= 2100) {
      score += 15;
    }
  }
  if (item.thumbnail) score += 5;

  return score;
}

function scoreAnimePlatformRelevance(item: VideoSearchResult): number {
  let score = 60;
  if (item.platform === 'anilibria') score += 22;
  else if (item.platform === 'animevost') score += 20;
  else if (item.platform === 'anime365') score += 18;
  else if (item.platform === 'anime') score += 16; // YummyAnime
  else if (item.platform === 'animego') score += 14;
  if (item.hasEpisodes && (item.episodesCount ?? 0) >= 6) score += 18;
  else if (item.hasEpisodes) score += 10;
  if (item.thumbnail) score += 5;
  return score;
}

/**
 * Post-GigaChat quality guardrail:
 * 1) Hard-blocks all non-playable external ad/redirect sites (platform === 'web' without direct extractor)
 *    and non-playable encyclopedias (Shikimori).
 * 2) Strips junk (reaction streams, soundtracks, reviews, wrong seasons, off-topic lookalikes) and
 *    enforces per-channel caps (max 1 per VK/Rutube channel for anime/movie, max 2 for series).
 * 3) Preserves balanced in-app playable multi-source results without ever pushing VK streamer VODs
 *    ahead of playable anime platforms or multi-episode Rutube playlists.
 */
export function ensureBalancedMultiSourceResults(params: {
  kept: VideoSearchResult[];
  candidates: VideoSearchResult[];
  query: string;
  canonicalTitle: string;
  originalTitle?: string;
  didYouMean?: string[];
  contentType: MediaContentType;
  scope: SearchScope;
}): VideoSearchResult[] {
  const { kept, candidates, query, canonicalTitle, originalTitle, didYouMean, contentType, scope } =
    params;

  const tokenGroups: string[][] = [
    extractTitleTokens(canonicalTitle),
    ...(originalTitle ? [extractTitleTokens(originalTitle)] : []),
    ...(didYouMean ?? []).map((t) => extractTitleTokens(t)),
  ].filter((g) => g.length > 0);

  const requestedSeason = extractRequestedSeason(query);
  const maxPerChannel = contentType === 'series' || contentType === 'cartoon' ? 3 : 1;

  // 1. Deduplicate kept results, enforce in-app playability, season & junk filtering, and per-channel caps
  const seenUrls = new Set<string>();
  const seenWebHosts = new Set<string>();
  const channelCounts = new Map<string, number>();
  const cleaned: VideoSearchResult[] = [];

  const tryPush = (item: VideoSearchResult): boolean => {
    const urlKey = normalizeUrlKey(item.url);
    if (seenUrls.has(urlKey)) return false;

    if (
      !isCleanCandidateForMedia({
        item,
        tokenGroups,
        requestedSeason,
        contentType,
        query,
      })
    ) {
      return false;
    }

    if (item.platform === 'web') {
      const host = extractHostnameLabel(item.url).toLowerCase();
      if (seenWebHosts.has(host)) return false;
      seenWebHosts.add(host);
    }

    const isMultiEpisodePlaylist = Boolean(item.hasEpisodes && (item.episodesCount ?? 0) >= 2);
    if ((item.platform === 'vk' || item.platform === 'rutube') && !isMultiEpisodePlaylist) {
      const chKey = normalizeChannelKey(item);
      if (chKey) {
        const current = channelCounts.get(chKey) ?? 0;
        if (current >= maxPerChannel) return false;
        channelCounts.set(chKey, current + 1);
      }
    }

    seenUrls.add(urlKey);
    cleaned.push(item);
    return true;
  };

  for (const item of kept) {
    tryPush(item);
  }

  // 2. For Anime: ensure playable anime platforms (AniLibria, AnimeVost, YummyAnime, Anime365, AnimeGO)
  //    are never accidentally dropped when available in candidates!
  if (contentType === 'anime' && scope !== 'vk' && scope !== 'rutube') {
    const existingAnimeCount = cleaned.filter((r) => isAnimePlatform(r.platform)).length;
    const minAnimeTarget = 4;
    if (existingAnimeCount < minAnimeTarget) {
      const animeRescues = candidates
        .filter((c) => isAnimePlatform(c.platform) && !seenUrls.has(normalizeUrlKey(c.url)))
        .filter((c) =>
          isCleanCandidateForMedia({
            item: c,
            tokenGroups,
            requestedSeason,
            contentType,
            query,
          }),
        )
        .sort((a, b) => scoreAnimePlatformRelevance(b) - scoreAnimePlatformRelevance(a));

      let added = 0;
      for (const item of animeRescues) {
        if (added >= minAnimeTarget - existingAnimeCount) break;
        const tagged: VideoSearchResult = {
          ...item,
          aiTag:
            item.aiTag ||
            (item.hasEpisodes && item.episodesCount
              ? `${platformLabel(item.platform)} · ${item.episodesCount} сер.`
              : platformLabel(item.platform)),
        };
        if (tryPush(tagged)) added += 1;
      }
    }
  }

  // 3. For Series & Cartoons: ensure multi-episode Rutube playlists (>= 2 eps) aren't accidentally dropped
  if ((contentType === 'series' || contentType === 'cartoon') && scope !== 'vk') {
    const existingPlaylistCount = cleaned.filter(
      (r) => r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2,
    ).length;
    if (existingPlaylistCount < 3) {
      const playlistRescues = candidates
        .filter(
          (c) =>
            c.platform === 'rutube' &&
            c.hasEpisodes &&
            (c.episodesCount ?? 0) >= 2 &&
            !seenUrls.has(normalizeUrlKey(c.url)),
        )
        .sort((a, b) => (b.episodesCount ?? 0) - (a.episodesCount ?? 0));

      let added = 0;
      for (const item of playlistRescues) {
        if (added >= 3 - existingPlaylistCount) break;
        const tagged: VideoSearchResult = {
          ...item,
          aiTag: item.aiTag || `Плейлист · ${item.episodesCount} сер.`,
        };
        if (tryPush(tagged)) added += 1;
      }
    }
  }

  // 4. Preserve strong VK Video matches whenever VK is in scope — NEVER splicing ahead of anime platforms or playlists!
  if (scope !== 'rutube') {
    const existingVkCount = cleaned.filter((r) => r.platform === 'vk').length;
    const existingAnimePlatforms = cleaned.filter((r) => isAnimePlatform(r.platform)).length;
    const minVkTarget =
      scope === 'vk'
        ? 10
        : contentType === 'anime'
          ? existingAnimePlatforms >= 3
            ? 0
            : 2
          : 5;

    if (existingVkCount < minVkTarget) {
      const vkRescues = candidates
        .filter((c) => c.platform === 'vk' && !seenUrls.has(normalizeUrlKey(c.url)))
        .map((c) => ({
          item: c,
          score: scoreDirectVideoRelevance(c, tokenGroups, requestedSeason, contentType, query),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      let added = 0;
      for (const { item } of vkRescues) {
        if (added >= minVkTarget - existingVkCount) break;
        const isMarathon = isAllEpisodesCollection(item);
        const tagged: VideoSearchResult = {
          ...item,
          aiTag:
            item.aiTag ||
            (contentType === 'movie'
              ? 'VK Видео · Полный фильм'
              : isMarathon
                ? 'VK Видео · Все серии'
                : 'VK Видео · Серия'),
        };
        if (tryPush(tagged)) added += 1;
      }
    }
  }

  // 4b. For Series & Cartoons: ensure BOTH "все серии" collections AND individual episodes are present
  //     when available in candidates (prevents returning ONLY 60GB marathons with 0 single episodes!).
  if (contentType === 'series' || contentType === 'cartoon') {
    const existingSingleEpCount = cleaned.filter((r) => isIndividualEpisode(r)).length;
    const minSingleEpTarget = 4;
    if (existingSingleEpCount < minSingleEpTarget) {
      const singleEpRescues = candidates
        .filter((c) => isIndividualEpisode(c) && !seenUrls.has(normalizeUrlKey(c.url)))
        .map((c) => ({
          item: c,
          score: scoreDirectVideoRelevance(c, tokenGroups, requestedSeason, contentType, query),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      let added = 0;
      for (const { item } of singleEpRescues) {
        if (added >= minSingleEpTarget - existingSingleEpCount) break;
        const tagged: VideoSearchResult = {
          ...item,
          aiTag: item.aiTag || `${platformLabel(item.platform)} · Отдельная серия`,
        };
        if (tryPush(tagged)) added += 1;
      }
    }
  }

  // 5. Enforce clean, content-type-aware final ordering (100% in-app playable!)
  //    Rule: for episodic content (series, cartoon, anime), ALWAYS rank multi-episode playlists
  //    and "все серии" compilations ABOVE individual episodes!
  if (contentType === 'anime' && scope !== 'vk' && scope !== 'rutube') {
    const animeCatalogs = cleaned
      .filter((r) => isAnimePlatform(r.platform))
      .sort((a, b) => scoreAnimePlatformRelevance(b) - scoreAnimePlatformRelevance(a));
    const rutubePlaylists = cleaned.filter(
      (r) => r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2,
    );
    const remaining = cleaned.filter(
      (r) =>
        !isAnimePlatform(r.platform) &&
        !(r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2),
    );
    const allEpsRemaining = remaining.filter((r) => isAllEpisodesCollection(r));
    const singleEpsRemaining = remaining.filter((r) => !isAllEpisodesCollection(r));
    return [...animeCatalogs, ...rutubePlaylists, ...allEpsRemaining, ...singleEpsRemaining];
  }

  if (contentType === 'series' && scope !== 'vk' && scope !== 'rutube') {
    const isPlaylistOrExtractor = (r: VideoSearchResult) =>
      (r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2) ||
      (r.platform === 'web' && r.downloadableHint === 'extractor');
    const multiEpisodePlaylists = cleaned.filter(isPlaylistOrExtractor);
    const directItems = cleaned.filter((r) => !isPlaylistOrExtractor(r));
    const allEpsVk = directItems.filter((r) => r.platform === 'vk' && isAllEpisodesCollection(r));
    const allEpsOther = directItems.filter((r) => r.platform !== 'vk' && isAllEpisodesCollection(r));
    const singleVk = directItems.filter((r) => r.platform === 'vk' && !isAllEpisodesCollection(r));
    const singleOther = directItems.filter((r) => r.platform !== 'vk' && !isAllEpisodesCollection(r));
    return [...multiEpisodePlaylists, ...allEpsVk, ...allEpsOther, ...singleVk, ...singleOther];
  }

  if (
    contentType === 'cartoon' ||
    ((contentType === 'series' || contentType === 'anime') && (scope === 'vk' || scope === 'rutube'))
  ) {
    const isPlaylist = (r: VideoSearchResult) =>
      (r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2) ||
      (r.platform === 'web' && r.downloadableHint === 'extractor') ||
      (isAnimePlatform(r.platform) && Boolean(r.hasEpisodes));
    const playlists = cleaned.filter(isPlaylist);
    const nonPlaylists = cleaned.filter((r) => !isPlaylist(r));
    const allEpsCompilations = nonPlaylists.filter((r) => isAllEpisodesCollection(r));
    const otherFeatures = nonPlaylists.filter(
      (r) => !isAllEpisodesCollection(r) && !isIndividualEpisode(r),
    );
    const individualEps = nonPlaylists.filter((r) => isIndividualEpisode(r));
    return [...playlists, ...allEpsCompilations, ...otherFeatures, ...individualEps];
  }

  if (contentType === 'movie') {
    const fullDirectMovies = cleaned.filter(
      (r) =>
        !(r.platform === 'rutube' && r.hasEpisodes) &&
        (r.durationSeconds ?? 0) >= 3600,
    );
    const otherDirect = cleaned.filter(
      (r) =>
        !(r.platform === 'rutube' && r.hasEpisodes) &&
        (r.durationSeconds ?? 0) < 3600,
    );
    const playlists = cleaned.filter((r) => r.platform === 'rutube' && r.hasEpisodes);
    return [...fullDirectMovies, ...otherDirect, ...playlists];
  }

  return cleaned;
}

export interface GigaChatDeepSearchOptions {
  depth?: number;
  excludeUrls?: string[];
  onProgress?: (event: SearchProgressEvent) => void;
  deps?: {
    callChat?: typeof callGigaChatCompletion;
    collectCandidates?: typeof collectRawCandidatesForDeepSearch;
    discoverOpenWeb?: typeof searchOpenWebForMedia;
    reconEntity?: typeof researchEntityViaSearchEngine;
  };
}

/**
 * Lightweight title suggestion helper when Direct Search yields 0 results
 * and GigaChat is configured (e.g., mixed-up movie titles like "глубоководный рубеж").
 */
export async function suggestTitlesWithGigaChat(
  query: string,
  scope: SearchScope,
): Promise<string[]> {
  if (!isGigaChatConfigured()) return [];
  try {
    const res = await callGigaChatCompletion({
      temperature: 0.1,
      maxTokens: 160,
      timeoutMs: 10_000,
      messages: [
        {
          role: 'system',
          content:
            'Пользователь ввёл название фильма, мультфильма, сериала или аниме, но ничего не нашлось — возможно, он ошибся в написании или перепутал два похожих названия (например «глубоководный рубеж» → «Глубоководный горизонт» и «Тихоокеанский рубеж»). Верни строго JSON: {"didYouMean":["до 3 реальных точных названий на русском"]}. Никакого лишнего текста.',
        },
        {
          role: 'user',
          content: `Категория: ${scope}. Запрос: ${query}`,
        },
      ],
    });
    const intent = parseGigaChatIntent(res.content, query, scope);
    return intent.didYouMean;
  } catch {
    return [];
  }
}

/**
 * Quality-first Deep Search powered by Live Web Reconnaissance + GigaChat:
 * 0. Stage 0 Web Recon: queries live search engine (Wikipedia/Kinopoisk/Shikimori/IMDB) BEFORE planning
 *    so GigaChat knows for a fact whether the title is a TV series, movie, anime, cartoon, or regular video.
 * 1. Stage 1 Planning: GigaChat synthesizes recon facts into exact canonical/original title, year, seasons,
 *    typo suggestions, and tailored deep web + video-platform queries.
 * 2. Stage 2 Multi-Wave Deep Discovery: searches video platforms + runs 4-5 parallel web queries (plus Wave 2)
 *    and smart-parses up to 20 unique sites for players, posters, episodes, seasons, 1080p, and dubbings.
 * 3. Stage 3 Chief Curator Review: sends up to 56 rich candidates BACK to GigaChat (`maxTokens: 2000`) to
 *    curate 12-24 top results with content-type-aware priority (dedicated series websites FIRST for series!).
 */
export async function searchVideosWithGigaChat(
  query: string,
  scope: SearchScope,
  options: GigaChatDeepSearchOptions = {},
): Promise<SearchResponse> {
  const callChat = options.deps?.callChat ?? callGigaChatCompletion;
  const collectCandidates =
    options.deps?.collectCandidates ?? collectRawCandidatesForDeepSearch;
  const discoverOpenWeb = options.deps?.discoverOpenWeb ?? searchOpenWebForMedia;
  const isMockedRun = Boolean(
    options.deps?.callChat || options.deps?.collectCandidates || options.deps?.discoverOpenWeb,
  );
  const reconEntity =
    options.deps?.reconEntity ??
    (isMockedRun
      ? async (): Promise<EntityReconResult> => ({ facts: [] })
      : researchEntityViaSearchEngine);
  const emit = options.onProgress ?? (() => {});

  const depth = Math.max(1, Math.min(5, options.depth ?? 1));
  const excludeSet = new Set<string>(
    (options.excludeUrls ?? []).map((u) => normalizeUrlKey(u)),
  );

  const totalSteps = 5;
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;
  let totalTokensSum = 0;
  let usedModel = GIGACHAT_MODEL;

  const accumulateUsage = (res: GigaChatCompletionResult) => {
    totalPromptTokens += res.promptTokens;
    totalOutputTokens += res.outputTokens;
    totalTokensSum += res.totalTokens;
    if (res.model) usedModel = res.model;
  };

  // --- STEP 1 (STAGE 0): Live Search-Engine Reconnaissance BEFORE Planning ---
  emit({
    stage: 'analyzing',
    step: 1,
    totalSteps,
    title:
      depth > 1
        ? `Раунд ${depth}: сверяем данные о тайтле через поисковик`
        : 'Разведка в поисковике: определяем что это за тайтл',
    detail: `Проверяем «${query}» по Википедии и Кинопоиску, чтобы точно узнать — это сериал, фильм, аниме или ролик…`,
  });

  const recon = await reconEntity(query).catch((): EntityReconResult => ({ facts: [] }));
  const reconFactsBlock =
    recon.facts.length > 0
      ? recon.facts
          .map(
            (f, idx) =>
              `${idx + 1}. [${f.source}] ${sanitizeLineText(f.title, 110)}${f.snippet ? ` — ${sanitizeLineText(f.snippet, 165)}` : ''}`,
          )
          .join('\n')
      : '';
  const reconDossier = recon.dossierSummary
    ? sanitizeLineText(recon.dossierSummary, 520)
    : undefined;

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 0 Recon (${query}): typeHint=${recon.inferredTypeHint ?? 'none'}, facts=${recon.facts.length}, dossier=${reconDossier ? reconDossier.slice(0, 120) : 'none'}`,
    );
  }

  // --- STEP 2 (STAGE 1): GigaChat Grounded Analysis & Deep Search Strategy ---
  emit({
    stage: 'analyzing',
    step: 2,
    totalSteps,
    title: recon.inferredTypeHint
      ? `Справка найдена: ${mediaTypeLabel(recon.inferredTypeHint)} · GigaChat изучает детали`
      : depth > 1
        ? `Раунд ${depth}: GigaChat планирует углублённый поиск`
        : 'GigaChat изучает найденную справку о запросе',
    detail: reconDossier
      ? `Изучили досье: ${reconDossier.slice(0, 140)}… Формируем критерии отбора и запросы к площадкам.`
      : recon.facts.length > 0
        ? `Получено ${recon.facts.length} фактов из поисковика — составляем критерии отбора и глубокие запросы…`
        : 'Определяем точный тип контента, оригинальное название и формируем глубокие поисковые запросы…',
    mediaType: recon.inferredTypeHint,
    mediaTypeLabel: recon.inferredTypeHint ? mediaTypeLabel(recon.inferredTypeHint) : undefined,
  });

  const scopeHint =
    scope === 'anime'
      ? 'аниме'
      : scope === 'movies'
        ? 'фильм или мультфильм'
        : scope === 'vk'
          ? 'видео на VK Видео'
          : scope === 'rutube'
            ? 'видео и плейлисты на Rutube'
            : 'любой контент (сериал, фильм, мультфильм, аниме, обычное видео или клип)';

  const depthInstruction =
    depth > 1
      ? `ЭТО УГЛУБЛЁННЫЙ РАУНД №${depth}: пользователь нажал «Искать дальше», потому что предыдущие результаты его не устроили (уже показано ${excludeSet.size} ссылок). Придумай ДРУГИЕ поисковые запросы: конкретные озвучки (LostFilm, Кубик в Кубе, ТВ-3, AniLibria), плейлисты Rutube, оригинальное английское название.`
      : '';

  const intentRes = await callChat({
    temperature: depth > 1 ? 0.25 : 0.1,
    maxTokens: 540,
    timeoutMs: 25_000,
    messages: [
      {
        role: 'system',
        content: [
          'Ты старший редактор-исследователь по кино, телесериалам, аниме, мультфильмам и онлайн-видео (уровень Кинопоиска, IMDb и Shikimori).',
          'Приложение «Кадр» ищет видео и плейлисты, которые можно смотреть и скачивать БЕЗ РЕКЛАМЫ прямо внутри приложения (VK Видео, Rutube и плейлисты Rutube, AniLibria, AnimeVost, YummyAnime, Anime365, AnimeGO и др.).',
          'КАЧЕСТВО И ТОЧНОСТЬ ВАЖНЕЕ СКОРОСТИ. Сначала изучи «Досье» и «Факты из поисковика», затем верни стратегию поиска.',
          '',
          'Верни СТРОГО валидный JSON без пояснений и markdown:',
          '{',
          '  "contentType": "series | movie | anime | cartoon | video | music",',
          '  "canonicalTitle": "точное официальное русское название РЕАЛЬНОГО произведения (сохрани номер сезона/серии, если пользователь его указал)",',
          '  "originalTitle": "оригинальное (английское/японское) название если есть, иначе пустая строка",',
          '  "releaseYear": "год или годы выхода, например 2008-2015 или 2016 (или пустая строка)",',
          '  "seasonsInfo": "кратко количество сезонов для сериала/аниме, например 7 сезонов (или пустая строка)",',
          '  "didYouMean": ["если в запросе опечатка, ошибка или СМЕШАНЫ ДВА РАЗНЫХ НАЗВАНИЯ — верни 2-4 РЕАЛЬНЫХ существующих названия; если написано верно — []"],',
          '  "searchQueries": ["3 точных запроса для поиска на VK Видео, Rutube и аниме-площадках (русское название + сезон, оригинальное название, вариант с «все серии» или годом)"],',
          '  "webQueries": ["2-3 точных запроса для поиска плейлистов Rutube и прямых встроенных плееров"],',
          '  "mustHave": "чётко по досье: ключевые признаки именно ЭТОГО произведения (страна, годы, актёры/герои, формат)",',
          '  "exclude": "чётко: какие похожие чужие названия, стримы/реакции, саундтреки, обзоры и трейлеры нужно СТРОГО отсеивать"',
          '}',
          '',
          'ЖЕЛЕЗНЫЕ ПРАВИЛА:',
          '1. ЗАПРОСЫ В СВОБОДНОЙ ФОРМЕ (описание сюжета/героя/эпохи, например «сериал с шерлоком холмсом современный» или «аниме про девушку в аптеке»): ОБЯЗАТЕЛЬНО опирайся на «Досье» и «Факты из поисковика», чтобы назвать ТОЧНОЕ ОФИЦИАЛЬНОЕ название реального произведения (например "canonicalTitle": "Шерлок", "originalTitle": "Sherlock", "didYouMean": ["Шерлок", "Элементарно"]). НИКОГДА не дописывай в "canonicalTitle" пояснения в скобках, прилагательные или годы вроде «Шерлок (современный)» или «Шерлок (2010)» — пиши строго чистое официальное название!',
          '2. ОПЕЧАТКИ И СМЕШАННЫЕ НАЗВАНИЯ: НИКОГДА не выдумывай несуществующий фильм! Если пользователь смешал два названия (например «тиокеанский горизонт» или «глубоководный рубеж»), такого фильма НЕТ — в "didYouMean" ОБЯЗАТЕЛЬНО верни оба реальных фильма: ["Тихоокеанский рубеж", "Глубоководный горизонт"], а в "canonicalTitle" поставь наиболее вероятный РЕАЛЬНЫЙ фильм (например «Тихоокеанский рубеж»).',
          '3. Если в «Досье» или «Фактах» указано «телесериал», «сериал», «сезонов», «серий», «TV Series» — ВСЕГДА ставь "contentType": "series"!',
          '4. Если в фактах «аниме», «аниме-сериал», «манга», «ранобэ» — ставь "contentType": "anime".',
          '5. Если в фактах «мультфильм» / «мультсериал» — ставь "contentType": "cartoon".',
          '6. Если пользователь ищет обзор, гайд, урок, интервью, подкаст, рецепт, стрим, прохождение игры — ставь "contentType": "video".',
          '7. Для "series", "cartoon" (мультсериалов) и "anime" включай в "searchQueries" как поиск «все серии», так и поиск по отдельным сериям («<название> 1 серия»), а в "webQueries" — запросы на плейлисты Rutube (например «Шерлок rutube плейлист все серии»).',
          depthInstruction,
        ]
          .filter(Boolean)
          .join('\n'),
      },
      {
        role: 'user',
        content: [
          `Фильтр площадок: ${scopeHint}`,
          `Запрос пользователя: ${query}`,
          recon.resolvedTitles && recon.resolvedTitles.length > 0
            ? `Вероятные официальные названия из интернета: ${recon.resolvedTitles.slice(0, 4).join(', ')}`
            : '',
          recon.inferredTypeHint
            ? `Предварительный сигнал поисковика по энциклопедиям: ${mediaTypeLabel(recon.inferredTypeHint)} (${recon.inferredTypeHint})`
            : '',
          reconDossier
            ? `\nДосье из Википедии (точная справка о произведении):\n${reconDossier}`
            : '',
          reconFactsBlock
            ? `\nФакты из поисковика (Википедия / Кинопоиск / базы кино):\n${reconFactsBlock}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ],
  });
  accumulateUsage(intentRes);

  const intent = parseGigaChatIntent(intentRes.content, query, scope);

  // If the user wrote a free-form natural-language description and web recon resolved a concrete title,
  // prevent the model from keeping descriptive filler as canonicalTitle (which would reject all real videos).
  if (
    recon.resolvedTitles &&
    recon.resolvedTitles.length > 0 &&
    isFreeFormDescriptiveQuery(query)
  ) {
    if (
      isFreeFormDescriptiveQuery(intent.canonicalTitle) ||
      normalizeTitleKey(intent.canonicalTitle) === normalizeTitleKey(query)
    ) {
      const resolvedPrimary = sanitizeCanonicalTitle(recon.resolvedTitles[0]);
      if (resolvedPrimary.length >= 2) {
        intent.canonicalTitle = resolvedPrimary;
        if (!intent.searchQueries.some((q) => normalizeTitleKey(q) === normalizeTitleKey(resolvedPrimary))) {
          intent.searchQueries = [resolvedPrimary, ...intent.searchQueries].slice(0, 3);
        }
      }
    }
    for (const candidateTitle of recon.resolvedTitles.slice(0, 3)) {
      const cleanCand = sanitizeCanonicalTitle(candidateTitle);
      if (
        cleanCand.length >= 2 &&
        normalizeTitleKey(cleanCand) !== normalizeTitleKey(query) &&
        !intent.didYouMean.some((d) => normalizeTitleKey(d) === normalizeTitleKey(cleanCand))
      ) {
        intent.didYouMean.push(cleanCand);
      }
    }
    intent.didYouMean = intent.didYouMean.slice(0, 4);
  }

  // Grounding safeguard: if live encyclopedia recon unambiguously found a TV series or anime
  // and the user did not explicitly ask for a movie, never let a weak model misclassify it as "movie"!
  if (
    recon.inferredTypeHint &&
    scope !== 'movies' &&
    scope !== 'anime' &&
    !/(?:^|[^a-zа-я0-9])фильм(?=$|[^a-zа-я0-9])/i.test(query)
  ) {
    if (
      (recon.inferredTypeHint === 'series' || recon.inferredTypeHint === 'anime') &&
      intent.contentType === 'movie'
    ) {
      intent.contentType = recon.inferredTypeHint;
    }
  }

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 1 Intent: type=${intent.contentType}, canonical="${intent.canonicalTitle}", orig="${intent.originalTitle ?? ''}", didYouMean=${JSON.stringify(intent.didYouMean)}, queries=${JSON.stringify(intent.searchQueries)}`,
    );
  }

  const typeLabel = mediaTypeLabel(intent.contentType);
  const metaSuffix = [intent.releaseYear, intent.seasonsInfo].filter(Boolean).join(' · ');
  const otherVariants = intent.didYouMean.filter(
    (t) => normalizeTitleKey(t) !== normalizeTitleKey(intent.canonicalTitle),
  );

  emit({
    stage: 'searching',
    step: 3,
    totalSteps,
    title:
      depth > 1
        ? `Раунд ${depth} · Глубокий поиск новых плейлистов и видео`
        : `Определён тип: ${typeLabel}${metaSuffix ? ` (${metaSuffix})` : ''}`,
    detail:
      intent.contentType === 'series'
        ? `Ищем плейлисты Rutube с сериями и полные сезоны «${intent.canonicalTitle}» на VK Видео и Rutube (без рекламы)…`
        : intent.contentType === 'anime'
          ? `Ищем «${intent.canonicalTitle}» на AniLibria, AnimeVost, YummyAnime, Anime365, плейлистах Rutube и VK Видео…`
          : otherVariants.length > 0
            ? `Уточнили название: «${intent.canonicalTitle}» (варианты: ${otherVariants.slice(0, 3).join(', ')}). Запускаем поиск по площадкам…`
            : `Запускаем глубокий поиск «${intent.canonicalTitle}» по плейлистам Rutube и видеохостингам…`,
    mediaType: intent.contentType,
    mediaTypeLabel: typeLabel,
    queries: intent.searchQueries,
    suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
  });

  // --- STEP 3 (STAGE 2): Parallel Deep Multi-Wave Open Web + Video Platforms ---
  const sourcesSet = new Set<string>();
  if (recon.facts.length > 0) {
    sourcesSet.add('Разведка (поисковик)');
  }
  const seenUrls = new Set<string>(excludeSet);
  const allCandidates: VideoSearchResult[] = [];

  let completedSources = 0;
  const notifySource = (sourceName: string) => {
    sourcesSet.add(sourceName);
    completedSources += 1;
    if (completedSources === 2 || completedSources === 5 || completedSources === 8) {
      emit({
        stage: 'searching',
        step: 3,
        totalSteps,
        title:
          depth > 1
            ? `Раунд ${depth} · Собираем новые источники (${sourcesSet.size})`
            : `Глубокий сбор кандидатов (${sourcesSet.size} источников)`,
        detail: `Уже ответили: ${Array.from(sourcesSet).slice(0, 6).join(', ')}…`,
        mediaType: intent.contentType,
        mediaTypeLabel: typeLabel,
        queries: intent.searchQueries,
        sourcesCount: sourcesSet.size,
      });
    }
  };

  const shouldSearchOpenWeb = scope !== 'vk';

  const [platformBatches, openWebResult] = await Promise.all([
    Promise.all(
      intent.searchQueries.map((q) =>
        collectCandidates({
          query: q,
          scope,
          mediaType: intent.contentType,
          depth,
          onSourceDone: (sourceName) => notifySource(sourceName),
        }),
      ),
    ),
    shouldSearchOpenWeb
      ? discoverOpenWeb({
          canonicalTitle: intent.canonicalTitle,
          originalTitle: intent.originalTitle,
          webQueries: intent.webQueries,
          contentType: intent.contentType,
          releaseYear: intent.releaseYear,
          depth,
          deep: true,
          excludeUrls: excludeSet,
          onSourceDone: (sourceName) => notifySource(sourceName),
          onSmartParseStart: (sitesCount) => {
            emit({
              stage: 'parsing',
              step: 3,
              totalSteps,
              title: `Извлекаем прямые потоки и плейлисты из ${sitesCount} страниц`,
              detail:
                'Ищем встроенные плееры Rutube/VK и прямые потоки серий — сторонние сайты с рекламой автоматически отбрасываются…',
              mediaType: intent.contentType,
              mediaTypeLabel: typeLabel,
              queries: intent.searchQueries,
              sourcesCount: sourcesSet.size,
            });
          },
          onSmartParseDone: (checked, kept, withEpisodes) => {
            emit({
              stage: 'parsing',
              step: 3,
              totalSteps,
              title: `Проверено ${checked} страниц · извлечено ${kept} потоков`,
              detail:
                withEpisodes > 0
                  ? `Найдено ${withEpisodes} плейлистов/потоков с сериями — передаём лучшие источники в GigaChat…`
                  : 'Отсеяли внешние рекламные сайты, передаём проверенные видео и плейлисты в GigaChat…',
              mediaType: intent.contentType,
              mediaTypeLabel: typeLabel,
              queries: intent.searchQueries,
              sourcesCount: sourcesSet.size,
            });
          },
        }).catch((): OpenWebDiscoveryResult => ({
          candidates: [],
          sourcesUsed: [],
          parsedSitesCount: 0,
          parsedWithEpisodesCount: 0,
        }))
      : Promise.resolve<OpenWebDiscoveryResult>({
          candidates: [],
          sourcesUsed: [],
          parsedSitesCount: 0,
          parsedWithEpisodesCount: 0,
        }),
  ]);

  const pushCandidate = (item: VideoSearchResult) => {
    const key = normalizeUrlKey(item.url);
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    allCandidates.push(item);
  };

  for (const s of openWebResult.sourcesUsed) sourcesSet.add(s);
  for (const b of platformBatches) {
    for (const s of b.sourcesUsed) sourcesSet.add(s);
  }

  // Pre-clean and bucket strictly IN-APP PLAYABLE candidates BEFORE sending to GigaChat Stage 3!
  const tokenGroups: string[][] = [
    extractTitleTokens(intent.canonicalTitle),
    ...(intent.originalTitle ? [extractTitleTokens(intent.originalTitle)] : []),
    ...intent.didYouMean.map((t) => extractTitleTokens(t)),
  ].filter((g) => g.length > 0);
  const requestedSeason = extractRequestedSeason(query);
  const maxPerChannel =
    intent.contentType === 'series' || intent.contentType === 'cartoon' ? 3 : 1;

  const animeCatalogs: VideoSearchResult[] = [];
  const rutubePlaylists: VideoSearchResult[] = [];
  const directWebStreams: VideoSearchResult[] = [];
  const seenWebHosts = new Set<string>();
  const vkVideos: VideoSearchResult[] = [];
  const rutubeVideos: VideoSearchResult[] = [];
  const otherVideos: VideoSearchResult[] = [];
  const bucketSeen = new Set<string>(excludeSet);
  const rawUniqueSeen = new Set<string>(excludeSet);
  const preChannelCounts = new Map<string, number>();
  let rawIncomingCount = 0;

  const classifyIntoBucket = (item: VideoSearchResult) => {
    const key = normalizeUrlKey(item.url);
    if (bucketSeen.has(key)) return;
    if (!rawUniqueSeen.has(key)) {
      rawUniqueSeen.add(key);
      rawIncomingCount += 1;
    }

    if (scope === 'rutube' && item.platform !== 'rutube') return;
    if (scope === 'vk' && item.platform !== 'vk') return;

    if (
      !isCleanCandidateForMedia({
        item,
        tokenGroups,
        requestedSeason,
        contentType: intent.contentType,
        query,
      })
    ) {
      return;
    }

    if (item.platform === 'web') {
      const host = extractHostnameLabel(item.url).toLowerCase();
      if (seenWebHosts.has(host)) return;
      seenWebHosts.add(host);
      bucketSeen.add(key);
      directWebStreams.push(item);
      return;
    }

    const isMultiEpisodePlaylist = Boolean(
      item.platform === 'rutube' && item.hasEpisodes && (item.episodesCount ?? 0) >= 2,
    );
    if ((item.platform === 'vk' || item.platform === 'rutube') && !isMultiEpisodePlaylist) {
      const chKey = normalizeChannelKey(item);
      if (chKey) {
        const count = preChannelCounts.get(chKey) ?? 0;
        if (count >= maxPerChannel) return;
        preChannelCounts.set(chKey, count + 1);
      }
    }

    bucketSeen.add(key);
    if (isMultiEpisodePlaylist) {
      rutubePlaylists.push(item);
    } else if (isAnimePlatform(item.platform)) {
      animeCatalogs.push(item);
    } else if (item.platform === 'vk') {
      vkVideos.push(item);
    } else if (item.platform === 'rutube') {
      rutubeVideos.push(item);
    } else {
      otherVideos.push(item);
    }
  };

  for (const item of openWebResult.candidates) classifyIntoBucket(item);
  const maxBatchLen = platformBatches.reduce((m, b) => Math.max(m, b.candidates.length), 0);
  for (let i = 0; i < maxBatchLen; i += 1) {
    for (const b of platformBatches) {
      const item = b.candidates[i];
      if (item) classifyIntoBucket(item);
    }
  }

  // Sort buckets by quality so the compact 36-item table gives GigaChat the strongest candidates
  animeCatalogs.sort((a, b) => scoreAnimePlatformRelevance(b) - scoreAnimePlatformRelevance(a));
  rutubePlaylists.sort((a, b) => (b.episodesCount ?? 0) - (a.episodesCount ?? 0));
  vkVideos.sort(
    (a, b) =>
      scoreDirectVideoRelevance(b, tokenGroups, requestedSeason, intent.contentType, query) -
      scoreDirectVideoRelevance(a, tokenGroups, requestedSeason, intent.contentType, query),
  );
  rutubeVideos.sort(
    (a, b) =>
      scoreDirectVideoRelevance(b, tokenGroups, requestedSeason, intent.contentType, query) -
      scoreDirectVideoRelevance(a, tokenGroups, requestedSeason, intent.contentType, query),
  );

  // For episodic types (series, cartoon, anime), ensure BOTH "все серии" compilations AND individual
  // episodes make it into the 36-item review table (so giant compilations never crowd out all episodes).
  const pickBalancedDirectBucket = (items: VideoSearchResult[], limit: number): VideoSearchResult[] => {
    if (intent.contentType !== 'series' && intent.contentType !== 'cartoon' && intent.contentType !== 'anime') {
      return items.slice(0, limit);
    }
    const allEps = items.filter((it) => isAllEpisodesCollection(it));
    const singleEps = items.filter((it) => isIndividualEpisode(it));
    const others = items.filter((it) => !isAllEpisodesCollection(it) && !isIndividualEpisode(it));
    const maxAll = Math.max(4, Math.ceil(limit * 0.5));
    const maxSingle = Math.max(4, Math.floor(limit * 0.4));
    const picked: VideoSearchResult[] = [
      ...allEps.slice(0, maxAll),
      ...others.slice(0, Math.max(2, limit - maxAll - maxSingle)),
      ...singleEps.slice(0, maxSingle),
    ];
    const pickedKeys = new Set(picked.map((it) => normalizeUrlKey(it.url)));
    for (const it of items) {
      if (picked.length >= limit) break;
      const k = normalizeUrlKey(it.url);
      if (!pickedKeys.has(k)) {
        pickedKeys.add(k);
        picked.push(it);
      }
    }
    return picked.slice(0, limit);
  };

  // Assemble a clean, compact, content-type-prioritized 36-candidate review table
  const topAnime = animeCatalogs.slice(0, 16);
  const topPlaylists = rutubePlaylists.slice(0, 6);
  const topDirectWeb = directWebStreams.slice(0, 4);
  const topVk = pickBalancedDirectBucket(vkVideos, 16);
  const topRutube = pickBalancedDirectBucket(rutubeVideos, 12);
  const topOther = otherVideos.slice(0, 6);

  if (intent.contentType === 'anime') {
    for (const a of topAnime) pushCandidate(a);
    for (const p of topPlaylists) pushCandidate(p);
    for (const w of topDirectWeb) pushCandidate(w);
    for (const v of topVk.slice(0, 8)) pushCandidate(v);
    for (const r of topRutube.slice(0, 6)) pushCandidate(r);
    for (const o of topOther) pushCandidate(o);
  } else if (intent.contentType === 'series' || intent.contentType === 'cartoon') {
    for (const p of topPlaylists) pushCandidate(p);
    for (const w of topDirectWeb) pushCandidate(w);
    for (const v of topVk) pushCandidate(v);
    for (const r of topRutube) pushCandidate(r);
    for (const a of topAnime) pushCandidate(a);
    for (const o of topOther) pushCandidate(o);
  } else {
    // Movies, music, regular video: direct full-length VK/Rutube first!
    for (const v of topVk) pushCandidate(v);
    for (const r of topRutube) pushCandidate(r);
    for (const p of topPlaylists) pushCandidate(p);
    for (const w of topDirectWeb) pushCandidate(w);
    for (const o of topOther) pushCandidate(o);
    for (const a of topAnime) pushCandidate(a);
  }

  // Fallback refinement if very few clean candidates found (< 4)
  if (allCandidates.length < 4) {
    const extraQueries = [...intent.didYouMean, query].filter(
      (q) => !intent.searchQueries.some((sq) => normalizeTitleKey(sq) === normalizeTitleKey(q)),
    );
    if (extraQueries.length > 0) {
      emit({
        stage: 'refining',
        step: 3,
        totalSteps,
        title: 'Расширяем поиск по альтернативным названиям',
        detail: `Пробуем дополнительно: ${extraQueries.slice(0, 2).join(', ')}…`,
        mediaType: intent.contentType,
        mediaTypeLabel: typeLabel,
        suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
      });
      const extraBatches: RawDeepSearchBatch[] = await Promise.all(
        extraQueries.slice(0, 2).map((q) =>
          collectCandidates({
            query: q,
            scope,
            mediaType: intent.contentType,
            depth,
          }),
        ),
      );
      for (const b of extraBatches) {
        for (const s of b.sourcesUsed) sourcesSet.add(s);
        for (const item of b.candidates) {
          if (
            isCleanCandidateForMedia({
              item,
              tokenGroups,
              requestedSeason,
              contentType: intent.contentType,
              query,
            })
          ) {
            pushCandidate(item);
          }
        }
      }
    }
  }

  const candidatesForReview = allCandidates.slice(0, 36);
  const totalCheckedCount = Math.max(rawIncomingCount, candidatesForReview.length);

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 2 Pre-clean: raw=${rawIncomingCount} -> clean=${candidatesForReview.length} (anime=${topAnime.length}, plst=${topPlaylists.length}, directWeb=${topDirectWeb.length}, vk=${topVk.length}, rt=${topRutube.length})`,
    );
  }

  if (candidatesForReview.length === 0) {
    emit({
      stage: 'done',
      step: 5,
      totalSteps,
      title: depth > 1 ? `Раунд ${depth} завершён` : 'Поиск завершён',
      detail:
        depth > 1
          ? 'Новых уникальных площадок или видео сверх уже показанных не нашлось.'
          : 'На площадках не найдено подходящих кандидатов.',
      mediaType: intent.contentType,
      mediaTypeLabel: typeLabel,
      candidatesCount: totalCheckedCount,
      sourcesCount: sourcesSet.size,
      suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
    });

    const correctedQuery =
      normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(query)
        ? intent.canonicalTitle
        : undefined;

    return {
      query,
      correctedQuery,
      suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
      scope,
      economyMode: 'gigachat',
      results: [],
      sourcesUsed: Array.from(sourcesSet),
      searchDepth: depth,
      deepAnalysis: {
        contentType: intent.contentType,
        contentTypeLabel: typeLabel,
        canonicalTitle: intent.canonicalTitle,
        candidatesChecked: totalCheckedCount,
        keptCount: 0,
        filteredOutCount: totalCheckedCount,
        summary:
          depth > 1
            ? 'Все доступные по этому запросу источники уже показаны выше.'
            : 'На площадках не удалось найти подходящие видео по этому запросу.',
      },
      usage: {
        promptTokens: totalPromptTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalTokensSum,
        model: usedModel,
        cached: false,
        estimatedTokensSaved: Math.max(0, AVG_TOKENS_WITHOUT_OPTIMIZATION - totalTokensSum),
      },
      searchedAt: new Date().toISOString(),
    };
  }

  // --- STEP 4 (STAGE 3): Chief Curator Deep Semantic Filtering (Quality > Speed) ---
  emit({
    stage: 'filtering',
    step: 4,
    totalSteps,
    title: `GigaChat тщательно отбирает лучшие из ${candidatesForReview.length} источников`,
    detail:
      intent.contentType === 'series'
        ? 'Поднимаем плейлисты Rutube с сериями и полные сезоны VK Видео, вычищаем весь мусор…'
        : intent.contentType === 'anime'
          ? 'Поднимаем профильные аниме-площадки нужного сезона, отсекаем стримеров и чужие сезоны…'
          : `Проверяем каждого кандидата категории «${typeLabel}» на полноту, качество и отсутствие мусора…`,
    mediaType: intent.contentType,
    mediaTypeLabel: typeLabel,
    queries: intent.searchQueries,
    suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
    candidatesCount: candidatesForReview.length,
    sourcesCount: sourcesSet.size,
  });

  const candidateTable = buildCandidateListForGigaChat(candidatesForReview);
  const filterRules = buildFilterRulesForType(intent.contentType);

  let finalResults: VideoSearchResult[] = [];
  let filterSummary: string | undefined;

  try {
    const filterRes = await callChat({
      temperature: 0.05,
      maxTokens: 1600,
      timeoutMs: 42_000,
      messages: [
        {
          role: 'system',
          content: [
            'Ты главный редактор-куратор системы глубокого видеопоиска «Кадр». КАЧЕСТВО И ЧИСТОТА ВЫДАЧИ ВАЖНЕЕ СКОРОСТИ.',
            'Все кандидаты в таблице предназначены для просмотра и скачивания БЕЗ РЕКЛАМЫ прямо внутри приложения.',
            'Перед отбором внимательно прочитай «Проверенное досье». В поле "summary" опирайся СТРОГО на факты из этого досье — НИКОГДА не выдумывай страну или год выхода из головы!',
            '',
            filterRules,
            '',
            'Верни СТРОГО валидный JSON без пояснений и markdown:',
            '{',
            '  "summary": "1-2 точных предложения по-русски строго по досье: что это за тайтл, какие лучшие источники подняты в топ и что отсеяно",',
            '  "keep": [{"id": 1, "tag": "Плейлист · 148 серий"}, {"id": 3, "tag": "VK Видео · 2 сезон"}]',
            '}',
            '',
            'ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ОТБОРА:',
            '1. В "id" указывай ТОЛЬКО целые номера из переданной таблицы (1..N) в строгом порядке от лучшего к менее приоритетному, и для КАЖДОГО объекта заполни короткий "tag" (2-4 слова, без повторения названия фильма/сериала).',
            '2. Оставляй ТОЛЬКО действительно подходящие источники (цель: 8–18 сильных вариантов, если они есть). НИКОГДА не добирай список мусором ради количества!',
            '3. Строго отсеивай созвучные ЧУЖИЕ произведения («Менталистка» ≠ «Менталист»), стримеров/реакции («Элеонора FM», «Смотрим аниме»), саундтреки/оркестры, трейлеры, обзоры, пересказы, нарезки и чужие сезоны.',
            '4. Не бери больше 1–2 видео от одного и того же канала.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: [
            `Исходный запрос: ${query}`,
            `Подтверждённый тип: ${typeLabel} (${intent.contentType})`,
            `Точное название: ${intent.canonicalTitle}${intent.originalTitle ? ` / ${intent.originalTitle}` : ''}${metaSuffix ? ` (${metaSuffix})` : ''}`,
            reconDossier ? `Проверенное досье (что именно мы ищем): ${reconDossier}` : '',
            intent.mustHave ? `Критерий «подходит»: ${intent.mustHave}` : '',
            intent.exclude ? `Критерий «НЕ подходит (отсеять)»: ${intent.exclude}` : '',
            '',
            `Кандидаты (${candidatesForReview.length}):`,
            candidateTable,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    });
    accumulateUsage(filterRes);

    const verdict = parseGigaChatFilterVerdict(filterRes.content, candidatesForReview);
    if (!isMockedRun) {
      console.info(
        `[GigaChat Deep Search] Stage 3 Verdict: parsed=${verdict.parsedSuccessfully}, keptByModel=${verdict.kept.length}, summary="${verdict.summary ?? ''}"`,
      );
    }

    if (verdict.parsedSuccessfully) {
      finalResults = ensureBalancedMultiSourceResults({
        kept: verdict.kept,
        candidates: candidatesForReview,
        query,
        canonicalTitle: intent.canonicalTitle,
        originalTitle: intent.originalTitle,
        didYouMean: intent.didYouMean,
        contentType: intent.contentType,
        scope,
      });
      filterSummary = verdict.summary;
    } else {
      finalResults = ensureBalancedMultiSourceResults({
        kept: candidatesForReview.slice(0, 18),
        candidates: candidatesForReview,
        query,
        canonicalTitle: intent.canonicalTitle,
        originalTitle: intent.originalTitle,
        didYouMean: intent.didYouMean,
        contentType: intent.contentType,
        scope,
      });
      filterSummary = 'Показаны наиболее подходящие плейлисты и видео для просмотра без рекламы.';
    }
  } catch (err) {
    if (!isMockedRun) {
      console.warn('[GigaChat Deep Search] Stage 3 failed:', err);
    }
    finalResults = ensureBalancedMultiSourceResults({
      kept: candidatesForReview.slice(0, 18),
      candidates: candidatesForReview,
      query,
      canonicalTitle: intent.canonicalTitle,
      originalTitle: intent.originalTitle,
      didYouMean: intent.didYouMean,
      contentType: intent.contentType,
      scope,
    });
    filterSummary = 'Не удалось завершить глубокую проверку — показаны очищенные источники.';
  }

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Final (${finalResults.length}): ${finalResults
        .slice(0, 8)
        .map((r, i) => `${i + 1}.[${r.platform}:${r.channel}] ${r.title.slice(0, 50)}`)
        .join(' | ')}`,
    );
  }

  const filteredOutCount = Math.max(0, totalCheckedCount - finalResults.length);

  emit({
    stage: 'done',
    step: 5,
    totalSteps,
    title: depth > 1 ? `Углублённый поиск (раунд ${depth}) завершён` : 'Глубокий поиск завершён',
    detail: `Оставлено ${finalResults.length} из ${totalCheckedCount} вариантов (отсеяно ${filteredOutCount}).`,
    mediaType: intent.contentType,
    mediaTypeLabel: typeLabel,
    candidatesCount: totalCheckedCount,
    sourcesCount: sourcesSet.size,
    suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
  });

  const correctedQuery =
    normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(query)
      ? intent.canonicalTitle
      : undefined;

  const deepAnalysis: DeepSearchAnalysis = {
    contentType: intent.contentType,
    contentTypeLabel: typeLabel,
    canonicalTitle: intent.canonicalTitle,
    candidatesChecked: totalCheckedCount,
    keptCount: finalResults.length,
    filteredOutCount,
    summary: filterSummary,
  };

  return {
    query,
    correctedQuery,
    suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
    scope,
    economyMode: 'gigachat',
    results: finalResults.slice(0, 40),
    sourcesUsed: Array.from(sourcesSet),
    deepAnalysis,
    searchDepth: depth,
    usage: {
      promptTokens: totalPromptTokens,
      outputTokens: totalOutputTokens,
      totalTokens: totalTokensSum,
      model: usedModel,
      cached: false,
      estimatedTokensSaved: Math.max(0, AVG_TOKENS_WITHOUT_OPTIMIZATION - totalTokensSum),
    },
    searchedAt: new Date().toISOString(),
  };
}
