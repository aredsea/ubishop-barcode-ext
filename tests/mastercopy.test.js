/* =============================================================================
 *  mastercopy.test.js — 기초상품관리 [복사](app v3.0.0)의 순수 헬퍼 + 배선.
 *  실행: node --test tests/mastercopy.test.js
 * ========================================================================== */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const M = require('../src/mastercopy.js');

test('shouldCopy — 서버 키·검색 상태·등록일·원본 식별자·파일 칸은 옮기지 않는다', () => {
  for (const n of ['sKey', 'searchBrand', 'searchWord2', 'pageSize', 'reqPage', 'syear', 'eday',
    'regyear', 'regmonth', 'regday', 'seq', 'itemNum', 'goodsseq', 'tmpFilename', 'imageFile', 'imageDeleteChk', 'largeOrg', 'middleOrg']) {
    assert.equal(M.shouldCopy(n, 'hidden'), false, n);
  }
  assert.equal(M.shouldCopy('imagesUploadFile', 'file'), false);
  assert.equal(M.shouldCopy('imageField22', 'image'), false);
  assert.equal(M.shouldCopy('', 'text'), false);
  for (const n of ['title', 'factory', 'itemType', 'titleName', 'factoryName', 'facItemNum', 'itemName', 'large', 'middle',
    'goldPrice', 'k1', 'weight1', 'salePrice1', 'fixPriceFlag', 'remark', 'itemSalePrice1', 'mainStone1', 'subStoneQty3']) {
    assert.equal(M.shouldCopy(n, 'text'), true, n);
  }
});

test('pickCopyValues — 값 문자열화·체크박스 묶음·건너뛸 칸 제외', () => {
  const v = M.pickCopyValues([
    { name: 'sKey', type: 'hidden', value: '261203' },
    { name: 'large', type: 'select-one', value: 'R' },
    { name: 'weight1', type: 'text', value: 1.96 },
    { name: 'remark', type: 'textarea', value: null },
    { name: 'opt', type: 'checkbox', value: 'a', checked: true },
    { name: 'opt', type: 'checkbox', value: 'b', checked: false },
  ]);
  assert.deepEqual(v, { large: 'R', weight1: '1.96', remark: '', opt: ['a'] });
});

test('fillOrder — 대분류를 맨 앞(중분류 옵션을 대분류가 만든다)', () => {
  assert.deepEqual(M.fillOrder(['brand', 'middle', 'large', 'color']), ['large', 'brand', 'middle', 'color']);
  assert.deepEqual(M.fillOrder(['brand', 'color']), ['brand', 'color']);
});

test('seqFromHref · isHeaderLabel', () => {
  assert.equal(M.seqFromHref("javascript:modify('7670');"), '7670');
  assert.equal(M.seqFromHref('javascript:modify(7670)'), '7670');
  assert.equal(M.seqFromHref("javascript:del('7670');"), null);
  assert.equal(M.isHeaderLabel(' 수정/삭제 '), true);
  assert.equal(M.isHeaderLabel('수정 / 삭제'), true);
  assert.equal(M.isHeaderLabel('수정/삭제/복사'), false);
});

test('배선 — 원격 번들에 들어 있고 해시가 최신이며, 제출 코드를 갖지 않는다', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app-files.json'), 'utf8'));
  assert.ok(app.files.includes('src/mastercopy.js'), 'app-files.json 에 등록');
  const crypto = require('node:crypto');
  const buf = Buffer.from(fs.readFileSync(path.join(ROOT, 'src/mastercopy.js'), 'latin1').replace(/\r\n/g, '\n'), 'latin1');
  assert.equal(app.sha256['src/mastercopy.js'], crypto.createHash('sha256').update(buf).digest('hex'), '해시 갱신(node build-app-index.js)');
  const src = fs.readFileSync(path.join(ROOT, 'src/mastercopy.js'), 'utf8');
  assert.ok(!/\.submit\s*\(|imageField22['"]?\]?\s*\.click|checkForm\s*\(/.test(src), '저장은 사장님이 직접 — 스크립트가 제출하면 안 된다');
});
