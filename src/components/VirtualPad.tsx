// src/components/VirtualPad.tsx
'use client';

import React, { useRef, useState, useEffect, useCallback } from 'react';

interface VirtualPadProps {
  /**
   * 移動ベクトルの通知コールバック
   * x, y は -1.0 〜 1.0 の範囲（斜め移動対応）
   */
  onMove: (vector: { x: number; y: number; active: boolean }) => void;
  /**
   * 手動設置モード時、パッドのタップ／クリックで爆弾を設置するコールバック
   */
  onTapBomb?: () => void;
  /**
   * タップ爆弾設置を有効にするか（manualモード時 true）
   */
  allowTapBomb?: boolean;
  /** パッドの半径 (px) */
  radius?: number;
}

const TAP_MAX_DIST_PX = 12;
const TAP_MAX_DURATION_MS = 280;
const MOVE_DEADZONE_PX = 6;
const BOMB_DEBOUNCE_MS = 140;

export default function VirtualPad({
  onMove,
  onTapBomb,
  allowTapBomb = false,
  radius = 56,
}: VirtualPadProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [originPos, setOriginPos] = useState<{ x: number; y: number } | null>(null);
  const [knobPos, setKnobPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [bombPulse, setBombPulse] = useState<boolean>(false);

  // マルチタッチ・マウス競合防止用の単一ポインタ管理
  const activePointerIdRef = useRef<number | null>(null);
  const startInfoRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const maxDragDistRef = useRef<number>(0);
  const lastBombTapTimeRef = useRef<number>(0);

  // アニメーションループ参照用の現在ベクトル
  const currentVector = useRef<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });

  const triggerBombTap = useCallback(() => {
    if (!allowTapBomb || !onTapBomb) return;
    const now = performance.now();
    if (now - lastBombTapTimeRef.current < BOMB_DEBOUNCE_MS) return;
    lastBombTapTimeRef.current = now;

    onTapBomb();
    setBombPulse(true);
    setTimeout(() => setBombPulse(false), 220);
  }, [allowTapBomb, onTapBomb]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // 右クリック等は無視
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // すでに別ポインタでパッド操作中なら無視
    if (activePointerIdRef.current !== null) return;

    e.preventDefault();
    e.stopPropagation();

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}

    activePointerIdRef.current = e.pointerId;
    startInfoRef.current = { x: e.clientX, y: e.clientY, time: performance.now() };
    maxDragDistRef.current = 0;

    setOriginPos({ x: e.clientX, y: e.clientY });
    setKnobPos({ x: 0, y: 0 });
    currentVector.current = { x: 0, y: 0, active: false };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId || !startInfoRef.current) return;

    e.preventDefault();
    e.stopPropagation();

    const dx = e.clientX - startInfoRef.current.x;
    const dy = e.clientY - startInfoRef.current.y;
    const distance = Math.hypot(dx, dy);

    if (distance > maxDragDistRef.current) {
      maxDragDistRef.current = distance;
    }

    const clampedDistance = Math.min(distance, radius);
    const angle = Math.atan2(dy, dx);

    setKnobPos({
      x: Math.cos(angle) * clampedDistance,
      y: Math.sin(angle) * clampedDistance,
    });

    // デッドゾーンを超えた場合のみ移動ベクトルとして出力（タップ時の誤移動防止）
    if (distance >= MOVE_DEADZONE_PX) {
      const magnitude = clampedDistance / radius;
      currentVector.current = {
        x: Math.cos(angle) * magnitude,
        y: Math.sin(angle) * magnitude,
        active: true,
      };
    } else {
      currentVector.current = { x: 0, y: 0, active: false };
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (activePointerIdRef.current !== e.pointerId) return;

    e.preventDefault();
    e.stopPropagation();

    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}

    const startInfo = startInfoRef.current;
    const maxDist = maxDragDistRef.current;

    activePointerIdRef.current = null;
    startInfoRef.current = null;
    maxDragDistRef.current = 0;

    setOriginPos(null);
    setKnobPos({ x: 0, y: 0 });
    currentVector.current = { x: 0, y: 0, active: false };
    onMove({ x: 0, y: 0, active: false });

    // ドラッグではなくタップ／クリックと判定された場合、手動モードなら爆弾を設置
    if (!cancelled && startInfo) {
      const elapsed = performance.now() - startInfo.time;
      if (maxDist < TAP_MAX_DIST_PX && elapsed < TAP_MAX_DURATION_MS) {
        triggerBombTap();
      }
    }
  };

  // 指／マウスを押し続けている間、毎フレーム方向ベクトルを通知
  useEffect(() => {
    let animId: number;

    const loop = () => {
      if (currentVector.current.active) {
        onMove(currentVector.current);
      }
      animId = requestAnimationFrame(loop);
    };

    animId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(animId);
  }, [onMove]);

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      className="relative w-full h-full touch-none select-none overflow-hidden flex items-center justify-center bg-slate-950/60 cursor-grab active:cursor-grabbing"
      style={{ touchAction: 'none' }}
      aria-label={allowTapBomb ? '移動コントローラー（タップで爆弾設置）' : '移動コントローラー'}
    >
      {/* 爆弾設置タップ時のフィードバックリング */}
      {bombPulse && (
        <div className="absolute w-24 h-24 rounded-full border-2 border-amber-400 bg-amber-500/20 animate-ping pointer-events-none" />
      )}

      {/* 非操作時のガイドUI */}
      {!originPos && (
        <div className="flex flex-col items-center justify-center pointer-events-none gap-1.5">
          <div
            className="relative rounded-full border border-dashed border-slate-600/80 flex items-center justify-center bg-slate-900/50 shadow-inner"
            style={{ width: radius * 1.9, height: radius * 1.9 }}
          >
            {/* 4方向ガイドドット */}
            <span className="absolute top-1.5 text-[9px] text-slate-500 font-bold">▲</span>
            <span className="absolute bottom-1.5 text-[9px] text-slate-500 font-bold">▼</span>
            <span className="absolute left-2 text-[9px] text-slate-500 font-bold">◀</span>
            <span className="absolute right-2 text-[9px] text-slate-500 font-bold">▶</span>

            {/* 中央エリア: 手動モードなら爆弾タップゾーンを明示 */}
            {allowTapBomb ? (
              <div className="w-12 h-12 rounded-full bg-gradient-to-br from-amber-500/25 to-rose-600/25 border-2 border-amber-400/60 flex flex-col items-center justify-center shadow-lg shadow-amber-500/15">
                <span className="text-base leading-none">💣</span>
                <span className="text-[8px] font-black text-amber-300 mt-0.5 leading-none">TAP</span>
              </div>
            ) : (
              <div className="w-10 h-10 rounded-full bg-sky-500/20 border border-sky-400/40 flex items-center justify-center text-sky-400 text-sm">
                🕹️
              </div>
            )}
          </div>

          <p className="text-slate-400 text-[10px] text-center font-semibold px-2">
            {allowTapBomb
              ? 'スライドで移動 ／ 中央タップで爆弾設置'
              : 'タッチ＆スライドして戦車を移動'}
          </p>
        </div>
      )}

      {/* 操作中のフローティングジョイスティック */}
      {originPos && (
        <div
          className="fixed pointer-events-none rounded-full border-2 border-sky-400/50 bg-slate-950/75 backdrop-blur-sm z-30 shadow-2xl"
          style={{
            width: radius * 2,
            height: radius * 2,
            left: originPos.x - radius,
            top: originPos.y - radius,
          }}
        >
          <div className="absolute inset-0 m-auto w-2.5 h-2.5 rounded-full bg-white/30" />
          <div className="absolute inset-2 rounded-full border border-sky-500/20" />
          <div
            className="absolute top-1/2 left-1/2 w-11 h-11 -mt-[22px] -ml-[22px] rounded-full bg-gradient-to-br from-sky-400 to-blue-600 border-2 border-sky-200 shadow-lg shadow-sky-500/50"
            style={{
              transform: `translate(${knobPos.x}px, ${knobPos.y}px)`,
            }}
          />
        </div>
      )}
    </div>
  );
}
