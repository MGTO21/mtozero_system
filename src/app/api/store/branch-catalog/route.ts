import { adminConfigured } from '@/lib/social/admin';
import { loadBranchCatalog } from '@/lib/store/branch-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const branchId = new URL(req.url).searchParams.get('branchId');
  if (branchId !== 'elobeid' && branchId !== 'omdurman') return Response.json({ error: 'فرع غير صحيح.' }, { status: 400 });
  if (!adminConfigured()) return Response.json({ error: 'الكتالوج غير متاح حالياً.' }, { status: 503 });
  try {
    const items = (await loadBranchCatalog(branchId)).map(({ id, price, sizes }) => ({ id, price, sizes }));
    // The CDN answers most visits; checkout re-validates stock atomically anyway.
    return Response.json({ branchId, items }, { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' } });
  } catch (error) {
    console.error('branch catalog failed', error);
    return Response.json({ error: 'تعذر تحميل أسعار ومخزون الفرع.' }, { status: 502 });
  }
}
