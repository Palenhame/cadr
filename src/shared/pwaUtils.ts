export type PwaPlatform = 'ios' | 'android' | 'desktop';
export type PwaInstallAction = 'hidden' | 'native' | 'ios-guide';

export function detectPwaPlatform(userAgent: string, maxTouchPoints = 0): PwaPlatform {
  const ua = userAgent || '';
  const isClassicIOS = /iPad|iPhone|iPod/i.test(ua);
  const isIPadOSDesktopUA = /Macintosh/i.test(ua) && maxTouchPoints > 1;
  if (isClassicIOS || isIPadOSDesktopUA) {
    return 'ios';
  }
  if (/Android/i.test(ua)) {
    return 'android';
  }
  return 'desktop';
}

export function isStandaloneDisplayMode(params: {
  matchMediaStandalone?: boolean;
  navigatorStandalone?: boolean;
}): boolean {
  return Boolean(params.matchMediaStandalone || params.navigatorStandalone);
}

export function resolvePwaInstallAction(params: {
  isInstalled: boolean;
  hasDeferredPrompt: boolean;
  platform: PwaPlatform;
}): PwaInstallAction {
  if (params.isInstalled) {
    return 'hidden';
  }
  if (params.hasDeferredPrompt) {
    return 'native';
  }
  if (params.platform === 'ios') {
    return 'ios-guide';
  }
  return 'hidden';
}

export function getThemeColorHex(theme: 'light' | 'dark'): string {
  return theme === 'dark' ? '#0B0F17' : '#FFFFFF';
}
