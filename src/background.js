importScripts('fsm.js', 'orderimport-core.js', 'arrival-core.js');

/* =============================================================================
 *  background.js — MV3 서비스워커.
 *  ① 로컬 인쇄 프로그램 fetch 전담 (PNA 우회).
 *  ② 확장 자동 갱신 체크 (raw GitHub manifest, chrome.runtime.reload).
 *  ③ 전표 자동 분할조회 캐시 brigade(/cache/* + /telemetry/event)
 *     + 큰 날짜 범위를 chunk 단위로 ubdstore에 fetch → 결과 누적.
 *
 *  메시지 프로토콜 (page → bridge → SW):
 *    {source:'ub', type:'ping'|'print'|'cacheGet'|'cachePut'|'cacheSearch'|'telemetry', ...}
 *
 *  cacheSearch payload:
 *    { path, url, startDate, endDate, chunkDays }
 *  → 응답: { ok, chunks: [{date, hit, ms, bytes}], totalMs, savedMs }
 * ========================================================================== */
const PRINT_URL = 'http://127.0.0.1:17600/print';
const PING_URL = 'http://127.0.0.1:17600/ping';
const CACHE_GET = 'http://127.0.0.1:17600/cache/get';
const CACHE_PUT = 'http://127.0.0.1:17600/cache/put';
const TELE_URL  = 'http://127.0.0.1:17600/telemetry/event';
const REMOTE_SHELL = 'https://raw.githubusercontent.com/aredsea/ubishop-barcode-ext/main/shell-files.json';
const UPDATE_ALARM = 'ubUpdateCheck';

/* ---- 메시지 라우터 -------------------------------------------------------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.source !== 'ub') return;

  if (msg.type === 'ping')  { proxyJson(PING_URL, null, sendResponse); return true; }
  if (msg.type === 'print') { proxyJson(PRINT_URL, { items: msg.items || [] }, sendResponse); return true; }

  if (msg.type === 'cacheGet')   { cacheGet(msg.path, msg.date).then(sendResponse); return true; }
  if (msg.type === 'cachePut')   { cachePut(msg.path, msg.date, msg.html).then(sendResponse); return true; }
  if (msg.type === 'telemetry')  { sendTelemetry(msg.payload).then(sendResponse); return true; }
  if (msg.type === 'cacheSearch') { runCacheSearch(msg, sender).then(sendResponse).catch(e => sendResponse({ ok:false, error:String(e&&e.message||e) })); return true; }

  // ---- Phase 2: transparent caching (form submit 가로채기용) ----
  // path 슬롯에 'search:<page>' 사용. date 슬롯에 form value SHA-256 hash.
  if (msg.type === 'cacheGetSearch')   { cacheGet(msg.pathKey || 'search', msg.key).then(sendResponse); return true; }
  if (msg.type === 'cachePutSearch')   { cachePut(msg.pathKey || 'search', msg.key, msg.html).then(sendResponse); return true; }
  if (msg.type === 'cacheFetchSearch') { fetchUbdstore(msg.url).then(sendResponse); return true; }

  // ---- 계정 빠른 전환 오케스트레이션(팝업 → SW) ----
  if (msg.type === 'ubSwitchAccount') { startSwitch(msg).then(sendResponse).catch(e => sendResponse({ ok:false, error:String(e&&e.message||e) })); return true; }
  if (msg.type === 'ubCancelSwitch') { ubCancelSwitch(msg, sender).then(sendResponse).catch(e => sendResponse({ ok:false, error:String(e&&e.message||e) })); return true; }
  // 🔴 저장소 자가진단은 **반드시 SW 에서** 돈다. ubdstore 는 http 라 콘텐츠 스크립트에서는
  //   crypto.subtle 이 undefined 다(비보안 컨텍스트 — loader-integrity 설계문서에 실측 기록).
  //   SW·팝업만 보안 컨텍스트라 실제 복호화 검증이 가능하다.
  if (msg.type === 'ubAcctDiag') { ubAcctDiag().then(sendResponse).catch(e => sendResponse({ err:String(e&&e.message||e) })); return true; }

  // ---- 자동화 오케스트레이터 ----
  if (msg.type === 'ubAutoCreateJob')  { sendResponse(ubAutoCreateJob(msg, sender)); return false; }
  if (msg.type === 'ubAutoFrameReady') { ubAutoOnFrameReady(msg, sender).then(sendResponse).catch(e => sendResponse({ ok:false, error:String(e&&e.message||e) })); return true; }
  if (msg.type === 'ubAutoEndJob')     { sendResponse(ubAutoEndJob(msg.jobId, 'controller_end', sender)); return false; }

  //  주문 가져오기: SheetJS(952KB) 를 패널 첫 오픈 때만 MAIN 에 파일 주입(ISOLATED 는 eval 이 막혀 있어 MAIN 이어야 한다).
  if (msg.type === 'ubOiInjectXls') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId == null) { sendResponse({ ok: false, error: 'no tab' }); return false; }
    chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['vendor/xlsx.full.min.js', 'src/orderimport-xls.js'] })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
});

/* ---- transparent caching용 — ubdstore에서 단일 URL fetch ----
 *  v3.1.1 fix:
 *  - Bug B: 8초 AbortController timeout (이전엔 무한 대기로 "한참 로딩")
 *  - Bug C: Content-Type 우선 → UTF-8 mojibake(>5 replacement chars in 4KB)
 *    감지 시 EUC-KR 자동 fallback. 이전엔 fatal:false라 절대 fallback 안 됨.
 *  - Bug D: 빈 응답 판정을 1KB → t_list 마커 존재 + bytes>500 두 조건으로
 *    명확화 (template 오버헤드 큰 빈 결과 페이지의 false positive 방지).
 *  - 진단을 위해 decoder/bytes/status/aborted/elapsedMs 모두 응답에 포함.
 */
async function fetchUbdstore(url) {
  // 8초 → 20초로 확장 (v3.1.1 사용자 보고: 결과 수십~수백 record 검색 시 ubdstore
  // 자체 응답이 8초 이상 걸리는 케이스 빈발 → 캐시 미저장으로 fallback 자주 발생).
  const FETCH_TIMEOUT_MS = 20000;
  const ctrl = new AbortController();
  const t0 = Date.now();
  const tid = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      credentials: 'include',
      cache: 'no-cache',
      signal: ctrl.signal,
      redirect: 'follow'
    });
    clearTimeout(tid);
    const buf = await r.arrayBuffer();
    const bytes = buf.byteLength;

    // 인코딩 결정: Content-Type 헤더 우선 → UTF-8 mojibake 감지 → 기본 UTF-8
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    let decoder = 'utf-8';
    if (ct.includes('euc-kr') || ct.includes('ks_c_5601') || ct.includes('ksc5601')) {
      decoder = 'euc-kr';
    } else if (!ct.includes('utf-8') && bytes > 0) {
      // Content-Type에 charset 명시 없음 → UTF-8 디코더로 샘플 보고 mojibake 감지
      try {
        const sample = new TextDecoder('utf-8', { fatal: false })
          .decode(buf.slice(0, Math.min(4096, bytes)));
        const replCount = (sample.match(/�/g) || []).length;
        if (replCount > 5) decoder = 'euc-kr';
      } catch (_) {}
    }
    let html = '';
    try { html = new TextDecoder(decoder).decode(buf); }
    catch (_) {
      try { html = new TextDecoder(decoder === 'utf-8' ? 'euc-kr' : 'utf-8').decode(buf); } catch (__) {}
    }

    // 빈 응답 판정: t_list 마커가 본문에 존재하는지 + 최소 크기
    const hasResultsMarker = html.indexOf('class="t_list"') >= 0 || html.indexOf("class='t_list'") >= 0;
    const ok = r.ok && bytes > 500 && hasResultsMarker;

    return {
      ok, html, bytes, status: r.status,
      decoder, contentType: ct,
      elapsedMs: Date.now() - t0
    };
  } catch (e) {
    clearTimeout(tid);
    const aborted = e && e.name === 'AbortError';
    return {
      ok: false,
      error: aborted ? ('timeout after ' + FETCH_TIMEOUT_MS + 'ms') : String(e && e.message || e),
      aborted,
      elapsedMs: Date.now() - t0
    };
  }
}

function proxyJson(url, body, cb) {
  const init = body == null
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  fetch(url, init)
    .then(r => r.json().catch(() => ({ ok: false, error: '응답 파싱 실패' })))
    .then(j => cb({ ok: !!j.ok, result: j, body: j, error: j.error }))
    .catch(e => cb({ ok: false, error: String(e && e.message || e) }));
}

async function cacheGet(path, date) {
  try {
    const r = await fetch(`${CACHE_GET}?path=${encodeURIComponent(path)}&date=${encodeURIComponent(date)}`);
    const j = await r.json();
    return { ok: !!j.ok, hit: !!j.hit, entry: j.entry || null };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
async function cachePut(path, date, html) {
  try {
    const r = await fetch(CACHE_PUT, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, date, html }) });
    return await r.json();
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
async function sendTelemetry(payload) {
  try {
    const r = await fetch(TELE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}) });
    return await r.json();
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

/* ---- chunk 분할 ----------------------------------------------------------- */
function ymd(d) { return d.toISOString().slice(0, 10); }
function pad2(n) { return String(n).padStart(2, '0'); }
function* dateChunks(startISO, endISO, chunkDays) {
  // chunkDays = 1 → 하루씩. >1 → 시작일 + N-1까지 묶음.
  let s = new Date(startISO + 'T00:00:00');
  const end = new Date(endISO + 'T00:00:00');
  while (s <= end) {
    let e = new Date(s); e.setDate(s.getDate() + Math.max(1, chunkDays) - 1);
    if (e > end) e = end;
    yield { s: ymd(s), e: ymd(e) };
    s = new Date(e); s.setDate(e.getDate() + 1);
  }
}
/**
 * chunkDateRange → ubdstore URL 생성. 원본 url의 syear/sday/eyear/eday만 갈아끼움.
 */
function buildChunkUrl(baseUrl, s, e) {
  const u = new URL(baseUrl);
  const [sy, sm, sd] = s.split('-');
  const [ey, em, ed] = e.split('-');
  u.searchParams.set('syear', sy);   u.searchParams.set('smonth', sm); u.searchParams.set('sday', sd);
  u.searchParams.set('eyear', ey);   u.searchParams.set('emonth', em); u.searchParams.set('eday', ed);
  u.searchParams.set('reqPage', '1');
  return u.toString();
}

/* ---- 진행 통지 ------------------------------------------------------------ */
function sendProgress(tabId, payload) {
  try { chrome.tabs.sendMessage(tabId, { source: 'ub-bg', type: 'cacheProgress', ...payload }, () => void chrome.runtime.lastError); } catch (_) {}
}

/* ---- 본 작업: cacheSearch ------------------------------------------------- */
async function runCacheSearch(msg, sender) {
  const { path, url, startDate, endDate, chunkDays } = msg;
  const tabId = sender?.tab?.id;
  const t0 = Date.now();
  const chunks = [...dateChunks(startDate, endDate, chunkDays || 1)];
  const out = [];
  let hits = 0, miss = 0, savedMs = 0;
  let i = 0;
  for (const c of chunks) {
    i++;
    sendProgress(tabId, { phase: 'fetch', current: i, total: chunks.length, date: c.s });
    // 1. 캐시 조회 (chunk 시작일을 키로)
    const g = await cacheGet(path, c.s);
    if (g && g.hit && g.entry) {
      hits++;
      out.push({ date: c.s, hit: true, bytes: g.entry.sizeBytes || 0 });
      sendTelemetry({ type: 'cache_hit', path, date: c.s });
      continue;
    }
    // 2. miss → ubdstore fetch
    miss++;
    sendTelemetry({ type: 'cache_miss', path, date: c.s });
    const cu = buildChunkUrl(url, c.s, c.e);
    const ft0 = Date.now();
    let html = '', bytes = 0, ok = false;
    try {
      const r = await fetch(cu, { credentials: 'include', cache: 'no-cache' });
      const buf = await r.arrayBuffer();
      bytes = buf.byteLength;
      // 응답 인코딩 자동 디코딩(infoItemBarPrint와 동일 패턴: UTF-8 우선)
      try { html = new TextDecoder('utf-8', { fatal: false }).decode(buf); }
      catch (_) { html = new TextDecoder('euc-kr').decode(buf); }
      ok = r.ok && bytes > 1000;   // 200이라도 빈 응답(<1KB)이면 fail로 간주
    } catch (e) { ok = false; }
    const ftMs = Date.now() - ft0;
    if (ok) {
      await cachePut(path, c.s, html);
      sendTelemetry({ type: 'chunk_fetch', path, date: c.s, ms: ftMs, bytes });
      // 캐시 hit 됐다면 절약됐을 시간 = 이 chunk fetch 시간 (다음번엔 0초)
      savedMs += ftMs;
    }
    out.push({ date: c.s, hit: false, ok, ms: ftMs, bytes });
  }
  const totalMs = Date.now() - t0;
  sendTelemetry({ type: 'search_done', path, chunks: chunks.length, hits, miss, totalMs, savedMs });
  sendProgress(tabId, { phase: 'done', current: chunks.length, total: chunks.length });
  return { ok: true, chunks: out, totalMs, hits, miss, savedMs };
}

