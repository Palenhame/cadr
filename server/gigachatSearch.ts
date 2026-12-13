import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import type {
  DeepSearchAnalysis,
  MediaContentType,
  ReleaseStatus,
  SearchClarification,
  SearchClarificationTurn,
  SearchProgressEvent,
  SearchReferenceLink,
  SearchResponse,
  SearchScope,
  SelectedTitlePick,
  TitleSuggestionCard,
  VideoSearchResult,
} from '../src/shared/types.ts';
import {
  AVG_TOKENS_WITHOUT_OPTIMIZATION,
  extractDailymotionId,
  extractHostnameLabel,
  extractRutubeId,
  extractRutubePlaylistId,
  extractVkVideoIds,
  isAnimePlatform,
  platformLabel,
} from '../src/shared/videoUtils.ts';
import {
  isAllEpisodesCollection,
  isFreeFormDescriptiveQuery,
  isIndividualEpisode,
  stemToken,
} from '../src/shared/searchRelevance.ts';
import {
  buildClarifiedQueryContext,
  buildGigaChatDialogueMessages,
  deriveEffectiveClarifiedReconQuery,
  detectExplicitContentTypeOverride,
  isBroadOrAmbiguousQuery,
  isGenericEncyclopediaTitle,
  parseGigaChatClarification,
  parseGigaChatTitleSuggestions,
} from '../src/shared/searchDiscovery.ts';
import {
  checkRutubePlaylistPlayable,
  checkRutubeVideoPlayable,
  collectRawCandidatesForDeepSearch,
  isRutubePaywallChannel,
  type RawDeepSearchBatch,
} from './directSearch.ts';
import {
  enrichTitleSuggestionsWithMedia,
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

export const DEFAULT_GIGACHAT_MODELS = [
  'GigaChat-3-Ultra',
  'GigaChat-2-Max',
  'GigaChat-2-Pro',
  'GigaChat-2',
] as const;

const MODEL_COOLDOWN_MS = 10 * 60 * 1000;
const modelCooldownUntil = new Map<string, number>();

export function getGigaChatModelChain(
  envModel: string | undefined = process.env.GIGACHAT_MODEL,
): string[] {
  const preferred = envModel?.trim();
  const raw = preferred
    ? [preferred, ...DEFAULT_GIGACHAT_MODELS]
    : [...DEFAULT_GIGACHAT_MODELS];
  return Array.from(new Set(raw.filter((m) => m.length > 0)));
}

export class GigaChatHttpError extends Error {
  status: number;
  responseBody: string;
  model: string;

  constructor(model: string, status: number, responseBody: string) {
    super(`HTTP ${status} (${model}): ${responseBody.slice(0, 180)}`);
    this.name = 'GigaChatHttpError';
    this.status = status;
    this.responseBody = responseBody;
    this.model = model;
  }
}

export function isGigaChatModelFallbackableError(err: unknown): boolean {
  if (err instanceof GigaChatHttpError) {
    // 401 is an OAuth token issue, not a model-specific failure
    if (err.status === 401) return false;
    // 400/402/403/404/429/5xx -> model unavailable, quota exhausted, or transient server fault
    if (
      err.status === 400 ||
      err.status === 402 ||
      err.status === 403 ||
      err.status === 404 ||
      err.status === 429 ||
      err.status >= 500
    ) {
      return true;
    }
    return false;
  }
  const raw = err instanceof Error ? err.message : String(err);
  return /timeout|model.*not.*found|unsupported.*model|quota|limit/i.test(raw);
}

export async function executeWithModelFallback<T>(params: {
  models: string[];
  attempt: (model: string) => Promise<T>;
  isFallbackable?: (err: unknown) => boolean;
  cooldownMap?: Map<string, number>;
  cooldownMs?: number;
  now?: number;
}): Promise<T> {
  const models = params.models.length > 0 ? params.models : [...DEFAULT_GIGACHAT_MODELS];
  const isFallbackable = params.isFallbackable ?? isGigaChatModelFallbackableError;
  const cooldownMap = params.cooldownMap ?? modelCooldownUntil;
  const cooldownMs = params.cooldownMs ?? MODEL_COOLDOWN_MS;
  const now = params.now ?? Date.now();

  const activeModels = models.filter((m) => (cooldownMap.get(m) ?? 0) <= now);
  // If every model happens to be on cooldown, try the full chain anyway
  const queue = activeModels.length > 0 ? activeModels : models;

  let lastError: unknown;
  for (let i = 0; i < queue.length; i += 1) {
    const model = queue[i];
    const hasNext = i < queue.length - 1;
    try {
      const result = await params.attempt(model);
      cooldownMap.delete(model);
      return result;
    } catch (err) {
      lastError = err;
      if (hasNext && isFallbackable(err)) {
        // Put quota/not-found/forbidden models on temporary cooldown so subsequent stages skip them fast
        const shouldCooldown =
          !(err instanceof GigaChatHttpError) ||
          err.status === 402 ||
          err.status === 403 ||
          err.status === 404 ||
          err.status === 429 ||
          (err.status === 400 && /model|not found|unsupported/i.test(err.responseBody));
        if (shouldCooldown) {
          cooldownMap.set(model, now + cooldownMs);
        }
        console.warn(
          `[GigaChat] Model "${model}" unavailable (${err instanceof Error ? err.message.slice(0, 120) : String(err)}), falling back to "${queue[i + 1]}"`,
        );
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('GigaChat request failed');
}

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

async function sendGigaChatModelRequest(params: {
  model: string;
  messages: GigaChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  allowAuthRetry?: boolean;
}): Promise<GigaChatCompletionResult> {
  const accessToken = await fetchGigaChatAccessToken();

  const requestBody = JSON.stringify({
    model: params.model,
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
    timeoutMs: params.timeoutMs ?? 42_000,
  });

  if (chatRes.status === 401) {
    cachedToken = null;
    if (params.allowAuthRetry !== false) {
      return sendGigaChatModelRequest({ ...params, allowAuthRetry: false });
    }
    throw new GigaChatHttpError(params.model, 401, chatRes.body);
  }
  if (chatRes.status !== 200) {
    throw new GigaChatHttpError(params.model, chatRes.status, chatRes.body);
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
    model: chatData.model || params.model,
    promptTokens,
    outputTokens,
    totalTokens,
  };
}

export async function callGigaChatCompletion(params: {
  messages: GigaChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  model?: string;
}): Promise<GigaChatCompletionResult> {
  const models = params.model
    ? [params.model, ...getGigaChatModelChain().filter((m) => m !== params.model)]
    : getGigaChatModelChain();

  try {
    return await executeWithModelFallback({
      models,
      attempt: (model) =>
        sendGigaChatModelRequest({
          model,
          messages: params.messages,
          temperature: params.temperature,
          maxTokens: params.maxTokens,
          timeoutMs: params.timeoutMs ?? 42_000,
        }),
    });
  } catch (err) {
    throw new Error(formatGigaChatError(err));
  }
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
  releaseStatus?: ReleaseStatus;
  releaseStatusNote?: string;
  isBroadQuery: boolean;
  titleSuggestions: TitleSuggestionCard[];
  clarification?: SearchClarification;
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
 * Strips season/part/episode/format/year qualifiers when checking whether a suggested
 * title ("Монолог фармацевта") is genuinely different from the user's query
 * ("Монолог фармацевта 1 сезон") so we never show redundant "Возможно, вы имели в виду"
 * or "Уточнено" prompts when the user already spelled the title correctly.
 */
export function stripSeasonAndFormatQualifiers(text: string): string {
  return normalizeTitleKey(text)
    .replace(
      /(?<![a-zа-яё0-9])(?:\d{1,2}\s*(?:сезон[а-яё]*|сери[ияй][а-яё]*|част[ьи][а-яё]*|season|part|cour|s\d{1,2}|e\d{1,3})|(?:сезон|серия|часть|season|part|cour)\s*\d{1,2}|s\d{1,2}(?:e\d{1,3})?)(?![a-zа-яё0-9])/gi,
      ' ',
    )
    .replace(
      /(?<![a-zа-яё0-9])(?:аниме|anime|сериал|series|дорама|dorama|kdrama|cdrama|фильм|movie|film|мультфильм|мультсериал|мультик|cartoon|смотреть|онлайн|бесплатно|все\s+серии|полностью|озвучка|субтитры|hd|1080p|720p|4k)(?![a-zа-яё0-9])/gi,
      ' ',
    )
    .replace(/(?<![a-zа-яё0-9])(?:19\d{2}|20\d{2})(?![a-zа-яё0-9])/g, ' ')
    .replace(/[-–—:|/.,!?]+/g, ' ')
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

function repairUnescapedInnerQuotes(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      if (!inString) {
        inString = true;
        out += ch;
      } else {
        // Look ahead to the next non-whitespace character to tell closing quote vs unescaped inner Russian quote
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j])) j += 1;
        const next = input[j];
        const isClosing =
          next === undefined ||
          next === ':' ||
          next === '}' ||
          next === ']' ||
          (next === ',' && (() => {
            let k = j + 1;
            while (k < input.length && /\s/.test(input[k])) k += 1;
            const afterComma = input[k];
            return (
              afterComma === '"' ||
              afterComma === '{' ||
              afterComma === '[' ||
              afterComma === '}' ||
              afterComma === ']' ||
              afterComma === '-' ||
              (afterComma !== undefined && /[0-9tfn]/.test(afterComma))
            );
          })());
        if (isClosing) {
          inString = false;
          out += ch;
        } else {
          out += '«';
        }
      }
      continue;
    }
    if (inString && (ch === '\n' || ch === '\r')) {
      out += ' ';
      continue;
    }
    out += ch;
  }

  return out;
}

function repairTruncatedJson(input: string): string {
  const start = input.indexOf('{');
  if (start === -1) return input;
  let text = input.slice(start).trim();
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
      if (stack.length === 0) {
        return text.slice(0, i + 1);
      }
    }
  }

  // Output was truncated before balancing brackets — close open string & containers cleanly
  if (inString) {
    text = text.replace(/\\+$/, '') + '"';
  }
  // Remove dangling trailing comma or incomplete `"key":` / `"key"` property
  text = text
    .replace(/,\s*"[^"]*"\s*:\s*$/, '')
    .replace(/,\s*"[^"]*"\s*$/, '')
    .replace(/:\s*$/, ': ""')
    .replace(/,\s*$/, '');

  while (stack.length > 0) {
    text += stack.pop();
  }
  return text;
}

export function extractJsonObject(rawContent: string): Record<string, unknown> | null {
  const cleaned = rawContent
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    return null;
  };

  const firstBrace = cleaned.indexOf('{');
  if (firstBrace === -1) return null;

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  const rawSlice = jsonMatch ? jsonMatch[0] : cleaned.slice(firstBrace);

  // 1. Direct strict parse
  const direct = tryParse(rawSlice);
  if (direct) return direct;

  // 2. Relaxed trailing commas
  const noTrailing = rawSlice.replace(/,\s*([}\]])/g, '$1');
  const relaxed = tryParse(noTrailing);
  if (relaxed) return relaxed;

  // 3. Repair unescaped inner double quotes (very common in Russian LLM output)
  const quotesFixed = repairUnescapedInnerQuotes(noTrailing).replace(/,\s*([}\]])/g, '$1');
  const afterQuotes = tryParse(quotesFixed);
  if (afterQuotes) return afterQuotes;

  // 4. Repair truncated JSON (balance unclosed strings, arrays, and objects)
  const truncatedSlice = repairTruncatedJson(repairUnescapedInnerQuotes(cleaned.slice(firstBrace)))
    .replace(/,\s*([}\]])/g, '$1');
  const afterTrunc = tryParse(truncatedSlice);
  if (afterTrunc) return afterTrunc;

  return null;
}

