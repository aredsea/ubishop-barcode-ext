const DEADLINE = Object.freeze({
  start: 15000,
  loggingOut: 45000,
  logoutRetry: 2000,
  toLogin: 45000,
  submitted: 45000,
  enteringPms: 15000,
  flow: 90000,
  maxAttempts: 3
});

function normalizeProbe(raw) {
  const required = ['host', 'url', 'path', 'hasForm', 'hasLogout', 'hasPms', 'pmsHref', 'captcha', 'loginName', 'ambiguous'];
  const partial = !raw || required.some(key => !Object.prototype.hasOwnProperty.call(raw, key));
  const source = raw || {};
  return {
    host: typeof source.host === 'string' ? source.host : '',
    url: typeof source.url === 'string' ? source.url : '',
    path: typeof source.path === 'string' ? source.path : '',
    hasForm: source.hasForm === true,
    hasLogout: source.hasLogout === true,
    hasPms: source.hasPms === true,
    pmsHref: typeof source.pmsHref === 'string' && source.pmsHref ? source.pmsHref : null,
    captcha: source.captcha === true,
    loginName: typeof source.loginName === 'string' ? source.loginName : '',
    ambiguous: partial || source.ambiguous === true
  };
}

function fsmNormName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
}

function fsmFail(failureCode, terminalReason) {
  return { action: 'fail', failureCode, terminalReason: terminalReason || failureCode };
}

function fsmExpired(flow, now) {
  const budget = DEADLINE[flow && flow.phase];
  return Number.isFinite(budget) && Number.isFinite(flow && flow.enteredAt) && now - flow.enteredAt > budget;
}

// 로그아웃 직후 '정상 착지' 판정. honsu114 는 '/' 를 '/mall/main.ubs' 로 리다이렉트하므로
// 루트만 허용하면 실제로는 어떤 경로도 통과하지 못한다(v3.6.4 회귀의 원인).
function fsmIsLogoutLanding(probe) {
  if (!/(^|\.)honsu114\.com$/i.test(probe.host)) return false;
  return /^(?:\/|\/mall\/?|\/mall\/(?:main|login)\.ubs)$/i.test(probe.path);
}

function fsmWithAttemptCap(flow, decision) {
  if (!['logout', 'navigateLogin', 'fillLogin', 'navigatePms'].includes(decision.action)) return decision;
  const attempts = flow && flow.attempts || {};
  if ((attempts[flow.phase] || 0) >= DEADLINE.maxAttempts) return fsmFail('max_attempts');
  return decision;
}

// PMS 로그아웃은 honsu114 쪽 로그인을 남겨 두는 때가 있다(2026-12-11 실측: 홈에 로그인된 채로
// 64.9초 멈춤). 누른 지 logoutRetry 가 지나도 로그인 상태면 지금 화면에서 다시 로그아웃한다.
function fsmLogoutRetryDue(flow, now) {
  const last = flow.lastTransition;
  const retries = flow.attempts && flow.attempts.logoutRetry || 0;
  return !!last && last.reason === 'logout' && Number.isFinite(last.at)
    && now - last.at >= DEADLINE.logoutRetry && retries < DEADLINE.maxAttempts;
}

