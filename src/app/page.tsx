// src/app/page.tsx
'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useWebRTCContext } from '@/context/WebRTCContext';
import { GameMessage } from '@/types/game';
import { normalizeRoomId } from '@/hooks/useWebRTC';
import ConnectionBar, { ScreenLabel, copyTextWithFallback } from '@/components/ConnectionBar';
import InfoModal from '@/components/InfoModal';

const INTERVAL_OPTIONS = [0.5, 1.0, 1.5, 2.0, 2.5, 3.0];

type PreGameView = 'menu' | 'room_setup' | 'cpu_setup';

export default function HomePage() {
  const router = useRouter();
  const {
    isCpuMode,
    setGameMode,
    startCpuGame,
    startGame,
    roomId,
    inRoom,
    serverStatus,
    isConnected,
    isConnecting,
    isRoomReady,
    isP2PActive,
    connectingStatus,
    connectionError,
    setConnectionError,
    lobbyNotice,
    setLobbyNotice,
    role,
    playerName,
    setPlayerName,
    bombMode,
    setBombMode,
    bombInterval,
    setBombInterval,
    opponentName,
    startHosting,
    connectToHost,
    leaveRoom,
    onMessage,
  } = useWebRTCContext();

  const [view, setView] = useState<PreGameView>('menu');
  const [inputHostId, setInputHostId] = useState('');
  const [copiedId, setCopiedId] = useState(false);

  // ルーム所属中（ゲームからロビーへ戻ってきた場合を含む）は自動的に待機ロビーを表示
  const isLobby = inRoom && !isCpuMode && role !== null;

  // 現在の画面ラベルを明確に決定
  const screenLabel: ScreenLabel = isLobby
    ? '待機ロビー'
    : view === 'room_setup'
    ? 'ルーム作成・参加'
    : 'メインメニュー';

  // ゲスト側：ホストからの START_GAME を受信して対戦画面へ自動遷移
  useEffect(() => {
    const unsubscribe = onMessage((data: GameMessage) => {
      if (data && data.type === 'START_GAME') {
        if (data.bombMode) {
          setBombMode(data.bombMode);
        }
        if (typeof data.bombInterval === 'number') {
          setBombInterval(data.bombInterval);
        }
        router.push('/game');
      }
    });
    return unsubscribe;
  }, [onMessage, router, setBombMode, setBombInterval]);

  // ルームIDコピー処理
  const handleCopyRoomId = async () => {
    if (!roomId) return;
    const ok = await copyTextWithFallback(roomId);
    if (ok) {
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 2000);
    }
  };

  // CPU対戦開始
  const handleStartCpuGame = () => {
    startCpuGame();
    router.push('/game');
  };

  // ルーム作成 (Host)
  const handleCreateRoom = () => {
    setGameMode('online');
    setConnectionError(null);
    setLobbyNotice(null);
    startHosting();
  };

  // ルーム参加 (Guest)
  const handleJoinRoom = () => {
    const clean = normalizeRoomId(inputHostId);
    if (!clean) {
      setConnectionError('ルームID（半角英小文字・数字）を入力してください。');
      return;
    }
    setGameMode('online');
    setConnectionError(null);
    setLobbyNotice(null);
    connectToHost(clean);
  };

  // 明示的な部屋解散・退出（ここで通信を切断しメニューへ戻る）
  const handleLeaveRoom = () => {
    leaveRoom(role === 'host' ? 'ホストが部屋を解散しました。' : '相手が部屋を退出しました。');
    setConnectionError(null);
    setLobbyNotice(null);
    setInputHostId('');
    setView('room_setup');
  };

  // ホストが「対戦を開始する」を押した時
  const handleStartGame = () => {
    if (!isConnected) return;
    startGame();
    setTimeout(() => {
      router.push('/game');
    }, 60);
  };

  const isHost = role === 'host';
  const isGuest = role === 'guest';

  // ロビーの1P/2P表示用
  const hostDisplayName = isHost ? playerName || 'プレイヤー' : opponentName || 'ホスト';
  const guestDisplayName = isGuest ? playerName || 'プレイヤー' : opponentName || '';
  const hostOnline = isHost ? serverStatus === 'connected' : isConnected;
  const guestOnline = isGuest ? serverStatus === 'connected' : isConnected;
  const canStartMatch = isLobby && isHost && isConnected && serverStatus === 'connected';

  return (
    <main className="min-h-[100dvh] bg-arena-grid text-slate-100 flex flex-col items-center px-3.5 pt-3 pb-16 select-none relative overflow-x-hidden">
      {/* 常時表示のトップステータスバー */}
      <ConnectionBar
        screenLabel={screenLabel}
        serverStatus={serverStatus}
        inRoom={isLobby}
        roomId={roomId}
        isCpuMode={false}
        isP2PActive={isP2PActive}
        opponentConnected={isConnected}
      />

      <div className="w-full max-w-lg flex-1 flex flex-col justify-center py-5 space-y-4">
        {/* 接続エラーバナー */}
        {connectionError && (
          <div className="p-4 bg-rose-950/90 border border-rose-500/60 rounded-2xl text-rose-100 text-xs space-y-3 shadow-2xl animate-pop-in backdrop-blur-md">
            <div className="flex items-start gap-3">
              <span className="w-8 h-8 rounded-xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center text-base shrink-0">
                ⚠️
              </span>
              <div className="space-y-0.5 flex-1">
                <p className="font-black text-rose-300 text-sm">通信通知</p>
                <p className="leading-relaxed text-rose-100/90">{connectionError}</p>
              </div>
            </div>
            <div className="flex gap-2">
              {inputHostId.trim() && !isLobby && (
                <button
                  type="button"
                  onClick={handleJoinRoom}
                  className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-500 font-bold rounded-xl shadow transition active:scale-[0.98] text-xs text-white cursor-pointer"
                >
                  🔄 もう一度参加する
                </button>
              )}
              <button
                type="button"
                onClick={() => setConnectionError(null)}
                className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold rounded-xl border border-slate-700 transition active:scale-[0.98] text-xs cursor-pointer"
              >
                閉じる
              </button>
            </div>
          </div>
        )}

        {/* ============================================================
            画面1: タイトル・メインメニュー
           ============================================================ */}
        {!isLobby && view === 'menu' && (
          <div key="menu" className="space-y-5 animate-fade-slide-in">
            {/* ヒーロータイトル */}
            <div className="text-center space-y-2 py-2">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-500/10 border border-blue-400/30 text-blue-300 text-[11px] font-bold tracking-wide">
                <span>💥</span>
                <span>ONLINE 2D TANK ARENA</span>
              </div>
              <h2 className="text-4xl sm:text-5xl font-black tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-sky-400 via-amber-300 to-rose-400 drop-shadow">
                BOMB BATTLE 2D
              </h2>
              <p className="text-xs sm:text-sm text-slate-400 font-medium">
                爆弾と読み合いで制するリアルタイム2D戦車バトル
              </p>
            </div>

            {/* プレイヤー名カード */}
            <div className="bg-slate-900/80 backdrop-blur-xl p-4 rounded-2xl border border-slate-800/90 shadow-xl space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
                  <span>🪪</span> プレイヤー名
                </label>
                <span className="text-[10px] text-slate-500">最大12文字</span>
              </div>
              <input
                type="text"
                maxLength={12}
                placeholder="プレイヤー名を入力"
                value={playerName}
                onChange={(e) => setPlayerName(e.target.value)}
                className="w-full px-4 py-3 bg-slate-950/90 border border-slate-700/80 rounded-xl text-white font-bold text-sm placeholder:text-slate-600 focus:outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 transition"
              />
            </div>

            {/* モード選択カード */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* オンライン対戦 */}
              <button
                type="button"
                onClick={() => {
                  setGameMode('online');
                  setConnectionError(null);
                  setView('room_setup');
                }}
                className="group relative overflow-hidden text-left p-5 rounded-2xl bg-gradient-to-br from-blue-600/25 via-slate-900/90 to-slate-900 border border-blue-500/40 hover:border-blue-400 shadow-xl transition-all active:scale-[0.98] cursor-pointer"
              >
                <div className="flex items-start justify-between mb-3">
                  <span className="w-11 h-11 rounded-xl bg-blue-500/20 border border-blue-400/40 flex items-center justify-center text-2xl group-hover:scale-110 transition">
                    🌐
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-[10px] font-bold">
                    2人対戦
                  </span>
                </div>
                <h3 className="text-base font-black text-white mb-1">オンライン対戦</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  ルームIDを共有して友達とリアルタイム対戦
                </p>
                <div className="mt-3 text-xs font-bold text-sky-400 flex items-center gap-1 group-hover:translate-x-1 transition">
                  <span>ルーム作成・参加へ</span>
                  <span>→</span>
                </div>
              </button>

              {/* CPU対戦 */}
              <button
                type="button"
                onClick={() => {
                  setGameMode('cpu');
                  setConnectionError(null);
                  setView('cpu_setup');
                }}
                className="group relative overflow-hidden text-left p-5 rounded-2xl bg-gradient-to-br from-emerald-600/20 via-slate-900/90 to-slate-900 border border-emerald-500/40 hover:border-emerald-400 shadow-xl transition-all active:scale-[0.98] cursor-pointer"
              >
                <div className="flex items-start justify-between mb-3">
                  <span className="w-11 h-11 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-2xl group-hover:scale-110 transition">
                    🤖
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">
                    1人プレイ
                  </span>
                </div>
                <h3 className="text-base font-black text-white mb-1">CPU対戦 (Bot)</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  回避・追尾AI搭載のBotと今すぐ練習・対戦
                </p>
                <div className="mt-3 text-xs font-bold text-emerald-400 flex items-center gap-1 group-hover:translate-x-1 transition">
                  <span>ルール設定・開始へ</span>
                  <span>→</span>
                </div>
              </button>
            </div>
          </div>
        )}

        {/* ============================================================
            CPU対戦ルール設定画面
           ============================================================ */}
        {!isLobby && view === 'cpu_setup' && (
          <div key="cpu_setup" className="space-y-4 animate-fade-slide-in">
            <button
              type="button"
              onClick={() => setView('menu')}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-400 hover:text-white transition cursor-pointer"
            >
              <span>←</span>
              <span>メインメニューに戻る</span>
            </button>

            <div className="bg-slate-900/85 backdrop-blur-xl p-5 rounded-2xl border border-emerald-500/30 shadow-2xl space-y-4">
              <div className="flex items-center gap-3">
                <span className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-xl">
                  🤖
                </span>
                <div>
                  <h2 className="text-base font-black text-white">1人プレイ (vs CPU)</h2>
                  <p className="text-xs text-slate-400">ルールを選んで対戦を開始します</p>
                </div>
              </div>

              {/* 爆弾ルール設定 */}
              <div className="space-y-2.5 pt-2 border-t border-slate-800">
                <label className="text-xs font-bold text-slate-300 block">爆弾の設置モード</label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setBombMode('manual')}
                    className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                      bombMode === 'manual'
                        ? 'bg-blue-600/20 border-blue-400 text-white shadow-lg shadow-blue-500/10'
                        : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-lg mb-1">🎮</div>
                    <div className="text-xs font-black">手動設置</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">パッドタップ / ボタン</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBombMode('auto')}
                    className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                      bombMode === 'auto'
                        ? 'bg-amber-500/20 border-amber-400 text-white shadow-lg shadow-amber-500/10'
                        : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-lg mb-1">⏱️</div>
                    <div className="text-xs font-black">自動設置</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">一定間隔で自動投下</div>
                  </button>
                </div>

                {bombMode === 'auto' && (
                  <div className="pt-2 space-y-2 animate-fade-in">
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-slate-400 font-semibold">自動設置の間隔</span>
                      <span className="font-black text-amber-400">{bombInterval.toFixed(1)} 秒ごと</span>
                    </div>
                    <div className="grid grid-cols-6 gap-1.5">
                      {INTERVAL_OPTIONS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setBombInterval(val)}
                          className={`py-2 text-xs font-bold rounded-lg border transition cursor-pointer ${
                            bombInterval === val
                              ? 'bg-amber-500 border-amber-300 text-slate-950 shadow'
                              : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                          }`}
                        >
                          {val.toFixed(1)}s
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={handleStartCpuGame}
                className="w-full py-4 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-black text-base rounded-xl shadow-xl shadow-emerald-500/20 transition active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>⚔️</span>
                <span>CPU対戦を開始する</span>
              </button>
            </div>
          </div>
        )}

        {/* ============================================================
            画面2: ルーム作成・ルーム参加
           ============================================================ */}
        {!isLobby && view === 'room_setup' && (
          <div key="room_setup" className="space-y-4 animate-fade-slide-in">
            <button
              type="button"
              onClick={() => {
                setConnectionError(null);
                setView('menu');
              }}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-400 hover:text-white transition cursor-pointer"
            >
              <span>←</span>
              <span>メインメニューに戻る</span>
            </button>

            {/* ホスト: 部屋を作成するカード */}
            <div className="bg-slate-900/85 backdrop-blur-xl p-5 rounded-2xl border border-blue-500/30 shadow-xl space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="w-9 h-9 rounded-xl bg-blue-500/20 border border-blue-400/40 flex items-center justify-center text-lg">
                    👑
                  </span>
                  <div>
                    <h2 className="text-sm font-black text-white">新しく部屋を作成する</h2>
                    <p className="text-[11px] text-slate-400">1P (Host) としてルームIDを発行</p>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-md bg-blue-500/15 border border-blue-500/30 text-blue-300 text-[10px] font-bold">
                  HOST
                </span>
              </div>

              <button
                type="button"
                onClick={handleCreateRoom}
                className="w-full py-3.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-black text-sm rounded-xl shadow-lg shadow-blue-600/25 transition active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>✨</span>
                <span>部屋を作成してロビーへ進む</span>
              </button>
            </div>

            <div className="flex items-center gap-3 px-2">
              <div className="flex-1 h-px bg-slate-800" />
              <span className="text-[11px] font-bold text-slate-500">または</span>
              <div className="flex-1 h-px bg-slate-800" />
            </div>

            {/* ゲスト: ルームIDで参加するカード */}
            <div className="bg-slate-900/85 backdrop-blur-xl p-5 rounded-2xl border border-emerald-500/30 shadow-xl space-y-3.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-lg">
                    ⚔️
                  </span>
                  <div>
                    <h2 className="text-sm font-black text-white">ルームIDで参加する</h2>
                    <p className="text-[11px] text-slate-400">2P (Guest) として友達の部屋に合流</p>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-md bg-rose-500/15 border border-rose-500/30 text-rose-300 text-[10px] font-bold">
                  GUEST
                </span>
              </div>

              <div className="space-y-2">
                <input
                  type="text"
                  inputMode="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={6}
                  placeholder="ルームIDを入力 (例: a / k4 / a8k2m9)"
                  value={inputHostId}
                  onChange={(e) => setInputHostId(normalizeRoomId(e.target.value))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && inputHostId.trim()) {
                      handleJoinRoom();
                    }
                  }}
                  className="w-full px-4 py-3.5 bg-slate-950/90 border border-slate-700/90 rounded-xl text-center text-lg font-mono font-bold tracking-[0.2em] text-emerald-300 placeholder:text-slate-600 placeholder:tracking-normal placeholder:font-sans placeholder:text-sm focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 transition"
                />
                <p className="text-[10px] text-slate-500 text-center">
                  数字 (0〜9) と小文字アルファベット (a〜z) の1〜6文字ID
                </p>
              </div>

              <button
                type="button"
                onClick={handleJoinRoom}
                disabled={!inputHostId.trim()}
                className="w-full py-3.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:from-slate-800 disabled:to-slate-800 disabled:text-slate-500 text-white font-black text-sm rounded-xl shadow-lg shadow-emerald-600/20 disabled:shadow-none transition active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer disabled:cursor-not-allowed"
              >
                <span>🚀</span>
                <span>この部屋に参加する</span>
              </button>
            </div>
          </div>
        )}

        {/* ============================================================
            画面3: 待機ロビー（Host / Guest 共通・接続維持対応）
           ============================================================ */}
        {isLobby && (
          <div key="lobby" className="space-y-3.5 animate-fade-slide-in">
            {/* ロビー通知トースト（ロビー復帰・再接続通知） */}
            {lobbyNotice && (
              <div className="px-3.5 py-2.5 bg-sky-950/80 border border-sky-500/40 rounded-xl flex items-center justify-between gap-2 text-xs text-sky-200 animate-fade-in">
                <span className="flex items-center gap-2">
                  <span>ℹ️</span>
                  <span className="font-semibold">{lobbyNotice}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setLobbyNotice(null)}
                  className="text-sky-400 hover:text-white text-xs font-bold px-1.5 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}

            {/* ルームID表示＆コピーカード（Host・Guest双方で常時確認可能） */}
            <div className="bg-slate-900/90 backdrop-blur-xl p-4 rounded-2xl border border-slate-800 shadow-xl">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[11px] font-bold text-slate-400 mb-0.5 flex items-center gap-1.5">
                    <span>🔑</span>
                    <span>ルームID</span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300 font-semibold">
                      {isHost ? 'あなたは Host (1P)' : 'あなたは Guest (2P)'}
                    </span>
                  </p>
                  {isRoomReady && roomId ? (
                    <p className="text-2xl sm:text-3xl font-mono font-black tracking-[0.22em] text-sky-400 select-all">
                      {roomId}
                    </p>
                  ) : (
                    <p className="text-base font-bold text-amber-400 animate-pulse py-1">
                      {connectingStatus || 'ルームを準備中...'}
                    </p>
                  )}
                </div>

                {roomId && (
                  <button
                    type="button"
                    onClick={handleCopyRoomId}
                    className={`shrink-0 px-3.5 py-2.5 rounded-xl font-bold text-xs border transition active:scale-95 flex items-center gap-1.5 cursor-pointer ${
                      copiedId
                        ? 'bg-emerald-600/20 border-emerald-400 text-emerald-300'
                        : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                    }`}
                  >
                    <span>{copiedId ? '✓' : '📋'}</span>
                    <span>{copiedId ? 'コピーしました' : 'コピー'}</span>
                  </button>
                )}
              </div>
              {isHost && !isConnected && isRoomReady && (
                <p className="text-[11px] text-slate-400 mt-2 pt-2 border-t border-slate-800/80">
                  このルームIDを対戦相手に伝えて「ルームIDで参加」から入力してもらってください。
                </p>
              )}
            </div>

            {/* 2プレイヤー接続ステータスカード（1P Host vs 2P Guest） */}
            <div className="grid grid-cols-2 gap-2.5">
              {/* 1P (Host) */}
              <div
                className={`p-3.5 rounded-2xl border transition ${
                  hostOnline
                    ? 'bg-blue-950/35 border-blue-500/50 shadow-lg shadow-blue-500/10'
                    : 'bg-slate-900/70 border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="px-2 py-0.5 rounded-md bg-blue-500/20 text-blue-300 text-[10px] font-black">
                    👑 1P HOST
                  </span>
                  {isHost && (
                    <span className="text-[10px] font-bold text-sky-400 bg-sky-500/10 px-1.5 py-0.5 rounded">
                      あなた
                    </span>
                  )}
                </div>
                <p className="text-sm font-black text-white truncate">{hostDisplayName}</p>
                <div className="mt-2 flex items-center gap-1.5 text-[11px] font-bold">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      hostOnline ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  <span className={hostOnline ? 'text-emerald-400' : 'text-amber-300'}>
                    {hostOnline ? '接続済み' : '接続中...'}
                  </span>
                </div>
              </div>

              {/* 2P (Guest) */}
              <div
                className={`p-3.5 rounded-2xl border transition ${
                  guestOnline
                    ? 'bg-rose-950/35 border-rose-500/50 shadow-lg shadow-rose-500/10'
                    : 'bg-slate-900/60 border-dashed border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="px-2 py-0.5 rounded-md bg-rose-500/20 text-rose-300 text-[10px] font-black">
                    ⚔️ 2P GUEST
                  </span>
                  {isGuest && (
                    <span className="text-[10px] font-bold text-rose-300 bg-rose-500/10 px-1.5 py-0.5 rounded">
                      あなた
                    </span>
                  )}
                </div>
                <p
                  className={`text-sm font-black truncate ${
                    guestDisplayName ? 'text-white' : 'text-slate-500'
                  }`}
                >
                  {guestDisplayName || '参加待ち...'}
                </p>
                <div className="mt-2 flex items-center gap-1.5 text-[11px] font-bold">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      guestOnline ? 'bg-emerald-400' : 'bg-slate-500 animate-pulse'
                    }`}
                  />
                  <span className={guestOnline ? 'text-emerald-400' : 'text-slate-400'}>
                    {guestOnline ? '接続済み' : isConnecting ? '接続中...' : '未接続 (待機中)'}
                  </span>
                </div>
              </div>
            </div>

            {/* 対戦ルール設定パネル */}
            <div className="bg-slate-900/85 backdrop-blur-xl p-4 rounded-2xl border border-slate-800 shadow-xl space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-black text-slate-200 flex items-center gap-1.5">
                  <span>⚙️</span> 対戦ルール設定
                </h3>
                {isGuest ? (
                  <span className="text-[10px] font-bold text-amber-300 bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 rounded-full">
                    👑 ホスト設定に自動同期
                  </span>
                ) : (
                  <span className="text-[10px] font-bold text-sky-300 bg-sky-500/10 px-2 py-0.5 rounded-full">
                    変更可能
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isGuest}
                  onClick={() => setBombMode('manual')}
                  className={`p-3 rounded-xl border text-left transition ${
                    bombMode === 'manual'
                      ? 'bg-blue-600/20 border-blue-400 text-white'
                      : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                  } ${isGuest ? 'opacity-80 cursor-not-allowed' : 'cursor-pointer'}`}
                >
                  <div className="text-base">🎮 手動設置</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">タップ & ボタン対応</div>
                </button>
                <button
                  type="button"
                  disabled={isGuest}
                  onClick={() => setBombMode('auto')}
                  className={`p-3 rounded-xl border text-left transition ${
                    bombMode === 'auto'
                      ? 'bg-amber-500/20 border-amber-400 text-white'
                      : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                  } ${isGuest ? 'opacity-80 cursor-not-allowed' : 'cursor-pointer'}`}
                >
                  <div className="text-base">⏱️ 自動設置</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {bombInterval.toFixed(1)}秒間隔で自動投下
                  </div>
                </button>
              </div>

              {bombMode === 'auto' && (
                <div className="pt-2 border-t border-slate-800/80 space-y-1.5 animate-fade-in">
                  <div className="flex justify-between items-center text-[11px]">
                    <span className="text-slate-400 font-semibold">自動設置の間隔</span>
                    <span className="font-black text-amber-400">{bombInterval.toFixed(1)} 秒ごと</span>
                  </div>
                  <div className="grid grid-cols-6 gap-1.5">
                    {INTERVAL_OPTIONS.map((val) => (
                      <button
                        key={val}
                        type="button"
                        disabled={isGuest}
                        onClick={() => setBombInterval(val)}
                        className={`py-1.5 text-xs font-bold rounded-lg border transition ${
                          bombInterval === val
                            ? 'bg-amber-500 border-amber-300 text-slate-950 shadow'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                        } ${isGuest ? 'opacity-75 cursor-not-allowed' : 'cursor-pointer'}`}
                      >
                        {val.toFixed(1)}s
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* 試合開始ステータス＆アクション */}
            <div className="bg-slate-900/90 backdrop-blur-xl p-4 rounded-2xl border border-slate-800 shadow-xl space-y-3">
              {isConnected ? (
                <>
                  <div className="flex items-center justify-between text-xs px-1">
                    <span className="font-bold text-emerald-400 flex items-center gap-1.5">
                      <span>🟢</span>
                      <span>対戦準備OK！</span>
                    </span>
                    <span className="text-[11px] text-slate-400">
                      {isHost ? 'ボタンを押して開始できます' : 'ホストの開始待ち'}
                    </span>
                  </div>

                  {isHost ? (
                    <button
                      type="button"
                      disabled={!canStartMatch}
                      onClick={handleStartGame}
                      className="w-full py-4 bg-gradient-to-r from-rose-600 via-orange-500 to-amber-500 hover:brightness-110 disabled:opacity-50 text-white font-black text-lg rounded-xl shadow-xl shadow-rose-600/25 transition active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <span>⚔️</span>
                      <span>対戦を開始する</span>
                    </button>
                  ) : (
                    <div className="w-full py-3.5 px-4 bg-slate-950/80 border border-amber-500/30 rounded-xl text-amber-300 text-xs sm:text-sm font-bold text-center flex items-center justify-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping" />
                      <span>ホストが対戦を開始するのを待っています...</span>
                    </div>
                  )}
                </>
              ) : (
                <div className="py-3 px-4 bg-slate-950/70 border border-slate-800 rounded-xl flex items-center justify-center gap-2.5 text-slate-300 text-xs sm:text-sm font-semibold">
                  <div className="w-4 h-4 border-2 border-sky-400 border-t-transparent rounded-full animate-spin shrink-0" />
                  <span>
                    {isHost
                      ? isRoomReady
                        ? '対戦相手の参加を待っています...'
                        : connectingStatus || 'ルームを準備中...'
                      : connectingStatus || 'ホストに接続しています...'}
                  </span>
                </div>
              )}

              {/* 明示的な部屋解散・退出ボタン */}
              <button
                type="button"
                onClick={handleLeaveRoom}
                className="w-full py-2.5 bg-slate-950/80 hover:bg-rose-950/50 text-slate-400 hover:text-rose-300 text-xs font-bold rounded-xl border border-slate-800 hover:border-rose-500/40 transition active:scale-[0.98] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span>🚪</span>
                <span>{isHost ? '部屋を解散して切断する' : '部屋を退出して切断する'}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 遊び方・ライセンス情報モーダル */}
      <InfoModal />
    </main>
  );
}
