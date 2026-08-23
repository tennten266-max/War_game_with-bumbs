// src/hooks/useWebRTC.ts
'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import Pusher, { Channel } from 'pusher-js';
import { ClientMessage, HostMessage, BombMode, GameMessage, GameMode, ConnectionMode } from '@/types/game';

const PUSHER_KEY = 'abfb8a02ac2faf89a956';
const PUSHER_CLUSTER = 'ap3';

export function useWebRTC() {
  const [connectionMode, setConnectionModeState] = useState<ConnectionMode>('pusher');
  const [gameMode, setGameModeState] = useState<GameMode>('online');
  const [peerId, setPeerId] = useState<string>('');
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [connectingStatus, setConnectingStatus] = useState<string>('');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [role, setRole] = useState<'host' | 'guest' | null>(null);

  // プレイヤー設定
  const [playerName, setPlayerNameState] = useState<string>('プレイヤー');
  const [bombMode, setBombModeState] = useState<BombMode>('manual');
  const [bombInterval, setBombIntervalState] = useState<number>(2.0);

  const [opponentName, setOpponentName] = useState<string>('');
  const [opponentBombMode, setOpponentBombMode] = useState<BombMode>('manual');
  const [opponentBombInterval, setOpponentBombInterval] = useState<number>(2.0);

  const connectionModeRef = useRef<ConnectionMode>('pusher');
  const gameModeRef = useRef<GameMode>('online');
  const roleRef = useRef<'host' | 'guest' | null>(null);
  const currentRoomIdRef = useRef<string>('');
  const listenersRef = useRef<Set<(data: any) => void>>(new Set());

  // Pusher 参照
  const pusherRef = useRef<Pusher | null>(null);
  const channelRef = useRef<Channel | null>(null);
  const isPusherSubscribedRef = useRef<boolean>(false);
  const handshakeIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // WebRTC (PeerJS) 参照
  const peerInstanceRef = useRef<any>(null);
  const dataConnRef = useRef<any>(null);

  // リレー・ポーリング参照
  const pollingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastPolledMessageIdRef = useRef<string>('');
  const lastRelayMoveSentTimeRef = useRef<number>(0);

  // 重複排除用メッセージID管理
  const processedMessageIdsRef = useRef<Set<string>>(new Set());

  const myInfoRef = useRef<{ name: string; bombMode: BombMode; bombInterval: number }>({
    name: 'プレイヤー',
    bombMode: 'manual',
    bombInterval: 2.0,
  });

  const clearHandshake = useCallback(() => {
    if (handshakeIntervalRef.current) {
      clearInterval(handshakeIntervalRef.current);
      handshakeIntervalRef.current = null;
    }
  }, []);

  // 初回マウント時にlocalStorageから設定を読み込み
  useEffect(() => {
    try {
      const savedName = localStorage.getItem('tank_game_player_name');
      if (savedName) {
        setPlayerNameState(savedName);
        myInfoRef.current.name = savedName;
      }
      const savedMode = localStorage.getItem('tank_game_bomb_mode') as BombMode;
      if (savedMode === 'manual' || savedMode === 'auto') {
        setBombModeState(savedMode);
        myInfoRef.current.bombMode = savedMode;
      }
      const savedInterval = localStorage.getItem('tank_game_bomb_interval');
      if (savedInterval) {
        const parsed = parseFloat(savedInterval);
        if (!isNaN(parsed) && parsed >= 0.5 && parsed <= 3.0) {
          setBombIntervalState(parsed);
          myInfoRef.current.bombInterval = parsed;
        }
      }
      const savedConnMode = localStorage.getItem('tank_game_connection_mode') as ConnectionMode;
      if (savedConnMode === 'local_p2p' || savedConnMode === 'webrtc_online' || savedConnMode === 'pusher') {
        setConnectionModeState(savedConnMode);
        connectionModeRef.current = savedConnMode;
      }
    } catch {
      // localStorage unavailable (SSR/private mode)
    }
  }, []);

  // メッセージディスパッチ（重複を排除してリスナーに通知）
  const dispatchMessage = useCallback((data: any, msgId?: string) => {
    if (!data || typeof data !== 'object') return;

    if (msgId) {
      if (processedMessageIdsRef.current.has(msgId)) return;
      processedMessageIdsRef.current.add(msgId);
      if (processedMessageIdsRef.current.size > 500) {
        const arr = Array.from(processedMessageIdsRef.current);
        processedMessageIdsRef.current = new Set(arr.slice(-250));
      }
    }

    // 1. 切断・退室・タイムアウトメッセージ
    if (data.type === 'DISCONNECT' || data.type === 'LEAVE_ROOM' || data.type === 'ROOM_DISBANDED') {
      clearHandshake();
      stopRelayPolling();
      if (dataConnRef.current) {
        try { dataConnRef.current.close(); } catch {}
        dataConnRef.current = null;
      }
      if (pusherRef.current && channelRef.current) {
        pusherRef.current.unsubscribe(channelRef.current.name);
        channelRef.current = null;
      }
      setIsConnected(false);
      setRole(null);
      roleRef.current = null;
      setOpponentName('');
      setConnectionError(data.reason || (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が退室しました。'));
    }

    if (data.type === 'TIMEOUT_DISCONNECT') {
      clearHandshake();
      stopRelayPolling();
      if (dataConnRef.current) {
        try { dataConnRef.current.close(); } catch {}
        dataConnRef.current = null;
      }
      if (pusherRef.current && channelRef.current) {
        pusherRef.current.unsubscribe(channelRef.current.name);
        channelRef.current = null;
      }
      setIsConnected(false);
      setRole(null);
      roleRef.current = null;
      setOpponentName('');
      setConnectionError(data.reason || '10秒以上無操作だったため、対戦が自動終了しました。');
    }

    // 2. 2Pからの参加検知 (CLIENT_JOINED / PLAYER_INFO) - 1P (Host) 側で受信
    if (data.type === 'CLIENT_JOINED' || (data.type === 'PLAYER_INFO' && roleRef.current === 'host')) {
      const incomingName = data.guestName || data.name;
      if (typeof incomingName === 'string') {
        setOpponentName(incomingName);
      }
      setIsConnected(true);
      setIsConnecting(false);
      setConnectingStatus('');

      // 1Pから即座にHOST_ACKを返信して2P側の接続を確定させる
      if (roleRef.current === 'host') {
        const ackPayload = {
          type: 'HOST_ACK',
          hostName: myInfoRef.current.name,
          config: {
            bombMode: myInfoRef.current.bombMode,
            bombInterval: myInfoRef.current.bombInterval,
          },
          bombMode: myInfoRef.current.bombMode,
          bombInterval: myInfoRef.current.bombInterval,
        };

        if (dataConnRef.current && dataConnRef.current.open) {
          try { dataConnRef.current.send(ackPayload); } catch {}
        }
        if (channelRef.current) {
          try {
            channelRef.current.trigger('client-HOST_ACK', ackPayload);
            channelRef.current.trigger('client-game-event', ackPayload);
          } catch {}
        }

        const roomId = currentRoomIdRef.current;
        if (roomId) {
          fetch('/api/relay', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'send_message',
              roomId: roomId,
              role: 'host',
              data: ackPayload,
            }),
          }).catch(() => {});
        }
      }
    }

    // 3. 1PからのACK受領 (HOST_ACK) - 2P (Guest) 側で受信
    if (data.type === 'HOST_ACK') {
      clearHandshake();
      if (typeof data.hostName === 'string') {
        setOpponentName(data.hostName);
      }
      const cfg = data.config || data;
      if (cfg.bombMode === 'manual' || cfg.bombMode === 'auto') {
        setBombModeState(cfg.bombMode);
        myInfoRef.current.bombMode = cfg.bombMode;
      }
      if (typeof cfg.bombInterval === 'number') {
        setBombIntervalState(cfg.bombInterval);
        myInfoRef.current.bombInterval = cfg.bombInterval;
      }
      setIsConnected(true);
      setIsConnecting(false);
      setConnectingStatus('');
      setConnectionError(null);
    }

    // 4. ホストからのルール更新同期
    if (data.type === 'ROOM_SETTINGS' || data.type === 'HOST_CONFIG' || data.type === 'START_GAME') {
      if (data.bombMode === 'manual' || data.bombMode === 'auto') {
        setBombModeState(data.bombMode);
        myInfoRef.current.bombMode = data.bombMode;
      }
      if (typeof data.bombInterval === 'number') {
        setBombIntervalState(data.bombInterval);
        myInfoRef.current.bombInterval = data.bombInterval;
      }
    }

    // 登録されている全リスナーに通知
    listenersRef.current.forEach((listener) => {
      try {
        listener(data);
      } catch (err) {
        console.error('Error in message listener:', err);
      }
    });
  }, [clearHandshake]);

  // 高速ポーリングループ（バックアップリレー）
  const startRelayPolling = useCallback((roomId: string, currentRole: 'host' | 'guest') => {
    if (pollingIntervalRef.current) clearInterval(pollingIntervalRef.current);

    const poll = async () => {
      if (!currentRoomIdRef.current) return;
      try {
        const res = await fetch('/api/relay', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'poll_messages',
            roomId: roomId,
            role: currentRole,
            lastMessageId: lastPolledMessageIdRef.current,
          }),
        });

        if (!res.ok) return;
        const result = await res.json();

        if (result.success && Array.isArray(result.messages)) {
          for (const msg of result.messages) {
            lastPolledMessageIdRef.current = msg.id;
            dispatchMessage(msg.data, msg.id);
          }

          if (result.room) {
            if (currentRole === 'host' && result.room.guestName) {
              setOpponentName(result.room.guestName);
              setIsConnected(true);
              setIsConnecting(false);
              setConnectingStatus('');
            }
            if (currentRole === 'guest' && result.room.hostName) {
              setOpponentName(result.room.hostName);
              setIsConnected(true);
              setIsConnecting(false);
              setConnectingStatus('');
              if (result.room.bombMode) {
                setBombModeState(result.room.bombMode);
                myInfoRef.current.bombMode = result.room.bombMode;
              }
              if (result.room.bombInterval) {
                setBombIntervalState(result.room.bombInterval);
                myInfoRef.current.bombInterval = result.room.bombInterval;
              }
            }

            if (result.room.status === 'playing' && currentRole === 'guest') {
              dispatchMessage({
                type: 'START_GAME',
                bombMode: result.room.bombMode,
                bombInterval: result.room.bombInterval,
              });
            }
          }
        }
      } catch {
        // network polling error ignore
      }
    };

    poll();
    pollingIntervalRef.current = setInterval(poll, 60);
  }, [dispatchMessage]);

  const stopRelayPolling = useCallback(() => {
    if (pollingIntervalRef.current) {
      clearInterval(pollingIntervalRef.current);
      pollingIntervalRef.current = null;
    }
  }, []);

  // Pusher初期化
  useEffect(() => {
    const initialId = Math.random().toString(36).substring(2, 6).toUpperCase();
    setPeerId(initialId);
    currentRoomIdRef.current = initialId;

    try {
      const pusher = new Pusher(PUSHER_KEY, {
        cluster: PUSHER_CLUSTER,
        forceTLS: true,
      });
      pusherRef.current = pusher;
    } catch {}

    return () => {
      clearHandshake();
      stopRelayPolling();
      pusherRef.current?.disconnect();
      if (peerInstanceRef.current) {
        peerInstanceRef.current.destroy();
      }
    };
  }, [clearHandshake, stopRelayPolling]);

  // メッセージ送信（接続モードに応じた最適経路送信）
  const sendMessage = useCallback((data: ClientMessage | HostMessage) => {
    if (gameModeRef.current === 'cpu') {
      return;
    }

    const currentRole = roleRef.current || 'host';
    const roomId = currentRoomIdRef.current;
    if (!roomId) return;

    const msgId = `${currentRole}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const payload = { ...data, _id: msgId, _fromRole: currentRole };

    // 1. WebRTC / local_p2p の場合は DataChannel で超低遅延直接送信
    if ((connectionModeRef.current === 'webrtc_online' || connectionModeRef.current === 'local_p2p') && dataConnRef.current && dataConnRef.current.open) {
      try {
        dataConnRef.current.send(payload);
        return;
      } catch {}
    }

    // 2. Pusher 直接送信（Pusherモード時）
    if (channelRef.current) {
      try {
        channelRef.current.trigger('client-game-event', payload);
        if (data.type === 'CLIENT_JOINED') channelRef.current.trigger('client-CLIENT_JOINED', payload);
        if (data.type === 'HOST_ACK') channelRef.current.trigger('client-HOST_ACK', payload);
      } catch {}
    }

    // 3. サーバーリレーへの確実な送信
    if (data.type === 'PLAYER_TRANSFORM' || data.type === 'MOVE') {
      const now = Date.now();
      if (now - lastRelayMoveSentTimeRef.current < 30) return;
      lastRelayMoveSentTimeRef.current = now;
    }

    fetch('/api/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'send_message',
        roomId: roomId,
        role: currentRole,
        data: payload,
      }),
    }).catch(() => {});
  }, []);

  // WebRTC (PeerJS) 初期化ヘルパー
  const initPeerJS = useCallback(async (customId?: string, isLocalOnly?: boolean): Promise<any> => {
    const { default: Peer } = await import('peerjs');
    return new Promise((resolve) => {
      const iceServers = isLocalOnly
        ? [] // ローカルP2Pモード: STUNなしで直接LAN/テザリング内接続
        : [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:global.stun.twilio.com:3478' },
          ];

      const peer = customId
        ? new Peer(customId, { config: { iceServers } })
        : new Peer({ config: { iceServers } });

      peer.on('open', (id) => {
        setPeerId(id.toUpperCase());
        currentRoomIdRef.current = id.toUpperCase();
        resolve(peer);
      });

      peer.on('error', (err) => {
        console.error('PeerJS error:', err);
      });

      peerInstanceRef.current = peer;
    });
  }, []);

  // ホストとして部屋を作成して待機 (1P)
  const startHosting = useCallback(async () => {
    clearHandshake();
    stopRelayPolling();
    setGameModeState('online');
    gameModeRef.current = 'online';
    setRole('host');
    roleRef.current = 'host';
    setIsConnected(false);
    setIsConnecting(false);
    setConnectionError(null);

    const roomId = currentRoomIdRef.current || peerId;
    const mode = connectionModeRef.current;

    // A. WebRTC / DS風ローカル モードの場合
    if (mode === 'local_p2p' || mode === 'webrtc_online') {
      try {
        const peer = await initPeerJS(roomId, mode === 'local_p2p');
        peer.on('connection', (conn: any) => {
          dataConnRef.current = conn;
          conn.on('open', () => {
            setIsConnected(true);
            setIsConnecting(false);
            setConnectingStatus('');
            conn.send({
              type: 'PLAYER_INFO',
              name: myInfoRef.current.name,
              bombMode: myInfoRef.current.bombMode,
              bombInterval: myInfoRef.current.bombInterval,
            });
          });
          conn.on('data', (data: any) => {
            dispatchMessage(data);
          });
          conn.on('close', () => {
            setIsConnected(false);
            setConnectionError('相手との接続が切れました。');
          });
        });
      } catch (err) {
        console.error('WebRTC host error:', err);
      }
    }

    // B. Pusher モードの場合
    if (pusherRef.current) {
      try {
        const channelName = `room-${roomId.toUpperCase()}`;
        const channel = pusherRef.current.subscribe(channelName);
        channelRef.current = channel;

        channel.bind('pusher:subscription_succeeded', () => {
          isPusherSubscribedRef.current = true;
        });

        const handleIncoming = (data: any) => {
          if (data && data._fromRole !== 'host') {
            dispatchMessage(data, data._id);
          }
        };

        channel.bind('game-event', handleIncoming);
        channel.bind('client-game-event', handleIncoming);
        channel.bind('client-CLIENT_JOINED', handleIncoming);
        channel.bind('client-HOST_ACK', handleIncoming);
      } catch {}
    }

    // サーバーに部屋を即時登録 ＆ 高速同期開始
    fetch('/api/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create_room',
        roomId: roomId,
        data: {
          playerName: myInfoRef.current.name,
          bombMode: myInfoRef.current.bombMode,
          bombInterval: myInfoRef.current.bombInterval,
        },
      }),
    }).catch(() => {});

    startRelayPolling(roomId, 'host');
  }, [peerId, startRelayPolling, stopRelayPolling, dispatchMessage, initPeerJS, clearHandshake]);

  // ゲストとして部屋に参加 (2P)
  const connectToHost = useCallback(async (hostId: string) => {
    const cleanHostId = hostId.toUpperCase().trim();
    if (!cleanHostId) return;

    clearHandshake();
    stopRelayPolling();
    setGameModeState('online');
    gameModeRef.current = 'online';
    setConnectionError(null);
    setIsConnecting(true);
    setIsConnected(false);
    setConnectingStatus('部屋に接続中...');

    currentRoomIdRef.current = cleanHostId;
    setRole('guest');
    roleRef.current = 'guest';

    const mode = connectionModeRef.current;

    // A. WebRTC / DS風ローカル モードの場合
    if (mode === 'local_p2p' || mode === 'webrtc_online') {
      try {
        const peer = await initPeerJS(undefined, mode === 'local_p2p');
        const conn = peer.connect(cleanHostId, { reliable: true });
        dataConnRef.current = conn;

        conn.on('open', () => {
          setIsConnected(true);
          setIsConnecting(false);
          setConnectingStatus('');
          conn.send({
            type: 'PLAYER_INFO',
            name: myInfoRef.current.name,
          });
        });

        conn.on('data', (data: any) => {
          dispatchMessage(data);
        });

        conn.on('close', () => {
          setIsConnected(false);
          setConnectionError('ホストとの接続が切断されました。');
        });

        setTimeout(() => {
          if (!conn.open && !isConnected) {
            setConnectionError('P2P直接接続に失敗しました。「🌐 どこでも対戦 (Pusher)」モードをお試しください。');
            setIsConnecting(false);
          }
        }, 6000);
      } catch (err) {
        console.error('WebRTC connect error:', err);
      }
    }

    // B. Pusher モードの場合 (Pusherチャネル購読 ＆ ハンドシェイクリトライ)
    if (pusherRef.current) {
      try {
        const channelName = `room-${cleanHostId}`;
        const channel = pusherRef.current.subscribe(channelName);
        channelRef.current = channel;

        channel.bind('pusher:subscription_succeeded', () => {
          isPusherSubscribedRef.current = true;

          // 2P (Guest): 購読完了後、1秒おきに最大10回 client-CLIENT_JOINED を送信
          let attempts = 0;
          const maxAttempts = 10;

          const sendJoinHandshake = () => {
            attempts++;
            setConnectingStatus(`ホストと同期中... (${attempts}/${maxAttempts})`);

            const joinPayload = {
              type: 'CLIENT_JOINED',
              guestName: myInfoRef.current.name,
              name: myInfoRef.current.name,
              bombMode: myInfoRef.current.bombMode,
              bombInterval: myInfoRef.current.bombInterval,
              _fromRole: 'guest',
              _id: `join-${Date.now()}-${attempts}`,
            };

            try {
              channel.trigger('client-CLIENT_JOINED', joinPayload);
              channel.trigger('client-game-event', joinPayload);
            } catch {}

            fetch('/api/relay', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'send_message',
                roomId: cleanHostId,
                role: 'guest',
                data: joinPayload,
              }),
            }).catch(() => {});

            if (attempts >= maxAttempts) {
              clearHandshake();
            }
          };

          sendJoinHandshake();
          handshakeIntervalRef.current = setInterval(sendJoinHandshake, 1000);
        });

        const handleIncoming = (data: any) => {
          if (data && data._fromRole !== 'guest') {
            dispatchMessage(data, data._id);
          }
        };

        channel.bind('game-event', handleIncoming);
        channel.bind('client-game-event', handleIncoming);
        channel.bind('client-HOST_ACK', handleIncoming);
        channel.bind('client-CLIENT_JOINED', handleIncoming);
      } catch {}
    }

    try {
      // サーバーリレーでルーム存在確認＆参加
      const res = await fetch('/api/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'join_room',
          roomId: cleanHostId,
          role: 'guest',
          data: {
            playerName: myInfoRef.current.name,
          },
        }),
      });

      const result = await res.json();

      if (res.ok && result.success) {
        setIsConnected(true);
        setIsConnecting(false);
        setConnectingStatus('');
        if (result.room?.hostName) setOpponentName(result.room.hostName);
        if (result.room?.bombMode) {
          setBombModeState(result.room.bombMode);
          myInfoRef.current.bombMode = result.room.bombMode;
        }
        if (result.room?.bombInterval) {
          setBombIntervalState(result.room.bombInterval);
          myInfoRef.current.bombInterval = result.room.bombInterval;
        }
        startRelayPolling(cleanHostId, 'guest');
      } else {
        if (mode === 'pusher') {
          setIsConnecting(false);
          setConnectingStatus('');
          setRole(null);
          roleRef.current = null;
          setConnectionError('部屋が見つかりませんでした。入力したIDに間違いがないか確認してください。');
        }
      }
    } catch {
      // fallback
    }
  }, [startRelayPolling, stopRelayPolling, dispatchMessage, initPeerJS, clearHandshake, isConnected]);

  const setConnectionMode = useCallback((mode: ConnectionMode) => {
    setConnectionModeState(mode);
    connectionModeRef.current = mode;
    try {
      localStorage.setItem('tank_game_connection_mode', mode);
    } catch {}
  }, []);

  const setGameMode = useCallback((mode: GameMode) => {
    setGameModeState(mode);
    gameModeRef.current = mode;
  }, []);

  const startCpuGame = useCallback(() => {
    clearHandshake();
    stopRelayPolling();
    setGameModeState('cpu');
    gameModeRef.current = 'cpu';
    setRole('host');
    roleRef.current = 'host';
    setOpponentName('🤖 CPU (Bot)');
    setOpponentBombMode(myInfoRef.current.bombMode);
    setOpponentBombInterval(myInfoRef.current.bombInterval);
    setIsConnected(true);
    setIsConnecting(false);
    setConnectingStatus('');
    setConnectionError(null);
  }, [stopRelayPolling, clearHandshake]);

  const startGame = useCallback(() => {
    const roomId = currentRoomIdRef.current || peerId;
    const startPayload: GameMessage = {
      type: 'START_GAME',
      bombMode: myInfoRef.current.bombMode,
      bombInterval: myInfoRef.current.bombInterval,
    };

    if (dataConnRef.current && dataConnRef.current.open) {
      try { dataConnRef.current.send(startPayload); } catch {}
    }

    if (channelRef.current) {
      try { channelRef.current.trigger('client-game-event', startPayload); } catch {}
    }

    if (gameModeRef.current === 'online' && roomId) {
      fetch('/api/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start_game',
          roomId: roomId,
          role: 'host',
          data: {
            bombMode: myInfoRef.current.bombMode,
            bombInterval: myInfoRef.current.bombInterval,
          },
        }),
      }).catch(() => {});
    }

    sendMessage(startPayload);
  }, [peerId, sendMessage]);

  const setPlayerName = useCallback((name: string) => {
    setPlayerNameState(name);
    myInfoRef.current.name = name;
    try {
      localStorage.setItem('tank_game_player_name', name);
    } catch {}
    sendMessage({
      type: 'PLAYER_INFO',
      name,
      bombMode: myInfoRef.current.bombMode,
      bombInterval: myInfoRef.current.bombInterval,
    });
  }, [sendMessage]);

  const setBombMode = useCallback((mode: BombMode) => {
    setBombModeState(mode);
    myInfoRef.current.bombMode = mode;
    setOpponentBombMode(mode);
    try {
      localStorage.setItem('tank_game_bomb_mode', mode);
    } catch {}
    sendMessage({
      type: 'ROOM_SETTINGS',
      bombMode: mode,
      bombInterval: myInfoRef.current.bombInterval,
    });
  }, [sendMessage]);

  const setBombInterval = useCallback((interval: number) => {
    setBombIntervalState(interval);
    myInfoRef.current.bombInterval = interval;
    setOpponentBombInterval(interval);
    try {
      localStorage.setItem('tank_game_bomb_interval', interval.toString());
    } catch {}
    sendMessage({
      type: 'ROOM_SETTINGS',
      bombMode: myInfoRef.current.bombMode,
      bombInterval: interval,
    });
  }, [sendMessage]);

  const disconnect = useCallback(() => {
    clearHandshake();
    stopRelayPolling();

    if (dataConnRef.current) {
      try { dataConnRef.current.close(); } catch {}
      dataConnRef.current = null;
    }

    if (pusherRef.current && channelRef.current) {
      pusherRef.current.unsubscribe(channelRef.current.name);
      channelRef.current = null;
    }

    setIsConnected(false);
    setIsConnecting(false);
    setConnectingStatus('');
    setRole(null);
    roleRef.current = null;
    setOpponentName('');
    processedMessageIdsRef.current.clear();
  }, [stopRelayPolling, clearHandshake]);

  const leaveRoom = useCallback((reason?: string) => {
    const currentRole = roleRef.current;
    const leaveType = currentRole === 'host' ? 'ROOM_DISBANDED' : 'LEAVE_ROOM';
    const payload = {
      type: leaveType,
      reason: reason || (currentRole === 'host' ? 'ホストが部屋を解散しました。' : '相手が退室しました。'),
    };

    if (dataConnRef.current && dataConnRef.current.open) {
      try { dataConnRef.current.send(payload); } catch {}
    }

    if (channelRef.current) {
      try {
        channelRef.current.trigger('client-LEAVE_ROOM', payload);
        channelRef.current.trigger('client-game-event', payload);
      } catch {}
    }

    const roomId = currentRoomIdRef.current;
    if (roomId && currentRole && gameModeRef.current === 'online') {
      fetch('/api/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'leave_room',
          roomId: roomId,
          role: currentRole,
        }),
      }).catch(() => {});
    }

    disconnect();
  }, [disconnect]);

  const onMessage = useCallback((callback: (data: any) => void) => {
    listenersRef.current.add(callback);
    return () => {
      listenersRef.current.delete(callback);
    };
  }, []);

  return {
    connectionMode,
    setConnectionMode,
    gameMode,
    isCpuMode: gameMode === 'cpu',
    setGameMode,
    startCpuGame,
    startGame,
    peerId,
    isConnected,
    isConnecting,
    connectingStatus,
    connectionError,
    setConnectionError,
    role,
    playerName,
    setPlayerName,
    bombMode,
    setBombMode,
    bombInterval,
    setBombInterval,
    opponentName,
    opponentBombMode,
    opponentBombInterval,
    startHosting,
    connectToHost,
    disconnect,
    leaveRoom,
    sendMessage,
    onMessage,
  };
}