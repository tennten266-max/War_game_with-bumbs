// src/hooks/useWebRTC.ts
'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import mqtt, { MqttClient } from 'mqtt';
import {
  ClientMessage,
  HostMessage,
  BombMode,
  GameMessage,
  GameMode,
  ConnectionMode,
  ServerConnectionStatus,
} from '@/types/game';

// 高信頼・認証不要・全端末対応の公開 WebSocket ブローカー（自動フェイルオーバー対応）
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081',
];

// ルームID仕様: 数字(0〜9) + 小文字アルファベット(a〜z) のみ・6文字
export const ROOM_ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
export const ROOM_ID_LENGTH = 6;

export function generateRoomId(excludeSet?: Set<string>): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    let id = '';
    for (let i = 0; i < ROOM_ID_LENGTH; i++) {
      id += ROOM_ID_CHARS[Math.floor(Math.random() * ROOM_ID_CHARS.length)];
    }
    if (!excludeSet || !excludeSet.has(id)) {
      return id;
    }
  }
  return Math.random().toString(36).substring(2, 2 + ROOM_ID_LENGTH).padEnd(ROOM_ID_LENGTH, '0');
}

export function normalizeRoomId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

// WebRTC STUNサーバー設定（Google公開STUN）
const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

// 重要制御メッセージ（QoS 1 で確実配送）
const CRITICAL_MESSAGE_TYPES = new Set([
  'CLIENT_JOINED',
  'HOST_ACK',
  'PEER_REJOIN',
  'START_GAME',
  'ROOM_SETTINGS',
  'HOST_CONFIG',
  'RETURN_TO_LOBBY',
  'LEAVE_ROOM',
  'ROOM_DISBANDED',
  'DISCONNECT',
  'RETRY',
  'SYNC_RESET',
]);

