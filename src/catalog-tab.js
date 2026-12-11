/* 기초상품관리의 네 번째 탭. 키·API 호출은 확장 소유 iframe 안에 둔다. */
(function () {
  'use strict';
  if (window !== window.top || location.pathname !== '/master/item/masterItemList.do' || document.getElementById('ub-catalog-tab')) return;
  // 유비샵 탭 하나는 배경 그림 세 칸(bg_tab_w1·w2·w3)이다. 같은 칸을 이어 붙여 옆 탭과 모양을 맞춘다.
  const ends = document.querySelectorAll('table.t_tab td.bg_tab_w3, table.t_tab td.bg_tab_b3'), last = ends[ends.length - 1];
  if (!last) return;
  const cells = [1, 2, 3].map(n => { const td = document.createElement('td'); td.className = 'bg_tab_w' + n; return td; });
  const button = document.createElement('button');
  button.type = 'button'; button.id = 'ub-catalog-tab'; button.textContent = '이미지 검색';
  button.style.cssText = 'display:block;width:90px;height:26px;margin:0;padding:0;border:0;background:none;color:#444;font:inherit;cursor:pointer;white-space:nowrap';
  button.addEventListener('mouseenter', () => { button.style.textDecoration = 'underline'; });
  button.addEventListener('mouseleave', () => { button.style.textDecoration = ''; });
  cells[1].style.width = '90px'; cells[1].append(button); last.after(...cells);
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
    dialog.style.cssText = 'padding:0;border:1px solid #d4e2e4;border-radius:18px;width:min(1100px,calc(100vw - 24px));max-width:none;height:min(860px,92dvh);max-height:92dvh;overflow:hidden;background:#f4f6f7';
    const close = document.createElement('button'); close.type = 'button'; close.setAttribute('aria-label', '닫기'); close.title = '닫기';
    close.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    close.style.cssText = 'position:absolute;top:16px;right:20px;display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:0;border-radius:999px;background:transparent;color:#52616a;cursor:pointer';
    close.addEventListener('mouseenter', () => { close.style.background = 'rgba(15,42,46,.07)'; }); close.addEventListener('mouseleave', () => { close.style.background = 'transparent'; });
    const frame = document.createElement('iframe'); frame.title = 'Claude Vision 상품 이미지 검색'; frame.src = url.href;
    frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
    function closed() { dialog.close(); dialog.remove(); window.removeEventListener('message', onMessage); button.focus(); }
    function onMessage(e) { if (e.source === frame.contentWindow && e.data && e.data.source === 'ub-catalog-ui' && e.data.action === 'close') closed(); }
    window.addEventListener('message', onMessage); close.addEventListener('click', closed);
    dialog.addEventListener('cancel', e => { e.preventDefault(); closed(); });
    dialog.append(frame, close); document.body.append(dialog); dialog.showModal(); frame.focus();
  });
})();