/* ---- 자동 갱신 체크 -------------------------------------------------------
 * ⚠ v3.0.1 부터 chrome.runtime.reload() 자동 호출 폐기.
 *   reload 시 진행 중인 인쇄/캐시 메시지가 끊겨 사용자 인쇄 실패 사례 발생.
 *   대신 새 버전 감지 시 chrome.action badge 'NEW' + storage 플래그만 세팅.
 *   실제 적용은: ①다음 chrome 재시작 시 폴더 manifest 자동 로드(압축해제 확장),
 *               ②사용자가 popup에서 "지금 적용" 클릭 시 reload (수동).
 *   매장 PC는 매일 chrome 켜고 끄므로 자연 적용.
 * SW가 idle 후 깨어날 때마다 fetch 호출도 폐기 — 알람과 onStartup만으로 충분.
 * ----------------------------------------------------------------------- */
async function checkUpdate() {
  try {
    const r = await fetch(REMOTE_SHELL + '?_=' + Date.now(), { cache: 'no-cache' });
    if (!r.ok) return;
    const remote = await r.json();
    const local = chrome.runtime.getManifest().version;
    if (remote.version && remote.version !== local) {
      console.log('[UB][bg] new shell version', remote.version, 'local', local, '(program sync → restart to apply)');
      // 프로그램(ExtSync)에 즉시 동기화 트리거 — 20분 타이머를 기다리지 않고 폴더를 갱신.
      // SW 는 웹페이지가 아니라 PNA/CORS 면제. 실패해도 무해(프로그램 타이머가 결국 처리).
      try { fetch('http://127.0.0.1:17600/ext/sync').catch(() => {}); } catch (_) {}
      try { chrome.action.setBadgeText({ text: 'NEW' }); } catch (_) {}
      try { chrome.action.setBadgeBackgroundColor({ color: '#35C5F0' }); } catch (_) {}

      // 데스크톱 알림 — 같은 버전으로 이미 알렸으면 skip(스팸 방지).
      chrome.storage.local.get({ ubUpdateNotifiedVer: '' }, (s) => {
        try {
          //  저장이 끝난 뒤 배지를 다시 계산 — 그 사이 입고 지연 갱신이 옛 값을 읽고 NEW 를 덮었을 수 있다(Luna R1 P2).
          chrome.storage.local.set({ ubUpdateAvailable: remote.version }, () => { void chrome.runtime.lastError; arrivalBadgeRefresh(); });
        } catch (_) {}
        if (s && s.ubUpdateNotifiedVer !== remote.version) {
          try {
            chrome.notifications.create('ub-update-' + remote.version, {
              type: 'basic',
              iconUrl: 'icons/icon128.png',
              title: '유비샵 확장 새 버전 v' + remote.version,
              message: '자동 동기화됨. 브라우저를 완전히 껐다 켜면 적용됩니다.',
              priority: 2,
              requireInteraction: true
            }, () => { void chrome.runtime.lastError; });
            chrome.storage.local.set({ ubUpdateNotifiedVer: remote.version });
          } catch (_) {}
        }
      });
    } else {
      try { chrome.action.setBadgeText({ text: '' }); } catch (_) {}
      try { chrome.storage.local.set({ ubUpdateAvailable: '', ubUpdateNotifiedVer: '' }); } catch (_) {}
      arrivalBadgeRefresh({ noUpdate: true });   // 업데이트 배지를 지운 자리에 입고 지연 건수 배지를 되살린다
    }
  } catch (e) { console.warn('[UB][bg] update check failed:', e && e.message); }
}

// v3.1.4: 알림 클릭 시 팝업 열기 힌트 — 실제 popup open 은 브라우저 정책상 불가하므로
// 알림 자체가 사용자 시선 유도. 클릭 시 알림 제거만.
try {
  chrome.notifications.onClicked.addListener((id) => {
    if (id && id.indexOf('ub-update-') === 0) {
      try { chrome.notifications.clear(id); } catch (_) {}
    }
  });
} catch (_) {}
chrome.runtime.onStartup.addListener(checkUpdate);
chrome.runtime.onInstalled.addListener(checkUpdate);
try {
  // 60분(이전 30분) 주기. fetch 1회만 + reload 없음.
  chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 60 });
  chrome.alarms.onAlarm.addListener(a => { if (a.name === UPDATE_ALARM) checkUpdate(); });
} catch (e) {}
// ★ SW 깨어날 때마다 호출하던 checkUpdate(); 즉시호출 제거 — onStartup/onInstalled/알람만.

/* =============================================================================
 *  계정 빠른 전환 오케스트레이터 (v3.3.0)
 *  ⚠ honsu114 는 CSP(script-src) 로 inline <script> 주입을 막는다 → content-script
 *    주입 방식은 로그아웃/로그인 함수 실행이 통째로 차단됨. 대신 확장 권한으로
 *    chrome.scripting.executeScript({world:'MAIN'}) 를 쓰면 페이지 CSP 무관하게
 *    페이지 전역 함수(link/login)를 직접 호출할 수 있다(= 이 파일이 SW인 이유).
 *
 *  6단계 흐름(사용자 확정): 현재화면 감지 → 로그아웃(홈=link('logout'), PMS=/logout.do)
 *    → honsu114 홈 로그아웃(이미면 skip) → login.ubs → 아이디/비번+login() → PMS 진입.
 *
 *  탭 로딩 완료(onUpdated complete)를 신호로 단계 전진. 상태는 storage(ubLoginFlow).
 * ========================================================================== */
const UB_LOGIN_URL = 'https://www.honsu114.com/mall/login.ubs';
const UB_WATCHDOG = 'ubWatchdog';
const ubLog = (...a) => { try { console.log('[UB][login]', ...a); } catch (_) {} };

