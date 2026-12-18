import { getApp } from '@/server/app.ts';
import { handlers } from '@/server/handlers/index.ts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return handlers.cameraStream(req, getApp(), { params: { id } });
}
