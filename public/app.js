// AI 測試沙盒 — 純前端，API Key 存在 localStorage，直接從瀏覽器呼叫各家 API。
import { PROVIDERS, streamChat, fetchModels, isImageModel } from './providers.js';

const LS = {
  keys: 'aisb.keys',
  models: 'aisb.models',
  params: 'aisb.params',
  sessions: 'aisb.sessions',
  current: 'aisb.current',
};

// ---------- storage ----------
function load(k, d) {
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; }
}
function save(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
}

// ---------- state ----------
let keys = { openai: '', gemini: '', anthropic: '', ...load(LS.keys, {}) };
let modelLists = load(LS.models, {});
let params = { system: '', temperature: 1, useTemp: false, maxTokens: 4096, imgAspect: 'auto', imgQuality: 'auto', ...load(LS.params, {}) };
const $ = s => document.querySelector(s);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

let sessions = load(LS.sessions, []);
let session = sessions.find(s => s.id === load(LS.current, null)) || newSession();
let attachments = [];
let controller = null;

function modelsFor(p) {
  return modelLists[p]?.length ? modelLists[p] : PROVIDERS[p].fallback;
}
function newPanel(provider) {
  return { id: uid(), provider, model: modelsFor(provider)[0], enabled: true, messages: [] };
}
function newSession() {
  return { id: uid(), title: '新對話', createdAt: Date.now(), updatedAt: Date.now(), panels: Object.keys(PROVIDERS).map(newPanel) };
}

// ---------- 圖片存在 IndexedDB（localStorage 只有約 5MB）----------
const idb = (() => {
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('aisb', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('images');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('images', mode);
      const req = fn(t.objectStore('images'));
      t.oncomplete = () => res(req?.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    put: (k, v) => run('readwrite', s => { s.put(v, k); }),
    get: k => run('readonly', s => s.get(k)),
    del: k => run('readwrite', s => { s.delete(k); }),
  };
})();
const allImages = s => s.panels.flatMap(p => p.messages.flatMap(m => m.images || []));
async function stashImages(s) {
  for (const img of allImages(s)) {
    if (img.ref || !img.data) continue;
    const ref = uid();
    try { await idb.put(ref, img.data); img.ref = ref; } catch {}
  }
}
async function hydrate(s) {
  for (const img of allImages(s)) {
    if (img.data || !img.ref) continue;
    try { img.data = (await idb.get(img.ref)) || null; } catch {}
  }
}
function dropImages(s) {
  for (const img of allImages(s)) if (img.ref) idb.del(img.ref).catch(() => {});
}
// 存 localStorage 時：已存進 IndexedDB 的圖片只留 ref
function serialize(v) {
  return JSON.stringify(v, function (k, val) {
    if (k === '_el' || k === 'pending') return undefined;
    if (k === 'data' && this.ref) return undefined;
    return val;
  });
}

// ---------- persistence ----------
let warnedQuota = false;
let persistChain = Promise.resolve();
function persist() {
  persistChain = persistChain.then(doPersist).catch(() => {});
  return persistChain;
}
async function doPersist() {
  await stashImages(session);
  session.updatedAt = Date.now();
  const hasContent = session.panels.some(p => p.messages.length);
  const others = sessions.filter(s => s.id !== session.id);
  sessions = hasContent ? [session, ...others] : others;
  save(LS.current, session.id);
  try { localStorage.setItem(LS.sessions, serialize(sessions)); return; } catch {}
  // 超過 localStorage 容量：把歷史中的圖片移除後再存
  const slim = sessions.map(s => ({
    ...s,
    panels: s.panels.map(p => ({
      ...p,
      messages: p.messages.map(m => (m.images?.some(i => !i.ref) ? { ...m, images: m.images.filter(i => i.ref), imagesOmitted: m.images.filter(i => !i.ref).length } : m)),
    })),
  }));
  let ok = false;
  try { localStorage.setItem(LS.sessions, serialize(slim)); ok = true; } catch {}
  if (ok) {
    if (!warnedQuota) { toast('儲存空間不足，對話紀錄中的圖片已省略（目前畫面不受影響）'); warnedQuota = true; }
  } else {
    toast('儲存空間已滿，請到「對話紀錄」刪除一些舊對話');
  }
}

// ---------- rendering ----------
function md(text) {
  if (window.marked && window.DOMPurify) {
    return DOMPurify.sanitize(marked.parse(text, { breaks: true, gfm: true }));
  }
  const d = document.createElement('div'); d.textContent = text; return d.innerHTML.replace(/\n/g, '<br>');
}
function fmtMs(ms) { return ms == null ? '–' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`; }

function renderDatalists() {
  for (const p of Object.keys(PROVIDERS)) {
    const dl = $(`#dl-${p}`);
    dl.innerHTML = '';
    for (const m of modelsFor(p)) { const o = document.createElement('option'); o.value = m; dl.appendChild(o); }
  }
}

