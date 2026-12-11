/* 팝업 메뉴 — 유비샵 스킨모드(마스터) + 세부옵션.
 * 상태: chrome.storage.local
 *   { ubSkin:OFF, ubAutoSync:OFF, ubEditPopup:OFF, ubHqConfirm:OFF, ubOrderImport:ON, ubSaleImport:ON }
 *   ubSidebar·ubPageSize·ubThumbEdit·ubFactoryInfo 는 상시 기능(skin.js 가 항상 ON) — 팝업 옵션에서 제외.
 * 적용은 skin.js 가 ubSkin && 개별옵션 으로 게이팅.
 */
(function () {
  'use strict';

  const D = {
    ubSkin: false, ubAutoSync: false,
    ubEditPopup: false, ubHqConfirm: false, ubOrderImport: true, ubSaleImport: true,
    ubArrivalWatch: true
  };

  const $ = id => document.getElementById(id);
  const skin = $('skin');
  const autoSync = $('autoSync');
  const editPopup = $('editPopup');
  const hqConfirm = $('hqConfirm');
  const orderImport = $('orderImport');
  const saleImport = $('saleImport');
  const arrivalWatch = $('arrivalWatch');
  const sub = $('sub');

  try { $('ver').textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) {}

  function render(s) {
    skin.checked = !!s.ubSkin;
    autoSync.checked = !!s.ubAutoSync;
    editPopup.checked = !!s.ubEditPopup;
    hqConfirm.checked = !!s.ubHqConfirm;
    orderImport.checked = !!s.ubOrderImport;
    saleImport.checked = !!s.ubSaleImport;
    arrivalWatch.checked = !!s.ubArrivalWatch;
    sub.classList.toggle('hidden', !s.ubSkin);
    [autoSync, editPopup, hqConfirm, orderImport, saleImport].forEach(el => { el.disabled = !s.ubSkin; });
  }

  function load(cb) { chrome.storage.local.get(D, cb); }
  function save(patch) { chrome.storage.local.set(patch); }

  load(render);

  skin.addEventListener('change', () => { save({ ubSkin: skin.checked }); load(render); });
  autoSync.addEventListener('change', () => save({ ubAutoSync: autoSync.checked }));
  editPopup.addEventListener('change',   () => save({ ubEditPopup: editPopup.checked }));
  hqConfirm.addEventListener('change',   () => save({ ubHqConfirm: hqConfirm.checked }));
  orderImport.addEventListener('change', () => save({ ubOrderImport: orderImport.checked }));
  saleImport.addEventListener('change',  () => save({ ubSaleImport: saleImport.checked }));
  arrivalWatch.addEventListener('change', () => save({ ubArrivalWatch: arrivalWatch.checked }));
  $('arrivalList').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('pages/arrival.html') }); });

  // 아틀리에 조회 열쇠 — 입력란은 password 형식, 저장 후 값은 다시 보이지 않고 '저장됨/없음' 만 표시한다.
  const LKEY = 'ubSlLedgerKey';
  const lkInput = $('ledgerKey'), lkState = $('ledgerKeyState');
  function showLedgerKeyState() {
    chrome.storage.local.get({ [LKEY]: '' }, (r) => { lkState.textContent = String(r[LKEY] || '').trim() ? '저장됨' : '없음'; });
  }
  showLedgerKeyState();
  $('ledgerKeySave').addEventListener('click', () => {
    const v = lkInput.value.trim();
    const done = () => { lkInput.value = ''; showLedgerKeyState(); };
    if (v) chrome.storage.local.set({ [LKEY]: v }, done); else chrome.storage.local.remove(LKEY, done);
  });

  // 새 버전 감지 시 알림 블록 노출 + 재로드 버튼.
  // background.js checkUpdate 가 chrome.storage.local.ubUpdateAvailable 에 신버전
  // 문자열을 세팅한다(같지 않으면 반영). 팝업 열 때마다 이 값을 확인.
  try {
    chrome.storage.local.get({ ubUpdateAvailable: '' }, (r) => {
      const remoteVer = r && r.ubUpdateAvailable;
      const localVer = chrome.runtime.getManifest().version;
      // 원격이 **더 새 버전일 때만** 알린다 — 로컬이 앞서는(미배포 브랜치 테스트) 상황에서 다운그레이드를 '새 버전'으로 띄웠다(2026-09-15).
      const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };
      if (remoteVer && newer(remoteVer, localVer)) {
        const block = document.getElementById('update-block');
        const verLbl = document.getElementById('update-ver');
        if (verLbl) verLbl.textContent = 'v' + localVer + ' → v' + remoteVer;
        if (block) block.style.display = 'block';
      }
    });
    const btn = document.getElementById('update-btn');
    const msg = document.getElementById('update-msg');
    // 새 버전 다운로드가 끝나면(onUpdateAvailable) 즉시 재시작하여 적용.
    try {
      chrome.runtime.onUpdateAvailable.addListener(() => {
        try { chrome.runtime.reload(); } catch (_) {}
      });
    } catch (_) {}
    function setMsg(t) { if (msg) msg.textContent = t || ''; }
    if (btn) btn.addEventListener('click', () => {
      // ★ chrome.runtime.reload() 는 "재시작"일 뿐 새 crx 를 받아오지 못한다.
      //   force_installed 확장은 requestUpdateCheck() 로 update_url(GitHub update.xml)
      //   을 확인 → 새 crx 다운로드 → onUpdateAvailable 또는 reload() 로 적용해야 한다.
      btn.disabled = true;
      const orig = btn.textContent;
      btn.textContent = 'GitHub에서 새 버전 받는 중…';
      setMsg('update.xml 확인 중… (방금 올린 버전은 최대 5분 지연될 수 있어요)');
      let settled = false;
      const finish = (status) => {
        if (settled) return; settled = true;
        if (status === 'update_available') {
          btn.textContent = '새 버전 적용 중…';
          setMsg('새 버전을 받았습니다. 확장을 다시 시작합니다.');
          try { chrome.runtime.reload(); } catch (_) {}
          return;
        }
        if (status === 'no_update') {
          setMsg('아직 최신으로 안 보입니다. GitHub 반영 대기(~5분) 후 다시 눌러주세요. 급하면 크롬을 완전히 껐다 켜세요.');
        } else if (status === 'throttled') {
          setMsg('검사 빈도 제한입니다. 잠시 후 다시 눌러주세요.');
        } else {
          setMsg('업데이트 확인 실패. 크롬을 완전히 종료 후 다시 켜면 자동 적용됩니다.');
        }
        btn.textContent = orig; btn.disabled = false;
      };
      try {
        const p = chrome.runtime.requestUpdateCheck((status) => finish(status));
        // MV3 는 Promise 도 반환 → 콜백 미호출 환경 대비
        if (p && typeof p.then === 'function') {
          p.then((r) => finish(Array.isArray(r) ? r[0] : (r && r.status) || r))
           .catch(() => finish('error'));
        }
      } catch (e) { finish('error'); }
      // 안전망: 15초 내 응답 없으면 안내
      setTimeout(() => finish('timeout'), 15000);
    });
  } catch (_) {}
})();

