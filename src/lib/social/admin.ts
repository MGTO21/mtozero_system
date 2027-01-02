import { createSign } from 'node:crypto';
import type { SocialKind, SocialPost } from './pick';

/**
 * Privileged Firestore access for the social feed, over REST with a service
 * account. Server routes only — never import this from a client component.
 *
 * socialPosts is closed to every browser by firestore.rules; this is the only
 * writer. The token is signed here with node:crypto rather than pulling in
 * firebase-admin: one collection, two calls, no reason for the extra cold start.
 *
 * FIREBASE_SERVICE_ACCOUNT holds the service-account JSON downloaded from the
 * Firebase console (Project settings → Service accounts → Generate new private key).
 */

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id: string;
}

function serviceAccount(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ServiceAccount;
    if (!parsed.client_email || !parsed.private_key || !parsed.project_id) return null;
    // Pasted into a single-line env field, the key's newlines often arrive escaped.
    return { ...parsed, private_key: parsed.private_key.replace(/\\n/g, '\n') };
  } catch {
    return null;
  }
}

export function adminConfigured(): boolean {
  return serviceAccount() !== null;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

const base64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');

async function accessToken(account: ServiceAccount): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - 60_000 > Date.now()) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${base64url(signer.sign(account.private_key))}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
  const json = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
  return json.access_token;
}

async function authed(path: string, init: RequestInit): Promise<Response> {
  const account = serviceAccount();
  if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  // The local emulator accepts 'owner' as an admin token; production never sets the host.
  const token = emulator ? 'owner' : await accessToken(account);
  const origin = emulator ? `http://${emulator}` : 'https://firestore.googleapis.com';
  const url = `${origin}/v1/projects/${account.project_id}/databases/(default)/documents${path}`;
  return fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    cache: 'no-store',
  });
}

type Fields = Record<string, { stringValue?: string; integerValue?: string; timestampValue?: string }>;

const KINDS = new Set<SocialKind>(['new', 'last', 'spotlight']);

function toPost(fields: Fields): SocialPost | null {
  const kind = fields.kind?.stringValue as SocialKind | undefined;
  const postedAtMs = Date.parse(fields.postedAt?.timestampValue ?? '');
  if (!fields.productId?.stringValue || !kind || !KINDS.has(kind) || !Number.isFinite(postedAtMs)) return null;
  return {
    productId: fields.productId.stringValue,
    kind,
    fbPostId: fields.fbPostId?.stringValue ?? '',
    templateId: fields.templateId?.stringValue ?? '',
    questionIndex: Number(fields.questionIndex?.integerValue ?? -1),
    hashtagIndex: Number(fields.hashtagIndex?.integerValue ?? -1),
    family: fields.family?.stringValue ?? '',
    branchId: fields.branchId?.stringValue ?? 'elobeid',
    postedAtMs,
  };
}

/** Posts since a moment, newest first. */
export async function recentPosts(sinceMs: number): Promise<SocialPost[]> {
  const res = await authed(':runQuery', {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'socialPosts' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'postedAt' },
            op: 'GREATER_THAN_OR_EQUAL',
            value: { timestampValue: new Date(sinceMs).toISOString() },
          },
        },
        orderBy: [{ field: { fieldPath: 'postedAt' }, direction: 'DESCENDING' }],
        limit: 200,
      },
    }),
  });
  if (!res.ok) throw new Error(`socialPosts query failed: ${res.status}`);
  const rows = (await res.json()) as { document?: { fields?: Fields } }[];
  return rows.flatMap((r) => {
    const post = r.document ? toPost(r.document.fields ?? {}) : null;
    return post ? [post] : [];
  });
}

type Encoded =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { arrayValue: { values: Encoded[] } }
  | { mapValue: { fields: Record<string, Encoded> } };

/** Plain JS → Firestore REST value. A Date becomes a timestamp. */
function encode(value: unknown): Encoded {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  return { mapValue: { fields: encodeFields(value as Record<string, unknown>) } };
}

function encodeFields(data: Record<string, unknown>): Record<string, Encoded> {
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, encode(v)]));
}

/**
 * Creates collection/{id}, or reports that it already exists. The caller picks
 * the id, so a retried request lands on the same document instead of a copy.
 */
export async function createDocument(collection: string, id: string, data: Record<string, unknown>): Promise<'created' | 'exists'> {
  const res = await authed(`/${collection}?documentId=${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
  if (res.status === 409) return 'exists';
  if (!res.ok) throw new Error(`${collection} create failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return 'created';
}


type FirestoreValue = {
  stringValue?: string; integerValue?: string; doubleValue?: number; booleanValue?: boolean;
  timestampValue?: string; nullValue?: null; arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
};

function decodeValue(value: FirestoreValue): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue?.values ?? []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue?.fields ?? {});
  return null;
}

