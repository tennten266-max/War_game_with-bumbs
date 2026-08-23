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

export type GameMessage =
  | { type: 'PLAYER_TRANSFORM'; transform: PlayerTransform }
  | { type: 'BOMB_PLACED'; bomb: Bomb }
  | { type: 'STATE_SYNC'; hostHp: number; guestHp: number; timestamp: number }
  | { type: 'GAME_OVER'; winner: 'host' | 'guest'; reason?: string }
  | { type: 'CLIENT_JOINED'; guestName: string; name?: string; bombMode?: BombMode; bombInterval?: number }
  | { type: 'HOST_ACK'; hostName: string; config?: { bombMode: BombMode; bombInterval: number }; bombMode?: BombMode; bombInterval?: number }
  | { type: 'START_GAME'; bombMode?: BombMode; bombInterval?: number }
  | { type: 'ROOM_SETTINGS'; bombMode: BombMode; bombInterval: number }
  | { type: 'HOST_CONFIG'; bombMode: BombMode; bombInterval: number }
  | { type: 'MOVE'; role: 'host' | 'guest'; pos: Vector2D }
  | { type: 'PLACE_BOMB'; bomb: Bomb }
  | { type: 'DAMAGE'; targetRole: 'host' | 'guest'; p1Hp: number; p2Hp: number }
  | { type: 'HP_SYNC'; p1Hp: number; p2Hp: number }
  | { type: 'RETRY' }
  | { type: 'RETURN_TO_LOBBY'; reason?: string }
  | { type: 'LEAVE_ROOM'; reason?: string }
  | { type: 'ROOM_DISBANDED'; reason?: string }
  | { type: 'TIMEOUT_DISCONNECT'; reason?: string }
  | { type: 'DISCONNECT'; reason?: string }
  | { type: 'PLAYER_INFO'; name: string; bombMode: BombMode; bombInterval?: number };

// 既存互換用型定義
export type ClientMessage = GameMessage;
export type HostMessage = GameMessage;