import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler, makeFirestore, googleAccessToken } from '../src/index.mjs';
import { generateKeyPairSync, verify } from 'node:crypto';
const env = {};
const items = [
  { topicId:'ai-menu', id:'b', text:'測試乙', sizeLevel:2, baseWeight:0.5 },
  { topicId:'ai-menu', id:'a', text:'測試甲', sizeLevel:3, baseWeight:0.8 },
];
const topics = [{topicId:'ai-menu',name:'AI 菜單'},{topicId:'empty',name:'空議題'}];
const store = () => ({topics:async()=>topics, topic:async id=>topics.find(t=>t.topicId===id), items:async id=>items.filter(i=>!id||i.topicId===id)});
const handler = makeHandler({store,clock:()=> '2026-10-26T12:00:00.000Z'});
const request = (path, method = 'GET') => new Request('https://example.invalid'+path,{method});
test('health works without secrets; not a Firestore health check', async()=>{
  const r=await handler(request('/api/v1/health'),{});
  assert.equal(r.status,200); assert.equal((await r.json()).status,'ok');
});
test('public read endpoints require no token; unsupported methods rejected',async()=>{
  for (const path of ['/api/v1/topics','/api/v1/topics/ai-menu','/api/v1/snapshot']) {
    const req=request(path);
    assert.equal(req.headers.get('Authorization'),null);
    assert.equal((await handler(req,env)).status,200);
    assert.equal((await handler(request(path,'PUT'),env)).status,405);
  }
  assert.equal((await handler(request('/api/v1/topics','POST'),env)).status,503);
  assert.equal((await handler(request('/api/v1/topics/ai-menu','DELETE'),env)).status,405);
  assert.equal((await handler(request('/api/v1/admins'),env)).status,404);
  assert.equal((await handler(request('/api/v1/contentItems'),env)).status,404);
  // Public client access does not remove the private upstream credential requirement.
  const r=await makeHandler()(request('/api/v1/topics'),{});
  assert.equal(r.status,503);
  assert.deepEqual(await r.json(),{error:'FIRESTORE_NOT_CONFIGURED'});
});
test('topic list and legacy export contract',async()=>{
  assert.deepEqual(await (await handler(request('/api/v1/topics'),env)).json(),{schemaVersion:1,topics});
  const r=await handler(request('/api/v1/topics/ai-menu'),env);
  assert.equal(r.headers.get('cache-control'),'no-store');
  assert.deepEqual(await r.json(),{schemaVersion:1,topicId:'ai-menu',generatedAt:'2026-10-26T12:00:00.000Z',items:[items[1],items[0]].map(({topicId,...rest})=>rest)});
  assert.equal((await handler(request('/api/v1/topics/missing'),env)).status,404);
});
test('snapshot includes empty topics and only export fields',async()=>{
  const body=await (await handler(request('/api/v1/snapshot'),env)).json();
  assert.equal(body.schemaVersion,1); assert.deepEqual(body.topics[1].items,[]);
  assert.deepEqual(Object.keys(body.topics[0].items[0]).sort(),['baseWeight','id','sizeLevel','text']);
});
test('orphan or upstream failure never returns success',async()=>{
  const orphan=makeHandler({store:()=>({...store(),items:async()=>[{...items[0],topicId:'missing'}]})});
  assert.equal((await orphan(request('/api/v1/snapshot'),env)).status,502);
  const failure=makeHandler({store:()=>({topics:async()=>{throw Error('private data')}})});
  const r=await failure(request('/api/v1/topics'),env);
  assert.equal(r.status,500); assert.deepEqual(await r.json(),{error:'INTERNAL_ERROR'});
});
const {privateKey, publicKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const googleEnv={FIREBASE_PROJECT_ID:'toasteism-test',GOOGLE_SERVICE_ACCOUNT_JSON:JSON.stringify({
  type:'service_account',project_id:'toasteism-test',client_email:'fixture@example.invalid',
  private_key:privateKey.export({type:'pkcs8',format:'pem'})
})};
const json = (obj,status=200)=>new Response(JSON.stringify(obj),{status});
test('OAuth assertion signed with temporary test key and datastore scope',async()=>{
  const mock=async(url,opts)=>{
    assert.equal(url,'https://oauth2.googleapis.com/token');
    const [h,p,s]=opts.body.get('assertion').split('.');
    assert.equal(JSON.parse(Buffer.from(h,'base64url')).alg,'RS256');
    const claims=JSON.parse(Buffer.from(p,'base64url'));
    assert.equal(claims.scope,'https://www.googleapis.com/auth/datastore');
    assert.equal(claims.aud,url); assert.equal(claims.exp-claims.iat,3600);
    assert.ok(verify('RSA-SHA256',Buffer.from(h+'.'+p),publicKey,Buffer.from(s,'base64url')));
    return json({access_token:'mock-access'});
  };
  assert.equal(await googleAccessToken(googleEnv,mock), 'mock-access');
});
test('Firestore adapter queries only named collections, filters inactive, strips fields',async()=>{
  let oauth=0;
  const doc=(id,active)=>({name:'projects/toasteism-test/databases/(default)/documents/contentItems/'+id,fields:{
    topicId:{stringValue:'ai-menu'}, text:{stringValue:'中文'},sizeLevel:{integerValue:'2'},baseWeight:{doubleValue:0.5},isActive:{booleanValue:active},private:{stringValue:'never export'}
  }});
  const mock=async(url,opts)=>{
    if(url.includes('oauth2.googleapis.com')) {oauth++;return json({access_token:'mock-access'});}
    assert.equal(opts.headers.Authorization,'Bearer mock-access');
    assert.ok(url.endsWith(':runQuery'));
    const q=JSON.parse(opts.body).structuredQuery;
    if(q.from[0].collectionId==='topics') return json([{document:{name:'projects/toasteism-test/databases/(default)/documents/topics/ai-menu',fields:{name:{stringValue:'AI'}}}}]);
    assert.equal(q.from[0].collectionId,'contentItems');
    assert.equal(q.where.fieldFilter.field.fieldPath,'topicId');
    return json([{document:doc('a',true)},{document:doc('b',false)},{readTime:'2026-10-26T12:00:00Z'}]);
  };
  const db=makeFirestore(googleEnv,mock);
  assert.deepEqual(await db.topics(),[{topicId:'ai-menu',name:'AI'}]);
  assert.deepEqual(await db.items('ai-menu'),[{topicId:'ai-menu',id:'a',text:'中文',sizeLevel:2,baseWeight:0.5}]);
  assert.equal(oauth,1);
});

test('upstream diagnostics distinguish OAuth and Firestore without leaking response or credentials',async(t)=>{
  const logs=[];
  t.mock.method(console,'warn',msg=>logs.push(JSON.parse(msg)));
  const oauthFail=async()=>json({error:'invalid_grant',error_description:'DO_NOT_LOG_PRIVATE'},400);
  await assert.rejects(googleAccessToken(googleEnv,oauthFail),{code:'UPSTREAM_UNAVAILABLE'});
  const db=makeFirestore(googleEnv,async(url)=>{
    if(url.includes('oauth2.googleapis.com'))return json({access_token:'DO_NOT_LOG_TOKEN'});
    return json({error:{status:'PERMISSION_DENIED',message:'DO_NOT_LOG_PRIVATE',details:[{reason:'SERVICE_DISABLED',metadata:{secret:'DO_NOT_LOG_PRIVATE'}}]}},403);
  });
  await assert.rejects(db.topics(),{code:'UPSTREAM_UNAVAILABLE'});
  const network=makeFirestore(googleEnv,async()=>{throw Error('DO_NOT_LOG_PRIVATE');});
  await assert.rejects(network.topics(),{code:'UPSTREAM_UNAVAILABLE'});
  assert.deepEqual(logs,[
    {event:'UPSTREAM_FAILURE',stage:'google_oauth',httpStatus:400,code:'invalid_grant'},
    {event:'UPSTREAM_FAILURE',stage:'firestore_read',httpStatus:403,code:'PERMISSION_DENIED',reason:'SERVICE_DISABLED'},
    {event:'UPSTREAM_FAILURE',stage:'google_oauth',code:'NETWORK_ERROR'}
  ]);
  assert.ok(!JSON.stringify(logs).includes('DO_NOT_LOG'));
});

test('Worker-compatible manual redirect mode rejects redirects for OAuth and Firestore',async(t)=>{
  t.mock.method(console,'warn',()=>{});
  let calls=0;
  const redirect=()=>new Response(null,{status:302,headers:{Location:'https://unexpected.invalid/'}});
  await assert.rejects(googleAccessToken(googleEnv,async(url,opts)=>{
    calls++;assert.equal(url,'https://oauth2.googleapis.com/token');assert.equal(opts.redirect,'manual');return redirect();
  }),{code:'UPSTREAM_UNAVAILABLE'});
  assert.equal(calls,1);
  const db=makeFirestore(googleEnv,async(url,opts)=>{
    calls++;assert.equal(opts.redirect,'manual');
    if(url.includes('oauth2.googleapis.com'))return json({access_token:'mock-access'});
    assert.ok(url.endsWith(':runQuery'));return redirect();
  });
  await assert.rejects(db.topics(),{code:'UPSTREAM_UNAVAILABLE'});
  assert.equal(calls,3);
});
