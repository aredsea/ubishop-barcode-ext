(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  async function load() {
    const s = await chrome.storage.local.get(['ubCatalogEnabled', 'ubCatalogAccount', 'ubAccounts', 'ubClaudeKey', 'ubClaudeModel']);
    $('catalogEnabled').checked = !!s.ubCatalogEnabled;
    $('claudeKeyState').textContent = s.ubClaudeKey ? '저장됨' : '없음';
    $('claudeModel').value = s.ubClaudeModel || 'claude-sonnet-5-5';
    $('catalogAccount').replaceChildren(new Option('조회 계정을 선택해요', ''));
    for (const a of s.ubAccounts || []) $('catalogAccount').add(new Option(a.alias || a.loginName || a.userid, a.userid));
    $('catalogAccount').value = s.ubCatalogAccount || '';
  }
  $('claudeSave').addEventListener('click', async () => {
    const model = $('claudeModel').value.trim(), key = $('claudeKey').value.trim();
    if (!/^claude-[a-z0-9-]+$/.test(model)) { $('catalogSettingsMessage').textContent = 'Claude 모델 ID를 확인해 주세요.'; return; }
    if ($('catalogEnabled').checked && !$('catalogAccount').value) { $('catalogSettingsMessage').textContent = '조회용 계정을 먼저 선택해 주세요.'; return; }
    const patch = { ubCatalogEnabled: $('catalogEnabled').checked, ubCatalogAccount: $('catalogAccount').value, ubClaudeModel: model };
    if (key) patch.ubClaudeKey = key;
    try { await chrome.storage.local.set(patch); $('claudeKey').value = ''; await load(); $('catalogSettingsMessage').textContent = '설정을 저장했어요. 상품 검색 화면에서 다시 연결해 주세요.'; }
    catch (_) { $('catalogSettingsMessage').textContent = '설정을 저장하지 못했어요. 다시 시도해 주세요.'; }
  });
  $('claudeRemove').addEventListener('click', async () => { await chrome.storage.local.remove('ubClaudeKey'); $('claudeKey').value = ''; await load(); $('catalogSettingsMessage').textContent = 'Claude API 키를 지웠어요.'; });
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.ubAccounts) load(); });
  load();
})();
