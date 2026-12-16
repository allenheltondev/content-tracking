import { useSyncExternalStore } from 'react';

// Talks to the Booked Chrome extension from the dashboard. The page cannot
// call an extension directly, so it posts to its own window and the
// extension's dashboard script relays the message and posts the answer back.

const CHANNEL = 'booked:bridge';
const MARKER = 'data-booked-extension';
const TIMEOUT_MS = 8000;

export interface HashnodeDraft {
  title: string | null;
  subtitle: string | null;
  body: string;
  tags: string[];
  canonicalUrl: string | null;
}

export interface BridgeResult {
  ok?: boolean;
  error?: string;
}

function installed(): boolean {
  return document.documentElement.hasAttribute(MARKER);
}

// True once the extension's script has announced itself on this page. It loads
// after the app does, so this starts false and flips when "ready" arrives.
export function useExtensionInstalled(): boolean {
  return useSyncExternalStore(subscribeReady, installed, () => false);
}

function subscribeReady(onChange: () => void): () => void {
  const onMessage = (event: MessageEvent): void => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (event.data?.channel === CHANNEL && event.data?.direction === 'ready') onChange();
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

// Asks the extension to open a new Hashnode draft and fill it in.
export function openHashnodeDraft(draft: HashnodeDraft): Promise<BridgeResult> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve) => {
    const finish = (result: BridgeResult): void => {
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(result);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (data?.channel !== CHANNEL || data.direction !== 'response' || data.id !== id) return;
      finish((data.result as BridgeResult) ?? { error: 'The extension did not answer.' });
    };
    const timer = window.setTimeout(
      () => finish({ error: 'The extension did not answer. Reload this page and try again.' }),
      TIMEOUT_MS,
    );
    window.addEventListener('message', onMessage);
    window.postMessage(
      { channel: CHANNEL, direction: 'request', type: 'hashnodeDraft', id, draft },
      window.location.origin,
    );
  });
}
