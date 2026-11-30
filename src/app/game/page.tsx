// src/app/game/page.tsx
'use client';

import { useRef, useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import GameCanvas, { GameCanvasHandle } from '@/components/GameCanvas';
import VirtualPad from '@/components/VirtualPad';
import ConnectionBar from '@/components/ConnectionBar';
import { useWebRTCContext } from '@/context/WebRTCContext';
import InfoModal from '@/components/InfoModal';

export default function GamePage() {
  const router = useRouter();
  const {
    role,
    roomId,
    inRoom,
    serverStatus,
    isConnected,
    isP2PActive,
    isCpuMode,
    bombMode,
    bombInterval,
  } = useWebRTCContext();

  const canvasRef = useRef<GameCanvasHandle>(null);
  const hasEnteredRef = useRef<boolean>(false);
  const [matchState, setMatchState] = useState<'PLAYING' | 'WIN' | 'LOSE' | 'DRAW'>('PLAYING');

  useEffect(() => {
    if (isConnected || inRoom || role || isCpuMode) {
      hasEnteredRef.current = true;
    }
  }, [isConnected, inRoom, role, isCpuMode]);

  // 未接続で直接 /game URL にアクセスされた場合のみトップページへ戻す
  useEffect(() => {
    if (!hasEnteredRef.current && !isConnected && !inRoom && !role && !isCpuMode) {
      const timer = setTimeout(() => {
        if (!isConnected && !inRoom && !role && !isCpuMode) {
          router.push('/');
        }
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [isConnected, inRoom, role, isCpuMode, router]);

  // バーチャルパッド操作ハンドラ
  const handlePadMove = useCallback((vector: { x: number; y: number; active: boolean }) => {
    if (!vector.active) {
      canvasRef.current?.handleMoveInput({ x: 0, y: 0 });
      return;
    }
    canvasRef.current?.handleMoveInput({ x: vector.x, y: vector.y });
  }, []);

  // 爆弾設置ハンドラ（パッドタップ・専用ボタン共通、GameCanvas側で二重発火防止済み）
  const handlePlaceBomb = useCallback(() => {
    canvasRef.current?.placeBomb();
  }, []);

  const displayInterval = (bombInterval || 2.0).toFixed(1);
  const isManual = bombMode === 'manual';

  return (
    <main className="flex flex-col items-center justify-between h-[100dvh] max-h-[100dvh] bg-arena-grid text-slate-100 px-3 pt-2 pb-[max(1.25rem,env(safe-area-inset-bottom,20px))] select-none touch-none overflow-hidden relative gap-1.5">
      {/* 常時表示トップステータスバー（画面名・接続状態・ルームID） */}
      <ConnectionBar
        screenLabel={matchState === 'PLAYING' ? '対戦中' : '試合結果'}
        serverStatus={serverStatus}
        inRoom={inRoom}
        roomId={roomId}
        isCpuMode={isCpuMode}
        isP2PActive={isP2PActive}
        opponentConnected={isConnected}
        rightSlot={
          <span
            className={`inline-flex items-center px-2 py-1 rounded-lg text-[10px] font-bold border ${
              bombMode === 'auto'
                ? 'bg-amber-950/80 text-amber-300 border-amber-500/40'
                : 'bg-blue-950/80 text-sky-300 border-sky-500/40'
            }`}
          >
            {bombMode === 'auto' ? `⏱️ 自動 ${displayInterval}s` : '🎮 手動'}
          </span>
        }
      />

      {/* ゲーム画面 Canvas */}
      <div className="flex-1 min-h-0 flex items-center justify-center w-full max-w-lg animate-fade-in">
        <GameCanvas ref={canvasRef} onGameStateChange={setMatchState} />
      </div>

      {/* 操作コントロールエリア（手動モード時はパッドタップ + 専用ボタンの両方に対応） */}
      <div className="w-full max-w-lg shrink-0">
        {isManual ? (
          <div className="grid grid-cols-3 gap-2.5 h-36 sm:h-40">
            {/* 左2/3: 移動＆タップ爆弾対応コントローラー */}
            <div className="col-span-2 rounded-2xl border border-slate-800/90 bg-slate-900/70 shadow-inner overflow-hidden">
              <VirtualPad
                onMove={handlePadMove}
                onTapBomb={handlePlaceBomb}
                allowTapBomb={true}
                radius={52}
              />
            </div>

            {/* 右1/3: 移動しながら同時押し可能な専用爆弾ボタン */}
            <button
              type="button"
              onPointerDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handlePlaceBomb();
              }}
              className="col-span-1 rounded-2xl bg-gradient-to-br from-rose-600 via-orange-600 to-amber-500 hover:brightness-110 active:scale-[0.96] border-2 border-amber-300/40 shadow-xl shadow-rose-600/25 flex flex-col items-center justify-center gap-1 text-white transition cursor-pointer touch-none"
              style={{ touchAction: 'none' }}
              aria-label="爆弾を設置する"
            >
              <span className="text-3xl leading-none drop-shadow">💣</span>
              <span className="text-sm font-black tracking-wide">BOMB</span>
              <span className="text-[9px] font-bold text-amber-100/90">押して設置</span>
            </button>
          </div>
        ) : (
          <div className="h-36 sm:h-40 rounded-2xl border border-slate-800/90 bg-slate-900/70 shadow-inner overflow-hidden">
            <VirtualPad onMove={handlePadMove} allowTapBomb={false} radius={54} />
          </div>
        )}
      </div>

      {/* 遊び方・ライセンス情報モーダル */}
      <InfoModal />
    </main>
  );
}
