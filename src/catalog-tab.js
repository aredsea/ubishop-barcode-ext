/* 기초상품관리의 네 번째 탭. 키·API 호출은 확장 소유 iframe 안에 둔다. */
(function () {
  'use strict';
  if (window !== window.top || location.pathname !== '/master/item/masterItemList.do' || document.getElementById('ub-catalog-tab')) return;
  const table = document.querySelector('table.t_tab'), tr = table && (table.querySelector('table tr') || table.querySelector('tr'));
  if (!tr) return;
  const cell = document.createElement('td'), button = document.createElement('button');
  button.type = 'button'; button.id = 'ub-catalog-tab'; button.textContent = '이미지 검색';
  button.style.cssText = 'min-height:40px;padding:8px 16px;margin-left:8px;border:1px solid #0d8695;border-radius:999px;background:#e7f5f6;color:#0a6f7c;font:600 13px Pretendard,"Malgun Gothic",sans-serif;cursor:pointer;white-space:nowrap';
  cell.append(button); tr.append(cell);
  button.addEventListener('click', () => {
    const existing = document.getElementById('ub-catalog-dialog'); if (existing) return;
    const filters = {};
    for (const e of document.querySelectorAll('input[name],select[name]')) {
      if (/^search[A-Za-z0-9]+$/.test(e.name) || /^(s|e)(year|month|day)$/.test(e.name)) {
        if (/^(checkbox|radio)$/.test(e.type) && !e.checked) continue;
        filters[e.name] = e.value;
      }
    }
    const count = (document.body.textContent.match(/총\s*:\s*([\d,]+)\s*개/) || [])[1] || '0';
    const url = new URL(chrome.runtime.getURL('pages/catalog.html'));
    url.searchParams.set('mode', 'native'); url.searchParams.set('filters', JSON.stringify(filters)); url.searchParams.set('total', count.replace(/,/g, ''));
    const dialog = document.createElement('dialog'); dialog.id = 'ub-catalog-dialog'; dialog.setAttribute('aria-label', '상품 이미지 검색');
    dialog.style.cssText = 'padding:0;border:1px solid #d4e2e4;border-radius:18px;width:min(1100px,calc(100vw - 24px));max-width:none;height:min(850px,90dvh);max-height:90dvh;overflow:hidden;background:#f4f6f7';
    const bar = document.createElement('div'); bar.style.cssText = 'display:flex;justify-content:flex-end;padding:8px 12px;background:#f4f6f7';
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '닫기'; close.style.cssText = 'min-height:40px;padding:8px 18px;border:1px solid #d4e2e4;border-radius:999px;background:#fff;color:#16232a;cursor:pointer';
    const frame = document.createElement('iframe'); frame.title = 'Claude Vision 상품 이미지 검색'; frame.src = url.href;
    frame.style.cssText = 'display:block;width:100%;height:calc(100% - 56px);border:0';
    function closed() { dialog.close(); dialog.remove(); window.removeEventListener('message', onMessage); button.focus(); }
    function onMessage(e) { if (e.source === frame.contentWindow && e.data && e.data.source === 'ub-catalog-ui' && e.data.action === 'close') closed(); }
    window.addEventListener('message', onMessage); close.addEventListener('click', closed);
    dialog.addEventListener('cancel', e => { e.preventDefault(); closed(); });
    bar.append(close); dialog.append(bar, frame); document.body.append(dialog); dialog.showModal(); close.focus();
  });
})();
