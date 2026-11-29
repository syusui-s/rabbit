import assert from 'assert';

import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import {
  computeBackoff,
  defaultBackoff,
  RelayConnectionManager,
  type ManagedRelay,
} from '@/nostr/relayConnectionManager';

describe('computeBackoff', () => {
  const noJitter = { ...defaultBackoff, jitter: 0 };

  it('should grow exponentially', () => {
    assert.deepStrictEqual(
      [0, 1, 2, 3].map((n) => computeBackoff(n, noJitter)),
      [1000, 2000, 4000, 8000],
    );
  });

  it('should be capped by maxMs', () => {
    assert.strictEqual(computeBackoff(20, noJitter), noJitter.maxMs);
  });

  it('should shorten the delay by jitter', () => {
    assert.strictEqual(
      computeBackoff(0, defaultBackoff, () => 1),
      500,
    );
    assert.strictEqual(
      computeBackoff(0, defaultBackoff, () => 0),
      1000,
    );
  });
});

describe('RelayConnectionManager', () => {
  const url = 'wss://relay.example.com';
  const normalized = 'wss://relay.example.com/';

  type FakeRelay = ManagedRelay & { connected: boolean };

  let relays: FakeRelay[];
  let connectResults: Array<'ok' | 'fail'>;
  let discard: ReturnType<typeof vi.fn<(url: string) => void>>;
  let manager: RelayConnectionManager;

  const createManager = () =>
    new RelayConnectionManager({
      connect: () => {
        if (connectResults.shift() === 'fail') return Promise.reject(new Error('refused'));
        const relay: FakeRelay = { connected: true, onclose: null };
        relays.push(relay);
        return Promise.resolve(relay);
      },
      discard,
      backoff: { baseMs: 1000, maxMs: 8000, factor: 2, jitter: 0 },
      stableMs: 10_000,
    });

  const disconnect = (relay: FakeRelay) => {
    relay.connected = false;
    relay.onclose?.();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    relays = [];
    connectResults = [];
    discard = vi.fn();
    manager = createManager();
  });

  afterEach(() => {
    manager.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should connect to relays that are set', async () => {
    connectResults = ['ok'];
    manager.setRelays([url]);
    assert.strictEqual(manager.getState(url)?.status, 'connecting');
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(manager.getState(url)?.status, 'connected');
  });

  it('should reconnect after the relay is closed', async () => {
    connectResults = ['ok', 'ok'];
    const reconnected = vi.fn();
    manager.onReconnected(reconnected);
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(reconnected.mock.calls.length, 0); // 初回接続では呼ばれない

    disconnect(relays[0]);
    assert.strictEqual(manager.getState(url)?.status, 'waiting');

    await vi.advanceTimersByTimeAsync(1000);
    assert.strictEqual(manager.getState(url)?.status, 'connected');
    assert.deepStrictEqual(reconnected.mock.calls, [[normalized]]);
    assert.deepStrictEqual(discard.mock.calls, [[normalized]]);
  });

  it('should back off exponentially while connections keep failing', async () => {
    connectResults = ['fail', 'fail', 'fail', 'ok'];
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(manager.getState(url)?.attempt, 1);

    await vi.advanceTimersByTimeAsync(999);
    assert.strictEqual(manager.getState(url)?.status, 'waiting');
    await vi.advanceTimersByTimeAsync(1); // 1000ms 経過 → 2回目の試行（失敗）
    assert.strictEqual(manager.getState(url)?.attempt, 2);

    await vi.advanceTimersByTimeAsync(1999);
    assert.strictEqual(manager.getState(url)?.status, 'waiting');
    await vi.advanceTimersByTimeAsync(1); // 2000ms 経過 → 3回目の試行（失敗）
    assert.strictEqual(manager.getState(url)?.attempt, 3);

    await vi.advanceTimersByTimeAsync(4000); // → 4回目の試行（成功）
    assert.strictEqual(manager.getState(url)?.status, 'connected');
  });

  it('should reset the attempt count only after the connection became stable', async () => {
    connectResults = ['ok', 'ok', 'ok'];
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);

    // すぐ切れる → 失敗が続いているとみなす
    disconnect(relays[0]);
    assert.strictEqual(manager.getState(url)?.attempt, 1);
    await vi.advanceTimersByTimeAsync(1000);
    disconnect(relays[1]);
    assert.strictEqual(manager.getState(url)?.attempt, 2);

    // 安定した後に切れる → リセットされる
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(10_000);
    disconnect(relays[2]);
    assert.strictEqual(manager.getState(url)?.attempt, 1);
  });

  it('should retry immediately on retryNow', async () => {
    connectResults = ['fail', 'ok'];
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(manager.getState(url)?.status, 'waiting');

    manager.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(manager.getState(url)?.status, 'connected');
  });

  it('should stop managing relays that were removed', async () => {
    connectResults = ['ok', 'ok'];
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);

    disconnect(relays[0]);
    manager.setRelays([]);
    assert.strictEqual(manager.getState(url), undefined);

    await vi.advanceTimersByTimeAsync(60_000);
    assert.strictEqual(relays.length, 1); // 再接続されていない
  });

  it('should normalize urls', async () => {
    connectResults = ['ok'];
    manager.setRelays(['wss://relay.example.com/']);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(manager.getState('wss://relay.example.com')?.status, 'connected');
  });

  it('should notify state listeners', async () => {
    connectResults = ['ok'];
    const listener = vi.fn();
    manager.subscribe(listener);
    manager.setRelays([url]);
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(listener.mock.calls.length >= 2);
  });
});
