// src/engine/gameSimulation.ts
import type { BombMode } from '../types/game';

export const TICK_RATE = 30; // 30Hz 固定シミュレーションティック
export const TICK_MS = 1000 / TICK_RATE;
export const FIELD_MIN = 20;
export const FIELD_MAX = 380;
export const TANK_RADIUS = 14;
export const TANK_SPEED_PER_TICK = 8; // 240px/sec (60fps時の4px/frameと同等)
export const BOMB_RADIUS = 50;
export const BOMB_ARM_FRAMES = 75; // 2.5秒 (75 / 30)
export const EXPLOSION_DURATION_FRAMES = 12; // 0.4秒 (12 / 30)
export const INITIAL_HP = 3;

export interface PlayerInput {
  /** 量子化された移動ベクトル X (-100 〜 100) */
  dx: number;
  /** 量子化された移動ベクトル Y (-100 〜 100) */
  dy: number;
  /** このフレームで爆弾を設置するか */
  placeBomb: boolean;
}

export const NEUTRAL_INPUT: PlayerInput = { dx: 0, dy: 0, placeBomb: false };

export interface SimPlayer {
  x: number;
  y: number;
  hp: number;
}

export interface SimBomb {
  id: string;
  x: number;
  y: number;
  owner: 'host' | 'guest';
  placedFrame: number;
  explodeFrame: number;
  radius: number;
}

export interface SimExplosion {
  id: string;
  x: number;
  y: number;
  radius: number;
  startFrame: number;
  endFrame: number;
}

export type SimStatus = 'PLAYING' | 'HOST_WIN' | 'GUEST_WIN' | 'DRAW';

export interface SimulationState {
  frame: number;
  p1: SimPlayer;
  p2: SimPlayer;
  bombs: SimBomb[];
  explosions: SimExplosion[];
  status: SimStatus;
}

export interface SimulationConfig {
  bombMode: BombMode;
  bombInterval: number; // 秒 (0.5 〜 3.0)
}

/**
 * 入力ベクトル (-1.0〜1.0) を決定論的な整数 (-100〜100) に量子化
 */
export function quantizeInput(vx: number, vy: number, placeBomb: boolean): PlayerInput {
  const clamp = (v: number) => {
    const n = Number.isFinite(v) ? v : 0;
    return Math.max(-100, Math.min(100, Math.round(n * 100)));
  };
  return {
    dx: clamp(vx),
    dy: clamp(vy),
    placeBomb: Boolean(placeBomb),
  };
}

/**
 * 小数点第2位で丸める（ブラウザ間の浮動小数点誤差を完全排除）
 */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampField(v: number): number {
  return round2(Math.max(FIELD_MIN, Math.min(FIELD_MAX, v)));
}

/**
 * 初期ゲーム状態を生成
 */
export function createInitialState(): SimulationState {
  return {
    frame: 0,
    p1: { x: 100, y: 200, hp: INITIAL_HP },
    p2: { x: 300, y: 200, hp: INITIAL_HP },
    bombs: [],
    explosions: [],
    status: 'PLAYING',
  };
}

/**
 * 1ティック分の完全決定論的シミュレーションを進める（純粋関数）
 * 1Pと2Pが同じ frame で同じ (p1Input, p2Input) を渡せば、100%同一の結果になる。
 */
