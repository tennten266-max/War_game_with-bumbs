// src/app/api/pusher/send/route.ts
import { NextRequest, NextResponse } from 'next/server';
import Pusher from 'pusher';

const appId = process.env.PUSHER_APP_ID;
const key = process.env.PUSHER_KEY || 'abfb8a02ac2faf89a956';
const secret = process.env.PUSHER_SECRET;
const cluster = process.env.PUSHER_CLUSTER || 'ap3';

let pusherInstance: Pusher | null = null;
if (appId && secret) {
  try {
    pusherInstance = new Pusher({
      appId,
      key,
      secret,
      cluster,
      useTLS: true,
    });
  } catch (err) {
    console.error('Failed to initialize Pusher server instance:', err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { roomId, event, data, socketId } = body;

    if (!roomId) {
      return NextResponse.json({ error: 'roomId is required' }, { status: 400 });
    }

    if (!pusherInstance) {
      return NextResponse.json({
        success: false,
        reason: 'PUSHER_SERVER_NOT_CONFIGURED',
        message: 'PUSHER_APP_ID or PUSHER_SECRET is not configured on server.',
      });
    }

    const channelName = `room-${roomId.toUpperCase().trim()}`;
    const eventName = event || 'game-event';

    // 送信元socketIdがあれば除外して相手にのみ配信
    const triggerOptions = socketId ? { socket_id: socketId } : undefined;
    await pusherInstance.trigger(channelName, eventName, data, triggerOptions);

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('Pusher trigger error:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}
