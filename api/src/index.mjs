// Cloudflare Workers: public exhibition reads and protected management writes.
import { managementRoutes, makeWriter, requireWriteToken, ITEM_ID } from './management.mjs';
const SCHEMA = 1;
const MAX_DOCS = 5000;
const TOPIC = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const encoder = new TextEncoder();

export class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
export function reply(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}
function invalid() { throw new ApiError(502, 'INVALID_UPSTREAM_DATA'); }
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function b64url(bytes) {
  let s = '';
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
const encode = value => b64url(encoder.encode(JSON.stringify(value)));
// Log only fixed labels, HTTP status and allowlisted Google error codes.
const OAUTH_CODES = new Set(['invalid_grant','invalid_client','invalid_request','unauthorized_client','unsupported_grant_type','invalid_scope','access_denied','temporarily_unavailable','server_error']);
const FIRESTORE_CODES = new Set(['ALREADY_EXISTS','PERMISSION_DENIED','UNAUTHENTICATED','NOT_FOUND','INVALID_ARGUMENT','FAILED_PRECONDITION','RESOURCE_EXHAUSTED','UNAVAILABLE','DEADLINE_EXCEEDED','INTERNAL','UNKNOWN','ABORTED','OUT_OF_RANGE','UNIMPLEMENTED','CANCELLED']);
const GOOGLE_REASONS = new Set(['SERVICE_DISABLED','IAM_PERMISSION_DENIED','ACCESS_TOKEN_SCOPE_INSUFFICIENT','RATE_LIMIT_EXCEEDED','BILLING_DISABLED','CONSUMER_INVALID']);
export function upstreamLog(data) {
  console.warn(JSON.stringify({ event: 'UPSTREAM_FAILURE', ...data }));
}
export function firestoreErrorInfo(body) {
  const status = body?.error?.status;
  const details = body?.error?.details;
  const reason = Array.isArray(details) ? details.find(d => GOOGLE_REASONS.has(d?.reason))?.reason : undefined;
  return { code: FIRESTORE_CODES.has(status) ? status : 'UNRECOGNIZED', ...(reason ? {reason} : {}) };
}
async function fetchJson(fetcher, url, options, allowed404 = false, stage = url === TOKEN_URL ? 'google_oauth' : 'firestore_read') {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  try {
    // Workers rejects redirect:"error". Manual mode prevents credentials from
    // being forwarded to redirected hosts; non-2xx responses fail below.
    const response = await fetcher(url, { ...options, signal: abort.signal, redirect: 'manual' });
    if (allowed404 && response.status === 404) return null;
    if (!response.ok) {
      let code = 'UNRECOGNIZED', reason;
      try {
        const body = await response.json();
        if ((stage === 'google_oauth' || stage === 'writer_oauth') && OAUTH_CODES.has(body?.error)) code = body.error;
        if (stage === 'firestore_read') {
          if (FIRESTORE_CODES.has(body?.error?.status)) code = body.error.status;
          const details = body?.error?.details;
          if (Array.isArray(details)) {
            reason = details.find(d => GOOGLE_REASONS.has(d?.reason))?.reason;
          }
        }
      } catch { /* No upstream body or exception text is logged. */ }
      upstreamLog({ stage, httpStatus: response.status, code, ...(reason ? { reason } : {}) });
      throw new ApiError(502, 'UPSTREAM_UNAVAILABLE');
    }
    try { return await response.json(); }
    catch { upstreamLog({ stage, httpStatus: response.status, code: 'INVALID_JSON' }); throw new ApiError(502, 'UPSTREAM_UNAVAILABLE'); }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    upstreamLog({ stage, code: abort.signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR' });
    throw new ApiError(502, 'UPSTREAM_UNAVAILABLE');
  } finally { clearTimeout(timer); }
}
export async function googleAccessToken(env, fetcher = fetch, now = Date.now(), stage = 'google_oauth') {
  let account;
  try {
    account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON || '');
    if (account.type !== 'service_account' || typeof account.client_email !== 'string' ||
        typeof account.private_key !== 'string' || account.project_id !== env.FIREBASE_PROJECT_ID) throw Error();
  } catch { throw new ApiError(503, 'FIRESTORE_NOT_CONFIGURED'); }
  let jwt;
  try {
    const pem = account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
    const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const seconds = Math.floor(now / 1000);
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
      iss: account.client_email, scope: 'https://www.googleapis.com/auth/datastore',
      aud: TOKEN_URL, iat: seconds, exp: seconds + 3600,
    });
    jwt = input + '.' + b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input))));
  } catch { throw new ApiError(503, 'FIRESTORE_NOT_CONFIGURED'); }
  const result = await fetchJson(fetcher, TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  }, false, stage);
  if (typeof result?.access_token !== 'string' || !result.access_token) invalid();
  return result.access_token;
}
function docId(doc, collection) {
  const parts = typeof doc?.name === 'string' ? doc.name.split('/') : [];
  if (parts.length !== 7 || parts[4] !== 'documents' || parts[5] !== collection || !parts[6]) invalid();
  return parts[6];
}
function topicDoc(doc) {
  const topicId = docId(doc, 'topics'), name = doc.fields?.name?.stringValue;
  if (!TOPIC.test(topicId) || typeof name !== 'string' || !name.trim() || name.length > 60) invalid();
  return { topicId, name };
}
function itemDoc(doc, includeInactive = false) {
  const id = docId(doc, 'contentItems'), f = doc.fields || {};
  if (typeof f.isActive?.booleanValue !== 'boolean') invalid();
  if (!f.isActive.booleanValue && !includeInactive) return null;
  const topicId = f.topicId?.stringValue, text = f.text?.stringValue;
  const sizeLevel = Number(f.sizeLevel?.integerValue);
  const raw = f.baseWeight?.doubleValue ?? f.baseWeight?.integerValue;
  const baseWeight = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (typeof topicId !== 'string' || !TOPIC.test(topicId) || typeof text !== 'string' || !text.trim() || text.length > 120 ||
      ![1, 2, 3].includes(sizeLevel) || !Number.isFinite(baseWeight) || baseWeight < 0 || baseWeight > 1) invalid();
  return { topicId, id, text, sizeLevel, baseWeight, ...(includeInactive ? { isActive: f.isActive.booleanValue } : {}) };
}
const itemOutput = ({ id, text, sizeLevel, baseWeight }) => ({ id, text, sizeLevel, baseWeight });
const sortedItems = items => items.filter(Boolean).sort((a, b) => compare(a.id, b.id));
function assertUnique(values, key) {
  if (new Set(values.map(v => v[key])).size !== values.length) invalid();
}

