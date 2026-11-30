// src/lib/roomRegistry.ts
// 1〜6文字の可変長ルームID（数字 0-9 + 小文字英字 a-z のみ）を
// 最短優先・重複ゼロ・削除後再利用可能で原子的に管理するレジストリ

export const ROOM_ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
export const MIN_ROOM_ID_LENGTH = 1;
export const MAX_ROOM_ID_LENGTH = 6;

const ALL_1_CHAR_IDS: string[] = ROOM_ID_CHARS.split('');
const STALE_ROOM_TTL_MS = 6 * 60 * 60 * 1000; // 6時間以上前の放置エントリのみ自動回収

export interface ActiveRoomEntry {
  roomId: string;
  ownerToken: string;
  createdAt: number;
}

export function normalizeRoomId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, MAX_ROOM_ID_LENGTH).trim();
}

export function isValidRoomId(id: string): boolean {
  return /^[a-z0-9]{1,6}$/.test(id);
}

function randomIdOfLength(len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += ROOM_ID_CHARS[Math.floor(Math.random() * ROOM_ID_CHARS.length)];
  }
  return out;
}

function generateOwnerToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 1〜6文字可変長ルームIDの原子的割り当て・解放レジストリ
 *
 * - Node.jsシングルスレッド上で同期的に判定・確保するため、
 *   同時リクエストが発生しても同一IDが二重割り当てされることは絶対にない。
 * - 空いている短いID（1文字 → 2文字 → … → 6文字）を常に優先してランダム選出する。
 * - ルーム削除（releaseRoom）後は即座に再利用対象に戻る。
 */
export class RoomRegistry {
  private activeRooms: Map<string, ActiveRoomEntry> = new Map();

  /** 期限切れエントリの回収 */
  private pruneStale(now: number): void {
    for (const [id, entry] of this.activeRooms.entries()) {
      if (now - entry.createdAt > STALE_ROOM_TTL_MS) {
        this.activeRooms.delete(id);
      }
    }
  }

  /**
   * 空いている最短（1〜6文字）のランダムルームIDを原子的に確保して返す
   * @param externalOccupiedIds MQTTリテイン等で検知済みの他インスタンス既存ルームID群
   */
  public allocateRoom(externalOccupiedIds?: Iterable<string>): { roomId: string; ownerToken: string } {
    const now = Date.now();
    this.pruneStale(now);

    const occupied = new Set<string>(this.activeRooms.keys());
    if (externalOccupiedIds) {
      for (const rawId of externalOccupiedIds) {
        const clean = normalizeRoomId(rawId);
        if (clean) occupied.add(clean);
      }
    }

    const chosenId = this.pickShortestAvailableId(occupied);
    if (!chosenId) {
      throw new Error('利用可能なルームIDがありません。');
    }

    const ownerToken = generateOwnerToken();
    this.activeRooms.set(chosenId, {
      roomId: chosenId,
      ownerToken,
      createdAt: now,
    });

    return { roomId: chosenId, ownerToken };
  }

  /**
   * 最短文字数から順に空きIDをランダム選出する
   * 1文字（36通り）→ 2文字（1,296通り）→ 3文字 → 4文字 → 5文字 → 6文字
   */
  private pickShortestAvailableId(occupied: Set<string>): string | null {
    // 1文字: 全36通りから空きを抽出してランダム選出（1個でも空きがあれば必ず1文字を使用）
    const free1 = ALL_1_CHAR_IDS.filter((id) => !occupied.has(id));
    if (free1.length > 0) {
      return free1[Math.floor(Math.random() * free1.length)];
    }

    // 2文字: 高速ランダム試行 → 混雑時は全1,296通りを厳密走査して空きがあれば必ず2文字を使用
    for (let i = 0; i < 40; i++) {
      const candidate = randomIdOfLength(2);
      if (!occupied.has(candidate)) return candidate;
    }
    const free2: string[] = [];
    for (let a = 0; a < ROOM_ID_CHARS.length; a++) {
      for (let b = 0; b < ROOM_ID_CHARS.length; b++) {
        const candidate = ROOM_ID_CHARS[a] + ROOM_ID_CHARS[b];
        if (!occupied.has(candidate)) free2.push(candidate);
      }
    }
    if (free2.length > 0) {
      return free2[Math.floor(Math.random() * free2.length)];
    }

    // 3〜6文字: ランダム試行（衝突時は文字数を段階的に増やす）
    for (let len = 3; len <= MAX_ROOM_ID_LENGTH; len++) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const candidate = randomIdOfLength(len);
        if (!occupied.has(candidate)) return candidate;
      }
    }

    return null;
  }

  /**
   * ルーム削除時にIDを解放し、即座に再利用可能にする
   */
  public releaseRoom(roomId: string, ownerToken?: string): boolean {
    const clean = normalizeRoomId(roomId);
    const existing = this.activeRooms.get(clean);
    if (!existing) return false;
    if (ownerToken && existing.ownerToken !== ownerToken) {
      return false;
    }
    this.activeRooms.delete(clean);
    return true;
  }

  public hasRoom(roomId: string): boolean {
    this.pruneStale(Date.now());
    return this.activeRooms.has(normalizeRoomId(roomId));
  }

  public listActiveRoomIds(): string[] {
    this.pruneStale(Date.now());
    return Array.from(this.activeRooms.keys());
  }

  public clearAll(): void {
    this.activeRooms.clear();
  }
}

// Next.js 開発時のホットリロードでも状態を保持するグローバルシングルトン
const globalForRooms = globalThis as unknown as { __bombBattleRoomRegistry?: RoomRegistry };
export const globalRoomRegistry =
  globalForRooms.__bombBattleRoomRegistry ??
  (globalForRooms.__bombBattleRoomRegistry = new RoomRegistry());
