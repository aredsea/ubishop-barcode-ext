(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  function message(text, error) { $('catalogSettingsMessage').textContent = text; $('catalogSettingsMessage').classList.toggle('error', !!error); }
  function tab(name, focus) {
    for (const key of ['catalog', 'tools']) {
      $(key + '-tab').setAttribute('aria-selected', String(key === name));
      $(key + '-tab').tabIndex = key === name ? 0 : -1;
      $(key + '-panel').hidden = key !== name;
    }
    if (focus) $(name + '-tab').focus();
    chrome.storage.session.set({ ubPopupTab: name }).catch(() => {});
  }
  for (const name of ['catalog', 'tools']) {
    $(name + '-tab').addEventListener('click', () => tab(name));
    $(name + '-tab').addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault(); tab(e.key === 'Home' ? 'catalog' : e.key === 'End' ? 'tools' : name === 'catalog' ? 'tools' : 'catalog', true);
    });
  }
  chrome.storage.session.get('ubPopupTab').then(s => { if (s.ubPopupTab === 'tools') tab('tools'); }).catch(() => {});
  $('manageAccounts').addEventListener('click', () => { tab('tools'); $('acct-add-btn').focus(); });
  async function load() {
    const s = await chrome.storage.local.get(['ubCatalogEnabled', 'ubCatalogAccount', 'ubAccounts']);
    $('catalogEnabled').checked = !!s.ubCatalogEnabled;
    $('catalogAccount').replaceChildren(new Option('조회 계정을 선택해요', ''));
    for (const a of s.ubAccounts || []) $('catalogAccount').add(new Option(a.alias || a.loginName || a.userid, a.userid));
    $('catalogAccount').value = s.ubCatalogAccount || '';
    $('catalogAccount').disabled = !(s.ubAccounts || []).length;
    $('catalogConnectionHint').textContent = $('catalogAccount').disabled ? '계정 관리에서 유비샵 계정을 먼저 등록해요.' : '유비샵 탭을 미리 열어둘 필요 없어요.';

  }
  async function saveConnection() {
    if ($('catalogEnabled').checked && !$('catalogAccount').value) {
      $('catalogEnabled').checked = false;
      message('조회용 계정을 먼저 선택해 주세요.', true); $('catalogAccount').focus(); return;
    }
    try { await chrome.storage.local.set({ ubCatalogEnabled: $('catalogEnabled').checked, ubCatalogAccount: $('catalogAccount').value }); message('연결 설정을 저장했어요.'); }
    catch (_) { await load(); message('저장하지 못했어요. 다시 시도해 주세요.', true); }
  }
  $('catalogEnabled').addEventListener('change', saveConnection);
  $('catalogAccount').addEventListener('change', saveConnection);
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.ubAccounts) load(); });
  load().catch(() => message('설정을 읽지 못했어요. 팝업을 다시 열어 주세요.', true));
})();
