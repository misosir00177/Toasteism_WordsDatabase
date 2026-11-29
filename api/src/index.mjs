// Cloudflare Workers: authenticated, read-only TouchDesigner API.
const SCHEMA = 1;
const MAX_DOCS = 5000;
const TOPIC = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const encoder = new TextEncoder();

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function reply(body, status = 200, extra = {}) {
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
async function authorized(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) throw new ApiError(503, 'API_NOT_CONFIGURED');
  const supplied = request.headers.get('Authorization') || '';
  if (!supplied.startsWith('Bearer ') || supplied.length > 2048) return false;
  const [a, b] = await Promise.all([supplied.slice(7), secret].map(s => crypto.subtle.digest('SHA-256', encoder.encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}
async function fetchJson(fetcher, url, options, allowed404 = false) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  try {
    const response = await fetcher(url, { ...options, signal: abort.signal, redirect: 'error' });
    if (allowed404 && response.status === 404) return null;
    if (!response.ok) throw new ApiError(502, 'UPSTREAM_UNAVAILABLE');
    return await response.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, 'UPSTREAM_UNAVAILABLE');
  } finally { clearTimeout(timer); }
}
export async function googleAccessToken(env, fetcher = fetch, now = Date.now()) {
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
  });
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
function itemDoc(doc) {
  const id = docId(doc, 'contentItems'), f = doc.fields || {};
  if (typeof f.isActive?.booleanValue !== 'boolean') invalid();
  if (!f.isActive.booleanValue) return null;
  const topicId = f.topicId?.stringValue, text = f.text?.stringValue;
  const sizeLevel = Number(f.sizeLevel?.integerValue);
  const raw = f.baseWeight?.doubleValue ?? f.baseWeight?.integerValue;
  const baseWeight = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (typeof topicId !== 'string' || !TOPIC.test(topicId) || typeof text !== 'string' || !text.trim() || text.length > 120 ||
      ![1, 2, 3].includes(sizeLevel) || !Number.isFinite(baseWeight) || baseWeight < 0 || baseWeight > 1) invalid();
  return { topicId, id, text, sizeLevel, baseWeight };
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
    async items(topicId) {
      // Single equality avoids requiring a new compound Firestore index.
      const filter = topicId ? eq('topicId', { stringValue: topicId }) : eq('isActive', { booleanValue: true });
      const items = sortedItems((await query('contentItems', itemFields, filter)).map(itemDoc));
      assertUnique(items, 'id');
      if (topicId && items.some(item => item.topicId !== topicId)) invalid();
      return items;
    },
  };
}

export function makeHandler({ store = makeFirestore, clock = () => new Date().toISOString() } = {}) {
  return async function handle(request, env) {
    try {
      if (request.method !== 'GET') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET' });
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/health') return reply({ status: 'ok', schemaVersion: SCHEMA });
      const match = path.match(/^\/api\/v1\/topics\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
      if (!match && !['/api/v1/topics', '/api/v1/snapshot'].includes(path)) return reply({ error: 'NOT_FOUND' }, 404);
      if (!await authorized(request, env.TD_API_TOKEN)) return reply({ error: 'UNAUTHORIZED' }, 401, { 'WWW-Authenticate': 'Bearer' });
      const db = store(env);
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
