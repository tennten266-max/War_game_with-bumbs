// src/components/ConnectionBar.tsx
'use client';

import React, { useState } from 'react';
import { ServerConnectionStatus } from '@/types/game';

export type ScreenLabel =
  | 'メインメニュー'
  | 'ルーム作成・参加'
  | '待機ロビー'
  | '対戦中'
  | '試合結果';

interface ConnectionBarProps {
  screenLabel: ScreenLabel;
  serverStatus: ServerConnectionStatus;
  inRoom: boolean;
  roomId?: string;
  isCpuMode?: boolean;
  isP2PActive?: boolean;
  opponentConnected?: boolean;
  rightSlot?: React.ReactNode;
}

const SCREEN_ICONS: Record<ScreenLabel, string> = {
  メインメニュー: '🎮',
  'ルーム作成・参加': '🚪',
  待機ロビー: '🛡️',
  対戦中: '⚔️',
  試合結果: '🏆',
};

export function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export default function ConnectionBar({
  screenLabel,
  serverStatus,
  inRoom,
  roomId,
  isCpuMode = false,
  isP2PActive = false,
  opponentConnected = false,
  rightSlot,
}: ConnectionBarProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!roomId) return;
    const ok = await copyTextWithFallback(roomId);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  // 実際の通信状態に厳密同期したステータス表示
  let dotClass = 'bg-slate-400';
  let pingClass = '';
  let badgeClass = 'bg-slate-800/80 text-slate-300 border-slate-700/80';
  let statusText = '未接続';

  if (isCpuMode) {
    dotClass = 'bg-emerald-400';
    badgeClass = 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40';
    statusText = 'オフライン (CPU)';
  } else if (serverStatus === 'connected') {
    dotClass = 'bg-emerald-400';
    pingClass = 'bg-emerald-400';
    badgeClass = 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40';
    statusText = isP2PActive ? '接続中 (P2P)' : '接続中';
  } else if (serverStatus === 'reconnecting') {
    dotClass = 'bg-amber-400';
    pingClass = 'bg-amber-400';
    badgeClass = 'bg-amber-950/70 text-amber-300 border-amber-500/40';
    statusText = '再接続中';
  } else if (serverStatus === 'disconnected') {
    dotClass = 'bg-rose-500';
    badgeClass = 'bg-rose-950/70 text-rose-300 border-rose-500/40';
    statusText = '切断';
  }

  return (
    <header className="w-full max-w-lg bg-slate-900/85 backdrop-blur-xl border border-slate-800/90 rounded-2xl px-3.5 py-2.5 shadow-xl shrink-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {/* 左側: 現在の画面名 */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-7 h-7 rounded-lg bg-slate-800 border border-slate-700/80 flex items-center justify-center text-sm shrink-0">
            {SCREEN_ICONS[screenLabel]}
          </span>
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400 leading-none">
              BOMB BATTLE 2D
            </p>
            <h1 className="text-sm font-black text-white leading-tight truncate">{screenLabel}</h1>
          </div>
        </div>

        {/* 右側: 接続ステータス + ルームID + 任意スロット */}
        <div className="flex items-center gap-1.5 flex-wrap justify-end">
          {/* ルームIDピル（ルーム所属中のみ） */}
          {!isCpuMode && inRoom && roomId && (
            <button
              type="button"
              onClick={handleCopy}
              title="ルームIDをコピー"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-800/90 hover:bg-slate-700/90 border border-slate-700/80 text-[11px] font-mono font-bold text-sky-300 transition active:scale-95 cursor-pointer"
            >
              <span className="text-slate-400 font-sans text-[10px]">ID</span>
              <span className="tracking-wider">{roomId}</span>
              <span className="text-[10px] text-slate-400">{copied ? '✓' : '📋'}</span>
            </button>
          )}

          {/* 通信状態インジケータ */}
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold ${badgeClass}`}
          >
            <span className="relative flex h-2 w-2 shrink-0">
              {pingClass && (
                <span
                  className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${pingClass}`}
                />
              )}
              <span className={`relative inline-flex rounded-full h-2 w-2 ${dotClass}`} />
            </span>
            <span>{statusText}</span>
            {!isCpuMode && inRoom && serverStatus === 'connected' && (
              <span className="text-[10px] opacity-80 border-l border-emerald-500/30 pl-1.5">
                {opponentConnected ? '2/2人' : '1/2人'}
              </span>
            )}
          </div>

          {rightSlot}
        </div>
      </div>

      {/* コピー完了ミニフィードバック */}
      {copied && (
        <div className="mt-1.5 text-right text-[10px] font-bold text-emerald-400 animate-fade-in">
          ✓ ルームID「{roomId}」をコピーしました
        </div>
      )}
    </header>
  );
}
