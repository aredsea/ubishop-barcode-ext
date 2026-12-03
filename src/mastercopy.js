/* =============================================================================
 *  mastercopy.js — 기초상품관리 목록(masterItemList.do)의 [복사] 버튼.
 *  loader 가 MAIN world 에서 실행(원격 자동 반영 — push 만으로 적용).
 *
 *  사장님 요청(2026-12-03): '수정 / 삭제 / 복사' — 줄마다 버튼 하나 더.
 *   [복사] → 새 [상품 등록] 창을 열고 원본 상품의 값을 전부 채운다. 사진도 첨부칸에 넣는다.
 *   ★저장(등록하기)은 사장님이 직접 누른다. 이 스크립트는 절대 제출하지 않는다.
 *
 *  실측(2026-12-03, seq 7670):
 *   - 등록폼(masterItemWriteForm.do) 칸 126개는 전부 수정폼(masterItemModifyForm.do)에 있다.
 *   - 수정폼의 셀렉트 값은 페이지 스크립트가 로드 후 넣는다 → fetch+DOMParser 로는 못 읽는다.
 *     그래서 원본은 숨은 iframe 으로 실제 렌더한 뒤 읽는다(masterprice.js 와 같은 방식).
 *   - 중분류(middle) 옵션은 대분류 onchange(changeLarge, 로컬 배열)가 만든다 → large 를 먼저
 *     넣고 change 를 쏜 뒤 나머지를 넣는다. 이 순서로 85칸 전부 원본과 일치 확인.
 *   - 사진: /upload/catalog/…/<seq>.JPG 를 받아 imagesUploadFile(form1, multipart)에 넣는다.
 * ========================================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------------------------
   *  1) 순수 헬퍼 — DOM 비의존. tests/mastercopy.test.js 가 이름으로 검사한다.
   * ------------------------------------------------------------------------- */
  //  옮기지 않는 칸: 서버 키(sKey)·목록 검색 상태·등록일(오늘 그대로)·원본 식별자·
  //  쇼핑몰 연결(goodsseq)·임시 파일명·원본 이미지 플래그.
  const SKIP_RE = /^(sKey|search.*|pageSize|reqPage|syear|smonth|sday|eyear|emonth|eday|regyear|regmonth|regday|seq|itemNum|goodsseq|tmpFilename|imageFile|imageDeleteChk|largeOrg|middleOrg)$/;
  const SKIP_TYPES = /^(file|image|button|submit|reset)$/;

  function shouldCopy(name, type) {
    if (!name) return false;
    if (SKIP_TYPES.test(String(type || ''))) return false;
    return !SKIP_RE.test(name);
  }

  // [{name,type,value,checked}] → { name: value }. 체크박스·라디오는 체크된 값 배열.
  function pickCopyValues(entries) {
    const out = {};
    for (const e of entries || []) {
      if (!e || !shouldCopy(e.name, e.type)) continue;
      if (/^(checkbox|radio)$/.test(String(e.type || ''))) {
        if (!Array.isArray(out[e.name])) out[e.name] = [];
        if (e.checked) out[e.name].push(String(e.value));
        continue;
      }
      out[e.name] = String(e.value == null ? '' : e.value);
    }
    return out;
  }

  // 채우는 순서: 대분류(large)가 중분류(middle) 옵션을 만들므로 맨 앞.
  function fillOrder(names) {
    const list = [...names];
    const i = list.indexOf('large');
    if (i > 0) { list.splice(i, 1); list.unshift('large'); }
    return list;
  }

  // javascript:modify('7670') → '7670'
  function seqFromHref(href) {
    const m = /^javascript:modify\(\s*['"]?(\d+)['"]?\s*\)/.exec(String(href || ''));
    return m ? m[1] : null;
  }

  function isHeaderLabel(text) {
    return /^수정\s*\/\s*삭제$/.test(String(text || '').trim());
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SKIP_RE, shouldCopy, pickCopyValues, fillOrder, seqFromHref, isHeaderLabel };
    return;
  }

  /* ---------------------------------------------------------------------------
   *  2) 화면
   * ------------------------------------------------------------------------- */
  if (window !== window.top) return;
  if (!/\/master\/item\/masterItemList\.do/i.test(location.pathname)) return;
  if (document.documentElement.dataset.ubMasterCopy === '1') return;
  document.documentElement.dataset.ubMasterCopy = '1';

  const log = (...a) => { try { console.log('[UB][mastercopy]', ...a); } catch (_) {} };
  const WRITE_URL = '/master/item/masterItemWriteForm.do?tcode=master_item';
  const modifyUrl = seq => '/master/item/masterItemModifyForm.do?tcode=master_item&seq=' + encodeURIComponent(seq);
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';

  const style = document.createElement('style');
  style.textContent = `
    a.ub-mc-btn { display: inline-flex; align-items: center; justify-content: center; vertical-align: middle;
      width: 20px; height: 18px; margin-left: 2px; box-sizing: border-box; border: 1px solid #b8bec4; border-radius: 2px;
      background: #fff; color: #1f8f99; text-decoration: none; cursor: pointer; }
    a.ub-mc-btn:hover { border-color: #4abcc7; background: #eaf7f8; }
    a.ub-mc-btn:focus-visible { outline: 2px solid #4abcc7; outline-offset: 1px; }
    a.ub-mc-btn[aria-busy="true"] { opacity: .45; cursor: progress; }
    #ub-mc-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 2147483000;
      max-width: 560px; padding: 10px 14px; border-radius: 8px; background: #1b1b1b; color: #fff;
      font: 600 13px/1.45 Pretendard, 'Malgun Gothic', sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.18); }
    #ub-mc-toast.err { background: #b42318; }
  `;
  document.head.appendChild(style);

  let toastTimer = 0;
  function toast(msg, isErr) {
    let t = document.getElementById('ub-mc-toast');
    if (!t) { t = document.createElement('div'); t.id = 'ub-mc-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.className = isErr ? 'err' : '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { try { t.remove(); } catch (_) {} }, isErr ? 7000 : 3500);
  }

  function decorate() {
    // 머리글 '수정/삭제' → '수정/삭제/복사', 폭을 버튼 3개에 맞춘다.
    for (const cell of document.querySelectorAll('td, th')) {
      if (cell.children.length || !isHeaderLabel(cell.textContent)) continue;
      cell.textContent = '수정/삭제/복사';
      cell.setAttribute('width', '86');
      cell.style.whiteSpace = 'nowrap';
    }
    for (const a of document.querySelectorAll('a[href^="javascript:modify("]')) {
      const seq = seqFromHref(a.getAttribute('href'));
      const td = a.closest('td');
      if (!seq || !td || td.querySelector('a.ub-mc-btn')) continue;
      const b = document.createElement('a');
      b.className = 'ub-mc-btn';
      b.href = 'javascript:void(0)';
      b.dataset.seq = seq;
      b.title = '이 상품을 복사해 새로 등록';
      b.setAttribute('aria-label', '상품 복사');
      b.innerHTML = ICON;
      td.appendChild(b);
      td.style.whiteSpace = 'nowrap';
    }
  }

  // 숨은 iframe 으로 원본 수정폼을 실제 렌더(셀렉트 값은 로드 스크립트가 넣는다).
  function loadSource(seq) {
    return new Promise((resolve, reject) => {
      const f = document.createElement('iframe');
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1100px;height:900px;border:0;visibility:hidden';
      const timer = setTimeout(() => { f.remove(); reject(new Error('원본 상품 화면이 20초 안에 안 열렸습니다')); }, 20000);
      f.onload = () => {
        setTimeout(() => {
          clearTimeout(timer);
          try {
            const form = f.contentDocument && f.contentDocument.forms.form1;
            if (!form || !form.elements.facItemNum || !form.elements.seq || String(form.elements.seq.value) !== String(seq)) {
              f.remove(); reject(new Error('원본 상품 화면을 읽지 못했습니다(로그인이 풀렸는지 확인하세요)')); return;
            }
            resolve(f);
          } catch (e) { f.remove(); reject(e); }
        }, 300);
      };
      f.src = modifyUrl(seq);
      document.body.appendChild(f);
    });
  }

  async function waitWriteForm(w) {
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      if (!w || w.closed) throw new Error('등록 창이 닫혔습니다');
      try {
        const d = w.document;
        if (/masterItemWriteForm\.do/i.test(w.location.pathname) && d.readyState === 'complete'
            && d.forms.form1 && d.forms.form1.elements.facItemNum) {
          await sleep(300);   // 페이지 onload 스크립트가 기본값을 다 넣은 뒤에 채운다
          return d.forms.form1;
        }
      } catch (_) { /* 아직 about:blank 이거나 이동 중 */ }
      await sleep(120);
    }
    throw new Error('등록 창이 20초 안에 안 열렸습니다');
  }

  async function attachImage(srcDoc, w, form) {
    const img = [...srcDoc.images].find(i => /\/upload\/catalog\//i.test(i.getAttribute('src') || ''));
    if (!img) return 'none';
    const input = form.elements.imagesUploadFile;
    if (!input || input.type !== 'file') return 'fail';
    try {
      const r = await fetch(img.src, { credentials: 'include', cache: 'no-store' });
      if (!r.ok) return 'fail';
      const blob = await r.blob();
      if (!blob.size) return 'fail';
      const name = (img.getAttribute('src') || '').split('?')[0].split('/').pop() || 'image.jpg';
      const file = new w.File([blob], name, { type: blob.type || 'image/jpeg' });
      const dt = new w.DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new w.Event('change', { bubbles: true }));
      return input.files.length === 1 ? 'ok' : 'fail';
    } catch (e) { log('image fail', e); return 'fail'; }
  }

  function banner(w, form, info) {
    const d = w.document;
    const old = d.getElementById('ub-mc-banner');
    if (old) old.remove();
    const box = d.createElement('div');
    box.id = 'ub-mc-banner';
    box.setAttribute('role', 'status');
    box.style.cssText = 'position:sticky;top:0;z-index:2147483000;margin:0;padding:10px 16px;'
      + 'background:' + (info.warn ? '#fff7ed' : '#eaf7f8') + ';border-bottom:2px solid ' + (info.warn ? '#f59e0b' : '#4abcc7') + ';'
      + 'color:#1b1b1b;font:600 13px/1.5 Pretendard,"Malgun Gothic",sans-serif;';
    const lines = [
      '복사본입니다 — 원본: ' + info.source,
      '매입처상품코드·상품명을 확인·수정한 뒤 [등록하기]를 누르세요. (등록일은 오늘)',
      info.image === 'ok' ? '사진: 원본 사진을 첨부해 두었습니다.'
        : info.image === 'none' ? '사진: 원본에 사진이 없습니다.'
        : '사진: 옮기지 못했습니다 — 직접 첨부하세요.',
    ];
    if (info.mismatch.length) lines.push('⚠ 원본과 다르게 들어간 칸: ' + info.mismatch.join(', ') + ' — 직접 확인하세요.');
    for (const s of lines) { const p = d.createElement('div'); p.textContent = s; box.appendChild(p); }
    d.body.insertBefore(box, d.body.firstChild);
    for (const n of ['facItemNum', 'itemName']) {
      const el = form.elements[n];
      if (el) { el.style.outline = '2px solid #4abcc7'; el.style.outlineOffset = '1px'; }
    }
    try { form.elements.facItemNum.focus(); form.elements.facItemNum.select(); } catch (_) {}
  }

  function fill(srcForm, w, form) {
    const vals = pickCopyValues([...srcForm.elements].map(e => ({ name: e.name, type: e.type, value: e.value, checked: e.checked })));
    const mismatch = [];
    for (const name of fillOrder(Object.keys(vals))) {
      const v = vals[name];
      const el = form.elements[name];
      if (!el) continue;                         // 등록폼에 없는 칸(예: meleeSaleAmountTotal)
      if (Array.isArray(v)) {                    // 체크박스·라디오 묶음
        const group = el.length != null && !el.tagName ? [...el] : [el];
        for (const c of group) c.checked = v.includes(String(c.value));
        continue;
      }
      if (el.length != null && !el.tagName) continue; // 같은 이름 여러 칸 — 지금 폼엔 없다
      el.value = v;
      if (name === 'large') el.dispatchEvent(new w.Event('change', { bubbles: true }));
    }
    for (const [name, v] of Object.entries(vals)) {
      const el = form.elements[name];
      if (!el || Array.isArray(v) || !el.tagName) continue;
      if (el.value !== v) mismatch.push(name);
    }
    return { vals, mismatch };
  }

  const busy = new Set();
  async function copyItem(seq, btn) {
    if (busy.has(seq)) return;
    busy.add(seq);
    btn.setAttribute('aria-busy', 'true');
    let src = null;
    const w = window.open(WRITE_URL, 'ubCopy_' + seq, 'width=1080,height=900,scrollbars=yes,resizable=yes,toolbar=no,location=yes,menubar=no');
    try {
      if (!w) throw new Error('팝업이 차단됐습니다 — 주소창 오른쪽에서 팝업 허용 후 다시 누르세요');
      toast('원본 상품 값을 읽는 중…');
      const [srcFrame, form] = await Promise.all([loadSource(seq), waitWriteForm(w)]);
      src = srcFrame;
      const srcForm = src.contentDocument.forms.form1;
      const { vals, mismatch } = fill(srcForm, w, form);
      const image = await attachImage(src.contentDocument, w, form);
      const source = (vals.facItemNum || '') + (vals.itemName && vals.itemName !== vals.facItemNum ? ' · ' + vals.itemName : '');
      banner(w, form, { source: source || ('seq ' + seq), image, mismatch, warn: mismatch.length > 0 || image === 'fail' });
      log('copied', { seq, fields: Object.keys(vals).length, mismatch, image });
      toast('복사본을 새 창에 채웠습니다 — 확인 후 [등록하기]를 누르세요');
      try { w.focus(); } catch (_) {}
    } catch (e) {
      log('fail', e);
      toast('복사 실패: ' + (e && e.message || e), true);
    } finally {
      if (src) src.remove();
      busy.delete(seq);
      btn.removeAttribute('aria-busy');
    }
  }

  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('a.ub-mc-btn') : null;
    if (!b) return;
    e.preventDefault(); e.stopImmediatePropagation();
    copyItem(b.dataset.seq, b);
  }, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate);
  else decorate();
})();