function decodeFields(fields: Record<string, FirestoreValue>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

/** Reads the authoritative stored document after an idempotent create collision. */
export async function readDocument(collection: string, id: string): Promise<Record<string, unknown> | null> {
  const res = await authed(`/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`, { method: 'GET' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${collection} read failed: ${res.status}`);
  const document = (await res.json()) as { fields?: Record<string, FirestoreValue> };
  return decodeFields(document.fields ?? {});
}

/** Records a post that went out. Returns the new document id. */
export async function recordPost(post: Omit<SocialPost, 'postedAtMs'>): Promise<string> {
  const res = await authed('/socialPosts', {
    method: 'POST',
    body: JSON.stringify({
      fields: {
        productId: { stringValue: post.productId },
        kind: { stringValue: post.kind },
        fbPostId: { stringValue: post.fbPostId },
        templateId: { stringValue: post.templateId },
        questionIndex: { integerValue: String(post.questionIndex) },
        hashtagIndex: { integerValue: String(post.hashtagIndex) },
        family: { stringValue: post.family },
        branchId: { stringValue: post.branchId ?? 'elobeid' },
        postedAt: { timestampValue: new Date().toISOString() },
      },
    }),
  });
  if (!res.ok) throw new Error(`socialPosts write failed: ${res.status}`);
  const json = (await res.json()) as { name: string };
  return json.name.slice(json.name.lastIndexOf('/') + 1);
}


export interface TransactionDocument { path: string; data: Record<string, unknown> | null }
export interface TransactionWrite { path: string; data: Record<string, unknown>; createOnly?: boolean; updateMask?: string[] }
class Contention extends Error {}

/** Firestore aborts one of two transactions that touch the same document; run it again. */
export async function transactDocuments<T>(paths: string[], build: (docs: Map<string, TransactionDocument>) => { result: T; writes: TransactionWrite[] }): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runTransactionOnce(paths, build);
    } catch (err) {
      if (!(err instanceof Contention) || attempt >= 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 150 + Math.random() * 150));
    }
  }
}

async function runTransactionOnce<T>(paths: string[], build: (docs: Map<string, TransactionDocument>) => { result: T; writes: TransactionWrite[] }): Promise<T> {
  const account = serviceAccount();
  if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const base = `projects/${account.project_id}/databases/(default)/documents`;
  const begin = await authed(':beginTransaction', { method: 'POST', body: JSON.stringify({ options: { readWrite: {} } }) });
  if (!begin.ok) throw new Error(`Firestore transaction begin failed: ${begin.status}`);
  const { transaction } = await begin.json() as { transaction: string };
  let committed = false;
  try {
    const read = await authed(':batchGet', { method: 'POST', body: JSON.stringify({ documents: paths.map((path) => `${base}/${path}`), transaction }) });
    if (read.status === 409) throw new Contention('read aborted');
    if (!read.ok) throw new Error(`Firestore transaction read failed: ${read.status}`);
    const rows = await read.json() as Array<{ found?: { name: string; fields?: Record<string, FirestoreValue> } }>;
    const docs = new Map<string, TransactionDocument>();
    for (const path of paths) docs.set(path, { path, data: null });
    for (const row of rows) {
      if (!row.found) continue;
      const name = row.found.name;
      const path = name.slice(name.indexOf('/documents/') + '/documents/'.length);
      docs.set(path, { path, data: decodeFields(row.found.fields ?? {}) });
    }
    const built = build(docs);
    if (built.writes.length) {
      const writes = built.writes.map((w) => ({ update: { name: `${base}/${w.path}`, fields: encodeFields(w.data) }, ...(w.updateMask ? { updateMask: { fieldPaths: w.updateMask } } : {}), ...(w.createOnly ? { currentDocument: { exists: false } } : {}) }));
      const commit = await authed(':commit', { method: 'POST', body: JSON.stringify({ transaction, writes }) });
      if (commit.status === 409) throw new Contention('commit aborted');
      if (!commit.ok) throw new Error(`Firestore transaction commit failed: ${commit.status} ${(await commit.text()).slice(0, 180)}`);
      committed = true;
    }
    return built.result;
  } finally {
    // A refused order must not keep the product locked until the server times it out.
    if (!committed) await authed(':rollback', { method: 'POST', body: JSON.stringify({ transaction }) }).catch(() => undefined);
  }
}
export async function queryAdminDocuments(collection: string, field: string, op: 'LESS_THAN_OR_EQUAL' | 'EQUAL', value: string | number | boolean, limit = 100): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const encoded = typeof value === 'number' ? { integerValue: String(value) }
    : typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value };
  const res = await authed(':runQuery', { method: 'POST', body: JSON.stringify({ structuredQuery: { from: [{ collectionId: collection }], where: { fieldFilter: { field: { fieldPath: field }, op, value: encoded } }, limit } }) });
  if (!res.ok) throw new Error(`${collection} query failed: ${res.status}`);
  const rows = await res.json() as Array<{ document?: { name: string; fields?: Record<string, FirestoreValue> } }>;
  return rows.flatMap((row) => row.document ? [{ id: row.document.name.slice(row.document.name.lastIndexOf('/') + 1), data: decodeFields(row.document.fields ?? {}) }] : []);
}