/* ---- MAIN world 주입 함수(직렬화되어 페이지에서 실행, 외부변수 사용불가) ---- */
function UB_PROBE() {
  const q = s => document.querySelector(s);
  const pw = q('input[name="sysUser.fpasswd"]') || q('input[type=password]');
  const visStrict = (el) => {
    if (!el || !el.getClientRects().length || el.offsetParent === null) return false;
    const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
    if (!cs) return true;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const logout = [...document.querySelectorAll('a[href]')].find(a => {
    const t = (a.textContent || '').replace(/\s/g, ''); const h = a.getAttribute('href') || '';
    return /로그아웃|logout/i.test(t) || /logout|logoff|signout/i.test(h);
  });
  const pms = q('a.pms') || q('a[href*="pamasLogin.do" i]');
  const onPms = /(^|\.)ubshop\.biz$/i.test(location.hostname);
  // 🔴 가시성으로 캡차를 판정하면 안 된다(2026-08-05 라이브 측정).
  //   서버 원본 HTML 에는 캡차 컨테이너(#fwordcaptcha·#reCaptcha)가 숨겨져 있지 않고,
  //   $(document).ready 안의 $(...).hide() 가 나중에 숨긴다. probe 가 그보다 먼저 돌면
  //   캡차가 "실제로 보이는" 상태라 오탐이 난다 — 화면엔 아무것도 없는데 전환이 중단됐다.
  //   사이트의 로그인 함수도 #fcount 로만 캡차를 요구한다:
  //     if($("#fcount").val()!="0" && $("#fcaptcha").val()=="") { alert(...) }
  //   이 사이트는 비밀번호가 틀렸을 때만 캡차를 띄우므로, 저장된 자격증명으로 전환하는
  //   경로에서 fcount 는 정상적으로 "0" 이다.
  const fcEl = q('#fcount') || q('input[name="comSysLoginCheck.fcount"]');
  const fcount = fcEl ? String(fcEl.value == null ? '' : fcEl.value).trim() : null;
  let captcha;
  if (fcount !== null) {
    captcha = fcount !== '' && fcount !== '0';   // 사이트 기준: 실패 횟수가 0 이 아니면 캡차 필요
  } else {
    // #fcount 를 못 찾았다 = 페이지 구조가 바뀌었다. 그때만 가시성 폴백을 쓴다.
    captcha = visStrict(q('input[name="sysUser.fcaptcha"]')) || visStrict(q('iframe[src*="recaptcha/api2/bframe" i]'));
  }
  if (captcha) { try { console.log('[UB][login] captcha-gate', { fcount, byFallback: fcount === null }); } catch (e) {} }
  // 로그인된 홈의 현재 계정 표시(li.user "쇼핑몰 님" 등) → "님" 접미사·중복공백 제거.
  // PMS 관리자 화면 등 표시 요소가 없으면 '' (비교 불가로 안전하게 일반 진행).
  const u = q('li.user') || q('.user');
  const loginName = u ? (u.textContent || '').replace(/\s*님\s*$/, '').replace(/\s+/g, ' ').trim() : '';
  const hasForm = !!(pw && pw.form);
  // 진단 — 로그인 페이지(폼 존재)에 도달했음을 F12 콘솔에 남긴다.
  if (hasForm) { try { console.log('[UB][login] reached-login', { path: location.pathname }); } catch (e) {} }
  return { url: location.href, host: location.hostname, path: location.pathname,
    hasForm, hasLogout: !!logout, hasPms: onPms, pmsHref: pms ? pms.href : null, captcha: !!captcha, loginName, ambiguous: false };
}
function UB_DO_LOGOUT() {
  const before = String(location.href || '');
  try {
    if (typeof link === 'function') {
      link('logout');
      const after = String(location.href || '');
      if (after !== before) return { via: 'link', navigated: true, href: after };
    }
  } catch (e) {}
  // location.href 는 동기 갱신되지 않으므로 이 폴백은 사실상 항상 실행된다.
  // 앵커 href 가 javascript:link('logout') 이면 link('logout') 이 두 번 불리지만 의도된 것이다.
  // 로그아웃은 멱등하고 link() 단독 호출이 무효였던 실측(2026-08-05) 때문에 사용자와 동일한 앵커 click 을 반드시 태운다.
  // 중복 호출 제거를 이유로 link() 뒤에서 조기 반환하지 마라. 그것이 원래 버그다.
  const a = [...document.querySelectorAll('a[href]')].find(x => {
    const t = (x.textContent || '').replace(/\s/g, ''); const h = x.getAttribute('href') || '';
    return /로그아웃|logout/i.test(t) || /logout/i.test(h);
  });
  if (a) {
    const attempted = a.getAttribute('href') || '';
    try {
      a.click();
      const after = String(location.href || '');
      return { via: 'href', navigated: after !== before, href: after !== before ? after : attempted };
    } catch (e) {}
  }
  return { via: 'none', navigated: false, href: '' };
}

function UB_SWITCH_OVERLAY(state) {
  const id = 'ub-switch-overlay';
  let root = document.getElementById(id);
  if (!root) {
    root = document.createElement('section');
    root.id = id;
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.style.cssText = 'all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;box-sizing:border-box;width:300px;max-width:calc(100vw - 32px);padding:14px;background:#ffffff;color:#111827;border:1px solid #d1d5db;border-radius:12px;box-shadow:0 8px 24px rgba(15,23,42,0.18);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:13px;font-style:normal;font-weight:400;line-height:1.45;letter-spacing:normal;text-align:left;text-decoration:none;text-transform:none;white-space:normal;pointer-events:auto;';

    const title = document.createElement('div');
    title.id = 'ub-switch-overlay-title';
    title.style.cssText = 'all:initial;display:block;box-sizing:border-box;margin:0 0 4px 0;padding:0;color:#111827;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;font-style:normal;font-weight:700;line-height:1.4;letter-spacing:normal;text-align:left;white-space:normal;';
    root.appendChild(title);

    const detail = document.createElement('div');
    detail.id = 'ub-switch-overlay-detail';
    detail.style.cssText = 'all:initial;display:block;box-sizing:border-box;margin:0;padding:0;color:#374151;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;font-style:normal;font-weight:500;line-height:1.45;letter-spacing:normal;text-align:left;white-space:normal;';
    root.appendChild(detail);

    const slow = document.createElement('div');
    slow.id = 'ub-switch-overlay-slow';
    slow.style.cssText = 'all:initial;display:none;box-sizing:border-box;margin:6px 0 0 0;padding:0;color:#b45309;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;font-style:normal;font-weight:700;line-height:1.4;letter-spacing:normal;text-align:left;white-space:normal;';
    slow.textContent = '예상보다 오래 걸립니다';
    root.appendChild(slow);

    const note = document.createElement('div');
    note.id = 'ub-switch-overlay-note';
    note.style.cssText = 'all:initial;display:block;box-sizing:border-box;margin:8px 0 0 0;padding:8px;background:#f3f4f6;color:#4b5563;border:0;border-radius:7px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:11px;font-style:normal;font-weight:400;line-height:1.4;letter-spacing:normal;text-align:left;white-space:normal;';
    note.textContent = '취소해도 이미 진행된 로그아웃·로그인 상태는 되돌리지 않습니다.';
    root.appendChild(note);

    const actions = document.createElement('div');
    actions.style.cssText = 'all:initial;display:flex;box-sizing:border-box;gap:8px;margin:10px 0 0 0;padding:0;align-items:center;justify-content:flex-end;';
    const cancel = document.createElement('button');
    cancel.id = 'ub-switch-overlay-cancel';
    cancel.type = 'button';
    cancel.style.cssText = 'all:initial;display:inline-block;box-sizing:border-box;margin:0;padding:7px 10px;background:#ffffff;color:#374151;border:1px solid #9ca3af;border-radius:7px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;font-style:normal;font-weight:700;line-height:1.2;letter-spacing:normal;text-align:center;white-space:nowrap;cursor:pointer;';
    cancel.textContent = '취소';
    actions.appendChild(cancel);
    const manual = document.createElement('button');
    manual.id = 'ub-switch-overlay-manual';
    manual.type = 'button';
    manual.style.cssText = 'all:initial;display:inline-block;box-sizing:border-box;margin:0;padding:7px 10px;background:#2563eb;color:#ffffff;border:1px solid #2563eb;border-radius:7px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;font-style:normal;font-weight:700;line-height:1.2;letter-spacing:normal;text-align:center;white-space:nowrap;cursor:pointer;';
    manual.textContent = '직접 로그인';
    actions.appendChild(manual);
    root.appendChild(actions);
    (document.body || document.documentElement).appendChild(root);
  }

  root.__ubSwitchState = state || {};
  const render = () => {
    const current = root.__ubSwitchState || {};
    const phases = {
      start: '전환 시작', loggingOut: '로그아웃 중', toLogin: '로그인 화면으로 이동 중',
      submitted: '로그인 제출됨 · 결과 확인 중', enteringPms: 'PMS 진입 중'
    };
    const base = Number.isFinite(current.startedAt) ? current.startedAt : Date.now();
    const ageMs = Math.max(0, Date.now() - base);
    const title = document.getElementById('ub-switch-overlay-title');
    const detail = document.getElementById('ub-switch-overlay-detail');
    const slow = document.getElementById('ub-switch-overlay-slow');
    if (title) title.textContent = (phases[current.phase] || '계정 전환 중') + ' · ' + Math.floor(ageMs / 1000) + '초 경과';
    if (detail) detail.textContent = '대상 계정: ' + (current.targetAlias || '알 수 없음');
    if (slow) slow.style.display = ageMs > 20000 ? 'block' : 'none';
  };
  render();
  if (!root.__ubSwitchTimer) root.__ubSwitchTimer = setInterval(render, 1000);
  return { id, created: true };
}

function UB_BIND_SWITCH_OVERLAY(flowId) {
  const bind = (id, mode) => {
    const button = document.getElementById(id);
    if (!button || button.__ubSwitchBoundFlowId === flowId) return;
    button.__ubSwitchBoundFlowId = flowId;
    button.addEventListener('click', () => {
      if (mode === 'manual') {
        const root = document.getElementById('ub-switch-overlay');
        if (root) root.style.display = 'none';
      }
      try {
        const result = chrome.runtime.sendMessage({ source: 'ub', type: 'ubCancelSwitch', flowId, mode });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (e) {}
    });
  };
  bind('ub-switch-overlay-cancel', 'cancel');
  bind('ub-switch-overlay-manual', 'manual');
}

function UB_REMOVE_SWITCH_OVERLAY() {
  const root = document.getElementById('ub-switch-overlay');
  if (!root) return { removed: false };
  if (root.__ubSwitchTimer) clearInterval(root.__ubSwitchTimer);
  root.remove();
  return { removed: true };
}
function UB_FILL_LOGIN(userid, pw) {
  const q = s => document.querySelector(s);
  const idEl = q('input[name="sysUser.fuserid"]');
  const pwEl = q('input[name="sysUser.fpasswd"]');
  const nativeSet = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const fire = (el) => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  // 네이티브 value setter 로 값을 넣고(브라우저 value 추적 우회) input·change 를 버블로 발사(페이지 인식).
  const set = (el, v) => {
    try { el.setAttribute('autocomplete', 'off'); } catch (e) {}
    try { nativeSet.call(el, v); } catch (e) { el.value = v; }
    fire(el);
  };
  // P1-3(공동검수 2026-07-22): probe 의 hasForm 은 제네릭 input[type=password] 로도 true 지만, 여기선
  //  정확명(sysUser.fuserid/fpasswd)만 다룬다. 정확명 두 필드가 없거나 서로 다른 form 이면 채우지도
  //  제출하지도 않는다(fail-closed) — 크롬이 남긴 이전 자격증명이 엉뚱한 폼으로 제출되는 것 차단.
  if (!idEl || !pwEl || !idEl.form || idEl.form !== pwEl.form) {
    try { console.log('[UB][login] fill-abort(fields)', { hasId: !!idEl, hasPw: !!pwEl,
      sameForm: !!(idEl && pwEl && idEl.form && idEl.form === pwEl.form) }); } catch (e) {}
    return { okId: false, okPw: false, via: '', submitted: false, reason: 'fields_missing' };
  }
  // Chrome 저장 비밀번호 자동완성이 값을 이전 계정으로 되돌리는 걸 막는다: form autocomplete off + set.
  try { idEl.form.setAttribute('autocomplete', 'off'); } catch (e) {}
  set(idEl, userid);
  set(pwEl, pw);
  // P1-2(공동검수): 제출 직전 id·pw 를 '함께' 재확정한다(ID 만 재확정하면 자동완성이 되돌린 비번이
  //  제출된다). 그리고 read-back 으로 실제 input 값이 대상과 일치하는지 검증한다.
  try { nativeSet.call(idEl, userid); } catch (e) { idEl.value = userid; }
  try { nativeSet.call(pwEl, pw); } catch (e) { pwEl.value = pw; }
  fire(idEl); fire(pwEl);
  const okId = idEl.value === userid;
  const okPw = pwEl.value === pw;
  // 진단(비밀번호 값은 절대 로그하지 않는다 — 길이만). F12 로그인 페이지 콘솔에서 어느 계정으로 채웠는지 확인.
  try { console.log('[UB][login] fill', { okId, okPw, useridPrefix: String(userid).slice(0, 4), pwLen: String(pw).length }); } catch (e) {}
  // read-back 실패 → 어떤 제출 경로(login()/버튼/form.submit)도 호출하지 않는다(fail-closed). 자동완성이
  //  되돌린 값으로 로그인해 엉뚱한 계정을 '성공'으로 학습(fsm bootstrap)하는 것까지 차단한다.
  if (!okId || !okPw) {
    try { console.log('[UB][login] submit-abort(readback)', { okId, okPw }); } catch (e) {}
    return { okId, okPw, via: '', submitted: false, reason: 'readback_mismatch' };
  }
  // ⚠ 잔여(미해결, 2026-07-22 공동검수 P1-2): login() 이 비동기(invisible reCAPTCHA 콜백 등)로 반환한
  //  뒤 직접 form.submit() 하면, 그 사이 자동완성이 되돌린 값을 여기서 막지 못한다 — 직접 form.submit()
  //  은 'submit' 이벤트를 발생시키지 않으므로 이벤트 리스너로는 못 잡는다(cache-intercept.js 참조).
  //  실제 login() 의 최종 제출 기전(동기 form.submit / requestSubmit / AJAX)은 라이브 조사가 필요하다.
  //  현재는 위 동기 read-back 으로 흔한 케이스만 닫았고, 진단 로그로 잔여 오작동을 관측한다.
  let via = '';
  let submitted = false;
  try {
    if (typeof login === 'function') { login(); via = 'login()'; submitted = true; }
  } catch (e) { via = 'login_error'; }
  if (!submitted) {
    const btn = document.querySelector('a.btn_submit, [onclick*="login" i]');
    if (btn) {
      try { btn.click(); via += '|btn'; submitted = true; } catch (e) { via += '|btn_error'; }
    } else {
      try { pwEl.form.submit(); via += '|submit'; submitted = true; } catch (e) { via += '|submit_error'; }
    }
  }
  try { console.log('[UB][login] submit', { via, useridPrefix: String(userid).slice(0, 4) }); } catch (e) {}
  return submitted
    ? { okId, okPw, via, submitted: true }
    : { okId, okPw, via, submitted: false, reason: 'login_not_submitted' };
}

/* ---- exec / 상태 / 복호화 ---- */
async function ubExec(tabId, func, args) {
  try {
    const frames = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args: args || [] });
    if (!frames || !frames.length) return { ok: false, reason: 'no_result' };
    return { ok: true, value: frames[0].result };
  } catch (e) {
    ubLog('exec 실패', e && e.message);
    return { ok: false, reason: 'exec_failed' };
  }
}
async function ubShowSwitchOverlay(flow) {
  if (!flow || !flow.active || flow.tabId == null) return;
  try {
    await ubExec(flow.tabId, UB_SWITCH_OVERLAY, [{
      phase: flow.phase,
      startedAt: flow.startedAt,
      targetAlias: flow.targetAlias || flow.targetLoginName || flow.accountId || '',
      flowId: flow.flowId
    }]);
    await chrome.scripting.executeScript({
      target: { tabId: flow.tabId },
      world: 'ISOLATED',
      func: UB_BIND_SWITCH_OVERLAY,
      args: [flow.flowId]
    });
  } catch (_) {}
  try {
    const current = await ubGetFlow();
    if (!current || current.active !== true || current.flowId !== flow.flowId) {
      await ubRemoveSwitchOverlay(flow.tabId);
    }
  } catch (_) {}
}
async function ubRemoveSwitchOverlay(tabId) {
  if (tabId == null) return;
  try { await ubExec(tabId, UB_REMOVE_SWITCH_OVERLAY); } catch (_) {}
}
const ubGetFlow = async () => (await chrome.storage.local.get('ubLoginFlow')).ubLoginFlow;
const ubSetFlow = (f) => chrome.storage.local.set({ ubLoginFlow: f });
// 표시명 비교용 정규화(공백 접기·소문자화). loginName 저장/비교에 공통 사용.
const ubNormName = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
// 대상 계정의 loginName 필드를 갱신해 저장(실패해도 흐름은 계속).
async function ubSaveLoginName(accountId, loginName) {
  try {
    const { ubAccounts } = await chrome.storage.local.get('ubAccounts');
    const list = ubAccounts || [];
    // 같은 규칙을 쓴다 — 여기도 종전엔 loginName 이 userid 를 가려서, 한 번 저장된 뒤로는
    // 대상 계정을 다시 찾지 못하고 갱신이 조용히 건너뛰어졌다.
    const acc = list.find(a => ubMatchAccount(a, accountId));
    if (!acc || acc.loginName === loginName) return;
    acc.loginName = loginName;
    await chrome.storage.local.set({ ubAccounts: list });
  } catch (e) { ubLog('loginName 저장 실패', e && e.message); }
}
async function ubVaultKey() {
  const { ubLoginSalt } = await chrome.storage.local.get('ubLoginSalt');
  if (!ubLoginSalt) return null;
  const salt = Uint8Array.from(atob(ubLoginSalt), c => c.charCodeAt(0));
  const pass = new TextEncoder().encode('ubshop-acct-vault-v2');
  const base = await crypto.subtle.importKey('raw', pass, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}
// 🔴 계정 조회는 id · userid · loginName 을 **모두** 후보로 본다.
//   종전엔 `a.loginName || a.userid` 로 **둘 중 하나만** 비교했다. loginName 은 첫 전환이
//   성공한 뒤 ubSaveLoginName 이 저장하는데, startSwitch 는 flow.accountId 에 **userid** 를
//   넣는다. 그래서 loginName 이 저장된 순간부터 로그인 폼 단계의 재조회
//   ubAccount(flow.accountId=userid) 가 매번 실패했다 — "처음엔 되고 그 뒤로 안 됨" 의 정체다.
//   (예: loginName "홍해진" vs userid "홍해진@디102" → 종전 규칙은 userid 를 안 본다.)
//   빈 문자열은 비교하지 않는다 — 안 그러면 loginName 이 없는 계정이 전부 걸린다.
function ubMatchAccount(a, id) {
  if (!a) return false;
  if (a.id === id) return true;
  const want = ubNormName(id);
  if (!want) return false;
  return ubNormName(a.userid) === want || ubNormName(a.loginName) === want;
}
async function ubAccount(id) {
  const { ubAccounts } = await chrome.storage.local.get('ubAccounts');
  return (ubAccounts || []).find(a => ubMatchAccount(a, id));
}
// 계정 저장소 자가진단 — "계정은 보이는데 전환만 실패" 의 원인을 한 번에 가른다.
// 🔴 비밀은 노출하지 않는다: 복호화를 **시도만** 하고 평문은 즉시 버리며, 남기는 것은
//   존재 여부·길이·성공 boolean 뿐이다. 이 함수는 SW(보안 컨텍스트)에서만 의미가 있다.
async function ubAcctDiag() {
  const out = { accounts: 0, saltPresent: false, saltLen: 0, ids: [], items: [], decrypt: [] };
  try {
    const d = await chrome.storage.local.get(['ubAccounts', 'ubLoginSalt']);
    const accs = (d && d.ubAccounts) || [];
    const salt = (d && d.ubLoginSalt) || '';
    out.accounts = accs.length;
    out.saltPresent = !!salt;
    out.saltLen = salt.length;
    // id 는 전환 요청이 계정을 찾는 열쇠라 앞부분만 남긴다(account_missing 진단용).
    out.ids = accs.map((a) => String(a.id || '').slice(0, 6));
    out.items = accs.map((a) => ({
      alias: a.alias || '',
      hasPwEnc: !!a.pwEnc,
      ivLen: a.pwEnc ? String(a.pwEnc.iv || '').length : 0,
      ctLen: a.pwEnc ? String(a.pwEnc.ct || '').length : 0,
      loginName: a.loginName || ''
    }));
    if (salt && accs.length) {
      for (const a of accs) {
        let ok = false;
        try { await ubDecrypt(a); ok = true; } catch (_) {}   // 평문은 받지 않는다
        out.decrypt.push(ok);
      }
    }
  } catch (e) { out.err = String((e && e.message) || e); }
  try {
    const { ubLoginFlow } = await chrome.storage.local.get('ubLoginFlow');
    out.flow = ubLoginFlow ? {
      active: !!ubLoginFlow.active,
      phase: ubLoginFlow.phase,
      startedAt: ubLoginFlow.startedAt,
      enteredAt: ubLoginFlow.enteredAt,
      ageMs: Date.now() - (ubLoginFlow.enteredAt || ubLoginFlow.startedAt || Date.now()),
      lastFailureCode: ubLoginFlow.lastFailureCode || null,
      terminalReason: ubLoginFlow.terminalReason || null,
      attempts: ubLoginFlow.attempts || null
    } : null;
  } catch (_) { out.flow = null; }
  // watchdog 예약 여부는 탭 이벤트를 놓친 뒤에도 복구 고리가 남아 있는지 보여준다.
  try { const al = await chrome.alarms.get(UB_WATCHDOG); out.watchdogScheduled = !!al; }
  catch (_) { out.watchdogScheduled = null; }
  return out;
}

async function ubDecrypt(acc) {
  const key = await ubVaultKey(); if (!key) throw new Error('no key');
  const o = acc.pwEnc; const iv = Uint8Array.from(atob(o.iv), c => c.charCodeAt(0)); const ct = Uint8Array.from(atob(o.ct), c => c.charCodeAt(0));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
}

/* ---- 관측 기반 단계 진행 ---- */
const _ubStepTimer = {};
const _ubStepInFlight = {};
let _ubActiveFlowId = null;

function ubArmWatchdog() {
  try { chrome.alarms.create(UB_WATCHDOG, { periodInMinutes: 0.5 }); } catch (_) {}
}

function ubClearWatchdog() {
  try { chrome.alarms.clear(UB_WATCHDOG); } catch (_) {}
}

// side effect 직후 SW가 살아 있는 동안 빠르게 재탐침한다. 이 타이머가 유실돼도
// 30초 watchdog이 복구하며, ubStep의 in-flight/flowId 가드가 중복·구형 호출을 거른다.
function ubQuickRepoll(tabId, flowId) {
  [1000, 2000, 4000].forEach((ms) => {
    setTimeout(() => { try { ubStep(tabId, flowId); } catch (_) {} }, ms);
  });
}

// 로그아웃 단계에서 기다리는 동안 1초 뒤 한 번 더 확인한다. 예약은 늘 하나만 둔다.
let _ubLogoutTimer = null;
function ubLogoutRepoll(tabId, flowId) {
  if (_ubLogoutTimer) clearTimeout(_ubLogoutTimer);
  _ubLogoutTimer = setTimeout(() => {
    _ubLogoutTimer = null;
    try { ubStep(tabId, flowId); } catch (_) {}
  }, 1000);
}

function ubFlowId(now) {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : now + '-' + Math.random().toString(36).slice(2);
}

function ubObservedPage(probe) {
  let url = '';
  try { const u = new URL(probe.url); url = u.origin + u.pathname; } catch (_) {}
  return {
    url,
    host: probe.host,
    signals: {
      hasForm: probe.hasForm,
      hasLogout: probe.hasLogout,
      hasPms: probe.hasPms,
      captcha: probe.captcha,
      ambiguous: probe.ambiguous
    }
  };
}

function ubTransition(flow, decision, now) {
  const from = flow.phase;
  if (['logout', 'navigateLogin', 'fillLogin', 'navigatePms'].includes(decision.action)) {
    // 로그아웃 재시도는 따로 센다 — 같은 칸에 세면 뒤이은 로그인 화면 이동이 시도 상한에 걸린다.
    const key = decision.action === 'logout' && from === 'loggingOut' ? 'logoutRetry' : from;
    flow.attempts[key] = (flow.attempts[key] || 0) + 1;
  }
  if (decision.setSubmittedFor) flow.submittedFor = decision.setSubmittedFor;
  if (decision.nextPhase && decision.nextPhase !== from) {
    flow.phase = decision.nextPhase;
    flow.enteredAt = now;
  }
  flow.lastTransition = { from, to: flow.phase, at: now, reason: decision.action };
}

async function ubTerminal(flow, phase, failureCode, terminalReason, now) {
  if (_ubActiveFlowId && _ubActiveFlowId !== flow.flowId) return;
  const from = flow.phase;
  flow.active = false;
  flow.phase = phase;
  flow.enteredAt = now;
  flow.lastFailureCode = failureCode || null;
  flow.terminalReason = terminalReason || failureCode || 'completed';
  flow.lastTransition = { from, to: phase, at: now, reason: flow.terminalReason };
  await ubSetFlow(flow);
  ubClearWatchdog();
  await ubRemoveSwitchOverlay(flow.tabId);
}

async function ubForeignProbe(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const u = new URL(tab && tab.url || '');
    if (/(^|\.)(ubshop\.biz|honsu114\.com)$/i.test(u.hostname)) return null;
    return normalizeProbe({
      host: u.hostname, url: u.href, path: u.pathname,
      hasForm: false, hasLogout: false, hasPms: false, pmsHref: null,
      captcha: false, loginName: '', ambiguous: false
    });
  } catch (_) { return null; }
}

