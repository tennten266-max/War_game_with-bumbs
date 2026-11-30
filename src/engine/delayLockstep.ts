// src/engine/delayLockstep.ts
import {
  SimulationState,
  SimulationConfig,
  PlayerInput,
  NEUTRAL_INPUT,
  createInitialState,
  stepSimulation,
} from './gameSimulation';

export interface FrameInputBundleItem {
  f: number;
  dx: number;
  dy: number;
  b: number; // 0 or 1 (compact serialization)
}

export interface LockstepSendCallbacks {
  sendFrameInputs: (items: FrameInputBundleItem[]) => void;
  requestMissingInputs: (fromFrame: number) => void;
}

export interface LockstepOptions {
  role: 'host' | 'guest';
  delayFrames?: number; // デフォルト 4フレーム (30Hzで約133ms)
  redundancyWindow?: number; // パケットに含める過去フレーム数（パケットロス自動回復用）
  config: SimulationConfig;
  callbacks: LockstepSendCallbacks;
}

export interface TickResult {
  advanced: boolean;
  stalled: boolean;
  state: SimulationState;
  prevState: SimulationState;
  stallCount: number;
}

/**
 * ディレイ方式ロックステップエンジン（Delay-Based Lockstep Netcode）
 *
 * - ローカル入力は `currentFrame + delayFrames` に予約され、相手へ送信される。
 * - 毎パケットに直近数フレーム分の入力を冗長同梱（スライディングウィンドウ）し、
 *   一時的なパケットロスや順序逆転を自動修復する。
 * - 相手の現在フレーム入力が未到着の場合はフレームを進行させず待機（ストール）し、
 *   必要に応じて再送要求 (INPUT_REQ) を送ることで、100%デシンクなしの同期を保証する。
 */
export class DelayLockstepEngine {
  private role: 'host' | 'guest';
  private delayFrames: number;
  private redundancyWindow: number;
  private config: SimulationConfig;
  private callbacks: LockstepSendCallbacks;

  private prevState: SimulationState;
  private state: SimulationState;

  // frame -> PlayerInput
  private localInputs: Map<number, PlayerInput> = new Map();
  private remoteInputs: Map<number, PlayerInput> = new Map();

  // 次にローカル入力を確定・送信すべき最大フレーム番号
  private nextScheduledLocalFrame: number = 0;

  // ストール（相手入力待ち）統計
  private consecutiveStalls: number = 0;
  private totalStalls: number = 0;
  private lastReqTimeMs: number = 0;

  // 次のスケジュールフレームで消費される爆弾ボタン押下フラグ（連打取りこぼし防止）
  private pendingBombPress: boolean = false;

  // 最新のパッド移動入力（量子化済み -100..100）
  private currentDx: number = 0;
  private currentDy: number = 0;

  constructor(options: LockstepOptions) {
    this.role = options.role;
    this.delayFrames = Math.max(1, options.delayFrames ?? 4);
    this.redundancyWindow = Math.max(1, options.redundancyWindow ?? 6);
    this.config = { ...options.config };
    this.callbacks = options.callbacks;

    this.prevState = createInitialState();
    this.state = createInitialState();
    this.seedInitialDelayFrames();
  }

  /**
   * 最初の delayFrames 分 (0 .. delayFrames-1) をニュートラル入力で初期化し、
   * ゲーム開始直後からスムーズに進行できるようにする。
   */
  private seedInitialDelayFrames(): void {
    this.localInputs.clear();
    this.remoteInputs.clear();
    for (let f = 0; f < this.delayFrames; f++) {
      this.localInputs.set(f, { ...NEUTRAL_INPUT });
      this.remoteInputs.set(f, { ...NEUTRAL_INPUT });
    }
    this.nextScheduledLocalFrame = this.delayFrames;
    this.consecutiveStalls = 0;
    this.pendingBombPress = false;
    this.currentDx = 0;
    this.currentDy = 0;
    this.lastReqTimeMs = 0;
  }

  /**
   * リマッチ（再戦）時の完全リセット
   */
  public reset(newConfig?: SimulationConfig): void {
    if (newConfig) {
      this.config = { ...newConfig };
    }
    this.prevState = createInitialState();
    this.state = createInitialState();
    this.totalStalls = 0;
    this.seedInitialDelayFrames();
  }

  public updateConfig(config: SimulationConfig): void {
    this.config = { ...config };
  }

  /**
   * 現在のローカル移動入力を設定 (-100 〜 100 の量子化整数)
   */
  public setLocalMove(dx: number, dy: number): void {
    this.currentDx = Math.max(-100, Math.min(100, Math.round(dx)));
    this.currentDy = Math.max(-100, Math.min(100, Math.round(dy)));
  }

  /**
   * 爆弾設置ボタンが押されたことを記録（次の入力フレームで確実に消費）
   */
  public queueBombPress(): void {
    this.pendingBombPress = true;
  }

