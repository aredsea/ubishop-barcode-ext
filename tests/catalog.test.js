const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const C = require('../src/catalog-core');
const img = 'data:image/jpeg;base64,YWJj';
test('상품 검색은 목록 GET 경로와 허용된 필터만 만든다', () => {
  const u = new URL(C.searchUrl({ page: 2, query: '반지', filters: { action: 'delete', sKey: 'secret', seq: '9', searchBrand: 'F' } }));
  assert.equal(u.pathname, C.PATH); assert.equal(u.searchParams.get('searchWord2'), '반지');
  assert.equal(u.searchParams.get('pageSize'), '100'); assert.equal(u.searchParams.get('reqPage'), '2');
  for (const name of ['action','sKey','seq']) assert.equal(u.searchParams.has(name), false);
  assert.equal(u.searchParams.get('syear'), '2000');
});
test('상품 사진은 catalog 아래의 이미지 파일로만 제한한다', () => {
  assert.ok(C.imageUrl('/upload/catalog/00032/8000/thumnail/s_7680.JPG'));
  for (const value of ['https://evil.test/a.jpg', '/master/item/delete.do', '/upload/catalog/x.do', 'http://ubdstore.ubshop.biz:9999/upload/catalog/a.jpg', 'javascript:alert(1)', 'http://a:b@ubdstore.ubshop.biz/upload/catalog/a.jpg']) assert.equal(C.imageUrl(value), null, value);
});
test('64개 후보는 모음 사진 한 장으로 보내고 출력 토큰도 제한한다', () => {
  const candidates = Array.from({length:64},(_,i)=>({seq:String(i+1),name:'매입처 비밀',price:999}));
  const body = C.visionBody(img,candidates,null,img);
  assert.equal(body.messages[0].content.filter(c=>c.type==='image').length,2);
  assert.equal(body.max_tokens,700); assert.ok(!JSON.stringify(body).includes('매입처 비밀'));
  assert.throws(()=>C.visionBody(img,[...candidates,{seq:'65'}],null,img));
  assert.throws(()=>C.visionBody(img,candidates));
  assert.throws(()=>C.imageSource('https://evil.test/key'));
});
test('AI가 만들어 낸 ID·중복·범위 밖 점수는 화면에 쓰지 않는다', () => {
  const response = { stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({matches:[{seq:'1',score:80,reason:'유사'},{seq:'1',score:99},{seq:'999',score:100},{seq:'2',score:101},{seq:'3',score:'90'},{seq:'4',score:39}]})}] };
  assert.deepEqual(C.parseMatches(response,[1,2,3,4].map(seq=>({seq}))),[{seq:'1',score:80,reason:'유사'}]);
  assert.throws(()=>C.parseMatches({...response,stop_reason:'max_tokens'},[{seq:'1'}]));
  assert.throws(()=>C.parseMatches({stop_reason:'end_turn',content:[{type:'text',text:'not JSON'}]},[]));
});
function harness() {
  const local = {ubCatalogEnabled:true,ubCatalogAccount:'account',ubClaudeKey:'test-key'}, session = {}, listeners = {}, network = [];
  const store = data => ({get:async k=>Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>[key,data[key]])),set:async p=>Object.assign(data,p)});
  const sandbox = { console, URL, TextEncoder, Uint8Array, AbortController, setTimeout, clearTimeout, crypto:webcrypto, btoa, ubCatalog:C,
    chrome:{runtime:{id:'ext-id',getManifest:()=>({version:'4.6.4'}),onMessage:{addListener:fn=>listeners.internal=fn},onMessageExternal:{addListener:fn=>listeners.external=fn}},storage:{local:store(local),session:store(session)}},
    ubAccount:async()=>({userid:'account',loginName:'등록계정'}),ubGetFlow:async()=>({phase:'done',active:false,accountId:'account'}),ubAutoSerialize:fn=>fn(),
    fetch:async(url,opts)=>{ network.push({url,opts}); return {ok:true,json:async()=>({stop_reason:'end_turn',content:[{type:'text',text:'{"matches":[{"seq":"1","score":90,"reason":"형태 유사"}]}'}]})}; }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/catalog-bg.js'),'utf8'),sandbox);
  function send(msg,sender,external=false) { return new Promise(resolve=>listeners[external?'external':'internal']({source:'ub-catalog',...msg},sender,resolve)); }
  const sender={id:'ext-id',url:'chrome-extension://ext-id/pages/catalog.html',frameId:3,tab:{id:3,url:'http://ubdstore.ubshop.biz/master/item/masterItemList.do'}};
  return {local,session,listeners,network,send,sender,sandbox};
}
test('다른 출처·아틀리에 demo·하위 프레임에서 외부 조회를 허용하지 않는다', async () => {
  const h=harness();
  for (const url of ['https://evil.test/ubishop/','https://d102-atelier.vercel.app/demo/','https://d102-atelier.vercel.app/ubishop/evil']) {
    const r=await h.send({action:'status'},{url,frameId:0,tab:{id:1}},true); assert.equal(r.ok,false);
  }
  const r=await h.send({action:'status'},{url:'https://d102-atelier.vercel.app/ubishop/',frameId:7,tab:{id:1}},true); assert.equal(r.ok,false);
  assert.equal(h.network.length,0);
});
test('고정 API만 호출하고 같은 사진 묶음은 재사용하며 키를 반환하지 않는다', async () => {
  const h=harness(), req={action:'vision',image:img,candidates:[{seq:'1'}],sheet:img};
  const a=await h.send(req,h.sender), b=await h.send(req,h.sender);
  assert.equal(a.ok,true); assert.equal(b.cached,true); assert.equal(h.network.length,1);
  assert.equal(h.network[0].url,'https://sshwwwavcbgyiyojngav.supabase.co/functions/v1/ubishop-vision');
  assert.ok(!JSON.stringify(a).includes('test-key')); assert.ok(!JSON.stringify(b).includes('test-key'));
});
test('개인 API 키 없이 내부 이미지 검색을 사용하고 키·모델 입력을 전송하지 않는다',async()=>{
  const h=harness();delete h.local.ubClaudeKey;
  const r=await h.send({action:'vision',image:img,candidates:[{seq:'1',data:img}],model:'wrong'},h.sender);
  assert.equal(r.ok,true);assert.equal(h.network.length,1);
  assert.deepEqual(Object.keys(h.network[0].opts.headers),['Content-Type']);
  const body=JSON.parse(h.network[0].opts.body);assert.equal(body.model,undefined);assert.equal(body.max_tokens,undefined);
});

