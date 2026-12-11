/* 아틀리에 → 확장 → 등록 계정 자동 로그인 → 상품 GET. 자격증명은 외부 응답에 넣지 않는다. */
(function () {
  'use strict';
  const C = globalThis.ubCatalog;
  const APP_ORIGIN = 'https://d102-atelier.vercel.app';
  const SESSION = 'ubCatalogSession';
  const ERP_HOME = 'http://ubdstore.ubshop.biz/main.do';
  const UB_TAB = /^https?:\/\/(?:ubdstore\.ubshop\.biz|(?:www\.)?honsu114\.com)\//;
  const active = new Map();
  let connecting = null;
  function externalSender(sender) {
    try {
      // sender.url 은 문서가 처음 열린 주소라 메뉴 이동(#/home → #/sales)을 따라오지 않는다. 문서 출처는 sender.url, 현재 화면은 탭 주소로 본다.
      const u = new URL(sender.url), now = new URL(sender.tab.url || sender.url);
      if (u.origin !== APP_ORIGIN || now.origin !== APP_ORIGIN || sender.frameId !== 0) return false;
      const portal = p => /^\/ubishop(?:\/|\/index\.html)?$/.test(p), app = p => p === '/' || p === '/index.html';
      return (portal(u.pathname) && portal(now.pathname))
        || (app(u.pathname) && app(now.pathname) && /^#\/sales(?:\?|$)/.test(now.hash));
    } catch (_) { return false; }
  }
  function internalSender(sender) {
    try {
      const u = new URL(sender.url);
      return sender.id === chrome.runtime.id && ((u.protocol === 'chrome-extension:' && u.host === chrome.runtime.id)
        || (/^https?:$/.test(u.protocol) && u.hostname === 'ubdstore.ubshop.biz' && u.pathname === C.PATH && sender.frameId === 0));
    } catch (_) { return false; }
  }
  function portalFrame(sender) {
    try {
      const u = new URL(sender.url), top = new URL(sender.tab.url);
      return u.protocol === 'chrome-extension:' && u.host === chrome.runtime.id && u.pathname === '/pages/catalog.html'
        && top.origin === APP_ORIGIN && /^\/ubishop(?:\/|\/index\.html)?$/.test(top.pathname);
    } catch (_) { return false; }
  }
  function nativeFrame(sender) {
    try {
      const top = new URL(sender.tab.url);
      return /^https?:$/.test(top.protocol) && top.hostname === 'ubdstore.ubshop.biz' && top.pathname === C.PATH;
    } catch (_) { return false; }
  }
  async function settings() {
    const s = await chrome.storage.local.get(['ubCatalogEnabled', 'ubCatalogAccount']);
    return s;
  }
  async function session() { return (await chrome.storage.session.get(SESSION))[SESSION] || null; }
  async function status() {
    const s = await settings(), state = await session();
    const acc = s.ubCatalogAccount && await ubAccount(s.ubCatalogAccount);
    let flow = await ubGetFlow();
    if (state && (!flow || flow.flowId !== state.flowId)) flow = null;   // 이 연결이 시작한 로그인만 본다.
    const ready = !!(state && acc && state.accountId === acc.userid && (state.direct || (flow && !flow.active && flow.phase === 'done')));
    return { ok: true, version: chrome.runtime.getManifest().version, enabled: !!s.ubCatalogEnabled, configured: !!acc, vision: true,
      ready, pending: !!(state && !state.direct && flow && flow.active), error: state && !state.direct && flow && flow.phase === 'failed' ? '자동 로그인에 실패했어요. 확장에서 등록 비밀번호를 확인해 주세요.' : null };
  }
  function checkJob(job) { if (job.cancelled) throw new Error('연결을 중단했어요.'); }
  async function loadTab(tabId, url, signal) {
    const tab = await chrome.tabs.update(tabId, { url });
    if (signal.aborted) throw new Error('연결을 중단했어요.');
    if (tab.status === 'complete') return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('유비샵 화면을 기다리는 중 연결이 끊겼어요. 다시 연결해 주세요.')); }, 20000);
      function cleanup() { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(done); signal.removeEventListener('abort', aborted); }
      function aborted() { cleanup(); reject(new Error('연결을 중단했어요.')); }
      function done(id, info) { if (id === tabId && info.status === 'complete') { cleanup(); resolve(); } }
      chrome.tabs.onUpdated.addListener(done);
      signal.addEventListener('abort', aborted, { once: true });
      chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') { cleanup(); resolve(); } }).catch(e => { cleanup(); reject(e); });
    });
  }
  async function parseInTab(tabId, html, url) {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files: ['src/catalog-core.js'] });
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED',
      func: (html, url) => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        try { return { ok: true, ...globalThis.ubCatalog.parsePage(doc, url) }; }
        catch (e) { return { ok: false, error: e.message }; }
      }, args: [html, url] });
    if (!r) throw new Error('상품 목록을 읽지 못했어요. 다시 연결해 주세요.');
    return r.result;
  }
  async function readPage(url) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const r = await fetch(url, { credentials: 'include', cache: 'no-store', signal: ctrl.signal, redirect: 'follow' });
      if (!r.ok) throw new Error('유비샵 조회가 지연되고 있어요. 잠시 후 다시 검색해 주세요.');
      const u = new URL(r.url);
      if (!['ubdstore.ubshop.biz', 'www.honsu114.com', 'honsu114.com'].includes(u.hostname)) throw new Error('LOGIN_REQUIRED');
      return { host: u.hostname, html: ubErp.decodeErpHtml(await r.arrayBuffer(), r.headers.get('content-type')) };
    } finally { clearTimeout(timer); }
  }
  async function readHtml(url) { return (await readPage(url)).html; }
  //  조회는 전산(ubdstore) 세션의 계정으로 돌아간다. 전산 첫 화면의 'OOO 님은 … 접속중' 이 그 계정이다(2026-12-11 라이브 확인).
  //  '' = 전산 세션 없음(혼수114 로 되돌아감), null = 확인하지 못함.
  async function erpUser() {
    const p = await readPage(ERP_HOME);
    if (p.host !== 'ubdstore.ubshop.biz') return '';
    const m = /<span[^>]*>\s*([^<>]{1,40}?)\s*<\/span>\s*<span[^>]*>\s*님은/.exec(p.html);
    return m ? m[1] : /type=["']?password/i.test(p.html) ? '' : null;
  }
  function sameAccount(name, acc) { return !!(name && acc.loginName && fsmNormName(name) === fsmNormName(acc.loginName)); }
  async function ourTab(state) {
    try { const t = state && await chrome.tabs.get(state.tabId); return t && UB_TAB.test(t.url || '') ? t : null; } catch (_) { return null; }
  }
  async function assertIdle() {
    const flow = await ubGetFlow(), lock = await ubAutoWriterLockRead();
    if ((flow && flow.active) || (lock.lock && !lock.expired)) throw new Error('유비샵에서 진행 중인 작업을 마친 뒤 다시 연결해 주세요.');
  }
  async function connectInner(job) {
    const s = await settings();
    checkJob(job);
    if (!s.ubCatalogEnabled) throw new Error('확장 팝업에서 아틀리에 상품 조회를 켜 주세요.');
    const acc = await ubAccount(s.ubCatalogAccount);
    checkJob(job);
    if (!acc) throw new Error('확장 팝업에서 조회용 계정을 선택해 주세요.');
    const now = await status();
    if (now.pending) return now;
    if (now.ready) { try { await assertAccount(); checkJob(job); return now; } catch (e) { if (e.message !== 'LOGIN_REQUIRED') throw e; } }
    await assertIdle(); checkJob(job);
    let state = await session(), tab;
    if (state) { try { tab = await chrome.tabs.get(state.tabId); } catch (_) {} }
    const ours = tab && (tab.url === 'about:blank' || UB_TAB.test(tab.url || ''));
    if (!ours) {
      checkJob(job);
      tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      state = { tabId: tab.id, accountId: acc.userid };
      await chrome.storage.session.set({ [SESSION]: state });
    }
    job.tabId = tab.id; checkJob(job);
    const others = (await chrome.tabs.query({})).some(t => t.id !== tab.id && UB_TAB.test(t.url || ''));
    let user = null; try { user = await erpUser(); } catch (_) {}
    checkJob(job);
    if (sameAccount(user, acc)) {   // 이미 같은 계정으로 전산에 접속해 있다 — 다시 로그인하면 열어 둔 주문장이 끊기므로 그 세션을 쓴다.
      await loadTab(tab.id, ERP_HOME, job.ctrl.signal); checkJob(job);
      await chrome.storage.session.set({ [SESSION]: { tabId: tab.id, accountId: acc.userid, owner: job.owner, direct: true } });
      return status();
    }
    // 이 계정의 표시 이름은 확장이 한 번 로그인해야 안다. 모르면 열린 세션이 같은 계정인지 가릴 수 없어 건드리지 않는다.
    const blocked = acc.loginName ? '다른 유비샵 계정의 탭이 열려 있어요. 같은 계정을 선택하거나 유비샵 탭을 닫고 연결해 주세요.'
      : '조회용 계정을 확장에서 처음 연결해요. 유비샵 작업을 마치고 유비샵 탭을 모두 닫은 뒤 다시 연결해 주세요. 다음부터는 바로 연결돼요.';
    if (others && user !== '') throw new Error(blocked);
    await loadTab(tab.id, 'https://www.honsu114.com/mall/main.ubs', job.ctrl.signal);
    checkJob(job);
    const probe = await ubExec(tab.id, UB_PROBE);
    if (!probe.ok || !probe.value || probe.value.ambiguous) throw new Error('유비샵 로그인 화면을 확인하지 못했어요. 다시 연결해 주세요.');
    const p = probe.value;
    if (others && p.hasLogout && !sameAccount(p.loginName, acc)) throw new Error(blocked);
    await assertIdle();   // 위에서 기다리는 사이 시작된 로그인·등록 작업을 덮어쓰지 않는다.
    checkJob(job);
    const result = await startSwitch({ tabId: tab.id, accountId: acc.userid }, () => job.cancelled);
    job.flowId = result.flowId;
    if (job.cancelled) { if (result.flowId) await ubCancelSwitch({ flowId: result.flowId }, null); checkJob(job); }
    if (!result.ok) throw new Error('자동 로그인을 시작하지 못했어요. 확장의 계정을 확인해 주세요.');
    await chrome.storage.session.set({ [SESSION]: { tabId: tab.id, accountId: acc.userid, flowId: result.flowId, owner: job.owner } });
    return status();
  }
  async function connect(sender) {
    if (connecting) return connecting.promise;
    const job = { owner: sender.tab.id, cancelled: false, ctrl: new AbortController() };
    connecting = job; job.promise = connectInner(job);
    try { return await job.promise; } finally { if (connecting === job) connecting = null; }
  }
  async function assertAccount() {
    const s = await settings(), state = await session(), st = await status();
    if (!s.ubCatalogEnabled || !st.ready || !state) throw new Error('LOGIN_REQUIRED');
    const acc = await ubAccount(state.accountId);
    if (!acc || !acc.loginName) throw new Error('LOGIN_REQUIRED');
    if (!await ourTab(state)) throw new Error('LOGIN_REQUIRED');   // 뒤쪽 조회 탭이 닫혔으면 다시 연결해 새로 연다.
    if (!sameAccount(await erpUser(), acc)) throw new Error('LOGIN_REQUIRED');
    return state;
  }
  async function search(msg, external, sender) {
    const lock = await ubAutoWriterLockRead();
    if (lock.lock && !lock.expired) throw new Error('유비샵에서 진행 중인 등록·수정 작업을 마친 뒤 다시 검색해 주세요.');
    let state;
    if (external) state = await assertAccount();
    else state = { tabId: sender.tab.id };
    const url = C.searchUrl(msg);
    const result = await parseInTab(state.tabId, await readHtml(url), url);
    if (!result.ok) throw new Error(result.error);
    if (external) await assertAccount();
    return result;
  }
  async function orderLookup(msg) {
    const lock = await ubAutoWriterLockRead();
    if (lock.lock && !lock.expired) throw new Error('유비샵 등록·수정 작업이 끝난 뒤 조회해 주세요.');
    const state = await assertAccount(), acc = await ubAccount(state.accountId);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('d102-ubishop:'+String(acc.userid).trim().toLowerCase()));
    const accountRef = Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    if (msg.accountRef && msg.accountRef !== accountRef) throw new Error('연결한 주문과 조회 계정이 달라요. 확장에서 같은 계정을 선택해 주세요.');
    const clean = (v,n) => typeof v === 'string' ? v.trim().slice(0,n) : '';
    const market = ubOi.oiMarket(clean(msg.market,40));
    const phone = clean(msg.phone,40).replace(/\D/g,'');
    const client = clean(msg.client,80) || (market && phone.length >= 4 && clean(msg.recipient,40) ? ubOi.oiClientName(clean(msg.recipient,40),phone.slice(-4),market.suffix) : '');
    const url = ubOrderLookup.searchUrl({client,junNum:clean(msg.junNum,20)});
    await chrome.scripting.executeScript({target:{tabId:state.tabId},world:'ISOLATED',files:['src/order-lookup-core.js']});
    const html = await readHtml(url);
    const [r] = await chrome.scripting.executeScript({target:{tabId:state.tabId},world:'ISOLATED',func:html=>{
      try { return {ok:true,...globalThis.ubOrderLookup.parsePage(new DOMParser().parseFromString(html,'text/html'))}; }
      catch(e) {return {ok:false,error:e.message};}
    },args:[html]});
    if (!r || !r.result || !r.result.ok) throw new Error(r && r.result && r.result.error || '유비샵 주문을 읽지 못했어요.');
    await assertAccount();
    let candidates = r.result.candidates;
    if (msg.orderSeq) candidates = candidates.filter(c=>c.orderSeq===String(msg.orderSeq));
    return {ok:true,candidates,partial:r.result.partial,accountRef,checkedAt:new Date().toISOString(),client};
  }
  //  유비샵은 상품 사진에 Content-Type 을 보내지 않는다(2026-12-11 라이브 확인). 파일 앞부분으로 형식을 가린다.
  function imageType(b) {
    const head = String.fromCharCode(...b.subarray(0, 12));
    if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
    if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
    if (/^GIF8[79]a/.test(head)) return 'image/gif';
    return /^RIFF[\s\S]{4}WEBP/.test(head) ? 'image/webp' : null;
  }
  async function image(value, external) {
    if (external && !(await status()).ready) throw new Error('LOGIN_REQUIRED');
    const url = C.imageUrl(value);
    if (!url) throw new Error('상품 사진 경로를 확인해 주세요.');
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetch(url, { credentials: 'include', cache: 'force-cache', signal: ctrl.signal, redirect: 'error' });
      if (!r.ok) throw new Error('상품 사진을 읽지 못했어요.');
      const bytes = new Uint8Array(await r.arrayBuffer()), type = imageType(bytes);
      if (!type) throw new Error('상품 사진 형식을 확인해 주세요.');
      if (bytes.length > 3 * 1024 * 1024) throw new Error('상품 사진이 3MB를 넘어요.');
      let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { ok: true, data: 'data:' + type + ';base64,' + btoa(binary) };
    } finally { clearTimeout(timer); }
  }
  async function vision(msg, sender) {
    const body = C.visionBody(msg.image, msg.candidates, null, msg.sheet);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body))))).map(b => b.toString(16).padStart(2, '0')).join('');
    const cached = (await chrome.storage.session.get('ubVisionCache')).ubVisionCache || {};
    if (cached[digest] && Date.now() - cached[digest].at < 10 * 60 * 1000) return { ok: true, matches: cached[digest].matches, cached: true, usage: { input: 0, output: 0 } };
    const id = sender.tab.id;
    if (active.has(id)) throw new Error('사진을 비교 중이에요. 잠시 기다려 주세요.');
    const ctrl = new AbortController(); active.set(id, ctrl);
    const timer = setTimeout(() => ctrl.abort(), 55000);
    try {
      const r = await fetch('https://sshwwwavcbgyiyojngav.supabase.co/functions/v1/ubishop-vision', { method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: msg.image, candidates: msg.candidates.map(c=>({seq:c.seq,...(!msg.sheet?{data:c.data}:{})})), ...(msg.sheet?{sheet:msg.sheet}:{}) }) });
      if (!r.ok) {
        throw new Error(r.status === 429 ? '이미지 검색 사용량 한도에 도달했어요. 잠시 후 다시 검색해 주세요.' : '내부 이미지 검색 연결이 지연되고 있어요. 잠시 후 다시 시도해 주세요.');
      }
      const response = await r.json(), matches = C.parseMatches(response, msg.candidates);
      const count = key => Math.max(0, Number(response.usage && response.usage[key]) || 0);
      const usage = { input: count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens'), output: count('output_tokens') };
      cached[digest] = { at: Date.now(), matches };
      const recent = Object.fromEntries(Object.entries(cached).filter(([,v]) => Date.now() - v.at < 10 * 60 * 1000).sort((a,b) => b[1].at - a[1].at).slice(0, 128));
      await chrome.storage.session.set({ ubVisionCache: recent });
      return { ok: true, matches, usage };
    } finally { clearTimeout(timer); active.delete(id); }
  }
  async function dispatch(msg, sender, external) {
    if (external && msg.action !== 'status' && !(await settings()).ubCatalogEnabled) throw new Error('확장 팝업의 아틀리에 연결을 켜 주세요.');
    switch (msg.action) {
      case 'status': return status();
      case 'connect': if (!external) throw new Error('요청 경로를 확인해 주세요.'); return connect(sender);
      case 'search': return ubAutoSerialize(() => search(msg, external, sender));
      case 'orderLookup': if (!external) throw new Error('요청 경로를 확인해 주세요.'); return ubAutoSerialize(() => orderLookup(msg));
      case 'image': return image(msg.url, external);
      case 'vision': if (external) await assertAccount(); return vision(msg, sender);
      case 'cancel': {
        const c = active.get(sender.tab.id); if (c) c.abort();
        const job = connecting;
        if (job && job.owner === sender.tab.id) {
          job.cancelled = true; job.ctrl.abort();
          if (job.flowId) await ubCancelSwitch({ flowId: job.flowId }, null);
        }
        const state = await session();
        if (external && state && state.owner === sender.tab.id) {
          const flow = await ubGetFlow();
          if (flow && flow.active && flow.flowId === state.flowId) await ubCancelSwitch({ flowId: state.flowId }, null);
        }
        return { ok: true };
      }
      default: throw new Error('지원하지 않는 상품 조회 요청이에요.');
    }
  }
  function listener(external) {
    return (msg, sender, respond) => {
      if (!msg || msg.source !== 'ub-catalog') return;
      if (!(external ? externalSender(sender) : internalSender(sender) && (portalFrame(sender) || nativeFrame(sender)))) { respond({ ok: false, error: '허용되지 않은 요청이에요.' }); return false; }
      dispatch(msg, sender, external || portalFrame(sender)).then(respond).catch(e => respond({ ok: false, error: e.name === 'AbortError' ? '요청을 중단했어요. 다시 검색할 수 있어요.' : String(e.message || e) }));
      return true;
    };
  }
  chrome.runtime.onMessage.addListener(listener(false));
  chrome.runtime.onMessageExternal.addListener(listener(true));
})();