async function ubUpgradeFlow(flow) {
  if (flow.flowId && flow.attempts && Number.isFinite(flow.enteredAt) && Number.isFinite(flow.startedAt)) return flow;
  const now = Date.now();
  const legacyPhase = { loggingout: 'loggingOut', tologin: 'toLogin' };
  flow.phase = legacyPhase[flow.phase] || flow.phase;
  flow.flowId = flow.flowId || ubFlowId(now);
  flow.enteredAt = Number.isFinite(flow.enteredAt) ? flow.enteredAt : now;
  flow.startedAt = Number.isFinite(flow.startedAt) ? flow.startedAt : flow.enteredAt;
  flow.attempts = flow.attempts || {};
  const acc = await ubAccount(flow.accountId);
  if (_ubActiveFlowId && _ubActiveFlowId !== flow.flowId) return null;
  if (acc) {
    flow.accountId = acc.userid;
    flow.targetLoginName = acc.loginName || null;
    flow.targetAlias = acc.alias || acc.loginName || acc.userid;
  }
  if (flow.submittedFor == null) flow.submittedFor = flow.phase === 'submitted' ? flow.accountId : null;
  if (!Object.prototype.hasOwnProperty.call(flow, 'lastObservedPage')) flow.lastObservedPage = null;
  if (!Object.prototype.hasOwnProperty.call(flow, 'lastTransition')) flow.lastTransition = null;
  if (!Object.prototype.hasOwnProperty.call(flow, 'lastFailureCode')) flow.lastFailureCode = null;
  if (!Object.prototype.hasOwnProperty.call(flow, 'terminalReason')) flow.terminalReason = null;
  await ubSetFlow(flow);
  return flow;
}

async function ubApplyDecision(flow, probe, decision, now) {
  if (_ubActiveFlowId !== flow.flowId) return;
  flow.lastObservedPage = ubObservedPage(probe);

  if (['navigatePms', 'succeed', 'skip'].includes(decision.action) && probe.loginName
      && decision.terminalReason !== 'target_login_bootstrapped') {
    await ubSaveLoginName(flow.accountId, probe.loginName);
    if (_ubActiveFlowId !== flow.flowId) return;
  }

  if (decision.action === 'wait') {
    await ubSetFlow(flow);
    ubArmWatchdog();
    if (flow.phase === 'loggingOut') ubLogoutRepoll(flow.tabId, flow.flowId);
    return;
  }
  if (decision.action === 'fail') {
    if (_ubActiveFlowId !== flow.flowId) return;
    await ubTerminal(flow, 'failed', decision.failureCode, decision.terminalReason, now);
    return;
  }
  if (decision.action === 'succeed' || decision.action === 'skip') {
    await ubTerminal(flow, 'done', null, decision.terminalReason, now);
    return;
  }

  if (decision.action === 'fillLogin') {
    const acc = await ubAccount(flow.accountId);
    // 🔴 계정을 못 찾은 것과 복호화가 깨진 것은 **원인도 조치도 다르다**. 종전엔 둘 다
    //   failureCode 'decrypt_fail' 로 보내 화면에 똑같이 "계정 정보 복호화 실패" 로 떴고,
    //   그래서 실제로는 계정 조회가 실패한 경우에도 열쇠 문제를 의심하게 됐다.
    //   popup 의 상태 문구 표에 account_missing('계정 정보를 찾을 수 없음')이 이미 있는데
    //   그 코드를 아무도 보내지 않고 있었다.
    if (!acc) { await ubTerminal(flow, 'failed', 'account_missing', 'account_missing', now); return; }
    // 진단 — 채우려는 대상 계정이 팝업이 요청한 target 인지 확인(이전 계정 아님).
    ubLog('target', { phase: flow.phase, requested: flow.accountId, useridPrefix: String(acc.userid).slice(0, 4) });
    let pw = '';
    try {
      try { pw = await ubDecrypt(acc); }
      catch (_) { await ubTerminal(flow, 'failed', 'decrypt_fail', 'decrypt_fail', now); return; }
      if (_ubActiveFlowId !== flow.flowId) return;
      ubTransition(flow, decision, now);
      await ubSetFlow(flow);
      if (_ubActiveFlowId !== flow.flowId) return;
      await ubShowSwitchOverlay(flow);
      if (_ubActiveFlowId !== flow.flowId) return;
      ubArmWatchdog();
      const exec = await ubExec(flow.tabId, UB_FILL_LOGIN, [acc.userid, pw]);
      if (_ubActiveFlowId !== flow.flowId) return;
      if (!exec.ok) { await ubTerminal(flow, 'failed', 'login_injection_failed', exec.reason, Date.now()); return; }
      const fill = exec.value;
      if (!fill || fill.submitted !== true) {
        const code = (fill && fill.reason) || 'login_not_submitted';
        await ubTerminal(flow, 'failed', code, code, Date.now());
        return;
      }
      ubQuickRepoll(flow.tabId, flow.flowId);
    } finally { pw = ''; }
    return;
  }

  if (_ubActiveFlowId !== flow.flowId) return;
  const logoutRetry = decision.action === 'logout' && flow.phase === 'loggingOut';
  ubTransition(flow, decision, now);
  await ubSetFlow(flow);
  if (_ubActiveFlowId !== flow.flowId) return;
  await ubShowSwitchOverlay(flow);
  if (_ubActiveFlowId !== flow.flowId) return;
  ubArmWatchdog();
  if (decision.action === 'logout') {
    const exec = await ubExec(flow.tabId, UB_DO_LOGOUT);
    if (_ubActiveFlowId !== flow.flowId) return;
    // 재시도는 화면이 넘어가는 순간과 겹칠 수 있다. 못 눌렀어도 끝내지 말고 새 화면을 다시 본다.
    if (logoutRetry) ubLogoutRepoll(flow.tabId, flow.flowId);
    else if (!exec.ok) await ubTerminal(flow, 'failed', 'logout_injection_failed', exec.reason, Date.now());
    else if (exec.value && exec.value.via === 'none') {
      await ubTerminal(flow, 'failed', 'logout_no_effect', 'logout_no_effect', Date.now());
    }
    else ubQuickRepoll(flow.tabId, flow.flowId);
  } else if (decision.action === 'navigateLogin' || (decision.action === 'navigatePms' && probe.pmsHref)) {
    const url = decision.action === 'navigateLogin' ? UB_LOGIN_URL : probe.pmsHref;
    try {
      await chrome.tabs.update(flow.tabId, { url });
      ubQuickRepoll(flow.tabId, flow.flowId);
    }
    catch (_) {
      if (_ubActiveFlowId !== flow.flowId) return;
      await ubTerminal(flow, 'failed', 'tab_gone', 'tab_gone', Date.now());
    }
  }
}

async function ubStep(tabId, expectedFlowId) {
  const stepKey = expectedFlowId || 'tab-' + tabId;
  const prior = _ubStepInFlight[stepKey];
  if (prior && Date.now() - prior.startedAt <= 45000) return;
  const inFlight = { startedAt: Date.now() };
  _ubStepInFlight[stepKey] = inFlight;
  let flow = null;
  try {
    flow = await ubGetFlow();
    if (!flow || !flow.active || flow.tabId !== tabId) return;
    if (expectedFlowId && flow.flowId !== expectedFlowId) return;
    if (!flow.flowId) flow.flowId = ubFlowId(Date.now());
    if (_ubActiveFlowId && _ubActiveFlowId !== flow.flowId) return;
    _ubActiveFlowId = flow.flowId;
    flow = await ubUpgradeFlow(flow);
    if (!flow || _ubActiveFlowId !== flow.flowId) return;
    if (!expectedFlowId) expectedFlowId = flow.flowId;
    ubArmWatchdog();

    let probe = await ubForeignProbe(tabId);
    if (!probe) {
      const exec = await ubExec(tabId, UB_PROBE);
      probe = normalizeProbe(exec.ok ? exec.value : null);
    }

    flow = await ubGetFlow();
    if (!flow || !flow.active || flow.tabId !== tabId || flow.flowId !== expectedFlowId) return;
    const now = Date.now();
    const decision = decide(flow, probe, now);
    await ubApplyDecision(flow, probe, decision, now);
  } catch (e) {
    ubLog('오케스트레이터 오류', e && e.message);
    try {
      const latest = await ubGetFlow();
      if (latest && latest.active && latest.tabId === tabId
          && (!expectedFlowId || latest.flowId === expectedFlowId)) {
        _ubActiveFlowId = latest.flowId;
        await ubTerminal(latest, 'failed', 'orchestrator_error', 'orchestrator_error', Date.now());
      }
    } catch (terminalError) {
      ubLog('오케스트레이터 오류 기록 실패', terminalError && terminalError.message);
      ubClearWatchdog();
    }
  } finally {
    if (_ubStepInFlight[stepKey] === inFlight) delete _ubStepInFlight[stepKey];
  }
}

async function ubOnWatchdogAlarm(alarm) {
  if (!alarm || alarm.name !== UB_WATCHDOG) return;
  const flow = await ubGetFlow();
  // 플로우가 없거나 끝났으면 알람을 스스로 끈다.
  if (!flow || !flow.active) { ubClearWatchdog(); return; }
  await ubStep(flow.tabId, flow.flowId);
}

