import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectPwaPlatform,
  getThemeColorHex,
  isStandaloneDisplayMode,
  resolvePwaInstallAction,
} from './pwaUtils.ts';

test('detectPwaPlatform identifies iPhone, iPad, iPadOS desktop UA, Android, and desktop', () => {
  assert.equal(
    detectPwaPlatform(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
      5,
    ),
    'ios',
  );
  assert.equal(
    detectPwaPlatform(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      5,
    ),
    'ios',
  );
  assert.equal(
    detectPwaPlatform(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      0,
    ),
    'desktop',
  );
  assert.equal(
    detectPwaPlatform(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
      5,
    ),
    'android',
  );
});

test('isStandaloneDisplayMode detects both standard display-mode and iOS navigator.standalone', () => {
  assert.equal(isStandaloneDisplayMode({ matchMediaStandalone: false, navigatorStandalone: false }), false);
  assert.equal(isStandaloneDisplayMode({ matchMediaStandalone: true, navigatorStandalone: false }), true);
  assert.equal(isStandaloneDisplayMode({ matchMediaStandalone: false, navigatorStandalone: true }), true);
});

test('resolvePwaInstallAction hides when installed, prefers native prompt, and falls back to iOS guide', () => {
  assert.equal(
    resolvePwaInstallAction({ isInstalled: true, hasDeferredPrompt: true, platform: 'android' }),
    'hidden',
  );
  assert.equal(
    resolvePwaInstallAction({ isInstalled: true, hasDeferredPrompt: false, platform: 'ios' }),
    'hidden',
  );
  assert.equal(
    resolvePwaInstallAction({ isInstalled: false, hasDeferredPrompt: true, platform: 'android' }),
    'native',
  );
  assert.equal(
    resolvePwaInstallAction({ isInstalled: false, hasDeferredPrompt: true, platform: 'desktop' }),
    'native',
  );
  assert.equal(
    resolvePwaInstallAction({ isInstalled: false, hasDeferredPrompt: false, platform: 'ios' }),
    'ios-guide',
  );
  assert.equal(
    resolvePwaInstallAction({ isInstalled: false, hasDeferredPrompt: false, platform: 'desktop' }),
    'hidden',
  );
});

test('getThemeColorHex maps light and dark theme to status bar colors', () => {
  assert.equal(getThemeColorHex('dark'), '#0B0F17');
  assert.equal(getThemeColorHex('light'), '#FFFFFF');
});