function renderPanels() {
  const root = $('#panels');
  root.innerHTML = '';
  for (const panel of session.panels) root.appendChild(renderPanel(panel));
}

function renderPanel(panel) {
  const el = document.createElement('section');
  el.className = `panel p-${panel.provider}${panel.enabled ? '' : ' off'}`;
  el.dataset.id = panel.id;

  const head = document.createElement('div');
  head.className = 'panel-head';

  const chk = document.createElement('input');
  chk.type = 'checkbox'; chk.checked = panel.enabled; chk.title = '這次送出要不要包含此模型';
  chk.onchange = () => { panel.enabled = chk.checked; el.classList.toggle('off', !chk.checked); persist(); };

  const sel = document.createElement('select');
  for (const [k, v] of Object.entries(PROVIDERS)) {
    const o = document.createElement('option'); o.value = k; o.textContent = v.short; sel.appendChild(o);
  }
  sel.value = panel.provider;

  const model = document.createElement('input');
  model.className = 'model'; model.value = panel.model; model.placeholder = '模型 ID';
  model.setAttribute('list', `dl-${panel.provider}`);
  const badge = document.createElement('span');
  badge.className = 'badge'; badge.textContent = '🎨 繪圖'; badge.title = '這是繪圖模型，會回傳圖片';
  const syncBadge = () => badge.classList.toggle('hidden', !isImageModel(panel.provider, panel.model));
  syncBadge();
  model.onchange = () => { panel.model = model.value.trim(); syncBadge(); persist(); };
  model.onfocus = () => { model.dataset.prev = model.value; model.value = ''; };
  model.onblur = () => { if (!model.value.trim()) model.value = model.dataset.prev || panel.model; panel.model = model.value.trim(); syncBadge(); };

  sel.onchange = () => {
    panel.provider = sel.value;
    panel.model = modelsFor(sel.value)[0];
    el.replaceWith(renderPanel(panel));
    persist();
  };

  const clear = document.createElement('button');
  clear.className = 'icon'; clear.textContent = '⟲'; clear.title = '清除此欄對話';
  clear.onclick = () => { if (controller) return; panel.messages = []; el.replaceWith(renderPanel(panel)); persist(); };

  const dup = document.createElement('button');
  dup.className = 'icon'; dup.textContent = '⧉'; dup.title = '複製此欄（同模型、空白對話）';
  dup.onclick = () => {
    const np = { ...newPanel(panel.provider), model: panel.model };
    session.panels.splice(session.panels.indexOf(panel) + 1, 0, np);
    el.after(renderPanel(np)); persist();
  };

  const rm = document.createElement('button');
  rm.className = 'icon'; rm.textContent = '✕'; rm.title = '移除此欄';
  rm.onclick = () => {
    if (controller) return;
    session.panels = session.panels.filter(p => p !== panel);
    el.remove(); persist();
  };

  head.append(chk, sel, badge, model, clear, dup, rm);

  const msgs = document.createElement('div');
  msgs.className = 'msgs';
  if (!panel.messages.length) {
    msgs.innerHTML = `<div class="empty">${PROVIDERS[panel.provider].label}<br>${keys[panel.provider] ? '準備就緒' : '尚未設定 API Key'}</div>`;
  }
  for (const m of panel.messages) msgs.appendChild(renderMsg(m));

  el.append(head, msgs);
  requestAnimationFrame(() => { msgs.scrollTop = msgs.scrollHeight; });
  return el;
}

