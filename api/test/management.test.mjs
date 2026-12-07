import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeHandler } from '../src/index.mjs';
import { makeWriter } from '../src/management.mjs';

const token='unit-test-only-not-a-real-secret-123456';
const env={API_WRITE_TOKEN:token};
const item={topicId:'ai-menu',text:'測試資料',sizeLevel:2,baseWeight:0.5,isActive:true};
const stamp='2026-11-29T12:00:00Z';
const url='/api/v1/content-items';
const req=(path,method='GET',body,auth=token)=>new Request('https://example.invalid'+path,{
  method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})
});
function fixture(){
  const calls=[];
  const writer=()=>Object.fromEntries(['createTopic','patchTopic','createItems','patchItems','deleteItem'].map(name=>[name,async(...args)=>{calls.push({name,args});return stamp;}]));
  const active={id:'one',...item};
  const inactive={id:'two',...item,isActive:false};
  const store=()=>({topic:async id=>id==='ai-menu'?{topicId:id,name:'AI'}:null,
    items:async(id,all)=>[active,...(all?[inactive]:[])].map(({isActive,...rest})=>all?{...rest,isActive}:rest),
    item:async(id,all)=>{const found=[active,...(all?[inactive]:[])].find(i=>i.id===id);if(!found)return null;const {isActive,...rest}=found;return all?found:rest;}});
  return {calls,handle:makeHandler({writer,store})};
}
test('writes fail closed and never call the writer without the correct token',async()=>{
  const {handle,calls}=fixture();
  for(const auth of [null,'bad']){
    assert.equal((await handle(req(url,'POST',item,auth),env)).status,401);
    assert.equal((await handle(req(url+'/one','PATCH',{text:'new'},auth),env)).status,401);
  }
  assert.equal((await handle(req(url,'POST',item),{})).status,503);
  assert.equal(calls.length,0);
});
test('create/rename topic and create/patch content',async()=>{
  const {handle,calls}=fixture();
  let r=await handle(req('/api/v1/topics','POST',{topicId:'ai-menu',name:'AI 菜單'}),env);
  assert.equal(r.status,201); assert.equal(r.headers.get('Location'),'/api/v1/topics/ai-menu');
  assert.equal((await handle(req('/api/v1/topics/ai-menu','PATCH',{name:'改名'}),env)).status,200);
  r=await handle(req(url,'POST',item),env);
  assert.equal(r.status,201); const id=(await r.json()).id; assert.match(id,/^[0-9a-f-]{36}$/);
  r=await handle(req(url+'/'+id,'PATCH',{baseWeight:0,isActive:false}),env);
  assert.equal(r.status,200);
  assert.deepEqual(calls[3].args[0],[{id,fields:{baseWeight:0,isActive:false}}]);
});
test('reject malformed and forbidden fields before invoking writer',async()=>{
  const {handle,calls}=fixture();
  for(const body of [{...item,createdAt:stamp},{...item,sizeLevel:4},{...item,baseWeight:'0.5'},{...item,topicId:'../admins'},{...item,isActive:1},{...item,text:'   '},{...item,id:'batch'},{}]){
    assert.equal((await handle(req(url,'POST',body),env)).status,400);
  }
  for(const body of [{},{id:'x'},{updatedAt:stamp},{baseWeight:1.1},{topicId:'x/y'}]){
    assert.equal((await handle(req(url+'/one','PATCH',body),env)).status,400);
  }
  assert.equal((await handle(req(url+'/one','PATCH'),env)).status,415);
  assert.equal(calls.length,0);
});
test('batch validation and one writer invocation for the whole batch',async()=>{
  const {handle,calls}=fixture();
  const body={items:[{...item,id:'one'},{...item,id:'two'}]};
  let r=await handle(req(url+'/batch','POST',body),env);
  assert.equal(r.status,201);assert.deepEqual((await r.json()).ids,['one','two']);
  r=await handle(req(url+'/batch','PATCH',{items:[{id:'one',changes:{text:'new'}},{id:'two',changes:{isActive:false}}]}),env);
  assert.equal(r.status,200);
  assert.equal(calls.length,2);
  assert.equal(calls[1].args[0].length,2);
  for(const items of [[],[body.items[0],body.items[0]],Array(201).fill(item),[body.items[0],{...item,sizeLevel:0}]]){
    assert.equal((await handle(req(url+'/batch','POST',{items}),env)).status,400);
  }
  assert.equal(calls.length,2);
});
test('public reads omit inactive; privileged query uses token; route safety',async()=>{
  const {handle,calls}=fixture();
  let r=await handle(req(url,'GET',undefined,null),{});
  assert.equal(r.status,200);assert.equal((await r.json()).items.length,1);
  assert.equal((await handle(req(url+'/two','GET',undefined,null),env)).status,404);
  assert.equal((await handle(req(url+'?includeInactive=true','GET',undefined,null),env)).status,401);
  r=await handle(req(url+'?includeInactive=true'),env);assert.equal((await r.json()).items[1].isActive,false);
  r=await handle(req(url+'/two?includeInactive=true'),env);assert.equal((await r.json()).item.isActive,false);
  assert.equal((await handle(req(url+'?topicId=bad%2Fid'),env)).status,400);
  assert.equal((await handle(req(url+'/batch'),env)).status,404);
  assert.equal((await handle(req('/api/v1/admins','POST',item),env)).status,405);
  assert.equal((await handle(req('/api/v1/topics/ai-menu','DELETE'),env)).status,405);
  assert.equal(calls.length,0);
});
test('content hard delete disabled by default and protected even when enabled',async()=>{
  const {handle,calls}=fixture();
  assert.equal((await handle(req(url+'/one','DELETE'),env)).status,403);
  assert.equal((await handle(req(url+'/one','DELETE',undefined,null),{...env,ENABLE_CONTENT_DELETE:'true'})).status,401);
  assert.equal((await handle(req(url+'/one','DELETE'),{...env,ENABLE_CONTENT_DELETE:'true'})).status,200);
  assert.deepEqual(calls,[{name:'deleteItem',args:['one']}]);
});
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const account={type:'service_account',project_id:'toasteism-test',client_email:'writer@example.invalid',private_key:privateKey.export({type:'pkcs8',format:'pem'})};
const fsEnv={FIREBASE_PROJECT_ID:'toasteism-test',GOOGLE_WRITE_SERVICE_ACCOUNT_JSON:JSON.stringify(account),GOOGLE_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'reader@example.invalid'})};
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status});
test('writer uses separate credentials, server timestamps, masks, existence preconditions and atomic commit',async()=>{
  const commits=[];let oauth=0,topicChecks=0;
  const fetcher=async(url,opts)=>{
    assert.equal(opts.redirect,'manual');
    if(url==='https://oauth2.googleapis.com/token'){
      oauth++;
      const payload=JSON.parse(Buffer.from(opts.body.get('assertion').split('.')[1],'base64url'));
      assert.equal(payload.iss,account.client_email);return json({access_token:'fake'});
    }
    assert.equal(opts.headers.Authorization,'Bearer fake');
    if(url.includes('/topics/ai-menu?')){topicChecks++;return json({name:'topic'});}
    assert.ok(url.endsWith('/documents:commit'));
    const writes=JSON.parse(opts.body).writes;commits.push(writes);
    return json({writeResults:writes.map(()=>({})),commitTime:stamp});
  };
  const db=makeWriter(fsEnv,fetcher);
  await db.createItems([{id:'one',fields:item},{id:'two',fields:item}]);
  await db.patchItems([{id:'one',fields:{baseWeight:0.25,isActive:false}}]);
  await db.createTopic('new','新議題');await db.patchTopic('new','改名');await db.deleteItem('one');
  assert.equal(oauth,1);assert.equal(topicChecks,1);
  assert.equal(commits[0].length,2);assert.deepEqual(commits[0][0].currentDocument,{exists:false});
  assert.deepEqual(commits[0][0].updateTransforms.map(t=>t.fieldPath),['createdAt','updatedAt']);
  assert.deepEqual(commits[1][0].updateMask.fieldPaths,['baseWeight','isActive']);
  assert.deepEqual(commits[1][0].currentDocument,{exists:true});
  assert.deepEqual(commits[1][0].updateTransforms,[{fieldPath:'updatedAt',setToServerValue:'REQUEST_TIME'}]);
  assert.equal(commits[4][0].delete,'projects/toasteism-test/databases/(default)/documents/contentItems/one');
  assert.throws(()=>makeWriter({...fsEnv,GOOGLE_SERVICE_ACCOUNT_JSON:JSON.stringify(account)},fetcher),{code:'WRITE_NOT_CONFIGURED'});
});
test('missing topic prevents batch commit; upstream conflicts never report success',async()=>{
  let committed=false;
  const db=makeWriter(fsEnv,async(url,opts)=>{
    if(url.includes('oauth2.googleapis.com'))return json({access_token:'fake'});
    if(url.includes('/topics/'))return json({error:{status:'NOT_FOUND'}},404);
    committed=true;return json({error:{status:'ALREADY_EXISTS'}},409);
  });
  await assert.rejects(db.createItems([{id:'one',fields:item}]),{code:'TOPIC_NOT_FOUND'});
  assert.equal(committed,false);
  await assert.rejects(db.createTopic('duplicate','test'),{code:'WRITE_CONFLICT'});
});

