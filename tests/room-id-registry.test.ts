// tests/room-id-registry.test.ts
// 1〜6文字可変長ルームID（最短優先・重複ゼロ・同時作成・削除後再利用）網羅テスト

import assert from 'node:assert/strict';
import {
  RoomRegistry,
  ROOM_ID_CHARS,
  normalizeRoomId,
  isValidRoomId,
} from '../src/lib/roomRegistry';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✅ PASS: ${name}`);
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

async function main() {
  console.log('=== Variable-Length (1-6 chars) Room ID Registry Test Suite ===\n');

  // Test 1: 空きがある場合は必ず1文字ID（0-9, a-z）が重複なく36個すべて割り当てられる
  await test('1. First 36 rooms all receive unique 1-char lowercase alphanumeric IDs', () => {
    const reg = new RoomRegistry();
    const seen = new Set<string>();

    for (let i = 0; i < 36; i++) {
      const { roomId } = reg.allocateRoom();
      assert.equal(roomId.length, 1, `Room #${i + 1} should be 1 char, got "${roomId}"`);
      assert.match(roomId, /^[a-z0-9]$/, `Invalid char: "${roomId}"`);
      assert.equal(seen.has(roomId), false, `Duplicate 1-char ID: "${roomId}"`);
      seen.add(roomId);
    }
    assert.equal(seen.size, 36);
  });

  // Test 2: 1文字IDがすべて使用中の場合、37個目から自動的に2文字IDへ昇格する
  await test('2. Escalates to 2-char IDs once all 36 1-char IDs are occupied', () => {
    const reg = new RoomRegistry();
    for (let i = 0; i < 36; i++) reg.allocateRoom();

    const { roomId: id37 } = reg.allocateRoom();
    assert.equal(id37.length, 2, `37th room should be 2 chars, got "${id37}"`);
    assert.match(id37, /^[a-z0-9]{2}$/);
  });

  // Test 3: 1文字(36) + 2文字(1,296) がすべて埋まったら3文字IDへ自動昇格する
  await test('3. Escalates to 3-char IDs once all 1-char (36) and 2-char (1296) IDs are full', () => {
    const reg = new RoomRegistry();
    const total1And2 = 36 + 36 * 36; // 1332
    const seen = new Set<string>();

    for (let i = 0; i < total1And2; i++) {
      const { roomId } = reg.allocateRoom();
      assert.equal(seen.has(roomId), false, `Duplicate ID at #${i + 1}: "${roomId}"`);
      seen.add(roomId);
    }
    assert.equal(seen.size, total1And2);

    const { roomId: id1333 } = reg.allocateRoom();
    assert.equal(id1333.length, 3, `1333rd room should be 3 chars, got "${id1333}"`);
    assert.match(id1333, /^[a-z0-9]{3}$/);
  });

  // Test 4: 削除（解放）された短いIDが最優先で再利用される
  await test('4. Released 1-char ID is immediately reused with highest priority', () => {
    const reg = new RoomRegistry();
    const entries: { roomId: string; ownerToken: string }[] = [];
    for (let i = 0; i < 40; i++) {
      entries.push(reg.allocateRoom());
    }
    // 1文字IDのうち1つ（entries[5]）を解放する
    const target = entries[5];
    assert.equal(target.roomId.length, 1);

    // 誤ったトークンでは解放できないことを確認
    assert.equal(reg.releaseRoom(target.roomId, 'wrong-token'), false);
    assert.equal(reg.hasRoom(target.roomId), true);

    // 正しいトークンで解放
    assert.equal(reg.releaseRoom(target.roomId, target.ownerToken), true);
    assert.equal(reg.hasRoom(target.roomId), false);

    // 次に作成するルームは、空いたその1文字IDを必ず最優先で再利用する
    const { roomId: reusedId } = reg.allocateRoom();
    assert.equal(reusedId, target.roomId, `Expected freed 1-char ID "${target.roomId}", got "${reusedId}"`);
  });

  // Test 5: 複数ルームの同時並列作成（100件同時）で重複ゼロ＆最短優先
  await test('5. Concurrent creation of 100 rooms simultaneously -> 0 duplicates, shortest-first', async () => {
    const reg = new RoomRegistry();

    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        Promise.resolve().then(() => reg.allocateRoom())
      )
    );

    const ids = results.map((r) => r.roomId);
    const unique = new Set(ids);
    assert.equal(unique.size, 100, `Expected 100 unique IDs, got ${unique.size}`);

    const oneCharCount = ids.filter((id) => id.length === 1).length;
    const twoCharCount = ids.filter((id) => id.length === 2).length;
    assert.equal(oneCharCount, 36, `Expected 36 one-char IDs, got ${oneCharCount}`);
    assert.equal(twoCharCount, 64, `Expected 64 two-char IDs, got ${twoCharCount}`);

    for (const id of ids) {
      assert.equal(isValidRoomId(id), true, `Invalid room ID: "${id}"`);
    }
  });

  // Test 6: 外部（MQTTリテイン等）で検知した他インスタンス稼働中ルームIDとの重複を確実に回避
  await test('6. Respects external globally active room IDs (cross-instance collision prevention)', () => {
    const reg = new RoomRegistry();
    // 'z' 以外の35個の1文字IDが他インスタンスで使用中とする
    const externalOccupied = ROOM_ID_CHARS.split('').filter((c) => c !== 'z');

    const { roomId: first } = reg.allocateRoom(externalOccupied);
    assert.equal(first, 'z', `Only remaining 1-char ID "z" should be chosen, got "${first}"`);

    // 次は全36個の1文字IDが埋まったため、必ず2文字IDになる
    const { roomId: second } = reg.allocateRoom(externalOccupied);
    assert.equal(second.length, 2, `Expected 2-char ID when all 1-char are occupied, got "${second}"`);
  });

  // Test 7: 参加側入力の正規化（大文字→小文字、記号除去、最大6文字）
  await test('7. Input normalization: lowercases, strips invalid chars, caps at 6 chars', () => {
    assert.equal(normalizeRoomId('A'), 'a');
    assert.equal(normalizeRoomId('  K4! '), 'k4');
    assert.equal(normalizeRoomId('A8K2M9ZZZ'), 'a8k2m9');
    assert.equal(normalizeRoomId('0-9_a-Z'), '09az');
  });

  console.log(`\n=== Room ID Registry Summary: ${passed}/7 tests passed ===`);
  if (process.exitCode && process.exitCode !== 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
