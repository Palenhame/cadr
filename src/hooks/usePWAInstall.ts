import { useCallback, useEffect, useState } from 'react';
import {
  detectPwaPlatform,
  isStandaloneDisplayMode,
  resolvePwaInstallAction,
  type PwaInstallAction,
  type PwaPlatform,
} from '../shared/pwaUtils';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function readIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  const mq = typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)').matches
    : false;
  return isStandaloneDisplayMode({
    matchMediaStandalone: mq,
    navigatorStandalone: Boolean(nav.standalone),
  });
}

function readPlatform(): PwaPlatform {
  if (typeof window === 'undefined') return 'desktop';
  return detectPwaPlatform(window.navigator.userAgent, window.navigator.maxTouchPoints ?? 0);
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(readIsStandalone);
  const [platform] = useState<PwaPlatform>(readPlatform);

  useEffect(() => {
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)')
        : null;

    const handleDisplayModeChange = () => {
      setIsInstalled(readIsStandalone());
    };

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    mq?.addEventListener?.('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      mq?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  const install = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    if (!deferredPrompt) return 'unavailable';
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setIsInstalled(true);
      }
      setDeferredPrompt(null);
      return choice.outcome;
    } catch {
      setDeferredPrompt(null);
      return 'dismissed';
    }
  }, [deferredPrompt]);

  const action: PwaInstallAction = resolvePwaInstallAction({
    isInstalled,
    hasDeferredPrompt: deferredPrompt !== null,
    platform,
  });

  return {
    action,
    platform,
    isInstallable: action === 'native',
    isIOS: platform === 'ios',
    isInstalled,
    install,
  };
}