test('writer rejects a redirect without forwarding credentials',async()=>{
  let calls=0;
  const db=makeWriter(fsEnv,async(url,opts)=>{
    calls++;assert.equal(opts.redirect,'manual');
    if(url==='https://oauth2.googleapis.com/token')return json({access_token:'mock-access'});
    assert.ok(url.endsWith(':commit'));
    return new Response(null,{status:302,headers:{Location:'https://unexpected.invalid/'}});
  });
  await assert.rejects(db.createTopic('new','test'),{code:'UPSTREAM_UNAVAILABLE'});
  assert.equal(calls,2);
});

test('writer diagnostics distinguish OAuth, topic check and commit without leaking raw bodies',async(t)=>{
  const logs=[];t.mock.method(console,'warn',msg=>logs.push(JSON.parse(msg)));
  const oauth=makeWriter(fsEnv,async()=>json({error:'invalid_grant',error_description:'PRIVATE'},400));
  await assert.rejects(oauth.createTopic('new','test'),{code:'UPSTREAM_UNAVAILABLE'});
  const check=makeWriter(fsEnv,async(url)=>{
    if(url.includes('oauth2.googleapis.com'))return json({access_token:'PRIVATE'});
    return json({error:{status:'PERMISSION_DENIED',message:'PRIVATE',details:[{reason:'IAM_PERMISSION_DENIED',metadata:{token:'PRIVATE'}}]}},403);
  });
  await assert.rejects(check.createItems([{id:'one',fields:item}]),{code:'UPSTREAM_UNAVAILABLE'});
  const commit=makeWriter(fsEnv,async(url)=>{
    if(url.includes('oauth2.googleapis.com'))return json({access_token:'PRIVATE'});
    if(url.includes('/topics/'))return json({name:'topic'});
    return json({error:{status:'INVALID_ARGUMENT',message:'PRIVATE'}},400);
  });
  await assert.rejects(commit.createItems([{id:'one',fields:item}]),{code:'UPSTREAM_UNAVAILABLE'});
  assert.deepEqual(logs,[
    {event:'UPSTREAM_FAILURE',stage:'writer_oauth',httpStatus:400,code:'invalid_grant'},
    {event:'UPSTREAM_FAILURE',stage:'writer_topic_check',httpStatus:403,code:'PERMISSION_DENIED',reason:'IAM_PERMISSION_DENIED'},
    {event:'UPSTREAM_FAILURE',stage:'firestore_commit',httpStatus:400,code:'INVALID_ARGUMENT'}
  ]);
  assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
});