export function useWebRTC() {
  const [connectionMode] = useState<ConnectionMode>('pusher');
  const [gameMode, setGameModeState] = useState<GameMode>('online');
  const [peerId, setPeerId] = useState<string>('');
  const [roomId, setRoomId] = useState<string>('');
  const [inRoom, setInRoom] = useState<boolean>(false);
  const [serverStatus, setServerStatus] = useState<ServerConnectionStatus>('idle');
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [isRoomReady, setIsRoomReady] = useState<boolean>(false);
  const [isP2PActive, setIsP2PActive] = useState<boolean>(false);
  const [connectingStatus, setConnectingStatus] = useState<string>('');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [lobbyNotice, setLobbyNotice] = useState<string | null>(null);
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
  const inRoomRef = useRef<boolean>(false);
  const isConnectedRef = useRef<boolean>(false);
  const currentRoomIdRef = useRef<string>('');
  const usedRoomIdsRef = useRef<Set<string>>(new Set());
  const listenersRef = useRef<Set<(data: any) => void>>(new Set());

  // MQTT クライアント参照
  const mqttClientRef = useRef<MqttClient | null>(null);
  const activeTopicRef = useRef<string>('');
  const connectionSessionRef = useRef<number>(0);
  const handshakeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const handshakeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const brokerTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // WebRTC P2P DataChannel 参照（ディレイ方式向けに信頼型 ordered: true で構築）
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const isP2PActiveRef = useRef<boolean>(false);
  const pendingIceCandidatesRef = useRef<any[]>([]);
  const webrtcStartedRef = useRef<boolean>(false);

  // WebRTCコールバック用Ref（循環参照防止）
  const startWebRTCOfferRef = useRef<() => void>(() => {});
  const handleRemoteOfferRef = useRef<(sdp: any) => void>(() => {});
  const handleRemoteAnswerRef = useRef<(sdp: any) => void>(() => {});
  const handleRemoteIceRef = useRef<(candidate: any) => void>(() => {});

  // 重複排除用メッセージID管理（制御メッセージのみ）
  const processedMessageIdsRef = useRef<Set<string>>(new Set());

  const myInfoRef = useRef<{ name: string; bombMode: BombMode; bombInterval: number }>({
    name: 'プレイヤー',
    bombMode: 'manual',
    bombInterval: 2.0,
  });

  const setConnectedState = useCallback((val: boolean) => {
    isConnectedRef.current = val;
    setIsConnected(val);
  }, []);

  const setInRoomState = useCallback((val: boolean) => {
    inRoomRef.current = val;
    setInRoom(val);
  }, []);

  const clearTimers = useCallback(() => {
    if (handshakeIntervalRef.current) {
      clearInterval(handshakeIntervalRef.current);
      handshakeIntervalRef.current = null;
    }
    if (handshakeTimeoutRef.current) {
      clearTimeout(handshakeTimeoutRef.current);
      handshakeTimeoutRef.current = null;
    }
    if (brokerTimeoutRef.current) {
      clearTimeout(brokerTimeoutRef.current);
      brokerTimeoutRef.current = null;
    }
  }, []);

  const cleanupWebRTC = useCallback(() => {
    if (dataChannelRef.current) {
      try { dataChannelRef.current.close(); } catch {}
      dataChannelRef.current = null;
    }
    if (peerConnectionRef.current) {
      try { peerConnectionRef.current.close(); } catch {}
      peerConnectionRef.current = null;
    }
    pendingIceCandidatesRef.current = [];
    webrtcStartedRef.current = false;
    isP2PActiveRef.current = false;
    setIsP2PActive(false);
  }, []);

  // 初回マウント時にlocalStorageから設定を読み込み & ブラウザのonline/offline検知を設定
  useEffect(() => {
    const initialId = generateRoomId(usedRoomIdsRef.current);
    usedRoomIdsRef.current.add(initialId);
    setPeerId(initialId);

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

    const handleOffline = () => {
      if (inRoomRef.current && gameModeRef.current === 'online') {
        setServerStatus('disconnected');
        setConnectingStatus('ネットワークが切断されました。復帰を待っています...');
      }
    };

    const handleOnline = () => {
      if (inRoomRef.current && gameModeRef.current === 'online') {
        setServerStatus('reconnecting');
        setConnectingStatus('再接続しています...');
        if (mqttClientRef.current && !mqttClientRef.current.connected) {
          try {
            mqttClientRef.current.reconnect();
          } catch {}
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('offline', handleOffline);
      window.addEventListener('online', handleOnline);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleOnline);
      }
      connectionSessionRef.current++;
      clearTimers();
      cleanupWebRTC();
      if (mqttClientRef.current) {
        try { mqttClientRef.current.end(true); } catch {}
        mqttClientRef.current = null;
      }
    };
  }, [clearTimers, cleanupWebRTC]);

  // WebRTC シグナリング送信用（常にMQTTを経由）
  const sendSignaling = useCallback((data: any) => {
    const topic = activeTopicRef.current;
    const client = mqttClientRef.current;
    if (!topic || !client || !client.connected) return;

    const currentRole = roleRef.current || 'host';
    const payload = JSON.stringify({
      ...data,
      _id: `sig-${currentRole}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      _fromRole: currentRole,
    });

    try {
      client.publish(topic, payload, { qos: 0 });
    } catch (err) {
      console.error('MQTT signaling error:', err);
    }
  }, []);

  // メッセージ送信関数（WebRTC Reliable DataChannel 優先 ＆ MQTT フォールバック）
  const sendMessage = useCallback((data: ClientMessage | HostMessage) => {
    if (gameModeRef.current === 'cpu') {
      return;
    }

    const currentRole = roleRef.current || 'host';
    const isHighFreq = data.type === 'FRAME_INPUT' || data.type === 'INPUT_REQ';
    const isCritical = CRITICAL_MESSAGE_TYPES.has(data.type);

    const payloadObj: Record<string, any> = {
      ...data,
      _fromRole: currentRole,
    };

    if (!isHighFreq) {
      payloadObj._id = `${currentRole}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    }

    const payload = JSON.stringify(payloadObj);

    // 1. WebRTC DataChannel が開通していれば高頻度パケットを直接P2P送信（信頼型 ordered: true）
    const dc = dataChannelRef.current;
    if (dc && dc.readyState === 'open' && !isCritical) {
      try {
        dc.send(payload);
        return;
      } catch (err) {
        console.warn('DataChannel send error, fallback to MQTT:', err);
      }
    }

    // 2. 重要制御メッセージまたはP2P未確立時はMQTT経由で確実に送信
    const topic = activeTopicRef.current;
    const client = mqttClientRef.current;

    if (!topic || !client || !client.connected) {
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(payload);
        } catch {}
      }
      return;
    }

    try {
      client.publish(topic, payload, { qos: isCritical ? 1 : 0 });
    } catch (err) {
      console.error('MQTT publish error:', err);
    }
  }, []);

  // メッセージディスパッチ（重複を排除してリスナーに通知）
  const dispatchMessage = useCallback(
    (data: any, msgId?: string) => {
      if (!data || typeof data !== 'object') return;

      const isHighFreq = data.type === 'FRAME_INPUT' || data.type === 'INPUT_REQ';
      if (!isHighFreq && msgId) {
        if (processedMessageIdsRef.current.has(msgId)) return;
        processedMessageIdsRef.current.add(msgId);
        if (processedMessageIdsRef.current.size > 400) {
          const arr = Array.from(processedMessageIdsRef.current);
          processedMessageIdsRef.current = new Set(arr.slice(-200));
        }
      }

      // WebRTC シグナリング処理（MQTT経由）
      if (data.type === 'RTC_OFFER') {
        if (roleRef.current === 'guest') {
          handleRemoteOfferRef.current(data.sdp);
        }
        return;
      }
      if (data.type === 'RTC_ANSWER') {
        if (roleRef.current === 'host') {
          handleRemoteAnswerRef.current(data.sdp);
        }
        return;
      }
      if (data.type === 'RTC_ICE') {
        handleRemoteIceRef.current(data.candidate);
        return;
      }

      // 1. 明示的な切断・退室・部屋解散メッセージ
      if (data.type === 'DISCONNECT' || data.type === 'LEAVE_ROOM' || data.type === 'ROOM_DISBANDED') {
        clearTimers();
        cleanupWebRTC();
        if (data.type === 'ROOM_DISBANDED' || roleRef.current === 'guest') {
          // ホスト解散時は全員ルームから抜ける
          setConnectedState(false);
          setIsConnecting(false);
          setIsRoomReady(false);
          setInRoomState(false);
          setServerStatus('idle');
          setRole(null);
          roleRef.current = null;
          setRoomId('');
          currentRoomIdRef.current = '';
          setOpponentName('');
          if (mqttClientRef.current) {
            try { mqttClientRef.current.end(true); } catch {}
            mqttClientRef.current = null;
          }
          setConnectionError(
            data.reason ||
              (data.type === 'ROOM_DISBANDED' ? 'ホストが部屋を解散しました。' : '相手が退室しました。')
          );
        } else {
          // ゲスト退出時: ホストは部屋を維持して次のゲストを待機可能
          setConnectedState(false);
          setOpponentName('');
          setLobbyNotice(data.reason || '相手が部屋を退出しました。新しい参加者を待機できます。');
        }
      }

      // 2. ロビーへ戻る通知（通信・ルーム所属は一切切らずに維持！）
      if (data.type === 'RETURN_TO_LOBBY') {
        setLobbyNotice(data.reason || '相手がロビーに戻りました（接続は維持されています）。');
      }

      // 3. 一時切断からの自動復帰通知 (PEER_REJOIN)
      if (data.type === 'PEER_REJOIN') {
        if (typeof data.name === 'string') {
          setOpponentName(data.name);
        }
        setConnectedState(true);
        setConnectionError(null);
        setLobbyNotice('相手が再接続しました。');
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

      // 4. 2Pからの参加検知 (CLIENT_JOINED / PLAYER_INFO) - 1P (Host) 側で受信
      if (data.type === 'CLIENT_JOINED' || (data.type === 'PLAYER_INFO' && roleRef.current === 'host')) {
        const incomingName = data.guestName || data.name;
        if (typeof incomingName === 'string') {
          setOpponentName(incomingName);
        }
        setConnectedState(true);
        setIsConnecting(false);
        setConnectingStatus('');
        setConnectionError(null);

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

          if (!webrtcStartedRef.current) {
            webrtcStartedRef.current = true;
            setTimeout(() => {
              if (isConnectedRef.current && roleRef.current === 'host') {
                startWebRTCOfferRef.current();
              }
            }, 150);
          }
        }
      }

      // 5. 1PからのACK受領 (HOST_ACK) - 2P (Guest) 側で受信
      if (data.type === 'HOST_ACK') {
        clearTimers();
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
        setConnectedState(true);
        setIsConnecting(false);
        setIsRoomReady(true);
        setInRoomState(true);
        setConnectingStatus('');
        setConnectionError(null);
      }

      // 6. ホストからのルール更新同期
      if (
        data.type === 'ROOM_SETTINGS' ||
        data.type === 'HOST_CONFIG' ||
        data.type === 'START_GAME' ||
        data.type === 'SYNC_RESET'
      ) {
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
    },
    [clearTimers, cleanupWebRTC, sendMessage, setConnectedState, setInRoomState]
  );

  // WebRTC DataChannel セットアップ
  const setupDataChannel = useCallback(
    (dc: RTCDataChannel) => {
      dataChannelRef.current = dc;

      dc.onopen = () => {
        isP2PActiveRef.current = true;
        setIsP2PActive(true);
      };

      dc.onclose = () => {
        isP2PActiveRef.current = false;
        setIsP2PActive(false);
      };

      dc.onerror = () => {
        isP2PActiveRef.current = false;
        setIsP2PActive(false);
      };

      dc.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data && data._fromRole !== roleRef.current) {
            dispatchMessage(data, data._id);
          }
        } catch {}
      };
    },
    [dispatchMessage]
  );

  const startWebRTCOffer = useCallback(async () => {
    if (typeof window === 'undefined' || !window.RTCPeerConnection) return;
    if (peerConnectionRef.current) {
      try { peerConnectionRef.current.close(); } catch {}
      peerConnectionRef.current = null;
    }

    try {
      const pc = new RTCPeerConnection(RTC_CONFIG);
      peerConnectionRef.current = pc;

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignaling({
            type: 'RTC_ICE',
            candidate: event.candidate.toJSON(),
          });
        }
      };

      const dc = pc.createDataChannel('war-game-lockstep', {
        ordered: true,
      });
      setupDataChannel(dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      sendSignaling({
        type: 'RTC_OFFER',
        sdp: offer,
      });
    } catch (err) {
      console.warn('WebRTC Offer error, continuing on MQTT:', err);
    }
  }, [sendSignaling, setupDataChannel]);

  const handleRemoteOffer = useCallback(
    async (sdp: any) => {
      if (typeof window === 'undefined' || !window.RTCPeerConnection) return;
      if (peerConnectionRef.current) {
        try { peerConnectionRef.current.close(); } catch {}
        peerConnectionRef.current = null;
      }

      try {
        const pc = new RTCPeerConnection(RTC_CONFIG);
        peerConnectionRef.current = pc;

        pc.onicecandidate = (event) => {
          if (event.candidate) {
            sendSignaling({
              type: 'RTC_ICE',
              candidate: event.candidate.toJSON(),
            });
          }
        };

        pc.ondatachannel = (event) => {
          setupDataChannel(event.channel);
        };

        await pc.setRemoteDescription(new RTCSessionDescription(sdp));

        while (pendingIceCandidatesRef.current.length > 0) {
          const cand = pendingIceCandidatesRef.current.shift();
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch {}
        }

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        sendSignaling({
          type: 'RTC_ANSWER',
          sdp: answer,
        });
      } catch (err) {
        console.warn('WebRTC Answer error, continuing on MQTT:', err);
      }
    },
    [sendSignaling, setupDataChannel]
  );

  const handleRemoteAnswer = useCallback(async (sdp: any) => {
    const pc = peerConnectionRef.current;
    if (!pc) return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      while (pendingIceCandidatesRef.current.length > 0) {
        const cand = pendingIceCandidatesRef.current.shift();
        try {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        } catch {}
      }
    } catch (err) {
      console.warn('Remote Answer set error:', err);
    }
  }, []);

  const handleRemoteIce = useCallback(async (candidate: any) => {
    const pc = peerConnectionRef.current;
    if (pc && pc.remoteDescription && pc.remoteDescription.type) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    } else {
      pendingIceCandidatesRef.current.push(candidate);
    }
  }, []);

  useEffect(() => {
    startWebRTCOfferRef.current = startWebRTCOffer;
    handleRemoteOfferRef.current = handleRemoteOffer;
    handleRemoteAnswerRef.current = handleRemoteAnswer;
    handleRemoteIceRef.current = handleRemoteIce;
  }, [startWebRTCOffer, handleRemoteOffer, handleRemoteAnswer, handleRemoteIce]);

  // MQTT クライアント接続ヘルパー（自動再接続・フェイルオーバー・状態同期完備）
  const connectMQTT = useCallback(
    (topic: string, onInitialSubscribed: () => void, brokerIndex = 0) => {
      const sessionId = ++connectionSessionRef.current;

      if (brokerTimeoutRef.current) {
        clearTimeout(brokerTimeoutRef.current);
        brokerTimeoutRef.current = null;
      }

      if (mqttClientRef.current) {
        try { mqttClientRef.current.end(true); } catch {}
        mqttClientRef.current = null;
      }

      activeTopicRef.current = topic;
      const brokerUrl = BROKERS[brokerIndex] || BROKERS[0];
      const clientId = `tank_${roleRef.current || 'user'}_${Date.now().toString(36)}_${Math.random().toString(16).substring(2, 6)}`;

      setServerStatus('reconnecting');
      let didInitialSubscribe = false;

      const tryFailoverOrError = (reason: string) => {
        if (connectionSessionRef.current !== sessionId) return;
        if (didInitialSubscribe) return;

        if (brokerIndex + 1 < BROKERS.length) {
          console.warn(`Broker ${brokerUrl} failed (${reason}), switching to backup...`);
          setConnectingStatus('予備サーバーへ切り替え中...');
          connectMQTT(topic, onInitialSubscribed, brokerIndex + 1);
        } else {
          setServerStatus('disconnected');
          setIsConnecting(false);
          setIsRoomReady(false);
          setInRoomState(false);
          setConnectionError(
            '通信サーバーに接続できませんでした。ネットワーク環境を確認してもう一度お試しください。'
          );
        }
      };

      const client = mqtt.connect(brokerUrl, {
        clientId,
        clean: true,
        connectTimeout: 6000,
        reconnectPeriod: 2000,
        keepalive: 30,
      });

      brokerTimeoutRef.current = setTimeout(() => {
        if (!didInitialSubscribe) {
          try { client.end(true); } catch {}
          tryFailoverOrError('timeout');
        }
      }, 6000);

      client.on('connect', () => {
        if (connectionSessionRef.current !== sessionId) {
          try { client.end(true); } catch {}
          return;
        }
        client.subscribe(topic, { qos: 1 }, (err) => {
          if (connectionSessionRef.current !== sessionId) return;
          if (!err) {
            if (brokerTimeoutRef.current) {
              clearTimeout(brokerTimeoutRef.current);
              brokerTimeoutRef.current = null;
            }
            setServerStatus('connected');

            if (!didInitialSubscribe) {
              didInitialSubscribe = true;
              onInitialSubscribed();
            } else if (inRoomRef.current && roleRef.current) {
              // 自動再接続後の復帰通知（ルーム所属を維持したまま同期回復）
              setConnectingStatus('');
              setLobbyNotice('サーバーへ再接続しました。');
              sendMessage({
                type: 'PEER_REJOIN',
                name: myInfoRef.current.name,
                role: roleRef.current,
              });
            }
          } else {
            tryFailoverOrError(err.message);
          }
        });
      });

      client.on('reconnect', () => {
        if (connectionSessionRef.current !== sessionId) return;
        if (inRoomRef.current) {
          setServerStatus('reconnecting');
          setConnectingStatus('サーバーへ再接続中...');
        }
      });

      client.on('offline', () => {
        if (connectionSessionRef.current !== sessionId) return;
        if (inRoomRef.current) {
          setServerStatus('reconnecting');
          setConnectingStatus('通信が一時停止しました。再接続を試みています...');
        }
      });

      client.on('close', () => {
        if (connectionSessionRef.current !== sessionId) return;
        if (inRoomRef.current && typeof navigator !== 'undefined' && !navigator.onLine) {
          setServerStatus('disconnected');
        }
      });

      client.on('message', (_t, msgBuffer) => {
        if (connectionSessionRef.current !== sessionId) return;
        try {
          const raw = msgBuffer.toString();
          const data = JSON.parse(raw);
          if (data && data._fromRole !== roleRef.current) {
            dispatchMessage(data, data._id);
          }
        } catch (err) {
          console.error('MQTT parse error:', err);
        }
      });

      client.on('error', (err) => {
        if (!didInitialSubscribe) {
          console.warn('MQTT connect error:', err.message);
        }
      });

      mqttClientRef.current = client;
    },
    [dispatchMessage, sendMessage, setInRoomState]
  );

  // ホストとして部屋を作成して待機 (1P)
  const startHosting = useCallback(() => {
    clearTimers();
    cleanupWebRTC();
    processedMessageIdsRef.current.clear();

    setGameModeState('online');
    gameModeRef.current = 'online';
    setRole('host');
    roleRef.current = 'host';
    setConnectedState(false);
    setIsConnecting(true);
    setIsRoomReady(false);
    setInRoomState(true);
    setConnectingStatus('部屋を作成しています...');
    setConnectionError(null);
    setLobbyNotice(null);
    setOpponentName('');

    // 数字0-9・小文字英字a-zのみの6文字ユニークIDを生成
    const newRoomId = generateRoomId(usedRoomIdsRef.current);
    usedRoomIdsRef.current.add(newRoomId);
    setPeerId(newRoomId);
    setRoomId(newRoomId);
    currentRoomIdRef.current = newRoomId;

    const topic = `war-game-room-${newRoomId}`;

    connectMQTT(topic, () => {
      setIsConnecting(false);
      setIsRoomReady(true);
      setConnectingStatus('相手の参加を待っています...');
    });
  }, [connectMQTT, clearTimers, cleanupWebRTC, setConnectedState, setInRoomState]);

  // ゲストとして部屋に参加 (2P)
  const connectToHost = useCallback(
    (hostId: string) => {
      const cleanHostId = normalizeRoomId(hostId);
      if (!cleanHostId) {
        setConnectionError('ルームID（半角英小文字・数字）を入力してください。');
        return;
      }

      clearTimers();
      cleanupWebRTC();
      processedMessageIdsRef.current.clear();

      setGameModeState('online');
      gameModeRef.current = 'online';
      setConnectionError(null);
      setLobbyNotice(null);
      setIsConnecting(true);
      setIsRoomReady(false);
      setInRoomState(true);
      setConnectedState(false);
      setConnectingStatus('サーバーに接続中...');
      setOpponentName('');

      setRoomId(cleanHostId);
      currentRoomIdRef.current = cleanHostId;
      setRole('guest');
      roleRef.current = 'guest';

      const topic = `war-game-room-${cleanHostId}`;

      connectMQTT(topic, () => {
        let attempts = 0;
        const maxAttempts = 12;

        const sendJoinHandshake = () => {
          if (isConnectedRef.current) {
            clearTimers();
            return;
          }
          attempts++;
          setConnectingStatus(`ホストを探しています... (${attempts}/${maxAttempts})`);

          sendMessage({
            type: 'CLIENT_JOINED',
            guestName: myInfoRef.current.name,
            name: myInfoRef.current.name,
            bombMode: myInfoRef.current.bombMode,
            bombInterval: myInfoRef.current.bombInterval,
          });

          if (attempts >= maxAttempts) {
            if (handshakeIntervalRef.current) {
              clearInterval(handshakeIntervalRef.current);
              handshakeIntervalRef.current = null;
            }
            handshakeTimeoutRef.current = setTimeout(() => {
              if (!isConnectedRef.current) {
                setIsConnecting(false);
                setInRoomState(false);
                setServerStatus('idle');
                setRole(null);
                roleRef.current = null;
                setRoomId('');
                currentRoomIdRef.current = '';
                if (mqttClientRef.current) {
                  try { mqttClientRef.current.end(true); } catch {}
                  mqttClientRef.current = null;
                }
                setConnectionError(
                  `ルーム「${cleanHostId}」のホストが見つかりません。IDが正しいか、ホストが部屋を作成済みか確認してください。`
                );
              }
            }, 2000);
          }
        };

        sendJoinHandshake();
        handshakeIntervalRef.current = setInterval(sendJoinHandshake, 750);
      });
    },
    [connectMQTT, clearTimers, cleanupWebRTC, sendMessage, setConnectedState, setInRoomState]
  );

  // 対戦画面からロビーへ戻る（接続・ルーム所属・Host/Guestを完全維持！）
  const returnToLobby = useCallback(
    (reason?: string) => {
      if (gameModeRef.current === 'cpu') {
        setConnectedState(false);
        setInRoomState(false);
        setRole(null);
        roleRef.current = null;
        return;
      }

      const currentRole = roleRef.current || 'host';
      const notice =
        reason ||
        (currentRole === 'host'
          ? 'ホストがロビーに戻りました（接続維持中）。'
          : 'ゲストがロビーに戻りました（接続維持中）。');

      sendMessage({
        type: 'RETURN_TO_LOBBY',
        reason: notice,
        byRole: currentRole,
      });

      setLobbyNotice('ロビーに戻りました（ルーム接続は維持されています）。');
    },
    [sendMessage, setConnectedState, setInRoomState]
  );

  const setConnectionMode = useCallback((_mode: ConnectionMode) => {}, []);

  const setGameMode = useCallback((mode: GameMode) => {
    setGameModeState(mode);
    gameModeRef.current = mode;
  }, []);

  const startCpuGame = useCallback(() => {
    connectionSessionRef.current++;
    clearTimers();
    cleanupWebRTC();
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
    setConnectedState(true);
    setIsConnecting(false);
    setIsRoomReady(true);
    setInRoomState(false);
    setServerStatus('idle');
    setConnectingStatus('');
    setConnectionError(null);
    setLobbyNotice(null);
  }, [clearTimers, cleanupWebRTC, setConnectedState, setInRoomState]);

  const startGame = useCallback(() => {
    setLobbyNotice(null);
    const startPayload: GameMessage = {
      type: 'START_GAME',
      bombMode: myInfoRef.current.bombMode,
      bombInterval: myInfoRef.current.bombInterval,
    };
    sendMessage(startPayload);
  }, [sendMessage]);

  const setPlayerName = useCallback(
    (name: string) => {
      setPlayerNameState(name);
      myInfoRef.current.name = name;
      try {
        localStorage.setItem('tank_game_player_name', name);
      } catch {}
      if (isConnectedRef.current && gameModeRef.current === 'online') {
        sendMessage({
          type: 'PLAYER_INFO',
          name,
          bombMode: myInfoRef.current.bombMode,
          bombInterval: myInfoRef.current.bombInterval,
        });
      }
    },
    [sendMessage]
  );

  const setBombMode = useCallback(
    (mode: BombMode) => {
      setBombModeState(mode);
      myInfoRef.current.bombMode = mode;
      setOpponentBombMode(mode);
      try {
        localStorage.setItem('tank_game_bomb_mode', mode);
      } catch {}
      if (isConnectedRef.current && roleRef.current === 'host' && gameModeRef.current === 'online') {
        sendMessage({
          type: 'ROOM_SETTINGS',
          bombMode: mode,
          bombInterval: myInfoRef.current.bombInterval,
        });
      }
    },
    [sendMessage]
  );

  const setBombInterval = useCallback(
    (interval: number) => {
      setBombIntervalState(interval);
      myInfoRef.current.bombInterval = interval;
      setOpponentBombInterval(interval);
      try {
        localStorage.setItem('tank_game_bomb_interval', interval.toString());
      } catch {}
      if (isConnectedRef.current && roleRef.current === 'host' && gameModeRef.current === 'online') {
        sendMessage({
          type: 'ROOM_SETTINGS',
          bombMode: myInfoRef.current.bombMode,
          bombInterval: interval,
        });
      }
    },
    [sendMessage]
  );

  const disconnect = useCallback(() => {
    connectionSessionRef.current++;
    clearTimers();
    cleanupWebRTC();

    if (mqttClientRef.current) {
      try { mqttClientRef.current.end(true); } catch {}
      mqttClientRef.current = null;
    }
    activeTopicRef.current = '';

    setConnectedState(false);
    setInRoomState(false);
    setServerStatus('idle');
    setIsConnecting(false);
    setIsRoomReady(false);
    setConnectingStatus('');
    setRole(null);
    roleRef.current = null;
    setRoomId('');
    currentRoomIdRef.current = '';
    setOpponentName('');
    setLobbyNotice(null);
    processedMessageIdsRef.current.clear();
  }, [clearTimers, cleanupWebRTC, setConnectedState, setInRoomState]);

  // 明示的な部屋解散・退出（ここで初めて通信を切断する）
  const leaveRoom = useCallback(
    (reason?: string) => {
      const currentRole = roleRef.current;
      if (gameModeRef.current === 'online' && currentRole) {
        const leaveType = currentRole === 'host' ? 'ROOM_DISBANDED' : 'LEAVE_ROOM';
        const payload = {
          type: leaveType,
          reason:
            reason ||
            (currentRole === 'host' ? 'ホストが部屋を解散しました。' : '相手が退室しました。'),
        };
        sendMessage(payload as any);
      }

      connectionSessionRef.current++;
      clearTimers();
      setConnectedState(false);
      setInRoomState(false);
      setServerStatus('idle');
      setIsConnecting(false);
      setIsRoomReady(false);
      setConnectingStatus('');
      setRole(null);
      roleRef.current = null;
      setRoomId('');
      currentRoomIdRef.current = '';
      setOpponentName('');
      setLobbyNotice(null);

      const clientToClose = mqttClientRef.current;
      mqttClientRef.current = null;
      activeTopicRef.current = '';
      cleanupWebRTC();
      processedMessageIdsRef.current.clear();

      if (clientToClose) {
        setTimeout(() => {
          try { clientToClose.end(true); } catch {}
        }, 150);
      }
    },
    [clearTimers, cleanupWebRTC, sendMessage, setConnectedState, setInRoomState]
  );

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
    opponentBombMode,
    opponentBombInterval,
    startHosting,
    connectToHost,
    returnToLobby,
    disconnect,
    leaveRoom,
    sendMessage,
    onMessage,
  };
}
