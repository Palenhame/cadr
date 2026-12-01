import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = (value << 8) | num;
  }
  return value >>> 0;
}

function inIpv4Range(ipInt: number, cidrBase: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(cidrBase);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (trimmed.startsWith('::ffff:')) {
    const mappedV4 = trimmed.slice('::ffff:'.length);
    if (net.isIPv4(mappedV4)) {
      return isPrivateOrReservedIp(mappedV4);
    }
  }

  if (net.isIPv4(trimmed)) {
    const ipInt = ipv4ToInt(trimmed);
    if (ipInt === null) return true;
    return (
      inIpv4Range(ipInt, '0.0.0.0', 8) ||
      inIpv4Range(ipInt, '10.0.0.0', 8) ||
      inIpv4Range(ipInt, '100.64.0.0', 10) ||
      inIpv4Range(ipInt, '127.0.0.0', 8) ||
      inIpv4Range(ipInt, '169.254.0.0', 16) ||
      inIpv4Range(ipInt, '172.16.0.0', 12) ||
      inIpv4Range(ipInt, '192.0.0.0', 24) ||
      inIpv4Range(ipInt, '192.168.0.0', 16) ||
      inIpv4Range(ipInt, '198.18.0.0', 15) ||
      inIpv4Range(ipInt, '224.0.0.0', 4) ||
      inIpv4Range(ipInt, '240.0.0.0', 4)
    );
  }

  if (net.isIPv6(trimmed)) {
    if (trimmed === '::' || trimmed === '::1') return true;
    const firstHextet = trimmed.split(':')[0] || '';
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    if (
      firstHextet.startsWith('fc') ||
      firstHextet.startsWith('fd') ||
      firstHextet.startsWith('fe8') ||
      firstHextet.startsWith('fe9') ||
      firstHextet.startsWith('fea') ||
      firstHextet.startsWith('feb') ||
      firstHextet.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }

  // Unrecognized address format -> block by default
  return true;
}

export function validateExternalUrlSyntax(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Некорректный формат ссылки');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Разрешены только ссылки http:// и https://');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Ссылки с учётными данными не поддерживаются');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('Доступ к локальным и служебным адресам запрещён');
  }

  const strippedHost = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(strippedHost) && isPrivateOrReservedIp(strippedHost)) {
    throw new Error('Доступ к частным и локальным IP-адресам запрещён');
  }

  return parsed;
}

const SAFE_HOST_CACHE_TTL_MS = 60_000;
const safeHostCache = new Map<string, number>();

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = validateExternalUrlSyntax(rawUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Доступ к частным и локальным IP-адресам запрещён');
    }
    return parsed;
  }

  const now = Date.now();
  const cachedExpiry = safeHostCache.get(hostname);
  if (cachedExpiry && cachedExpiry > now) {
    return parsed;
  }

  const addresses = await dns.lookup(hostname, { all: true });
  if (!addresses || addresses.length === 0) {
    throw new Error('Не удалось определить адрес узла');
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new Error('Адрес ведёт на защищённую внутреннюю сеть');
    }
  }

  if (safeHostCache.size >= 500) {
    const firstKey = safeHostCache.keys().next().value;
    if (firstKey) safeHostCache.delete(firstKey);
  }
  safeHostCache.set(hostname, now + SAFE_HOST_CACHE_TTL_MS);

  return parsed;
}

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface SafeFetchOptions extends RequestInit {
  timeoutMs?: number;
  maxRedirects?: number;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<{ response: Response; finalUrl: string }> {
  const { timeoutMs = 15000, maxRedirects = 5, headers, signal, ...rest } = options;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertSafeExternalUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const onOuterAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error('Запрос отменён');
      }
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    try {
      const mergedHeaders = new Headers(headers);
      if (!mergedHeaders.has('User-Agent')) {
        mergedHeaders.set('User-Agent', DEFAULT_USER_AGENT);
      }

      const response = await fetch(validated.toString(), {
        ...rest,
        headers: mergedHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.has('location')
      ) {
        const location = response.headers.get('location')!;
        // Drain body before following redirect
        await response.body?.cancel().catch(() => {});
        currentUrl = new URL(location, validated).toString();
        continue;
      }

      return { response, finalUrl: validated.toString() };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  throw new Error('Слишком много перенаправлений при загрузке ссылки');
}

export function isValidSafeId(id: string): boolean {
  return /^[a-f0-9-]{8,64}$/i.test(id);
}

export function isValidWatchHistoryId(id: string): boolean {
  return /^wh_[a-f0-9]{12,32}$/i.test(id);
}

export function isValidFavoriteId(id: string): boolean {
  return /^fav_[a-f0-9]{12,32}$/i.test(id);
}

export function resolveSafeVideoPath(baseDir: string, fileName: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(fileName) || fileName.includes('..')) {
    throw new Error('Недопустимое имя файла');
  }
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, fileName);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Доступ к файлу за пределами медиатеки запрещён');
  }
  return resolved;
}
