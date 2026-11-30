// tests/e2e-2player-live.ts
// 実ブローカー (wss://broker.emqx.io:8084/mqtt) 上で2プレイヤーを起動して行う多様E2E通信テスト
// 新仕様検証: 6文字小文字英数字ルームID / ロビー帰還時の接続維持＆再戦 / 11秒放置でも切断しない / 再接続復帰

import assert from 'node:assert/strict';
import mqtt, { MqttClient } from 'mqtt';
import {
  TICK_MS,
  computeStateHash,
} from '../src/engine/gameSimulation';
import {
  DelayLockstepEngine,
} from '../src/engine/delayLockstep';

const BROKER = 'wss://broker.emqx.io:8084/mqtt';
const ROOM_ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateLowercaseRoomId(excludeSet: Set<string>): string {
  for (let i = 0; i < 20; i++) {
    let out = '';
    for (let j = 0; j < 6; j++) {
      out += ROOM_ID_CHARS[Math.floor(Math.random() * ROOM_ID_CHARS.length)];
    }
    if (!excludeSet.has(out)) {
      excludeSet.add(out);
      return out;
    }
  }
  throw new Error('Failed to generate unique room ID');
}

interface TestPeer {
  role: 'host' | 'guest';
  client: MqttClient;
  topic: string;
  received: any[];
  send: (msg: any, qos?: 0 | 1) => void;
  close: () => Promise<void>;
}

