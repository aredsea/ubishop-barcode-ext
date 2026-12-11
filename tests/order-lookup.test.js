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