function inferFallbackMediaType(query: string, scope: SearchScope): MediaContentType {
  if (scope === 'anime') return 'anime';
  if (scope === 'movies') return 'movie';
  const lower = query.toLowerCase();
  if (/(?:аниме|anime|дунхуа|donghua|озвучк|anilibria|animevost)/i.test(lower)) return 'anime';
  if (/(?:мультфильм|мультик|мультсериал|cartoon)/i.test(lower)) return 'cartoon';
  if (/(?:сериал|дорам[аыуе]?|лакорн|kdrama|cdrama|dorama|сезон|серия|серии)/i.test(lower)) {
    return 'series';
  }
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
    if (norm === 'anime' || norm === 'аниме' || norm === 'дунхуа' || norm === 'donghua') {
      return 'anime';
    }
    if (
      norm === 'cartoon' ||
      norm === 'мультфильм' ||
      norm === 'мультик' ||
      norm === 'мультсериал'
    ) {
      return 'cartoon';
    }
    if (
      norm === 'series' ||
      norm === 'tv' ||
      norm === 'сериал' ||
      norm === 'дорама' ||
      norm === 'dorama' ||
      norm === 'kdrama' ||
      norm === 'cdrama' ||
      norm === 'лакорн'
    ) {
      return 'series';
    }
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
  const heuristicBroad = isBroadOrAmbiguousQuery(cleanFallback);

  if (!obj) {
    const contentType = inferFallbackMediaType(cleanFallback, scope);
    return {
      contentType,
      canonicalTitle: cleanFallback,
      isBroadQuery: heuristicBroad,
      titleSuggestions: [],
      searchQueries: [cleanFallback],
      webQueries: [`${cleanFallback} смотреть онлайн сайт`],
      didYouMean: [],
      mustHave: '',
      exclude: '',
    };
  }

  const contentType = parseMediaType(obj.contentType ?? obj.type, cleanFallback, scope);
  const isBroadQuery =
    typeof obj.isBroadQuery === 'boolean' ? obj.isBroadQuery || heuristicBroad : heuristicBroad;

  const titleSuggestions = parseGigaChatTitleSuggestions(
    obj.titleSuggestions ?? obj.recommendations ?? obj.variants,
    contentType,
  );
  const clarification = parseGigaChatClarification(
    obj.clarification ?? obj.clarifyingQuestion,
  );

  const canonicalRaw =
    typeof obj.canonicalTitle === 'string' && obj.canonicalTitle.trim().length >= 2
      ? obj.canonicalTitle.trim()
      : typeof obj.canonical === 'string' && obj.canonical.trim().length >= 2
        ? obj.canonical.trim()
        : typeof obj.corrected === 'string' && obj.corrected.trim().length >= 2
          ? obj.corrected.trim()
          : cleanFallback;
  const canonicalSanitized = sanitizeCanonicalTitle(canonicalRaw);
  const canonicalCandidate = (
    canonicalSanitized.length >= 2 ? canonicalSanitized : canonicalRaw
  ).slice(0, 120);
  const canonicalTitle = isGenericEncyclopediaTitle(canonicalCandidate)
    ? titleSuggestions[0]?.title || cleanFallback
    : canonicalCandidate;

  const originalRaw =
    typeof obj.originalTitle === 'string' && obj.originalTitle.trim().length >= 2
      ? sanitizeCanonicalTitle(obj.originalTitle.trim()).slice(0, 120)
      : typeof obj.alt === 'string' && obj.alt.trim().length >= 2
        ? sanitizeCanonicalTitle(obj.alt.trim()).slice(0, 120)
        : undefined;
  const originalTitle =
    originalRaw &&
    !isGenericEncyclopediaTitle(originalRaw) &&
    normalizeTitleKey(originalRaw) !== normalizeTitleKey(canonicalTitle)
      ? originalRaw
      : undefined;

  const didYouMeanSet = new Set<string>();
  const didYouMean: string[] = [];
  const queryKey = normalizeTitleKey(cleanFallback);
  const queryCoreKey = stripSeasonAndFormatQualifiers(cleanFallback);

  const pushSuggestion = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const clean = sanitizeCanonicalTitle(candidate).slice(0, 120);
    if (clean.length < 2 || isGenericEncyclopediaTitle(clean)) return;
    const key = normalizeTitleKey(clean);
    const coreKey = stripSeasonAndFormatQualifiers(clean);
    if (!key || key === queryKey || (queryCoreKey && coreKey === queryCoreKey) || didYouMeanSet.has(key)) return;
    didYouMeanSet.add(key);
    didYouMean.push(clean);
  };

  if (Array.isArray(obj.didYouMean)) {
    for (const item of obj.didYouMean) {
      pushSuggestion(item);
      if (didYouMean.length >= 5) break;
    }
  }
  if (Array.isArray(obj.suggestions)) {
    for (const item of obj.suggestions) {
      pushSuggestion(item);
      if (didYouMean.length >= 5) break;
    }
  }
  const canonicalCoreKey = stripSeasonAndFormatQualifiers(canonicalTitle);
  if (
    !isBroadQuery &&
    !isGenericEncyclopediaTitle(canonicalTitle) &&
    normalizeTitleKey(canonicalTitle) !== queryKey &&
    (!queryCoreKey || canonicalCoreKey !== queryCoreKey) &&
    !didYouMeanSet.has(normalizeTitleKey(canonicalTitle))
  ) {
    didYouMean.unshift(canonicalTitle);
  }
  // When broad query has titleSuggestions and didYouMean is empty, mirror top suggestion titles
  if (isBroadQuery && didYouMean.length === 0 && titleSuggestions.length > 0) {
    for (const sug of titleSuggestions.slice(0, 4)) {
      pushSuggestion(sug.title);
    }
  }

  const maxSearchQueries = 6;
  const queriesSet = new Set<string>();
  const searchQueries: string[] = [];
  const pushQuery = (q: unknown) => {
    if (typeof q !== 'string') return;
    const clean = q.trim().slice(0, 120);
    if (clean.length < 2 || isGenericEncyclopediaTitle(clean)) return;
    const key = normalizeTitleKey(clean);
    if (!key || queriesSet.has(key)) return;
    queriesSet.add(key);
    searchQueries.push(clean);
  };

  if (!isBroadQuery || titleSuggestions.length === 0) {
    pushQuery(canonicalTitle);
  }
  if (Array.isArray(obj.searchQueries)) {
    for (const q of obj.searchQueries) {
      pushQuery(q);
      if (searchQueries.length >= maxSearchQueries) break;
    }
  }
  if (Array.isArray(obj.queries)) {
    for (const q of obj.queries) {
      pushQuery(q);
      if (searchQueries.length >= maxSearchQueries) break;
    }
  }
  // Ensure top visual suggestions are actively searched across video platforms!
  if (titleSuggestions.length > 0 && searchQueries.length < maxSearchQueries) {
    for (const sug of titleSuggestions) {
      pushQuery(sug.searchQuery || sug.title);
      if (searchQueries.length >= maxSearchQueries) break;
    }
  }
  if (originalTitle && searchQueries.length < maxSearchQueries) {
    pushQuery(originalTitle);
  }
  if (searchQueries.length === 0) {
    pushQuery(cleanFallback);
  }

  const maxWebQueries = 4;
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
      if (webQueries.length >= maxWebQueries) break;
    }
  }
  if (isBroadQuery && titleSuggestions.length > 0 && webQueries.length < maxWebQueries) {
    for (const sug of titleSuggestions.slice(0, 2)) {
      pushWeb(`${sug.title} rutube плейлист все серии`);
      if (webQueries.length >= maxWebQueries) break;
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

  const rawReleaseStatus =
    typeof obj.releaseStatus === 'string' ? obj.releaseStatus.trim().toLowerCase() : '';
  const releaseStatus: ReleaseStatus | undefined =
    rawReleaseStatus === 'released' ||
    rawReleaseStatus === 'ongoing' ||
    rawReleaseStatus === 'not_released' ||
    rawReleaseStatus === 'unknown'
      ? rawReleaseStatus
      : undefined;

  const releaseStatusNote =
    typeof obj.releaseStatusNote === 'string' && obj.releaseStatusNote.trim().length >= 6
      ? sanitizeLineText(obj.releaseStatusNote, 240)
      : undefined;

  return {
    contentType,
    canonicalTitle,
    originalTitle,
    releaseYear,
    seasonsInfo,
    releaseStatus,
    releaseStatusNote,
    isBroadQuery,
    titleSuggestions,
    clarification,
    searchQueries: searchQueries.slice(0, maxSearchQueries),
    webQueries: webQueries.slice(0, maxWebQueries),
    didYouMean: didYouMean.slice(0, 5),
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
        item.hasEpisodes &&
        item.episodesAired &&
        item.episodesTotal &&
        item.episodesAired < item.episodesTotal
          ? ` | ПЛЕЙЛИСТ ${item.episodesAired} из ${item.episodesTotal} сер. (онгоинг)`
          : item.hasEpisodes && item.episodesCount && item.episodesCount > 0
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
    let safeTag = tag;
    if (safeTag) {
      // Never let LLM hallucinate a different platform name (e.g. "YummyAnime" on a Rutube playlist)
      const mentionsWrongPlatform =
        (base.platform === 'rutube' && /\b(?:yummyanime|anime365|anilibria|animevost|vk\s*видео)\b/i.test(safeTag)) ||
        (base.platform === 'vk' && /\b(?:yummyanime|anime365|anilibria|animevost|rutube)\b/i.test(safeTag)) ||
        (isAnimePlatform(base.platform) && /\b(?:rutube|vk\s*видео)\b/i.test(safeTag));
      // Never let LLM cite a wrong episode count when we already have the exact verified count
      const tagEpsMatch = safeTag.match(/(\d{1,3})\s*сер/i);
      const tagEpsNum = tagEpsMatch ? Number(tagEpsMatch[1]) : null;
      const hasMismatchedEps =
        tagEpsNum !== null &&
        typeof base.episodesCount === 'number' &&
        base.episodesCount > 0 &&
        tagEpsNum !== base.episodesCount &&
        tagEpsNum !== base.episodesAired &&
        tagEpsNum !== base.episodesTotal;
      if (mentionsWrongPlatform || hasMismatchedEps) {
        safeTag = undefined;
      }
    }
    kept.push(safeTag ? { ...base, aiTag: safeTag } : base);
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
        'ПОЛЬЗОВАТЕЛЬ ИЩЕТ ТЕЛЕСЕРИАЛ / ДОРАМУ (ИГРОВОЙ СЕРИАЛ С ЖИВЫМИ АКТЁРАМИ) для просмотра и скачивания БЕЗ РЕКЛАМЫ прямо внутри приложения.',
        'СТРОГИЙ ПРИОРИТЕТ РАНЖИРОВАНИЯ (сверху вниз):',
        '1) ПЕРВЫМИ В СПИСКЕ — плейлисты Rutube с сериями игрового сериала/дорамы (ПЛЕЙЛИСТ N сер.) и прямые потоки серий.',
        '2) ВТОРЫМИ — полные сезоны и подборки «все серии» игрового сериала/дорамы на VK Видео и Rutube.',
        '3) ТРЕТЬИМИ (СРАЗУ ПОД «ВСЕ СЕРИИ») — отдельные чистые полные серии («1 сезон 1 серия», «2 серия» и т.д.) на VK Видео и Rutube.',
        'СТРОГО ОТСЕИВАЙ: ЛЮБЫЕ аниме, дунхуа, мультфильмы, OVA и аниме-адаптации с тем же названием (например, аниме «Аватар короля» 2017/2020/2024 ≠ дорама «Аватар короля» 2019!), трейлеры, обзоры, разборы, пересказы сюжета, нарезки моментов, интервью, реакции, стримы, посторонние сериалы («Менталистка» ≠ «Менталист») и чужие сезоны.',
      ].join('\n');
    case 'music':
      return 'ПОЛЬЗОВАТЕЛЬ ИЩЕТ МУЗЫКАЛЬНЫЙ КЛИП / КОНЦЕРТ / ТРЕК. Оставляй релевантные клипы, живые выступления, концерты и аудио/видео нужного исполнителя или песни на VK Видео, Rutube и др. Отсеивай спам и несвязанные видео.';
    case 'video':
    default:
      return 'ПОЛЬЗОВАТЕЛЬ ИЩЕТ ОБЫЧНОЕ ВИДЕО (ролик, обзор, гайд, интервью, подкаст, стрим, прохождение и т.п.). НЕ требуй длительность фильма! Оставляй все действительно подходящие по теме ролики с VK Видео, Rutube и др., отсеивая только несвязанный шум и спам.';
  }
}

const JUNK_VIDEO_RE =
  /(?:трейлер|тизер|trailer|teaser|обзор|разбор|реакц|reaction|мнение|пересказ|краткий\s+пересказ|о\s+фильме|за\s+кадром|интервью|прохождение|^(?:смотрим|смотрю|посмотрим|досмотрим|досматриваем|вяжу\s+и\s+смотрю)(?=$|[^a-zа-яё0-9])|(?:^|[^a-zа-яё0-9])вяжу\s+и\s+смотрю(?=$|[^a-zа-яё0-9])|смотрим\s+(?:аниме|фильм|сериал|мульт|вместе|на\s+стриме)|на\s+стриме|(?:^|[^a-zа-я0-9])стрим(?:а|е|у|ом|ов|ы|ер[а-я]*)?(?=$|[^a-zа-я0-9])|\bstream(?:er)?s?\b|\bvk[\s_-]?play\b|прям(?:ая|ой)\s+(?:трансляци[яию]|эфир[аеу]?)|запись\s+(?:прямой|трансляции|эфира)|на\s+мероприятии|^видео\s+от\s+|автопутешеств|фанкам|fancam|backstage|бэкстейдж|фан[\s-]?встреч|fanmeeting|(?:^|[^a-zа-я0-9])влог(?:а|е|и|ов)?(?=$|[^a-zа-я0-9])|\bvlogs?\b|акт[её]ры\s+дубляжа|переозвучк|озвучка\s+\d+\s*[-–]\s*\d+\s*глав|(?:^|[^a-zа-я0-9])глав[аы](?=$|[^a-zа-я0-9])|опенинг|эндинг|opening|ending|оркестр|orchestra|саундтрек|главная\s+тема|theme\s+song|full\s+ost|cdrama\s+ost|asmr|другими\s+глазами|циммер|zimmer|аудиокниг|подкаст|бред\s+меняйлова|gameplay|рецепт|tiktok|shorts|нарезк|прикол|edit|amv|\bost\b|клип\s+(?:к|на)|парод|parody|камеди|comedy\s*club|не\s+прошел\s+цензур|фокусник|как\s+перестать)/i;

const JUNK_CHANNEL_RE =
  /(?:оркестр|orchestra|asmr|аудиобиблиотека|красный\s+циник|интернетурок|otaku\s+melodies|реакц|обзор|литпозор|\bstream(?:er)?\b|(?:^|[^a-zа-я0-9])стрим(?:ер[а-я]*)?(?=$|[^a-zа-я0-9])|vk[\s_-]?play|twitch|твич|смотрю\s+всякое|смотрим\s+вместе|вяжу\s+и\s+смотрю|shikimori)/i;

const NEWS_ANNOUNCEMENT_VIDEO_RE =
  /(?:^продолжени[ея]\s+|дата\s+выхода|когда\s+выйдет|анонс\s+(?:\d|сезон|аниме|фильм|втор|трет|част)|новости\s+(?:аниме|кино))/i;

const EXPLICIT_ANIME_OR_CARTOON_RE =
  /(?:^|[^a-zа-яё0-9])(?:аниме(?:-[a-zа-яё]+)?|anime|дунхуа|donghua|мультфильм[ауеы]?|мультсериал[ауеы]?|мультик[ауеи]?|анимационн[а-яё]*|ова|овы|ova|amv)(?=$|[^a-zа-яё0-9])/i;

const EXPLICIT_ANIME_CHANNEL_RE =
  /(?:^|[^a-zа-яё0-9])(?:аниме|anime|дунхуа|donghua|anilibria|animevost|animego|anime365|yummyanime|anidub|anistar|shiza|jam\s*club)(?=$|[^a-zа-яё0-9])/i;

const EXPLICIT_DORAMA_OR_LIVE_ACTION_RE =
  /(?:^|[^a-zа-яё0-9])(?:дорам[аыуе]?|dorama|kdrama|cdrama|лакорн|live[\s-]?action|с\s+живыми\s+акт[её]рами)(?=$|[^a-zа-яё0-9])/i;

const NON_PLAYABLE_HOST_RE = /(?:^|\.)shikimori\.(?:one|me|org)$/i;

/**
 * Ensures live-action doramas/TV series never get polluted by anime/donghua/cartoon adaptations
 * of the same title (e.g. anime "Аватар короля" 2017 when user chose the 2019 dorama), and vice versa.
 */
export function isFormatCompatibleWithContentType(
  item: Pick<VideoSearchResult, 'title' | 'channel' | 'platform' | 'snippet'>,
  contentType: MediaContentType,
): boolean {
  const titleNorm = normalizeTitleKey(item.title || '');
  const channelNorm = normalizeTitleKey(item.channel || '');
  const snippetNorm = normalizeTitleKey(item.snippet || '');

  if (contentType === 'series') {
    if (isAnimePlatform(item.platform)) return false;
    if (EXPLICIT_ANIME_OR_CARTOON_RE.test(titleNorm)) return false;
    if (channelNorm && EXPLICIT_ANIME_CHANNEL_RE.test(channelNorm)) return false;
    if (
      snippetNorm &&
      /(?:аниме-сериал|дунхуа|donghua|японское\s+аниме|китайское\s+аниме)/i.test(snippetNorm) &&
      !EXPLICIT_DORAMA_OR_LIVE_ACTION_RE.test(titleNorm)
    ) {
      return false;
    }
    return true;
  }

  if (contentType === 'anime') {
    if (EXPLICIT_DORAMA_OR_LIVE_ACTION_RE.test(titleNorm) && !EXPLICIT_ANIME_OR_CARTOON_RE.test(titleNorm)) {
      return false;
    }
    return true;
  }

  if (contentType === 'cartoon') {
    if (EXPLICIT_DORAMA_OR_LIVE_ACTION_RE.test(titleNorm)) return false;
    return true;
  }

  if (contentType === 'movie') {
    if (isAnimePlatform(item.platform)) return false;
    if (/(?:аниме-сериал|мультсериал)/i.test(titleNorm)) return false;
    return true;
  }

  return true;
}

/**
 * Detects cached search results polluted by cross-format items (e.g. anime playlists inside a series/dorama cache).
 */