export function makeFirestore(env, fetcher = fetch) {
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(env.FIREBASE_PROJECT_ID || '')) throw new ApiError(503, 'FIRESTORE_NOT_CONFIGURED');
  const root = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID + '/databases/(default)/documents';
  let tokenPromise;
  async function call(path, method = 'GET', body, allowed404 = false) {
    tokenPromise ||= googleAccessToken(env, fetcher);
    const token = await tokenPromise;
    return fetchJson(fetcher, root + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, allowed404);
  }
  async function query(collection, fields, filter) {
    const structuredQuery = {
      from: [{ collectionId: collection }],
      select: { fields: fields.map(fieldPath => ({ fieldPath })) },
      limit: MAX_DOCS + 1,
      ...(filter ? { where: { fieldFilter: filter } } : {}),
    };
    const rows = await call(':runQuery', 'POST', { structuredQuery });
    if (!Array.isArray(rows) || rows.some(row => row?.error || (!row?.document && !row?.readTime))) invalid();
    const docs = rows.flatMap(row => row.document ? [row.document] : []);
    if (docs.length > MAX_DOCS) throw new ApiError(503, 'DATA_LIMIT_EXCEEDED');
    return docs;
  }
  const eq = (fieldPath, value) => ({ field: { fieldPath }, op: 'EQUAL', value });
  const itemFields = ['topicId', 'text', 'sizeLevel', 'baseWeight', 'isActive'];
  return {
    async topics() {
      const topics = (await query('topics', ['name'])).map(topicDoc).sort((a,b) => compare(a.topicId,b.topicId));
      assertUnique(topics, 'topicId');
      return topics;
    },
    async topic(topicId) {
      const doc = await call('/topics/' + encodeURIComponent(topicId) + '?mask.fieldPaths=name', 'GET', undefined, true);
      if (!doc) return null;
      const topic = topicDoc(doc);
      if (topic.topicId !== topicId) invalid();
      return topic;
    },
    async item(id, includeInactive = false) {
      const doc = await call('/contentItems/' + encodeURIComponent(id), 'GET', undefined, true);
      if (!doc) return null;
      const result = itemDoc(doc, includeInactive);
      if (result && result.id !== id) invalid();
      return result;
    },
    async items(topicId, includeInactive = false) {
      // Single equality avoids requiring a new compound Firestore index.
      const filter = topicId ? eq('topicId', { stringValue: topicId }) : includeInactive ? undefined : eq('isActive', { booleanValue: true });
      const items = sortedItems((await query('contentItems', itemFields, filter)).map(doc => itemDoc(doc, includeInactive)));
      assertUnique(items, 'id');
      if (topicId && items.some(item => item.topicId !== topicId)) invalid();
      return items;
    },
  };
}

