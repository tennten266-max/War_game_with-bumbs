// src/app/api/rooms/route.ts
import { NextResponse } from 'next/server';
import { globalRoomRegistry, normalizeRoomId } from '@/lib/roomRegistry';

export async function GET() {
  const activeIds = globalRoomRegistry.listActiveRoomIds();
  return NextResponse.json({
    activeCount: activeIds.length,
    activeIds,
  });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { action } = body ?? {};

    if (action === 'create') {
      const occupiedIds = Array.isArray(body.occupiedIds)
        ? body.occupiedIds.filter((v: unknown): v is string => typeof v === 'string')
        : [];

      const { roomId, ownerToken } = globalRoomRegistry.allocateRoom(occupiedIds);
      return NextResponse.json({
        ok: true,
        roomId,
        ownerToken,
      });
    }

    if (action === 'release') {
      const cleanId = typeof body.roomId === 'string' ? normalizeRoomId(body.roomId) : '';
      const ownerToken = typeof body.ownerToken === 'string' ? body.ownerToken : undefined;
      const released = cleanId ? globalRoomRegistry.releaseRoom(cleanId, ownerToken) : false;
      return NextResponse.json({
        ok: true,
        released,
        roomId: cleanId,
      });
    }

    return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Room allocation failed' },
      { status: 500 }
    );
  }
}
