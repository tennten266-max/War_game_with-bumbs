// tests/e2e-2player-live.ts
// 実ブローカー (wss://broker.emqx.io:8084/mqtt) 上で2プレイヤーを起動して行う多様E2E通信テスト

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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomRoomCode(): string {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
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

async function waitForMessage(peer: TestPeer, type: string, timeoutMs = 8000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = peer.received.find((m) => m.type === type);
    if (found) return found;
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
  console.log('=== Live 2-Player E2E Network & Delay-Lockstep Suite (Real MQTT Broker) ===\n');

  // E2E 1: 通常の部屋作成 -> ゲスト参加 -> HOST_ACK -> ルール同期 -> START_GAME
  await test('E2E 1. Normal Room Creation, Join Handshake, Rule Sync & Start Game', async () => {
    const roomId = randomRoomCode();
    const host = await createPeer('host', roomId);
    const guest = await createPeer('guest', roomId);

    try {
      // Guest sends CLIENT_JOINED
      guest.send({ type: 'CLIENT_JOINED', guestName: 'Player2' }, 1);
      const joinMsg = await waitForMessage(host, 'CLIENT_JOINED');
      assert.equal(joinMsg.guestName, 'Player2');

      // Host responds with HOST_ACK
      host.send({
        type: 'HOST_ACK',
        hostName: 'Player1',
        config: { bombMode: 'auto', bombInterval: 1.5 },
      }, 1);
      const ackMsg = await waitForMessage(guest, 'HOST_ACK');
      assert.equal(ackMsg.hostName, 'Player1');
      assert.equal(ackMsg.config.bombMode, 'auto');

      // Host changes rules and starts game
      host.send({ type: 'START_GAME', bombMode: 'manual', bombInterval: 2.0 }, 1);
      const startMsg = await waitForMessage(guest, 'START_GAME');
      assert.equal(startMsg.bombMode, 'manual');
    } finally {
      await host.close();
      await guest.close();
    }
  });

  // E2E 2: レースコンディション（ゲストがホストより1.2秒先に部屋へ参加試行 -> リトライで確実に合流）
  await test('E2E 2. Race Condition: Guest joins BEFORE Host is ready -> Retry Handshake succeeds', async () => {
    const roomId = randomRoomCode();
    const guest = await createPeer('guest', roomId);
    let host: TestPeer | null = null;
    let retryTimer: ReturnType<typeof setInterval> | null = null;

    try {
      // Guest starts retrying every 500ms before Host even exists
      const sendJoin = () => guest.send({ type: 'CLIENT_JOINED', guestName: 'EarlyGuest' }, 1);
      sendJoin();
      retryTimer = setInterval(sendJoin, 500);

      // Host comes online 1.2s later
      await sleep(1200);
      host = await createPeer('host', roomId);

      const joinMsg = await waitForMessage(host, 'CLIENT_JOINED', 5000);
      assert.equal(joinMsg.guestName, 'EarlyGuest');

      host.send({ type: 'HOST_ACK', hostName: 'LateHost', config: { bombMode: 'manual', bombInterval: 2.0 } }, 1);
      const ackMsg = await waitForMessage(guest, 'HOST_ACK', 5000);
      assert.equal(ackMsg.hostName, 'LateHost');
    } finally {
      if (retryTimer) clearInterval(retryTimer);
      await guest.close();
      if (host) await host.close();
    }
  });

  // E2E 3: 実インターネット経由での2プレイヤー・ディレイ方式ロックステップ対戦（60フレーム完全一致検証）
  await test('E2E 3. Live 2-Player Delay-Based Lockstep Match over Real Internet Broker (60 frames, 0% desync)', async () => {
    const roomId = randomRoomCode();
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

      const hostWire = (data: any) => {
        if (data.type === 'FRAME_INPUT') hostEngine.receiveRemoteInputs(data.items);
        if (data.type === 'INPUT_REQ') hostEngine.handleInputRequest(data.fromFrame);
      };
      const guestWire = (data: any) => {
        if (data.type === 'FRAME_INPUT') guestEngine.receiveRemoteInputs(data.items);
        if (data.type === 'INPUT_REQ') guestEngine.handleInputRequest(data.fromFrame);
      };

      hostPeer.client.on('message', (_t, buf) => {
        const d = JSON.parse(buf.toString());
        if (d._fromRole !== 'host') hostWire(d);
      });
      guestPeer.client.on('message', (_t, buf) => {
        const d = JSON.parse(buf.toString());
        if (d._fromRole !== 'guest') guestWire(d);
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

      assert.equal(hostEngine.getState().frame, targetFrames, 'Host reached 60 frames');
      assert.equal(guestEngine.getState().frame, targetFrames, 'Guest reached 60 frames');

      const hostHash = computeStateHash(hostEngine.getState());
      const guestHash = computeStateHash(guestEngine.getState());
      assert.equal(hostHash, guestHash, `Live broker DESYNC!\nHost : ${hostHash}\nGuest: ${guestHash}`);

      console.log(
        `   ↳ Live 60-frame match synced 100%! (${Date.now() - startTime}ms, stalls H:${hostEngine.getStats().totalStalls} G:${guestEngine.getStats().totalStalls})`
      );
    } finally {
      await hostPeer.close();
      await guestPeer.close();
    }
  });

  // E2E 4: 部屋解散・タイムアウト同時退出同期テスト
  await test('E2E 4. Room Disband & Timeout Disconnect Sync (QoS 1 delivery)', async () => {
    const roomId = randomRoomCode();
    const host = await createPeer('host', roomId);
    const guest = await createPeer('guest', roomId);

    try {
      host.send({ type: 'TIMEOUT_DISCONNECT', reason: '10秒無操作テスト' }, 1);
      const timeoutMsg = await waitForMessage(guest, 'TIMEOUT_DISCONNECT', 5000);
      assert.equal(timeoutMsg.reason, '10秒無操作テスト');

      guest.send({ type: 'LEAVE_ROOM', reason: 'ゲスト退出テスト' }, 1);
      const leaveMsg = await waitForMessage(host, 'LEAVE_ROOM', 5000);
      assert.equal(leaveMsg.reason, 'ゲスト退出テスト');
    } finally {
      await host.close();
      await guest.close();
    }
  });

  // E2E 5: 存在しない部屋IDへの参加試行（誤接続しないことを確認）
  await test('E2E 5. Non-existent Room ID -> No false HOST_ACK received', async () => {
    const ghostRoomId = 'ZZ' + randomRoomCode().slice(0, 2);
    const guest = await createPeer('guest', ghostRoomId);

    try {
      guest.send({ type: 'CLIENT_JOINED', guestName: 'LostGuest' }, 1);
      await sleep(1200);
      const ack = guest.received.find((m) => m.type === 'HOST_ACK');
      assert.equal(ack, undefined, 'Should not receive HOST_ACK from nonexistent room');
    } finally {
      await guest.close();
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