  /**
   * 相手からのフレーム入力バンドルを受信
   */
  public receiveRemoteInputs(items: FrameInputBundleItem[]): void {
    for (const item of items) {
      if (typeof item.f !== 'number' || item.f < 0) continue;
      // 既に実行済みの古いフレームは無視（上書きしない）
      if (item.f < this.state.frame) continue;
      if (!this.remoteInputs.has(item.f)) {
        this.remoteInputs.set(item.f, {
          dx: Math.max(-100, Math.min(100, Math.round(item.dx))),
          dy: Math.max(-100, Math.min(100, Math.round(item.dy))),
          placeBomb: Boolean(item.b),
        });
      }
    }
  }

  /**
   * 相手からの再送要求 (INPUT_REQ) を処理し、指定フレーム以降のローカル入力を再送する
   */
  public handleInputRequest(fromFrame: number): void {
    const start = Math.max(0, fromFrame);
    const items: FrameInputBundleItem[] = [];
    for (let f = start; f < this.nextScheduledLocalFrame; f++) {
      const inp = this.localInputs.get(f);
      if (inp) {
        items.push({ f, dx: inp.dx, dy: inp.dy, b: inp.placeBomb ? 1 : 0 });
      }
      // 1回の再送は最大20フレーム分に制限
      if (items.length >= 20) break;
    }
    if (items.length > 0) {
      this.callbacks.sendFrameInputs(items);
    }
  }

  /**
   * 1ティック分の進行を試みる。
   * - ローカル入力を `currentFrame + delayFrames` まで確定・送信する。
   * - 相手の `currentFrame` 入力が揃っていれば1フレーム進める。
   * - 未到着なら進行を止めて待機し、必要なら再送要求を送る。
   */
  public tick(nowMs: number): TickResult {
    const currentFrame = this.state.frame;
    const targetScheduleFrame = currentFrame + this.delayFrames;

    // 1. まだ予約されていないローカルフレームを予約＆冗長バンドル送信
    if (this.nextScheduledLocalFrame <= targetScheduleFrame) {
      while (this.nextScheduledLocalFrame <= targetScheduleFrame) {
        const inputForFrame: PlayerInput = {
          dx: this.currentDx,
          dy: this.currentDy,
          placeBomb: this.pendingBombPress,
        };
        this.pendingBombPress = false;
        this.localInputs.set(this.nextScheduledLocalFrame, inputForFrame);
        this.nextScheduledLocalFrame++;
      }

      // 直近 redundancyWindow フレーム分をまとめて送信（パケロス自動修復）
      const latestFrame = this.nextScheduledLocalFrame - 1;
      const startFrame = Math.max(0, latestFrame - this.redundancyWindow + 1);
      const bundle: FrameInputBundleItem[] = [];
      for (let f = startFrame; f <= latestFrame; f++) {
        const inp = this.localInputs.get(f);
        if (inp) {
          bundle.push({ f, dx: inp.dx, dy: inp.dy, b: inp.placeBomb ? 1 : 0 });
        }
      }
      if (bundle.length > 0) {
        this.callbacks.sendFrameInputs(bundle);
      }
    }

    // 2. 現在フレームの双方の入力が揃っているか確認
    const localInput = this.localInputs.get(currentFrame);
    const remoteInput = this.remoteInputs.get(currentFrame);

    if (!localInput || !remoteInput) {
      // ストール（相手の入力待ち）
      this.consecutiveStalls++;
      this.totalStalls++;

      // 120msごとに再送要求を送信（パケロス時のデッドロック完全防止）
      if (nowMs - this.lastReqTimeMs >= 120) {
        this.lastReqTimeMs = nowMs;
        this.callbacks.requestMissingInputs(currentFrame);
      }

      return {
        advanced: false,
        stalled: true,
        state: this.state,
        prevState: this.prevState,
        stallCount: this.consecutiveStalls,
      };
    }

    // 3. 双方の入力が揃ったので決定論的シミュレーションを1フレーム進める
    this.consecutiveStalls = 0;
    this.prevState = this.state;

    const p1Input = this.role === 'host' ? localInput : remoteInput;
    const p2Input = this.role === 'host' ? remoteInput : localInput;

    this.state = stepSimulation(this.state, p1Input, p2Input, this.config);

    // 4. 古い入力履歴のメモリ解放（再送用に直近60フレーム＝2秒分は保持）
    const pruneBefore = this.state.frame - 60;
    if (pruneBefore > 0) {
      this.localInputs.delete(pruneBefore);
      this.remoteInputs.delete(pruneBefore);
    }

    return {
      advanced: true,
      stalled: false,
      state: this.state,
      prevState: this.prevState,
      stallCount: 0,
    };
  }

  public getState(): SimulationState {
    return this.state;
  }

  public getPrevState(): SimulationState {
    return this.prevState;
  }

  public getDelayFrames(): number {
    return this.delayFrames;
  }

  public getStats() {
    return {
      frame: this.state.frame,
      consecutiveStalls: this.consecutiveStalls,
      totalStalls: this.totalStalls,
      bufferedRemoteFrames: Math.max(0, this.getHighestRemoteFrame() - this.state.frame),
    };
  }

  private getHighestRemoteFrame(): number {
    let max = this.state.frame - 1;
    for (const f of this.remoteInputs.keys()) {
      if (f > max) max = f;
    }
    return max;
  }
}