async function startSwitch(msg, isCancelled) {
  const tabId = msg.tabId;
  if (tabId == null) return { ok: false, error: 'no tab' };
  const acc = await ubAccount(msg.accountId);
  if (isCancelled && isCancelled()) return { ok: false, error: 'cancelled' };
  if (!acc) return { ok: false, error: 'account not found' };
  // 진단 — 팝업이 요청한 accountId 가 어느 계정으로 해석됐는지 확인(전환 대상 = target).
  ubLog('target', { requested: msg.accountId, useridPrefix: String(acc.userid).slice(0, 4), loginName: acc.loginName || null });
  const now = Date.now();
  const flow = {
    active: true,
    flowId: ubFlowId(now),
    accountId: acc.userid,
    targetLoginName: acc.loginName || null,
    targetAlias: acc.alias || acc.loginName || acc.userid,
    tabId,
    phase: 'start',
    enteredAt: now,
    startedAt: now,
    attempts: {},
    submittedFor: null,
    lastObservedPage: null,
    lastTransition: null,
    lastFailureCode: null,
    terminalReason: null
  };
  _ubActiveFlowId = flow.flowId;
  await ubSetFlow(flow);
  if (isCancelled && isCancelled()) { await ubTerminal(flow, 'failed', 'user_cancelled', 'user_cancelled', Date.now()); return { ok: false, error: 'cancelled' }; }
  await ubShowSwitchOverlay(flow);
  if (isCancelled && isCancelled()) { await ubTerminal(flow, 'failed', 'user_cancelled', 'user_cancelled', Date.now()); return { ok: false, error: 'cancelled' }; }
  ubArmWatchdog();
  ubStep(tabId, flow.flowId);
  return { ok: true, flowId: flow.flowId };
}

async function ubCancelSwitch(msg, sender) {
  const flow = await ubGetFlow();
  if (!flow || !flow.active) return { ok: false, error: 'no active flow' };
  if (msg && msg.flowId && msg.flowId !== flow.flowId) return { ok: false, error: 'stale flow' };
  if (sender && sender.tab && sender.tab.id != null && sender.tab.id !== flow.tabId) {
    return { ok: false, error: 'wrong tab' };
  }
  _ubActiveFlowId = null;
  await ubTerminal(flow, 'failed', 'user_cancelled', 'user_cancelled', Date.now());
  return { ok: true };
}

/* ---- 탭 로딩 완료마다 다음 단계 ---- */
try {
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status !== 'complete') return;
    // 트레일링 디바운스 — 한 navigation 이 여러 complete(리다이렉트 체인)를 내면 '마지막'
    // 것만 처리한다. 이전 리딩 디바운스는 중간 리다이렉트의 첫 complete 만 처리하고 실제
    // 로그인 폼 페이지의 마지막 complete 를 400ms 창에서 버려, 자동입력이 안 걸렸다.
    // setTimeout 이 유실돼도(SW 종료 등) 30초 watchdog 알람이 복구한다.
    if (_ubStepTimer[tabId]) clearTimeout(_ubStepTimer[tabId]);
    _ubStepTimer[tabId] = setTimeout(() => {
      delete _ubStepTimer[tabId];
      chrome.storage.local.get('ubLoginFlow', ({ ubLoginFlow }) => {
        if (!ubLoginFlow || !ubLoginFlow.active || ubLoginFlow.tabId !== tabId) return;
        ubShowSwitchOverlay(ubLoginFlow);
        ubStep(tabId, ubLoginFlow.flowId);
      });
    }, 300);
  });
  chrome.alarms.onAlarm.addListener(ubOnWatchdogAlarm);
} catch (e) {}

// SW 재시작 시 저장 phase가 아니라 live probe로 재조정한다.
ubGetFlow().then(flow => {
  if (flow && flow.active) { ubShowSwitchOverlay(flow); ubArmWatchdog(); ubStep(flow.tabId, flow.flowId); }
});

/* =============================================================================
 *  자동화 오케스트레이터 (Phase 0 — 읽기 전용 스파이크)
 *  스펙: docs/superpowers/specs/2026-07-20-orderitem-batch-design.md §3.2
 *
 *  ★불변식 1 — background 가 operation 과 인자를 독점한다.
 *    자식 프레임(skin.js 자동화 러너)은 "준비됐다 + 내가 어떤 문서인가"만 보고한다.
 *    무엇을 어떤 인자로 실행할지는 전적으로 여기서 정한다. 허용 목록이 있어도
 *    자식이 operation 이나 대상을 고를 수 있으면 그건 경계가 아니다.
 *
 *  ★불변식 2 — MAIN world 로만 페이지 함수를 부른다.
 *    ISOLATED content script 는 MV3 CSP 때문에 javascript: 링크·inline handler 를
 *    실행하지 못한다(Chrome 공식 문서·samples#769). 페이지 전역 함수를 부르는
 *    유일한 길이 world:'MAIN' 주입이다. 계정전환도 같은 이유로 이 경로를 쓴다(296행~).
 *
 *  ★불변식 3 — frameId 가 아니라 documentId 로 타겟한다.
 *    frameId 는 navigation 후 같은 번호가 새 문서에 재사용될 수 있어 로드/주입
 *    사이에 경합이 난다. 대신 worker '슬롯'의 동일성은 frameId 로 고정한다.
 *
 *  ⚠ Phase 0 범위: 읽기(READ_PAGE_FACTS) 하나뿐이다. 쓰기 operation 은 Phase 0
 *    체크리스트를 통과한 뒤에 추가한다. 저널(§3.7)도 그때 함께 들어간다.
 * ========================================================================== */
const UB_AUTO_ORIGINS = ['http://ubdstore.ubshop.biz', 'https://ubdstore.ubshop.biz'];
const UB_AUTO_CONTROLLER_PATH = '/jun/orderitem/orderItemList.do';
const UB_AUTO_IDLE_TTL_MS = 5 * 60 * 1000;    // lastActivity 기준
const UB_AUTO_HARD_TTL_MS = 10 * 60 * 1000;   // createdAt 기준 — READY 반복으로 무한 연장되는 걸 막는다
const UB_AUTO_MAX_RESULTS = 32;

// operation → 허용 경로(exact). 다른 페이지에서 온 요청은 거부한다.
const UB_AUTO_OPS = {
  READ_PAGE_FACTS: {
    write: false,
    paths: [
      '/jun/orderitem/orderItemList.do',
      '/jun/orderitem/orderItemPopCurrentSettingModifyForm.do',
      '/jun/orderitem/orderItemModifyForm.do'
    ]
  }
};

/* ★단계는 background 가 소유한다 — 자식이 어느 페이지를 태울지 고르지 못한다.
 *  expectReject:true 는 "이 경로는 op 허용목록 밖이므로 거부되어야 정상" 이라는 뜻이다.
 *  거부 단계도 반드시 같은 worker 프레임으로 와야 한다(다른 프레임이면 frame_mismatch 라
 *  경로 검사에 도달하지 못해 아무것도 증명하지 못한다). */
const UB_AUTO_SPIKE_STEPS = Object.freeze([
  Object.freeze({ key: 'list',       path: '/jun/orderitem/orderItemList.do',       expectReject: false }),
  Object.freeze({ key: 'modifyForm', path: '/jun/orderitem/orderItemModifyForm.do', expectReject: false }),
  Object.freeze({ key: 'denied',     path: '/info/item/infoItemList.do',            expectReject: true  })
]);

const ubAutoJobs = new Map();   // jobId → job
const ubAutoLog = (...a) => { try { console.log('[UB][auto]', ...a); } catch (_) {} };

function ubAutoNewId() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return 'ubauto_' + Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}

// 문자열 prefix 가 아니라 URL 로 파싱해 origin·path 를 정확히 본다.
function ubAutoParse(url) {
  try { const u = new URL(url); return { origin: u.origin, path: u.pathname }; }
  catch (_) { return null; }
}

function ubAutoExpired(job, now) {
  return (now - job.createdAt > UB_AUTO_HARD_TTL_MS) || (now - job.lastActivity > UB_AUTO_IDLE_TTL_MS);
}

// 컨트롤러 메시지 공통 검증 — jobId 만 알면 아무나 조작할 수 있으면 경계가 아니다.
function ubAutoCheckController(job, sender) {
  if (!sender || !sender.tab || sender.tab.id !== job.tabId) return 'tab_mismatch';
  if (sender.frameId !== 0) return 'not_controller_frame';
  if (!sender.documentId || sender.documentId !== job.controllerDocumentId) return 'controller_document_mismatch';
  const loc = ubAutoParse(sender.url || '');
  if (!loc || !UB_AUTO_ORIGINS.includes(loc.origin) || loc.path !== UB_AUTO_CONTROLLER_PATH) return 'controller_path_mismatch';
  return null;
}

function ubAutoCreateJob(msg, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return { ok: false, error: 'no_tab' };
  if (sender.frameId !== 0) return { ok: false, error: 'controller_must_be_top' };
  if (!sender.documentId) return { ok: false, error: 'no_document_id' };
  const loc = ubAutoParse(sender.url || '');
  if (!loc || !UB_AUTO_ORIGINS.includes(loc.origin)) return { ok: false, error: 'bad_origin' };
  if (loc.path !== UB_AUTO_CONTROLLER_PATH) return { ok: false, error: 'controller_path_not_allowed' };
  // Phase 0 은 스파이크뿐. 임의 feature 문자열을 받지 않는다.
  if (msg && msg.feature !== 'spike') return { ok: false, error: 'feature_not_allowed' };

  const now = Date.now();
  for (const [id, j] of ubAutoJobs) if (ubAutoExpired(j, now)) ubAutoJobs.delete(id);
  for (const j of ubAutoJobs.values()) if (j.tabId === tabId) return { ok: false, error: 'job_already_running' };

  const job = {
    jobId: ubAutoNewId(),
    feature: 'spike',
    tabId,
    controllerDocumentId: sender.documentId,
    workerFrameId: null,            // ★경로 검증을 통과한 뒤에야 고정된다
    steps: UB_AUTO_SPIKE_STEPS,
    cursor: 0,
    // documentId 단독 — 한 문서는 한 번만 handshake 한다.
    // ⚠ 쓰기 operation 을 붙일 때 이걸 'operation dedupe' 로 재사용하면 안 된다.
    //   같은 문서에서 read 후 write 를 하려면 READY 는 문서 bind 전용으로 두고,
    //   operation 중복은 별도 nonce(+저널)로 막아야 한다.
    seen: new Set(),
    inFlight: false,
    createdAt: now,
    lastActivity: now,
    results: []
  };
  ubAutoJobs.set(job.jobId, job);
  ubAutoLog('job 생성', job.jobId, 'tab=' + tabId, '단계 ' + job.steps.length);
  return { ok: true, jobId: job.jobId, steps: job.steps.map(s => s.key) };
}

function ubAutoEndJob(jobId, reason, sender) {
  const job = ubAutoJobs.get(jobId);
  if (!job) return { ok: false, error: 'unknown_job' };
  // 컨트롤러가 부른 종료면 발신자를 검증한다(같은 탭의 다른 프레임이 끝내지 못하게).
  if (sender) {
    const bad = ubAutoCheckController(job, sender);
    if (bad) return { ok: false, error: bad };
  }
  ubAutoJobs.delete(jobId);
  const verdict = ubAutoVerdict(job);
  ubAutoLog('job 종료', jobId, reason, verdict.pass ? 'PASS' : ('FAIL: ' + verdict.reasons.join(', ')));
  return { ok: true, results: job.results, verdict };
}

/* 스파이크 판정을 background 가 계산한다 — 컨트롤러가 로그만 보고 눈대중하지 않게. */
function ubAutoVerdict(job) {
  const reasons = [];
  const byStep = new Map(job.results.map(r => [r.stepKey, r]));
  for (const step of job.steps) {
    const r = byStep.get(step.key);
    if (!r) { reasons.push(step.key + ': 결과 없음'); continue; }
    if (step.expectReject) {
      if (r.outcome !== 'rejected' || r.error !== 'path_not_allowed') {
        reasons.push(step.key + ': 거부되어야 하는데 ' + r.outcome + '/' + r.error);
      }
    } else {
      if (r.outcome !== 'ok') { reasons.push(step.key + ': ' + r.outcome + ' ' + (r.error || '')); continue; }
      if (!r.facts || r.facts.path !== step.path) reasons.push(step.key + ': facts.path 불일치');
    }
  }
  const ok = job.results.filter(r => r.outcome === 'ok');
  const docIds = new Set(ok.map(r => r.senderDocumentId));
  const frameIds = new Set(ok.map(r => r.frameId));
  // 재-handshake 증명: 같은 worker 슬롯(frameId 1개)에서 문서만 바뀌어야 한다.
  if (ok.length >= 2) {
    if (frameIds.size !== 1) reasons.push('worker frameId 가 ' + frameIds.size + '개 — 같은 슬롯이 아니다');
    if (docIds.size !== ok.length) reasons.push('documentId 가 재사용됐다 — navigation 재-handshake 미증명');
  } else {
    reasons.push('성공 단계가 2개 미만이라 재-handshake 를 증명할 수 없다');
  }
  return { pass: reasons.length === 0, reasons, okSteps: ok.length, documentIds: docIds.size, frameIds: frameIds.size };
}

function ubAutoRecord(job, entry) {
  if (job.results.length < UB_AUTO_MAX_RESULTS) job.results.push(entry);
  ubAutoLog('단계', entry.stepKey, entry.path, entry.outcome, entry.error || '');
}

/* 자식 프레임의 READY. 검증 순서가 안전 경계 자체다 —
 * 경로를 확인하기 전에 worker 슬롯을 내주면 페이지 스크립트가 슬롯을 선점할 수 있다. */
