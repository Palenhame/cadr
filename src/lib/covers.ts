import type { VideoPlatform } from '../shared/types';
import { isSafeHttpUrl } from '../shared/videoUtils';

export const HERO_CINEMA_IMAGE =
  '/src/assets/images/hero_cinema_reel_1795869531209.jpg';

export const PLATFORM_FALLBACK_IMAGES: Record<VideoPlatform, string> = {
  vk: '/src/assets/images/fallback_vk_cinema_1795869531126.jpg',
  rutube: '/src/assets/images/fallback_rutube_studio_1795869531325.jpg',
  youtube: '/src/assets/images/fallback_rutube_studio_1795869531325.jpg',
  anilibria: '/src/assets/images/fallback_rutube_studio_1795869531325.jpg',
  animevost: '/src/assets/images/fallback_vk_cinema_1795869531126.jpg',
  animego: '/src/assets/images/fallback_vk_cinema_1795869531126.jpg',
  anime365: '/src/assets/images/fallback_rutube_studio_1795869531325.jpg',
  anime: '/src/assets/images/fallback_web_archive_1795869531241.jpg',
  dailymotion: '/src/assets/images/fallback_vk_cinema_1795869531126.jpg',
  peertube: '/src/assets/images/fallback_web_archive_1795869531241.jpg',
  mailru: '/src/assets/images/fallback_vk_cinema_1795869531126.jpg',
  archive: '/src/assets/images/fallback_web_archive_1795869531241.jpg',
  web: '/src/assets/images/fallback_web_archive_1795869531241.jpg',
};

export function platformAccentClass(platform: VideoPlatform): string {
  switch (platform) {
    case 'vk':
      return 'font-semibold text-[#2563EB] dark:text-blue-400';
    case 'rutube':
      return 'font-semibold text-teal-700 dark:text-teal-400';
    case 'youtube':
      return 'font-semibold text-red-600 dark:text-red-400';
    case 'anilibria':
      return 'font-semibold text-rose-700 dark:text-rose-400';
    case 'animevost':
      return 'font-semibold text-orange-700 dark:text-orange-400';
    case 'animego':
      return 'font-semibold text-amber-700 dark:text-amber-400';
    case 'anime365':
      return 'font-semibold text-violet-700 dark:text-violet-400';
    case 'anime':
      return 'font-semibold text-indigo-700 dark:text-indigo-400';
    case 'dailymotion':
      return 'font-semibold text-sky-700 dark:text-sky-400';
    case 'peertube':
      return 'font-semibold text-cyan-700 dark:text-cyan-400';
    case 'mailru':
      return 'font-semibold text-blue-700 dark:text-blue-400';
    case 'archive':
      return 'font-semibold text-emerald-700 dark:text-emerald-400';
    default:
      return 'font-semibold text-slate-700 dark:text-slate-300';
  }
}

export function getThumbnailSrc(
  remoteThumbnail: string | undefined,
  platform: VideoPlatform,
): string {
  if (remoteThumbnail && isSafeHttpUrl(remoteThumbnail)) {
    return `/api/thumbnail?url=${encodeURIComponent(remoteThumbnail)}`;
  }
  return PLATFORM_FALLBACK_IMAGES[platform];
}