export function hasContentTypeMismatchInResults(
  results: VideoSearchResult[],
  contentType: MediaContentType,
): boolean {
  if (contentType !== 'series' && contentType !== 'anime') return false;
  return results.some((item) => !isFormatCompatibleWithContentType(item, contentType));
}

/**
 * Detects cached named-media results polluted by actor livestreams, event recordings, or junk clips.
 */
export function hasJunkVideoInResults(
  results: VideoSearchResult[],
  contentType: MediaContentType,
): boolean {
  if (
    contentType !== 'series' &&
    contentType !== 'movie' &&
    contentType !== 'cartoon' &&
    contentType !== 'anime'
  ) {
    return false;
  }
  return results.some((item) => {
    if (item.platform === 'rutube' && isRutubePaywallChannel(item.channel)) {
      return true;
    }
    const titleNorm = normalizeTitleKey(item.title || '');
    const channelNorm = normalizeTitleKey(item.channel || '');
    return (
      JUNK_VIDEO_RE.test(titleNorm) ||
      NEWS_ANNOUNCEMENT_VIDEO_RE.test(titleNorm) ||
      (Boolean(channelNorm) && JUNK_CHANNEL_RE.test(channelNorm))
    );
  });
}

/**
 * Enforces the core product rule: every card shown in «Кадр» must be directly playable
 * and downloadable in-app without redirecting to ad-riddled external websites or broken landing pages.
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
  if (item.platform === 'vk' && !extractVkVideoIds(item.url)) return false;
  if (
    item.platform === 'rutube' &&
    !extractRutubeId(item.url) &&
    !extractRutubePlaylistId(item.url)
  ) {
    return false;
  }
  if (item.platform === 'dailymotion' && !extractDailymotionId(item.url)) return false;
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Stem-aware token matcher: matches Russian case/number inflections
 * (e.g. "король" <-> "короля", "геймеры" <-> "геймеров", "аватар" <-> "аватара")
 * while still rejecting derivational lookalikes ("менталистка" != "менталист").
 */