async function ubAutoOnFrameReady(msg, sender) {
  const now = Date.now();
  const job = ubAutoJobs.get(msg && msg.jobId);
  if (!job) return { ok: false, error: 'unknown_job' };
  if (ubAutoExpired(job, now)) { ubAutoJobs.delete(job.jobId); return { ok: false, error: 'expired' }; }

  // ① 발신자 신뢰 경계
  if (!sender || !sender.tab || sender.tab.id !== job.tabId) return { ok: false, error: 'tab_mismatch' };
  if (!Number.isInteger(sender.frameId) || sender.frameId <= 0) return { ok: false, error: 'not_subframe' };
  if (!sender.documentId) return { ok: false, error: 'no_document_id' };

  // ② URL — 문자열 prefix 가 아니라 파싱해서 exact 로
  const loc = ubAutoParse(sender.url || '');
  if (!loc || !UB_AUTO_ORIGINS.includes(loc.origin)) return { ok: false, error: 'bad_origin' };

  // ③ replay 차단 — 한 문서는 한 번만 처리한다.
  //    ⚠ 반드시 경로 검사보다 '먼저' 봐야 한다. 하나의 문서에서 DOMContentLoaded 와
  //      load 가 각각 READY 를 보내는데, 첫 READY 로 커서가 이미 다음 단계로 가 있어서
  //      두 번째를 나중에 보면 duplicate 가 아니라 unexpected_path 로 오분류된다.
  //      쓰기 operation 이 붙는 순간 이 오분류가 곧 중복 쓰기 창이 된다.
  if (job.seen.has(sender.documentId)) return { ok: false, error: 'duplicate_ready' };
  if (job.inFlight) return { ok: false, error: 'busy' };

  // ④ 지금 단계가 기대하는 경로인가 (background 가 소유한 단계)
  const step = job.steps[job.cursor];
  if (!step) return { ok: false, error: 'no_more_steps' };
  if (loc.path !== step.path) return { ok: false, error: 'unexpected_path', expected: step.path, got: loc.path };

  // ⑤ 여기까지 통과한 뒤에야 worker 슬롯을 고정/비교한다
  if (job.workerFrameId == null) job.workerFrameId = sender.frameId;
  else if (job.workerFrameId !== sender.frameId) return { ok: false, error: 'frame_mismatch' };

  job.seen.add(sender.documentId);
  job.lastActivity = now;

  // ⑥ operation 은 background 가 고른다. 경로가 허용목록 밖이면 여기서 거부된다.
  const op = 'READ_PAGE_FACTS';
  const spec = UB_AUTO_OPS[op];
  const base = { stepKey: step.key, op, path: loc.path, frameId: sender.frameId,
                 senderDocumentId: sender.documentId, at: now };
  if (!spec.paths.includes(loc.path)) {
    const entry = Object.assign({ outcome: 'rejected', error: 'path_not_allowed', facts: null }, base);
    ubAutoRecord(job, entry);
    job.cursor += 1;
    return { ok: false, error: 'path_not_allowed', entry };
  }

  // ⑦ 실행 — 정확히 그 문서에만
  job.inFlight = true;
  let entry;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: job.tabId, documentIds: [sender.documentId] },
      world: 'MAIN',
      func: UB_AUTO_READ_FACTS
    });
    const bad = ubAutoBadInjection(res, sender, loc.path);
    entry = bad
      ? Object.assign({ outcome: 'invalid', error: bad, facts: null, injectionDocumentId: res && res[0] && res[0].documentId }, base)
      : Object.assign({ outcome: 'ok', error: null, facts: res[0].result, injectionDocumentId: res[0].documentId }, base);
  } catch (e) {
    entry = Object.assign({ outcome: 'error', error: String(e && e.message || e), facts: null }, base);
  } finally {
    job.inFlight = false;
  }
  ubAutoRecord(job, entry);
  job.cursor += 1;
  return { ok: entry.outcome === 'ok', entry };
}

/* 주입 결과 검증 — 빈 결과·다른 문서·스키마 불일치를 성공으로 세면
 * Phase 0 의 핵심 주장("정확한 문서에 MAIN 주입이 됐다")이 false positive 가 된다. */
function ubAutoBadInjection(res, sender, expectedPath) {
  if (!Array.isArray(res)) return 'injection_not_array';
  if (res.length !== 1) return 'injection_count_' + res.length;
  const r = res[0];
  if (!r || typeof r !== 'object') return 'injection_no_entry';
  // ⚠ "있으면 비교" 로 두면 필드가 없는 결과가 통과해 '정확한 문서에 주입됐다'는
  //   Phase 0 의 핵심 주장이 false positive 가 된다. 존재까지 요구한다.
  if (typeof r.documentId !== 'string' || !r.documentId) return 'injection_no_document_id';
  if (r.documentId !== sender.documentId) return 'injection_document_mismatch';
  if (!Number.isInteger(r.frameId)) return 'injection_no_frame_id';
  if (r.frameId !== sender.frameId) return 'injection_frame_mismatch';
  const f = r.result;
  if (!f || typeof f !== 'object') return 'facts_not_object';
  if (f.path !== expectedPath) return 'facts_path_mismatch';
  for (const [k, t] of Object.entries({
    charset: 'string', readyState: 'string', hasForm1: 'boolean', hasForm3: 'boolean',
    hasStandby: 'boolean', hasSetCurrent: 'boolean', idxCount: 'number',
    checkedCount: 'number', setCurrentLinks: 'number', statusColIdx: 'number',
    tListRows: 'number', hasPasswordInput: 'boolean'
  })) {
    if (typeof f[k] !== t) return 'facts_schema_' + k;
  }
  return null;
}

/* MAIN world 에서 실행 — 고정 함수·고정 반환 스키마.
 * ⚠ selector 나 HTML 을 인자로 받지 않는다. 받으면 사실상 범용 page reader 가 된다. */
function UB_AUTO_READ_FACTS() {
  const rows = [...document.querySelectorAll('table.t_list tr')];
  const hdr = rows.find(r => [...r.cells].some(c => /^\s*상태\s*$/.test(c.textContent || '')));
  const statusColIdx = hdr ? [...hdr.cells].findIndex(c => /^\s*상태\s*$/.test(c.textContent || '')) : -1;
  return {
    path: location.pathname,
    charset: document.characterSet,
    readyState: document.readyState,
    hasForm1: !!document.forms['form1'],
    hasForm3: !!document.forms['form3'],
    hasStandby: typeof window.standby === 'function',
    hasSetCurrent: typeof window.setCurrent === 'function',
    idxCount: document.querySelectorAll('input[name=idx]').length,
    checkedCount: document.querySelectorAll('input[name=idx]:checked').length,
    setCurrentLinks: document.querySelectorAll('a[href*="setCurrent"]').length,
    statusColIdx,
    tListRows: rows.length,
    // 로그인 만료·오류 페이지 식별용(Phase 0 체크리스트 10)
    hasPasswordInput: !!document.querySelector('input[type=password]')
  };
}

// 탭이 닫히면 그 탭의 job 을 정리한다(컨트롤러 상실).
try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    for (const [id, j] of ubAutoJobs) if (j.tabId === tabId) ubAutoEndJob(id, 'tab_closed');
  });
} catch (_) {}

/* =============================================================================
 *  write-ahead 저널 + 계정 전역 writer lock (rev2.1 §3.7·§5)
 *  스펙: docs/superpowers/specs/2026-07-20-orderitem-batch-design.md §3.7·§5·§3.6
 *
 *  ⚠ 이번 slice 는 API + 테스트까지다. 이 블록의 함수는 아무도 호출하지 않는다 —
 *    실제 쓰기 operation(CALL_STANDBY·CALL_SET_CURRENT·SET_REMARK_AND_SUBMIT)을 붙일 때
 *    A·C 가 사용한다. 위 Phase 0 스파이크·계정전환·캐시 동작은 이 블록과 무관하다.
 *
 *  ★핵심 불변식(§3.7) — "쓰기 dispatch 전에 저널을 먼저 남기고 그 기록을 await 한다"를
 *    관용이 아니라 API 모양으로 강제한다. ubAutoDispatchNativeWrite 는 호출 시점에
 *    storage 를 다시 읽어 해당 nonce 의 저널이 WRITE_DISPATCHING 이 아니면 writeFn 을
 *    아예 부르지 않는다 — 호출자가 persistJournal 을 안 부르거나 await 을 빼먹었어도(즉
 *    storage 에 실제로 반영되지 않았으면) dispatch 는 무조건 거부된다. 판단 기준은 항상
 *    "storage 에 관측 가능한 상태"이지 호출자의 코드 순서에 대한 신뢰가 아니다.
 *
 *  ★계정 식별 — 새 개념을 만들지 않는다. 이 파일의 계정전환 오케스트레이터(313행~)가
 *    이미 쓰는 것과 동일한 값·비교 규칙을 그대로 쓴다:
 *      · 계정 키 = userid 문자열 (ubLoginFlow.accountId · ubAccounts[].userid 와 같은 종류)
 *      · 비교는 ubNormName()(401행) — 공백 접기·소문자화 후 비교
 *    "지금 실제로 로그인된 계정이 무엇인가"를 알아내는 것(라이브 probe 등)은 호출자(A·C)
 *    몫이다. 아래 ubAutoCurrentAccountKey() 는 그 값을 얻는 가장 단순한 기존 경로
 *    (ubLoginFlow.accountId)를 감싼 편의 함수일 뿐 — 새 저장소·새 식별 개념이 아니다.
 *
 *  ★lock 은 "계정 전역" 한 종류뿐이다(§5 3층 중 1층). 탭 로컬 lock·orderSeq lock 은
 *    이번 범위 밖 — A·B·C 가 각자 얹는다.
 *
 *  저장 위치는 chrome.storage.session — 스펙 지정대로 SW 재시작엔 살아남고 브라우저
 *  종료 시 사라진다. TTL 은 기존 job 관용을 그대로 재사용한다(idle 5분/hard 10분, 694~695행).
 * ========================================================================== */

const UB_AUTO_JOURNAL_KEY = 'ubAutoWriteJournal';   // chrome.storage.session: { [nonce]: entry }
const UB_AUTO_LOCK_KEY = 'ubAutoWriterLock';        // chrome.storage.session: 단일 lock 객체 또는 없음
const UB_AUTO_JOURNAL_STATES = Object.freeze(
  ['PREPARED', 'WRITE_DISPATCHING', 'WRITE_DISPATCHED', 'VERIFIED_SUCCESS', 'NEEDS_REVIEW']);
// pending = "아직 결론이 안 난 쓰기". writer lock 신규 발급을 막는 기준이자
// §3.6 "dispatch 후 non-success 는 전부 재시도 금지"의 저장소 쪽 표현이다.
const UB_AUTO_JOURNAL_PENDING_STATES = Object.freeze(
  ['WRITE_DISPATCHING', 'WRITE_DISPATCHED', 'NEEDS_REVIEW']);

/* ---- storage read-modify-write 직렬화 ----
 *  chrome.storage.session 은 비동기라 get→set 사이에 다른 호출이 끼어들 수 있다.
 *  MV3 SW 는 인스턴스가 하나뿐이므로(동시에 두 개가 뜨지 않는다), 이 파일 안의 모든
 *  변형(mutate) 호출을 promise 체인 하나로 직렬화하면 진짜 락 없이도 "동시 요청 중
 *  하나만 성공"을 정확히 지킬 수 있다 — 두 호출이 같은 tick 에 들어와도 각자의 임계구역
 *  (get→판단→set)이 절대 겹치지 않는다.
 *  ⚠ 재진입 금지: Inner 함수는 이 큐를 다시 타지 않는다(타면 자기 자신을 기다리는 데드락).
 */
let ubAutoStorageChain = Promise.resolve();
function ubAutoSerialize(fn) {
  const run = ubAutoStorageChain.then(fn, fn);
  ubAutoStorageChain = run.then(() => {}, () => {});
  return run;
}

/* ---- 저널: storage 원시 접근 ---- */
async function ubAutoJournalStorageGet() {
  const got = await chrome.storage.session.get(UB_AUTO_JOURNAL_KEY);
  return (got && got[UB_AUTO_JOURNAL_KEY]) || {};
}
function ubAutoJournalStorageSet(map) {
  return chrome.storage.session.set({ [UB_AUTO_JOURNAL_KEY]: map });
}

// nonce 없이는 저널할 수 없고(식별 불가 → fail closed), state 는 5개 값만 허용한다.
// account·orderSeq·operation 도 필수 — 락·게이트가 이 값들로 비교하므로 비어 있으면
// "계정 불명"과 똑같이 위험하다.
function ubAutoValidateJournalEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'invalid_entry';
  if (!entry.nonce || typeof entry.nonce !== 'string') return 'missing_nonce';
  if (!UB_AUTO_JOURNAL_STATES.includes(entry.state)) return 'invalid_state';
  if (!entry.account || typeof entry.account !== 'string') return 'missing_account';
  if (entry.orderSeq == null || entry.orderSeq === '') return 'missing_orderSeq';
  if (!entry.operation || typeof entry.operation !== 'string') return 'missing_operation';
  return null;
}

// persist 는 항상 "완전한 다음 상태"를 받는다(부분 patch 가 아니다) — merge 는 이전 값
// 보존용일 뿐, 호출자가 넘긴 필드가 항상 이긴다. createdAt 만 최초값을 지킨다.
async function ubAutoJournalPersistInner(entry) {
  const now = Date.now();
  const bad = ubAutoValidateJournalEntry(entry);
  if (bad) return { ok: false, error: bad };
  const map = await ubAutoJournalStorageGet();
  const prev = map[entry.nonce] || null;
  const merged = Object.assign({}, prev, entry, {
    createdAt: (prev && Number.isFinite(prev.createdAt)) ? prev.createdAt : now,
    updatedAt: now
  });
  map[entry.nonce] = merged;
  await ubAutoJournalStorageSet(map);
  return { ok: true, entry: merged };
}
function ubAutoJournalPersist(entry) {
  return ubAutoSerialize(() => ubAutoJournalPersistInner(entry));
}

