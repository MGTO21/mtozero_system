'use client';

import { collection, doc, orderBy, query, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import type { Branch, BranchId } from '@/lib/types';
import { AppError, COL } from './collections';

const INITIAL_BRANCHES: Array<Pick<Branch, 'id' | 'name' | 'city'>> = [
  { id: 'elobeid', name: 'فرع الأبيض', city: 'الأبيض' },
  { id: 'omdurman', name: 'فرع أم درمان', city: 'أم درمان' },
];

export function mapBranch(id: string, raw: Record<string, unknown>): Branch {
  return {
    id: id as BranchId,
    name: String(raw.name ?? ''),
    city: String(raw.city ?? ''),
    isActive: raw.isActive !== false,
    createdAt: (raw.createdAt as Branch['createdAt']) ?? null,
    createdBy: String(raw.createdBy ?? ''),
    managerUid: (raw.managerUid as string) || null,
  };
}

export function useBranches() {
  return useLiveQuery<Branch>(
    () => query(collection(db(), COL.branches), orderBy('name')),
    [],
    mapBranch,
  );
}

/**
 * Creates the two agreed branch records without overwriting existing settings.
 * Run manually from an owner-only setup action; this does not migrate any data.
 */
export async function initializeBranches(actor: { uid: string }): Promise<void> {
  if (!actor.uid) throw new AppError('تعذّر التحقق من حساب المستخدم.');
  const firestore = db();
  await runTransaction(firestore, async (tx) => {
    const refs = INITIAL_BRANCHES.map((branch) => doc(firestore, COL.branches, branch.id));
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    snapshots.forEach((snapshot, index) => {
      if (snapshot.exists()) return;
      const branch = INITIAL_BRANCHES[index]!;
      tx.set(refs[index]!, {
        ...branch,
        isActive: true,
        createdAt: serverTimestamp(),
        createdBy: actor.uid,
      });
    });
  });
}


/** Only an employee assigned to this branch may be designated as its manager. */
export async function setBranchManager(
  actor: { uid: string; role: string },
  branchId: BranchId,
  managerUid: string | null,
): Promise<void> {
  if (actor.role !== 'owner' || !actor.uid) throw new AppError('تعيين مدير الفرع متاح للمالك فقط.');
  const firestore = db();
  const branchRef = doc(firestore, COL.branches, branchId);
  await runTransaction(firestore, async (tx) => {
    const branchSnap = await tx.get(branchRef);
    if (!branchSnap.exists()) throw new AppError('الفرع غير موجود.');
    if (managerUid) {
      const userSnap = await tx.get(doc(firestore, COL.users, managerUid));
      if (!userSnap.exists()) throw new AppError('حساب الموظف غير موجود.');
      const user = userSnap.data();
      if (user.role !== 'employee' || (user.branchId ?? 'elobeid') !== branchId || user.isActive === false) {
        throw new AppError('مدير الفرع يجب أن يكون موظفاً نشطاً تابعاً لنفس الفرع.');
      }
    }
    tx.update(branchRef, { managerUid: managerUid || null });
  });
}
