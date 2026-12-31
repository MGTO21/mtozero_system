import { adminConfigured, readDocument, transactDocuments } from '@/lib/social/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

type Actor = { uid: string; name: string; role: string; branchId: string | null };

async function authenticate(req: Request): Promise<Actor | null> {
  const token = req.headers.get('authorization')?.replace(/^Bearer\\s+/i, '');
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  if (!token || !apiKey || !adminConfigured()) return null;
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }), cache: 'no-store',
  });
  if (!response.ok) return null;
  const payload = await response.json() as { users?: Array<{ localId?: string; displayName?: string; email?: string }> };
  const user = payload.users?.[0];
  if (!user?.localId) return null;
  const profile = await readDocument('users', user.localId);
  if (!profile || profile.isActive === false || !['owner', 'employee'].includes(String(profile.role))) return null;
  return {
    uid: user.localId,
    name: String(profile.name ?? user.displayName ?? user.email ?? 'مستخدم'),
    role: String(profile.role),
    branchId: profile.role === 'owner' ? null : String(profile.branchId ?? 'elobeid'),
  };
}

export async function POST(req: Request) {
  const actor = await authenticate(req).catch(() => null);
  if (!actor) return json({ error: 'انتهت الجلسة أو الحساب غير مخوّل. سجّل الدخول مجدداً.' }, 401);
  let body: { action?: string; code?: string; customerId?: string; saleId?: string };
  try { body = await req.json(); } catch { return json({ error: 'الطلب غير مكتمل.' }, 400); }

  if (body.action === 'lookup') {
    const code = String(body.code ?? '').trim().toUpperCase();
    if (!code || code.length > 32) return json({ error: 'كود الإحالة غير صحيح.' }, 400);
    const matches = await (await import('@/lib/social/admin')).queryAdminDocuments('customers', 'referralCode', 'EQUAL', code, 2);
    if (matches.length > 1) return json({ error: 'كود الإحالة مكرر. لا يمكن اعتماد الإحالة حتى تتم مراجعة الكود.' }, 409);
    const match = matches[0];
    if (!match) return json({ customer: null });
    return json({ customer: {
      id: match.id,
      branchId: String(match.data.branchId ?? 'elobeid'),
      name: String(match.data.name ?? 'عميل'),
      referralCode: String(match.data.referralCode ?? ''),
    } });
  }

  if (body.action !== 'award') return json({ error: 'نوع العملية غير معروف.' }, 400);
  const customerId = String(body.customerId ?? '');
  const saleId = String(body.saleId ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(customerId) || !/^[A-Za-z0-9_-]{1,128}$/.test(saleId)) {
    return json({ error: 'بيانات الإحالة غير صحيحة.' }, 400);
  }

  try {
    const referredSnapshot = await readDocument('customers', customerId);
    const referrerId = String(referredSnapshot?.referredBy ?? '');
    if (!referrerId || !/^[A-Za-z0-9_-]{1,128}$/.test(referrerId)) return json({ awarded: false });
    const details = await transactDocuments<null | { referrerName: string; referredName: string; reward: number; card: { phone: string; branchId: string; name: string; referralCode: string; creditBalance: number; creditEarned: number; referralCount: number } }>(
      [`sales/${saleId}`, `customers/${customerId}`, `customers/${referrerId}`, 'settings/shop', `referrals/${saleId}`],
      (docs) => {
        const sale = docs.get(`sales/${saleId}`)?.data;
        const referred = docs.get(`customers/${customerId}`)?.data;
        const referrer = docs.get(`customers/${referrerId}`)?.data;
        const settings = docs.get('settings/shop')?.data;
        const referralPath = `referrals/${saleId}`;
        if (docs.get(referralPath)?.data) return { result: null, writes: [] };
        if (!sale || sale.customerId !== customerId || !referred || !referrer || !settings) return { result: null, writes: [] };
        if (String(referred.referredBy ?? '') !== referrerId) return { result: null, writes: [] };

        const branchId = String(sale.branchId ?? 'elobeid');
        const referredBranch = String(referred.branchId ?? 'elobeid');
        const referrerBranch = String(referrer.branchId ?? 'elobeid');
        if (branchId !== referredBranch || (actor.role !== 'owner' && actor.branchId !== branchId)) {
          throw new Error('branch authorization failed');
        }
        const reward = Number(settings.referralReward ?? 0);
        if (Number(referred.totalOrders ?? 0) !== 1 || reward <= 0 || !Number.isFinite(reward)) {
          return { result: null, writes: [] };
        }
        return {
          result: {
            referrerName: String(referrer.name ?? 'عميل'),
            referredName: String(referred.name ?? 'عميل'),
            reward,
            card: { phone: String(referrer.phone ?? ''), branchId: referrerBranch, name: String(referrer.name ?? 'عميل'), referralCode: String(referrer.referralCode ?? ''), creditBalance: Number(referrer.creditBalance ?? 0) + reward, creditEarned: Number(referrer.creditEarned ?? 0) + reward, referralCount: Number(referrer.referralCount ?? 0) + 1 },
            card: { phone: String(referrer.phone ?? ''), branchId: referrerBranch, name: String(referrer.name ?? 'عميل'), referralCode: String(referrer.referralCode ?? ''), creditBalance: Number(referrer.creditBalance ?? 0) + reward, creditEarned: Number(referrer.creditEarned ?? 0) + reward, referralCount: Number(referrer.referralCount ?? 0) + 1 },
          },
          writes: [
            {
              path: `customers/${referrerId}`,
              data: {
                creditBalance: Number(referrer.creditBalance ?? 0) + reward,
                creditEarned: Number(referrer.creditEarned ?? 0) + reward,
                referralCount: Number(referrer.referralCount ?? 0) + 1,
                lastReferralSaleId: saleId,
              },
              updateMask: ['creditBalance', 'creditEarned', 'referralCount', 'lastReferralSaleId'],
            },
            {
              path: referralPath,
              createOnly: true,
              data: {
                referrerId, referrerName: String(referrer.name ?? 'عميل'),
                referrerBranchId: referrerBranch, referredId: customerId,
                referredName: String(referred.name ?? 'عميل'), referredBranchId: referredBranch,
                saleId, reward, createdAt: new Date(),
              },
            },
          ],
        };
      },
    );
    return json({ awarded: Boolean(details), details });
  } catch (error) {
    if (error instanceof Error && error.message.includes('branch authorization')) {
      return json({ error: 'لا تملك صلاحية اعتماد إحالة هذا الفرع.' }, 403);
    }
    console.error('referrals: operation failed', error);
    return json({ error: 'تعذّر إكمال عملية الإحالة. حاول مرة أخرى.' }, 500);
  }
}