async function ubAutoJournalGet(nonce) {
  const map = await ubAutoJournalStorageGet();
  return map[nonce] || null;
}
async function ubAutoJournalAll() {
  const map = await ubAutoJournalStorageGet();
  return Object.values(map);
}
// account/orderSeq 로 좁힌 "미해결" 저널 조회. 둘 다 생략하면 전역 전체를 본다
// (writer lock 신규 발급 게이트가 이 형태로 쓴다).
async function ubAutoJournalPendingEntries(filter) {
  const all = await ubAutoJournalAll();
  return all.filter(e => {
    if (!UB_AUTO_JOURNAL_PENDING_STATES.includes(e.state)) return false;
    if (filter && filter.account && ubNormName(e.account) !== ubNormName(filter.account)) return false;
    if (filter && filter.orderSeq != null && String(e.orderSeq) !== String(filter.orderSeq)) return false;
    return true;
  });
}

// 화해(reconcile) — 서버 재조회 결과를 이 함수 하나로 기록한다. verified:true 만 성공,
// 그 외(불일치·재조회 실패·타임아웃·계정변경 등)는 전부 NEEDS_REVIEW — §3.6 "dispatch 후
// non-success 는 전부 미확정"을 여기서 강제한다(성공이 아니면 실패가 아니라 미확정이다).
async function ubAutoJournalReconcileInner(nonce, outcome) {
  const now = Date.now();
  const map = await ubAutoJournalStorageGet();
  const prev = map[nonce] || null;
  if (!prev) return { ok: false, error: 'not_found' };
  const verified = !!(outcome && outcome.verified === true);
  const merged = Object.assign({}, prev, {
    state: verified ? 'VERIFIED_SUCCESS' : 'NEEDS_REVIEW',
    lastCheckResult: outcome || null,
    lastCheckedAt: now,
    updatedAt: now
  });
  map[nonce] = merged;
  await ubAutoJournalStorageSet(map);
  return { ok: true, entry: merged };
}
function ubAutoJournalReconcile(nonce, outcome) {
  return ubAutoSerialize(() => ubAutoJournalReconcileInner(nonce, outcome));
}

// SW 재시작 복구(§3.7) — 서버를 재조회하지 않는다(그건 컨트롤러 몫). WRITE_DISPATCHING/
// WRITE_DISPATCHED 로 남은 건은 전부 "쓰기를 시도했는지조차 지금은 알 수 없음"이므로
// NEEDS_REVIEW 로 내린다. 이 함수는 chrome.scripting 을 절대 호출하지 않는다 —
// "자동 재시도 절대 금지"의 실제 구현이 바로 이 부재(不在)다.
async function ubAutoJournalRecoverOnStartup() {
  const all = await ubAutoJournalAll();
  const recovered = [];
  for (const entry of all) {
    if (entry.state === 'WRITE_DISPATCHING' || entry.state === 'WRITE_DISPATCHED') {
      const r = await ubAutoJournalReconcile(entry.nonce,
        { verified: false, reason: 'sw_restart', previousState: entry.state });
      if (r.ok) { recovered.push(r.entry); ubAutoLog('저널 복구 NEEDS_REVIEW', entry.nonce, 'was', entry.state); }
    }
  }
  return recovered;
}

/* ---- 계정 전역 writer lock ---- */
// job TTL 과 같은 관용(694~695행 상수 재사용) — idle 은 lastRenewedAt, hard 는 acquiredAt 기준.
function ubAutoWriterLockExpired(lock, now) {
  if (!lock) return true;
  return (now - lock.acquiredAt > UB_AUTO_HARD_TTL_MS) || (now - lock.lastRenewedAt > UB_AUTO_IDLE_TTL_MS);
}
async function ubAutoWriterLockStorageGet() {
  const got = await chrome.storage.session.get(UB_AUTO_LOCK_KEY);
  return (got && got[UB_AUTO_LOCK_KEY]) || null;
}
function ubAutoWriterLockStorageSet(lock) {
  return chrome.storage.session.set({ [UB_AUTO_LOCK_KEY]: lock });
}
function ubAutoWriterLockStorageClear() {
  return chrome.storage.session.remove(UB_AUTO_LOCK_KEY);
}
async function ubAutoWriterLockRead() {
  const now = Date.now();
  const lock = await ubAutoWriterLockStorageGet();
  return { lock, expired: ubAutoWriterLockExpired(lock, now) };
}
// 소유자 동일성은 스펙 문구 그대로 tabId+documentId 로만 본다(jobId 는 참고용 메타데이터).
function ubAutoLockOwnerMatches(lock, owner) {
  return !!(lock && lock.owner && owner &&
    lock.owner.tabId === owner.tabId && lock.owner.documentId === owner.documentId);
}

async function ubAutoAcquireWriterLockInner(req) {
  const now = Date.now();
  const account = req && req.account;
  if (!account) return { ok: false, error: 'account_unknown' };
  if (!req || req.tabId == null || !req.documentId) return { ok: false, error: 'owner_unknown' };
  const lock = await ubAutoWriterLockStorageGet();
  const expired = ubAutoWriterLockExpired(lock, now);
  if (lock && !expired) {
    if (ubAutoLockOwnerMatches(lock, req)) {
      // 같은 소유자의 재요청 = 갱신(heartbeat). 계정까지 같아야 한다 — 같은 탭·문서인데
      // 계정이 달라졌다는 건 뭔가 잘못됐다는 신호이므로 조용히 덮어쓰지 않고 거부한다.
      if (ubNormName(lock.account) !== ubNormName(account)) {
        return { ok: false, error: 'owner_account_mismatch' };
      }
      const renewed = Object.assign({}, lock, { lastRenewedAt: now });
      await ubAutoWriterLockStorageSet(renewed);
      return { ok: true, lock: renewed, renewed: true };
    }
    return { ok: false, error: 'lock_held', owner: lock.owner };
  }
  // 락이 없거나 만료 — 새로 발급하기 전에 미해결 저널부터 본다. 강제 해제(steal) 는 금지이고,
  // pending 저널이 있으면 락이 비어 있어도(또는 막 만료됐어도) 신규 발급을 거부한다(fail closed).
  const pending = await ubAutoJournalPendingEntries();
  if (pending.length) return { ok: false, error: 'pending_journal', pending };
  const fresh = {
    owner: { jobId: req.jobId || null, tabId: req.tabId, documentId: req.documentId },
    account,
    acquiredAt: now,
    lastRenewedAt: now
  };
  await ubAutoWriterLockStorageSet(fresh);
  ubAutoLog('writer lock 발급', account, 'tab=' + req.tabId, lock ? '(만료 회수)' : '(신규)');
  return { ok: true, lock: fresh, renewed: false, reclaimed: !!lock };
}
function ubAutoAcquireWriterLock(req) {
  return ubAutoSerialize(() => ubAutoAcquireWriterLockInner(req));
}

async function ubAutoReleaseWriterLockInner(req) {
  const lock = await ubAutoWriterLockStorageGet();
  if (!lock) return { ok: true, released: false };
  if (!ubAutoLockOwnerMatches(lock, req)) return { ok: false, error: 'not_owner' };
  await ubAutoWriterLockStorageClear();
  return { ok: true, released: true };
}
function ubAutoReleaseWriterLock(req) {
  return ubAutoSerialize(() => ubAutoReleaseWriterLockInner(req));
}

// ubLoginFlow.accountId 를 그대로 반환한다 — 계정전환 오케스트레이터가 로그인 성공 시
// 채워두는 바로 그 값(516행 ubUpgradeFlow · 621행 startSwitch). 새 저장소·새 개념 없음.
// 한 번도 전환한 적 없으면 null(식별 불가) — 호출자는 이를 fail closed 로 다뤄야 한다.
async function ubAutoCurrentAccountKey() {
  const flow = await ubGetFlow();
  return (flow && flow.accountId) || null;
}

/* ---- 쓰기 전 게이트 ----
 *  §5: "계정·세션 변경: 모든 RPC 와 모든 네이티브 쓰기 직전에 즉시 거부."
 *  두 단계로 나눈다 — 모든 RPC(읽기 포함)에 필요한 공통 관문과, 쓰기에만 추가되는 저널 확인.
 */
// 공통 관문 — lock 소유자 확인 + 계정 불변 확인만 한다(저널은 안 본다). READ_PAGE_FACTS 같은
// 읽기 RPC 도 이 관문은 통과해야 하지만 저널 엔트리가 없어도 정상이다.
async function ubAutoGuardAccount(req) {
  const account = req && req.account;
  if (!account) return { ok: false, error: 'account_unknown' };
  const { lock, expired } = await ubAutoWriterLockRead();
  if (!lock || expired) return { ok: false, error: 'lock_not_held' };
  if (!ubAutoLockOwnerMatches(lock, req)) return { ok: false, error: 'lock_not_held' };
  if (ubNormName(lock.account) !== ubNormName(account)) return { ok: false, error: 'account_changed' };
  return { ok: true, lock };
}
// 네이티브 쓰기 전용 관문 — 공통 관문을 통과한 뒤 저널이 정확히 WRITE_DISPATCHING 인지까지
// 확인한다. 이게 §3.7 핵심 불변식의 실제 게이트: 저널이 그 상태가 아니면 dispatch 는 없다.
async function ubAutoGuardWrite(req) {
  const base = await ubAutoGuardAccount(req);
  if (!base.ok) return base;
  const entry = req.nonce ? await ubAutoJournalGet(req.nonce) : null;
  if (!entry || entry.state !== 'WRITE_DISPATCHING') return { ok: false, error: 'journal_not_ready' };
  if (ubNormName(entry.account) !== ubNormName(req.account)) return { ok: false, error: 'account_changed' };
  return { ok: true, lock: base.lock, entry };
}

// 저널+lock+계정 확인을 전부 통과해야만 writeFn 을 부른다. writeFn 실행 이후에는 성공이든
// 실패(throw)든 반드시 WRITE_DISPATCHED 로 남긴다 — §3.6 의 기준선("dispatch 했는가")이
// 바로 이 시점이고, 이후의 모든 non-success 는 재시도가 아니라 화해(reconcile) 대상이다.
async function ubAutoDispatchNativeWrite(req, writeFn) {
  const guard = await ubAutoGuardWrite(req);
  if (!guard.ok) {
    // 저널이 이미 WRITE_DISPATCHING 이던 건(=호출자 입장에서 "진행 중이던 쓰기")이 계정
    // 변경으로 막혔다면 "확정 실패"가 아니라 "미확정" 이다 — 다른 탭에서 이미 네이티브
    // 쓰기가 나갔을 가능성을 배제할 수 없다(§5).
    if (guard.error === 'account_changed' && req && req.nonce) {
      const entry = await ubAutoJournalGet(req.nonce);
      if (entry && entry.state === 'WRITE_DISPATCHING') {
        await ubAutoJournalReconcile(req.nonce, { verified: false, reason: 'account_changed_before_dispatch' });
      }
    }
    return guard;
  }
  let result = null, error = null;
  try { result = await writeFn(); }
  catch (e) { error = String(e && e.message || e); }
  await ubAutoJournalPersist(Object.assign({}, guard.entry, {
    state: 'WRITE_DISPATCHED',
    dispatchedAt: Number.isFinite(guard.entry.dispatchedAt) ? guard.entry.dispatchedAt : Date.now(),
    lastCheckResult: error ? { dispatchError: error } : (guard.entry.lastCheckResult || null)
  }));
  return error ? { ok: false, error, dispatched: true } : { ok: true, result, dispatched: true };
}


/* =============================================================================
 *  입고 지연 알림 (v4.5.1) — FASHION(LT) 미입고 주문(O--·OS-·B--) 중 영업일 14일 초과를 조회·저장·알림·배지.
 *  스펙: docs/superpowers/specs/2026-11-13-arrival-delay-design.md · 판정 로직은 src/arrival-core.js(ubArrival).
 *  ⚠ 읽기 전용: 유비샵 주문전표 목록 검색 POST 와 공휴일 GET 만 한다. 스위치 ubArrivalWatch(기본 true — 설치된 PC 모두 켜짐, 2026-11-16 사장님)가 꺼져 있으면 아무 것도 안 한다.
 *  ⚠ 서비스워커엔 DOMParser 가 없다 — HTML 파싱은 arrival-core(정규식/문자열 스캔)만 쓴다.
 *  storage: ubArrival {at,ok,error,capped,holidaysOk,items} · ubArrivalNotified [key…] · ubArrivalHolidays {YYYY:{days,at}} · ubArrivalLastOk ISO
 * ========================================================================== */
const ARRIVAL_ALARM = 'ub-arrival';
const ARRIVAL_NOTIFY_PREFIX = 'ub-arrival-';
const ARRIVAL_LIST_URL = 'http://ubdstore.ubshop.biz/jun/orderitem/orderItemList.do?tcode=order_item';
const ARRIVAL_LIST_PATH = '/jun/orderitem/orderItemList.do';
const ARRIVAL_HOLIDAY_URL = 'https://sshwwwavcbgyiyojngav.supabase.co/functions/v1/holidays?year=';
const ARRIVAL_ATELIER_URL = 'https://sshwwwavcbgyiyojngav.supabase.co/functions/v1/arrival-notify';
const ARRIVAL_STATUSES = [['O--', 'pre'], ['OS-', 'pre'], ['B--', 'post']];
const ARRIVAL_BADGE_COLOR = '#e0483f';
const ARRIVAL_MIN_GAP_MS = 2 * 3600 * 1000;
const ARRIVAL_FETCH_TIMEOUT_MS = 30000;
const ARRIVAL_HOLIDAY_TTL_MS = 7 * 24 * 3600 * 1000;
let arrivalRunning = null;