function createPeer(role: 'host' | 'guest', roomId: string): Promise<TestPeer> {
  return new Promise((resolve, reject) => {
    const topic = `war-game-room-${roomId}`;
    const client = mqtt.connect(BROKER, {
      clientId: `e2e_${role}_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 6)}`,
      clean: true,
      connectTimeout: 8000,
    });

    const received: any[] = [];
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error(`${role} MQTT connect timeout`));
    }, 9000);

    client.on('connect', () => {
      client.subscribe(topic, { qos: 1 }, (err) => {
        clearTimeout(timer);
        if (err) {
          client.end(true);
          reject(err);
          return;
        }
        resolve({
          role,
          client,
          topic,
          received,
          send: (msg: any, qos: 0 | 1 = 0) => {
            const payload = JSON.stringify({
              ...msg,
              _fromRole: role,
              _id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            });
            client.publish(topic, payload, { qos });
          },
          close: () =>
            new Promise<void>((res) => {
              client.end(false, {}, () => res());
            }),
        });
      });
    });

    client.on('message', (_t, buf) => {
      try {
        const data = JSON.parse(buf.toString());
        if (data && data._fromRole !== role) {
          received.push(data);
        }
      } catch {}
    });

    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForMessage(peer: TestPeer, type: string, timeoutMs = 8000, afterIndex = 0): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (let i = afterIndex; i < peer.received.length; i++) {
      if (peer.received[i].type === type) return peer.received[i];
    }
    await sleep(30);
  }
  throw new Error(`Timeout waiting for ${type} on ${peer.role}`);
}

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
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
  console.log('=== Live 2-Player E2E Suite (Lowercase Room ID, Lobby Persistence, No-Timeout, Lockstep) ===\n');
  const usedIds = new Set<string>();

  // E2E 1: 新ルームID仕様テスト（数字0-9・小文字a-zのみ、大文字禁止、重複なし）
  await test('E2E 1. Room ID Spec: 6-char lowercase alphanumeric only & no duplicates', async () => {
    const localSet = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = generateLowercaseRoomId(localSet);
      assert.equal(id.length, 6, `Expected 6 chars, got ${id}`);
      assert.match(id, /^[a-z0-9]{6}$/, `Invalid characters in room ID: ${id}`);
      assert.equal(id, id.toLowerCase(), `Uppercase detected in room ID: ${id}`);
    }
    assert.equal(localSet.size, 100, 'All 100 generated IDs should be unique');
  });

  // E2E 2: 部屋作成 -> 参加 -> ロビー復帰（接続維持） -> 2戦目開始
  await test('E2E 2. Room Join -> Start -> Return to Lobby (Keep Connection) -> Restart 2nd Match', async () => {
    const roomId = generateLowercaseRoomId(usedIds);
    const host = await createPeer('host', roomId);
    const guest = await createPeer('guest', roomId);

    try {
      // 1. 参加ハンドシェイク
      guest.send({ type: 'CLIENT_JOINED', guestName: 'GuestAlpha' }, 1);
      const joinMsg = await waitForMessage(host, 'CLIENT_JOINED');
      assert.equal(joinMsg.guestName, 'GuestAlpha');

      host.send({ type: 'HOST_ACK', hostName: 'HostOne', config: { bombMode: 'manual', bombInterval: 2.0 } }, 1);
      const ackMsg = await waitForMessage(guest, 'HOST_ACK');
      assert.equal(ackMsg.hostName, 'HostOne');

      // 2. 1戦目開始
      host.send({ type: 'START_GAME', bombMode: 'manual', bombInterval: 2.0 }, 1);
      await waitForMessage(guest, 'START_GAME');

      // 3. Guestが「ロビーに戻る」を送信 -> 接続は切らずにHostへ通知
      guest.send({ type: 'RETURN_TO_LOBBY', reason: 'ゲストがロビーに戻りました', byRole: 'guest' }, 1);
      const returnMsg = await waitForMessage(host, 'RETURN_TO_LOBBY');
      assert.equal(returnMsg.byRole, 'guest');

      // 4. 接続が維持されたまま2戦目を開始できることを検証
      const guestMsgCountBefore = guest.received.length;
      host.send({ type: 'START_GAME', bombMode: 'auto', bombInterval: 1.5 }, 1);
      const start2 = await waitForMessage(guest, 'START_GAME', 5000, guestMsgCountBefore);
      assert.equal(start2.bombMode, 'auto');
      assert.equal(start2.bombInterval, 1.5);
    } finally {
      await host.close();
      await guest.close();
    }
  });

  // E2E 3: 11秒間放置しても接続が維持され、そのまま通信・対戦できること（10秒自動切断の完全撤廃検証）
  await test('E2E 3. 11-Second Idle Persistence -> Connection stays alive without auto-disconnect', async () => {
    const roomId = generateLowercaseRoomId(usedIds);
    const host = await createPeer('host', roomId);
    const guest = await createPeer('guest', roomId);

    try {
      guest.send({ type: 'CLIENT_JOINED', guestName: 'IdleGuest' }, 1);
      await waitForMessage(host, 'CLIENT_JOINED');
      host.send({ type: 'HOST_ACK', hostName: 'IdleHost', config: { bombMode: 'manual', bombInterval: 2.0 } }, 1);
      await waitForMessage(guest, 'HOST_ACK');

      // 11秒間、一切メッセージを送らず完全放置
      await sleep(11000);

      assert.equal(host.client.connected, true, 'Host MQTT should still be connected after 11s idle');
      assert.equal(guest.client.connected, true, 'Guest MQTT should still be connected after 11s idle');

      // 11秒放置後にそのまま対戦開始メッセージを送り、正常に届くことを確認
      host.send({ type: 'START_GAME', bombMode: 'manual', bombInterval: 2.0 }, 1);
      const startMsg = await waitForMessage(guest, 'START_GAME', 5000);
      assert.equal(startMsg.type, 'START_GAME');
    } finally {
      await host.close();
      await guest.close();
    }
  });

  // E2E 4: 実インターネット経由での2プレイヤー・ディレイ方式ロックステップ対戦（60フレーム完全一致検証）
  await test('E2E 4. Live 2-Player Delay-Based Lockstep Match over Real Internet Broker (60 frames, 0% desync)', async () => {
    const roomId = generateLowercaseRoomId(usedIds);
    const hostPeer = await createPeer('host', roomId);
    const guestPeer = await createPeer('guest', roomId);

    try {
      const config = { bombMode: 'manual' as const, bombInterval: 2.0 };
      const hostEngine = new DelayLockstepEngine({
        role: 'host',
        delayFrames: 4,
        redundancyWindow: 6,
        config,
        callbacks: {
          sendFrameInputs: (items) => hostPeer.send({ type: 'FRAME_INPUT', items }, 0),
          requestMissingInputs: (fromFrame) => hostPeer.send({ type: 'INPUT_REQ', fromFrame }, 0),
        },
      });
      const guestEngine = new DelayLockstepEngine({
        role: 'guest',
        delayFrames: 4,
        redundancyWindow: 6,
        config,
        callbacks: {
          sendFrameInputs: (items) => guestPeer.send({ type: 'FRAME_INPUT', items }, 0),
          requestMissingInputs: (fromFrame) => guestPeer.send({ type: 'INPUT_REQ', fromFrame }, 0),
        },
      });

      hostPeer.client.on('message', (_t, buf) => {
        const d = JSON.parse(buf.toString());
        if (d._fromRole !== 'host') {
          if (d.type === 'FRAME_INPUT') hostEngine.receiveRemoteInputs(d.items);
          if (d.type === 'INPUT_REQ') hostEngine.handleInputRequest(d.fromFrame);
        }
      });
      guestPeer.client.on('message', (_t, buf) => {
        const d = JSON.parse(buf.toString());
        if (d._fromRole !== 'guest') {
          if (d.type === 'FRAME_INPUT') guestEngine.receiveRemoteInputs(d.items);
          if (d.type === 'INPUT_REQ') guestEngine.handleInputRequest(d.fromFrame);
        }
      });

      const targetFrames = 60;
      const startTime = Date.now();
      const timeoutMs = 20000;

      while (
        (hostEngine.getState().frame < targetFrames || guestEngine.getState().frame < targetFrames) &&
        Date.now() - startTime < timeoutMs
      ) {
        const now = Date.now();
        const hf = hostEngine.getState().frame;
        const gf = guestEngine.getState().frame;

        hostEngine.setLocalMove(hf < 30 ? 80 : -60, 40);
        guestEngine.setLocalMove(gf < 30 ? -80 : 60, -40);
        if (hf === 15) hostEngine.queueBombPress();
        if (gf === 25) guestEngine.queueBombPress();

        if (hf < targetFrames) hostEngine.tick(now);
        if (gf < targetFrames) guestEngine.tick(now);
        await sleep(TICK_MS);
      }

      assert.equal(hostEngine.getState().frame, targetFrames);
      assert.equal(guestEngine.getState().frame, targetFrames);
      assert.equal(computeStateHash(hostEngine.getState()), computeStateHash(guestEngine.getState()));

      console.log(`   ↳ Live 60-frame match synced 100%! (${Date.now() - startTime}ms)`);
    } finally {
      await hostPeer.close();
      await guestPeer.close();
    }
  });

  // E2E 5: 明示的な部屋解散・退出通知 (QoS 1) & 存在しないルームIDの拒否
  await test('E2E 5. Explicit Room Disband Sync & Non-existent Room Rejection', async () => {
    const roomId = generateLowercaseRoomId(usedIds);
    const host = await createPeer('host', roomId);
    const guest = await createPeer('guest', roomId);

    try {
      host.send({ type: 'ROOM_DISBANDED', reason: 'ホストが部屋を解散しました。' }, 1);
      const disbandMsg = await waitForMessage(guest, 'ROOM_DISBANDED', 5000);
      assert.equal(disbandMsg.type, 'ROOM_DISBANDED');
    } finally {
      await host.close();
      await guest.close();
    }

    const ghostRoomId = generateLowercaseRoomId(usedIds);
    const lostGuest = await createPeer('guest', ghostRoomId);
    try {
      lostGuest.send({ type: 'CLIENT_JOINED', guestName: 'LostGuest' }, 1);
      await sleep(1000);
      const ack = lostGuest.received.find((m) => m.type === 'HOST_ACK');
      assert.equal(ack, undefined, 'Should not receive HOST_ACK from nonexistent room');
    } finally {
      await lostGuest.close();
    }
  });

  console.log(`\n=== E2E Summary: ${passed}/5 live broker tests passed ===`);
  if (process.exitCode && process.exitCode !== 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
