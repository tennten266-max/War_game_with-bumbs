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
} from '@/engine/gameSimulation';
import { DelayLockstepEngine } from '@/engine/delayLockstep';

export interface GameCanvasHandle {
  handleMoveInput: (vector: Vector2D) => void;
  placeBomb: () => void;
}

interface GameCanvasProps {
  onGameStateChange?: (state: 'PLAYING' | 'WIN' | 'LOSE' | 'DRAW') => void;
}

const DELAY_FRAMES = 4; // 30Hz × 4フレーム = 約133ms ディレイ方式バッファ
const BOMB_TRIGGER_DEBOUNCE_MS = 120;

const GameCanvas = forwardRef<GameCanvasHandle, GameCanvasProps>(({ onGameStateChange }, ref) => {
  const router = useRouter();
  const {
    isCpuMode,
    role,
    bombMode,
    bombInterval,
    playerName,
    opponentName,
    serverStatus,
    returnToLobby,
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

  // 明示的切断・部屋解散時の通知ダイアログ（時間経過による自動切断は撤廃済み）
  const [disconnectModalMsg, setDisconnectModalMsg] = useState<string | null>(null);

  // Ref同期（アニメーションループ内で最新値を参照）
  const p1HpRef = useRef<number>(3);
  const p2HpRef = useRef<number>(3);
  const gameStateRef = useRef<'PLAYING' | 'WIN' | 'LOSE' | 'DRAW'>('PLAYING');
  const disconnectModalRef = useRef<string | null>(null);
  const isSyncStalledRef = useRef<boolean>(false);
  const lastBombTriggerTimeRef = useRef<number>(0);

  // ディレイ方式ロックステップエンジン（オンライン2P用）
  const engineRef = useRef<DelayLockstepEngine | null>(null);

  // CPU対戦用決定論的状態
  const cpuPrevStateRef = useRef<SimulationState>(createInitialState());
  const cpuStateRef = useRef<SimulationState>(createInitialState());
  const cpuLocalMoveRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const cpuPendingBombRef = useRef<boolean>(false);
  const lastCpuBombTimeRef = useRef<number>(0);

  // 表示名
  const p1DisplayName = currentRole === 'host' ? (playerName || '1P (Host)') : (opponentName || '1P (Host)');
  const p2DisplayName = currentRole === 'guest' ? (playerName || '2P (Guest)') : (opponentName || '2P (Guest)');

  useEffect(() => {
    onGameStateChange?.(gameState);
  }, [gameState, onGameStateChange]);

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

    disconnectModalRef.current = null;
    setDisconnectModalMsg(null);

    isSyncStalledRef.current = false;
    setIsSyncStalled(false);
  }, [bombMode, bombInterval]);

  // 通信メッセージの受信処理（オンライン対戦時）
  useEffect(() => {
    if (isCpuMode) return;

    const unsubscribe = onMessage((data: GameMessage) => {
      if (!data || typeof data !== 'object') return;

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

      // 相手が「ロビーに戻る」を押した場合: 通信を維持したまま自分もロビーへ遷移！
      if (data.type === 'RETURN_TO_LOBBY') {
        router.push('/');
        return;
      }

      // 明示的な部屋解散・退出時のみモーダル表示
      if (data.type === 'LEAVE_ROOM' || data.type === 'ROOM_DISBANDED' || data.type === 'DISCONNECT') {
        const msg =
          data.reason ||
          (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。');
        disconnectModalRef.current = msg;
        setDisconnectModalMsg(msg);
      }
    });

    return unsubscribe;
  }, [isCpuMode, onMessage, resetGame, router]);

  // 移動入力ハンドラ
  const handleMoveInput = useCallback(
    (vector: Vector2D) => {
      if (gameStateRef.current !== 'PLAYING' || disconnectModalRef.current !== null) return;
      const q = quantizeInput(vector.x, vector.y, false);
      if (isCpuMode) {
        cpuLocalMoveRef.current = { dx: q.dx, dy: q.dy };
      } else {
        engineRef.current?.setLocalMove(q.dx, q.dy);
      }
    },
    [isCpuMode]
  );

  // 爆弾設置ハンドラ（二重発火防止デバウンス付き）
  const placeBomb = useCallback(() => {
    if (gameStateRef.current !== 'PLAYING' || disconnectModalRef.current !== null) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastBombTriggerTimeRef.current < BOMB_TRIGGER_DEBOUNCE_MS) return;
    lastBombTriggerTimeRef.current = now;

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

  // ② ロビーに戻る（ルーム接続・Host/Guest・相手との接続を完全維持！）
  const handleReturnToLobby = () => {
    returnToLobby();
    router.push('/');
  };

  // ③ 明示的に部屋を解散／退出して切断
  const handleLeaveRoom = () => {
    if (!isCpuMode) {
      leaveRoom(currentRole === 'host' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。');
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

      if (disconnectModalRef.current === null) {
        accumulator += dt;

        while (accumulator >= TICK_MS) {
          if (isCpuMode) {
            const prev = cpuStateRef.current;
            const nowMs = Date.now();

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

      // アリーナ背景グリッド
      ctx.strokeStyle = '#1E293B';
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

        // 危険範囲の薄いリング
        ctx.strokeStyle = isRed ? 'rgba(239, 68, 68, 0.28)' : 'rgba(245, 158, 11, 0.18)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y, bomb.radius, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = isRed ? '#EF4444' : '#F59E0B';
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y, 10, 0, Math.PI * 2);
        ctx.fill();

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
      ctx.fillStyle = '#F43F5E';
      ctx.beginPath();
      ctx.arc(drawP2.x, drawP2.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FDA4AF';
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.fillStyle = '#FDA4AF';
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

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      {/* HP & プレイヤー情報 HUD */}
      <div className="flex justify-between items-center w-full max-w-[400px] bg-slate-900/90 backdrop-blur-md px-3.5 py-2 rounded-xl border border-slate-800 shadow-lg">
        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-blue-500 ring-2 ring-blue-300/40 shrink-0" />
            <span className="text-sky-300 font-black text-xs truncate max-w-[110px]">
              {p1DisplayName}
            </span>
          </div>
          <span className="text-xs mt-0.5 tracking-widest">
            {p1Hp > 0 ? '❤️'.repeat(p1Hp) : '💀 DEAD'}
          </span>
        </div>

        <div className="px-2.5 py-0.5 rounded-md bg-slate-800 text-slate-400 font-black text-[10px] tracking-widest">
          VS
        </div>

        <div className="flex flex-col items-end min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-rose-300 font-black text-xs truncate max-w-[110px]">
              {p2DisplayName}
            </span>
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 ring-2 ring-rose-300/40 shrink-0" />
          </div>
          <span className="text-xs mt-0.5 tracking-widest">
            {p2Hp > 0 ? '❤️'.repeat(p2Hp) : '💀 DEAD'}
          </span>
        </div>
      </div>

      {/* Canvas アリーナ本体 */}
      <div className="relative w-full max-w-[400px] aspect-square">
        <canvas
          ref={canvasRef}
          width={400}
          height={400}
          className="w-full h-full bg-slate-950 border-2 border-slate-700/90 rounded-2xl shadow-2xl touch-none"
        />

        {/* 再接続中 / 通信同期中インジケータ */}
        {!isCpuMode &&
          (serverStatus === 'reconnecting' || isSyncStalled) &&
          !disconnectModalMsg &&
          gameState === 'PLAYING' && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1 bg-amber-950/90 border border-amber-500/60 text-amber-300 text-xs font-bold rounded-full shadow-lg flex items-center gap-1.5 pointer-events-none z-20">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
              <span>{serverStatus === 'reconnecting' ? '再接続中...' : '通信同期中...'}</span>
            </div>
          )}

        {/* 実ネットワーク切断インジケータ */}
        {!isCpuMode && serverStatus === 'disconnected' && !disconnectModalMsg && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1 bg-rose-950/95 border border-rose-500/70 text-rose-200 text-xs font-bold rounded-full shadow-lg flex items-center gap-1.5 pointer-events-none z-20">
            <span className="w-2 h-2 rounded-full bg-rose-500" />
            <span>ネットワーク切断（自動復帰待機中）</span>
          </div>
        )}

        {/* 相手の明示的な退出・解散通知ダイアログ */}
        {disconnectModalMsg && (
          <div className="absolute inset-0 bg-slate-950/90 backdrop-blur-md rounded-2xl flex flex-col items-center justify-center p-6 space-y-4 text-center z-50 animate-pop-in pointer-events-auto touch-auto">
            <div className="w-14 h-14 rounded-2xl bg-rose-500/20 border-2 border-rose-500/60 flex items-center justify-center text-2xl">
              🚪
            </div>
            <div className="space-y-1.5 max-w-xs">
              <h3 className="text-lg font-black text-rose-300">対戦終了</h3>
              <p className="text-sm text-slate-200 font-medium">{disconnectModalMsg}</p>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                router.push('/');
              }}
              className="px-6 py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 font-black rounded-xl shadow-xl transition active:scale-95 text-sm text-white cursor-pointer"
            >
              🏠 ロビー / メニューへ戻る
            </button>
          </div>
        )}

        {/* 画面5: 試合終了・結果画面オーバーレイ */}
        {!disconnectModalMsg && gameState !== 'PLAYING' && (
          <div className="absolute inset-0 bg-slate-950/92 backdrop-blur-md rounded-2xl flex flex-col items-center justify-center p-5 space-y-4 animate-pop-in z-50 text-center pointer-events-auto touch-auto">
            <div className="space-y-1">
              <span className="inline-block px-3 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-300 tracking-widest uppercase">
                MATCH RESULT
              </span>
              <h2
                className={`text-4xl font-black tracking-tight ${
                  gameState === 'WIN'
                    ? 'text-amber-400'
                    : gameState === 'DRAW'
                    ? 'text-sky-300'
                    : 'text-rose-500'
                }`}
              >
                {gameState === 'WIN' ? '🏆 VICTORY!' : gameState === 'DRAW' ? '🤝 DRAW!' : '💀 DEFEAT'}
              </h2>
              <p className="text-xs text-slate-400">
                {gameState === 'WIN'
                  ? 'お見事！バトルに勝利しました！'
                  : gameState === 'DRAW'
                  ? '同時撃破による引き分けです！'
                  : '惜しい！再戦してリベンジしよう！'}
              </p>
            </div>

            <div className="w-full max-w-xs space-y-2 pt-1">
              {/* ① 同じルールで即時再戦 */}
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleRetry();
                }}
                className="w-full py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 font-black text-sm rounded-xl shadow-lg shadow-blue-600/25 transition active:scale-[0.98] flex items-center justify-center gap-2 text-white cursor-pointer"
              >
                <span>🔄</span>
                <span>同じルールで再戦する</span>
              </button>

              {/* ② ロビーに戻る（接続維持！） */}
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleReturnToLobby();
                }}
                className="w-full py-2.5 bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/50 font-extrabold text-xs rounded-xl transition active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>🛡️</span>
                <span>{isCpuMode ? 'メニューに戻る' : 'ロビーに戻る（接続維持）'}</span>
              </button>

              {/* ③ 明示的な部屋解散・退出 */}
              {!isCpuMode && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handleLeaveRoom();
                  }}
                  className="w-full py-2 bg-slate-900 hover:bg-rose-950/60 text-slate-400 hover:text-rose-300 font-bold text-xs rounded-xl border border-slate-800 hover:border-rose-500/40 transition active:scale-[0.98] flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <span>🚪</span>
                  <span>{currentRole === 'host' ? '部屋を解散して切断' : '部屋を退出して切断'}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 対戦中のアクションバー（ロビーに戻る＝接続維持 / 退出） */}
      {!disconnectModalMsg && gameState === 'PLAYING' && (
        <div className="flex items-center justify-between w-full max-w-[400px] px-1">
          <button
            type="button"
            onClick={handleReturnToLobby}
            className="text-[11px] font-bold text-sky-400 hover:text-sky-300 transition flex items-center gap-1 cursor-pointer"
          >
            <span>←</span>
            <span>{isCpuMode ? 'メニューへ戻る' : 'ロビーへ戻る（接続維持）'}</span>
          </button>
          {!isCpuMode && (
            <button
              type="button"
              onClick={handleLeaveRoom}
              className="text-[11px] font-semibold text-slate-500 hover:text-rose-400 transition cursor-pointer"
            >
              部屋を出る
            </button>
          )}
        </div>
      )}
    </div>
  );
});

GameCanvas.displayName = 'GameCanvas';
export default GameCanvas;
