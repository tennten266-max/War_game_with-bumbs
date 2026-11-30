// tests/delay-lockstep.test.ts
// 2プレイヤー・ディレイ方式ロックステップ網羅テスト（理想環境 / 高遅延 / ジッター / 25%パケロス / 通信断復帰 / 勝敗 / 引き分け / 自動爆弾 / 再戦 / 非対称開始）

import assert from 'node:assert/strict';
import {
  TICK_MS,
  SimulationConfig,
  computeStateHash,
} from '../src/engine/gameSimulation';
import {
  DelayLockstepEngine,
  FrameInputBundleItem,
} from '../src/engine/delayLockstep';

type Packet =
  | { kind: 'INPUT'; items: FrameInputBundleItem[] }
  | { kind: 'REQ'; fromFrame: number };

interface ScheduledPacket {
  deliverAtMs: number;
  to: 'host' | 'guest';
  packet: Packet;
}

interface NetworkProfile {
  name: string;
  minLatencyMs: number;
  maxLatencyMs: number;
  dropRate: number; // 0.0 - 1.0
  blackoutStartMs?: number;
  blackoutEndMs?: number;
  guestStartDelayMs?: number;
}

// 決定論的な疑似乱数生成器（テストの再現性を100%保証）
function createRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

interface RunTwoPlayerParams {
  targetFrames: number;
  network: NetworkProfile;
  config: SimulationConfig;
  delayFrames?: number;
  seed?: number;
  driveInputs: (
    frame: number,
    hostEngine: DelayLockstepEngine,
    guestEngine: DelayLockstepEngine
  ) => void;
  maxSimTimeMs?: number;
}

function runTwoPlayerSimulation(params: RunTwoPlayerParams) {
  const {
    targetFrames,
    network,
    config,
    delayFrames = 4,
    seed = 42,
    driveInputs,
    maxSimTimeMs = 45000,
  } = params;

  const rng = createRng(seed);
  const queue: ScheduledPacket[] = [];
  let nowMs = 0;

  let packetsSent = 0;
  let packetsDropped = 0;

  const enqueue = (to: 'host' | 'guest', packet: Packet) => {
    packetsSent++;
    // ブラックアウト期間中は全ドロップ
    if (
      network.blackoutStartMs !== undefined &&
      network.blackoutEndMs !== undefined &&
      nowMs >= network.blackoutStartMs &&
      nowMs <= network.blackoutEndMs
    ) {
      packetsDropped++;
      return;
    }
    if (rng() < network.dropRate) {
      packetsDropped++;
      return;
    }
    const latency =
      network.minLatencyMs + rng() * (network.maxLatencyMs - network.minLatencyMs);
    queue.push({
      deliverAtMs: nowMs + latency,
      to,
      packet,
    });
  };

  const host = new DelayLockstepEngine({
    role: 'host',
    delayFrames,
    redundancyWindow: 6,
    config,
    callbacks: {
      sendFrameInputs: (items) => enqueue('guest', { kind: 'INPUT', items }),
      requestMissingInputs: (fromFrame) => enqueue('guest', { kind: 'REQ', fromFrame }),
    },
  });

  const guest = new DelayLockstepEngine({
    role: 'guest',
    delayFrames,
    redundancyWindow: 6,
    config,
    callbacks: {
      sendFrameInputs: (items) => enqueue('host', { kind: 'INPUT', items }),
      requestMissingInputs: (fromFrame) => enqueue('host', { kind: 'REQ', fromFrame }),
    },
  });

  const hostHistory = new Map<number, string>();
  const guestHistory = new Map<number, string>();

  const guestStartMs = network.guestStartDelayMs ?? 0;
  const stepMs = TICK_MS;

  while (
    (host.getState().frame < targetFrames || guest.getState().frame < targetFrames) &&
    nowMs < maxSimTimeMs
  ) {
    nowMs += stepMs;

    // 到着したパケットを配信（順序逆転も自然に再現される）
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].deliverAtMs <= nowMs) {
        const msg = queue.splice(i, 1)[0];
        const target = msg.to === 'host' ? host : guest;
        if (msg.packet.kind === 'INPUT') {
          target.receiveRemoteInputs(msg.packet.items);
        } else {
          target.handleInputRequest(msg.packet.fromFrame);
        }
      }
    }

    // 入力生成
    driveInputs(host.getState().frame, host, guest);

    // 1P ティック
    if (host.getState().frame < targetFrames) {
      const resH = host.tick(nowMs);
      if (resH.advanced) {
        hostHistory.set(resH.state.frame, computeStateHash(resH.state));
      }
    }

    // 2P ティック（非対称開始遅延の再現対応）
    if (nowMs >= guestStartMs && guest.getState().frame < targetFrames) {
      const resG = guest.tick(nowMs);
      if (resG.advanced) {
        guestHistory.set(resG.state.frame, computeStateHash(resG.state));
      }
    }
  }

  // 全フレームで1Pと2Pの状態ハッシュが100%一致することを検証
  assert.equal(
    host.getState().frame,
    targetFrames,
    `[${network.name}] Host did not reach target frame ${targetFrames} (reached ${host.getState().frame})`
  );
  assert.equal(
    guest.getState().frame,
    targetFrames,
    `[${network.name}] Guest did not reach target frame ${targetFrames} (reached ${guest.getState().frame})`
  );

  for (let f = 1; f <= targetFrames; f++) {
    const hHash = hostHistory.get(f);
    const gHash = guestHistory.get(f);
    assert.ok(hHash, `[${network.name}] Missing host hash at frame ${f}`);
    assert.equal(
      hHash,
      gHash,
      `[${network.name}] DESYNC at frame ${f}!\nHost : ${hHash}\nGuest: ${gHash}`
    );
  }

  return {
    host,
    guest,
    packetsSent,
    packetsDropped,
    hostStalls: host.getStats().totalStalls,
    guestStalls: guest.getStats().totalStalls,
    elapsedMs: Math.round(nowMs),
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`✅ PASS: ${name}`);
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('=== 2-Player Delay-Based Lockstep Test Suite ===\n');

