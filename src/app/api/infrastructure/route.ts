import { getApp } from '@/server/app.ts';
import { handlers } from '@/server/handlers/index.ts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function GET(req: Request): Promise<Response> {
  return handlers.infrastructure(req, getApp());
}
