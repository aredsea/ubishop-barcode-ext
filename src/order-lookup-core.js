/* 주문 조회 전용. 고정 목록 GET만 구성하며 ERP 상태/바코드를 추측하지 않는다. */
(function (root) {
  'use strict';
  const PATH = '/jun/orderitem/orderItemList.do';
  const STATES = ['주문완료','주문취소','본사확인','발주완료','입고완료','출고완료','출고확인','출고오확인','판매완료'];
  const text = e => {
    if (!e) return '';
    // BR의 textContent는 빈 문자열이라 날짜와 전표번호가 붙는다. 숨은 비고도 제외한다.
    function lines(n) { if(n.nodeType===3)return n.textContent;if(n.nodeType!==1)return '';if(n.tagName==='BR')return ' ';if(n.style && n.style.display==='none')return '';return Array.from(n.childNodes).map(lines).join(''); }
    return lines(e).replace(/\s+/g,' ').trim();
  };
  function searchUrl({ client, junNum } = {}) {
    if (junNum && !/^[0-9A-Z]{10}$/.test(junNum)) throw new Error('유비샵 주문장번호를 확인해 주세요.');
    if (!junNum && (typeof client !== 'string' || client.trim().length < 2 || client.length > 80)) throw new Error('수령자와 전화번호를 확인하거나 고객명을 입력해 주세요.');
    const today = new Date(), u = new URL(PATH, 'http://ubdstore.ubshop.biz');
    const q = { tcode:'order_item',reqPage:'1',pageSize:'100',searchShop:'LT',searchDateType:'a.orderDate',searchClientName:junNum?'':client.trim(),searchJunNum:junNum||'',syear:'2000',smonth:'01',sday:'01',eyear:String(today.getFullYear()),emonth:'12',eday:'31' };
    Object.entries(q).forEach(([k,v]) => u.searchParams.set(k,v));
    return u.href;
  }
  function statusOf(value, href) {
    const clean = String(value || '').replace(/\s+/g,'').trim();
    const status = STATES.find(s => clean === s || clean.startsWith(s+'('));
    if (!status) throw new Error('유비샵 상태 형식이 바뀌었어요. 연결을 저장하지 않았어요.');
    const inline = clean.match(/\(([0-9A-Z]{6})\)/);
    const link = String(href || '').match(/currentSetting\(\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'([0-9A-Z]{6})'/);
    if (inline && link && inline[1] !== link[1]) throw new Error('유비샵 바코드가 일치하지 않아요.');
    return { status, barcode: inline ? inline[1] : link ? link[1] : null };
  }
  //  상품 칸 = 줄 순서 '상품 / 상품코드 / 고객명'. 클래스(f_blue·f_blue_note·f_bold)는 화면마다 달라 믿지 않는다.
  function itemOf(cell) {
    const lines = [[]];
    for (const n of Array.from(cell.childNodes)) { if (n.nodeType===1 && n.tagName==='BR') lines.push([]); else lines[lines.length-1].push(n); }
    const [productName, productCode, clientName] = lines.map(nodes => text({nodeType:1,childNodes:nodes}));
    // 라이브 1,042행(2026-07~12) 전부 세 줄·코드 형식 일치. 어긋나면 줄이 밀린 것이다.
    if (!productName || lines.length !== 3 || !/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(productCode)) throw new Error('유비샵 상품 칸 구성이 바뀌었어요. 연결을 저장하지 않았어요.');
    return { productName, productCode, clientName: clientName || '' };
  }
  function parsePage(doc) {
    const table = Array.from(doc.querySelectorAll('table.t_list')).find(t => /주문장번호/.test(text(t)) && /상태/.test(text(t)));
    if (!table) throw new Error('주문 목록을 읽지 못했어요. 로그인 상태를 확인해 주세요.');
    const rows = Array.from(table.rows), header = rows.find(r => /주문장번호/.test(text(r)) && /상태/.test(text(r)));
    const heads = Array.from(header.cells).map(text);
    const dateAt = heads.findIndex(s=>/주문장번호/.test(s));
    const itemAt = heads.findIndex(s=>/상품코드/.test(s) && /고객명/.test(s));
    const specAt = heads.findIndex(s=>/상품정보/.test(s));
    const statusAt = heads.findIndex(s=>s==='상태');
    if ([dateAt,itemAt,specAt,statusAt].some(i=>i<0)) throw new Error('주문 목록 열 구성이 바뀌었어요.');
    const out = [];
    for (const row of rows) {
      const idx = row.querySelector('input[name="idx"]');
      if (!idx) continue;
      if (!/^\d{1,15}$/.test(idx.value) || row.cells.length !== heads.length) throw new Error('유비샵 주문 행을 확인하지 못했어요.');
      const date = text(row.cells[dateAt]), item = row.cells[itemAt], state = row.cells[statusAt];
      const jun = date.match(/\b[0-9A-Z]{10}\b/), day = date.match(/\b(\d{2,4})-(\d{2})-(\d{2})\b/);
      if (!jun || !day) throw new Error('유비샵 주문장번호를 읽지 못했어요.');
      const anchor = state.querySelector('a[href*="currentSetting"]');
      const v = statusOf(text(state), anchor && anchor.getAttribute('href'));
      out.push({ orderSeq:idx.value,junNum:jun[0],orderDate:(day[1].length===2?'20':'')+day[1]+'-'+day[2]+'-'+day[3],...itemOf(item),spec:text(row.cells[specAt]),...v });
    }
    return { candidates:out, partial:out.length>=100 };
  }
  const api = { PATH, STATES, searchUrl, statusOf, itemOf, parsePage };
  root.ubOrderLookup = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
