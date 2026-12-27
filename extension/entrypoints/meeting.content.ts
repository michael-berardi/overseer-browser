import { buildMeetingDetection, getOrCreateMeetingSalt, parseMeetingUrl } from '../src/meeting';
import type { MeetingDetection } from '../src/protocol';

const FALLBACK_OBSERVER_DEBOUNCE_MS = 500;
let cachedSalt: string | null = null;
let saltPromise: Promise<string> | null = null;

async function getMeetingSalt(): Promise<string> {
  if (cachedSalt !== null) return cachedSalt;
  saltPromise ??= getOrCreateMeetingSalt({
    get: (keys) => browser.storage.local.get(keys),
    set: (values) => browser.storage.local.set(values),
  }).then((salt) => {
    cachedSalt = salt;
    return salt;
  }, (error) => {
    saltPromise = null;
    throw error;
  });
  return saltPromise;
}

export function meetingRouteIdentity(route: { provider: string; identity: string } | null): string {
  return route ? `${route.provider}:${route.identity}` : '';
}

export default defineContentScript({
  matches: ['https://meet.google.com/*', 'https://zoom.us/*', 'https://*.zoom.us/*'],
  allFrames: false,
  runAt: 'document_idle',
  async main() {
    let lastHref = '';
    let lastIdentity = '';
    let checking = false;
    let checkAgain = false;

    const checkRoute = async (): Promise<void> => {
      if (checking) {
        checkAgain = true;
        return;
      }
      checking = true;
      try {
        do {
          checkAgain = false;
          const route = parseMeetingUrl(location.href);
          const routeIdentity = meetingRouteIdentity(route);
          if (!route) {
            lastIdentity = routeIdentity;
            continue;
          }
          if (routeIdentity === lastIdentity) continue;
          try {
            const salt = await getMeetingSalt();
            const payload = await buildMeetingDetection(route, salt);
            await browser.runtime.sendMessage({ kind: 'meeting_detected_local', payload });
            lastIdentity = routeIdentity;
          } catch {
            lastHref = '';
          }
        } while (checkAgain);
      } finally {
        checking = false;
      }
    };

    const routeChanged = (): void => {
      const href = location.href;
      if (href === lastHref) return;
      lastHref = href;
      void checkRoute();
    };

    lastHref = location.href;
    await checkRoute();
    window.addEventListener('popstate', routeChanged);
    window.addEventListener('hashchange', routeChanged);
    window.addEventListener('pageshow', routeChanged);
    const navigationApi = (window as Window & { navigation?: EventTarget }).navigation;
    if (navigationApi) {
      navigationApi.addEventListener('navigatesuccess', routeChanged);
    } else if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      const observer = new MutationObserver(() => {
        if (location.href === lastHref || debounceTimer !== undefined) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          routeChanged();
        }, FALLBACK_OBSERVER_DEBOUNCE_MS);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  },
});

export type LocalMeetingMessage = {
  kind: 'meeting_detected_local';
  payload: MeetingDetection;
};
