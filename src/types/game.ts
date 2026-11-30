// src/types/game.ts

export interface Vector2D {
  x: number;
  y: number;
}

export interface PlayerTransform {
  playerId: 'host' | 'guest';
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  angle?: number;
  timestamp: number;
}

export interface Bomb {
  id: string;
  x: number;
  y: number;
  owner: 'host' | 'guest';
  createdAt: number;
  placedAt?: number;
  armTime: number;
  radius: number;
}

export interface Explosion {
  id: string;
  x: number;
  y: number;
  radius: number;
  createdAt: number;
  duration: number;
}

export type BombMode = 'manual' | 'auto';
export type GameMode = 'online' | 'cpu';
export type ConnectionMode = 'local_p2p' | 'webrtc_online' | 'pusher';
export type ServerConnectionStatus = 'idle' | 'connected' | 'reconnecting' | 'disconnected';

export type GameMessage =
  | { type: 'FRAME_INPUT'; items: { f: number; dx: number; dy: number; b: number }[] }
  | { type: 'INPUT_REQ'; fromFrame: number }
  | { type: 'SYNC_RESET'; bombMode?: BombMode; bombInterval?: number }
  | { type: 'PLAYER_TRANSFORM'; transform: PlayerTransform }
  | { type: 'BOMB_PLACED'; bomb: Bomb }
  | { type: 'BOMB_EXPLODED'; bombId: string }
  | { type: 'STATE_SYNC'; hostHp: number; guestHp: number; timestamp: number }
  | { type: 'GAME_OVER'; winner: 'host' | 'guest'; reason?: string }
  | { type: 'CLIENT_JOINED'; guestName: string; name?: string; bombMode?: BombMode; bombInterval?: number }
  | { type: 'HOST_ACK'; hostName: string; config?: { bombMode: BombMode; bombInterval: number }; bombMode?: BombMode; bombInterval?: number }
  | { type: 'START_GAME'; bombMode?: BombMode; bombInterval?: number }
  | { type: 'ROOM_SETTINGS'; bombMode: BombMode; bombInterval: number }
  | { type: 'HOST_CONFIG'; bombMode: BombMode; bombInterval: number }
  | { type: 'MOVE'; role: 'host' | 'guest'; pos: Vector2D; vx?: number; vy?: number; t?: number }
  | { type: 'PLACE_BOMB'; bomb: Bomb }
  | { type: 'DAMAGE'; targetRole: 'host' | 'guest'; p1Hp: number; p2Hp: number }
  | { type: 'HP_SYNC'; p1Hp: number; p2Hp: number }
  | { type: 'RETRY' }
  | { type: 'RETURN_TO_LOBBY'; reason?: string; byRole?: 'host' | 'guest' }
  | { type: 'PEER_REJOIN'; name: string; role: 'host' | 'guest' }
  | { type: 'LEAVE_ROOM'; reason?: string }
  | { type: 'ROOM_DISBANDED'; reason?: string }
  | { type: 'TIMEOUT_DISCONNECT'; reason?: string }
  | { type: 'DISCONNECT'; reason?: string }
  | { type: 'PLAYER_INFO'; name: string; bombMode: BombMode; bombInterval?: number }
  | { type: 'RTC_OFFER'; sdp: any }
  | { type: 'RTC_ANSWER'; sdp: any }
  | { type: 'RTC_ICE'; candidate: any }
  | { type: 'PING'; t: number }
  | { type: 'PONG'; t: number };

// 既存互換用型定義
export type ClientMessage = GameMessage;
export type HostMessage = GameMessage;