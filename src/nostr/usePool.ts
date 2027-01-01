import { createRoot, createSignal } from 'solid-js';

import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import { type AbstractRelay } from 'nostr-tools/abstract-relay';
import { normalizeURL } from 'nostr-tools/utils';
import { setNostrWasm, verifyEvent } from 'nostr-tools/wasm';
import { initNostrWasm } from 'nostr-wasm';

// Browsers open WebSockets to the same IP address one at a time, so with many relays
// behind one host the last ones can take longer than the nostr-tools default (4.4s).
const CONNECTION_TIMEOUT_MS = 15000;

class Pool extends AbstractSimplePool {
  override ensureRelay(url: string): Promise<AbstractRelay> {
    return super.ensureRelay(url, { connectionTimeout: CONNECTION_TIMEOUT_MS });
  }

  getRelay(relayUrl: string): AbstractRelay | undefined {
    return this.relays.get(normalizeURL(relayUrl));
  }
}

initNostrWasm()
  .then(setNostrWasm)
  .catch((err) => console.error(err));

const createPool = () => {
  const newPool = new Pool({ verifyEvent });
  newPool.trackRelays = true;
  return newPool;
};

const [pool] = createRoot(() => createSignal<Pool>(createPool()));

const usePool = () => pool;

export default usePool;