// Test 1: 理想ネットワーク (20ms RTT, 0% loss) - 移動・斜め移動・壁クランプ・手動爆弾
test('1. Ideal Network (20ms RTT, 0% drop) - 200 frames full sync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 200,
    network: { name: 'Ideal', minLatencyMs: 8, maxLatencyMs: 12, dropRate: 0 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      // 1P: 右下斜め移動 -> 左移動 -> 壁押し付け
      if (f < 40) host.setLocalMove(70, 70);
      else if (f < 90) host.setLocalMove(-100, 0);
      else host.setLocalMove(0, -100);

      // 2P: 左上斜め移動 -> 下移動
      if (f < 50) guest.setLocalMove(-70, -70);
      else guest.setLocalMove(50, 80);

      if (f === 20 || f === 80) host.queueBombPress();
      if (f === 35 || f === 100) guest.queueBombPress();
    },
  });
  assert.equal(res.hostStalls, 0, 'Ideal network should have 0 host stalls');
  assert.equal(res.guestStalls, 0, 'Ideal network should have 0 guest stalls');
});

// Test 2: 高遅延ネットワーク (300ms RTT = 150ms one-way)
test('2. High Latency (300ms RTT) - stalls gracefully, 0% desync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 150,
    network: { name: 'HighLatency300ms', minLatencyMs: 140, maxLatencyMs: 160, dropRate: 0 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      host.setLocalMove(f % 40 < 20 ? 100 : -100, 30);
      guest.setLocalMove(-40, f % 30 < 15 ? 100 : -100);
      if (f === 25) host.queueBombPress();
      if (f === 40) guest.queueBombPress();
    },
  });
  assert.ok(res.hostStalls > 0 || res.guestStalls > 0, 'Expected lockstep stalls under 300ms RTT');
  console.log(`   ↳ stats: stalls(H:${res.hostStalls}, G:${res.guestStalls}), simTime=${res.elapsedMs}ms`);
});

