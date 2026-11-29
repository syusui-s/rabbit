import { createRoot, createSignal } from 'solid-js';

import { RelayConnectionManager, type RelayConnectionState } from '@/nostr/relayConnectionManager';
import usePool from '@/nostr/usePool';

const { manager, version } = createRoot(() => {
  const pool = usePool();

  const manager = new RelayConnectionManager({
    connect: async (url) => {
      const relay = await pool().ensureRelay(url);
      relay.onnotice = (msg: string) => {
        console.error(`NOTICE: ${url}: ${msg}`);
      };
      return relay;
    },
    discard: (url) => pool().discardRelay(url),
  });

  // 状態が変わるたびに増やし、UI から追跡できるようにする
  const [version, setVersion] = createSignal(0);
  manager.subscribe(() => setVersion((v) => v + 1));

  // ネットワーク復帰・タブ復帰時はバックオフを待たずに再接続を試みる
  window.addEventListener('online', () => manager.retryNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') manager.retryNow();
  });

  return { manager, version };
});

const useRelayConnections = () => {
  /** リレーの接続状態。Solid のリアクティブな文脈で呼ぶと状態変化が追跡される */
  const getState = (url: string): RelayConnectionState | undefined => {
    version();
    return manager.getState(url);
  };

  return {
    setRelays: (urls: string[]) => manager.setRelays(urls),
    getState,
    retryNow: (url?: string) => manager.retryNow(url),
    onReconnected: (listener: (url: string) => void) => manager.onReconnected(listener),
  };
};

export default useRelayConnections;