export function makeHandler({ store = makeFirestore, writer = makeWriter, clock = () => new Date().toISOString() } = {}) {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method !== 'GET') return await managementRoutes(request, env, writer);
      if (path === '/api/v1/health') return reply({ status: 'ok', schemaVersion: SCHEMA });
      const match = path.match(/^\/api\/v1\/topics\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
      const itemMatch = path.match(/^\/api\/v1\/content-items\/([^/]+)$/);
      const itemList = path === '/api/v1/content-items';
      if (itemMatch && (!ITEM_ID.test(itemMatch[1]) || itemMatch[1] === 'batch')) return reply({ error: 'NOT_FOUND' }, 404);
      if (!match && !itemMatch && !itemList && !['/api/v1/topics', '/api/v1/snapshot'].includes(path)) return reply({ error: 'NOT_FOUND' }, 404);
      let includeInactive = false;
      if (itemMatch || itemList) {
        for (const key of url.searchParams.keys()) if (!['includeInactive', ...(itemList ? ['topicId'] : [])].includes(key) || url.searchParams.getAll(key).length !== 1) return reply({error:'INVALID_QUERY'},400);
        const flag = url.searchParams.get('includeInactive');
        if (flag !== null && !['true','false'].includes(flag)) return reply({error:'INVALID_QUERY'},400);
        includeInactive = flag === 'true';
        if (includeInactive) await requireWriteToken(request, env);
      }
      const db = store(env);
      if (itemList) {
        const topicId = url.searchParams.get('topicId');
        if (topicId !== null && !TOPIC.test(topicId)) return reply({error:'INVALID_QUERY'},400);
        if (topicId && !await db.topic(topicId)) return reply({error:'TOPIC_NOT_FOUND'},404);
        return reply({schemaVersion:SCHEMA,items:await db.items(topicId || undefined, includeInactive)});
      }
      if (itemMatch) {
        const item = await db.item(itemMatch[1], includeInactive);
        return item ? reply({schemaVersion:SCHEMA,item}) : reply({error:'CONTENT_NOT_FOUND'},404);
      }
      if (path === '/api/v1/topics') return reply({ schemaVersion: SCHEMA, topics: await db.topics() });
      if (match) {
        const topicId = match[1];
        if (!await db.topic(topicId)) return reply({ error: 'TOPIC_NOT_FOUND' }, 404);
        const items = sortedItems(await db.items(topicId)).map(itemOutput);
        return reply({ schemaVersion: SCHEMA, topicId, generatedAt: clock(), items });
      }
      const [topics, items] = await Promise.all([db.topics(), db.items()]);
      const groups = new Map(topics.map(t => [t.topicId, []]));
      for (const item of sortedItems(items)) {
        if (!groups.has(item.topicId)) invalid();
        groups.get(item.topicId).push(itemOutput(item));
      }
      return reply({ schemaVersion: SCHEMA, generatedAt: clock(), topics: topics.map(t => ({ ...t, items: groups.get(t.topicId) })) });
    } catch (err) {
      if (err instanceof ApiError) return reply({ error: err.code }, err.status);
      // Never disclose credentials, request headers, or upstream response bodies.
      return reply({ error: 'INTERNAL_ERROR' }, 500);
    }
  };
}
export default { fetch: makeHandler() };
