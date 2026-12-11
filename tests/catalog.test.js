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
    chrome:{runtime:{id:'ext-id',getManifest:()=>({version:'4.6.7'}),onMessage:{addListener:fn=>listeners.internal=fn},onMessageExternal:{addListener:fn=>listeners.external=fn}},storage:{local:store(local),session:store(session)}},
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

test('다른 메뉴로 들어와 매출로 옮겨도 허용하고, 매출을 떠나거나 demo 로 열린 문서는 막는다',async()=>{
  // Chrome 의 sender.url 은 문서가 처음 열린 주소에 머문다. 현재 화면은 sender.tab.url 로 본다(크로미움 실측).
  const h=harness(), ask=(url,tab)=>h.send({action:'status'},{url,frameId:0,tab:{id:1,url:tab}},true), A='https://d102-atelier.vercel.app';
  for(const first of ['/','/#/home','/index.html#/home']) assert.equal((await ask(A+first,A+'/#/sales')).ok,true,first);
  assert.equal((await ask(A+'/#/home',A+'/#/sales?month=12')).ok,true);
  for(const [url,tab] of [[A+'/#/sales',A+'/#/home'],[A+'/demo/#/sales',A+'/#/sales'],[A+'/#/sales',A+'/demo/#/sales'],[A+'/#/sales','https://evil.test/#/sales'],['https://evil.test/#/sales',A+'/#/sales'],[A+'/#/home',A+'/#/salesx']])
    assert.equal((await ask(url,tab)).ok,false,url+' → '+tab);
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
//  유비샵은 상품 사진에 Content-Type 을 보내지 않는다(2026-12-11 라이브). 파일 앞부분으로 형식을 가린다.
test('사진 형식은 응답 헤더가 아니라 파일 내용으로 가린다',async()=>{
  const h=connectionHarness(), sender={url:'http://ubdstore.ubshop.biz/master/item/masterItemList.do',frameId:0,tab:{id:10}};
  h.sandbox.btoa=btoa; const url='http://ubdstore.ubshop.biz/upload/catalog/1/s_1.JPG';
  h.sandbox.chrome.runtime.id=h.sandbox.chrome.runtime.id||'x';
  const ask=async(bytes,type)=>{ h.sandbox.fetch=async()=>({ok:true,url,headers:{get:()=>type},arrayBuffer:async()=>new Uint8Array(bytes).buffer}); return h.send({action:'image',url},h.sales,true); };
  h.sales=h.external; erp(h,{user:'등록계정'}); h.sandbox.ubAccount=async()=>({userid:'account',loginName:'등록계정'});
  h.sandbox.chrome.tabs.get=async()=>({id:99,url:'http://ubdstore.ubshop.biz/main.do'});
  assert.equal((await h.send({action:'connect'},h.external,true)).ready,true);
  const webp=[0x52,0x49,0x46,0x46,0,0,0,0,0x57,0x45,0x42,0x50];
  for(const [bytes,mime] of [[[0xff,0xd8,0xff,0xe0],'jpeg'],[[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a],'png'],[[0x47,0x49,0x46,0x38,0x39,0x61],'gif'],[webp,'webp']])
    for(const type of [null,'application/octet-stream']){ const r=await ask(bytes,type); assert.equal(r.ok,true,mime+' '+r.error); assert.ok(r.data.startsWith('data:image/'+mime+';base64,')); }
  for(const type of [null,'image/jpeg']){ const r=await ask([...Buffer.from('<html>로그인')],type); assert.equal(r.ok,false); assert.match(r.error,/사진 형식/); }
});
test('연결을 준비하는 동안 예전 로그인 기록을 이번 결과로 읽지 않는다',async()=>{
  for(const phase of ['failed','done']){
    const h=connectionHarness(); erp(h,{user:''}); h.sandbox.ubGetFlow=async()=>({flowId:'old',active:false,phase});
    h.sandbox.ubAccount=async()=>({userid:'account',loginName:'등록계정'});
    let mid; h.sandbox.ubExec=async()=>{ mid=await h.send({action:'status'},h.external,true); return {ok:true,value:{ambiguous:false,hasLogout:false,loginName:''}}; };
    await h.send({action:'connect'},h.external,true);
    assert.equal(mid.ready,false,phase); assert.equal(mid.error,null,phase);
  }
});
test('혼수114 비로그인 상태여도 다른 유비샵 작업 탭이 있으면 자동 전환하지 않는다',async()=>{
  const h=connectionHarness(); h.sandbox.chrome.tabs.query=async()=>[{id:7,url:'http://ubdstore.ubshop.biz/order/item/orderItemWriteForm.do'}];
  const r=await h.send({action:'connect'},h.external,true);
  assert.equal(r.ok,false); assert.match(r.error,/탭/); assert.equal(h.switched(),0);
});
//  전산 화면의 계정 이름이 기준이다(라이브 /main.do 구조).
const home=name=>'<td><span class="style1"><span class="style2">'+name+'</span> <span class="style4">님은</span></span></td>';
function erp(h,state) {
  h.sandbox.ubErp={decodeErpHtml:b=>b};
  h.sandbox.fetch=async url=>{ h.network.push({url}); const name=state.user;
    if(name==='error')throw new Error('net');
    return {ok:true,url:name===''?'https://www.honsu114.com/mall/main.ubs':'http://ubdstore.ubshop.biz/board/list.do',headers:{get:()=>''},arrayBuffer:async()=>name===null?'<html>점검</html>':home(name)}; };
}
for(const [name,user,probe,loginName,expect] of [
  ['전산 세션 없음·비로그인은 로그인 진행','',{hasLogout:false,loginName:''},'등록계정','switch'],
  ['전산 세션 없음·혼수114 도 비로그인이면 표시 이름을 모르는 계정도 로그인 진행','',{hasLogout:false,loginName:''},'','switch'],
  ['전산 세션 없음·혼수114 에 누가 로그인했는지 대조할 수 없으면 안내하고 막음','',{hasLogout:true,loginName:'남의계정'},'',/처음 연결/],
  ['전산 세션 없음·다른 계정 혼수114 로그인은 막음','',{hasLogout:true,loginName:'남의계정'},'등록계정',/다른 유비샵 계정/],
  ['같은 계정 전산 세션은 로그인 없이 재사용(혼수114 만료여도)','등록계정',{hasLogout:false,loginName:''},'등록계정','reuse'],
  ['다른 계정 전산 세션은 혼수114 가 같은 계정이어도 막음','남의계정',{hasLogout:true,loginName:'등록계정'},'등록계정',/다른 유비샵 계정/],
  ['표시 이름을 모르는 계정·전산 작업 중이면 안내하고 막음','등록계정',{hasLogout:true,loginName:'등록계정'},'',/처음 연결/],
  ['전산 화면에서 계정을 못 읽으면 막음',null,{hasLogout:false,loginName:''},'등록계정',/탭/],
  ['전산을 확인하지 못하면 막음','error',{hasLogout:false,loginName:''},'등록계정',/탭/]
]) test('다른 유비샵 탭이 있을 때: '+name,async()=>{
  const h=connectionHarness(); erp(h,{user}); h.sandbox.chrome.tabs.query=async()=>[{id:7,url:'https://www.honsu114.com/mall/main.ubs'}];
  h.sandbox.ubExec=async()=>({ok:true,value:{ambiguous:false,...probe}}); h.sandbox.ubAccount=async()=>({userid:'account',loginName});
  const r=await h.send({action:'connect'},h.external,true);
  if(expect==='switch')assert.equal(h.switched(),1);
  else if(expect==='reuse'){assert.equal(r.ready,true);assert.equal(h.switched(),0);}
  else {assert.equal(r.ok,false);assert.match(r.error,expect);assert.equal(h.switched(),0);}
});
for(const kind of ['flow','lock']) test('확인하는 사이 다른 로그인·등록 작업이 시작되면 덮어쓰지 않는다: '+kind,async()=>{
  const h=connectionHarness(); erp(h,{user:''}); h.sandbox.chrome.tabs.query=async()=>[];
  h.sandbox.ubAccount=async()=>({userid:'account',loginName:'등록계정'});
  h.sandbox.ubExec=async()=>{ if(kind==='flow')h.sandbox.ubGetFlow=async()=>({flowId:'other',active:true,phase:'start'});
    else h.sandbox.ubAutoWriterLockRead=async()=>({lock:{},expired:false});
    return {ok:true,value:{ambiguous:false,hasLogout:false,loginName:''}}; };
  const r=await h.send({action:'connect'},h.external,true);
  assert.equal(r.ok,false); assert.match(r.error,/진행 중인 작업/); assert.equal(h.switched(),0);
});
test('연결된 뒤 조회 탭이 닫히거나 전산 계정이 바뀌면 재연결을 요구하고, 재연결은 새 탭으로 복구한다',async()=>{
  const h=connectionHarness(), state={user:'등록계정'}; erp(h,state);
  let alive=true, made=0; const tab={id:99,url:'http://ubdstore.ubshop.biz/main.do'};
  h.sandbox.chrome.tabs.create=async()=>{made++;alive=true;return {id:99,url:'about:blank'}};
  h.sandbox.chrome.tabs.get=async()=>{if(!alive)throw new Error('No tab with id: 99');return tab};
  assert.equal((await h.send({action:'connect'},h.external,true)).ready,true); assert.equal(made,1);
  const ask=()=>h.send({action:'vision',image:'x',candidates:[]},h.external,true);
  assert.notEqual((await ask()).error,'LOGIN_REQUIRED');
  state.user='남의계정'; assert.equal((await ask()).error,'LOGIN_REQUIRED');
  state.user='등록계정'; alive=false; assert.equal((await ask()).error,'LOGIN_REQUIRED');
  assert.equal((await h.send({action:'connect'},h.external,true)).ready,true); assert.equal(made,2);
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
