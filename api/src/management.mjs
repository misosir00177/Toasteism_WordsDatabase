// Only the management routes can obtain the separate write credential.
import { ApiError, reply, googleAccessToken, upstreamLog, firestoreErrorInfo } from './index.mjs';
const TOPIC = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_BATCH = 200, MAX_BODY = 65536;
const CONTENT_FIELDS = ['topicId','text','sizeLevel','baseWeight','isActive'];
const encoder = new TextEncoder();
const fail = (status, code) => { throw new ApiError(status, code); };
const bad = () => fail(400,'INVALID_BODY');
const own = (o,k) => Object.hasOwn(o,k);
function shape(obj, allowed, required = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      !Object.keys(obj).every(k => allowed.includes(k)) || !required.every(k => own(obj,k))) bad();
  return obj;
}
function id(value, topic = false) {
  if (typeof value !== 'string' || !(topic ? TOPIC : ITEM_ID).test(value) ||
      value.length > 128 || (!topic && value === 'batch')) bad();
  return value;
}
function text(value,max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) bad();
  return value.trim();
}
function changes(obj, create = false) {
  shape(obj, CONTENT_FIELDS, create ? CONTENT_FIELDS : []);
  if (!Object.keys(obj).length) bad();
  const out = {};
  for (const [key,value] of Object.entries(obj)) {
    switch(key) {
      case 'topicId': out[key]=id(value,true); break;
      case 'text': out[key]=text(value,120); break;
      case 'sizeLevel': if (!Number.isInteger(value)||value<1||value>3) bad(); out[key]=value; break;
      case 'baseWeight': if (typeof value!=='number'||!Number.isFinite(value)||value<0||value>1) bad(); out[key]=value; break;
      case 'isActive': if(typeof value!=='boolean') bad(); out[key]=value; break;
    }
  }
  return out;
}
function creation(body) {
  shape(body,['id',...CONTENT_FIELDS],CONTENT_FIELDS);
  const {id: supplied,...data}=body;
  return {id: own(body,'id') ? id(supplied) : crypto.randomUUID(), fields:changes(data,true)};
}
function patch(body) { return changes(body); }
function batch(body, create) {
  shape(body,['items'],['items']);
  if (!Array.isArray(body.items) || !body.items.length || body.items.length>MAX_BATCH) bad();
  const list=body.items.map(item=> {
    if(create) return creation(item);
    shape(item,['id','changes'],['id','changes']);
    return {id:id(item.id),fields:patch(item.changes)};
  });
  if(new Set(list.map(i=>i.id)).size!==list.length) bad();
  return list;
}
async function jsonBody(req) {
  if (!(req.headers.get('content-type')||'').split(';')[0].trim().toLowerCase().startsWith('application/json') ||
      (req.headers.get('content-type')||'').split(';')[0].trim().toLowerCase() !== 'application/json') fail(415,'JSON_REQUIRED');
  if(Number(req.headers.get('content-length'))>MAX_BODY) fail(413,'BODY_TOO_LARGE');
  if(!req.body) bad();
  const reader=req.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  let size=0, str='';
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.byteLength;
      if(size>MAX_BODY){await reader.cancel();fail(413,'BODY_TOO_LARGE');}
      str+=decoder.decode(value,{stream:true});
    }
    str+=decoder.decode();
    return JSON.parse(str);
  } catch(e) { if(e instanceof ApiError) throw e; bad(); }
  finally { reader.releaseLock(); }
}
export async function requireWriteToken(req,env) {
  const secret=env.API_WRITE_TOKEN;
  if(typeof secret!=='string'||secret.length<32||secret.length>256||!/^[!-~]+$/.test(secret)) fail(503,'WRITE_NOT_CONFIGURED');
  const value=req.headers.get('Authorization')||'';
  if(!value.startsWith('Bearer ')||value.length>1024) fail(401,'UNAUTHORIZED');
  const hashes=await Promise.all([value.slice(7),secret].map(v=>crypto.subtle.digest('SHA-256',encoder.encode(v))));
  let mismatch=0;
  const a=new Uint8Array(hashes[0]), b=new Uint8Array(hashes[1]);
  for(let i=0;i<a.length;i++) mismatch|=a[i]^b[i];
  if(mismatch) fail(401,'UNAUTHORIZED');
}
function fsValue(v) {
  if(typeof v==='boolean') return {booleanValue:v};
  if(typeof v==='string') return {stringValue:v};
  return Number.isInteger(v)?{integerValue:String(v)}:{doubleValue:v};
}
export function makeWriter(env, fetcher=fetch) {
  if(!/^[a-z][a-z0-9-]{4,29}$/.test(env.FIREBASE_PROJECT_ID||'')||
      !env.GOOGLE_WRITE_SERVICE_ACCOUNT_JSON) fail(503,'WRITE_NOT_CONFIGURED');
  // Reject accidentally reusing the public reader identity.
  try {
    const read=JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON||'{}'), write=JSON.parse(env.GOOGLE_WRITE_SERVICE_ACCOUNT_JSON);
    if(read.client_email===write.client_email || !write.client_email) throw Error();
  } catch { fail(503,'WRITE_NOT_CONFIGURED'); }
  const resource='projects/'+env.FIREBASE_PROJECT_ID+'/databases/(default)/documents';
  const root='https://firestore.googleapis.com/v1/'+resource;
  let token;
  async function call(path,method='GET',body) {
    token ||= googleAccessToken({...env,GOOGLE_SERVICE_ACCOUNT_JSON:env.GOOGLE_WRITE_SERVICE_ACCOUNT_JSON},fetcher,Date.now(),'writer_oauth');
    const access=await token;
    const stage = path === ':commit' ? 'firestore_commit' : 'writer_topic_check';
    const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),8000);
    try {
      const r=await fetcher(root+path,{method,headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
          ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:ctrl.signal,redirect:'manual'});
      if(!r.ok){
        let info={code:'UNRECOGNIZED'};try{info=firestoreErrorInfo(await r.json());}catch{}
        const status=info.code;
        upstreamLog({stage,httpStatus:r.status,...info});
        if(r.status===404 || status==='NOT_FOUND') fail(404,'DOCUMENT_NOT_FOUND');
        if(r.status===409 || ['ALREADY_EXISTS','FAILED_PRECONDITION','ABORTED'].includes(status)) fail(409,'WRITE_CONFLICT');
        fail(502,'UPSTREAM_UNAVAILABLE');
      }
      try { return await r.json(); }
      catch { upstreamLog({stage,httpStatus:r.status,code:'INVALID_JSON'});fail(502,'UPSTREAM_UNAVAILABLE'); }
    } catch(e) {if(e instanceof ApiError) throw e;upstreamLog({stage,code:ctrl.signal.aborted?'TIMEOUT':'NETWORK_ERROR'});fail(502,'UPSTREAM_UNAVAILABLE');}
    finally{clearTimeout(timer);}
  }
  async function checkTopics(list) {
    const ids=[...new Set(list.flatMap(x=>x.fields?.topicId?[x.fields.topicId]:[]))];
    // Existing website and API prohibit topic deletion. Out-of-band deletions must also be prohibited.
    for(const topic of ids) {
      try{await call('/topics/'+encodeURIComponent(topic)+'?mask.fieldPaths=name');}
      catch(e){if(e instanceof ApiError && e.status===404) fail(404,'TOPIC_NOT_FOUND');throw e;}
    }
  }
  function write(collection,id,fields,create) {
    const output={update:{name:resource+'/'+collection+'/'+id,fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,fsValue(v)]))},
      currentDocument:{exists:!create},
      updateTransforms:[...(create?[{fieldPath:'createdAt',setToServerValue:'REQUEST_TIME'}]:[]),{fieldPath:'updatedAt',setToServerValue:'REQUEST_TIME'}]};
    if(!create) output.updateMask={fieldPaths:Object.keys(fields)};
    return output;
  }
  async function commit(writes) {
    const result=await call(':commit','POST',{writes});
    if(!Array.isArray(result?.writeResults)||result.writeResults.length!==writes.length||typeof result.commitTime!=='string') fail(502,'INVALID_UPSTREAM_DATA');
    return result.commitTime;
  }
  return {
    async createTopic(topicId,name){return commit([write('topics',topicId,{name},true)]);},
    async patchTopic(topicId,name){return commit([write('topics',topicId,{name},false)]);},
    async createItems(list){await checkTopics(list);return commit(list.map(x=>write('contentItems',x.id,x.fields,true)));},
    async patchItems(list){await checkTopics(list);return commit(list.map(x=>write('contentItems',x.id,x.fields,false)));},
    async deleteItem(itemId){return commit([{delete:resource+'/contentItems/'+itemId,currentDocument:{exists:true}}]);},
  };
}
export async function managementRoutes(req,env,writer) {
  const url=new URL(req.url),path=url.pathname,method=req.method;
  const topic=path.match(/^\/api\/v1\/topics\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  const item=path.match(/^\/api\/v1\/content-items\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/);
  const isBatch=path==='/api/v1/content-items/batch';
  const collection=path==='/api/v1/content-items';
  const topics=path==='/api/v1/topics';
  const allowed=topics?'GET, POST':topic?'GET, PATCH':isBatch?'POST, PATCH':collection?'GET, POST':item?'GET, PATCH, DELETE':'GET';
  const reject=()=>reply({error:'METHOD_NOT_ALLOWED'},405,{Allow:allowed});
  if(!allowed.split(', ').includes(method)) return reject();
  if(method==='GET') return reject();
  if(url.search) fail(400,'INVALID_QUERY');
  await requireWriteToken(req,env);
  if(method==='DELETE') {
    if(env.ENABLE_CONTENT_DELETE!=='true') return reply({error:'DELETE_DISABLED'},403);
    const commitTime=await writer(env).deleteItem(id(item[1]));
    return reply({success:true,id:item[1],commitTime});
  }
  const body=await jsonBody(req);
  if(topics) {
    shape(body,['topicId','name'],['topicId','name']);
    const topicId=id(body.topicId,true),name=text(body.name,60);
    const commitTime=await writer(env).createTopic(topicId,name);
    return reply({success:true,topicId,commitTime},201,{Location:'/api/v1/topics/'+topicId});
  }
  if(topic) {
    shape(body,['name'],['name']);
    const topicId=id(topic[1],true),name=text(body.name,60);
    const commitTime=await writer(env).patchTopic(topicId,name);
    return reply({success:true,topicId,commitTime});
  }
  const creating=method==='POST';
  const list=isBatch?batch(body,creating):[creating?creation(body):{id:id(item[1]),fields:patch(body)}];
  const db=writer(env), commitTime=await (creating?db.createItems(list):db.patchItems(list));
  return isBatch?reply({success:true,ids:list.map(x=>x.id),count:list.length,commitTime},creating?201:200):
    reply({success:true,id:list[0].id,commitTime},creating?201:200,creating?{Location:'/api/v1/content-items/'+list[0].id}:{});
}
