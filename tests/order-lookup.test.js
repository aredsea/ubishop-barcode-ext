const test=require('node:test'),assert=require('node:assert/strict');
const C=require('../src/order-lookup-core');
test('조회는 FASHION 주문 목록의 GET만 만들고 사용자 URL/쓰기 인자를 받지 않는다',()=>{
  const u=new URL(C.searchUrl({client:'검증1234/아',url:'https://evil.test',sKey:'secret',action:'delete'}));
  assert.equal(u.hostname,'ubdstore.ubshop.biz');assert.equal(u.pathname,C.PATH);assert.equal(u.searchParams.get('searchShop'),'LT');assert.equal(u.searchParams.get('pageSize'),'100');assert.equal(u.searchParams.get('searchClientName'),'검증1234/아');
  assert.ok(!u.href.includes('secret'));assert.ok(!u.href.includes('delete'));
  assert.throws(()=>C.searchUrl({}));assert.throws(()=>C.searchUrl({junNum:'x&delete=1'}));
});
test('상태와 실제 배정 바코드를 분리하고 모르는 상태는 저장하지 않는다',()=>{
  for(const s of C.STATES)assert.deepEqual(C.statusOf(s),{status:s,barcode:null});
  assert.deepEqual(C.statusOf('출고완료 (AB1234)'),{status:'출고완료',barcode:'AB1234'});
  assert.deepEqual(C.statusOf('판매완료',"javascript:currentSetting('1','S--','ZZ1234');"),{status:'판매완료',barcode:'ZZ1234'});
  assert.throws(()=>C.statusOf('미확인상태'));assert.throws(()=>C.statusOf('출고완료 (AB1234)',"currentSetting('1','T--','ZZ1234')"));
});
//  상품 칸은 화면·계정에 따라 클래스가 다르다(2026-12-11 라이브: 상품 f_bold·고객 f_blue_note / 예전: 상품 글자만·고객 f_blue). 줄 순서는 같다.
const T=t=>({nodeType:3,textContent:t}),E=(tagName,className='',childNodes=[],style={})=>({nodeType:1,tagName,className,childNodes,style}),BR=()=>E('BR');
const memo=()=>E('SPAN','',[E('DIV','tooltip2',[E('SPAN','f_bold',[T('주문 비고 :')]),T('정산 1,000 원'),BR()])],{display:'none'});
test('라이브 14열 화면은 고객명이 f_blue_note 여도 상품·코드·고객을 제자리에 읽는다',()=>{
  const live=E('TD','',[T(' '),E('SPAN','f_bold',[T('GE0000-1')]),BR(),T(' T-EF-Q-PG-QB-00CN '),BR(),E('SPAN','f_blue_note',[T('검증인1234/카')]),memo()]);
  assert.deepEqual(C.itemOf(live),{productName:'GE0000-1',productCode:'T-EF-Q-PG-QB-00CN',clientName:'검증인1234/카'});
  const stock=E('TD','',[E('SPAN','f_bold',[T('D102Y0000 (Silver925')]),BR(),T('F-RF-Q-XY-QB-00HL'),BR(),E('SPAN','f_blue_note'),memo()]);
  assert.deepEqual(C.itemOf(stock),{productName:'D102Y0000 (Silver925',productCode:'F-RF-Q-XY-QB-00HL',clientName:''});
});
test('예전 13·14열 화면(상품 글자만, 고객 f_blue)도 같은 결과를 낸다',()=>{
  const old=E('TD','',[T('F-검증N'),BR(),T('F-NF-P-WG-UU-00DH'),BR(),E('SPAN','f_blue',[T('검증인1234/아')]),T(' '),memo()]);
  assert.deepEqual(C.itemOf(old),{productName:'F-검증N',productCode:'F-NF-P-WG-UU-00DH',clientName:'검증인1234/아'});
  assert.throws(()=>C.itemOf(E('TD','',[T('한 줄뿐')])),/상품/);
  // 코드 줄이 빠지면 고객명이 코드 자리로 밀린다 — 조용히 내보내지 않고 막는다.
  assert.throws(()=>C.itemOf(E('TD','',[T('F-검증N'),BR(),E('SPAN','f_blue',[T('검증인1234/아')])])),/상품/);
  assert.throws(()=>C.itemOf(E('TD','',[T('F-검증N'),BR(),E('SPAN','f_blue',[T('검증인1234/아')]),BR(),T('메모')])),/상품/);
});