export function tokenMatchesText(tok: string, text: string): boolean {
  const stem = stemToken(tok);
  const hasExact = text.includes(tok);
  const hasStem = stem.length >= 4 && text.includes(stem);
  if (!hasExact && !hasStem) return false;

  if (tok.length >= 5 && /[а-я]/i.test(tok)) {
    const exactRe = new RegExp(`(?:^|[^a-zа-я0-9])${escapeRegExp(tok)}(?!к[аиуеоя])`, 'i');
    if (hasExact && exactRe.test(text)) return true;

    if (hasStem && stem !== tok) {
      const stemRe = new RegExp(
        `(?:^|[^a-zа-я0-9])${escapeRegExp(stem)}[а-я]{0,4}(?=$|[^a-zа-я0-9])`,
        'i',
      );
      const badDerivRe = new RegExp(`(?:^|[^a-zа-я0-9])${escapeRegExp(tok)}к[аиуеоя]`, 'i');
      return stemRe.test(text) && !badDerivRe.test(text);
    }
    return false;
  }

  if (hasExact) return true;
  if (hasStem) {
    const stemRe = new RegExp(`(?:^|[^a-zа-я0-9])${escapeRegExp(stem)}`, 'i');
    return stemRe.test(text);
  }
  return false;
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

const RUSSIAN_ORDINAL_PARTS: Array<[RegExp, number]> = [
  [/(?:^|[^а-я])перв(?:ая|ой|ую)\s+част/i, 1],
  [/(?:^|[^а-я])втор(?:ая|ой|ую)\s+част/i, 2],
  [/(?:^|[^а-я])трет(?:ья|ьей|ью)\s+част/i, 3],
];

export function extractRequestedPart(query: string): number | null {
  const norm = normalizeTitleKey(query);
  const m =
    norm.match(/(?:часть|part|cour)\s*(\d{1,2})\b/i) ||
    norm.match(/\b(\d{1,2})(?:-?я)?\s*(?:часть|part|cour)\b/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 && n <= 10 ? n : null;
  }
  for (const [re, num] of RUSSIAN_ORDINAL_PARTS) {
    if (re.test(norm)) return num;
  }
  return null;
}

/**
 * Pure season + part/cour filter: accepts multi-season playlists covering the requested season,
 * rejects explicit wrong seasons or parts (e.g. "Часть 2" when user asked for "Часть 1"),
 * and accepts implicit Season-1/Part-1 anime titles (e.g. "Монолог фармацевта 3").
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
  const titleNorm = normalizeTitleKey(title);
  if (!titleNorm) return requestedSeason === null;

  // Enforce Part/Cour matching (e.g. "Монолог фармацевта 3 сезон. Часть 1" MUST reject "Часть 2" / "Part 2"!)
  const requestedPart = options?.query ? extractRequestedPart(options.query) : null;
  if (requestedPart !== null) {
    const candidatePart = extractRequestedPart(title);
    if (candidatePart !== null && candidatePart !== requestedPart) {
      return false;
    }
    // If user explicitly requested Part 2+, a bare title without a part number is Part 1 — reject unless multi-cour
    if (candidatePart === null && requestedPart > 1 && contentType === 'anime') {
      const eps = options?.episodesCount ?? 0;
      if (!options?.hasEpisodes || eps < 20) {
        return false;
      }
    }
  }

  if (requestedSeason === null) return true;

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
    'дорама',
    'дорамы',
    'дораму',
    'лакорн',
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
    'озвучка',
    'субтитры',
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

function stripYearClutter(raw: string): string {
  return raw
    .replace(/\b(?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits localized compound titles like «Киберкраш: Влюбиться в твою улыбку» into
 * meaningful subtitle variants («Влюбиться в твою улыбку», «Киберкраш») so real
 * VK/Rutube uploads using only one half of the localized title still match cleanly.
 */
function splitColonSubtitleVariants(title: string): string[] {
  const clean = title.trim();
  if (!clean) return [];
  const parts = clean
    .split(/\s*(?::|\/|\||—|–)\s*/g)
    .map((p) => p.trim())
    .filter((p) => p.length >= 3);

  const variants: string[] = [];
  const seen = new Set<string>([normalizeTitleKey(clean)]);
  for (const part of parts) {
    const tokens = extractTitleTokens(part);
    const isDistinctiveSingleWord = tokens.length === 1 && tokens[0].length >= 7;
    if (tokens.length >= 2 || isDistinctiveSingleWord) {
      const key = normalizeTitleKey(part);
      if (key && !seen.has(key)) {
        seen.add(key);
        variants.push(part);
      }
    }
  }
  return variants;
}

function expandTitleVariantsForTokens(title: string): string[][] {
  const groups: string[][] = [];
  const full = extractTitleTokens(title);
  if (full.length > 0) groups.push(full);
  for (const variant of splitColonSubtitleVariants(title)) {
    const subTokens = extractTitleTokens(variant);
    if (subTokens.length > 0) groups.push(subTokens);
  }
  return groups;
}

/**
 * Detects when an LLM hijacks a concrete multi-word user query into a different franchise
 * sharing only a subset of words (e.g. «Аватар короля» -> «Аватар» or «Аватар: Легенда об Аанге»),
 * while still allowing genuine same-length mixed-up title corrections
 * (e.g. «глубоководный рубеж» -> «Глубоководный горизонт») and valid colon-subtitle trims.
 */
export function isFranchiseHijackOfQuery(
  query: string,
  canonicalTitle: string,
  confirmedReconTexts: string[] = [],
): boolean {
  const queryTokens = extractTitleTokens(query);
  const canonicalTokens = extractTitleTokens(canonicalTitle);
  if (queryTokens.length < 2 || canonicalTokens.length === 0) return false;

  const queryNorm = normalizeTitleKey(query);
  const canonicalNorm = normalizeTitleKey(canonicalTitle);

  const missingQueryTokens = queryTokens.filter((qt) => !tokenMatchesText(qt, canonicalNorm));
  if (missingQueryTokens.length === 0) return false;

  // If user typed a compound colon title («Киберкраш: Влюбиться в твою улыбку») and canonicalTitle
  // equals one full multi-word subtitle segment («Влюбиться в твою улыбку»), that's a valid trim.
  if (/[:/|—–]/.test(query)) {
    const querySubs = splitColonSubtitleVariants(query);
    if (
      querySubs.some(
        (sub) =>
          extractTitleTokens(sub).length >= 2 &&
          normalizeTitleKey(sub) === canonicalNorm,
      )
    ) {
      return false;
    }
  }

  // Case A: Collapsed to a strictly shorter subset of the query words (e.g. «Аватар король» -> «Аватар»)
  const collapsedToShorterSubset =
    canonicalTokens.length < queryTokens.length &&
    canonicalTokens.every((ct) => tokenMatchesText(ct, queryNorm));
  if (collapsedToShorterSubset) return true;

  // Case B: Recon explicitly confirmed that ALL query tokens exist together as a real work,
  // yet GigaChat dropped a query token and rewrote it to something else.
  const reconConfirmsQuery = confirmedReconTexts.some((txt) => {
    const norm = normalizeTitleKey(txt);
    return norm.length > 0 && queryTokens.every((qt) => tokenMatchesText(qt, norm));
  });
  if (reconConfirmsQuery) return true;

  // Case C: Colon/dash subtitle franchise hijack (e.g. «Аватар короля» -> «Аватар: Легенда об Аанге»)
  const matchedQueryCount = queryTokens.length - missingQueryTokens.length;
  const addedUnrelatedTokens = canonicalTokens.filter((ct) => !tokenMatchesText(ct, queryNorm));
  if (
    /[:—–]/.test(canonicalTitle) &&
    matchedQueryCount >= 1 &&
    addedUnrelatedTokens.length >= 1
  ) {
    return true;
  }

  // Case D: Kept a partial word from a 2+ word query and invented 2+ brand-new unrelated words
  if (matchedQueryCount >= 1 && addedUnrelatedTokens.length >= 2) {
    return true;
  }

  return false;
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
  if (item.platform === 'rutube' && isRutubePaywallChannel(item.channel)) return false;
  if (JUNK_VIDEO_RE.test(titleNorm) || NEWS_ANNOUNCEMENT_VIDEO_RE.test(titleNorm)) return false;
  if (channelNorm && JUNK_CHANNEL_RE.test(channelNorm)) return false;
  if (!isFormatCompatibleWithContentType(item, contentType)) return false;

  // Reject YouTube-style "ЛУЧШИЕ ДОРАМЫ ПРО ГЕЙМЕРОВ" / "ТОП-10 сериалов" listicle videos (not actual watchable episodes)
  if (
    !item.hasEpisodes &&
    (item.durationSeconds ?? 0) > 0 &&
    (item.durationSeconds ?? 0) < 2100 &&
    /(?:лучшие\s+(?:дорам|сериал|фильм|аниме)|топ[\s-]?\d+\s+(?:дорам|сериал|фильм|аниме)|подборка\s+(?:дорам|сериал|фильм|аниме)|дорам[аы]\s+и\s+фильм[аы]\s+про)/i.test(
      titleNorm,
    ) &&
    !/(?:все\s+сери|сезон|серия\s*\d|\d+\s*сери)/i.test(titleNorm)
  ) {
    return false;
  }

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
          : contentType === 'series'
            ? isSingleEp
              ? 900
              : 1500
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

function extractSingleReleaseYear(releaseYear?: string): string | undefined {
  if (!releaseYear) return undefined;
  const m = releaseYear.match(/\b((?:19|20)\d{2})\b/);
  return m?.[1];
}

function scoreFormatAndYearAlignment(
  item: VideoSearchResult,
  contentType: MediaContentType,
  query: string,
  releaseYear?: string,
): number {
  const titleNorm = normalizeTitleKey(item.title || '');
  const isDoramaIntent =
    contentType === 'series' &&
    /(?:дорам|dorama|kdrama|cdrama|лакорн)/i.test(query);

  let bonus = 0;
  if (isDoramaIntent) {
    if (EXPLICIT_DORAMA_OR_LIVE_ACTION_RE.test(titleNorm)) {
      bonus += 45;
    }
    if (/(?:^|[^a-zа-яё0-9])сериал(?=$|[^a-zа-яё0-9])/i.test(titleNorm)) {
      bonus += 10;
    }
  }

  const targetYear = extractSingleReleaseYear(releaseYear);
  if (targetYear) {
    const yearsInTitle = Array.from(titleNorm.matchAll(/\b((?:19|20)\d{2})\b/g)).map((m) => m[1]);
    if (yearsInTitle.includes(targetYear)) {
      bonus += 30;
    } else if (
      yearsInTitle.length > 0 &&
      !EXPLICIT_DORAMA_OR_LIVE_ACTION_RE.test(titleNorm)
    ) {
      // Unlabeled upload tagged with a different adaptation's year (e.g. 2017 anime vs 2019 dorama)
      bonus -= 40;
    }
  }

  return bonus;
}

function scoreDirectVideoRelevance(
  item: VideoSearchResult,
  tokenGroups: string[][],
  requestedSeason: number | null,
  contentType: MediaContentType,
  query: string,
  releaseYear?: string,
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

  let score = 50 + scoreFormatAndYearAlignment(item, contentType, query, releaseYear);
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
    // For Russian queries, prioritize Russian-titled / dubbed episodes ahead of ENGSUB / MULTISUB uploads
    if (/[а-яё]/i.test(query)) {
      const hasRussianTitle = /[а-яё]{3,}/i.test(titleNorm);
      const isEngSub = /\bengsub\b|english\s+subtitles/i.test(titleNorm);
      if (hasRussianTitle && !isEngSub) {
        score += 22;
      } else if (isEngSub) {
        score -= 10;
      }
    }
  }
  if (item.thumbnail) score += 5;

  return Math.max(1, score);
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
  extraTokenTitles?: string[];
  contentType: MediaContentType;
  scope: SearchScope;
  releaseYear?: string;
}): VideoSearchResult[] {
  const {
    kept,
    candidates,
    query,
    canonicalTitle,
    originalTitle,
    didYouMean,
    extraTokenTitles,
    contentType,
    scope,
    releaseYear,
  } = params;

  const tokenGroups: string[][] = [
    ...expandTitleVariantsForTokens(canonicalTitle),
    ...(originalTitle ? expandTitleVariantsForTokens(originalTitle) : []),
    ...(didYouMean ?? []).flatMap((t) => expandTitleVariantsForTokens(t)),
    ...(extraTokenTitles ?? []).flatMap((t) => expandTitleVariantsForTokens(t)),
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
            (item.hasEpisodes &&
            item.episodesAired &&
            item.episodesTotal &&
            item.episodesAired < item.episodesTotal
              ? `${platformLabel(item.platform)} · ${item.episodesAired} из ${item.episodesTotal} сер. (онгоинг)`
              : item.hasEpisodes && item.episodesCount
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
        .sort((a, b) => {
          const alignDiff =
            scoreFormatAndYearAlignment(b, contentType, query, releaseYear) -
            scoreFormatAndYearAlignment(a, contentType, query, releaseYear);
          if (alignDiff !== 0) return alignDiff;
          return (b.episodesCount ?? 0) - (a.episodesCount ?? 0);
        });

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
          score: scoreDirectVideoRelevance(c, tokenGroups, requestedSeason, contentType, query, releaseYear),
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
          score: scoreDirectVideoRelevance(c, tokenGroups, requestedSeason, contentType, query, releaseYear),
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
    const sortByFormatAlignment = (items: VideoSearchResult[]) =>
      [...items].sort(
        (a, b) =>
          scoreFormatAndYearAlignment(b, contentType, query, releaseYear) -
          scoreFormatAndYearAlignment(a, contentType, query, releaseYear),
      );
    const isPlaylistOrExtractor = (r: VideoSearchResult) =>
      (r.platform === 'rutube' && r.hasEpisodes && (r.episodesCount ?? 0) >= 2) ||
      (r.platform === 'web' && r.downloadableHint === 'extractor');
    const multiEpisodePlaylists = sortByFormatAlignment(cleaned.filter(isPlaylistOrExtractor));
    const directItems = cleaned.filter((r) => !isPlaylistOrExtractor(r));
    const allEpsVk = sortByFormatAlignment(
      directItems.filter((r) => r.platform === 'vk' && isAllEpisodesCollection(r)),
    );
    const allEpsOther = sortByFormatAlignment(
      directItems.filter((r) => r.platform !== 'vk' && isAllEpisodesCollection(r)),
    );
    const singleVk = sortByFormatAlignment(
      directItems.filter((r) => r.platform === 'vk' && !isAllEpisodesCollection(r)),
    );
    const singleOther = sortByFormatAlignment(
      directItems.filter((r) => r.platform !== 'vk' && !isAllEpisodesCollection(r)),
    );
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

/**
 * Detects whether the user's latest reply in «Диалог с GigaChat» explicitly selected a concrete title
 * (e.g. clicking/typing "Монолог фармацевта 3 сезон. Часть 1" after GigaChat offered it),
 * as opposed to asking an exploratory question ("а что уже вышло?") or narrowing a broad genre ("китайские дорамы про киберспорт").
 */
export function isDialogueTitleSelection(
  answer: string,
  shownTitles?: string[],
  question?: string,
): boolean {
  const trimmed = answer.trim();
  if (trimmed.length < 3 || trimmed.includes('?')) return false;

  // Reject exploratory questions, rejections, and generic genre/voiceover filters
  if (
    /(?:не\s+то|покажи|друг(?:ое|ой|ие)|что\s+(?:уже\s+)?вышл|какие|ещ[её]\s+вариант|список|подбери|посоветуй|похож|только\s+с\s+русск|китайские\s+дорам|корейские\s+дорам|японские\s+дорам|про\s+киберспорт|про\s+геймер|с\s+романтик|без\s+романтик)/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  const answerNorm = normalizeTitleKey(trimmed);
  if (answerNorm.length < 3) return false;

  // 1. Direct match against one of the titles GigaChat previously offered
  if (Array.isArray(shownTitles) && shownTitles.length > 0) {
    for (const rawTitle of shownTitles) {
      const titleNorm = normalizeTitleKey(rawTitle);
      if (titleNorm.length < 3) continue;
      if (
        answerNorm === titleNorm ||
        answerNorm.includes(titleNorm) ||
        titleNorm.includes(answerNorm)
      ) {
        return true;
      }
    }
  }

  // 2. User directly answered a "which title/season/part do you want to watch?" prompt with a concrete season/part pick
  if (
    question &&
    /(?:что\s+именно\s+вы\s+хотите|какой\s+вариант|какую\s+часть|какой\s+сезон|выберите)/i.test(
      question,
    ) &&
    /(?:\d+\s*сезон|часть\s*\d+|part\s*\d+|сезон\s*\d+)/i.test(answerNorm)
  ) {
    return true;
  }

  return false;
}

export interface GigaChatDeepSearchOptions {
  depth?: number;
  excludeUrls?: string[];
  clarifications?: SearchClarificationTurn[];
  selectedTitle?: SelectedTitlePick;
  onProgress?: (event: SearchProgressEvent) => void;
  deps?: {
    callChat?: typeof callGigaChatCompletion;
    collectCandidates?: typeof collectRawCandidatesForDeepSearch;
    discoverOpenWeb?: typeof searchOpenWebForMedia;
    reconEntity?: typeof researchEntityViaSearchEngine;
    enrichSuggestions?: typeof enrichTitleSuggestionsWithMedia;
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
 * Verifies up to 12 Rutube videos & playlists in parallel against Rutube's live play-options
 * endpoint and drops any paywalled (START / PREMIER / common_subscription) or copyright/VPN
 * geo-blocked (blocking_rule) items before returning results to the user.
 */
export async function filterPlayableRutubeResults(
  results: VideoSearchResult[],
): Promise<VideoSearchResult[]> {
  if (results.length === 0) return results;

  const rutubeIndices: number[] = [];
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].platform === 'rutube') {
      rutubeIndices.push(i);
    }
  }
  if (rutubeIndices.length === 0) return results;

  const dropSet = new Set<number>();
  const toProbe: Array<{ idx: number; item: VideoSearchResult }> = [];

  for (const idx of rutubeIndices) {
    const item = results[idx];
    if (isRutubePaywallChannel(item.channel)) {
      dropSet.add(idx);
      continue;
    }
    if (toProbe.length < 12) {
      toProbe.push({ idx, item });
    }
  }

  if (toProbe.length > 0) {
    await Promise.all(
      toProbe.map(async ({ idx, item }) => {
        try {
          const playlistId = extractRutubePlaylistId(item.url);
          if (playlistId) {
            const ok = await checkRutubePlaylistPlayable(playlistId);
            if (!ok) dropSet.add(idx);
            return;
          }
          const videoId = extractRutubeId(item.url);
          if (videoId) {
            const ok = await checkRutubeVideoPlayable(videoId);
            if (!ok) dropSet.add(idx);
          }
        } catch {
          // On transient probe errors, keep the item rather than dropping everything
        }
      }),
    );
  }

  if (dropSet.size === 0) return results;
  return results.filter((_, idx) => !dropSet.has(idx));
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
  const enrichSuggestions =
    options.deps?.enrichSuggestions ??
    (isMockedRun
      ? async (cards: TitleSuggestionCard[]): Promise<TitleSuggestionCard[]> => cards
      : enrichTitleSuggestionsWithMedia);
  const emit = options.onProgress ?? (() => {});

  const depth = Math.max(1, Math.min(5, options.depth ?? 1));
  const clarifications = (options.clarifications ?? []).filter(
    (c) => c.answer.trim().length > 0,
  );
  const selectedTitle = options.selectedTitle?.title?.trim()
    ? options.selectedTitle
    : undefined;
  const isExactSelectedTitle = Boolean(selectedTitle);
  const clarifiedQueryContext = buildClarifiedQueryContext(query, clarifications);
  const isInitialBroadQuery = !isExactSelectedTitle && isBroadOrAmbiguousQuery(query);

  const excludeSet = new Set<string>(
    (options.excludeUrls ?? []).map((u) => normalizeUrlKey(u)),
  );

  const totalSteps = 5;
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;
  let totalTokensSum = 0;
  let usedModel = getGigaChatModelChain()[0];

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
        : isExactSelectedTitle
          ? `Уточняем альтернативные названия для «${selectedTitle!.title}»`
          : clarifications.length > 0
            ? 'Учитываем историю диалога и проверяем тайтлы в сети'
            : 'Разведка в поисковике: определяем что это за тайтл',
    detail: isExactSelectedTitle
      ? `Ищем официальные и альтернативные названия «${selectedTitle!.title}», чтобы найти максимум серий…`
      : `Проверяем «${clarifiedQueryContext}» по Википедии и Кинопоиску, чтобы точно узнать — это сериал, дорама, фильм или аниме…`,
  });

  const latestTurn =
    clarifications.length > 0 ? clarifications[clarifications.length - 1] : undefined;
  const latestClarificationAnswer = latestTurn ? latestTurn.answer.trim() : '';
  const isDialogueTitleChoice = Boolean(
    !isExactSelectedTitle &&
      latestTurn &&
      isDialogueTitleSelection(latestClarificationAnswer, latestTurn.shownTitles, latestTurn.question),
  );
  const isLockedTitleChoice = isExactSelectedTitle || isDialogueTitleChoice;
  const lockedTitleLabel = isExactSelectedTitle
    ? selectedTitle!.title
    : isDialogueTitleChoice
      ? latestClarificationAnswer
      : '';

  const reconQuery = isExactSelectedTitle
    ? selectedTitle!.title
    : isDialogueTitleChoice
      ? latestClarificationAnswer
      : deriveEffectiveClarifiedReconQuery(query, clarifications);

  const reconOptions = isExactSelectedTitle
    ? {
        expectedContentType: selectedTitle!.contentType,
        originalTitle: selectedTitle!.originalTitle,
        year: selectedTitle!.year,
      }
    : undefined;

  const recon = await reconEntity(reconQuery, reconOptions).catch(
    (): EntityReconResult => ({ facts: [] }),
  );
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

  // Build verified context dossier from the selected discovery/suggestion card so Stage 1 & Stage 3
  // always know the exact plot, format, year, country, and original title (never confusing e.g. Pixar's «Вперёд» 2020 with anime!).
  const selectedTitleContextLines = isExactSelectedTitle
    ? [
        `Выбранный тайтл: «${selectedTitle!.title}»${selectedTitle!.originalTitle ? ` / ${selectedTitle!.originalTitle}` : ''}`,
        selectedTitle!.contentType
          ? `Точный формат: ${mediaTypeLabel(selectedTitle!.contentType)} (${selectedTitle!.contentType})`
          : '',
        selectedTitle!.year ? `Год выхода: ${selectedTitle!.year}` : '',
        selectedTitle!.country ? `Страна: ${selectedTitle!.country}` : '',
        selectedTitle!.episodesInfo ? `Хронометраж / серии: ${selectedTitle!.episodesInfo}` : '',
        selectedTitle!.description
          ? `Описание сюжета: ${sanitizeLineText(selectedTitle!.description, 320)}`
          : '',
        selectedTitle!.matchReason
          ? `Контекст выбора: ${sanitizeLineText(selectedTitle!.matchReason, 150)}`
          : '',
      ].filter(Boolean)
    : [];
  const selectedTitleContextBlock =
    selectedTitleContextLines.length > 0 ? selectedTitleContextLines.join('\n') : '';

  const isSelectedNonAnime = Boolean(
    isExactSelectedTitle &&
      selectedTitle?.contentType &&
      selectedTitle.contentType !== 'anime',
  );
  const isSelectedWesternCartoon = Boolean(
    selectedTitle?.contentType === 'cartoon' &&
      selectedTitle.country &&
      !/(?:япони|китай|коре|japan|china|korea)/i.test(selectedTitle.country),
  );
  const isSelectedCartoonFeatureFilm = Boolean(
    selectedTitle?.contentType === 'cartoon' &&
      (!selectedTitle.episodesInfo ||
        /полнометраж|мин\b|фильм/i.test(selectedTitle.episodesInfo) ||
        !/(?:сери[йяи]|сезон)/i.test(selectedTitle.episodesInfo)),
  );

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 0 Recon (${clarifiedQueryContext}): typeHint=${recon.inferredTypeHint ?? 'none'}, facts=${recon.facts.length}, dossier=${reconDossier ? reconDossier.slice(0, 120) : 'none'}`,
    );
  }

  // --- STEP 2 (STAGE 1): GigaChat Grounded Analysis & Deep Search Strategy ---
  emit({
    stage: 'analyzing',
    step: 2,
    totalSteps,
    title: recon.inferredTypeHint
      ? `Справка найдена: ${mediaTypeLabel(recon.inferredTypeHint)} · GigaChat подбирает варианты`
      : depth > 1
        ? `Раунд ${depth}: GigaChat планирует углублённый поиск`
        : 'GigaChat анализирует запрос и подбирает варианты',
    detail: isInitialBroadQuery
      ? 'Подбираем реальные тайтлы с описаниями, уточняющий вопрос и широкие запросы к площадкам…'
      : reconDossier
        ? `Изучили досье: ${reconDossier.slice(0, 140)}… Формируем варианты, описание и запросы к площадкам.`
        : recon.facts.length > 0
          ? `Получено ${recon.facts.length} фактов из поисковика — определяем точные названия и запросы…`
          : 'Определяем точный тип контента, официальное название, варианты и запросы к видеоплощадкам…',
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
            : 'любой контент (сериал, дорама, фильм, мультфильм, аниме, обычное видео или клип)';

  const depthInstruction =
    depth > 1
      ? `ЭТО УГЛУБЛЁННЫЙ РАУНД №${depth}: пользователь нажал «Искать дальше», потому что предыдущие результаты его не устроили (уже показано ${excludeSet.size} ссылок). Придумай ДРУГИЕ поисковые запросы: конкретные озвучки (LostFilm, Кубик в Кубе, SoftBox, AniLibria), плейлисты Rutube, оригинальное название.`
      : '';

  const clarificationsBlock =
    clarifications.length > 0
      ? [
          'История диалога и уточнений пользователя (ВЫСШИЙ ПРИОРИТЕТ — строго следуй последнему уточнению):',
          ...clarifications.map((turn, idx) => {
            const shown =
              turn.shownTitles && turn.shownTitles.length > 0
                ? `\n   Показанные ранее тайтлы: ${turn.shownTitles.slice(0, 5).join(', ')}`
                : '';
            return `${idx + 1}. Вопрос GigaChat: ${turn.question}${shown}\n   Ответ пользователя: ${turn.answer}`;
          }),
        ].join('\n')
      : '';

  const todayIso = new Date().toISOString().slice(0, 10);
  const allowReconAnimeHint = !isSelectedNonAnime;
  const effectiveReconTypeHint =
    !allowReconAnimeHint && recon.inferredTypeHint === 'anime'
      ? undefined
      : recon.inferredTypeHint;
  const effectiveReconReleaseHint =
    !allowReconAnimeHint && recon.releaseHint?.sourceLabel === 'Shikimori'
      ? undefined
      : recon.releaseHint;
  const latestReconBlock = [
    `Текущая дата: ${todayIso}`,
    selectedTitleContextBlock
      ? `\nПРОВЕРЕННЫЙ КОНТЕКСТ ВЫБРАННОГО ПОЛЬЗОВАТЕЛЕМ ПРОИЗВЕДЕНИЯ (ВЫСШИЙ ПРИОРИТЕТ):\n${selectedTitleContextBlock}`
      : '',
    recon.resolvedTitles && recon.resolvedTitles.length > 0 && allowReconAnimeHint
      ? `Вероятные официальные названия из интернета: ${recon.resolvedTitles.slice(0, 5).join(', ')}`
      : '',
    effectiveReconTypeHint
      ? `Предварительный сигнал поисковика по энциклопедиям: ${mediaTypeLabel(effectiveReconTypeHint)} (${effectiveReconTypeHint})`
      : '',
    effectiveReconReleaseHint?.note
      ? `Статус выхода по данным ${effectiveReconReleaseHint.sourceLabel || 'баз данных'}: ${effectiveReconReleaseHint.note}`
      : '',
    reconDossier
      ? `\nДосье из Википедии (точная справка о произведении):\n${reconDossier}`
      : '',
    reconFactsBlock
      ? `\nФакты из поисковика (Википедия / Кинопоиск / базы кино):\n${reconFactsBlock}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const stage1DialogueMessages = buildGigaChatDialogueMessages({
    query,
    scopeHint,
    clarifications,
    latestReconBlock,
  });

  const intentRes = await callChat({
    temperature: depth > 1 ? 0.25 : 0.15,
    maxTokens: 2000,
    timeoutMs: 42_000,
    messages: [
      {
        role: 'system',
        content: [
          'Ты старший редактор-исследователь по кино, сериалам, дорамам (Корея/Китай/Япония), аниме, мультфильмам и онлайн-видео (уровень Кинопоиска, IMDb, MyDramaList и Shikimori).',
          'Приложение «Кадр» ищет видео и плейлисты БЕЗ РЕКЛАМЫ (VK Видео, Rutube и плейлисты Rutube, AniLibria, AnimeVost, YummyAnime, Anime365, AnimeGO и др.), а ПЕРЕД видео показывает пользователю карточки реальных вариантов с описанием и кадрами, плюс ведёт полноценный многошаговый диалог с уточнениями.',
          'КАЧЕСТВО, ТОЧНОСТЬ И ПОНИМАНИЕ КОНТЕКСТА ДИАЛОГА ВАЖНЕЕ СКОРОСТИ.',
          '',
          'Верни СТРОГО валидный JSON без пояснений, комментариев и markdown (НИКОГДА не используй двойные кавычки " внутри строковых значений — используй только «ёлочки»):',
          '{',
          '  "contentType": "series",',
          '  "isBroadQuery": true,',
          '  "canonicalTitle": "точное официальное русское название главного РЕАЛЬНОГО произведения (для широкого запроса — самый популярный подходящий тайтл)",',
          '  "originalTitle": "оригинальное (английское/китайское/корейское/японское) название если есть, иначе пустая строка",',
          '  "releaseYear": "год или годы выхода, например 2019 или 2008-2015",',
          '  "seasonsInfo": "кратко сезоны/серии, например 40 серий или 3 сезона",',
          '  "releaseStatus": "released | ongoing | not_released | unknown (для широкого тематического запроса ставь пустую строку)",',
          '  "releaseStatusNote": "1 короткое точное предложение на русском о статусе выхода КОНКРЕТНОГО тайтла/сезона на текущую дату (вышел полностью / выходит сейчас, доступно N из M серий / ещё не вышел, дата релиза такая-то / дата выхода пока неизвестна). Опирайся СТРОГО на факты из разведки (Shikimori/Википедия/Кинопоиск) и НЕ выдумывай даты!",',
          '  "didYouMean": ["2-5 РЕАЛЬНЫХ названий произведений на русском при опечатке, неоднозначности или широком запросе; НИКОГДА не пиши Википедия/Кинопоиск и НИКОГДА не вставляй имена актёров, режиссёров или персонажей"],',
          '  "titleSuggestions": [',
          '    {',
          '      "title": "точное русское название реального фильма/сериала/дорамы/аниме",',
          '      "originalTitle": "оригинальное название (латиницей/английское)",',
          '      "contentType": "series",',
          '      "year": "2019",',
          '      "country": "Китай",',
          '      "episodesInfo": "40 серий",',
          '      "description": "живое понятное описание сюжета на русском (2 коротких предложения, до 180 символов, без двойных кавычек)",',
          '      "matchReason": "почему подходит под запрос (5-8 слов)",',
          '      "searchQuery": "чистый поисковый запрос без лишнего года для кнопки Найти видео и серии (например Аватар короля дорама)"',
          '    }',
          '  ],',
          '  "clarification": {',
          '    "question": "короткий умный уточняющий вопрос пользователю на русском (или null, если запрос уже предельно точный и однозначный)",',
          '    "options": [',
          '      {"label": "короткий вариант (2-5 слов)", "answer": "полный ответ для уточнения поиска", "hint": "пояснение 3-6 слов"}',
          '    ]',
          '  },',
          '  "searchQueries": ["до 6 чистых запросов БЕЗ лишнего года для поиска на VK Видео, Rutube и аниме-площадках"],',
          '  "webQueries": ["до 4 точных запросов для поиска плейлистов Rutube и прямых встроенных плееров"],',
          '  "mustHave": "ключевые признаки нужного произведения/жанра",',
          '  "exclude": "какие чужие произведения, подборки топ-10, стримы, обзоры и трейлеры нужно отсеивать"',
          '}',
          '',
          'Допустимые значения "contentType": "series", "movie", "anime", "cartoon", "video", "music".',
          'Допустимые значения "isBroadQuery": true или false.',
          'Допустимые значения "releaseStatus": "released" (вышел полностью), "ongoing" (выходит, вышли не все серии), "not_released" (ещё не вышел / анонс), "unknown" (неизвестно, когда выйдет или не анонсирован).',
          '',
          'ЖЕЛЕЗНЫЕ ПРАВИЛА:',
          '1. ШИРОКИЕ И ТЕМАТИЧЕСКИЕ ЗАПРОСЫ («дорама про геймеров», «аниме про повара», «фильм про космос», «комедия на вечер»):',
          '   - ВСЕГДА ставь "isBroadQuery": true (пока пользователь не выбрал один конкретный тайтл).',
          '   - СТРОГО ЗАПРЕЩЕНО ВЫДУМЫВАТЬ несуществующие названия или приписывать реальным сериалам выдуманный сюжет! (Например, «Лунные влюблённые / Moon Lovers» — это историческая мелодрама, а НЕ дорама про геймеров; НИКОГДА не выдумывай несуществующие дорамы вроде «Рукопожатие»!). Возвращай ТОЛЬКО реально вышедшие известные произведения с точным сюжетом (например для «дорама про геймеров»: «Влюбиться в твою улыбку» (2021), «Аватар короля» (2019), «Лёгкая улыбка покоряет мир» (2016), «Вперёд, кальмар!» (2019), «Перекрёстный огонь» (2020), «Воспоминания об Альгамбре» (2018)).',
          '   - ВСЕГДА верни 4–5 лучших РЕАЛЬНЫХ тайтлов в "titleSuggestions" и для КАЖДОГО укажи его НАСТОЯЩИЙ "contentType" (аниме вроде «Нет игры — нет жизни» — это "anime", а НЕ "series"!).',
          '   - ВСЕГДА задай полезный "clarification" с 3–4 вариантами (например: киберспорт + романтика / чистый киберспорт без романтики / Китай / Южная Корея).',
          '   - В "searchQueries" верни 5–6 РАЗНЫХ запросов по этим реальным названиям.',
          '2. НЕ ВЫБРАСЫВАЙ ВАЖНЫЕ СЛОВА ИЗ НАЗВАНИЯ! Если пользователь написал «Аватар король» — это «Аватар короля» (Quan Zhi Gao Shou), НИКОГДА не превращай это в фильм «Аватар»!',
          '3. НЕСКОЛЬКО ЭКРАНИЗАЦИЙ / НЕОДНОЗНАЧНЫЕ НАЗВАНИЯ (например «Аватар короля» — есть и китайская дорама 2019 года, и аниме/дунхуа 2017–2024; «Шерлок» — BBC 2010, советский):',
          '   - Верни в "titleSuggestions" 2–4 реальных варианта (дораму с "contentType":"series" и аниме с "contentType":"anime" отдельно!).',
          '   - Задай короткий уточняющий вопрос в "clarification".',
          isLockedTitleChoice
            ? [
                `РЕЖИМ ТОЧНОГО ВЫБОРА ТАЙТЛА (ВЫСШИЙ ПРИОРИТЕТ): пользователь УЖЕ выбрал конкретное произведение «${lockedTitleLabel}»${selectedTitle?.originalTitle ? ` (${selectedTitle.originalTitle})` : ''}${selectedTitle?.year ? `, ${selectedTitle.year}` : ''}${selectedTitle?.country ? `, ${selectedTitle.country}` : ''}${selectedTitle?.contentType ? `, формат: ${mediaTypeLabel(selectedTitle.contentType)} (${selectedTitle.contentType})` : ''}${selectedTitle?.episodesInfo ? `, ${selectedTitle.episodesInfo}` : ''}.`,
                selectedTitle?.description
                  ? `   - Сюжет выбранного тайтла: ${sanitizeLineText(selectedTitle.description, 260)}.`
                  : '',
                '   - СТРОГО сохраняй указанный формат "contentType" и НИКОГДА не подменяй это произведение другим созвучным тайтлом (например, мультфильм Pixar «Вперёд» 2020 НЕЛЬЗЯ подменять аниме со словом «Вперёд»!).',
                '   - НЕ предлагай другие похожие произведения и НЕ задавай уточняющий вопрос!',
                '   - ОБЯЗАТЕЛЬНО верни "isBroadQuery": false, "titleSuggestions": [], "didYouMean": [], "clarification": null.',
                '   - В "canonicalTitle" укажи точное официальное русское название именно этого произведения, в "originalTitle" — точное оригинальное/английское название.',
                isSelectedCartoonFeatureFilm || selectedTitle?.contentType === 'movie'
                  ? '   - Это ПОЛНОМЕТРАЖНОЕ произведение: сосредоточь ВСЕ "searchQueries" и "webQueries" на поиске полного фильма/мультфильма (с указанием слова мультфильм/фильм, года выхода и оригинального названия), а НЕ на запросах «все серии» или «1 серия».'
                  : '   - Сосредоточь ВСЕ 6 "searchQueries" и 4 "webQueries" исключительно на поиске серий, полных сезонов и плейлистов именно ЭТОГО произведения (русское название, короткое подназвание, «все серии», «1 серия», оригинальное английское название).',
              ]
                .filter(Boolean)
                .join('\n')
            : '4. ДАЖЕ ДЛЯ КОНКРЕТНОГО НАЗВАНИЯ верни 1–3 карточки в "titleSuggestions" (само произведение + если есть альтернативная экранизация или близкий сиквел), чтобы пользователь увидел краткое описание и кадры ПЕРЕД видео.',
          '5. ТОЧНАЯ КЛАССИФИКАЦИЯ ФОРМАТА:',
          '   - ДОРАМА / ЛАКОРН / K-DRAMA / C-DRAMA с живыми актёрами — ВСЕГДА "contentType": "series" (НИКОГДА не "movie"!).',
          '   - АНИМЕ / ДУНХУА / экранизации манги, манхвы и ранобэ («Соло левелинг» = «Поднятие уровня в одиночку» / «Solo Leveling», «Монолог фармацевта», «Нет игры — нет жизни», «Магическая битва», «Атака титанов» и т.д.) — ВСЕГДА "contentType": "anime" (НИКОГДА не "series"!). Если пользователь написал транслитом «Соло левелинг 2 сезон», обязательно укажи canonicalTitle «Поднятие уровня в одиночку», originalTitle «Solo Leveling», и включи в searchQueries и «Поднятие уровня в одиночку 2 сезон», и «Solo Leveling 2 сезон», и «Соло левелинг 2 сезон»!',
          '6. СТАТУС ВЫХОДА: для конкретного тайтла или сезона ОБЯЗАТЕЛЬНО оцени по данным разведки (Shikimori / Википедия / Кинопоиск) и текущей дате, вышел ли он полностью ("released"), выходит прямо сейчас не полностью ("ongoing"), ещё не вышел ("not_released") или дата выхода неизвестна ("unknown"). НИКОГДА не придумывай дату премьеры, если её нет в разведке — честно ставь "unknown" и пиши, что точная дата выхода пока неизвестна.',
          '7. ЗАПРЕЩЕНО писать в "canonicalTitle", "didYouMean" и "titleSuggestions" названия сайтов, общие слова («Википедия», «Кинопоиск», «Геймеры», «Киберспорт», «Дорама»), ИМЕНА АКТЁРОВ ИЛИ ПЕРСОНАЖЕЙ, а также пояснения в скобках вроде «Шерлок (современный)».',
          '8. Для сериалов/дорам/аниме/мультсериалов включай в "searchQueries" чистые запросы БЕЗ года (русское название, короткое подназвание если есть двоеточие, «все серии», «1 серия», оригинальное название), а в "webQueries" — «rutube плейлист все серии».',
          '9. ПАМЯТЬ ДИАЛОГА И ВЫСШИЙ ПРИОРИТЕТ УТОЧНЕНИЙ! Тебе передана реальная история переписки. ПОСЛЕДНЕЕ сообщение пользователя имеет ВЫСШИЙ приоритет: оно может сузить подборку, переключить формат (с дорамы на аниме или фильм), назвать детали или отвергнуть уже показанные варианты («не то», «другое»).',
          '10. ФОРМАТ JSON: строго валидный JSON, НИКАКИХ прямых кавычек " внутри строк (только «ёлочки»)!',
          depthInstruction,
        ]
          .filter(Boolean)
          .join('\n'),
      },
      ...stage1DialogueMessages,
    ],
  });
  accumulateUsage(intentRes);

  if (!isMockedRun && !extractJsonObject(intentRes.content)) {
    console.warn(
      `[GigaChat Deep Search] Stage 1 JSON parse failed (len=${intentRes.content.length}): ${intentRes.content.slice(0, 320)}`,
    );
  }

  const intent = parseGigaChatIntent(intentRes.content, query, scope);

  // Hard enforcement for exact title picks (either clicking "Найти видео и серии" on a TitleSuggestionCard
  // OR explicitly picking one of the offered titles in the GigaChat dialogue):
  // never re-show similar title cards or redundant "что именно вы хотите посмотреть?" questions!
  if (isLockedTitleChoice) {
    intent.isBroadQuery = false;
    intent.titleSuggestions = [];
    intent.clarification = undefined;
    intent.didYouMean = [];
    if (selectedTitle) {
      if (selectedTitle.contentType && !detectExplicitContentTypeOverride(latestClarificationAnswer)) {
        intent.contentType = selectedTitle.contentType;
      }
      if (!intent.originalTitle && selectedTitle.originalTitle) {
        intent.originalTitle = sanitizeCanonicalTitle(selectedTitle.originalTitle);
      }
      if (!intent.releaseYear && selectedTitle.year) {
        intent.releaseYear = selectedTitle.year;
      }
      // Never let a short/common selected title (e.g. «Вперёд») get overwritten by an unrelated title
      if (
        selectedTitle.title &&
        normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(selectedTitle.title) &&
        !normalizeTitleKey(intent.canonicalTitle).includes(normalizeTitleKey(selectedTitle.title))
      ) {
        intent.canonicalTitle = sanitizeCanonicalTitle(selectedTitle.title);
      }
    }
  }

  // Anime Recon Safeguard: if live Shikimori/Wikipedia recon confirmed this work is an ANIME
  // (e.g. "Соло левелинг 2 сезон" -> "Поднятие уровня в одиночку") and the user did NOT ask for
  // a live-action dorama/movie/series/cartoon (nor selected a non-anime title card), prevent
  // GigaChat from misclassifying it as "series" (which blocks anime platforms!).
  const userAskedNonAnime =
    /(?:дорам|dorama|kdrama|cdrama|лакорн|с\s+живыми\s+акт|игровой\s+сериал|фильм\s+с\s+акт|мультфильм|мультсериал|мультик|pixar|disney|dreamworks)/i.test(
      `${query} ${latestClarificationAnswer}`,
    ) ||
    isSelectedNonAnime;
  if (
    !userAskedNonAnime &&
    !isExactSelectedTitle &&
    recon.inferredTypeHint === 'anime' &&
    intent.contentType !== 'anime' &&
    scope !== 'movies' &&
    !detectExplicitContentTypeOverride(latestClarificationAnswer)
  ) {
    intent.contentType = 'anime';
    if (
      recon.resolvedTitles?.[0] &&
      normalizeTitleKey(intent.canonicalTitle) === normalizeTitleKey(query)
    ) {
      intent.canonicalTitle = recon.resolvedTitles[0];
    }
  }

  // Stage 1B recovery: on broad/thematic live queries, if Stage 1 returned 0 titleSuggestions
  // or missed clarification (e.g. malformed/compact LLM output), run one fast focused call
  // dedicated strictly to visual pick cards + clarifying question + concrete title searchQueries.
  if (
    !isMockedRun &&
    !isLockedTitleChoice &&
    intent.isBroadQuery &&
    (intent.titleSuggestions.length === 0 || !intent.clarification)
  ) {
    try {
      const recoveryDialogueMessages = buildGigaChatDialogueMessages({
        query,
        scopeHint,
        clarifications,
        latestReconBlock: `Категория: ${mediaTypeLabel(intent.contentType)}`,
      });
      const recoveryRes = await callChat({
        temperature: 0.15,
        maxTokens: 1100,
        timeoutMs: 28_000,
        messages: [
          {
            role: 'system',
            content: [
              'Ты эксперт по кино, сериалам, дорамам и аниме (уровень Кинопоиска и MyDramaList).',
              'СТРОГО ЗАПРЕЩЕНО выдумывать несуществующие названия! Указывай ТОЛЬКО реально существующие известные произведения с реальными названиями и годами.',
              'Верни СТРОГО валидный JSON без пояснений и без двойных кавычек внутри текстов (используй «ёлочки»):',
              '{',
              '  "titleSuggestions": [',
              '    {"title": "точное русское название реального тайтла", "originalTitle": "оригинальное название", "contentType": "series", "year": "2021", "country": "Китай", "episodesInfo": "31 серия", "description": "короткое описание 1-2 предложения", "matchReason": "почему подходит", "searchQuery": "название дорама все серии"}',
              '  ],',
              '  "clarification": {',
              '    "question": "короткий уточняющий вопрос пользователю",',
              '    "options": [',
              '      {"label": "короткий вариант", "answer": "полный ответ для уточнения", "hint": "пояснение"}',
              '    ]',
              '  }',
              '}',
              'ОБЯЗАТЕЛЬНО верни 4 реальных популярных тайтла в titleSuggestions и 3-4 варианта в clarification.options.',
            ].join('\n'),
          },
          ...recoveryDialogueMessages,
        ],
      });
      accumulateUsage(recoveryRes);
      const recObj = extractJsonObject(recoveryRes.content);
      if (recObj) {
        const recoveredSuggestions = parseGigaChatTitleSuggestions(
          recObj.titleSuggestions ?? recObj.recommendations ?? recObj.variants,
          intent.contentType,
        );
        if (intent.titleSuggestions.length === 0 && recoveredSuggestions.length > 0) {
          intent.titleSuggestions = recoveredSuggestions;
          if (normalizeTitleKey(intent.canonicalTitle) === normalizeTitleKey(query)) {
            intent.canonicalTitle = recoveredSuggestions[0].title;
            intent.originalTitle = recoveredSuggestions[0].originalTitle;
          }
          const recQueries = recoveredSuggestions.map((s) => s.searchQuery || s.title);
          intent.searchQueries = Array.from(
            new Set([...recQueries, ...intent.searchQueries]),
          ).slice(0, 6);
          intent.webQueries = Array.from(
            new Set([
              ...recoveredSuggestions.slice(0, 3).map((s) => `${s.title} rutube плейлист все серии`),
              ...intent.webQueries,
            ]),
          ).slice(0, 4);
        }
        const recoveredClarification = parseGigaChatClarification(
          recObj.clarification ?? recObj.clarifyingQuestion,
        );
        if (!intent.clarification && recoveredClarification) {
          intent.clarification = recoveredClarification;
        }
      }
    } catch (recErr) {
      console.warn('[GigaChat Deep Search] Stage 1B recovery failed:', recErr);
    }
  }

  // Safeguard 1: Never allow GigaChat to drop distinguishing words or hijack a concrete multi-word query
  // into a different franchise (e.g. "Аватар короля" must NOT collapse to "Аватар" OR become "Аватар: Легенда об Аанге"!),
  // while preserving valid mixed-up title corrections (e.g. "глубоководный рубеж" -> "Глубоководный горизонт")
  // AND NEVER reverting when the user has explicitly provided clarifications!
  if (clarifications.length === 0 && !intent.isBroadQuery && !isFreeFormDescriptiveQuery(query)) {
    const queryTokens = extractTitleTokens(query);
    const confirmedReconTexts: string[] = [
      ...(recon.resolvedTitles ?? []),
      ...(recon.dossierSummary ? [recon.dossierSummary] : []),
      ...recon.facts.map((f) => `${f.title} ${f.snippet ?? ''}`),
    ];

    if (isFranchiseHijackOfQuery(query, intent.canonicalTitle, confirmedReconTexts)) {
      const poolCandidates: string[] = [
        ...(recon.resolvedTitles ?? []),
        ...intent.titleSuggestions.map((s) => s.title),
        ...intent.didYouMean,
      ].filter((c) => !isGenericEncyclopediaTitle(c));

      const fullMatch = poolCandidates.find((cand) => {
        const candNorm = normalizeTitleKey(cand);
        return queryTokens.every((tok) => tokenMatchesText(tok, candNorm));
      });

      const previousCanonical = intent.canonicalTitle;
      const prevCanonicalNorm = normalizeTitleKey(previousCanonical);
      intent.canonicalTitle = fullMatch ? sanitizeCanonicalTitle(fullMatch) : query.trim();

      if (normalizeTitleKey(intent.canonicalTitle) !== prevCanonicalNorm) {
        // Restore matching originalTitle from titleSuggestions or Latin Wikipedia title (e.g. "The King’s Avatar"),
        // clearing stale hijacked originalTitle (e.g. "Avatar" / "Avatar: The Last Airbender")
        const matchingSug = intent.titleSuggestions.find((s) =>
          queryTokens.every((tok) => tokenMatchesText(tok, normalizeTitleKey(s.title))),
        );
        const reconLatinTitle = (recon.resolvedTitles ?? []).find(
          (t) => /[a-z]{3,}/i.test(t) && !/[а-яё]/i.test(t) && !/avatar:\s*the\s+last/i.test(t),
        );
        intent.originalTitle = matchingSug?.originalTitle || reconLatinTitle || '';

        // Strip hijacked titleSuggestions that belong to the wrong franchise
        const matchingSuggestions = intent.titleSuggestions.filter((s) =>
          queryTokens.every((tok) => tokenMatchesText(tok, normalizeTitleKey(s.title))),
        );
        if (matchingSuggestions.length !== intent.titleSuggestions.length) {
          intent.titleSuggestions = matchingSuggestions;
        }

        // Strip hijacked title from didYouMean & searchQueries so unrelated hits never leak into tokenGroups
        intent.didYouMean = intent.didYouMean.filter(
          (d) =>
            normalizeTitleKey(d) !== prevCanonicalNorm &&
            !isFranchiseHijackOfQuery(query, d, confirmedReconTexts),
        );
        if (
          !intent.didYouMean.some(
            (d) => normalizeTitleKey(d) === normalizeTitleKey(intent.canonicalTitle),
          )
        ) {
          intent.didYouMean.unshift(intent.canonicalTitle);
        }

        const filteredQueries = intent.searchQueries.filter((q) => {
          const qNorm = normalizeTitleKey(q);
          return queryTokens.every((tok) => tokenMatchesText(tok, qNorm));
        });
        intent.searchQueries = Array.from(
          new Set([
            intent.canonicalTitle,
            `${intent.canonicalTitle} все серии`,
            ...(intent.originalTitle ? [intent.originalTitle] : []),
            ...filteredQueries,
          ]),
        ).slice(0, 6);
        intent.webQueries = Array.from(
          new Set([
            `${intent.canonicalTitle} rutube плейлист все серии`,
            `${intent.canonicalTitle} смотреть онлайн все серии`,
          ]),
        );
      }
    }
  }

  // Safeguard 2: For free-form single-work descriptions (not broad multi-title lists or exact card picks),
  // prevent descriptive filler from remaining as canonicalTitle when web recon found a real title.
  if (
    !isExactSelectedTitle &&
    !intent.isBroadQuery &&
    recon.resolvedTitles &&
    recon.resolvedTitles.length > 0 &&
    isFreeFormDescriptiveQuery(query)
  ) {
    const cleanReconTitles = recon.resolvedTitles
      .map((t) => sanitizeCanonicalTitle(t))
      .filter((t) => t.length >= 2 && !isGenericEncyclopediaTitle(t));

    if (
      cleanReconTitles.length > 0 &&
      (isFreeFormDescriptiveQuery(intent.canonicalTitle) ||
        normalizeTitleKey(intent.canonicalTitle) === normalizeTitleKey(query))
    ) {
      const resolvedPrimary = cleanReconTitles[0];
      intent.canonicalTitle = resolvedPrimary;
      if (
        !intent.searchQueries.some(
          (q) => normalizeTitleKey(q) === normalizeTitleKey(resolvedPrimary),
        )
      ) {
        intent.searchQueries = [resolvedPrimary, ...intent.searchQueries].slice(0, 6);
      }
    }
    for (const cleanCand of cleanReconTitles.slice(0, 3)) {
      if (
        normalizeTitleKey(cleanCand) !== normalizeTitleKey(query) &&
        !intent.didYouMean.some((d) => normalizeTitleKey(d) === normalizeTitleKey(cleanCand))
      ) {
        intent.didYouMean.push(cleanCand);
      }
    }
    intent.didYouMean = intent.didYouMean.slice(0, 5);
  }

  // Safeguard 3: Content-type grounding — respect an explicit format pivot in the latest clarification
  // (e.g. "нет, хочу аниме" overrides an initial "дорама" query), and never misclassify doramas as "movie"!
  const explicitClarificationType = latestClarificationAnswer
    ? detectExplicitContentTypeOverride(latestClarificationAnswer)
    : undefined;

  if (explicitClarificationType) {
    intent.contentType = explicitClarificationType;
  } else if (isExactSelectedTitle && selectedTitle?.contentType) {
    intent.contentType = selectedTitle.contentType;
  } else if (/(?:дорам[аыуе]?|лакорн|kdrama|cdrama|dorama)/i.test(clarifiedQueryContext)) {
    intent.contentType = 'series';
  } else if (
    effectiveReconTypeHint &&
    scope !== 'movies' &&
    scope !== 'anime' &&
    !/(?:^|[^a-zа-я0-9])фильм(?=$|[^a-zа-я0-9])/i.test(query)
  ) {
    if (
      (effectiveReconTypeHint === 'series' || effectiveReconTypeHint === 'anime') &&
      intent.contentType === 'movie'
    ) {
      intent.contentType = effectiveReconTypeHint;
    }
  }

  const isFeatureCartoon = Boolean(
    intent.contentType === 'cartoon' &&
      (isSelectedCartoonFeatureFilm ||
        (!/(?:мультсериал|сериал|сезон|\d+\s*сери)/i.test(
          `${query} ${intent.seasonsInfo ?? ''} ${selectedTitle?.episodesInfo ?? ''}`,
        ) &&
          /(?:полнометраж|мультфильм|pixar|disney|dreamworks)/i.test(
            `${query} ${selectedTitle?.description ?? ''} ${selectedTitle?.episodesInfo ?? ''} ${reconDossier ?? ''}`,
          ))),
  );

  // Safeguard 4: Guarantee rich, clean query coverage (up to 6 queries)
  // - For feature cartoons & movies with a selected title: include disambiguating format/year/originalTitle queries
  //   (e.g. «Вперёд мультфильм 2020», «Вперёд Onward», «Onward 2020») instead of «все серии»!
  // - For episodic series/anime/cartoon series: include clean year-free & colon-split episode/playlist queries.
  if (!intent.isBroadQuery && (isFeatureCartoon || (isExactSelectedTitle && intent.contentType === 'movie'))) {
    const cleanCanonical = stripYearClutter(intent.canonicalTitle) || intent.canonicalTitle;
    const cleanOriginal = intent.originalTitle
      ? stripYearClutter(intent.originalTitle) || intent.originalTitle
      : undefined;
    const singleYear = (intent.releaseYear || selectedTitle?.year || '').match(/\b((?:19|20)\d{2})\b/)?.[1];
    const formatWord = intent.contentType === 'cartoon' ? 'мультфильм' : 'фильм';

    const prioritizedFilm = [
      `${cleanCanonical} ${formatWord}${singleYear ? ` ${singleYear}` : ''}`,
      `${cleanCanonical} ${formatWord}`,
      ...(cleanOriginal ? [`${cleanCanonical} ${cleanOriginal}`, `${cleanOriginal}${singleYear ? ` ${singleYear}` : ''}`] : []),
      ...(singleYear ? [`${cleanCanonical} ${singleYear}`] : []),
      cleanCanonical,
    ];
    const mergedQueries: string[] = [];
    const seenQueryKeys = new Set<string>();
    for (const q of [...prioritizedFilm, ...intent.searchQueries]) {
      const trimmed = q.trim();
      const key = normalizeTitleKey(trimmed);
      if (!trimmed || !key || seenQueryKeys.has(key)) continue;
      // Drop accidental episodic queries for a feature film cartoon
      if (isFeatureCartoon && /(?:все\s+серии|1\s+серия|сезон)/i.test(trimmed)) continue;
      seenQueryKeys.add(key);
      mergedQueries.push(trimmed);
      if (mergedQueries.length >= 6) break;
    }
    intent.searchQueries = mergedQueries;

    const mergedWeb: string[] = [];
    const seenWebKeys = new Set<string>();
    for (const wq of [
      `${cleanCanonical} ${formatWord}${singleYear ? ` ${singleYear}` : ''} смотреть онлайн`,
      ...(cleanOriginal ? [`${cleanCanonical} ${cleanOriginal} ${formatWord}`] : []),
      ...intent.webQueries,
    ]) {
      const trimmed = wq.trim();
      const key = normalizeTitleKey(trimmed);
      if (!trimmed || !key || seenWebKeys.has(key)) continue;
      seenWebKeys.add(key);
      mergedWeb.push(trimmed);
      if (mergedWeb.length >= 4) break;
    }
    intent.webQueries = mergedWeb;
  } else if (
    !intent.isBroadQuery &&
    (intent.contentType === 'series' ||
      intent.contentType === 'anime' ||
      intent.contentType === 'cartoon')
  ) {
    const cleanCanonical = stripYearClutter(intent.canonicalTitle) || intent.canonicalTitle;
    const subtitleParts = splitColonSubtitleVariants(cleanCanonical);
    const primarySubtitle =
      subtitleParts.find((p) => extractTitleTokens(p).length >= 2) || subtitleParts[0];
    const cleanOriginal = intent.originalTitle
      ? stripYearClutter(intent.originalTitle) || intent.originalTitle
      : undefined;
    const secondarySubtitle = subtitleParts.find((p) => p !== primarySubtitle);

    // Guarantee originalTitle stays inside the top 6 queries even for compound colon titles
    // (e.g. «Киберкраш: Влюбиться в твою улыбку» -> «Falling Into Your Smile» finds full Rutube/Dailymotion episodes!)
    const prioritizedTargeted = [
      cleanCanonical,
      `${primarySubtitle || cleanCanonical} все серии`,
      ...(cleanOriginal ? [cleanOriginal] : []),
      `${primarySubtitle || cleanCanonical} 1 серия`,
      `${cleanCanonical} все серии`,
      ...(secondarySubtitle ? [`${secondarySubtitle} 1 серия`, `${secondarySubtitle} все серии`] : []),
      `${cleanCanonical} 1 серия`,
      ...(selectedTitle?.title &&
      normalizeTitleKey(selectedTitle.title) !== normalizeTitleKey(cleanCanonical)
        ? [`${selectedTitle.title} 1 серия`]
        : []),
    ];

    const existingClean = intent.searchQueries.map((sq) => stripYearClutter(sq) || sq);
    const mergedQueries: string[] = [];
    const seenQueryKeys = new Set<string>();
    for (const q of [...prioritizedTargeted, ...existingClean, ...intent.searchQueries]) {
      const trimmed = q.trim();
      const key = normalizeTitleKey(trimmed);
      if (!trimmed || !key || seenQueryKeys.has(key)) continue;
      seenQueryKeys.add(key);
      mergedQueries.push(trimmed);
      if (mergedQueries.length >= 6) break;
    }
    intent.searchQueries = mergedQueries;

    const cleanWebTargeted = [
      `${primarySubtitle || cleanCanonical} rutube плейлист все серии`,
      `${cleanCanonical} rutube плейлист все серии`,
    ];
    const mergedWeb: string[] = [];
    const seenWebKeys = new Set<string>();
    for (const wq of [...cleanWebTargeted, ...intent.webQueries]) {
      const trimmed = wq.trim();
      const key = normalizeTitleKey(trimmed);
      if (!trimmed || !key || seenWebKeys.has(key)) continue;
      seenWebKeys.add(key);
      mergedWeb.push(trimmed);
      if (mergedWeb.length >= 4) break;
    }
    intent.webQueries = mergedWeb;
  }

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 1 Intent: type=${intent.contentType}, broad=${intent.isBroadQuery}, canonical="${intent.canonicalTitle}", orig="${intent.originalTitle ?? ''}", suggestions=${intent.titleSuggestions.length}, hasClarification=${Boolean(intent.clarification)}, queries=${JSON.stringify(intent.searchQueries)}`,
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
        : intent.titleSuggestions.length > 1
          ? `Подобрано ${intent.titleSuggestions.length} вариантов (${typeLabel}) · ищем кадры и видео`
          : `Определён тип: ${typeLabel}${metaSuffix ? ` (${metaSuffix})` : ''}`,
    detail: intent.isBroadQuery
      ? `Ищем видео, плейлисты и реальные кадры по ${intent.searchQueries.length} запросам: ${intent.searchQueries.slice(0, 3).join(', ')}…`
      : intent.contentType === 'series'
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
    titleSuggestionsCount: intent.titleSuggestions.length || undefined,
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
    if (completedSources === 2 || completedSources === 5 || completedSources === 9) {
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
        titleSuggestionsCount: intent.titleSuggestions.length || undefined,
      });
    }
  };

  const shouldSearchOpenWeb = scope !== 'vk';

  const [platformBatches, openWebResult] = await Promise.all([
    Promise.all(
      intent.searchQueries.slice(0, 6).map((q) =>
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

  // Collect all raw candidates for free zero-latency frame harvesting on TitleSuggestionCards
  const rawCollectedForMedia: VideoSearchResult[] = [
    ...openWebResult.candidates,
    ...platformBatches.flatMap((b) => b.candidates),
  ];

  // Build tokenGroups:
  // - For broad/thematic searches, allow matching any suggested title / didYouMean variant.
  // - For concrete or exact-selected titles, STRICTLY scope tokenGroups to the chosen work's
  //   canonicalTitle + originalTitle (+ selectedTitle variants), NEVER dumping didYouMean or
  //   other titleSuggestions (which otherwise let actor names or unrelated shows leak into results!).
  const extraSuggestionTitles: string[] = [];
  if (intent.isBroadQuery) {
    for (const sug of intent.titleSuggestions) {
      extraSuggestionTitles.push(sug.title);
      if (sug.originalTitle) extraSuggestionTitles.push(sug.originalTitle);
    }
  } else {
    if (selectedTitle?.title) extraSuggestionTitles.push(selectedTitle.title);
    if (selectedTitle?.originalTitle) extraSuggestionTitles.push(selectedTitle.originalTitle);
    if (
      !isExactSelectedTitle &&
      !isFreeFormDescriptiveQuery(query) &&
      clarifications.length === 0
    ) {
      extraSuggestionTitles.push(query);
    }
  }

  const effectiveDidYouMeanForTokens = intent.isBroadQuery ? intent.didYouMean : [];

  const tokenGroups: string[][] = [
    ...expandTitleVariantsForTokens(intent.canonicalTitle),
    ...(intent.originalTitle ? expandTitleVariantsForTokens(intent.originalTitle) : []),
    ...effectiveDidYouMeanForTokens.flatMap((t) => expandTitleVariantsForTokens(t)),
    ...extraSuggestionTitles.flatMap((t) => expandTitleVariantsForTokens(t)),
  ].filter((g) => g.length > 0);

  const effectiveSeasonQuery = clarifications.length > 0 ? clarifiedQueryContext : query;
  const requestedSeason = extractRequestedSeason(effectiveSeasonQuery);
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
        query: effectiveSeasonQuery,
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

  animeCatalogs.sort((a, b) => scoreAnimePlatformRelevance(b) - scoreAnimePlatformRelevance(a));
  rutubePlaylists.sort((a, b) => {
    const alignDiff =
      scoreFormatAndYearAlignment(b, intent.contentType, effectiveSeasonQuery, intent.releaseYear) -
      scoreFormatAndYearAlignment(a, intent.contentType, effectiveSeasonQuery, intent.releaseYear);
    if (alignDiff !== 0) return alignDiff;
    return (b.episodesCount ?? 0) - (a.episodesCount ?? 0);
  });
  vkVideos.sort(
    (a, b) =>
      scoreDirectVideoRelevance(b, tokenGroups, requestedSeason, intent.contentType, effectiveSeasonQuery, intent.releaseYear) -
      scoreDirectVideoRelevance(a, tokenGroups, requestedSeason, intent.contentType, effectiveSeasonQuery, intent.releaseYear),
  );
  rutubeVideos.sort(
    (a, b) =>
      scoreDirectVideoRelevance(b, tokenGroups, requestedSeason, intent.contentType, effectiveSeasonQuery, intent.releaseYear) -
      scoreDirectVideoRelevance(a, tokenGroups, requestedSeason, intent.contentType, effectiveSeasonQuery, intent.releaseYear),
  );

  const pickBalancedDirectBucket = (items: VideoSearchResult[], limit: number): VideoSearchResult[] => {
    if (
      intent.contentType !== 'series' &&
      intent.contentType !== 'cartoon' &&
      intent.contentType !== 'anime'
    ) {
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

  const reviewCap = intent.isBroadQuery ? 48 : 36;
  const topAnime = animeCatalogs.slice(0, 16);
  const topPlaylists = rutubePlaylists.slice(0, intent.isBroadQuery ? 12 : 8);
  const topDirectWeb = directWebStreams.slice(0, 4);
  const topVk = pickBalancedDirectBucket(vkVideos, intent.isBroadQuery ? 20 : 16);
  const topRutube = pickBalancedDirectBucket(rutubeVideos, intent.isBroadQuery ? 16 : 12);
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
    if (intent.contentType === 'cartoon' && !isSelectedWesternCartoon && !isFeatureCartoon) {
      for (const a of topAnime) pushCandidate(a);
    }
    for (const o of topOther) pushCandidate(o);
  } else {
    for (const v of topVk) pushCandidate(v);
    for (const r of topRutube) pushCandidate(r);
    for (const p of topPlaylists) pushCandidate(p);
    for (const w of topDirectWeb) pushCandidate(w);
    for (const o of topOther) pushCandidate(o);
    if (!isSelectedNonAnime) {
      for (const a of topAnime) pushCandidate(a);
    }
  }

  // Fallback refinement if very few clean candidates found (< 4)
  if (allCandidates.length < 4) {
    const cleanCanon = stripYearClutter(intent.canonicalTitle);
    const extraQueries = Array.from(
      new Set([
        ...splitColonSubtitleVariants(cleanCanon),
        cleanCanon,
        ...intent.titleSuggestions.map((s) => stripYearClutter(s.title) || s.title),
        ...intent.didYouMean,
        ...(clarifications.length === 0 ? [stripYearClutter(query) || query] : []),
      ]),
    ).filter(
      (q) =>
        q.length >= 2 &&
        !isGenericEncyclopediaTitle(q) &&
        !intent.searchQueries.some((sq) => normalizeTitleKey(sq) === normalizeTitleKey(q)),
    );
    if (extraQueries.length > 0) {
      emit({
        stage: 'refining',
        step: 3,
        totalSteps,
        title: 'Расширяем поиск по альтернативным названиям',
        detail: `Пробуем дополнительно: ${extraQueries.slice(0, 3).join(', ')}…`,
        mediaType: intent.contentType,
        mediaTypeLabel: typeLabel,
        suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
      });
      const extraBatches: RawDeepSearchBatch[] = await Promise.all(
        extraQueries.slice(0, 3).map((q) =>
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
          rawCollectedForMedia.push(item);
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

  const candidatesForReview = allCandidates.slice(0, reviewCap);
  const totalCheckedCount = Math.max(rawIncomingCount, candidatesForReview.length);

  if (!isMockedRun) {
    console.info(
      `[GigaChat Deep Search] Stage 2 Pre-clean: raw=${rawIncomingCount} -> clean=${candidatesForReview.length} (anime=${topAnime.length}, plst=${topPlaylists.length}, directWeb=${topDirectWeb.length}, vk=${topVk.length}, rt=${topRutube.length})`,
    );
  }

  // Kick off visual frame/poster enrichment for TitleSuggestionCards right away (runs in parallel with Stage 3!)
  const enrichedSuggestionsPromise: Promise<TitleSuggestionCard[]> =
    intent.titleSuggestions.length > 0
      ? enrichSuggestions(intent.titleSuggestions, rawCollectedForMedia).catch(
          () => intent.titleSuggestions,
        )
      : Promise.resolve([]);

  if (candidatesForReview.length === 0) {
    const enrichedSuggestions = await enrichedSuggestionsPromise;
    emit({
      stage: 'done',
      step: 5,
      totalSteps,
      title: depth > 1 ? `Раунд ${depth} завершён` : 'Поиск завершён',
      detail:
        enrichedSuggestions.length > 0
          ? `Подобрали ${enrichedSuggestions.length} вариантов с описанием и кадрами — выберите нужный тайтл.`
          : depth > 1
            ? 'Новых уникальных площадок или видео сверх уже показанных не нашлось.'
            : 'На площадках не найдено подходящих кандидатов.',
      mediaType: intent.contentType,
      mediaTypeLabel: typeLabel,
      candidatesCount: totalCheckedCount,
      sourcesCount: sourcesSet.size,
      suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
      titleSuggestionsCount: enrichedSuggestions.length || undefined,
    });

    const correctedQuery =
      !intent.isBroadQuery &&
      normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(query)
        ? intent.canonicalTitle
        : undefined;

    const safeReconLinks = (recon.referenceLinks ?? []).filter(
      (link) => intent.contentType === 'anime' || link.source !== 'Shikimori',
    );
    const resolvedRefLinks: SearchReferenceLink[] | undefined =
      safeReconLinks.length > 0 ? safeReconLinks : undefined;
    const safeReconReleaseHint =
      recon.releaseHint &&
      (intent.contentType === 'anime' || recon.releaseHint.sourceLabel !== 'Shikimori')
        ? recon.releaseHint
        : undefined;
    const resolvedReleaseStatus: ReleaseStatus | undefined = !intent.isBroadQuery
      ? safeReconReleaseHint?.status || intent.releaseStatus
      : undefined;
    const resolvedReleaseNote: string | undefined = !intent.isBroadQuery
      ? safeReconReleaseHint?.note || intent.releaseStatusNote
      : undefined;

    return {
      query,
      correctedQuery,
      suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
      clarification: intent.clarification,
      titleSuggestions: enrichedSuggestions.length > 0 ? enrichedSuggestions : undefined,
      appliedClarifications: clarifications.length > 0 ? clarifications : undefined,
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
        isBroadQuery: intent.isBroadQuery,
        releaseStatus: resolvedReleaseStatus,
        releaseStatusNote: resolvedReleaseNote,
        referenceLinks: resolvedRefLinks,
        summary:
          resolvedReleaseNote && (resolvedReleaseStatus === 'not_released' || resolvedReleaseStatus === 'unknown')
            ? resolvedReleaseNote
            : enrichedSuggestions.length > 0
              ? 'Выберите один из вариантов с кадрами выше или ответьте на уточняющий вопрос, чтобы открыть серии.'
              : depth > 1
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
      intent.titleSuggestions.length > 0
        ? 'Подбираем кадры для карточек вариантов, поднимаем плейлисты с сериями и убираем лишнее…'
        : intent.contentType === 'series'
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
    titleSuggestionsCount: intent.titleSuggestions.length || undefined,
  });

  const candidateTable = buildCandidateListForGigaChat(candidatesForReview);
  const filterRules = buildFilterRulesForType(intent.contentType);
  const suggestedTitlesSummary =
    intent.titleSuggestions.length > 0
      ? intent.titleSuggestions
          .map((s) => `${s.title}${s.year ? ` (${s.year})` : ''}`)
          .join(', ')
      : '';

  let finalResults: VideoSearchResult[] = [];
  let filterSummary: string | undefined;

  const filterCallPromise = (async () => {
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
              'Перед отбором внимательно прочитай «Проверенное досье». В поле "summary" опирайся СТРОГО на факты — НИКОГДА не выдумывай страну или год выхода из головы!',
              '',
              filterRules,
              intent.isBroadQuery
                ? '\nЭТО ШИРОКИЙ / ТЕМАТИЧЕСКИЙ ЗАПРОС: оставляй лучшие плейлисты и полные сезоны по РАЗНЫМ подходящим тайтлам из списка рекомендованных вариантов (по 2–4 лучших источника на каждый найденный тайтл), чтобы пользователь мог сразу включить любой из них!'
                : '',
              '',
              'Верни СТРОГО валидный JSON без пояснений и markdown:',
              '{',
              '  "summary": "1-2 точных предложения по-русски: что подобрано, какие лучшие источники подняты в топ и что отсеяно",',
              '  "keep": [{"id": 1, "tag": "Плейлист · 40 серий"}, {"id": 3, "tag": "VK Видео · Все серии"}]',
              '}',
              '',
              'ОБЯЗАТЕЛЬНЫЕ ПРАВИЛА ОТБОРА:',
              '1. В "id" указывай ТОЛЬКО целые номера из переданной таблицы (1..N) в строгом порядке от лучшего к менее приоритетному, и для КАЖДОГО объекта заполни короткий "tag" (2-4 слова).',
              '2. Оставляй ТОЛЬКО действительно подходящие источники (цель: 8–20 сильных вариантов, если они есть). НИКОГДА не добирай список мусором ради количества!',
              '3. Строго отсеивай созвучные ЧУЖИЕ произведения («Менталистка» ≠ «Менталист», «Аватар» 2009 ≠ «Аватар короля»), стримеров/реакции, саундтреки/оркестры, трейлеры, обзоры, пересказы, нарезки и чужие сезоны.',
              '4. Не бери больше 1–2 видео от одного и того же канала.',
            ]
              .filter(Boolean)
              .join('\n'),
          },
          {
            role: 'user',
            content: [
              `Исходный запрос: ${query}`,
              clarificationsBlock,
              latestClarificationAnswer
                ? `ГЛАВНОЕ ТРЕБОВАНИЕ ПОСЛЕДНЕГО УТОЧНЕНИЯ ПОЛЬЗОВАТЕЛЯ: ${latestClarificationAnswer}`
                : '',
              `Подтверждённый тип: ${typeLabel} (${intent.contentType})`,
              intent.isBroadQuery && suggestedTitlesSummary
                ? `Подобранные подходящие тайтлы: ${suggestedTitlesSummary}`
                : `Точное название: ${intent.canonicalTitle}${intent.originalTitle ? ` / ${intent.originalTitle}` : ''}${metaSuffix ? ` (${metaSuffix})` : ''}`,
              selectedTitleContextBlock
                ? `ПРОВЕРЕННЫЙ КОНТЕКСТ ВЫБРАННОГО ТАЙТЛА (строго отбирай ТОЛЬКО это произведение и отсеивай созвучные чужие тайтлы/аниме!):\n${selectedTitleContextBlock}`
                : '',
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
          query: effectiveSeasonQuery,
          canonicalTitle: intent.canonicalTitle,
          originalTitle: intent.originalTitle,
          didYouMean: effectiveDidYouMeanForTokens,
          extraTokenTitles: extraSuggestionTitles,
          contentType: intent.contentType,
          scope,
          releaseYear: intent.releaseYear,
        });
        filterSummary = verdict.summary;
      } else {
        finalResults = ensureBalancedMultiSourceResults({
          kept: candidatesForReview.slice(0, 18),
          candidates: candidatesForReview,
          query: effectiveSeasonQuery,
          canonicalTitle: intent.canonicalTitle,
          originalTitle: intent.originalTitle,
          didYouMean: effectiveDidYouMeanForTokens,
          extraTokenTitles: extraSuggestionTitles,
          contentType: intent.contentType,
          scope,
          releaseYear: intent.releaseYear,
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
        query: effectiveSeasonQuery,
        canonicalTitle: intent.canonicalTitle,
        originalTitle: intent.originalTitle,
        didYouMean: effectiveDidYouMeanForTokens,
        extraTokenTitles: extraSuggestionTitles,
        contentType: intent.contentType,
        scope,
        releaseYear: intent.releaseYear,
      });
      filterSummary = 'Не удалось завершить глубокую проверку — показаны очищенные источники.';
    }
  })();

  const [enrichedSuggestions] = await Promise.all([
    enrichedSuggestionsPromise,
    filterCallPromise,
  ]);

  if (!isMockedRun) {
    finalResults = await filterPlayableRutubeResults(finalResults);
    console.info(
      `[GigaChat Deep Search] Final (${finalResults.length}, suggestions=${enrichedSuggestions.length}): ${finalResults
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
    titleSuggestionsCount: enrichedSuggestions.length || undefined,
  });

  const correctedQuery =
    !intent.isBroadQuery &&
    normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(query) &&
    stripSeasonAndFormatQualifiers(intent.canonicalTitle) !== stripSeasonAndFormatQualifiers(query)
      ? intent.canonicalTitle
      : undefined;

  // Reconcile factual release status from live airing sources (Anime365 / Shikimori) + GigaChat
  const ongoingResult = finalResults.find(
    (r) =>
      r.releaseStatus === 'ongoing' &&
      typeof r.episodesAired === 'number' &&
      r.episodesAired > 0 &&
      typeof r.episodesTotal === 'number' &&
      r.episodesTotal > r.episodesAired,
  );
  const safeFinalReconReleaseHint =
    recon.releaseHint &&
    (intent.contentType === 'anime' || recon.releaseHint.sourceLabel !== 'Shikimori')
      ? recon.releaseHint
      : undefined;
  let finalReleaseStatus: ReleaseStatus | undefined = !intent.isBroadQuery
    ? safeFinalReconReleaseHint?.status || intent.releaseStatus
    : undefined;
  let finalReleaseNote: string | undefined = !intent.isBroadQuery
    ? safeFinalReconReleaseHint?.note || intent.releaseStatusNote
    : undefined;

  if (!intent.isBroadQuery && ongoingResult) {
    finalReleaseStatus = 'ongoing';
    finalReleaseNote = `«${ongoingResult.title}» выходит не полностью (онгоинг): сейчас доступно ${ongoingResult.episodesAired} из ${ongoingResult.episodesTotal} серий.`;
  }

  const safeFinalRefLinks = (recon.referenceLinks ?? []).filter(
    (link) => intent.contentType === 'anime' || link.source !== 'Shikimori',
  );
  const finalReferenceLinks: SearchReferenceLink[] | undefined =
    safeFinalRefLinks.length > 0 ? safeFinalRefLinks : undefined;

  const deepAnalysis: DeepSearchAnalysis = {
    contentType: intent.contentType,
    contentTypeLabel: typeLabel,
    canonicalTitle: intent.canonicalTitle,
    candidatesChecked: totalCheckedCount,
    keptCount: finalResults.length,
    filteredOutCount,
    summary: filterSummary,
    isBroadQuery: intent.isBroadQuery,
    releaseStatus: finalReleaseStatus,
    releaseStatusNote: finalReleaseNote,
    referenceLinks: finalReferenceLinks,
  };

  return {
    query,
    correctedQuery,
    suggestedTitles: intent.didYouMean.length > 0 ? intent.didYouMean : undefined,
    clarification: intent.clarification,
    titleSuggestions: enrichedSuggestions.length > 0 ? enrichedSuggestions : undefined,
    appliedClarifications: clarifications.length > 0 ? clarifications : undefined,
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

/**
 * Fast, lightweight search mode powered by GigaChat-2 (Lite):
 * - Single quick LLM call (~280 maxTokens) to fix typos, detect contentType, and produce up to 3 clean search queries.
 * - Direct parallel search across video platforms with deterministic streamer/junk/season/format filtering.
 * - Zero overhead: NO Stage 0 encyclopedia recon, NO TitleSuggestionCards/frames, NO clarification dialogue,
 *   NO release status/reference links, NO OpenWeb scraping, and NO Stage 3 curator LLM call.
 */
export async function searchVideosWithGigaChatFast(
  query: string,
  scope: SearchScope,
  options: Pick<
    GigaChatDeepSearchOptions,
    'depth' | 'excludeUrls' | 'selectedTitle' | 'onProgress' | 'deps'
  > = {},
): Promise<SearchResponse> {
  const callChat = options.deps?.callChat ?? callGigaChatCompletion;
  const collectCandidates =
    options.deps?.collectCandidates ?? collectRawCandidatesForDeepSearch;
  const emit = options.onProgress ?? (() => {});
  const depth = Math.max(1, Math.min(5, options.depth ?? 1));
  const selectedTitle = options.selectedTitle?.title?.trim()
    ? options.selectedTitle
    : undefined;
  const excludeSet = new Set<string>(
    (options.excludeUrls ?? []).map((u) => normalizeUrlKey(u)),
  );

  emit({
    stage: 'analyzing',
    step: 1,
    totalSteps: 2,
    title: 'GigaChat Быстрый (Lite): разбираем запрос…',
    detail: 'Исправляем опечатки, определяем формат и подбираем точные поисковые запросы…',
  });

  let promptTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let usedModel = 'GigaChat-2';

  let intent = parseGigaChatIntent('', query, scope);
  const selectedContextLine = selectedTitle
    ? [
        `Выбранный тайтл: «${selectedTitle.title}»${selectedTitle.originalTitle ? ` (${selectedTitle.originalTitle})` : ''}`,
        selectedTitle.contentType ? `формат: ${selectedTitle.contentType}` : '',
        selectedTitle.year ? `год: ${selectedTitle.year}` : '',
        selectedTitle.country ? `страна: ${selectedTitle.country}` : '',
        selectedTitle.description ? `сюжет: ${sanitizeLineText(selectedTitle.description, 180)}` : '',
      ]
        .filter(Boolean)
        .join(', ')
    : '';
  try {
    const res = await callChat({
      model: 'GigaChat-2',
      temperature: 0.1,
      maxTokens: 280,
      timeoutMs: 18_000,
      messages: [
        {
          role: 'system',
          content: [
            'Ты быстрый помощник видеопоиска «Кадр». Верни СТРОГО валидный JSON без пояснений и markdown:',
            '{"contentType":"movie|series|anime|cartoon|video|music","canonicalTitle":"точное русское название","originalTitle":"английское/оригинальное название или пустая строка","searchQueries":["до 3 чистых запросов без лишнего года"]}',
            'Правила: аниме/манхва («Соло левелинг» -> «Поднятие уровня в одиночку» / «Solo Leveling», «Монолог фармацевта») — ВСЕГДА "anime"; дорамы — ВСЕГДА "series"; если передан выбранный тайтл, строго сохраняй его формат и название; не используй двойные кавычки внутри строк.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: selectedContextLine
            ? `Категория: ${scope}. Запрос: ${query}. ${selectedContextLine}`
            : `Категория: ${scope}. Запрос: ${query}`,
        },
      ],
    });
    promptTokens = res.promptTokens;
    outputTokens = res.outputTokens;
    totalTokens = res.totalTokens;
    if (res.model) usedModel = res.model;
    intent = parseGigaChatIntent(res.content, query, scope);
  } catch (err) {
    console.warn('[GigaChat Fast] Stage 1 fallback to heuristic:', err);
  }

  if (selectedTitle) {
    if (selectedTitle.contentType) {
      intent.contentType = selectedTitle.contentType;
    }
    if (selectedTitle.title) {
      intent.canonicalTitle = sanitizeCanonicalTitle(selectedTitle.title);
    }
    if (!intent.originalTitle && selectedTitle.originalTitle) {
      intent.originalTitle = sanitizeCanonicalTitle(selectedTitle.originalTitle);
    }
    if (!intent.releaseYear && selectedTitle.year) {
      intent.releaseYear = selectedTitle.year;
    }
  }

  const fastQueries: string[] = [];
  const seenFastQ = new Set<string>();
  const pushFastQ = (q?: string) => {
    if (!q) return;
    const clean = stripYearClutter(q).trim() || q.trim();
    const key = normalizeTitleKey(clean);
    if (!clean || !key || seenFastQ.has(key)) return;
    seenFastQ.add(key);
    fastQueries.push(clean);
  };
  if (selectedTitle?.contentType === 'cartoon') {
    const yearTag = selectedTitle.year?.match(/\b((?:19|20)\d{2})\b/)?.[1];
    pushFastQ(`${intent.canonicalTitle} мультфильм${yearTag ? ` ${yearTag}` : ''}`);
  }
  pushFastQ(intent.canonicalTitle);
  for (const sq of intent.searchQueries) {
    pushFastQ(sq);
    if (fastQueries.length >= 3) break;
  }
  if (intent.originalTitle && fastQueries.length < 3) {
    pushFastQ(intent.originalTitle);
  }
  if (fastQueries.length === 0) pushFastQ(query);

  const typeLabel = mediaTypeLabel(intent.contentType);
  emit({
    stage: 'searching',
    step: 2,
    totalSteps: 2,
    title: `Быстрый поиск по площадкам (${typeLabel})`,
    detail: `Запросы: ${fastQueries.join(' · ')}`,
    mediaType: intent.contentType,
    mediaTypeLabel: typeLabel,
    queries: fastQueries,
  });

  const batches = await Promise.all(
    fastQueries.slice(0, 3).map((q) =>
      collectCandidates({
        query: q,
        scope,
        mediaType: intent.contentType,
        depth,
      }),
    ),
  );

  const sourcesSet = new Set<string>();
  const rawCandidates: VideoSearchResult[] = [];
  const seenUrls = new Set<string>(excludeSet);
  for (const b of batches) {
    for (const s of b.sourcesUsed) sourcesSet.add(s);
    for (const item of b.candidates) {
      const k = normalizeUrlKey(item.url);
      if (seenUrls.has(k)) continue;
      seenUrls.add(k);
      rawCandidates.push(item);
    }
  }

  const extraTokenTitles =
    normalizeTitleKey(query) !== normalizeTitleKey(intent.canonicalTitle) ? [query] : [];

  let finalResults = ensureBalancedMultiSourceResults({
    kept: rawCandidates,
    candidates: rawCandidates,
    query,
    canonicalTitle: intent.canonicalTitle,
    originalTitle: intent.originalTitle,
    extraTokenTitles,
    contentType: intent.contentType,
    scope,
    releaseYear: intent.releaseYear,
  }).slice(0, 36);

  if (!options.deps?.collectCandidates) {
    finalResults = await filterPlayableRutubeResults(finalResults);
  }

  const filteredOutCount = Math.max(0, rawCandidates.length - finalResults.length);
  const correctedQuery =
    normalizeTitleKey(intent.canonicalTitle) !== normalizeTitleKey(query) &&
    stripSeasonAndFormatQualifiers(intent.canonicalTitle) !== stripSeasonAndFormatQualifiers(query)
      ? intent.canonicalTitle
      : undefined;

  emit({
    stage: 'done',
    step: 2,
    totalSteps: 2,
    title: 'Быстрый поиск завершён',
    detail: `Найдено ${finalResults.length} из ${rawCandidates.length} кандидатов.`,
    mediaType: intent.contentType,
    mediaTypeLabel: typeLabel,
    candidatesCount: rawCandidates.length,
    sourcesCount: sourcesSet.size,
  });

  return {
    query,
    correctedQuery,
    scope,
    economyMode: 'gigachat_fast',
    results: finalResults,
    sourcesUsed: Array.from(sourcesSet),
    searchDepth: depth,
    deepAnalysis: {
      contentType: intent.contentType,
      contentTypeLabel: typeLabel,
      canonicalTitle: intent.canonicalTitle,
      candidatesChecked: rawCandidates.length,
      keptCount: finalResults.length,
      filteredOutCount,
      isBroadQuery: false,
    },
    usage: {
      promptTokens,
      outputTokens,
      totalTokens,
      model: usedModel,
      cached: false,
      estimatedTokensSaved: Math.max(0, AVG_TOKENS_WITHOUT_OPTIMIZATION - totalTokens),
    },
    searchedAt: new Date().toISOString(),
  };
}