function renderMsg(m) {
  const el = document.createElement('div');
  m._el = el;
  fillMsg(m);
  return el;
}

function fillMsg(m) {
  const el = m._el;
  if (!el) return;
  el.className = `msg ${m.role}${m.error ? ' error' : ''}`;
  el.innerHTML = '';
  if (m.role === 'user') {
    if (m.images?.length) {
      const box = document.createElement('div'); box.className = 'imgs';
      for (const img of m.images) {
        if (!img.data) continue;
        const i = document.createElement('img'); i.src = `data:${img.mime};base64,${img.data}`;
        i.onclick = () => openLightbox(img); box.appendChild(i);
      }
      el.appendChild(box);
    }
    if (m.imagesOmitted) {
      const o = document.createElement('div'); o.className = 'omitted'; o.textContent = `（${m.imagesOmitted} 張圖片因儲存空間未保留）`; el.appendChild(o);
    }
    el.appendChild(document.createTextNode(m.text || ''));
    return;
  }
  const body = document.createElement('div');
  body.className = 'body';
  if (m.error) body.textContent = `⚠️ ${m.error}`;
  else body.innerHTML = md(m.text || '');
  if (m.pending) body.classList.add('cursor');
  if (m.images?.length || m.imagesOmitted) {
    const box = document.createElement('div'); box.className = 'gen-imgs';
    for (const img of m.images || []) {
      if (!img.data) { const o = document.createElement('div'); o.className = 'omitted'; o.textContent = '（圖片已不在這個瀏覽器中）'; box.appendChild(o); continue; }
      const i = document.createElement('img'); i.src = `data:${img.mime};base64,${img.data}`; i.title = '點擊放大／下載';
      i.onclick = () => openLightbox(img); box.appendChild(i);
    }
    if (m.imagesOmitted) { const o = document.createElement('div'); o.className = 'omitted'; o.textContent = `（${m.imagesOmitted} 張圖片因儲存空間未保留）`; box.appendChild(o); }
    el.appendChild(box);
  }
  if (m.text || m.error || m.pending) el.appendChild(body);
  if (m.pending && m.imageMode && !m.text && !m.images?.length) body.textContent = '🎨 繪圖中，通常需要 10–60 秒…';

  if (!m.pending) {
    const s = m.stats || {};
    const meta = document.createElement('div'); meta.className = 'meta';
    const parts = [m.model, `首字 ${fmtMs(s.ttft)}`, `總計 ${fmtMs(s.total)}`];
    if (s.in != null || s.out != null) parts.push(`tokens 入 ${s.in ?? '–'} / 出 ${s.out ?? '–'}`);
    if (m.note) parts.push(m.note);
    if (!m.images?.length && s.out && s.total && s.ttft != null && s.total > s.ttft) parts.push(`${(s.out / ((s.total - s.ttft) / 1000)).toFixed(1)} tok/s`);
    if (m.stopped) parts.push('已停止');
    for (const p of parts) { const sp = document.createElement('span'); sp.textContent = p; meta.appendChild(sp); }
    if (m.text) {
      const c = document.createElement('button'); c.className = 'icon copy'; c.textContent = '複製';
      c.onclick = async () => { try { await navigator.clipboard.writeText(m.text); c.textContent = '已複製'; } catch { c.textContent = '失敗'; } };
      meta.appendChild(c);
    }
    el.appendChild(meta);
  }
}

