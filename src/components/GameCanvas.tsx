import { useRef, useEffect, useState, useCallback, forwardRef, useImperativeHandle } from 'react';
import { useRouter } from 'next/navigation';
import { Vector2D, Bomb, Explosion, GameMessage } from '@/types/game';
import { useWebRTCContext } from '@/context/WebRTCContext';
import { computeCpuAction } from '@/utils/cpuAI';

export interface GameCanvasHandle {
  handleMoveInput: (vector: Vector2D) => void;
  placeBomb: () => void;
}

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
    disconnect,
    leaveRoom,
    sendMessage,
    onMessage,
  } = useWebRTCContext();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const currentRole = role || 'host';

  const [p1Hp, setP1Hp] = useState<number>(3);
  const [p2Hp, setP2Hp] = useState<number>(3);

  const p1HpRef = useRef<number>(3);
  const p2HpRef = useRef<number>(3);

  // 勝敗状態 ('PLAYING' | 'WIN' | 'LOSE')
  const [gameState, setGameState] = useState<'PLAYING' | 'WIN' | 'LOSE'>('PLAYING');

  // タイムアウト・切断検知状態
  const [timeoutReason, setTimeoutReason] = useState<'INACTIVE' | 'DISCONNECTED' | null>(null);
  const [timeoutMessage, setTimeoutMessage] = useState<string>('相手の動きがみられないため、ゲームを終了します。');
  const [countdown, setCountdown] = useState<number>(3);

  // 自機および相手の座標管理（Client-side Prediction & Lerp補間用）
  const p1PosRef = useRef<Vector2D>({ x: 100, y: 200 });
  const p2PosRef = useRef<Vector2D>({ x: 300, y: 200 });

  // 相手の目標座標（受信時）と補間描画用座標
  const targetOpponentPosRef = useRef<Vector2D>(currentRole === 'host' ? { x: 300, y: 200 } : { x: 100, y: 200 });
  const renderedOpponentPosRef = useRef<Vector2D>(currentRole === 'host' ? { x: 300, y: 200 } : { x: 100, y: 200 });

  // 移動データ送信スロットリング用（30Hz / 約33ms周期）
  const lastMoveSentTimeRef = useRef<number>(0);
  const lastSentPosRef = useRef<Vector2D>({ x: -999, y: -999 });

  const lastCpuBombTimeRef = useRef<number>(0);

  const bombsRef = useRef<Bomb[]>([]);
  const explosionsRef = useRef<Explosion[]>([]);
  const lastOpponentActionTimeRef = useRef<number>(Date.now());
  const lastMyActionTimeRef = useRef<number>(Date.now());
  const gameMountedTimeRef = useRef<number>(Date.now());

  // 表示名計算
  const p1DisplayName = currentRole === 'host' ? (playerName || '1P (Host)') : (opponentName || '1P (Host)');
  const p2DisplayName = currentRole === 'guest' ? (playerName || '2P (Guest)') : (opponentName || '2P (Guest)');

  // リセット（再戦）関数
  const resetGame = useCallback(() => {
    const initialP1 = { x: 100, y: 200 };
    const initialP2 = { x: 300, y: 200 };
    p1PosRef.current = initialP1;
    p2PosRef.current = initialP2;
    targetOpponentPosRef.current = currentRole === 'host' ? initialP2 : initialP1;
    renderedOpponentPosRef.current = currentRole === 'host' ? initialP2 : initialP1;
    lastSentPosRef.current = { x: -999, y: -999 };
    lastCpuBombTimeRef.current = 0;

    p1HpRef.current = 3;
    p2HpRef.current = 3;
    setP1Hp(3);
    setP2Hp(3);
    bombsRef.current = [];
    explosionsRef.current = [];
    lastOpponentActionTimeRef.current = Date.now();
    lastMyActionTimeRef.current = Date.now();
    setTimeoutReason(null);
    setGameState('PLAYING');
  }, [currentRole]);

  // 通信メッセージの受信処理（オンライン対戦時）
  useEffect(() => {
    if (isCpuMode) return;

    const unsubscribe = onMessage((data: GameMessage) => {
      lastOpponentActionTimeRef.current = Date.now();

      if (data.type === 'MOVE') {
        if (data.role === 'host' && currentRole === 'guest') {
          targetOpponentPosRef.current = data.pos;
        } else if (data.role === 'guest' && currentRole === 'host') {
          targetOpponentPosRef.current = data.pos;
        }
      }

      if (data.type === 'PLAYER_TRANSFORM') {
        if (data.transform.playerId !== currentRole) {
          targetOpponentPosRef.current = { x: data.transform.x, y: data.transform.y };
        }
      }

      if (data.type === 'PLACE_BOMB' || data.type === 'BOMB_PLACED') {
        const bomb = (data as any).bomb;
        if (bomb) {
          bombsRef.current.push({
            ...bomb,
            createdAt: Date.now(),
          });
        }
      }

      if (data.type === 'STATE_SYNC') {
        p1HpRef.current = data.hostHp;
        p2HpRef.current = data.guestHp;
        setP1Hp(data.hostHp);
        setP2Hp(data.guestHp);
      } else if (data.type === 'DAMAGE' || data.type === 'HP_SYNC') {
        if (typeof data.p1Hp === 'number' && typeof data.p2Hp === 'number') {
          p1HpRef.current = data.p1Hp;
          p2HpRef.current = data.p2Hp;
          setP1Hp(data.p1Hp);
          setP2Hp(data.p2Hp);
        }
      }

      if (data.type === 'GAME_OVER') {
        if (currentRole === data.winner) {
          setGameState('WIN');
        } else {
          setGameState('LOSE');
        }
      }

      if (data.type === 'RETRY') {
        resetGame();
      }

      // 相手からの退出・解散イベント受信 ➔ 即座に初期画面へ強制送還
      if (data.type === 'RETURN_TO_LOBBY' || data.type === 'LEAVE_ROOM' || data.type === 'ROOM_DISBANDED' || data.type === 'DISCONNECT') {
        setTimeoutReason('DISCONNECTED');
        setTimeoutMessage(data.reason || (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。'));
      }

      // 相手からの無操作タイムアウト強制終了イベント受信 ➔ 即座に停止
      if (data.type === 'TIMEOUT_DISCONNECT') {
        setTimeoutReason('INACTIVE');
        setTimeoutMessage(data.reason || '10秒以上操作がなかったため対戦を終了しました。');
      }
    });

    return unsubscribe;
  }, [onMessage, resetGame, router, currentRole, isCpuMode]);

  // 10秒無操作タイムアウト ＆ 相手の切断検知タイマー
  useEffect(() => {
    if (isCpuMode || gameState !== 'PLAYING' || timeoutReason !== null) {
      return;
    }

    const checkInterval = setInterval(() => {
      const now = Date.now();
      const timeSinceMount = now - gameMountedTimeRef.current;

      // ゲーム開始6秒後から判定開始
      if (timeSinceMount > 6000) {
        // 1. 自機の10秒無操作判定 ➔ 相手へ通知して双方強制終了
        if (now - lastMyActionTimeRef.current >= 10000) {
          sendMessage({
            type: 'TIMEOUT_DISCONNECT',
            reason: '10秒以上操作がなかったため対戦を終了しました。',
          });
          setTimeoutReason('INACTIVE');
          setTimeoutMessage('10秒以上操作がなかったため対戦を終了しました。');
          return;
        }

        // 2. 相手からのアクションが12秒以上途絶した場合
        if (now - lastOpponentActionTimeRef.current >= 12000) {
          setTimeoutReason('INACTIVE');
          setTimeoutMessage('相手の応答が途絶えたため、ゲームを終了します。');
        }

        // 3. 接続切断検知
        if (!isConnected) {
          setTimeoutReason('DISCONNECTED');
          setTimeoutMessage('相手との接続が切断されました。');
        }
      }
    }, 500);

    return () => {
      clearInterval(checkInterval);
    };
  }, [gameState, isConnected, timeoutReason, isCpuMode, sendMessage]);

  // タイムアウト発生時の自動リダイレクトカウントダウン（3秒後に初期画面へ遷移）
  useEffect(() => {
    if (!timeoutReason) return;

    setCountdown(3);
    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          leaveRoom('タイムアウトにより対戦を終了しました。');
          router.push('/');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, [timeoutReason, router, leaveRoom]);

  // HP判定による勝敗決定
  useEffect(() => {
    if (p1Hp === 0 || p2Hp === 0) {
      if (currentRole === 'host') {
        setGameState(p1Hp > 0 ? 'WIN' : 'LOSE');
      } else {
        setGameState(p2Hp > 0 ? 'WIN' : 'LOSE');
      }
    }
  }, [p1Hp, p2Hp, currentRole]);

  // 移動処理（Client-side Prediction ＆ 30Hz送信スロットリング）
  const handleMoveInput = useCallback((vector: Vector2D) => {
    if (gameState !== 'PLAYING' || timeoutReason !== null) return;
    lastMyActionTimeRef.current = Date.now();
    const speed = 4;

    // 自機位置を即座に更新
    let currentMyPos: Vector2D;
    if (currentRole === 'host') {
      const prev = p1PosRef.current;
      currentMyPos = {
        x: Math.max(20, Math.min(380, prev.x + vector.x * speed)),
        y: Math.max(20, Math.min(380, prev.y + vector.y * speed)),
      };
      p1PosRef.current = currentMyPos;
    } else {
      const prev = p2PosRef.current;
      currentMyPos = {
        x: Math.max(20, Math.min(380, prev.x + vector.x * speed)),
        y: Math.max(20, Math.min(380, prev.y + vector.y * speed)),
      };
      p2PosRef.current = currentMyPos;
    }

    if (!isCpuMode) {
      const now = Date.now();
      const lastSent = lastSentPosRef.current;
      const distMoved = Math.hypot(currentMyPos.x - lastSent.x, currentMyPos.y - lastSent.y);

      if (now - lastMoveSentTimeRef.current >= 33 && distMoved > 0.5) {
        lastMoveSentTimeRef.current = now;
        lastSentPosRef.current = currentMyPos;
        sendMessage({ type: 'MOVE', role: currentRole, pos: currentMyPos });
      }
    }
  }, [currentRole, sendMessage, gameState, timeoutReason, isCpuMode]);

  // 爆弾設置
  const placeBomb = useCallback(() => {
    if (gameState !== 'PLAYING' || timeoutReason !== null) return;
    lastMyActionTimeRef.current = Date.now();
    const myPos = currentRole === 'host' ? p1PosRef.current : p2PosRef.current;

    const newBomb: Bomb = {
      id: `${currentRole}-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      x: myPos.x,
      y: myPos.y,
      owner: currentRole,
      createdAt: Date.now(),
      armTime: 2500,
      radius: 50,
    };

    bombsRef.current.push(newBomb);
    if (!isCpuMode) {
      sendMessage({ type: 'PLACE_BOMB', bomb: newBomb });
    }
  }, [currentRole, sendMessage, gameState, timeoutReason, isCpuMode]);

  // 自動設置モード（bombMode === 'auto'）: 1人対戦時は1PとCPUの両方が自動設置
  useEffect(() => {
    if (bombMode !== 'auto' || gameState !== 'PLAYING' || timeoutReason !== null) {
      return;
    }

    const intervalMs = Math.max(500, Math.round((bombInterval || 2.0) * 1000));
    const intervalId = setInterval(() => {
      placeBomb();

      // CPUモードならCPUも同時に自動設置
      if (isCpuMode) {
        const cpuBomb: Bomb = {
          id: `cpu-auto-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
          x: p2PosRef.current.x,
          y: p2PosRef.current.y,
          owner: 'guest',
          createdAt: Date.now(),
          armTime: 2500,
          radius: 50,
        };
        bombsRef.current.push(cpuBomb);
      }
    }, intervalMs);

    return () => {
      clearInterval(intervalId);
    };
  }, [bombMode, bombInterval, gameState, placeBomb, timeoutReason, isCpuMode]);

  // ① 同じルールで即時再戦
  const handleRetry = () => {
    resetGame();
    if (!isCpuMode) {
      sendMessage({ type: 'RETRY' });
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

  // 描画 ＆ 爆発判定 ＆ CPU自律行動ループ
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animId: number;

    const render = () => {
      const now = Date.now();
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // CPU対戦時の自律思考＆行動（毎フレーム実行）
      if (isCpuMode && gameState === 'PLAYING' && timeoutReason === null) {
        const cpuAction = computeCpuAction({
          cpuPos: p2PosRef.current,
          playerPos: p1PosRef.current,
          bombs: bombsRef.current,
          bombMode,
          lastCpuBombTime: lastCpuBombTimeRef.current,
          now,
        });

        // CPUの移動適用 (3.2px/frame)
        const cpuSpeed = 3.2;
        const nextCpuX = Math.max(20, Math.min(380, p2PosRef.current.x + cpuAction.moveVector.x * cpuSpeed));
        const nextCpuY = Math.max(20, Math.min(380, p2PosRef.current.y + cpuAction.moveVector.y * cpuSpeed));
        p2PosRef.current = { x: nextCpuX, y: nextCpuY };
        renderedOpponentPosRef.current = { x: nextCpuX, y: nextCpuY };

        // CPUの手動爆弾設置判断
        if (cpuAction.shouldPlaceBomb && bombMode === 'manual') {
          lastCpuBombTimeRef.current = now;
          const cpuBomb: Bomb = {
            id: `cpu-${now}-${Math.random().toString(36).substr(2, 4)}`,
            x: nextCpuX,
            y: nextCpuY,
            owner: 'guest',
            createdAt: now,
            armTime: 2500,
            radius: 50,
          };
          bombsRef.current.push(cpuBomb);
        }
      }

      // 背景グリッド
      ctx.strokeStyle = '#1F2937';
      ctx.lineWidth = 1;
      for (let x = 0; x < canvas.width; x += 40) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
      }
      for (let y = 0; y < canvas.height; y += 40) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
      }

      // 相手座標のスムーズ補間移動（オンライン時: Lerp / CPU時: 直接位置）
      if (!isCpuMode) {
        const targetOpponent = targetOpponentPosRef.current;
        const renderedOpponent = renderedOpponentPosRef.current;
        renderedOpponent.x += (targetOpponent.x - renderedOpponent.x) * 0.28;
        renderedOpponent.y += (targetOpponent.y - renderedOpponent.y) * 0.28;
      }

      // 実際の描画位置
      const drawP1 = currentRole === 'host' ? p1PosRef.current : renderedOpponentPosRef.current;
      const drawP2 = currentRole === 'guest' ? p2PosRef.current : (isCpuMode ? p2PosRef.current : renderedOpponentPosRef.current);

      // 爆弾処理
      bombsRef.current = bombsRef.current.filter((bomb) => {
        const elapsed = now - bomb.createdAt;

        if (elapsed >= bomb.armTime) {
          explosionsRef.current.push({
            id: bomb.id,
            x: bomb.x,
            y: bomb.y,
            radius: bomb.radius,
            createdAt: now,
            duration: 400,
          });

          if (currentRole === 'host' && gameState === 'PLAYING' && timeoutReason === null) {
            let hpChanged = false;
            let damagedRole: 'host' | 'guest' = 'host';

            const dist1 = Math.hypot(drawP1.x - bomb.x, drawP1.y - bomb.y);
            if (dist1 <= bomb.radius + 14 && p1HpRef.current > 0) {
              p1HpRef.current = Math.max(0, p1HpRef.current - 1);
              setP1Hp(p1HpRef.current);
              hpChanged = true;
              damagedRole = 'host';
            }

            const dist2 = Math.hypot(drawP2.x - bomb.x, drawP2.y - bomb.y);
            if (dist2 <= bomb.radius + 14 && p2HpRef.current > 0) {
              p2HpRef.current = Math.max(0, p2HpRef.current - 1);
              setP2Hp(p2HpRef.current);
              hpChanged = true;
              damagedRole = 'guest';
            }

            if (hpChanged) {
              sendMessage({
                type: 'DAMAGE',
                targetRole: damagedRole,
                p1Hp: p1HpRef.current,
                p2Hp: p2HpRef.current,
              });
            }
          }

          return false;
        }

        // 爆弾点滅アニメーション
        const isRed = Math.floor(elapsed / 150) % 2 === 0;
        ctx.fillStyle = isRed ? '#EF4444' : '#F59E0B';
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y, 10, 0, Math.PI * 2);
        ctx.fill();

        // 導火線炎
        ctx.fillStyle = '#FBBF24';
        ctx.beginPath();
        ctx.arc(bomb.x, bomb.y - 12, 3, 0, Math.PI * 2);
        ctx.fill();

        return true;
      });

      // 爆発エフェクト
      explosionsRef.current = explosionsRef.current.filter((exp) => {
        const elapsed = now - exp.createdAt;
        if (elapsed >= exp.duration) return false;

        const alpha = 1 - elapsed / exp.duration;
        ctx.fillStyle = `rgba(239, 68, 68, ${alpha * 0.6})`;
        ctx.beginPath();
        ctx.arc(exp.x, exp.y, exp.radius, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = `rgba(251, 191, 36, ${alpha})`;
        ctx.lineWidth = 3;
        ctx.stroke();

        return true;
      });

      // プレイヤー 1P (Blue)
      ctx.fillStyle = '#3B82F6';
      ctx.beginPath();
      ctx.arc(drawP1.x, drawP1.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#93C5FD';
      ctx.lineWidth = 3;
      ctx.stroke();

      // 1P 名前表示
      ctx.fillStyle = '#93C5FD';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(p1DisplayName.length > 8 ? p1DisplayName.slice(0, 8) + '…' : p1DisplayName, drawP1.x, drawP1.y - 20);

      // プレイヤー 2P (Red)
      ctx.fillStyle = '#EF4444';
      ctx.beginPath();
      ctx.arc(drawP2.x, drawP2.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FCA5A5';
      ctx.lineWidth = 3;
      ctx.stroke();

      // 2P 名前表示
      ctx.fillStyle = '#FCA5A5';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(p2DisplayName.length > 8 ? p2DisplayName.slice(0, 8) + '…' : p2DisplayName, drawP2.x, drawP2.y - 20);

      animId = requestAnimationFrame(render);
    };

    render();
    return () => cancelAnimationFrame(animId);
  }, [currentRole, sendMessage, gameState, p1DisplayName, p2DisplayName, timeoutReason]);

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
              <p className="text-sm text-gray-200 font-medium">
                {timeoutMessage}
              </p>
              <p className="text-xs text-amber-300 font-bold">
                {countdown} 秒後に初期画面へ自動遷移します...
              </p>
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
              <h2 className={`text-4xl font-black ${gameState === 'WIN' ? 'text-yellow-400' : 'text-red-500'}`}>
                {gameState === 'WIN' ? '🏆 VICTORY!' : '💀 DEFEAT...'}
              </h2>
              <p className="text-xs text-gray-400">
                {gameState === 'WIN' ? 'お見事！勝利しました！' : '惜しい！次は勝とう！'}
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
                className="w-full py-2 bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white font-bold text-xs rounded-xl border border-gray-700 transition active:scale-95 flex items-center justify-center gap-2 cursor-pointer pointer-events-auto"
              >
                <span>🚪</span>
                <span>部屋を解散してホームへ</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

GameCanvas.displayName = 'GameCanvas';
export default GameCanvas;