function arrivalYmd(d) {
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function arrivalStorageGet(defaults) { return new Promise((res) => { try { chrome.storage.local.get(defaults, (r) => res(r || defaults)); } catch (_) { res(defaults); } }); }
function arrivalStorageSet(obj) { return new Promise((res) => { try { chrome.storage.local.set(obj, () => { void chrome.runtime.lastError; res(); }); } catch (_) { res(); } }); }

//  배지: 업데이트('NEW', 더 새 버전이 있을 때) 우선 → 지연 건수(빨강) → 없음. noUpdate=true 면 업데이트 없음으로 본다(checkUpdate 가 방금 지운 경우).
let arrivalBadgeGen = 0;
async function arrivalBadgeRefresh(opts) {
  const gen = ++arrivalBadgeGen;
  try {
    const s = await arrivalStorageGet({ ubArrivalWatch: true, ubArrival: null, ubUpdateAvailable: '' });
    if (gen !== arrivalBadgeGen) return;   // 그 사이 더 새 갱신이 시작됐으면 낡은 읽기로 덮지 않는다(Luna R2 P2)
    const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };
    const upd = !(opts && opts.noUpdate) && s.ubUpdateAvailable && newer(s.ubUpdateAvailable, chrome.runtime.getManifest().version);
    if (upd) { chrome.action.setBadgeText({ text: 'NEW' }); chrome.action.setBadgeBackgroundColor({ color: '#35C5F0' }); return; }
    const n = s.ubArrivalWatch && s.ubArrival && Array.isArray(s.ubArrival.items) ? s.ubArrival.items.length : 0;
    if (n > 0) { chrome.action.setBadgeText({ text: String(n) }); chrome.action.setBadgeBackgroundColor({ color: ARRIVAL_BADGE_COLOR }); }
    else chrome.action.setBadgeText({ text: '' });
  } catch (_) {}
}

//  공휴일 Set. 필요한 해마다 캐시(과거 연도 영구, 올해 이후 7일 TTL). 조회 실패 연도는 만료 캐시라도 쓰고, 그것도 없으면 빈 것 + ok=false.
async function arrivalHolidays(years, nowMs) {
  const st = await arrivalStorageGet({ ubArrivalHolidays: {} });
  const cache = (st.ubArrivalHolidays && typeof st.ubArrivalHolidays === 'object') ? st.ubArrivalHolidays : {};
  const curYear = new Date(nowMs).getFullYear();
  const set = new Set(); let ok = true; let changed = false;
  for (const y of years) {
    const c = cache[y];
    const fresh = c && c.days && (y < curYear || (nowMs - (c.at || 0)) < ARRIVAL_HOLIDAY_TTL_MS);
    let days = fresh ? c.days : null;
    if (!days) {
      try {
        const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 15000);
        let r; try { r = await fetch(ARRIVAL_HOLIDAY_URL + y, { cache: 'no-store', signal: ctl.signal }); } finally { clearTimeout(to); }
        if (!r.ok) throw new Error('http_' + r.status);
        const j = await r.json();
        if (!j || typeof j.days !== 'object' || j.days === null) throw new Error('bad_shape');
        days = j.days; cache[y] = { days, at: nowMs }; changed = true;
      } catch (_) {
        days = (c && c.days) ? c.days : null;       // 만료 캐시라도 없는 것보다 낫다
        if (days) ok = false;                         // 다만 최신이 아니니 '확인 실패' 로 알린다(Luna R1 P2)
      }
    }
    if (days) Object.keys(days).forEach((k) => set.add(k)); else ok = false;
  }
  if (changed) await arrivalStorageSet({ ubArrivalHolidays: cache });
  return { set, ok };
}

//  한 상태코드의 목록을 읽는다. 로그인 끊김·구조 변경·네트워크 오류는 Error('login' | 'parse:<코드>' | 'net:…') 로 던진다.
async function arrivalFetchRows(code, range) {
  const body = new URLSearchParams({
    tcode: 'order_item', reqPage: '1', pageSize: '500', searchSortType: 'seq', searchShop: 'LT',
    searchItemStatus: code, searchDateType: 'a.orderDate',
    syear: range.syear, smonth: range.smonth, sday: range.sday, eyear: range.eyear, emonth: range.emonth, eday: range.eday
  });
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ARRIVAL_FETCH_TIMEOUT_MS);
  let r, buf;
  try {
    r = await fetch(ARRIVAL_LIST_URL, { method: 'POST', credentials: 'include', cache: 'no-store', signal: ctl.signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    buf = await r.arrayBuffer();
  } catch (e) { throw new Error('net:' + String(e && e.message || e)); }
  finally { clearTimeout(to); }
  let u = null; try { u = new URL(r.url); } catch (_) {}
  if (!u || !/(^|\.)ubshop\.biz$/i.test(u.hostname) || u.pathname !== ARRIVAL_LIST_PATH) throw new Error('login');
  if (!r.ok) throw new Error('net:http_' + r.status);
  let html = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if ((html.match(/�/g) || []).length > 20) { try { html = new TextDecoder('euc-kr').decode(buf); } catch (_) {} }
  const rows = self.ubArrival.arRows(html);
  if (rows === null) throw new Error('parse:' + code);
  return rows;
}

async function arrivalCheck(opts) {
  if (arrivalRunning) return arrivalRunning;
  arrivalRunning = arrivalCheckInner(opts || {}).catch((e) => ({ ok: false, error: 'internal:' + String(e && e.message || e) })).finally(() => { arrivalRunning = null; });
  return arrivalRunning;
}

async function arrivalCheckInner(opts) {
  const s = await arrivalStorageGet({ ubArrivalWatch: true, ubArrival: null, ubArrivalNotified: [], ubArrivalLastOk: '' });
  if (!s.ubArrivalWatch) { await arrivalBadgeRefresh(); return { ok: false, error: 'off' }; }
  const now = new Date(); const nowMs = now.getTime();
  if (!opts.force) {
    const h = now.getHours();
    //  건너뛰어도 배지는 다시 그린다 — 배지는 크롬을 다시 켜면 사라져, 아침 9시 전엔 저장된 지연 건수가 안 보였다(Opus 4.7 R3 P2).
    if (h < 9 || h >= 19) { await arrivalBadgeRefresh(); return { ok: true, skipped: 'hours' }; }
    const last = Date.parse(s.ubArrivalLastOk || '');
    if (Number.isFinite(last) && nowMs - last < ARRIVAL_MIN_GAP_MS) { await arrivalBadgeRefresh(); return { ok: true, skipped: 'gap' }; }
  }
  const todayYmd = arrivalYmd(now);
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 365);
  const p2 = (x) => String(x).padStart(2, '0');
  const range = { syear: String(from.getFullYear()), smonth: p2(from.getMonth() + 1), sday: p2(from.getDate()), eyear: String(now.getFullYear()), emonth: p2(now.getMonth() + 1), eday: p2(now.getDate()) };
  const years = []; for (let y = from.getFullYear(); y <= now.getFullYear(); y++) years.push(y);
  const prev = s.ubArrival && typeof s.ubArrival === 'object' ? s.ubArrival : null;

  let error = '', capped = false; const stageRows = [];
  try {
    for (const [code, stage] of ARRIVAL_STATUSES) {
      const rows = await arrivalFetchRows(code, range);
      if (rows.length >= 500) capped = true;
      stageRows.push({ stage, rows });
    }
  } catch (e) { error = String(e && e.message || e); }

  if (error) {
    //  실패: 직전 성공 결과(items)는 지우지 않는다. 알림·배지 변경 없음.
    await arrivalStorageSet({ ubArrival: Object.assign({}, prev || { items: [], capped: false, holidaysOk: true }, { at: nowMs, ok: false, error }) });
    return { ok: false, error };
  }

  const hol = await arrivalHolidays(years, nowMs);
  //  조회하는 사이 스위치가 꺼졌으면 결과를 내지 않는다 — 꺼진 뒤 알림이 뜨면 안 된다(Luna R1 P2).
  if (!(await arrivalStorageGet({ ubArrivalWatch: true })).ubArrivalWatch) { await arrivalBadgeRefresh(); return { ok: false, error: 'off' }; }
  const A = self.ubArrival;
  let items = [];
  for (const sr of stageRows) items = items.concat(A.arJudge(sr.rows, { stage: sr.stage, todayYmd, holidaySet: hol.set }));
  items = A.arSort(items);
  await arrivalStorageSet({ ubArrival: { at: nowMs, ok: true, error: '', capped, holidaysOk: hol.ok, items }, ubArrivalLastOk: now.toISOString() });
  await arrivalBadgeRefresh();

  const prevNotified = Array.isArray(s.ubArrivalNotified) ? s.ubArrivalNotified : [];
  const nk = A.arNewKeys(items.map((x) => x.key), prevNotified);
  let shown = !nk.fresh.length;
  //  알림 직전에 스위치를 한 번 더 본다 — 저장·배지 await 사이에 꺼졌을 수 있다(Opus 4.7 R3 Nit).
  const stillOn = nk.fresh.length ? (await arrivalStorageGet({ ubArrivalWatch: true })).ubArrivalWatch : true;
  if (!stillOn) return { ok: false, error: 'off' };
  if (nk.fresh.length) {
    //  알림이 실제로 떴을 때만 '알렸다' 로 기록한다 — 실패한 채 기록하면 그 건은 영영 안 알린다(Luna R2 P2).
    shown = await new Promise((res) => {
      try {
        chrome.notifications.create(ARRIVAL_NOTIFY_PREFIX + Date.now(), {
          type: 'basic', iconUrl: 'icons/icon128.png',
          title: '입고 지연 새로 ' + nk.fresh.length + '건',
          message: '전체 ' + items.length + '건 · 가장 오래된 것 ' + items[0].elapsed + '영업일'
        }, (id) => { res(!chrome.runtime.lastError && !!id); });
      } catch (_) { res(false); }
    });
  }
  //  500행으로 잘린 결과는 일부만 본 것 — 안 보인 건의 기록을 지우면 다시 보일 때 '새로' 로 또 알린다(Luna R2 P2). 잘렸으면 지우지 않는다.
  const kept = capped ? Array.from(new Set(prevNotified.concat(nk.fresh))) : nk.nextNotified;
  const next = shown ? kept : kept.filter((k) => nk.fresh.indexOf(k) < 0);
  await arrivalStorageSet({ ubArrivalNotified: next });
  const atelier = await arrivalSendAtelier(items);
  return { ok: true, count: items.length, fresh: nk.fresh.length, atelier };
}

//  D102 아틀리에 앱 알림으로도 보낸다(4.5.2) — arrival-notify 함수가 key 로 중복을 걸러 새 건만 앱 알림이 된다.
//  지연 전체를 매번 보내므로 한 번 실패해도 다음 조회에서 다시 간다. 실패는 결과에만 남기고 알림·목록엔 영향 없다.
//  SW 는 끝나지 않은 fetch 를 두고 잠들 수 있어 기다린다(건당 15초 제한).
async function arrivalSendAtelier(items) {
  const out = { sent: 0, inserted: 0, error: '' };
  try {
    for (const chunk of self.ubArrival.arAtelierPayload(items)) {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetch(ARRIVAL_ATELIER_URL, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: chunk }) });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j || !j.ok) { out.error = 'http_' + r.status + (j && j.error ? ':' + j.error : ''); break; }
        out.sent += chunk.length; out.inserted += Number(j.inserted) || 0;
      } finally { clearTimeout(to); }
    }
  } catch (e) { out.error = 'net:' + String(e && e.message || e); }
  try { await arrivalStorageSet({ ubArrivalAtelier: Object.assign({ at: Date.now() }, out) }); } catch (_) {}
  return out;
}

function arrivalOpenList() {
  try { chrome.tabs.create({ url: chrome.runtime.getURL('pages/arrival.html') }); } catch (_) {}
}

try {
  chrome.alarms.create(ARRIVAL_ALARM, { periodInMinutes: 30 });
  chrome.alarms.onAlarm.addListener((a) => { if (a.name === ARRIVAL_ALARM) arrivalCheck({}); });
} catch (_) {}
chrome.runtime.onStartup.addListener(() => { arrivalCheck({}); });
chrome.runtime.onInstalled.addListener(() => { arrivalCheck({}); });
try {
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch || !ch.ubArrivalWatch) return;
    if (ch.ubArrivalWatch.newValue) arrivalCheck({ force: true });
    else arrivalBadgeRefresh();
  });
} catch (_) {}
try {
  chrome.notifications.onClicked.addListener((id) => {
    if (id && id.indexOf(ARRIVAL_NOTIFY_PREFIX) === 0) {
      try { chrome.notifications.clear(id); } catch (_) {}
      arrivalOpenList();
    }
  });
} catch (_) {}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.source !== 'ub' || msg.type !== 'arrivalRefresh') return;
  arrivalCheck({ force: true }).then((r) => sendResponse({ ok: !!(r && r.ok), error: (r && r.error) || '' }));
  return true;
});

// 상품 조회는 별도 모듈로 격리한다. 위 로그인·writer lock 초기화 이후에 로드한다.
importScripts('erp.js', 'catalog-core.js', 'order-lookup-core.js', 'catalog-bg.js');