const pendingFrames = new Set();
function scheduleFill(m) {
  if (pendingFrames.has(m)) return;
  pendingFrames.add(m);
  requestAnimationFrame(() => {
    pendingFrames.delete(m);
    const box = m._el?.parentElement;
    const atBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    fillMsg(m);
    if (box && atBottom) box.scrollTop = box.scrollHeight;
  });
}

// ---------- send ----------
function buildHistory(msgs) {
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'user') {
      const next = msgs[i + 1];
      if (next && next.role === 'assistant' && (next.error || (!next.text && !next.images?.length))) { i++; continue; }
      out.push(m);
    } else if (!m.error && (m.text || m.images?.length)) out.push(m);
  }
  return out;
}

async function send() {
  if (controller) return;
  const text = $('#prompt').value.trim();
  if (!text && !attachments.length) return;
  const targets = session.panels.filter(p => p.enabled);
  if (!targets.length) return toast('請至少勾選一個模型欄位');
  const noModel = targets.find(p => !p.model);
  if (noModel) return toast(`${PROVIDERS[noModel.provider].short} 欄位還沒填模型`);
  const missing = [...new Set(targets.filter(p => !keys[p.provider]).map(p => PROVIDERS[p.provider].short))];
  if (missing.length) { toast(`缺少 API Key：${missing.join('、')}`); openSettings(); return; }

  const images = attachments.map(a => ({ mime: a.mime, data: a.data }));
  $('#prompt').value = '';
  attachments = []; renderAttachments();
  if (session.title === '新對話') session.title = (text || '圖片提問').slice(0, 40);

  controller = new AbortController();
  setRunning(true);
  await Promise.all(targets.map(p => runPanel(p, { text, images }, controller.signal)));
  controller = null;
  setRunning(false);
  persist();
}

async function runPanel(panel, { text, images }, signal) {
  const panelEl = document.querySelector(`.panel[data-id="${panel.id}"] .msgs`);
  if (panelEl && !panel.messages.length) panelEl.innerHTML = '';
  const user = { role: 'user', text, images };
  panel.messages.push(user);
  const history = buildHistory(panel.messages);
  const reply = { role: 'assistant', text: '', images: [], pending: true, model: panel.model, provider: panel.provider, stats: {}, imageMode: isImageModel(panel.provider, panel.model) };
  panel.messages.push(reply);
  panelEl?.append(renderMsg(user), renderMsg(reply));
  if (panelEl) panelEl.scrollTop = panelEl.scrollHeight;

  const t0 = performance.now();
  try {
    await streamChat(panel.provider, {
      model: panel.model, key: keys[panel.provider], history, params, signal,
      onText: d => {
        if (reply.stats.ttft == null) reply.stats.ttft = performance.now() - t0;
        reply.text += d; scheduleFill(reply);
      },
      onImage: img => {
        if (reply.stats.ttft == null) reply.stats.ttft = performance.now() - t0;
        reply.images.push(img); scheduleFill(reply);
      },
      onSig: sig => { if (!reply.gsig) reply.gsig = sig; },
      onNote: n => { reply.note = n; },
      onUsage: u => Object.assign(reply.stats, u),
    });
    if (!reply.text && !reply.images.length) {
      reply.error = reply.imageMode
        ? '模型沒有回傳圖片（可能被安全過濾，換個描述再試試）'
        : '模型沒有回傳文字內容（可能被安全過濾、或 max tokens 都用在思考上了）';
    }
  } catch (e) {
    if (e.name === 'AbortError') { reply.stopped = true; if (!reply.text) reply.error = '已停止'; }
    else reply.error = e.message || String(e);
  }
  reply.stats.total = performance.now() - t0;
  reply.pending = false;
  fillMsg(reply);
}

function setRunning(on) {
  $('#btn-send').classList.toggle('hidden', on);
  $('#btn-stop').classList.toggle('hidden', !on);
}

