(function () {
  'use strict';
  const C = globalThis.ubCatalog, $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search), native = params.get('mode') === 'native';
  let filters = {};
  try { filters = JSON.parse(params.get('filters') || '{}'); } catch (_) {}
  let generation = 0, busy = false, photo = '', page = 1, total = Number(params.get('total')) || 0, ready = native, tabMode = 'text';
  let results = [], imageCache = new Map(), previewUrl = '';
  function message(value, error) { $('message').textContent = value; $('message').classList.toggle('error', !!error); }
  function rpc(action, data) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ source: 'ub-catalog', action, ...data }, r => {
        const err = chrome.runtime.lastError;
        if (err || !r) return reject(new Error('확장 연결을 확인해 주세요. 확장을 업데이트한 뒤 다시 열 수 있어요.'));
        if (!r.ok) return reject(new Error(r.error || '상품을 조회하지 못했어요.'));
        resolve(r);
      });
    });
  }
  function request(p) {
    const req = { page: p || 1, filters };
    if ($('query').value.trim()) Object.assign(req, { query: $('query').value.trim(), field: $('field').value });
    return req;
  }
  function setBusy(value) {
    busy = value;
    for (const id of ['query', 'field', 'search', 'photo', 'scope', 'remove-photo', 'text-tab', 'image-tab']) $(id).disabled = value;
    $('image-search').disabled = value || !photo;
    $('stop').hidden = !value;
    $('results').setAttribute('aria-busy', String(value));
    $('paging').hidden = value || tabMode === 'image' || total <= 100;
  }
  function switchTab(name) {
    if (busy) return;
    tabMode = name;
    for (const key of ['text', 'image']) {
      $(key + '-tab').setAttribute('aria-selected', String(name === key));
      $(key + '-tab').tabIndex = name === key ? 0 : -1;
      $(key + '-panel').hidden = name !== key;
    }
    $('paging').hidden = name === 'image' || total <= 100;
  }
  for (const name of ['text', 'image']) {
    $(name + '-tab').addEventListener('click', () => switchTab(name));
    $(name + '-tab').addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault(); const next = e.key === 'Home' ? 'text' : e.key === 'End' ? 'image' : name === 'text' ? 'image' : 'text';
      switchTab(next); $(next + '-tab').focus();
    });
  }
  function element(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
  async function picture(product) {
    if (!product.image) return null;
    if (imageCache.has(product.image)) return imageCache.get(product.image);
    const pending = rpc('image', { url: product.image }).then(r => r.data);
    imageCache.set(product.image, pending);
    try {
      const data = await pending;
      while (imageCache.size > 128) imageCache.delete(imageCache.keys().next().value);
      return data;
    } catch (e) { imageCache.delete(product.image); throw e; }
  }
  async function fillThumbnails(queue, gen) {
    // 작은 화면에 아직 안 보이는 수백 장을 미리 요청하지 않는다.
    let cursor = 0;
    async function run() {
      while (cursor < queue.length && gen === generation) {
        const { product, img } = queue[cursor++];
        try { const data = await picture(product); if (data && gen === generation) img.src = data; }
        catch (_) { img.alt = '사진을 불러오지 못했어요'; }
      }
    }
    await Promise.all([run(), run(), run()]);
  }
  function render(products, gen) {
    $('results').replaceChildren();
    const queue = [];
    for (const p of products) {
      const card = element('article', null, 'product'), img = element('img');
      img.width = 240; img.height = 180; img.alt = p.name || '상품 사진';
      const meta = element('div', null, 'meta');
      if (p.score != null) { meta.append(element('span', '유사도 ' + p.score + ' / 100', 'score')); const bar=element('div',null,'similarity-track');const fill=element('span');fill.style.width=p.score+'%';bar.setAttribute('aria-hidden','true');bar.append(fill);meta.append(bar); }
      meta.append(element('h2', p.name), element('p', p.code), element('p', [p.spec, p.vendor].filter(Boolean).join(' · ')));
      if (p.reason) meta.append(element('p', p.reason));
      const a = element('a', '유비샵에서 보기'); a.href = p.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; meta.append(a);
      card.append(img, meta); $('results').append(card);
      if (p.image) queue.push({ product: p, img });
    }
    fillThumbnails(queue, gen);
  }
  async function connect(gen) {
    if (native) return;
    const st = await rpc('status');
    if (!st.configured) throw new Error('확장 팝업에서 계정을 등록하고 조회용 계정을 선택해 주세요.');
    $('connection').textContent = '유비샵에 자동 로그인하고 있어요';
    let s = await rpc('connect');
    const start = Date.now();
    while (!s.ready) {
      if (generation !== gen) throw new Error('요청을 중단했어요.');
      if (s.error) throw new Error(s.error);
      if (Date.now() - start > 100000) throw new Error('자동 로그인에 시간이 걸리고 있어요. 등록 비밀번호를 확인해 주세요.');
      await new Promise(r => setTimeout(r, 1000));
      s = await rpc('status');
    }
    ready = true; $('connection').textContent = '유비샵 연결됨'; $('reconnect').hidden = true;
  }
  function error(e) {
    if (e.message === 'LOGIN_REQUIRED') { ready = false; $('connection').textContent = '유비샵 재연결이 필요해요'; $('reconnect').hidden = native; message(native ? '유비샵 로그인이 풀렸어요. 다시 로그인한 뒤 검색해 주세요.' : '유비샵 로그인이 풀렸어요. 다시 연결을 누르면 자동 로그인해요.', true); }
    else message(e.message, true);
  }
  async function textSearch(p) {
    if (busy) return;
    const gen = ++generation; setBusy(true); message('상품을 찾고 있어요.');
    try {
      if (!ready) await connect(gen);
      const r = await rpc('search', request(p));
      if (generation !== gen) return;
      results = r.products; page = r.page; total = r.total; render(results, gen);
      $('prev').disabled = page <= 1; $('next').disabled = page * 100 >= total;
      $('page-label').textContent = page + ' / ' + Math.max(1, Math.ceil(total / 100));
      message(total ? total.toLocaleString('ko-KR') + '개 중 ' + results.length + '개를 보여드려요.' : '검색한 상품이 없어요. 다른 이름이나 코드로 찾아보세요.');
    } catch (e) { if (generation === gen) error(e); }
    finally { if (generation === gen) setBusy(false); }
  }
  $('search-form').addEventListener('submit', e => { e.preventDefault(); textSearch(1); });
  $('prev').addEventListener('click', () => textSearch(page - 1)); $('next').addEventListener('click', () => textSearch(page + 1));
  $('reconnect').addEventListener('click', async () => {
    if (busy) return; const gen = ++generation; setBusy(true);
    try { await connect(gen); message('연결했어요. 상품명이나 사진으로 검색할 수 있어요.'); } catch (e) { error(e); } finally { setBusy(false); }
  });
  function bitmap(data) { return new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('사진을 읽지 못했어요. 다른 사진을 올려 주세요.')); img.src = data; }); }
  async function resize(data, max) {
    const img = await bitmap(data), ratio = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.width * ratio)); c.height = Math.max(1, Math.round(img.height * ratio));
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', .82);
  }
  async function setPhoto(file) {
    if (busy || !file) return;
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type) || file.size > 15 * 1024 * 1024) return message('JPG·PNG·WebP·GIF 사진을 15MB 이하로 올려 주세요.', true);
    const gen = ++generation;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(file);
    try {
      const data = await resize(previewUrl, 768);
      if (generation !== gen) return;
      photo = data; $('preview').src = photo; $('preview-wrap').hidden = false; $('image-search').disabled = false;
      message('사진을 골랐어요. 비교 범위를 정하고 사진으로 찾기를 눌러 주세요.');
    } catch (e) { if (generation === gen) error(e); }
  }
  $('photo').addEventListener('change', () => setPhoto($('photo').files[0]));
  $('remove-photo').addEventListener('click', () => { ++generation; photo = ''; $('photo').value = ''; $('preview').removeAttribute('src'); $('preview-wrap').hidden = true; $('image-search').disabled = true; if (previewUrl) URL.revokeObjectURL(previewUrl); });
  for (const type of ['dragover', 'dragleave', 'drop']) $('drop').addEventListener(type, e => { e.preventDefault(); $('drop').classList.toggle('drag', type === 'dragover'); if (type === 'drop') setPhoto(e.dataTransfer.files[0]); });
  document.addEventListener('paste', e => { if (tabMode !== 'image') return; const f = Array.from(e.clipboardData.items).find(i => i.type.startsWith('image/')); if (f) { e.preventDefault(); setPhoto(f.getAsFile()); } });
  function estimate() {
    const n = $('scope').value === 'all' ? total : Math.min(100, total || 100);
    $('estimate').textContent = (total ? '비교 대상 최대 ' + n.toLocaleString('ko-KR') + '개 · Claude 호출 최대 ' + (Math.ceil(n / C.BATCH_SIZE) + 1) + '회. ' : '') + '64개씩 사진을 묶고 상위 후보만 크게 다시 비교해요. 내부 Claude Vision으로 여러 후보를 추천해요.';
  }
  $('scope').addEventListener('change', estimate);
  async function contactSheet(candidates) {
    const cols = 8, size = 160, row = 180;
    const c = document.createElement('canvas'); c.width = cols * size; c.height = Math.ceil(candidates.length / cols) * row;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center';
    for (let i = 0; i < candidates.length; i++) {
      const img = await bitmap(candidates[i].data), scale = Math.min((size - 8) / img.width, (size - 8) / img.height);
      const x = (i % cols) * size, y = Math.floor(i / cols) * row;
      ctx.drawImage(img, x + (size - img.width * scale) / 2, y + (size - img.height * scale) / 2, img.width * scale, img.height * scale);
      ctx.fillStyle = '#16232a'; ctx.fillText(candidates[i].seq, x + size / 2, y + 174);
    }
    return c.toDataURL('image/jpeg', .78);
  }
  async function imageSearch() {
    if (busy || !photo) return;
    const gen = ++generation; setBusy(true); $('results').replaceChildren(); message('비교할 상품을 읽고 있어요.');
    const seen = new Set(), pool = new Map(), hits = new Map();
    let scanned = 0, compared = 0, skipped = 0, calls = 0, cacheHits = 0, inputTokens = 0, outputTokens = 0, pending = [];
    function usage(r) { r.cached ? cacheHits++ : calls++; inputTokens += Number(r.usage && r.usage.input) || 0; outputTokens += Number(r.usage && r.usage.output) || 0; }
    async function compare() {
      if (!pending.length || gen !== generation) return;
      const batch = pending; pending = [];
      message(scanned.toLocaleString('ko-KR') + '개 확인 · 사진 ' + compared + '개 비교 · Claude 후보를 추리고 있어요.');
      const sheet = await contactSheet(batch);
      if (gen !== generation) return;
      const r = await rpc('vision', { image: photo, candidates: batch.map(p => ({ seq: p.seq })), sheet });
      usage(r); compared += batch.length;
      for (const m of r.matches) hits.set(m.seq, { ...pool.get(m.seq), ...m });
      if (gen === generation) render([...hits.values()].sort((a,b) => b.score - a.score).slice(0,12), gen);
    }
    try {
      if (!ready) await connect(gen);
      await rpc('status');
      let pages = 1;
      for (let p = 1; p <= pages; p++) {
        if (gen !== generation) return;
        const r = await rpc('search', request(p));
        if (gen !== generation) return;
        total = r.total; estimate(); pages = $('scope').value === 'all' ? Math.max(1, Math.ceil(total / 100)) : 1;
        if (pages > 1000) throw new Error('검색 대상이 많아요. 매입처나 분류로 범위를 좁힌 뒤 검색해 주세요.');
        if (p > 1 && (!r.products.length || r.products.every(x => seen.has(x.seq)))) throw new Error('다음 상품 목록을 읽지 못했어요. 지금까지 확인한 후보를 보여드려요.');
        for (const product of r.products) {
          if (gen !== generation) return;
          if (seen.has(product.seq)) continue; seen.add(product.seq); scanned++; pool.set(product.seq, product);
          if (!product.image) { skipped++; continue; }
          let data;
          try { data = await picture(product); if (data) await bitmap(data); }   // 깨진 사진 한 장이 검색 전체를 멈추지 않게 여기서 거른다.
          catch (_) { skipped++; continue; }
          if (gen !== generation) return;
          if (!data) { skipped++; continue; }
          pending.push({ seq: product.seq, data });
          if (pending.length === C.BATCH_SIZE) await compare();
        }
      }
      await compare(); if (gen !== generation) return;
      const top = [...hits.values()].sort((a,b) => b.score - a.score).slice(0,12);
      if (top.length) {
        message('상위 후보 ' + top.length + '개를 큰 사진으로 다시 비교하고 있어요.');
        const candidates = [];
        for (const p of top) candidates.push({ seq: p.seq, data: await resize(await picture(p), 512) });
        if (gen !== generation) return;
        const r = await rpc('vision', { image: photo, candidates }); usage(r);
        if (gen !== generation) return;
        render(r.matches.map(m => ({ ...pool.get(m.seq), ...m })), gen);
        results = r.matches;
      } else { results = []; render([], gen); }
      const range = $('scope').value === 'all' ? '검색 조건 전체' : '앞 100개';
      message(range + ' 중 사진 ' + compared.toLocaleString('ko-KR') + '개를 비교했어요. ' + (results.length ? results.length + '개 후보를 찾았어요.' : '유사한 후보가 없어요. 범위를 넓히거나 제품이 크게 나온 사진으로 찾아보세요.') + ' · 사진 없음/조회 실패 ' + skipped + '개 · API ' + calls + '회' + (cacheHits ? ' · 재사용 ' + cacheHits + '회' : '') + ' · 입력 ' + inputTokens.toLocaleString('ko-KR') + ' / 출력 ' + outputTokens.toLocaleString('ko-KR') + ' 토큰');
    } catch (e) { if (gen === generation) { error(e); $('message').textContent += ' 지금까지 비교한 사진 ' + compared + '개 · API ' + calls + '회.'; } }
    finally { if (gen === generation) setBusy(false); }
  }
  $('image-search').addEventListener('click', imageSearch);
  $('stop').addEventListener('click', () => { ++generation; rpc('cancel').catch(() => {}); setBusy(false); message('중단했어요. 지금까지 찾은 후보는 남겨뒀어요.'); });
  if (native) { $('intro').textContent = '기초상품관리의 검색 조건 안에서 상품 사진을 비교해요.'; $('connection').textContent = '현재 유비샵 계정 사용'; switchTab('image'); }
  document.addEventListener('keydown', e => { if (native && e.key === 'Escape') parent.postMessage({ source: 'ub-catalog-ui', action: 'close' }, new URL(document.referrer).origin); });
  rpc('status').then(s => { if (!native) { $('connection').textContent = s.configured ? '조회할 때 자동으로 연결해요' : '확장에서 조회 계정을 선택해 주세요'; $('reconnect').hidden = !s.configured; if (s.configured) textSearch(1); } }).catch(error);
  estimate();
})();
