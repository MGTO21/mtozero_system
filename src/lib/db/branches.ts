'use client';

import { collection, doc, orderBy, query, serverTimestamp, writeBatch } from 'firebase/firestore';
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
  const batch = writeBatch(db());
  for (const branch of INITIAL_BRANCHES) {
    batch.set(
      doc(db(), COL.branches, branch.id),
      {
        ...branch,
        isActive: true,
        createdAt: serverTimestamp(),
        createdBy: actor.uid,
      },
      { merge: true },
    );
  }
  await batch.commit();
}