// ---------- attachments ----------
async function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('image/')) continue;
    try { attachments.push(await prepImage(f)); } catch { toast(`無法讀取圖片 ${f.name}`); }
  }
  renderAttachments();
}

// 大圖縮到長邊 1568px，減少 token 與儲存空間
function prepImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const MAX = 1568;
        const okType = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type);
        if (okType && Math.max(img.width, img.height) <= MAX && file.size < 3.5e6) {
          const [head, data] = reader.result.split(',');
          return resolve({ mime: head.slice(5, head.indexOf(';')), data });
        }
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        const url = c.toDataURL('image/jpeg', 0.88);
        resolve({ mime: 'image/jpeg', data: url.split(',')[1] });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function renderAttachments() {
  const box = $('#attachments');
  box.innerHTML = '';
  attachments.forEach((a, i) => {
    const d = document.createElement('div'); d.className = 'att';
    const img = document.createElement('img'); img.src = `data:${a.mime};base64,${a.data}`;
    const b = document.createElement('button'); b.textContent = '✕';
    b.onclick = () => { attachments.splice(i, 1); renderAttachments(); };
    d.append(img, b); box.appendChild(d);
  });
}

// ---------- settings ----------
function openSettings() {
  const rows = $('#key-rows');
  rows.innerHTML = '';
  for (const [p, info] of Object.entries(PROVIDERS)) {
    const row = document.createElement('div'); row.className = 'key-row';
    row.innerHTML = `
      <h3>${info.label} <a href="${info.keyUrl}" target="_blank" rel="noopener">取得 API Key ↗</a></h3>
      <div class="key-line">
        <input type="password" placeholder="${info.keyHint}" autocomplete="off" spellcheck="false" />
        <button class="btn small" data-act="toggle">顯示</button>
        <button class="btn small" data-act="test">測試並載入模型</button>
      </div>
      <div class="key-status"></div>`;
    const input = row.querySelector('input');
    const status = row.querySelector('.key-status');
    input.value = keys[p] || '';
    const n = modelLists[p]?.length;
    status.textContent = keys[p] ? (n ? `已儲存，已載入 ${n} 個模型` : '已儲存（尚未載入模型清單，使用預設清單）') : '未設定';
    input.onchange = () => { keys[p] = input.value.trim(); save(LS.keys, keys); status.className = 'key-status'; status.textContent = keys[p] ? '已儲存' : '未設定'; };
    row.querySelector('[data-act=toggle]').onclick = e => {
      input.type = input.type === 'password' ? 'text' : 'password';
      e.target.textContent = input.type === 'password' ? '顯示' : '隱藏';
    };
    row.querySelector('[data-act=test]').onclick = async () => {
      keys[p] = input.value.trim(); save(LS.keys, keys);
      if (!keys[p]) { status.className = 'key-status err'; status.textContent = '請先輸入 API Key'; return; }
      status.className = 'key-status'; status.textContent = '連線中…';
      try {
        const list = await fetchModels(p, keys[p]);
        if (!list.length) throw new Error('沒有取得任何可用模型');
        modelLists[p] = list; save(LS.models, modelLists);
        renderDatalists();
        status.className = 'key-status ok'; status.textContent = `✓ 連線成功，載入 ${list.length} 個模型`;
      } catch (e) {
        status.className = 'key-status err'; status.textContent = `✗ ${e.message}`;
      }
    };
    rows.appendChild(row);
  }
  $('#settings-modal').classList.remove('hidden');
}
function closeSettings() {
  $('#settings-modal').classList.add('hidden');
  renderPanels();
}

