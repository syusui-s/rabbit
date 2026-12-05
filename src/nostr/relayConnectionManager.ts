import { normalizeURL } from 'nostr-tools/utils';

export type RelayConnectionStatus =
  /** 接続を試行中 */
  | 'connecting'
  /** 接続済み */
  | 'connected'
  /** 切断されており、次の再接続試行を待っている */
  | 'waiting';

export type RelayConnectionState = {
  status: RelayConnectionStatus;
  /** 連続した再接続の失敗回数。接続が安定すると0に戻る */
  attempt: number;
  /** status が 'waiting' のとき、次に再接続を試行する時刻（epoch ミリ秒） */
  nextRetryAt?: number;
};

export type BackoffOptions = {
  baseMs: number;
  maxMs: number;
  factor: number;
  /** 0〜1。待機時間を (1 - jitter) 〜 1 倍の範囲でランダムに短くする */
  jitter: number;
};

export const defaultBackoff: BackoffOptions = {
  baseMs: 1000,
  maxMs: 60_000,
  factor: 2,
  jitter: 0.5,
};

/** 接続がこの時間以上続いたら「安定した」とみなし、失敗回数をリセットする */
export const defaultStableMs = 10_000;

/**
 * 指数バックオフ + ジッターで待機時間を計算する
 *
 * @param attempt 0始まりの試行回数
 */
export const computeBackoff = (
  attempt: number,
  options: BackoffOptions = defaultBackoff,
  random: () => number = Math.random,
): number => {
  const { baseMs, maxMs, factor, jitter } = options;
  const exp = Math.min(maxMs, baseMs * factor ** attempt);
  return Math.round(exp * (1 - jitter * random()));
};

/** AbstractRelay のうちマネージャーが必要とする部分 */
export type ManagedRelay = {
  onclose: (() => void) | null;
  readonly connected: boolean;
};

export type RelayConnectionManagerDeps = {
  /** リレーに接続する。失敗した場合は reject する */
  connect: (url: string) => Promise<ManagedRelay>;
  /**
   * 接続に失敗した・切断された古いリレーオブジェクトを破棄する。
   * AbstractRelay は接続失敗時の Promise をキャッシュしたままになることがあるため、
   * 再接続の前に新しいインスタンスを作り直せるようにする。
   */
  discard: (url: string) => void;
  backoff?: BackoffOptions;
  stableMs?: number;
  now?: () => number;
  random?: () => number;
};

type Entry = {
  url: string;
  state: RelayConnectionState;
  /** connect() 呼び出しごとに増える。古い呼び出しの結果を無視するために使う */
  generation: number;
  everConnected: boolean;
  connectedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * リレーへの接続状態を監視し、切断時に指数バックオフで再接続する。
 *
 * - `setRelays` で渡されたリレーを「接続しておきたいリレー」として管理する
 * - 切断・接続失敗後は待機してから自動で再接続する
 * - 再接続に成功したら `onReconnected` のリスナーを呼ぶ（購読の復元に使う）
 */
export class RelayConnectionManager {
  private readonly entries = new Map<string, Entry>();
  private readonly stateListeners = new Set<() => void>();
  private readonly reconnectListeners = new Set<(url: string) => void>();
  private readonly backoff: BackoffOptions;
  private readonly stableMs: number;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: RelayConnectionManagerDeps) {
    this.backoff = deps.backoff ?? defaultBackoff;
    this.stableMs = deps.stableMs ?? defaultStableMs;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  /** 管理対象のリレーを置き換える。追加されたものは接続を開始し、除かれたものは管理をやめる */
  setRelays(urls: string[]): void {
    const wanted = new Set(urls.map(normalizeURL));

    for (const [url, entry] of this.entries) {
      if (wanted.has(url)) continue;
      this.stopTimer(entry);
      entry.generation += 1; // 進行中の処理の結果を無視させる
      this.entries.delete(url);
    }

    for (const url of wanted) {
      if (this.entries.has(url)) continue;
      const entry: Entry = {
        url,
        state: { status: 'connecting', attempt: 0 },
        generation: 0,
        everConnected: false,
      };
      this.entries.set(url, entry);
      void this.attemptConnect(entry);
    }

    this.notifyState();
  }

  getState(url: string): RelayConnectionState | undefined {
    return this.entries.get(normalizeURL(url))?.state;
  }

  /** 待機中のリレーをバックオフを待たずに今すぐ再接続する（オンライン復帰時など） */
  retryNow(url?: string): void {
    const targets =
      url != null ? [this.entries.get(normalizeURL(url))] : Array.from(this.entries.values());

    for (const entry of targets) {
      if (entry == null || entry.state.status !== 'waiting') continue;
      this.stopTimer(entry);
      entry.state = { status: 'connecting', attempt: 0 };
      this.deps.discard(entry.url);
      void this.attemptConnect(entry);
    }
    this.notifyState();
  }

  /** 状態が変化したときに呼ばれるリスナーを登録する。解除関数を返す */
  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** 切断後の再接続に成功したときに呼ばれるリスナーを登録する。解除関数を返す */
  onReconnected(listener: (url: string) => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.stopTimer(entry);
      entry.generation += 1;
    }
    this.entries.clear();
    this.stateListeners.clear();
    this.reconnectListeners.clear();
  }

  private async attemptConnect(entry: Entry): Promise<void> {
    entry.generation += 1;
    const generation = entry.generation;
    const isStale = () => entry.generation !== generation || this.entries.get(entry.url) !== entry;

    try {
      const relay = await this.deps.connect(entry.url);
      if (isStale()) return;

      const wasReconnect = entry.everConnected;
      entry.everConnected = true;
      entry.connectedAt = this.now();
      entry.state = { status: 'connected', attempt: entry.state.attempt };
      relay.onclose = () => {
        if (isStale()) return;
        this.handleDisconnected(entry);
      };
      this.notifyState();

      // connect() の完了から onclose 登録までの間に切れていた場合
      if (!relay.connected) {
        this.handleDisconnected(entry);
        return;
      }

      if (wasReconnect) {
        this.reconnectListeners.forEach((listener) => listener(entry.url));
      }
    } catch (err) {
      if (isStale()) return;
      console.warn(`failed to connect to ${entry.url}`, err);
      this.handleDisconnected(entry);
    }
  }

  private handleDisconnected(entry: Entry): void {
    if (entry.timer != null) return; // すでに再接続待ち

    let attempt = entry.state.attempt;
    if (entry.connectedAt != null && this.now() - entry.connectedAt >= this.stableMs) {
      attempt = 0; // 十分長く繋がっていたので、失敗の連続ではない
    }
    entry.connectedAt = undefined;

    const delay = computeBackoff(attempt, this.backoff, this.random);
    entry.state = { status: 'waiting', attempt: attempt + 1, nextRetryAt: this.now() + delay };
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.state = { status: 'connecting', attempt: entry.state.attempt };
      this.deps.discard(entry.url);
      this.notifyState();
      void this.attemptConnect(entry);
    }, delay);
    this.notifyState();
  }

  private stopTimer(entry: Entry): void {
    if (entry.timer != null) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private notifyState(): void {
    this.stateListeners.forEach((listener) => listener());
  }
}