test('매출 경로만 외부 주문 조회를 허용하고 demo·다른 페이지는 차단한다',async()=>{
 const h=harness();
 const yes=await h.send({action:'status'},{url:'https://d102-atelier.vercel.app/#/sales?q=1',frameId:0,tab:{id:10}},true);assert.equal(yes.ok,true);
 for(const url of ['https://d102-atelier.vercel.app/demo/#/sales','https://d102-atelier.vercel.app/#/settings','https://evil.test/#/sales']){
   const r=await h.send({action:'status'},{url,frameId:0,tab:{id:10}},true);assert.equal(r.ok,false);
 }
});

test('상품 목록 조회 시 쓰기 잠금이 있으면 GET도 보내지 않는다',async()=>{
  const h=harness(); h.sandbox.ubAutoWriterLockRead=async()=>({lock:{owner:'writer'},expired:false});
  const r=await h.send({action:'search'},h.sender);
  assert.equal(r.ok,false); assert.match(r.error,/등록·수정/); assert.equal(h.network.length,0);
});
function connectionHarness() {
  const h=harness(); let switched=0;
  h.sandbox.ubGetFlow=async()=>null;
  h.sandbox.ubAutoWriterLockRead=async()=>({lock:null,expired:true});
  h.sandbox.fsmNormName=v=>String(v||'').trim().toLowerCase();
  h.sandbox.UB_PROBE=()=>{};
  h.sandbox.ubExec=async()=>({ok:true,value:{hasLogout:false,loginName:'',ambiguous:false}});
  h.sandbox.startSwitch=async()=>{switched++;return{ok:true,flowId:'test-flow'}};
  h.sandbox.chrome.tabs={create:async()=>({id:99,url:'about:blank'}),update:async()=>({status:'complete'}),query:async()=>[],onUpdated:{addListener(){},removeListener(){}}};
  h.external={url:'https://d102-atelier.vercel.app/ubishop/',frameId:0,tab:{id:10}};
  return Object.assign(h,{switched:()=>switched});
}
test('혼수114 비로그인 상태여도 다른 유비샵 작업 탭이 있으면 자동 전환하지 않는다',async()=>{
  const h=connectionHarness(); h.sandbox.chrome.tabs.query=async()=>[{id:7,url:'http://ubdstore.ubshop.biz/order/item/orderItemWriteForm.do'}];
  const r=await h.send({action:'connect'},h.external,true);
  assert.equal(r.ok,false); assert.match(r.error,/탭/); assert.equal(h.switched(),0);
});
test('연결 중 중단 뒤 늦게 화면이 로드돼도 자동 로그인하지 않는다',async()=>{
  const h=connectionHarness(); let release, entered;
  const reached=new Promise(r=>entered=r);
  h.sandbox.chrome.tabs.update=()=>{entered();return new Promise(r=>release=r)};
  const connection=h.send({action:'connect'},h.external,true);
  await reached; const stopped=await h.send({action:'cancel'},h.external,true); assert.equal(stopped.ok,true);
  release({status:'complete'}); const r=await connection;
  assert.equal(r.ok,false); assert.equal(h.switched(),0);
});
test('연결 응답 후 진행 중인 로그인도 소유 화면에서 중단할 수 있다',async()=>{
  const h=connectionHarness(); let flow=null,cancelled=0;
  h.sandbox.ubGetFlow=async()=>flow;
  h.sandbox.startSwitch=async()=>{flow={active:true,phase:'start',flowId:'test-flow'};return{ok:true,flowId:'test-flow'}};
  h.sandbox.ubCancelSwitch=async()=>{cancelled++;flow.active=false;return{ok:true}};
  const r=await h.send({action:'connect'},h.external,true); assert.equal(r.pending,true);
  await h.send({action:'cancel'},h.external,true); assert.equal(cancelled,1); assert.equal(flow.active,false);
});
test('iframe도 실제 상위 탭이 아틀리에 전용 경로 또는 기초상품관리여야 한다',async()=>{
  const h=harness();
  for(const url of ['https://evil.test/ubishop/','https://d102-atelier.vercel.app/demo/','https://d102-atelier.vercel.app/']){
    const r=await h.send({action:'status'},{...h.sender,tab:{id:3,url}});assert.equal(r.ok,false);
  }
  const r=await h.send({action:'status'},{...h.sender,tab:{id:3,url:'https://d102-atelier.vercel.app/ubishop/'}});assert.equal(r.ok,true);
});
test('로그인 흐름 저장 도중 취소되면 오케스트레이터도 탐침을 시작하지 않는다',async()=>{
  const bg=fs.readFileSync(require.resolve('../src/background.js'),'utf8');
  const code=bg.slice(bg.indexOf('async function startSwitch('),bg.indexOf('async function ubCancelSwitch('));
  let cancelled=false,steps=0,terminals=0;
  const s={ubAccount:async()=>({userid:'a'}),ubLog(){},ubFlowId:()=> 'f',ubSetFlow:async()=>{cancelled=true},ubTerminal:async()=>{terminals++},ubShowSwitchOverlay:async()=>{},ubArmWatchdog(){},ubStep(){steps++}};
  vm.runInNewContext('let _ubActiveFlowId;'+code+';globalThis.start=startSwitch;',s);
  const r=await s.start({tabId:1,accountId:'a'},()=>cancelled);
  assert.equal(r.ok,false);assert.equal(steps,0);assert.equal(terminals,1);
});