export function stepSimulation(
  prev: SimulationState,
  p1Input: PlayerInput,
  p2Input: PlayerInput,
  config: SimulationConfig
): SimulationState {
  const nextFrame = prev.frame + 1;

  // 既に決着済みなら爆発エフェクトだけ進めて状態は維持
  if (prev.status !== 'PLAYING') {
    const remainingExplosions = prev.explosions.filter((e) => nextFrame < e.endFrame);
    return {
      ...prev,
      frame: nextFrame,
      explosions: remainingExplosions,
    };
  }

  // 1. プレイヤー移動（量子化整数 -100..100 を -1.0..1.0 に変換して移動）
  const p1X = clampField(prev.p1.x + (p1Input.dx / 100) * TANK_SPEED_PER_TICK);
  const p1Y = clampField(prev.p1.y + (p1Input.dy / 100) * TANK_SPEED_PER_TICK);

  const p2X = clampField(prev.p2.x + (p2Input.dx / 100) * TANK_SPEED_PER_TICK);
  const p2Y = clampField(prev.p2.y + (p2Input.dy / 100) * TANK_SPEED_PER_TICK);

  let p1Hp = prev.p1.hp;
  let p2Hp = prev.p2.hp;

  const nextBombs: SimBomb[] = [...prev.bombs];
  const nextExplosions: SimExplosion[] = prev.explosions.filter((e) => nextFrame < e.endFrame);

  // 2. 爆弾設置処理
  const isAutoMode = config.bombMode === 'auto';
  const autoIntervalFrames = Math.max(15, Math.round((config.bombInterval || 2.0) * TICK_RATE));
  const shouldAutoPlace = isAutoMode && nextFrame > 0 && nextFrame % autoIntervalFrames === 0;

  if ((!isAutoMode && p1Input.placeBomb) || shouldAutoPlace) {
    nextBombs.push({
      id: `host-${nextFrame}`,
      x: p1X,
      y: p1Y,
      owner: 'host',
      placedFrame: nextFrame,
      explodeFrame: nextFrame + BOMB_ARM_FRAMES,
      radius: BOMB_RADIUS,
    });
  }

  if ((!isAutoMode && p2Input.placeBomb) || shouldAutoPlace) {
    nextBombs.push({
      id: `guest-${nextFrame}`,
      x: p2X,
      y: p2Y,
      owner: 'guest',
      placedFrame: nextFrame,
      explodeFrame: nextFrame + BOMB_ARM_FRAMES,
      radius: BOMB_RADIUS,
    });
  }

  // 3. 爆弾の起爆＆ダメージ判定（両クライアントで完全一致）
  const activeBombs: SimBomb[] = [];
  const hitRadiusSq = (BOMB_RADIUS + TANK_RADIUS) * (BOMB_RADIUS + TANK_RADIUS);

  for (const bomb of nextBombs) {
    if (nextFrame >= bomb.explodeFrame) {
      nextExplosions.push({
        id: bomb.id,
        x: bomb.x,
        y: bomb.y,
        radius: bomb.radius,
        startFrame: nextFrame,
        endFrame: nextFrame + EXPLOSION_DURATION_FRAMES,
      });

      const d1x = p1X - bomb.x;
      const d1y = p1Y - bomb.y;
      if (d1x * d1x + d1y * d1y <= hitRadiusSq && p1Hp > 0) {
        p1Hp = Math.max(0, p1Hp - 1);
      }

      const d2x = p2X - bomb.x;
      const d2y = p2Y - bomb.y;
      if (d2x * d2x + d2y * d2y <= hitRadiusSq && p2Hp > 0) {
        p2Hp = Math.max(0, p2Hp - 1);
      }
    } else {
      activeBombs.push(bomb);
    }
  }

  // 4. 勝敗判定
  let status: SimStatus = 'PLAYING';
  if (p1Hp === 0 && p2Hp === 0) {
    status = 'DRAW';
  } else if (p2Hp === 0) {
    status = 'HOST_WIN';
  } else if (p1Hp === 0) {
    status = 'GUEST_WIN';
  }

  return {
    frame: nextFrame,
    p1: { x: p1X, y: p1Y, hp: p1Hp },
    p2: { x: p2X, y: p2Y, hp: p2Hp },
    bombs: activeBombs,
    explosions: nextExplosions,
    status,
  };
}

/**
 * デシンク検証用の決定論的状態ハッシュ文字列を生成
 */
export function computeStateHash(state: SimulationState): string {
  const bombSig = state.bombs.map((b) => `${b.id}@${b.x},${b.y}`).join('|');
  return `f${state.frame}:p1(${state.p1.x},${state.p1.y},h${state.p1.hp}):p2(${state.p2.x},${state.p2.y},h${state.p2.hp}):b[${bombSig}]:s${state.status}`;
}