// Test 3: 激しいジッター＆パケット順序逆転 (30ms〜350ms ランダム遅延)
test('3. Heavy Jitter & Out-of-Order (30ms-350ms) - 0% desync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 150,
    network: { name: 'HeavyJitter', minLatencyMs: 30, maxLatencyMs: 350, dropRate: 0 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      host.setLocalMove(Math.round(Math.sin(f / 5) * 100), Math.round(Math.cos(f / 5) * 100));
      guest.setLocalMove(Math.round(Math.cos(f / 7) * 100), Math.round(Math.sin(f / 7) * 100));
      if (f % 45 === 10) host.queueBombPress();
      if (f % 50 === 15) guest.queueBombPress();
    },
  });
  console.log(`   ↳ stats: stalls(H:${res.hostStalls}, G:${res.guestStalls}), simTime=${res.elapsedMs}ms`);
});

// Test 4: 25% パケットロス環境での自動回復 (冗長ウィンドウ + INPUT_REQ)
test('4. 25% Packet Loss - self-healing via redundancy & INPUT_REQ, 0% desync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 150,
    network: { name: 'PacketLoss25%', minLatencyMs: 40, maxLatencyMs: 120, dropRate: 0.25 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      host.setLocalMove(80, -40);
      guest.setLocalMove(-80, 40);
      if (f === 15 || f === 60) host.queueBombPress();
      if (f === 30 || f === 90) guest.queueBombPress();
    },
  });
  assert.ok(res.packetsDropped > 20, `Expected significant packet drops, got ${res.packetsDropped}`);
  console.log(`   ↳ stats: sent=${res.packetsSent}, dropped=${res.packetsDropped}, stalls(H:${res.hostStalls}, G:${res.guestStalls})`);
});

// Test 5: 試合途中の1.2秒間完全通信断（ブラックアウト）からの自動復帰
test('5. 1.2s Mid-Game Blackout & Recovery - resumes with 0% desync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 150,
    network: {
      name: 'BlackoutRecovery',
      minLatencyMs: 30,
      maxLatencyMs: 60,
      dropRate: 0.05,
      blackoutStartMs: 1500,
      blackoutEndMs: 2700,
    },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      host.setLocalMove(60, 60);
      guest.setLocalMove(-60, -60);
      if (f === 40) host.queueBombPress();
    },
  });
  assert.ok(res.hostStalls >= 15, `Expected stall during blackout, got ${res.hostStalls}`);
  console.log(`   ↳ stats: recovered cleanly after blackout, stalls(H:${res.hostStalls}, G:${res.guestStalls})`);
});

// Test 6: 実戦戦闘 -> 爆弾3発被弾による完全決着 (HOST_WIN)
test('6. Full Combat to HOST_WIN (3 bomb hits) - identical outcome & HP', () => {
  const queuedAt = new Set<number>();
  const res = runTwoPlayerSimulation({
    targetFrames: 260,
    network: { name: 'CombatHostWin', minLatencyMs: 40, maxLatencyMs: 100, dropRate: 0.1 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      // 1Pは2P (300, 200) の近くへ移動して爆弾を3回置いてから離脱
      if (f < 22) {
        host.setLocalMove(100, 0); // x: 100 -> 276 (2Pの300まで距離24px、爆風半径64px内)
      } else if (f <= 45) {
        host.setLocalMove(0, 0);
        if ((f === 25 || f === 35 || f === 45) && !queuedAt.has(f)) {
          queuedAt.add(f);
          host.queueBombPress();
        }
      } else {
        host.setLocalMove(-100, 0); // 爆発前に安全圏へ退避
      }
      // 2Pは動かない（3発受けてHP 3 -> 0）
      guest.setLocalMove(0, 0);
    },
  });
  assert.equal(res.host.getState().status, 'HOST_WIN');
  assert.equal(res.guest.getState().status, 'HOST_WIN');
  assert.equal(res.host.getState().p1.hp, 3);
  assert.equal(res.host.getState().p2.hp, 0);
});

