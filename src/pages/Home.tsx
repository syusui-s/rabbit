import { createEffect, type Component, onError } from 'solid-js';

import Columns from '@/components/column/Columns';
import GlobalModal from '@/components/modal/GlobalModal';
import SideBar from '@/components/SideBar';
import useConfig from '@/core/useConfig';
import { useMountShortcutKeys } from '@/hooks/useShortcutKeys';
import usePubkey from '@/nostr/usePubkey';
import useRelayConnections from '@/nostr/useRelayConnections';

const Home: Component = () => {
  useMountShortcutKeys();

  const { config, initializeColumns } = useConfig();
  const pubkey = usePubkey();

  const { setRelays } = useRelayConnections();

  createEffect(() => {
    setRelays(config().relayUrls);
  });

  createEffect(() => {
    // pubkeyが得られてはじめてカラムを初期化できる
    const p = pubkey();
    if (p != null) {
      initializeColumns({ pubkey: p });
    }
  });

  onError((err) => {
    console.error('uncaught error: ', err);
  });

  return (
    <div class="absolute inset-0 flex h-dvh w-screen touch-manipulation flex-row overflow-hidden">
      <SideBar />
      <Columns />
      <GlobalModal />
    </div>
  );
};

export default Home;
