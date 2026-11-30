// src/components/GameCanvas.tsx
'use client';

import { useRef, useEffect, useState, useCallback, forwardRef, useImperativeHandle } from 'react';
import { useRouter } from 'next/navigation';
import { Vector2D, Bomb, GameMessage } from '@/types/game';
import { useWebRTCContext } from '@/context/WebRTCContext';
import { computeCpuAction } from '@/utils/cpuAI';
import {
  TICK_MS,
  SimulationState,
  createInitialState,
  stepSimulation,
  quantizeInput,
  NEUTRAL_INPUT,
} from '@/engine/gameSimulation';
import { DelayLockstepEngine } from '@/engine/delayLockstep';

export interface GameCanvasHandle {
  handleMoveInput: (vector: Vector2D) => void;
  placeBomb: () => void;
}

const DELAY_FRAMES = 4; // 30Hz × 4フレーム = 約133ms ディレイ方式バッファ

const GameCanvas = forwardRef<GameCanvasHandle>((_, ref) => {
  const router = useRouter();
  const {
    isCpuMode,
    role,
    bombMode,
    bombInterval,
    playerName,
    opponentName,
    isConnected,
    leaveRoom,
    sendMessage,
    onMessage,
  } = useWebRTCContext();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const currentRole: 'host' | 'guest' = role || 'host';

  const [p1Hp, setP1Hp] = useState<number>(3);
  const [p2Hp, setP2Hp] = useState<number>(3);
  const [gameState, setGameState] = useState<'PLAYING' | 'WIN' | 'LOSE' | 'DRAW'>('PLAYING');
  const [isSyncStalled, setIsSyncStalled] = useState<boolean>(false);

  // タイムアウト・切断検知状態
  const [timeoutReason, setTimeoutReason] = useState<'INACTIVE' | 'DISCONNECTED' | null>(null);
  const [timeoutMessage, setTimeoutMessage] = useState<string>('相手の動きがみられないため、ゲームを終了します。');
  const [countdown, setCountdown] = useState<number>(3);

  // Ref同期（アニメーションループ内で最新値を参照）
  const p1HpRef = useRef<number>(3);
  const p2HpRef = useRef<number>(3);
  const gameStateRef = useRef<'PLAYING' | 'WIN' | 'LOSE' | 'DRAW'>('PLAYING');
  const timeoutReasonRef = useRef<'INACTIVE' | 'DISCONNECTED' | null>(null);
  const isSyncStalledRef = useRef<boolean>(false);

  // ディレイ方式ロックステップエンジン（オンライン2P用）
  const engineRef = useRef<DelayLockstepEngine | null>(null);

  // CPU対戦用決定論的状態
  const cpuPrevStateRef = useRef<SimulationState>(createInitialState());
  const cpuStateRef = useRef<SimulationState>(createInitialState());
  const cpuLocalMoveRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const cpuPendingBombRef = useRef<boolean>(false);
  const lastCpuBombTimeRef = useRef<number>(0);

  // タイムアウト・通信監視用タイマー
  const lastOpponentPacketTimeRef = useRef<number>(Date.now());
  const lastMyActionTimeRef = useRef<number>(Date.now());
  const gameMountedTimeRef = useRef<number>(Date.now());

  // 表示名
  const p1DisplayName = currentRole === 'host' ? (playerName || '1P (Host)') : (opponentName || '1P (Host)');
  const p2DisplayName = currentRole === 'guest' ? (playerName || '2P (Guest)') : (opponentName || '2P (Guest)');

  // エンジン初期化（オンラインモード時）
  useEffect(() => {
    if (isCpuMode) {
      engineRef.current = null;
      return;
    }

    const engine = new DelayLockstepEngine({
      role: currentRole,
      delayFrames: DELAY_FRAMES,
      redundancyWindow: 6,
      config: { bombMode, bombInterval },
      callbacks: {
        sendFrameInputs: (items) => {
          sendMessage({ type: 'FRAME_INPUT', items });
        },
        requestMissingInputs: (fromFrame) => {
          sendMessage({ type: 'INPUT_REQ', fromFrame });
        },
      },
    });
    engineRef.current = engine;

    return () => {
      engineRef.current = null;
    };
    // bombMode / bombInterval の変更時は updateConfig で反映し、エンジン自体は再生成しない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCpuMode, currentRole, sendMessage]);

  useEffect(() => {
    engineRef.current?.updateConfig({ bombMode, bombInterval });
  }, [bombMode, bombInterval]);

  // ゲーム状態リセット（再戦時）
  const resetGame = useCallback(() => {
    const fresh = createInitialState();
    cpuPrevStateRef.current = fresh;
    cpuStateRef.current = fresh;
    cpuLocalMoveRef.current = { dx: 0, dy: 0 };
    cpuPendingBombRef.current = false;
    lastCpuBombTimeRef.current = 0;

    engineRef.current?.reset({ bombMode, bombInterval });

    p1HpRef.current = 3;
    p2HpRef.current = 3;
    setP1Hp(3);
    setP2Hp(3);

    gameStateRef.current = 'PLAYING';
    setGameState('PLAYING');

    timeoutReasonRef.current = null;
    setTimeoutReason(null);

    isSyncStalledRef.current = false;
    setIsSyncStalled(false);

    const now = Date.now();
    lastOpponentPacketTimeRef.current = now;
    lastMyActionTimeRef.current = now;
    gameMountedTimeRef.current = now;
  }, [bombMode, bombInterval]);

  // 通信メッセージの受信処理（オンライン対戦時）
  useEffect(() => {
    if (isCpuMode) return;

    const unsubscribe = onMessage((data: GameMessage) => {
      if (!data || typeof data !== 'object') return;
      lastOpponentPacketTimeRef.current = Date.now();

      if (data.type === 'FRAME_INPUT' && Array.isArray(data.items)) {
        engineRef.current?.receiveRemoteInputs(data.items);
        return;
      }

      if (data.type === 'INPUT_REQ' && typeof data.fromFrame === 'number') {
        engineRef.current?.handleInputRequest(data.fromFrame);
        return;
      }

      if (data.type === 'RETRY' || data.type === 'SYNC_RESET') {
        resetGame();
        return;
      }

      if (data.type === 'TIMEOUT_DISCONNECT') {
        timeoutReasonRef.current = 'INACTIVE';
        setTimeoutReason('INACTIVE');
        setTimeoutMessage(data.reason || '10秒以上無操作だったため、対戦を終了しました。');
        return;
      }

      if (
        data.type === 'RETURN_TO_LOBBY' ||
        data.type === 'LEAVE_ROOM' ||
        data.type === 'ROOM_DISBANDED' ||
        data.type === 'DISCONNECT'
      ) {
        timeoutReasonRef.current = 'DISCONNECTED';
        setTimeoutReason('DISCONNECTED');
        setTimeoutMessage(
          data.reason ||
            (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。')
        );
      }
    });

    return unsubscribe;
  }, [isCpuMode, onMessage, resetGame]);

  // 10秒無操作・通信切断監視タイマー
  useEffect(() => {
    if (isCpuMode) return;

    const checkInterval = setInterval(() => {
      if (gameStateRef.current !== 'PLAYING' || timeoutReasonRef.current !== null) return;
      const now = Date.now();

      // 試合開始直後の5秒間は猶予期間
      if (now - gameMountedTimeRef.current < 5000) return;

      // 1. 自機の10秒無操作検知
      if (now - lastMyActionTimeRef.current >= 10000) {
        const msg = '10秒以上操作がなかったため、対戦を終了しました。';
        sendMessage({ type: 'TIMEOUT_DISCONNECT', reason: msg });
        timeoutReasonRef.current = 'INACTIVE';
        setTimeoutReason('INACTIVE');
        setTimeoutMessage(msg);
        return;
      }

      // 2. 相手からのパケット完全途絶検知 (10秒)
      if (now - lastOpponentPacketTimeRef.current >= 10000) {
        const msg = '相手との通信が途絶えたため、対戦を終了しました。';
        timeoutReasonRef.current = 'DISCONNECTED';
        setTimeoutReason('DISCONNECTED');
        setTimeoutMessage(msg);
        return;
      }

      // 3. 接続状態フラグ切断検知
      if (!isConnected) {
        timeoutReasonRef.current = 'DISCONNECTED';
        setTimeoutReason('DISCONNECTED');
        setTimeoutMessage('相手との接続が切断されました。');
      }
    }, 500);

    return () => clearInterval(checkInterval);
  }, [isCpuMode, isConnected, sendMessage]);

  // タイムアウト発生時の自動リダイレクトカウントダウン（3秒後に初期画面へ遷移）
  useEffect(() => {
    if (!timeoutReason) return;

    setCountdown(3);
    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          if (!isCpuMode) {
            leaveRoom('タイムアウトにより対戦を終了しました。');
          }
          router.push('/');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [timeoutReason, router, leaveRoom, isCpuMode]);

  // 移動入力ハンドラ（バーチャルパッドから毎フレーム呼ばれる）
  const handleMoveInput = useCallback(
    (vector: Vector2D) => {
      if (gameStateRef.current !== 'PLAYING' || timeoutReasonRef.current !== null) return;

      const isMoving = Math.abs(vector.x) > 0.01 || Math.abs(vector.y) > 0.01;
      if (isMoving) {
        lastMyActionTimeRef.current = Date.now();
      }

      const q = quantizeInput(vector.x, vector.y, false);
      if (isCpuMode) {
        cpuLocalMoveRef.current = { dx: q.dx, dy: q.dy };
      } else {
        engineRef.current?.setLocalMove(q.dx, q.dy);
      }
    },
    [isCpuMode]
  );

  // 爆弾設置ハンドラ
  const placeBomb = useCallback(() => {
    if (gameStateRef.current !== 'PLAYING' || timeoutReasonRef.current !== null) return;
    lastMyActionTimeRef.current = Date.now();

    if (isCpuMode) {
      cpuPendingBombRef.current = true;
    } else {
      engineRef.current?.queueBombPress();
    }
  }, [isCpuMode]);

  // ① 同じルールで即時再戦
  const handleRetry = () => {
    resetGame();
    if (!isCpuMode) {
      sendMessage({ type: 'SYNC_RESET', bombMode, bombInterval });
    }
  };

  // ② 設定を変えて再戦（ロビーに戻る）
  const handleReturnToLobby = () => {
    if (!isCpuMode) {
      leaveRoom('相手がロビーに戻りました。');
    }
    router.push('/');
  };

  // ③ 部屋を解散してホームへ
  const handleLeaveGame = () => {
    if (!isCpuMode) {
      leaveRoom(currentRole === 'host' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。');
    }
    router.push('/');
  };

  const handleReturnHome = () => {
    if (!isCpuMode) {
      leaveRoom('相手が部屋を退出しました。');
    }
    router.push('/');
  };

  useImperativeHandle(ref, () => ({
    handleMoveInput,
    placeBomb,
  }));

  // 固定ティック（30Hzディレイ方式ロックステップ）＋ 60fps補間描画ループ
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animId: number;
    let lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let accumulator = 0;

    const syncHudFromState = (sim: SimulationState) => {
      if (sim.p1.hp !== p1HpRef.current) {
        p1HpRef.current = sim.p1.hp;
        setP1Hp(sim.p1.hp);
      }
      if (sim.p2.hp !== p2HpRef.current) {
        p2HpRef.current = sim.p2.hp;
        setP2Hp(sim.p2.hp);
      }
      if (sim.status !== 'PLAYING' && gameStateRef.current === 'PLAYING') {
        let result: 'WIN' | 'LOSE' | 'DRAW' = 'DRAW';
        if (sim.status === 'HOST_WIN') {
          result = currentRole === 'host' ? 'WIN' : 'LOSE';
        } else if (sim.status === 'GUEST_WIN') {
          result = currentRole === 'guest' ? 'WIN' : 'LOSE';
        }
        gameStateRef.current = result;
        setGameState(result);
      }
    };

    const render = () => {
      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dt = Math.min(TICK_MS * 3, Math.max(0, nowPerf - lastTime));
      lastTime = nowPerf;

      let prevState: SimulationState;
      let currState: SimulationState;
      let stalledNow = false;

      if (timeoutReasonRef.current === null) {
        accumulator += dt;

        while (accumulator >= TICK_MS) {
          if (isCpuMode) {
            const prev = cpuStateRef.current;
            const nowMs = Date.now();

            // CPU AI用に SimBomb を Bomb 形式へ変換
            const aiBombs: Bomb[] = prev.bombs.map((b) => ({
              id: b.id,
              x: b.x,
              y: b.y,
              owner: b.owner,
              createdAt: nowMs - (prev.frame - b.placedFrame) * TICK_MS,
              armTime: (b.explodeFrame - b.placedFrame) * TICK_MS,
              radius: b.radius,
            }));

            const cpuAction =
              prev.status === 'PLAYING'
                ? computeCpuAction({
                    cpuPos: { x: prev.p2.x, y: prev.p2.y },
                    playerPos: { x: prev.p1.x, y: prev.p1.y },
                    bombs: aiBombs,
                    bombMode,
                    lastCpuBombTime: lastCpuBombTimeRef.current,
                    now: nowMs,
                  })
                : { moveVector: { x: 0, y: 0 }, shouldPlaceBomb: false };

            if (cpuAction.shouldPlaceBomb && bombMode === 'manual') {
              lastCpuBombTimeRef.current = nowMs;
            }

            const p1Inp = {
              dx: cpuLocalMoveRef.current.dx,
              dy: cpuLocalMoveRef.current.dy,
              placeBomb: cpuPendingBombRef.current,
            };
            cpuPendingBombRef.current = false;

            // CPU速度を元の約80%に調整
            const p2Inp = quantizeInput(
              cpuAction.moveVector.x * 0.8,
              cpuAction.moveVector.y * 0.8,
              cpuAction.shouldPlaceBomb
            );

            cpuPrevStateRef.current = prev;
            cpuStateRef.current = stepSimulation(prev, p1Inp, p2Inp, { bombMode, bombInterval });
            syncHudFromState(cpuStateRef.current);
            accumulator -= TICK_MS;
          } else {
            const engine = engineRef.current;
            if (!engine) break;

            const tickRes = engine.tick(nowPerf);
            if (tickRes.stalled) {
              stalledNow = true;
              // ストール中はアキュムレータを1ティック分にとどめ、復帰時の急加速を防ぐ
              accumulator = TICK_MS;
              if (tickRes.stallCount >= 8 && !isSyncStalledRef.current) {
                isSyncStalledRef.current = true;
                setIsSyncStalled(true);
              }
              break;
            } else {
              if (isSyncStalledRef.current) {
                isSyncStalledRef.current = false;
                setIsSyncStalled(false);
              }
              syncHudFromState(tickRes.state);
              accumulator -= TICK_MS;
            }
          }
        }
      }

      if (isCpuMode) {
        prevState = cpuPrevStateRef.current;
        currState = cpuStateRef.current;
      } else {
        const engine = engineRef.current;
        prevState = engine ? engine.getPrevState() : createInitialState();
        currState = engine ? engine.getState() : createInitialState();
      }

      // 60fps 描画用補間係数 (0.0 〜 1.0)
      const alpha = stalledNow ? 1 : Math.min(1, Math.max(0, accumulator / TICK_MS));

      const drawP1 = {
        x: prevState.p1.x + (currState.p1.x - prevState.p1.x) * alpha,
        y: prevState.p1.y + (currState.p1.y - prevState.p1.y) * alpha,
      };
      const drawP2 = {
        x: prevState.p2.x + (currState.p2.x - prevState.p2.x) * alpha,
        y: prevState.p2.y + (currState.p2.y - prevState.p2.y) * alpha,
      };

      // Canvas 描画
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // 背景グリッド
      ctx.strokeStyle = '#1F2937';
      ctx.lineWidth = 1;
      for (let x = 0; x < canvas.width; x += 40) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      for (let y = 0; y < canvas.height; y += 40) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
        ctx.stroke();
      }

      // 爆弾描画
      for (const bomb of currState.bombs) {
        const elapsedFrames = currState.frame - bomb.placedFrame;
        const isRed = Math.floor(elapsedFrames / 4) % 2 === 0;
        ctx.fillStyle = isRed ? '#EF4444' : '#F59E0B';
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y, 10, 0, Math.PI * 2);
        ctx.fill();

        // 導火線炎
        ctx.fillStyle = '#FBBF24';
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y - 12, 3, 0, Math.PI * 2);
        ctx.fill();
      }

      // 爆発エフェクト描画
      for (const exp of currState.explosions) {
        const duration = Math.max(1, exp.endFrame - exp.startFrame);
        const progress = Math.min(1, Math.max(0, (currState.frame - exp.startFrame + alpha) / duration));
        const fade = 1 - progress;

        ctx.fillStyle = `rgba(239, 68, 68, ${fade * 0.6})`;
        ctx.beginPath();
        ctx.arc(exp.x, exp.y, exp.radius, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = `rgba(251, 191, 36, ${fade})`;
        ctx.lineWidth = 3;
        ctx.stroke();
      }

      // プレイヤー 1P (Blue)
      ctx.fillStyle = '#3B82F6';
      ctx.beginPath();
      ctx.arc(drawP1.x, drawP1.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#93C5FD';
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.fillStyle = '#93C5FD';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        p1DisplayName.length > 8 ? p1DisplayName.slice(0, 8) + '…' : p1DisplayName,
        drawP1.x,
        drawP1.y - 20
      );

      // プレイヤー 2P (Red)
      ctx.fillStyle = '#EF4444';
      ctx.beginPath();
      ctx.arc(drawP2.x, drawP2.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FCA5A5';
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.fillStyle = '#FCA5A5';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        p2DisplayName.length > 8 ? p2DisplayName.slice(0, 8) + '…' : p2DisplayName,
        drawP2.x,
        drawP2.y - 20
      );

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [isCpuMode, currentRole, bombMode, bombInterval, p1DisplayName, p2DisplayName]);

  // 未使用警告防止
  void NEUTRAL_INPUT;

  return (
    <div className="flex flex-col items-center gap-3 relative">
      {/* HP & プレイヤー名表示 */}
      <div className="flex justify-between items-center w-full max-w-[400px] text-xs sm:text-sm font-bold bg-gray-900/90 px-4 py-2.5 rounded-xl border border-gray-800 shadow-md">
        <div className="flex flex-col">
          <span className="text-blue-400 font-extrabold truncate max-w-[120px]">{p1DisplayName}</span>
          <span className="text-xs">{p1Hp > 0 ? '❤️'.repeat(p1Hp) : '💀 DEAD'}</span>
        </div>
        <div className="text-gray-600 font-black text-xs px-2">VS</div>
        <div className="flex flex-col items-end">
          <span className="text-red-400 font-extrabold truncate max-w-[120px]">{p2DisplayName}</span>
          <span className="text-xs">{p2Hp > 0 ? '❤️'.repeat(p2Hp) : '💀 DEAD'}</span>
        </div>
      </div>

      <div className="relative">
        <canvas
          ref={canvasRef}
          width={400}
          height={400}
          className="bg-gray-900 border-2 border-gray-700 rounded-xl shadow-2xl touch-none"
        />

        {/* ディレイ同期待機インジケータ（通信遅延時に一時停止中であることを表示） */}
        {!isCpuMode && isSyncStalled && !timeoutReason && gameState === 'PLAYING' && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1 bg-amber-950/90 border border-amber-500/60 text-amber-300 text-xs font-bold rounded-full shadow-lg flex items-center gap-1.5 pointer-events-none z-20">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
            <span>通信同期中...</span>
          </div>
        )}

        {/* タイムアウト・切断検知ダイアログ */}
        {timeoutReason && (
          <div className="absolute inset-0 bg-black/90 backdrop-blur-md rounded-xl flex flex-col items-center justify-center p-6 space-y-4 text-center z-50 animate-fade-in pointer-events-auto touch-auto">
            <div className="w-14 h-14 rounded-full bg-amber-500/20 border-2 border-amber-500 flex items-center justify-center text-2xl">
              ⚠️
            </div>
            <div className="space-y-1.5 max-w-xs">
              <h3 className="text-lg font-black text-amber-400">
                {timeoutReason === 'INACTIVE' ? '通信タイムアウト' : '接続切断'}
              </h3>
              <p className="text-sm text-gray-200 font-medium">{timeoutMessage}</p>
              <p className="text-xs text-amber-300 font-bold">{countdown} 秒後に初期画面へ自動遷移します...</p>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleReturnHome();
              }}
              className="px-6 py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 border border-blue-400/50 font-black rounded-xl shadow-xl transition active:scale-95 text-sm text-white cursor-pointer pointer-events-auto z-50"
            >
              🏠 今すぐ初期画面に戻る
            </button>
          </div>
        )}

        {/* 勝敗判定リザルト画面（3つの選択肢） */}
        {!timeoutReason && gameState !== 'PLAYING' && (
          <div className="absolute inset-0 bg-black/90 backdrop-blur-md rounded-xl flex flex-col items-center justify-center p-6 space-y-4 animate-fade-in z-50 text-center pointer-events-auto touch-auto">
            <div className="space-y-1">
              <h2
                className={`text-4xl font-black ${
                  gameState === 'WIN'
                    ? 'text-yellow-400'
                    : gameState === 'DRAW'
                    ? 'text-blue-300'
                    : 'text-red-500'
                }`}
              >
                {gameState === 'WIN' ? '🏆 VICTORY!' : gameState === 'DRAW' ? '🤝 DRAW!' : '💀 DEFEAT...'}
              </h2>
              <p className="text-xs text-gray-400">
                {gameState === 'WIN'
                  ? 'お見事！勝利しました！'
                  : gameState === 'DRAW'
                  ? '相打ち！引き分けです！'
                  : '惜しい！次は勝とう！'}
              </p>
            </div>

            <div className="w-full max-w-xs space-y-2.5 pt-2">
              {/* ① 同じルールで即時再戦 */}
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleRetry();
                }}
                className="w-full py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 font-black text-sm rounded-xl shadow-lg transition active:scale-95 flex items-center justify-center gap-2 cursor-pointer pointer-events-auto"
              >
                <span>🔄</span>
                <span>同じルールで再戦</span>
              </button>

              {/* ② 設定を変えて再戦（ロビーに戻る） */}
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleReturnToLobby();
                }}
                className="w-full py-2.5 bg-amber-600 hover:bg-amber-500 text-black font-extrabold text-xs rounded-xl shadow-md transition active:scale-95 flex items-center justify-center gap-2 cursor-pointer pointer-events-auto"
              >
                <span>⚙️</span>
                <span>設定を変えて再戦 (ロビーに戻る)</span>
              </button>

              {/* ③ 部屋を解散してホームへ */}
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleLeaveGame();
                }}
                className="w-full py-2.5 bg-gray-800 hover:bg-gray-700 text-gray-300 font-bold text-xs rounded-xl border border-gray-700 transition active:scale-95 flex items-center justify-center gap-2 cursor-pointer pointer-events-auto"
              >
                <span>🚪</span>
                <span>部屋を解散してホームへ</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 対戦中の「部屋を出る」ボタン */}
      {!timeoutReason && gameState === 'PLAYING' && (
        <button
          type="button"
          onClick={handleLeaveGame}
          className="text-xs text-gray-500 hover:text-gray-300 underline transition cursor-pointer"
        >
          対戦を終了してホームへ戻る
        </button>
      )}
    </div>
  );
});

GameCanvas.displayName = 'GameCanvas';
export default GameCanvas;
