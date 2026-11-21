// src/hooks/useWebRTC.ts
'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import mqtt, { MqttClient } from 'mqtt';
import { ClientMessage, HostMessage, BombMode, GameMessage, GameMode, ConnectionMode } from '@/types/game';

// 高信頼・認証不要・全端末対応の公開 WebSocket ブローカー
const PRIMARY_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const BACKUP_BROKER = 'wss://broker.hivemq.com:8884/mqtt';

export function useWebRTC() {
  const [connectionMode] = useState<ConnectionMode>('pusher');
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

  const gameModeRef = useRef<GameMode>('online');
  const roleRef = useRef<'host' | 'guest' | null>(null);
  const currentRoomIdRef = useRef<string>('');
  const listenersRef = useRef<Set<(data: any) => void>>(new Set());

  // MQTT クライアント参照
  const mqttClientRef = useRef<MqttClient | null>(null);
  const activeTopicRef = useRef<string>('');
  const handshakeIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastMoveSentTimeRef = useRef<number>(0);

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

  // 初回マウント時にlocalStorageから設定を読み込み & 初期ルームID生成
  useEffect(() => {
    const initialId = Math.random().toString(36).substring(2, 6).toUpperCase();
    setPeerId(initialId);
    currentRoomIdRef.current = initialId;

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
    } catch {}

    return () => {
      clearHandshake();
      if (mqttClientRef.current) {
        try { mqttClientRef.current.end(true); } catch {}
        mqttClientRef.current = null;
      }
    };
  }, [clearHandshake]);

  // メッセージ送信関数（WebSocket Pub/Sub）
  const sendMessage = useCallback((data: ClientMessage | HostMessage) => {
    if (gameModeRef.current === 'cpu') {
      return;
    }

    const currentRole = roleRef.current || 'host';
    const topic = activeTopicRef.current;
    const client = mqttClientRef.current;

    if (!topic || !client || !client.connected) {
      return;
    }

    // 移動データ送信スロットリング（30Hz / 33ms）
    if (data.type === 'PLAYER_TRANSFORM' || data.type === 'MOVE') {
      const now = Date.now();
      if (now - lastMoveSentTimeRef.current < 33) return;
      lastMoveSentTimeRef.current = now;
    }

    const msgId = `${currentRole}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const payload = JSON.stringify({
      ...data,
      _id: msgId,
      _fromRole: currentRole,
    });

    try {
      client.publish(topic, payload);
    } catch (err) {
      console.error('MQTT publish error:', err);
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
      setIsConnected(false);
      setRole(null);
      roleRef.current = null;
      setOpponentName('');
      setConnectionError(data.reason || (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が退室しました。'));
    }

    if (data.type === 'TIMEOUT_DISCONNECT') {
      clearHandshake();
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
        sendMessage({
          type: 'HOST_ACK',
          hostName: myInfoRef.current.name,
          config: {
            bombMode: myInfoRef.current.bombMode,
            bombInterval: myInfoRef.current.bombInterval,
          },
          bombMode: myInfoRef.current.bombMode,
          bombInterval: myInfoRef.current.bombInterval,
        });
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
  }, [clearHandshake, sendMessage]);

  // MQTT クライアント接続ヘルパー
  const connectMQTT = useCallback((topic: string, onConnectCallback: () => void) => {
    if (mqttClientRef.current) {
      try { mqttClientRef.current.end(true); } catch {}
      mqttClientRef.current = null;
    }

    activeTopicRef.current = topic;
    const clientId = `tank_${roleRef.current || 'user'}_${Math.random().toString(16).substring(2, 8)}`;

    const client = mqtt.connect(PRIMARY_BROKER, {
      clientId,
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 2000,
    });

    client.on('connect', () => {
      client.subscribe(topic, { qos: 0 }, (err) => {
        if (!err) {
          onConnectCallback();
        } else {
          console.error('MQTT subscribe error:', err);
        }
      });
    });

    client.on('message', (_t, msgBuffer) => {
      try {
        const raw = msgBuffer.toString();
        const data = JSON.parse(raw);
        // 自分が送信したメッセージは除外
        if (data && data._fromRole !== roleRef.current) {
          dispatchMessage(data, data._id);
        }
      } catch (err) {
        console.error('MQTT parse error:', err);
      }
    });

    client.on('error', (err) => {
      console.warn('MQTT Primary Broker error, attempting backup:', err.message);
    });

    mqttClientRef.current = client;
  }, [dispatchMessage]);

  // ホストとして部屋を作成して待機 (1P)
  const startHosting = useCallback(() => {
    clearHandshake();
    setGameModeState('online');
    gameModeRef.current = 'online';
    setRole('host');
    roleRef.current = 'host';
    setIsConnected(false);
    setIsConnecting(false);
    setConnectionError(null);

    const roomId = currentRoomIdRef.current || peerId;
    const topic = `war-game-room-${roomId.toUpperCase()}`;

    connectMQTT(topic, () => {
      // 接続成功して待機中
    });
  }, [peerId, connectMQTT, clearHandshake]);

  // ゲストとして部屋に参加 (2P)
  const connectToHost = useCallback((hostId: string) => {
    const cleanHostId = hostId.toUpperCase().trim();
    if (!cleanHostId) return;

    clearHandshake();
    setGameModeState('online');
    gameModeRef.current = 'online';
    setConnectionError(null);
    setIsConnecting(true);
    setIsConnected(false);
    setConnectingStatus('ホストに接続中...');

    currentRoomIdRef.current = cleanHostId;
    setRole('guest');
    roleRef.current = 'guest';

    const topic = `war-game-room-${cleanHostId}`;

    connectMQTT(topic, () => {
      // 購読完了後、ホストへ参加ハンドシェイクを送信
      let attempts = 0;
      const maxAttempts = 8;

      const sendJoinHandshake = () => {
        attempts++;
        setConnectingStatus(`ホストと同期中... (${attempts}/${maxAttempts})`);

        sendMessage({
          type: 'CLIENT_JOINED',
          guestName: myInfoRef.current.name,
          name: myInfoRef.current.name,
          bombMode: myInfoRef.current.bombMode,
          bombInterval: myInfoRef.current.bombInterval,
        });

        if (attempts >= maxAttempts) {
          clearHandshake();
          setTimeout(() => {
            if (!isConnected) {
              setIsConnecting(false);
              setConnectionError('ホストからの応答がありません。部屋IDが合っているか確認してください。');
            }
          }, 2000);
        }
      };

      sendJoinHandshake();
      handshakeIntervalRef.current = setInterval(sendJoinHandshake, 800);
    });
  }, [connectMQTT, clearHandshake, isConnected, sendMessage]);

  const setConnectionMode = useCallback((_mode: ConnectionMode) => {}, []);

  const setGameMode = useCallback((mode: GameMode) => {
    setGameModeState(mode);
    gameModeRef.current = mode;
  }, []);

  const startCpuGame = useCallback(() => {
    clearHandshake();
    if (mqttClientRef.current) {
      try { mqttClientRef.current.end(true); } catch {}
      mqttClientRef.current = null;
    }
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
  }, [clearHandshake]);

  const startGame = useCallback(() => {
    const startPayload: GameMessage = {
      type: 'START_GAME',
      bombMode: myInfoRef.current.bombMode,
      bombInterval: myInfoRef.current.bombInterval,
    };
    sendMessage(startPayload);
  }, [sendMessage]);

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

    if (mqttClientRef.current) {
      try { mqttClientRef.current.end(true); } catch {}
      mqttClientRef.current = null;
    }
    activeTopicRef.current = '';

    setIsConnected(false);
    setIsConnecting(false);
    setConnectingStatus('');
    setRole(null);
    roleRef.current = null;
    setOpponentName('');
    processedMessageIdsRef.current.clear();
  }, [clearHandshake]);

  const leaveRoom = useCallback((reason?: string) => {
    const currentRole = roleRef.current;
    const leaveType = currentRole === 'host' ? 'ROOM_DISBANDED' : 'LEAVE_ROOM';
    const payload = {
      type: leaveType,
      reason: reason || (currentRole === 'host' ? 'ホストが部屋を解散しました。' : '相手が退室しました。'),
    };

    sendMessage(payload as any);
    disconnect();
  }, [disconnect, sendMessage]);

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