function decide(flow, rawProbe, now) {
  flow = flow || {};
  const probe = normalizeProbe(rawProbe);
  const phase = flow.phase;
  const expired = fsmExpired(flow, now);
  const accountId = fsmNormName(flow.accountId);
  const targetKnown = !!fsmNormName(flow.targetLoginName);
  const target = fsmNormName(flow.targetLoginName || flow.accountId);
  const observed = fsmNormName(probe.loginName);
  const submittedForTarget = !!flow.submittedFor && fsmNormName(flow.submittedFor) === accountId;
  const flowExpired = Number.isFinite(flow.startedAt) && now - flow.startedAt > DEADLINE.flow;

  if (!probe.ambiguous && probe.host && !/(^|\.)(ubshop\.biz|honsu114\.com)$/i.test(probe.host)) {
    return fsmFail('ambiguous_page', 'unrelated_host');
  }

  if (probe.ambiguous || (probe.hasForm && probe.hasLogout)) {
    return expired || flowExpired
      ? fsmFail('ambiguous_page', flowExpired ? 'flow_deadline' : 'ambiguous_page')
      : { action: 'wait' };
  }

  if (phase === 'enteringPms' && probe.hasPms) {
    return { action: 'succeed', nextPhase: 'done', terminalReason: 'pms_observed' };
  }

  // PMS 세션 생성이 거부되면 honsu114 로 되튕긴다. 이동 중인 짧은 구간과 구분하기 위해
  // enteringPms 마감 전에는 기다리고, 마감된 뒤에만 원인을 특정해 실패시킨다.
  if (phase === 'enteringPms' && !probe.hasPms && /(^|\.)honsu114\.com$/i.test(probe.host)) {
    return (expired || flowExpired) ? fsmFail('pms_entry_bounced') : { action: 'wait' };
  }

  if (probe.hasLogout && observed && observed === target) {
    if (probe.pmsHref) return fsmWithAttemptCap(flow, { action: 'navigatePms', nextPhase: 'enteringPms' });
    if (phase === 'start') return { action: 'skip', nextPhase: 'done', terminalReason: 'already_target' };
    return (expired || flowExpired) ? fsmFail('pms_link_missing') : { action: 'wait' };
  }

  if ((phase === 'submitted' || submittedForTarget) && probe.hasLogout && observed && !targetKnown) {
    if (probe.pmsHref) return fsmWithAttemptCap(flow, { action: 'navigatePms', nextPhase: 'enteringPms' });
    return { action: 'succeed', nextPhase: 'done', terminalReason: 'target_login_bootstrapped' };
  }

  if (phase === 'submitted' && probe.hasForm) return fsmFail('login_reappeared');
  if (phase === 'submitted' && probe.hasLogout && observed && targetKnown && observed !== target) return fsmFail('wrong_account');
  if (submittedForTarget && probe.hasForm) return fsmFail('login_reappeared');
  if (submittedForTarget && probe.hasLogout && observed && targetKnown && observed !== target) return fsmFail('wrong_account');
  if (phase === 'submitted' && probe.hasLogout && !observed) {
    return expired || flowExpired
      ? fsmFail('ambiguous_page', flowExpired ? 'flow_deadline' : 'login_identity_unavailable')
      : { action: 'wait' };
  }

  if (flowExpired) {
    if (phase === 'loggingOut' && probe.hasLogout) return fsmFail('logout_no_effect', 'flow_deadline');
    return fsmFail(phase === 'submitted' ? 'probe_timeout' : 'nav_timeout', 'flow_deadline');
  }

  if (probe.hasForm) {
    if (flow.submittedFor) return fsmFail('login_reappeared');
    // P1-1(공동검수): 보이는 캡차(sysUser.fcaptcha / reCAPTCHA bframe)가 떠 있으면 채우지도
    // 제출하지도 않고 fail-closed 한다. 사용자 모델상 캡차=자격증명 문제이므로 제출은 무의미하고
    // 락아웃 위험만 있다. (반자동 캡차 UX 는 사용자 결정대로 재도입하지 않는다.)
    if (probe.captcha) return fsmFail('captcha_present', 'captcha_present');
    return fsmWithAttemptCap(flow, {
      action: 'fillLogin',
      nextPhase: 'submitted',
      setSubmittedFor: flow.accountId
    });
  }

  if (phase === 'submitted') {
    return expired ? fsmFail('probe_timeout') : { action: 'wait' };
  }

  if (phase === 'enteringPms') {
    return expired ? fsmFail('nav_timeout') : { action: 'wait' };
  }

  if (phase === 'loggingOut') {
    if (probe.hasLogout && !expired && fsmLogoutRetryDue(flow, now)) return { action: 'logout', nextPhase: 'loggingOut' };
    if (probe.hasLogout) return expired ? fsmFail('logout_no_effect') : { action: 'wait' };
    // 착지 경로 무관하게 진행한다 — 로그아웃 후 어느 탭(ERP=ubshop.biz 포함)에서 떨어져도
    // 로그아웃만 됐으면(로그아웃 링크 없음) 로그인 페이지로 네비게이트한다. 무관 호스트는
    // line ~68 의 호스트 안전판이 여전히 막고, ubshop.biz·honsu114.com 는 통과한다.
    return fsmWithAttemptCap(flow, { action: 'navigateLogin', nextPhase: 'toLogin' });
  }

  if (phase === 'toLogin') {
    if (probe.hasLogout) return fsmWithAttemptCap(flow, { action: 'logout', nextPhase: 'loggingOut' });
    return expired ? fsmFail('nav_timeout') : { action: 'wait' };
  }

  if (phase === 'start') {
    if (probe.hasLogout) return fsmWithAttemptCap(flow, { action: 'logout', nextPhase: 'loggingOut' });
    return fsmWithAttemptCap(flow, { action: 'navigateLogin', nextPhase: 'toLogin' });
  }

  if (phase === 'done') return { action: 'succeed', nextPhase: 'done', terminalReason: flow.terminalReason || 'already_done' };
  if (phase === 'failed') return fsmFail(flow.lastFailureCode || 'ambiguous_page', flow.terminalReason || 'already_failed');
  return fsmFail('ambiguous_page', 'unknown_phase');
}

if (typeof module !== 'undefined' && module.exports) { module.exports = { decide, normalizeProbe, DEADLINE }; }
