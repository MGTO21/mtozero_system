import { adminConfigured, queryAdminDocuments, readDocument, transactDocuments } from '@/lib/social/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

type Actor = { uid: string; name: string; role: string; branchId: string | null };

async function authenticate(req: Request): Promise<Actor | null> {
  const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  if (!token || !apiKey || !adminConfigured()) return null;

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }), cache: 'no-store' },
  );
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
    const matches = await queryAdminDocuments('customers', 'referralCode', 'EQUAL', code, 2);
    if (matches.length > 1) return json({ error: 'كود الإحالة مكرر. لا يمكن اعتماد الإحالة حتى تتم مراجعة الكود.' }, 409);
    const match = matches[0];
    if (!match) return json({ customer: null });
    const customer = match.data;
    return json({ customer: {
      id: match.id,
      branchId: String(customer.branchId ?? 'elobeid'),
      name: String(customer.name ?? 'عميل'),
      referralCode: String(customer.referralCode ?? ''),
    } });
  }

  if (body.action !== 'award') return json({ error: 'نوع العملية غير معروف.' }, 400);
  const customerId = String(body.customerId ?? '');
  const saleId = String(body.saleId ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(customerId) || !/^[A-Za-z0-9_-]{1,128}$/.test(saleId)) {
    return json({ error: 'بيانات الإحالة غير صحيحة.' }, 400);
  }

  try {
    const result = await transactDocuments<null | { referrerName: string; referredName: string; reward: number }>(
      [
        `sales/${saleId}`,
        `customers/${customerId}`,
        `settings/shop`,
        `referrals/${saleId}`,
      ],
      (docs) => {
        const sale = docs.get(`sales/${saleId}`)?.data;
        const referred = docs.get(`customers/${customerId}`)?.data;
        const settings = docs.get('settings/shop')?.data;
        const prior = docs.get(`referrals/${saleId}`)?.data;
        if (prior) return { result: null, writes: [] };
        if (!sale || !referred || sale.customerId !== customerId) return { result: null, writes: [] };

        const branchId = String(sale.branchId ?? 'elobeid');
        const referredBranch = String(referred.branchId ?? 'elobeid');
        if (branchId !== referredBranch || (actor.role !== 'owner' && actor.branchId !== branchId)) {
          throw new Error('branch authorization failed');
        }
        if (Number(referred.totalOrders ?? 0) !== 1 || typeof referred.referredBy !== 'string' || !referred.referredBy) {
          return { result: null, writes: [] };
        }
        const referrerPath = `customers/${referred.referredBy}`;
        // The referrer is read in a second transaction-safe step below; no client
        // supplied referrer id, reward or branch is trusted.
        return { result: { referrerPath, referred, sale, settings }, writes: [] };
      },
    );

    if (!result) return json({ awarded: false });
    // Read the referrer id only from the authoritative referred-customer record.
    const referred = await readDocument('customers', String((result as unknown as { referred: Record<string, unknown> }).referred.referredBy));
    if (!referred) return json({ awarded: false });

    const details = await transactDocuments<null | { referrerName: string; referredName: string; reward: number }>(
      [
        `sales/${saleId}`,
        `customers/${customerId}`,
        `customers/${String((result as unknown as { referred: Record<string, unknown> }).referred.referredBy)}`,
        'settings/shop',
        `referrals/${saleId}`,
      ],
      (docs) => {
        const sale = docs.get(`sales/${saleId}`)?.data;
        const referredCustomer = docs.get(`customers/${customerId}`)?.data;
        const referrerId = String(referredCustomer?.referredBy ?? '');
        const referrer = docs.get(`customers/${referrerId}`)?.data;
        const settings = docs.get('settings/shop')?.data;
        const referralPath = `referrals/${saleId}`;
        if (docs.get(referralPath)?.data) return { result: null, writes: [] };
        if (!sale || sale.customerId !== customerId || !referredCustomer || !referrer || !settings) return { result: null, writes: [] };

        const branchId = String(sale.branchId ?? 'elobeid');
        const referrerBranch = String(referrer.branchId ?? 'elobeid');
        const referredBranch = String(referredCustomer.branchId ?? 'elobeid');
        const reward = Number(settings.referralReward ?? 0);
        if (branchId !== referredBranch || (actor.role !== 'owner' && actor.branchId !== branchId)) throw new Error('branch authorization failed');
        if (Number(referredCustomer.totalOrders ?? 0) !== 1 || !referredCustomer.referredBy || reward <= 0 || !Number.isFinite(reward)) {
          return { result: null, writes: [] };
        }
        const now = new Date();
        return {
          result: {
            referrerName: String(referrer.name ?? 'عميل'),
            referredName: String(referredCustomer.name ?? 'عميل'),
            reward,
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
                referrerId,
                referrerName: String(referrer.name ?? 'عميل'),
                referrerBranchId: referrerBranch,
                referredId: customerId,
                referredName: String(referredCustomer.name ?? 'عميل'),
                referredBranchId: referredBranch,
                saleId,
                reward,
                createdAt: now,
              },
            },
          ],
        };
      },
    );
    return json({ awarded: Boolean(details), details });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('branch authorization')) return json({ error: 'لا تملك صلاحية اعتماد إحالة هذا الفرع.' }, 403);
    console.error('referrals: operation failed', error);
    return json({ error: 'تعذّر إكمال عملية الإحالة. حاول مرة أخرى.' }, 500);
  }
}