// ---------- params ----------
function initParams() {
  const sys = $('#p-system'), temp = $('#p-temp'), use = $('#p-usetemp'), max = $('#p-max'), val = $('#p-temp-val');
  const aspect = $('#p-aspect'), quality = $('#p-quality');
  sys.value = params.system; temp.value = params.temperature; use.checked = params.useTemp; max.value = params.maxTokens;
  aspect.value = params.imgAspect; quality.value = params.imgQuality;
  const sync = () => {
    params = { system: sys.value, temperature: +temp.value, useTemp: use.checked, maxTokens: +max.value || 4096, imgAspect: aspect.value, imgQuality: quality.value };
    val.textContent = use.checked ? params.temperature.toFixed(2) : '（使用模型預設）';
    temp.disabled = !use.checked;
    save(LS.params, params);
  };
  [sys, temp, use, max, aspect, quality].forEach(e => e.addEventListener('input', sync));
  sync();
}

// ---------- history ----------
function renderHistory() {
  const list = $('#history-list');
  list.innerHTML = '';
  const all = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  if (!all.length) { list.innerHTML = '<li class="muted">還沒有對話紀錄</li>'; return; }
  for (const s of all) {
    const li = document.createElement('li');
    if (s.id === session.id) li.className = 'active';
    const models = s.panels.map(p => p.model).join('、');
    li.innerHTML = `<div class="h-main"><div class="h-title"></div><div class="h-sub"></div></div><button class="icon" title="刪除">🗑</button>`;
    li.querySelector('.h-title').textContent = s.title;
    li.querySelector('.h-sub').textContent = `${new Date(s.updatedAt).toLocaleString()} · ${models}`;
    li.onclick = async () => {
      if (controller) return toast('請等目前的回覆結束');
      await hydrate(s);
      session = s; save(LS.current, s.id); renderPanels(); closeDrawer();
    };
    li.querySelector('button').onclick = e => {
      e.stopPropagation();
      if (!confirm(`刪除「${s.title}」？此動作無法復原。`)) return;
      sessions = sessions.filter(x => x.id !== s.id);
      dropImages(s);
      try { localStorage.setItem(LS.sessions, serialize(sessions)); } catch {}
      if (s.id === session.id) { session = newSession(); renderPanels(); }
      renderHistory();
    };
    list.appendChild(li);
  }
}
function openDrawer() { renderHistory(); $('#history-drawer').classList.remove('hidden'); }
function closeDrawer() { $('#history-drawer').classList.add('hidden'); }

function clean(s) {
  return JSON.parse(JSON.stringify(s, (k, v) => (k === '_el' || k === 'pending' || k === 'ref' ? undefined : v)));
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function safeName(t) { return (t || 'chat').replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 40) || 'chat'; }
function toMarkdown(s) {
  let out = `# ${s.title}\n\n_${new Date(s.createdAt).toLocaleString()}_\n\n`;
  for (const p of s.panels) {
    out += `## ${PROVIDERS[p.provider].short} · ${p.model}\n\n`;
    for (const m of p.messages) {
      if (m.role === 'user') out += `**🧑 使用者**${m.images?.length ? `（附 ${m.images.length} 張圖）` : ''}\n\n${m.text}\n\n`;
      else if (m.images?.length && !m.error) {
        out += `**🤖 ${m.model}** — 生成 ${m.images.length} 張圖，總計 ${fmtMs(m.stats?.total)}\n\n${m.text ? m.text + '\n\n' : ''}`;
        for (const img of m.images) if (img.data) out += `![generated](data:${img.mime};base64,${img.data})\n\n`;
      }
      else {
        const st = m.stats || {};
        out += `**🤖 ${m.model}** — 首字 ${fmtMs(st.ttft)}，總計 ${fmtMs(st.total)}，tokens ${st.in ?? '–'}/${st.out ?? '–'}\n\n${m.error ? `⚠️ ${m.error}` : m.text}\n\n`;
      }
    }
  }
  return out;
}

// ---------- misc ----------
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

// ---------- wire up ----------
$('#btn-send').onclick = send;
$('#btn-stop').onclick = () => controller?.abort();
$('#prompt').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
});
$('#prompt').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); addFiles(files); }
});
$('#file-input').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
$('#panels').addEventListener('dragover', e => e.preventDefault());
$('#panels').addEventListener('drop', e => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });

$('#btn-add-panel').onclick = () => {
  const p = newPanel('openai');
  session.panels.push(p);
  const el = renderPanel(p);
  $('#panels').appendChild(el);
  el.scrollIntoView({ behavior: 'smooth', inline: 'end' });
  persist();
};
$('#btn-new').onclick = () => {
  if (controller) return toast('請等目前的回覆結束');
  persist();
  const prev = session.panels.map(p => ({ ...newPanel(p.provider), model: p.model, enabled: p.enabled }));
  session = newSession();
  if (prev.length) session.panels = prev; // 沿用上一個對話的模型配置
  save(LS.current, session.id);
  renderPanels();
};
$('#btn-params').onclick = () => $('#params-bar').classList.toggle('hidden');
$('#btn-settings').onclick = openSettings;
document.querySelectorAll('[data-close]').forEach(b => (b.onclick = closeSettings));
$('#settings-modal').addEventListener('click', e => { if (e.target.id === 'settings-modal') closeSettings(); });
$('#btn-history').onclick = openDrawer;
document.querySelector('[data-close-drawer]').onclick = closeDrawer;
$('#btn-export-md').onclick = () => download(`${safeName(session.title)}.md`, toMarkdown(session), 'text/markdown');
$('#btn-export-json').onclick = () => download(`${safeName(session.title)}.json`, JSON.stringify(clean(session), null, 2), 'application/json');
$('#btn-export-all').onclick = async () => {
  for (const s of sessions) await hydrate(s);
  download('ai-sandbox-all.json', JSON.stringify(clean(sessions), null, 2), 'application/json');
};
$('#import-input').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const arr = (Array.isArray(data) ? data : [data]).filter(s => s && s.id && Array.isArray(s.panels));
    if (!arr.length) throw new Error();
    const ids = new Set(arr.map(s => s.id));
    for (const s of arr) for (const img of allImages(s)) delete img.ref;
    for (const s of arr) await stashImages(s);
    sessions = [...arr, ...sessions.filter(s => !ids.has(s.id))];
    try { localStorage.setItem(LS.sessions, serialize(sessions)); } catch { toast('儲存空間不足，部分資料可能未保存'); }
    renderHistory(); toast(`已匯入 ${arr.length} 筆對話`);
  } catch { toast('匯入失敗：不是有效的對話 JSON'); }
};
$('#btn-clear-all').onclick = () => {
  if (!confirm('清除這個瀏覽器中所有 API Key、模型清單、參數與對話紀錄？此動作無法復原。')) return;
  Object.values(LS).forEach(k => localStorage.removeItem(k));
  const r = indexedDB.deleteDatabase('aisb');
  r.onsuccess = r.onerror = r.onblocked = () => location.reload();
};
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeDrawer(); $('#lightbox').classList.add('hidden'); if (!$('#settings-modal').classList.contains('hidden')) closeSettings(); }
});

// ---------- lightbox ----------
let lightboxImg = null;
function openLightbox(img) {
  lightboxImg = img;
  $('#lightbox img').src = `data:${img.mime};base64,${img.data}`;
  $('#lightbox').classList.remove('hidden');
}
$('#lightbox').addEventListener('click', e => { if (e.target.id === 'lightbox' || e.target.dataset.closeLb != null) $('#lightbox').classList.add('hidden'); });
$('#lb-download').onclick = () => {
  if (!lightboxImg) return;
  const bin = atob(lightboxImg.data);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  const ext = (lightboxImg.mime.split('/')[1] || 'png').replace('jpeg', 'jpg');
  download(`ai-image-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${ext}`, arr, lightboxImg.mime);
};

renderDatalists();
initParams();
await hydrate(session);
renderPanels();
if (!Object.values(keys).some(Boolean)) setTimeout(openSettings, 300);