/* =============================================================================
 *  계정 빠른 전환 — 다계정 관리 + 자동 로그아웃/로그인 트리거
 *  비번은 AES-GCM 으로 암호화해 chrome.storage.local 에 저장(평문 아님).
 *  [전환] → ubPendingLogin 저장 + 현재 탭 로그아웃 → autologin.js(honsu114) 가 이어받음.
 * ========================================================================== */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const listEl = $('acct-list'), formEl = $('acct-form');
  if (!listEl) return;

  const failureText = {
    login_reappeared: '로그인 실패 — 비밀번호 확인',
    nav_timeout: '시간 초과 — 다시 시도',
    logout_no_effect: '로그아웃이 되지 않았습니다 — 직접 로그아웃한 뒤 다시 시도하세요',
    pms_entry_bounced: 'PMS 진입이 거부됐습니다 — PMS 버튼을 직접 눌러 주세요',
    user_cancelled: '계정 전환을 취소했습니다 — 현재 로그인 상태는 되돌리지 않았습니다',
    probe_timeout: '시간 초과 — 다시 시도',
    ambiguous_page: '페이지 상태 불명',
    wrong_account: '다른 계정으로 로그인됨',
    max_attempts: '전환 반복 초과',
    decrypt_fail: '계정 정보 복호화 실패 — 계정을 다시 등록해야 합니다',
    account_missing: '계정 정보를 찾을 수 없음',
    fields_missing: '로그인 입력칸을 찾지 못했습니다 — 페이지를 새로고침한 뒤 다시 시도하세요',
    readback_mismatch: '로그인 입력값 확인에 실패했습니다 — 자동완성을 끄고 다시 시도하세요',
    login_not_submitted: '로그인이 제출되지 않았습니다 — 직접 로그인한 뒤 다시 시도하세요',
    login_injection_failed: '로그인 자동 입력에 실패했습니다 — 탭을 새로고침한 뒤 다시 시도하세요',
    logout_injection_failed: '자동 로그아웃에 실패했습니다 — 직접 로그아웃한 뒤 다시 시도하세요',
    pms_link_missing: 'PMS 이동 링크를 찾지 못했습니다 — 페이지를 새로고침한 뒤 다시 시도하세요',
    orchestrator_error: '계정 전환 중 오류가 발생했습니다 — 페이지를 새로고침한 뒤 다시 시도하세요',
    tab_gone: '전환하던 탭이 닫혔습니다 — 탭을 다시 연 뒤 시도하세요',
    // fsm 이 내는 코드인데 표에 없어 실패해도 문구가 안 떴다(Sol 검수 지적).
    captcha_present: '비밀번호가 틀렸을 가능성이 있어 보안문자(캡차)가 필요합니다 — 비밀번호를 확인하고 직접 로그인하세요'
  };
  const terminalText = {
    unrelated_host: '다른 페이지로 이동되어 전환 중단',
    flow_deadline: '시간 초과 — 다시 시도',
    account_missing: '계정 정보를 찾을 수 없음',
    orchestrator_error: '계정 전환 중 오류가 발생했습니다 — 페이지를 새로고침한 뒤 다시 시도하세요',
    tab_gone: '전환하던 탭이 닫혔습니다 — 탭을 다시 연 뒤 시도하세요'
  };
  const STATUS_BASE = 'display:none;margin:0 0 8px;padding:8px 10px;border-radius:8px;font-size:11px;font-weight:700;line-height:1.4;';
  const STATUS_FAIL = STATUS_BASE + 'background:#fff3f3;color:#b42318;border:1px solid #f0b4b4;';
  const STATUS_PROGRESS = STATUS_BASE + 'background:#eef6ff;color:#1d4ed8;border:1px solid #bfd7f5;';
  const phaseText = {
    start: '시작',
    loggingOut: '로그아웃 중',
    toLogin: '로그인 화면으로 이동 중',
    submitted: '로그인 제출됨 · 결과 확인 중',
    enteringPms: 'PMS 진입 중',
    done: '완료'
  };
  const statusEl = document.createElement('div');
  statusEl.setAttribute('role', 'status');
  statusEl.style.cssText = STATUS_FAIL;
  listEl.parentNode.insertBefore(statusEl, listEl);
  // 전환을 시작조차 못 한 경우를 즉시 보여준다(flow 가 기록되지 않아 renderFlowStatus 로는 안 뜬다).
  function showFail(text) {
    try {
      statusEl.style.cssText = STATUS_FAIL;
      statusEl.textContent = text;
      statusEl.style.display = 'block';
    } catch (_) {}
  }

  function flowStatusText(flow, now) {
    if (!flow) return null;
    if (!flow.active) return failureText[flow.lastFailureCode] || terminalText[flow.terminalReason] || null;
    const phase = phaseText[flow.phase] || '전환 진행 중';
    const base = Number.isFinite(flow.startedAt) ? flow.startedAt
      : (Number.isFinite(flow.enteredAt) ? flow.enteredAt : now);
    const ageMs = Math.max(0, now - base);
    const seconds = Math.floor(ageMs / 1000);
    const slow = ageMs > 20000
      ? ' · 예상보다 오래 걸립니다 — 그대로 두시면 자동으로 계속됩니다'
      : '';
    return phase + ' · ' + seconds + '초 경과' + slow;
  }

  async function renderFlowStatus() {
    try {
      const { ubLoginFlow } = await chrome.storage.local.get('ubLoginFlow');
      const text = flowStatusText(ubLoginFlow, Date.now());
      if (!text) { statusEl.style.display = 'none'; return; }
      statusEl.style.cssText = ubLoginFlow.active ? STATUS_PROGRESS : STATUS_FAIL;
      statusEl.textContent = text;
      statusEl.style.display = 'block';
    } catch (_) {}
  }

  // autologin.js 와 동일한 키 파생(AES-GCM). 소금은 최초 1회 생성해 저장.
  async function vaultKey() {
    let g = await chrome.storage.local.get('ubLoginSalt');
    let saltB64 = g && g.ubLoginSalt;
    if (!saltB64) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      saltB64 = btoa(String.fromCharCode(...salt));
      await chrome.storage.local.set({ ubLoginSalt: saltB64 });
    }
    const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
    const pass = new TextEncoder().encode('ubshop-acct-vault-v2');
    const base = await crypto.subtle.importKey('raw', pass, 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function enc(text) {
    const key = await vaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
    return { iv: btoa(String.fromCharCode(...iv)), ct: btoa(String.fromCharCode(...new Uint8Array(ct))) };
  }

  const uid = () => 'a' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
  const getAccounts = async () => (await chrome.storage.local.get('ubAccounts')).ubAccounts || [];
  const setAccounts = (list) => chrome.storage.local.set({ ubAccounts: list });
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const normName = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();

  // 활성 탭이 honsu114 면 현재 로그인 표시명(li.user "쇼핑몰 님")을 읽어 정규화 반환.
  // 확장 페이지라 chrome.scripting 사용 가능(manifest scripting 권한·host_permissions honsu114).
  // 실패/미해당이면 '' → 배지 없이 렌더(부가기능이므로 조용히 생략).
  async function currentLoginName() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !/honsu114\.com$/i.test(new URL(tab.url).hostname)) return '';
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, world: 'MAIN',
        func: () => { const u = document.querySelector('li.user') || document.querySelector('.user'); return u ? (u.textContent || '').replace(/\s*님\s*$/, '').replace(/\s+/g, ' ').trim() : ''; }
      });
      return (res && res[0] && res[0].result) || '';
    } catch (_) { return ''; }
  }

  async function renderList() {
    const accs = await getAccounts();
    if (!accs.length) { listEl.innerHTML = '<div class="acct-empty">아직 등록한 계정이 없어요. 위의 계정 추가를 눌러 주세요.</div>'; return; }
    const cur = normName(await currentLoginName());
    listEl.innerHTML = accs.map(a => {
      const isCur = cur && a.loginName && normName(a.loginName) === cur;
      return `<div class="acct-row${isCur ? ' acct-cur' : ''}"><div class="acct-meta"><b>${esc(a.alias || a.userid)}</b><span>${esc(a.userid)}</span></div>` +
        (isCur ? `<span class="acct-badge" title="현재 로그인된 계정">● 현재</span>` : '') +
        `<button class="acct-go" data-id="${a.id}">전환</button>` +
        `<button class="acct-del" data-id="${a.id}" title="삭제">✕</button></div>`;
    }).join('');
    listEl.querySelectorAll('.acct-go').forEach(b => { b.setAttribute('aria-label', (accs.find(a=>a.id===b.dataset.id)?.alias || '계정') + '으로 전환'); b.addEventListener('click', () => switchTo(b.dataset.id)); });
    listEl.querySelectorAll('.acct-del').forEach(b => { b.setAttribute('aria-label', (accs.find(a=>a.id===b.dataset.id)?.alias || '계정') + ' 삭제'); b.addEventListener('click', () => del(b.dataset.id)); });
  }
  async function del(id) {
    if (!confirm('이 계정을 삭제할까요?')) return;
    await setAccounts((await getAccounts()).filter(a => a.id !== id));
    renderList();
  }
  async function add() {
    const alias = $('acct-alias').value.trim();
    const userid = $('acct-id').value.trim();
    const pw = $('acct-pw').value;
    if (!userid || !pw) { alert('아이디와 비밀번호를 입력하세요.'); return; }
    const pwEnc = await enc(pw);
    const accs = await getAccounts();
    accs.push({ id: uid(), alias, userid, pwEnc });
    await setAccounts(accs);
    $('acct-alias').value = ''; $('acct-id').value = ''; $('acct-pw').value = '';
    formEl.style.display = 'none';
    renderList();
  }
  async function switchTo(id) {
    // background(SW) 오케스트레이터가 chrome.scripting(MAIN world)로 CSP 우회하며
    // 현재 화면 판별 → 로그아웃 → 로그인 → PMS 진입까지 진행한다.
    let tab = null;
    try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch (_) {}
    // 🔴 응답을 기다린다. 종전엔 보내자마자 팝업을 닫아서, startSwitch 가 즉시
    //   'account not found' / 'no tab' 으로 거절해도 flow 가 기록되지 않아 **이전 실패 문구가
    //   그대로 남았다**(Sol 검수 지적). 시작조차 못 한 것과 진행 중 실패는 구분돼야 한다.
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({
        source: 'ub', type: 'ubSwitchAccount', accountId: id, tabId: tab && tab.id, tabUrl: tab && tab.url
      });
    } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
    if (res && res.ok === false) {
      const m = { 'account not found': '계정 정보를 찾을 수 없음', 'no tab': '활성 탭을 찾을 수 없음' };
      showFail(m[res.error] || ('전환을 시작하지 못했습니다: ' + res.error));
      return;   // 팝업을 닫지 않는다 — 사용자가 사유를 봐야 한다
    }
    window.close();
  }

  $('acct-add-btn').addEventListener('click', () => {
    formEl.style.display = formEl.style.display === 'none' ? 'block' : 'none';
  });
  $('acct-save').addEventListener('click', add);
  $('acct-cancel').addEventListener('click', () => { formEl.style.display = 'none'; });
  renderFlowStatus();
  setInterval(renderFlowStatus, 1000);
  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes && changes.ubLoginFlow) renderFlowStatus();
    });
  } catch (_) {}
  renderList();
})();