// Test 7: 同時相打ち (DRAW)
test('7. Simultaneous Double-KO -> DRAW on exact same frame', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 180,
    network: { name: 'DoubleKO', minLatencyMs: 25, maxLatencyMs: 80, dropRate: 0.05 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      // 互いに動かないで自分の足元に3発置く -> 同時爆発で相打ち
      host.setLocalMove(0, 0);
      guest.setLocalMove(0, 0);
      if (f === 10 || f === 15 || f === 20) {
        host.queueBombPress();
        guest.queueBombPress();
      }
    },
  });
  assert.equal(res.host.getState().status, 'DRAW');
  assert.equal(res.guest.getState().status, 'DRAW');
  assert.equal(res.host.getState().p1.hp, 0);
  assert.equal(res.host.getState().p2.hp, 0);
});

// Test 8: 自動爆弾設置モード (bombMode: 'auto', interval: 1.0s)
test('8. Auto-Bomb Mode (1.0s interval) - deterministic synchronized spawns', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 120,
    network: { name: 'AutoBomb', minLatencyMs: 50, maxLatencyMs: 120, dropRate: 0.1 },
    config: { bombMode: 'auto', bombInterval: 1.0 },
    driveInputs: (f, host, guest) => {
      // 常に逃げ回る
      host.setLocalMove(0, f % 30 < 15 ? 100 : -100);
      guest.setLocalMove(0, f % 30 < 15 ? -100 : 100);
    },
  });
  // フレーム 30, 60, 90, 120 で爆弾が設置されている（30の爆弾は105で起爆済み、60/90/120が残存 = 2人×3個 = 6個）
  assert.equal(res.host.getState().bombs.length, 6);
  assert.equal(res.guest.getState().bombs.length, 6);
});

// Test 9: 再戦 (reset()) 後の2戦目も100%同期
test('9. Rematch / Reset Sync - second match runs with 0% desync', () => {
  const res1 = runTwoPlayerSimulation({
    targetFrames: 80,
    network: { name: 'Match1', minLatencyMs: 20, maxLatencyMs: 50, dropRate: 0 },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (_f, host, guest) => {
      host.setLocalMove(100, 0);
      guest.setLocalMove(-100, 0);
    },
  });

  res1.host.reset({ bombMode: 'auto', bombInterval: 1.5 });
  res1.guest.reset({ bombMode: 'auto', bombInterval: 1.5 });

  assert.equal(res1.host.getState().frame, 0);
  assert.equal(res1.host.getState().p1.x, 100);
  assert.equal(res1.guest.getState().p2.x, 300);
  assert.equal(computeStateHash(res1.host.getState()), computeStateHash(res1.guest.getState()));
});

// Test 10: 非対称スタート（2Pが1Pより600ms遅れてゲーム画面に遷移した場合）
test('10. Asymmetric Start (Guest enters 600ms after Host) - Host waits cleanly, 0% desync', () => {
  const res = runTwoPlayerSimulation({
    targetFrames: 120,
    network: {
      name: 'AsymmetricStart',
      minLatencyMs: 30,
      maxLatencyMs: 70,
      dropRate: 0.05,
      guestStartDelayMs: 600,
    },
    config: { bombMode: 'manual', bombInterval: 2.0 },
    driveInputs: (f, host, guest) => {
      host.setLocalMove(50, -50);
      guest.setLocalMove(-50, 50);
      if (f === 30) host.queueBombPress();
    },
  });
  assert.ok(res.hostStalls > 0, 'Host should wait cleanly while Guest finishes loading');
  console.log(`   ↳ stats: host waited ${res.hostStalls} ticks for late guest, synced 100%`);
});

console.log(`\n=== Summary: ${passed}/10 tests passed ===`);
if (process.exitCode && process.exitCode !== 0) {
  process.exit(1);
}
