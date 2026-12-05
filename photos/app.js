/* 포토드라이브 — 서버 없이 이 기기(브라우저) 안에 사진을 폴더로 정리해 보관합니다.
 * 데이터: IndexedDB 'photodrive' (db.js) · 설정: localStorage 'pd.*'
 * 화면: #/drive  #/folder/<id>  #/photos  #/recent  #/starred  #/trash  #/search/<검색어> */
import * as db from './db.js';
import { sha256, readExif, makeThumb } from './media.js';
import { buildZip, readZip } from './zip.js';

const ROOT = 'root';
const DAY = 864e5;
const TRASH_DAYS = 30;
const META = 'photodrive.json';
const FINE = matchMedia('(pointer: fine)').matches;
const COARSE = matchMedia('(pointer: coarse)').matches;
const NARROW = matchMedia('(max-width: 639px)');
const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
  tif: 'image/tiff', tiff: 'image/tiff',
};
const CAN_SHARE = (() => {
  try { return !!navigator.canShare?.({ files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] }); } catch { return false; }
})();

/* ───────── 유틸 ───────── */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ic = (n, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const extOf = (name) => (/\.([^./]+)$/.exec(name || '')?.[1] || '').toLowerCase();
const mimeOf = (name) => MIME[extOf(name)] || '';
const isImage = (f) => (f.type && f.type.startsWith('image/') && f.type !== 'image/svg+xml') || !!mimeOf(f.name);
const num = (n) => n.toLocaleString('ko-KR');
const pad = (n) => String(n).padStart(2, '0');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`; };

function fmtSize(b) {
  if (!b) return '0 B';
  if (b < 1024) return `${b} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return `${b < 10 ? b.toFixed(1) : Math.round(b)} ${u[i]}`;
}
function fmtDay(t) {
  const d = new Date(t);
  return d.getFullYear() === new Date().getFullYear()
    ? `${d.getMonth() + 1}월 ${d.getDate()}일`
    : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}
const fmtFull = (t) => new Date(t).toLocaleString('ko-KR', {
  year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});

const pref = {
  get(k, d) { try { const v = localStorage.getItem(`pd.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`pd.${k}`, JSON.stringify(v)); } catch { /* 저장 불가 무시 */ } },
};

/* ───────── 상태 ───────── */
const S = {
  items: new Map(),        // id → 폴더/사진
  byHash: new Map(),       // 내용 해시 → Set(id)  (중복 판별)
  view: 'drive', folder: ROOT, q: '',
  sel: new Set(), selMode: false, anchor: null, selActs: [],
  order: [],               // 화면에 보이는 순서 (범위 선택·모두 선택)
  photos: [],              // 화면에 보이는 사진 순서 (사진 보기 좌우 이동)
  sort: pref.get('sort', { key: 'name', dir: 1 }),
  layout: pref.get('layout', 'grid'),
  dedupe: pref.get('dedupe', true),
};
const get = (id) => S.items.get(id);

/* 휴지통 밖(살아 있는) 항목의 트리 색인. 항목이 바뀌면 touch()로 다시 만듭니다. */
let IDX = null;
function idx() {
  if (IDX) return IDX;
  const kids = new Map();
  for (const it of S.items.values()) {
    if (it.trashed) continue;
    let a = kids.get(it.parent);
    if (!a) kids.set(it.parent, (a = []));
    a.push(it);
  }
  const live = new Set();
  const stack = [ROOT];
  while (stack.length) {
    for (const c of kids.get(stack.pop()) || []) {
      live.add(c.id);
      if (c.type === 'folder') stack.push(c.id);
    }
  }
  return (IDX = { kids, live });
}
const touch = () => { IDX = null; };
const isLive = (id) => id === ROOT || idx().live.has(id);
const kidsOf = (fid) => idx().kids.get(fid) || [];
function livePhotos() {
  const out = [];
  for (const id of idx().live) { const it = get(id); if (it.type === 'photo') out.push(it); }
  return out;
}

function addItem(it) {
  S.items.set(it.id, it);
  if (it.hash) {
    let s = S.byHash.get(it.hash);
    if (!s) S.byHash.set(it.hash, (s = new Set()));
    s.add(it.id);
  }
  if (IDX && !it.trashed) {   // 업로드 중 색인을 매번 다시 만들지 않도록 이어 붙임
    let a = IDX.kids.get(it.parent);
    if (!a) IDX.kids.set(it.parent, (a = []));
    a.push(it);
    if (it.parent === ROOT || IDX.live.has(it.parent)) IDX.live.add(it.id);
  }
}
function dropItem(id) {
  const it = get(id);
  if (!it) return;
  S.items.delete(id);
  S.byHash.get(it.hash)?.delete(id);
  const u = thumbs.get(id);
  if (u) { URL.revokeObjectURL(u); thumbs.delete(id); }
}
function liveDuplicate(hash) {
  for (const id of S.byHash.get(hash) || []) if (isLive(id)) return get(id);
  return null;
}

function pathOf(fid) {
  const out = [];
  for (let x = get(fid), n = 0; x && x.type === 'folder' && n < 100; x = get(x.parent), n++) out.unshift(x);
  return out;
}
const folderName = (fid) => (fid === ROOT ? '내 드라이브' : get(fid)?.name || '내 드라이브');
const folderHash = (fid) => (fid === ROOT || !fid ? '#/drive' : `#/folder/${fid}`);
const currentDest = () => (S.view === 'drive' && isLive(S.folder) ? S.folder : ROOT);

/* ───────── 미리보기 이미지 ───────── */
const thumbs = new Map();   // id → objectURL (오래된 것부터 정리)
async function thumbUrl(id) {
  let u = thumbs.get(id);
  if (u) { thumbs.delete(id); thumbs.set(id, u); return u; }
  const b = await db.get('thumbs', id).catch(() => null);
  if (!b) return null;
  if (thumbs.has(id)) return thumbs.get(id);
  u = URL.createObjectURL(b);
  thumbs.set(id, u);
  if (thumbs.size > 4000) {
    const [k, old] = thumbs.entries().next().value;
    URL.revokeObjectURL(old);
    thumbs.delete(k);
  }
  return u;
}
const io = new IntersectionObserver((ents) => {
  for (const e of ents) {
    if (!e.isIntersecting) continue;
    io.unobserve(e.target);
    thumbUrl(e.target.dataset.thumb).then((u) => {
      if (u) e.target.src = u;
      else e.target.replaceWith(Object.assign(document.createElement('span'), { innerHTML: ic('photo', 'ph') }).firstChild);
    });
  }
}, { rootMargin: '800px 0px' });

/* ───────── 화면 그리기 ───────── */
const TITLES = { photos: '사진', recent: '최근 항목', starred: '중요', trash: '휴지통', search: '검색' };
const SORTS = [['name', '이름'], ['taken', '촬영 날짜'], ['added', '추가한 날짜'], ['size', '파일 크기']];
const EMPTY = {
  root: ['photos', '사진을 올려 보세요', '＋ 버튼으로 사진이나 폴더를 고르거나, 이 화면에 끌어다 놓으세요. 사진은 이 기기 안에만 저장됩니다.', true],
  folder: ['folder', '빈 폴더입니다', '이 폴더에 사진을 올리거나 다른 곳의 사진을 옮겨 오세요.', true],
  photos: ['photos', '사진이 없습니다', '올린 사진이 촬영한 날짜순으로 여기에 모입니다.', true],
  recent: ['clock', '최근에 추가한 사진이 없습니다', '', true],
  starred: ['star-o', '중요 항목이 없습니다', '자주 보는 사진이나 폴더에 ★ 중요 표시를 해 두면 여기서 바로 찾을 수 있습니다.'],
  trash: ['trash', '휴지통이 비어 있습니다', ''],
  search: ['search', '검색 결과가 없습니다', '파일·폴더 이름, 카메라, 날짜(예: 2026-08, 8월 30일)로 찾을 수 있습니다.'],
};

function render() {
  document.body.dataset.view = S.view;
  document.title = `${S.view === 'drive' ? folderName(S.folder) : S.view === 'search' ? `${S.q} - 검색` : TITLES[S.view]} - 포토드라이브`;
  for (const a of $$('[data-nav]')) a.classList.toggle('on', a.dataset.nav === S.view);
  renderCrumbs();
  renderTools();
  renderContent();
  renderSelbar();
  storageSoon();
}

function renderCrumbs() {
  const el = $('#crumbs');
  if (S.view !== 'drive') {
    el.innerHTML = `<h1 class="crumb cur">${S.view === 'search' ? `‘${esc(S.q)}’ 검색 결과` : TITLES[S.view]}</h1>`;
    return;
  }
  const parts = [{ id: ROOT, name: '내 드라이브' }, ...pathOf(S.folder)];
  el.innerHTML = parts.map((p, i) => (i ? ic('chevron-right', 'sep') : '') + (i === parts.length - 1
    ? `<button class="crumb cur" id="curCrumb" data-drop="${p.id}">${esc(p.name)}${ic('expand')}</button>`
    : `<a class="crumb" href="${folderHash(p.id)}" data-drop="${p.id}">${esc(p.name)}</a>`)).join('');
  el.scrollLeft = el.scrollWidth;
}

function renderTools() {
  const label = SORTS.find(([k]) => k === S.sort.key)?.[1] || '이름';
  $('#sortBtn').innerHTML = `${label}${ic(S.sort.dir > 0 ? 'arrow-up' : 'arrow-down')}`;
  $('#sortBtn').title = '정렬 기준';
  const toList = S.layout === 'grid';
  $('#layoutBtn').innerHTML = ic(toList ? 'list' : 'grid');
  $('#layoutBtn').title = toList ? '목록으로 보기' : '바둑판으로 보기';
  $('#layoutBtn').setAttribute('aria-label', $('#layoutBtn').title);
}

function renderContent() {
  const c = $('#content');
  S.order = [];
  S.photos = [];
  let html = '';
  switch (S.view) {
    case 'drive': html = listing(sorted(kidsOf(S.folder))) || empty(S.folder === ROOT ? 'root' : 'folder'); break;
    case 'photos': html = timeline(livePhotos().sort(byTakenDesc), (p) => monthLabel(p.taken)) || empty('photos'); break;
    case 'recent': html = timeline(livePhotos().sort((a, b) => b.added - a.added).slice(0, 600), (p) => recentLabel(p.added)) || empty('recent'); break;
    case 'starred': html = listing(sorted(livePhotosAndFolders().filter((x) => x.starred))) || empty('starred'); break;
    case 'search': html = listing(sorted(search(S.q))) || empty('search'); break;
    case 'trash': html = trashView(); break;
  }
  c.innerHTML = html;
  for (const img of $$('img[data-thumb]', c)) io.observe(img);
}

const byTakenDesc = (a, b) => (b.taken || b.added) - (a.taken || a.added);
const monthLabel = (t) => { const d = new Date(t); return `${d.getFullYear()}년 ${d.getMonth() + 1}월`; };
function recentLabel(t) {
  const today = startOfDay(Date.now());
  if (t >= today) return '오늘';
  if (t >= today - DAY) return '어제';
  if (t >= today - 7 * DAY) return '지난 7일';
  if (t >= today - 30 * DAY) return '지난 30일';
  return '그 이전';
}
function livePhotosAndFolders() {
  return [...idx().live].map(get);
}

function sorted(list, { key, dir } = S.sort) {
  const coll = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
  const val = { taken: (x) => x.taken || x.added, added: (x) => x.added, size: (x) => x.size || 0 }[key];
  return list.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;   // 폴더가 항상 먼저
    const r = val ? val(a) - val(b) : 0;
    return (r || coll.compare(a.name, b.name)) * dir;
  });
}

function search(q) {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return livePhotosAndFolders().filter((x) => {
    let hay = `${x.name} ${x.camera || ''}`;
    if (x.type === 'photo') {
      const d = new Date(x.taken);
      const y = d.getFullYear(), m = d.getMonth() + 1, dd = d.getDate();
      hay += ` ${y}-${pad(m)}-${pad(dd)} ${y}.${pad(m)}.${pad(dd)} ${y}.${m}.${dd} ${y}년 ${m}월 ${dd}일`;
    }
    hay = hay.toLowerCase();
    return terms.every((w) => hay.includes(w));
  });
}

const selc = (id) => (S.sel.has(id) ? ' sel' : '');
const dragAttr = FINE ? ' draggable="true"' : '';
const checkHTML = `<span class="check">${ic('check')}</span>`;
const moreHTML = `<button class="icon-btn more" aria-label="더보기">${ic('more')}</button>`;

function thumbHTML(p) {
  if (p.noThumb) return ic('photo', 'ph');
  const u = thumbs.get(p.id);
  return u ? `<img src="${u}" alt="">` : `<img data-thumb="${p.id}" alt="">`;
}
const folderTile = (f) => `<div class="tile folder${selc(f.id)}" data-id="${f.id}" data-drop="${f.id}"${dragAttr} tabindex="0">
  ${checkHTML}${ic('folder', 'fi')}<span class="name">${esc(f.name)}</span>${f.starred ? ic('star', 'st') : ''}${moreHTML}</div>`;
const photoTile = (p, bare) => `<div class="tile photo${bare ? ' bare' : ''}${selc(p.id)}" data-id="${p.id}"${dragAttr} tabindex="0">
  <div class="thumb">${thumbHTML(p)}</div>${checkHTML}${bare
    ? (p.starred ? `<span class="star-badge">${ic('star')}</span>` : '')
    : `<div class="cap">${ic('photo', 'pi')}<span class="name">${esc(p.name)}</span>${p.starred ? ic('star', 'st') : ''}${moreHTML}</div>`}</div>`;

function rowHTML(it) {
  const isF = it.type === 'folder';
  const date = fmtDay(S.view === 'trash' ? it.trashed : isF ? it.modified : it.taken);
  const size = isF ? `항목 ${num(kidsOf(it.id).length)}개` : fmtSize(it.size);
  return `<div class="lrow${selc(it.id)}" data-id="${it.id}"${isF ? ` data-drop="${it.id}"` : ''}${dragAttr} tabindex="0">
    <span class="lic">${isF ? ic('folder', 'fi') : thumbHTML(it)}${checkHTML}</span>
    <span class="lname"><b><span>${esc(it.name)}</span>${it.starred ? ic('star', 'st') : ''}</b><small>${date} · ${size}</small></span>
    <span class="ldate">${date}</span><span class="lsize">${size}</span>${moreHTML}</div>`;
}

function listing(list) {
  if (!list.length) return '';
  const folders = list.filter((x) => x.type === 'folder');
  const photos = list.filter((x) => x.type === 'photo');
  S.order = [...folders, ...photos].map((x) => x.id);
  S.photos = photos.map((x) => x.id);
  if (S.layout === 'list') {
    const dateHead = S.view === 'trash' ? '삭제한 날짜' : '날짜';
    return `<div class="list"><div class="lhead"><span></span><span>이름</span><span>${dateHead}</span><span>크기</span><span></span></div>${
      [...folders, ...photos].map(rowHTML).join('')}</div>`;
  }
  return (folders.length ? `<h2 class="sec">폴더 <span>${num(folders.length)}</span></h2><div class="grid folders">${folders.map(folderTile).join('')}</div>` : '')
    + (photos.length ? `<h2 class="sec">사진 <span>${num(photos.length)}</span></h2><div class="grid cards">${photos.map((p) => photoTile(p)).join('')}</div>` : '');
}

/** 날짜별 묶음 (사진·최근 항목) */
function timeline(list, labelOf) {
  if (!list.length) return '';
  S.order = S.photos = list.map((p) => p.id);
  let html = '', cur = null, buf = [];
  const flush = () => {
    if (buf.length) html += `<section class="group"><h2 class="sec">${cur} <span>${num(buf.length)}장</span></h2><div class="grid tight">${buf.join('')}</div></section>`;
    buf = [];
  };
  for (const p of list) {
    const l = labelOf(p);
    if (l !== cur) { flush(); cur = l; }
    buf.push(photoTile(p, true));
  }
  flush();
  return html;
}

function trashView() {
  const list = [...S.items.values()].filter((x) => x.trashed).sort((a, b) => b.trashed - a.trashed);
  const banner = `<div class="banner">${ic('info')}<span>휴지통에 있는 항목은 ${TRASH_DAYS}일이 지나면 완전히 삭제됩니다.</span>${
    list.length ? '<button class="btn-text" data-act="empty-trash">휴지통 비우기</button>' : ''}</div>`;
  return banner + (listing(list) || empty('trash'));
}

function empty(kind) {
  const [icon, title, desc, upload] = EMPTY[kind];
  return `<div class="empty">${ic(icon, 'big')}<h3>${title}</h3>${desc ? `<p>${desc}</p>` : ''}${upload
    ? `<div class="empty-btns"><button class="btn-primary" data-act="upload">${ic('upload')}사진 올리기</button><button class="btn-tonal" data-act="upload-dir">${ic('folder-upload')}폴더 올리기</button></div>`
    : ''}</div>`;
}

/* 저장공간 표시 */
function stats() {
  let count = 0, bytes = 0;
  for (const it of S.items.values()) if (it.type === 'photo') { count++; bytes += it.size || 0; }
  return { count, bytes };
}
const storageSoon = debounce(async () => {
  const { count, bytes } = stats();
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const pct = est?.quota ? Math.min(100, Math.max(1, (est.usage / est.quota) * 100)) : 0;
  $('#storage').innerHTML = `<div class="st-h">${ic('cloud')}저장공간</div>
    <div class="bar"><i style="width:${pct}%"></i></div>
    <div>사진 ${num(count)}장 · ${fmtSize(bytes)}</div>
    ${est?.quota ? `<div>이 브라우저에서 최대 약 ${fmtSize(est.quota)}까지 쓸 수 있습니다</div>` : ''}`;
}, 400);

/* ───────── 경로(라우팅) ───────── */
let preSearch = '#/drive';
function route() {
  const [, v = 'drive', ...rest] = location.hash.split('/');
  const arg = decodeURIComponent(rest.join('/'));
  if (v === 'folder') {
    const f = get(arg);
    S.view = 'drive';
    S.folder = f && f.type === 'folder' && isLive(f.id) ? f.id : ROOT;
  } else if (TITLES[v]) {
    S.view = v;
  } else {
    S.view = 'drive';
    S.folder = ROOT;
  }
  S.q = S.view === 'search' ? arg : '';
  if (document.activeElement !== $('#q')) $('#q').value = S.q;
  $('#qClear').hidden = !$('#q').value;
  clearSel(false);
  render();
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

$('#q').addEventListener('input', debounce(() => {
  const q = $('#q').value.trim();
  $('#qClear').hidden = !$('#q').value;
  if (q) {
    const h = `#/search/${encodeURIComponent(q)}`;
    if (S.view === 'search') { history.replaceState(history.state, '', h); route(); }
    else { preSearch = location.hash || '#/drive'; location.hash = h; }
  } else if (S.view === 'search') {
    location.hash = preSearch;
  }
}, 250));
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { e.target.value = ''; e.target.dispatchEvent(new Event('input')); e.target.blur(); } });
$('#qClear').addEventListener('click', (e) => { e.preventDefault(); $('#q').value = ''; $('#q').dispatchEvent(new Event('input')); });

/* ───────── 선택 ───────── */
function paintSel() {
  for (const el of $$('#content [data-id]')) el.classList.toggle('sel', S.sel.has(el.dataset.id));
  document.body.classList.toggle('selecting', S.selMode);
}
function toggleSel(id) {
  if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
  S.anchor = id;
  S.selMode = S.sel.size > 0;
  paintSel();
  renderSelbar();
}
function rangeSel(to) {
  const i = S.order.indexOf(S.anchor), j = S.order.indexOf(to);
  if (i < 0 || j < 0) return toggleSel(to);
  for (const id of S.order.slice(Math.min(i, j), Math.max(i, j) + 1)) S.sel.add(id);
  S.selMode = true;
  paintSel();
  renderSelbar();
}
function selectAll() {
  for (const id of S.order) S.sel.add(id);
  S.selMode = S.sel.size > 0;
  paintSel();
  renderSelbar();
}
function clearSel(paint = true) {
  S.sel.clear();
  S.selMode = false;
  S.anchor = null;
  if (paint) { paintSel(); renderSelbar(); } else document.body.classList.remove('selecting');
}
function renderSelbar() {
  if (!S.selMode) return;
  const ids = [...S.sel];
  $('#selCount').textContent = `${num(ids.length)}개 선택됨`;
  const allStar = ids.every((id) => get(id)?.starred);
  const onlyPhotos = ids.every((id) => get(id)?.type === 'photo');
  S.selActs = (S.view === 'trash'
    ? [['restore', '복원', () => restore(ids)], ['delete-forever', '영구 삭제', () => purgeAsk(ids)]]
    : [
      ['select-all', '모두 선택', selectAll],
      [allStar ? 'star' : 'star-o', allStar ? '중요 표시 해제' : '중요 표시', () => setStar(ids, !allStar)],
      ['move', '이동', () => moveDialog(ids)],
      ['download', '다운로드', () => download(ids)],
      CAN_SHARE && onlyPhotos && ['share', '공유', () => share(ids)],
      ['trash', '휴지통으로 이동', () => trash(ids)],
    ]).filter(Boolean);
  $('#selActs').innerHTML = S.selActs.map((a, i) => `<button class="icon-btn" data-sa="${i}" title="${a[1]}" aria-label="${a[1]}">${ic(a[0])}</button>`).join('');
}
$('#selActs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sa]');
  if (b) S.selActs[+b.dataset.sa]?.[2]();
});
$('#selClose').addEventListener('click', () => clearSel());

/* ───────── 알림·진행·대화상자·메뉴 ───────── */
let toastTimer;
function toast(msg, action) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="btn-text">${esc(action.label)}</button>` : ''}`;
  if (action) t.querySelector('button').onclick = () => { t.classList.remove('on'); action.fn(); };
  // 사진 보기 위에서도 보이도록 열린 레이어 쪽으로 옮김
  (V.open ? $('#viewer') : document.body).append(t);
  requestAnimationFrame(() => t.classList.add('on'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), action ? 7000 : 3500);
}

function progress(title, total) {
  const el = $('#progress');
  const job = {
    cancelled: false,
    step(n, sub = '') {
      $('#pgTitle').textContent = `${title} ${num(n)}/${num(total)}`;
      $('#pgBar').style.width = `${total ? (n / total) * 100 : 0}%`;
      $('#pgSub').textContent = sub;
    },
    end() { el.hidden = true; },
  };
  $('#pgCancel').onclick = () => { job.cancelled = true; $('#pgTitle').textContent = '취소하는 중…'; };
  job.step(0);
  el.hidden = false;
  return job;
}

/** 확인·입력 대화상자. 입력이 있으면 문자열, 확인만 있으면 true, 취소하면 null */
function ask({ title, msg = '', value = null, ok = '확인', danger = false, selectBase = false }) {
  const d = $('#dlg');
  const inp = $('#dlgInput');
  $('#dlgTitle').textContent = title;
  $('#dlgMsg').textContent = msg;
  $('#dlgOk').textContent = ok;
  $('#dlgOk').classList.toggle('danger-btn', danger);
  inp.hidden = value === null;
  inp.required = value !== null;
  inp.value = value ?? '';
  d.returnValue = '';
  d.showModal();
  if (value !== null) {
    inp.focus();
    const dot = inp.value.lastIndexOf('.');
    inp.setSelectionRange(0, selectBase && dot > 0 ? dot : inp.value.length);
  } else $('#dlgOk').focus();
  return new Promise((resolve) => {
    d.addEventListener('close', () => {
      resolve(d.returnValue === 'ok' ? (value === null ? true : inp.value) : null);
    }, { once: true });
  });
}

/**
 * 메뉴: 넓은 화면은 누른 곳 옆에, 좁은 화면은 아래에서 올라오는 시트로.
 * @param {(object|'-'|false)[]} items  {icon,label,fn,danger,check}
 */
function showMenu(items, anchor, title) {
  const d = $('#menu');
  const list = items.filter(Boolean);
  d.innerHTML = `<div class="menu-in">${title ? `<div class="menu-title">${esc(title)}</div>` : ''}${list.map((it, i) => (it === '-'
    ? '<hr>'
    : `<button data-i="${i}" class="${it.danger ? 'danger' : ''}">${ic(it.icon || 'blank')}<span>${esc(it.label)}</span>${it.check ? ic('check', 'mchk') : ''}</button>`)).join('')}</div>`;
  const sheet = NARROW.matches || !anchor;
  d.classList.toggle('sheet', sheet);
  d.style.left = d.style.top = '';
  d.showModal();
  if (!sheet) {
    const r = anchor.x != null ? { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y } : anchor.getBoundingClientRect();
    const m = d.getBoundingClientRect();
    let x = r.left, y = r.bottom + 4;
    if (x + m.width > innerWidth - 8) x = Math.max(8, r.right - m.width);
    if (y + m.height > innerHeight - 8) y = Math.max(8, r.top - m.height - 4);
    d.style.left = `${x}px`;
    d.style.top = `${y}px`;
  }
  d.onclick = (e) => {
    if (e.target === d) return d.close();
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    d.close();
    list[+b.dataset.i].fn();   // 파일 선택창을 열 수 있도록 같은 클릭 안에서 바로 실행
  };
}

/* ───────── 변경 작업 ───────── */
const bc = 'BroadcastChannel' in window ? new BroadcastChannel('photodrive') : null;
/** 저장 후 공통 처리: 색인 갱신, 다른 탭에 알림, 화면 갱신 */
function changed() {
  touch();
  bc?.postMessage('changed');
  if (V.open) {
    const it = get(V.ids[V.i]);
    if (it) { $('#vName').textContent = it.name; renderVActs(it); renderInfo(it); }
  } else {
    render();
  }
  storageSoon();
}
bc?.addEventListener('message', debounce(async () => {
  const items = await db.allItems();
  S.items.clear();
  S.byHash.clear();
  touch();
  items.forEach(addItem);
  if (!V.open) render();
}, 500));

async function createFolder(name, parent) {
  const now = Date.now();
  const f = { id: uid(), type: 'folder', name, parent, added: now, modified: now, starred: false, trashed: 0 };
  await db.putItems([f]);
  addItem(f);
  return f;
}

async function newFolder(parent = currentDest()) {
  const name = (await ask({ title: '새 폴더', value: '제목 없는 폴더', ok: '만들기' }))?.trim();
  if (!name) return null;
  const f = await createFolder(name, parent);
  changed();
  toast(`'${name}' 폴더를 만들었습니다`);
  return f;
}

async function rename(id) {
  const it = get(id);
  if (!it) return;
  const name = (await ask({ title: '이름 바꾸기', value: it.name, ok: '확인', selectBase: it.type === 'photo' }))?.trim();
  if (!name || name === it.name) return;
  it.name = name;
  it.modified = Date.now();
  await db.putItems([it]);
  changed();
}

async function setStar(ids, on) {
  const its = ids.map(get).filter(Boolean);
  its.forEach((it) => { it.starred = on; });
  await db.putItems(its);
  changed();
  if (its.length > 1) toast(on ? `${num(its.length)}개 항목을 중요 표시했습니다` : '중요 표시를 해제했습니다');
}

async function trash(ids) {
  const now = Date.now();
  const its = ids.map(get).filter((x) => x && !x.trashed);
  if (!its.length) return;
  its.forEach((it) => { it.trashed = now; });
  await db.putItems(its);
  clearSel(false);
  viewerRemoved(ids);
  changed();
  toast(`${its.length > 1 ? `${num(its.length)}개 항목을` : `'${its[0].name}'을(를)`} 휴지통으로 옮겼습니다`, {
    label: '실행취소', fn: () => restore(its.map((x) => x.id), true),
  });
}

async function restore(ids, quiet = false) {
  const its = ids.map(get).filter((x) => x?.trashed);
  if (!its.length) return;
  its.forEach((it) => { it.trashed = 0; });
  touch();
  for (const it of its) if (!isLive(it.parent)) it.parent = ROOT;  // 원래 폴더가 없으면 내 드라이브로
  await db.putItems(its);
  clearSel(false);
  if (S.view === 'trash') viewerRemoved(ids);
  changed();
  if (!quiet) toast(`${num(its.length)}개 항목을 복원했습니다`);
}

/** 영구 삭제 (폴더면 안의 내용까지) */
async function purge(ids) {
  const kids = new Map();
  for (const it of S.items.values()) {
    let a = kids.get(it.parent);
    if (!a) kids.set(it.parent, (a = []));
    a.push(it.id);
  }
  const all = new Set();
  const walk = (id) => {
    if (all.has(id) || !get(id)) return;
    all.add(id);
    for (const c of kids.get(id) || []) walk(c);
  };
  ids.forEach(walk);
  await db.remove([...all]);
  all.forEach(dropItem);
  clearSel(false);
  viewerRemoved([...all]);
  changed();
  return all.size;
}
async function purgeAsk(ids) {
  const n = ids.length;
  const ok = await ask({
    title: '영구 삭제할까요?',
    msg: `${n > 1 ? `${num(n)}개 항목이` : `'${get(ids[0])?.name}'이(가)`} 완전히 삭제되며 되돌릴 수 없습니다.`,
    ok: '영구 삭제', danger: true,
  });
  if (!ok) return false;
  await purge(ids);
  toast('영구 삭제했습니다');
  return true;
}
async function emptyTrash() {
  const ids = [...S.items.values()].filter((x) => x.trashed).map((x) => x.id);
  if (!ids.length) return;
  if (!await ask({ title: '휴지통을 비울까요?', msg: `휴지통의 ${num(ids.length)}개 항목이 완전히 삭제되며 되돌릴 수 없습니다.`, ok: '휴지통 비우기', danger: true })) return;
  await purge(ids);
  toast('휴지통을 비웠습니다');
}

function canMoveTo(ids, target) {
  if (target !== ROOT && (get(target)?.type !== 'folder' || !isLive(target))) return false;
  return ids.every((id) => {
    if (id === target) return false;
    const it = get(id);
    if (!it) return false;
    if (it.type === 'folder') for (let x = get(target); x; x = get(x.parent)) if (x.id === id) return false;
    return true;
  });
}
async function moveItems(ids, target) {
  if (!canMoveTo(ids, target)) { toast('폴더를 자기 자신이나 그 안의 폴더로 옮길 수 없습니다'); return; }
  const its = ids.map(get).filter((x) => x && x.parent !== target);
  if (!its.length) return;
  const before = its.map((it) => [it, it.parent]);
  const now = Date.now();
  its.forEach((it) => { it.parent = target; it.modified = now; });
  await db.putItems(its);
  clearSel(false);
  changed();
  toast(`${num(its.length)}개 항목을 '${folderName(target)}'(으)로 옮겼습니다`, {
    label: '실행취소',
    fn: async () => {
      before.forEach(([it, p]) => { it.parent = isLive(p) ? p : ROOT; });
      await db.putItems(its);
      changed();
    },
  });
}

/* ───────── 올리기 ───────── */
let importChain = Promise.resolve();
let persistAsked = pref.get('persistAsked', false);

/** entries: {file} 또는 {entry(zip), name}, 그리고 dir(하위 폴더 경로), meta(백업 복원 정보) */
function importFiles(entries, dest = currentDest(), opts = {}) {
  const run = () => doImport(entries, dest, opts);
  importChain = importChain.then(run, run);
  return importChain;
}

async function doImport(entries, dest, { folderCache = new Map(), label = '사진 올리는 중' } = {}) {
  const list = entries.filter((e) => e.entry || isImage(e.file));
  const skippedType = entries.length - list.length;
  if (!list.length) { if (skippedType) toast('사진 파일이 없습니다'); return; }
  if (!isLive(dest)) dest = ROOT;

  const job = progress(label, list.length);
  let added = 0, dup = 0, fail = 0, last = 0, quota = false;
  for (let i = 0; i < list.length; i++) {
    if (job.cancelled) break;
    const e = list[i];
    try {
      const file = e.file || new File([await e.entry.blob()], e.name, { type: mimeOf(e.name), lastModified: e.entry.date });
      job.step(i, file.name);
      const ok = await importOne(file, () => ensureDir(dest, e.dir, folderCache), e.meta);
      if (ok) added++; else dup++;
    } catch (err) {
      if (err?.name === 'QuotaExceededError') { quota = true; break; }
      console.warn('업로드 실패', err);
      fail++;
    }
    job.step(i + 1);
    if (performance.now() - last > 800 && !V.open) { last = performance.now(); touch(); renderContent(); }
  }
  job.end();
  changed();

  const bits = [];
  if (added) bits.push(`사진 ${num(added)}장을 '${folderName(dest)}'에 올렸습니다`);
  if (dup) bits.push(`이미 있는 사진 ${num(dup)}장 건너뜀`);
  if (fail) bits.push(`${num(fail)}장 실패`);
  if (skippedType) bits.push(`사진이 아닌 파일 ${num(skippedType)}개 제외`);
  if (quota) bits.unshift('저장공간이 부족해 멈췄습니다');
  else if (job.cancelled) bits.unshift('업로드를 취소했습니다');
  toast(bits.join(' · ') || '올린 사진이 없습니다');

  // 사진이 생기면 한 번만, 브라우저가 임의로 지우지 않도록 영구 보관을 요청
  if (added && !persistAsked) {
    persistAsked = true;
    pref.set('persistAsked', true);
    navigator.storage?.persist?.().catch(() => {});
  }
}

async function importOne(file, folderFn, meta = {}) {
  const buf = await file.arrayBuffer();
  const hash = await sha256(buf);
  if (S.dedupe && liveDuplicate(hash)) return false;
  const exif = readExif(buf);
  const type = (file.type && file.type.startsWith('image/') ? file.type : mimeOf(file.name)) || 'application/octet-stream';
  const blob = new Blob([buf], { type });   // 복사본 저장 (iOS에서 원본 파일 참조가 사라지는 문제 방지)
  const th = await makeThumb(blob);
  const parent = await folderFn();
  const now = Date.now();
  const it = {
    id: uid(), type: 'photo', name: file.name || `사진 ${stamp()}.jpg`, parent,
    added: meta?.added || now, modified: now,
    taken: meta?.taken || exif.taken || file.lastModified || now,
    size: blob.size, mime: type, w: th?.w || 0, h: th?.h || 0, camera: exif.camera || '',
    hash, starred: !!meta?.starred, trashed: 0, noThumb: !th?.blob,
  };
  await db.putPhoto(it, blob, th?.blob);
  addItem(it);
  return true;
}

/** 'A/B' 같은 하위 경로의 폴더를 찾거나 만듭니다 (같은 이름이 있으면 재사용) */
async function ensureDir(base, dir, cache) {
  if (!dir) return base;
  let cur = base, key = base;
  for (const seg of dir.split('/').filter(Boolean)) {
    key += `/${seg}`;
    let id = cache.get(key);
    if (!id) {
      const ex = kidsOf(cur).find((x) => x.type === 'folder' && x.name === seg);
      id = ex ? ex.id : (await createFolder(seg, cur)).id;
      cache.set(key, id);
    }
    cur = id;
  }
  return cur;
}

const dirOf = (rel) => { const i = (rel || '').lastIndexOf('/'); return i > 0 ? rel.slice(0, i) : ''; };

/** 끌어다 놓은 파일·폴더를 하위 경로까지 펼칩니다 */
async function filesFromDrop(dt) {
  const entries = [...(dt.items || [])].map((i) => (i.kind === 'file' ? i.webkitGetAsEntry?.() : null)).filter(Boolean);
  if (!entries.length) return [...dt.files].map((file) => ({ file, dir: '' }));
  const out = [];
  const walk = async (en, dir) => {
    if (en.isFile) {
      out.push({ file: await new Promise((res, rej) => en.file(res, rej)), dir });
    } else if (en.isDirectory) {
      const reader = en.createReader();
      const sub = dir ? `${dir}/${en.name}` : en.name;
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c, sub);
      }
    }
  };
  for (const en of entries) await walk(en, '');
  return out;
}

function pick(kind) {
  const el = { file: '#filePick', dir: '#dirPick', cam: '#camPick', zip: '#zipPick' }[kind];
  $(el).click();
}
$('#filePick').onchange = $('#camPick').onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  importFiles(files.map((file) => ({ file, dir: '' })));
};
$('#dirPick').onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  importFiles(files.map((file) => ({ file, dir: dirOf(file.webkitRelativePath) })));
};
$('#zipPick').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importZip(f);
};

/* ───────── 내려받기·백업·공유 ───────── */
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

async function download(ids) {
  const its = ids.map(get).filter(Boolean);
  if (!its.length) return;
  if (its.length === 1 && its[0].type === 'photo') {
    const b = await db.get('blobs', its[0].id);
    if (b) saveBlob(b, its[0].name);
    return;
  }
  const name = its.length === 1 ? its[0].name : `포토드라이브-${stamp()}`;
  await exportZip(its.map((x) => x.id), `${name}.zip`, false);
}

const cleanName = (s) => s.replace(/[/\\:*?"<>|]/g, '_').trim() || '_';

/** rootIds가 없으면 내 드라이브 전체. withMeta면 복원용 photodrive.json 포함 */
async function exportZip(rootIds, filename, withMeta) {
  const files = [], folders = [], used = new Set();
  const uniq = (p) => {
    let q = p;
    const dot = p.lastIndexOf('.') > p.lastIndexOf('/') ? p.lastIndexOf('.') : p.length;
    for (let n = 1; used.has(q.toLowerCase()); n++) q = `${p.slice(0, dot)} (${n})${p.slice(dot)}`;
    used.add(q.toLowerCase());
    return q;
  };
  const add = (it, pre) => {
    if (it.type === 'folder') {
      const p = uniq(pre + cleanName(it.name));
      folders.push({ path: p, starred: !!it.starred });
      for (const c of kidsOf(it.id)) add(c, `${p}/`);
    } else {
      files.push({ path: uniq(pre + cleanName(it.name)), it });
    }
  };
  if (rootIds) rootIds.map(get).filter(Boolean).forEach((it) => add(it, ''));
  else kidsOf(ROOT).forEach((it) => add(it, ''));

  if (!files.length && !folders.length) { toast('내려받을 사진이 없습니다'); return; }
  const total = files.reduce((s, f) => s + (f.it.size || 0), 0);
  if (total > 0xf0000000) { toast('4GB가 넘어 한 번에 묶을 수 없습니다. 폴더별로 나눠 내려받으세요.'); return; }

  const job = progress('압축하는 중', files.length);
  try {
    const entries = [];
    for (const f of files) {
      const data = await db.get('blobs', f.it.id);
      if (data) entries.push({ path: f.path, data, date: f.it.taken });
    }
    if (withMeta) {
      entries.push({
        path: META, date: Date.now(),
        data: JSON.stringify({
          app: 'photodrive', version: 1, exported: Date.now(), folders,
          photos: files.map((f) => ({ path: f.path, starred: !!f.it.starred, taken: f.it.taken, added: f.it.added })),
        }, null, 1),
      });
    }
    const zip = await buildZip(entries, (n) => { job.step(Math.min(n, files.length)); return !job.cancelled; });
    saveBlob(zip, filename);
    toast(`사진 ${num(files.length)}장을 ZIP으로 내려받았습니다`);
  } catch (e) {
    if (e.message !== 'cancelled') { console.warn(e); toast('압축하지 못했습니다'); }
  } finally {
    job.end();
  }
}
const exportAll = () => exportZip(null, `포토드라이브-백업-${stamp()}.zip`, true);

async function importZip(file) {
  let entries;
  try {
    entries = await readZip(file);
  } catch (e) {
    toast(e.message === 'zip64' ? '4GB가 넘는 ZIP은 아직 가져올 수 없습니다' : 'ZIP 파일을 읽을 수 없습니다');
    return;
  }
  let meta = null;
  const mf = entries.find((e) => e.path === META);
  if (mf) { try { meta = JSON.parse(await (await mf.blob()).text()); } catch { meta = null; } }
  const byPath = new Map((meta?.photos || []).map((x) => [x.path, x]));
  const list = entries
    .filter((e) => !e.encrypted && mimeOf(e.path) && !/(^|\/)(__MACOSX|\.)/.test(e.path))
    .map((e) => ({ entry: e, dir: dirOf(e.path), name: e.path.slice(e.path.lastIndexOf('/') + 1), meta: byPath.get(e.path) }));
  if (!list.length && !meta?.folders?.length) { toast('ZIP 안에 사진이 없습니다'); return; }

  // 포토드라이브 백업이면 내 드라이브에 그대로 복원, 일반 ZIP이면 지금 폴더에 풀기
  const dest = meta ? ROOT : currentDest();
  const folderCache = new Map();
  if (meta?.folders) {
    const starred = [];
    for (const f of meta.folders) {
      const id = await ensureDir(dest, f.path, folderCache);
      if (f.starred && !get(id).starred) { get(id).starred = true; starred.push(get(id)); }
    }
    await db.putItems(starred);
  }
  await importFiles(list, dest, { folderCache, label: meta ? '백업 복원 중' : 'ZIP에서 가져오는 중' });
}

async function share(ids) {
  const its = ids.map(get).filter((x) => x?.type === 'photo');
  try {
    const files = [];
    for (const it of its) {
      const b = await db.get('blobs', it.id);
      if (b) files.push(new File([b], it.name, { type: b.type || it.mime }));
    }
    if (!files.length || !navigator.canShare?.({ files })) throw new Error('unsupported');
    await navigator.share({ files });
  } catch (e) {
    if (e?.name !== 'AbortError') toast('이 기기에서는 공유할 수 없습니다');
  }
}

/* ───────── 메뉴 모음 ───────── */
function newMenu(anchor) {
  showMenu([
    { icon: 'new-folder', label: '새 폴더', fn: () => newFolder() },
    '-',
    { icon: 'upload', label: '사진 올리기', fn: () => pick('file') },
    { icon: 'folder-upload', label: '폴더 올리기', fn: () => pick('dir') },
    COARSE && { icon: 'camera', label: '카메라로 찍기', fn: () => pick('cam') },
  ], anchor, `'${folderName(currentDest())}'에 추가`);
}

function folderMenu(anchor) {
  const f = S.folder;
  const it = get(f);
  showMenu([
    { icon: 'new-folder', label: '새 폴더', fn: () => newFolder(f) },
    { icon: 'upload', label: '사진 올리기', fn: () => pick('file') },
    { icon: 'folder-upload', label: '폴더 올리기', fn: () => pick('dir') },
    '-',
    ...(it ? [
      { icon: 'edit', label: '이름 바꾸기', fn: () => rename(f) },
      { icon: it.starred ? 'star' : 'star-o', label: it.starred ? '중요 표시 해제' : '중요 표시', fn: () => setStar([f], !it.starred) },
      { icon: 'move', label: '이동', fn: () => moveDialog([f]) },
      { icon: 'download', label: '다운로드 (ZIP)', fn: () => download([f]) },
      '-',
      { icon: 'trash', label: '휴지통으로 이동', danger: true, fn: () => { location.hash = folderHash(it.parent); trash([f]); } },
    ] : [
      { icon: 'download', label: '전체 백업 내려받기', fn: exportAll },
      { icon: 'upload', label: 'ZIP·백업 가져오기', fn: () => pick('zip') },
    ]),
  ], anchor, folderName(f));
}

function itemMenu(id, anchor) {
  const it = get(id);
  if (!it) return;
  const ids = S.sel.has(id) && S.sel.size > 1 ? [...S.sel] : [id];
  const multi = ids.length > 1;
  const title = multi ? `${num(ids.length)}개 항목` : it.name;
  if (it.trashed || S.view === 'trash') {
    showMenu([
      { icon: 'restore', label: '복원', fn: () => restore(ids) },
      { icon: 'delete-forever', label: '영구 삭제', danger: true, fn: () => purgeAsk(ids) },
    ], anchor, title);
    return;
  }
  const allStar = ids.every((x) => get(x)?.starred);
  showMenu([
    !multi && { icon: it.type === 'folder' ? 'folder' : 'photo', label: '열기', fn: () => openItem(id) },
    !multi && { icon: 'edit', label: '이름 바꾸기', fn: () => rename(id) },
    { icon: allStar ? 'star' : 'star-o', label: allStar ? '중요 표시 해제' : '중요 표시', fn: () => setStar(ids, !allStar) },
    { icon: 'move', label: '이동', fn: () => moveDialog(ids) },
    { icon: 'download', label: multi || it.type === 'folder' ? '다운로드 (ZIP)' : '다운로드', fn: () => download(ids) },
    !multi && S.view !== 'drive' && { icon: 'folder', label: '파일 위치 보기', fn: () => { location.hash = folderHash(it.parent); } },
    !multi && it.type === 'photo' && { icon: 'info', label: '정보', fn: () => { V.info = true; openItem(id); } },
    '-',
    { icon: 'trash', label: '휴지통으로 이동', danger: true, fn: () => trash(ids) },
  ], anchor, title);
}

function sortMenu(anchor) {
  const set = (s) => { S.sort = s; pref.set('sort', s); render(); };
  showMenu([
    ...SORTS.map(([k, l]) => ({
      label: l, check: S.sort.key === k,
      fn: () => set({ key: k, dir: k === S.sort.key ? S.sort.dir : k === 'name' ? 1 : -1 }),
    })),
    '-',
    { icon: 'arrow-up', label: S.sort.key === 'name' ? '가 → 하' : '오래된 순 / 작은 순', check: S.sort.dir === 1, fn: () => set({ ...S.sort, dir: 1 }) },
    { icon: 'arrow-down', label: S.sort.key === 'name' ? '하 → 가' : '최신 순 / 큰 순', check: S.sort.dir === -1, fn: () => set({ ...S.sort, dir: -1 }) },
  ], anchor, '정렬 기준');
}

function openItem(id, el) {
  const it = get(id);
  if (!it) return;
  if (it.type === 'folder') {
    if (it.trashed) { itemMenu(id, el); toast('휴지통에 있는 폴더는 복원한 뒤 열 수 있습니다'); return; }
    location.hash = folderHash(id);
  } else {
    openViewer(id, S.photos.includes(id) ? S.photos : [id]);
  }
}

/* 이동 대화상자: 폴더를 따라 들어가 '여기로 이동' */
function moveDialog(ids) {
  const d = $('#moveDlg');
  const moving = new Set(ids);
  let cur = S.view === 'drive' ? S.folder : get(ids[0])?.parent ?? ROOT;
  if (!isLive(cur)) cur = ROOT;
  const what = ids.length === 1 ? `'${get(ids[0])?.name}'` : `${num(ids.length)}개 항목`;
  const draw = () => {
    const subs = sorted(kidsOf(cur).filter((x) => x.type === 'folder'), { key: 'name', dir: 1 });
    const ok = canMoveTo(ids, cur) && ids.some((id) => get(id)?.parent !== cur);
    d.innerHTML = `<div class="mv">
      <div class="mv-head">${cur !== ROOT ? `<button class="icon-btn" data-mv="up" aria-label="상위 폴더">${ic('back')}</button>` : '<span class="mv-pad"></span>'}
        <div><small>${esc(what)} 이동</small><b>${esc(folderName(cur))}</b></div></div>
      <div class="mv-list">${subs.length
        ? subs.map((f) => `<button class="mv-row" data-mv="${f.id}"${moving.has(f.id) ? ' disabled' : ''}>${ic('folder', 'fi')}<span>${esc(f.name)}</span>${ic('chevron-right')}</button>`).join('')
        : '<p class="mv-empty">하위 폴더가 없습니다</p>'}</div>
      <div class="mv-foot">
        <button class="btn-text" data-mv="new">${ic('new-folder')}새 폴더</button><span class="sp"></span>
        <button class="btn-text" data-mv="cancel">취소</button>
        <button class="btn-primary" data-mv="go"${ok ? '' : ' disabled'}>여기로 이동</button>
      </div></div>`;
  };
  d.onclick = async (e) => {
    if (e.target === d) { d.close(); return; }
    const b = e.target.closest('[data-mv]');
    if (!b || b.disabled) return;
    const a = b.dataset.mv;
    if (a === 'cancel') d.close();
    else if (a === 'up') { cur = get(cur)?.parent ?? ROOT; draw(); }
    else if (a === 'go') { d.close(); moveItems(ids, cur); }
    else if (a === 'new') {
      const name = (await ask({ title: '새 폴더', value: '제목 없는 폴더', ok: '만들기' }))?.trim();
      if (name) { cur = (await createFolder(name, cur)).id; changed(); draw(); }
    } else { cur = a; draw(); }
  };
  draw();
  d.showModal();
}

/* 설정 */
async function openSettings() {
  const d = $('#settingsDlg');
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  const { count, bytes } = stats();
  d.innerHTML = `<div class="set">
    <div class="set-head"><h2>설정</h2><button class="icon-btn" data-st="close" aria-label="닫기">${ic('close')}</button></div>
    <section><h3>저장공간</h3>
      <p>사진 ${num(count)}장 · ${fmtSize(bytes)}${est?.quota ? `<br>이 브라우저 사용량 ${fmtSize(est.usage)} / 최대 약 ${fmtSize(est.quota)}` : ''}</p>
      <div class="set-row">${persisted
        ? '<span class="ok-mark">✓ 영구 보관 중 — 브라우저가 임의로 지우지 않습니다</span>'
        : '<span>저장공간이 모자라면 브라우저가 데이터를 지울 수 있습니다<small>홈 화면에 추가하면 영구 보관이 더 잘 허용됩니다</small></span><button class="btn-tonal" data-st="persist">영구 보관 요청</button>'}</div>
    </section>
    <section><h3>올리기</h3>
      <label class="set-row"><span>같은 사진은 다시 저장하지 않기<small>파일 이름이 달라도 내용이 같으면 건너뜁니다</small></span>
        <input type="checkbox" class="switch" data-st="dedupe"${S.dedupe ? ' checked' : ''}></label>
    </section>
    <section><h3>백업</h3>
      <p>사진은 이 기기의 브라우저 안에만 저장되고 서버로 보내지지 않습니다. 브라우저 데이터를 지우거나 기기를 바꾸기 전에 백업해 두세요. 백업 ZIP은 폴더 구조와 중요 표시까지 그대로 복원됩니다.</p>
      <div class="set-btns"><button class="btn-tonal" data-st="export">${ic('download')}전체 백업 내려받기</button><button class="btn-tonal" data-st="import">${ic('upload')}ZIP·백업 가져오기</button></div>
    </section>
  </div>`;
  d.onclick = async (e) => {
    if (e.target === d) { d.close(); return; }
    const a = e.target.closest('[data-st]')?.dataset.st;
    if (a === 'close') d.close();
    else if (a === 'export') { d.close(); exportAll(); }
    else if (a === 'import') { d.close(); pick('zip'); }
    else if (a === 'persist') {
      const ok = await navigator.storage?.persist?.().catch(() => false);
      toast(ok ? '영구 보관이 허용되었습니다' : '브라우저가 아직 허용하지 않았습니다. 홈 화면에 추가한 뒤 다시 시도해 보세요.');
      if (ok) openSettings();
    }
  };
  d.onchange = (e) => {
    if (e.target.dataset.st === 'dedupe') { S.dedupe = e.target.checked; pref.set('dedupe', S.dedupe); }
  };
  if (!d.open) d.showModal();
}

/* ───────── 목록 조작 (클릭·길게 누르기·끌어서 옮기기) ───────── */
const content = $('#content');
let press = null, suppressClick = false;

content.addEventListener('pointerdown', (e) => {
  suppressClick = false;   // 길게 누른 뒤 click이 오지 않는 기기도 있음
  if (e.pointerType === 'mouse') return;
  const t = e.target.closest('[data-id]');
  if (!t || e.target.closest('.more')) return;
  press = {
    x: e.clientX, y: e.clientY,
    timer: setTimeout(() => {
      press = null;
      suppressClick = true;
      if (!S.sel.has(t.dataset.id)) toggleSel(t.dataset.id);
      navigator.vibrate?.(12);
    }, 450),
  };
});
content.addEventListener('pointermove', (e) => {
  if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) { clearTimeout(press.timer); press = null; }
});
for (const ev of ['pointerup', 'pointercancel', 'scroll']) {
  content.addEventListener(ev, () => { if (press) { clearTimeout(press.timer); press = null; } }, { passive: true });
}

content.addEventListener('click', (e) => {
  if (suppressClick) { suppressClick = false; return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'upload') return pick('file');
  if (act === 'upload-dir') return pick('dir');
  if (act === 'empty-trash') return emptyTrash();
  const t = e.target.closest('[data-id]');
  if (!t) return;
  const id = t.dataset.id;
  const more = e.target.closest('.more');
  if (more) return itemMenu(id, more);
  if (e.target.closest('.check') || e.ctrlKey || e.metaKey || S.selMode) {
    if (e.shiftKey && S.anchor) return rangeSel(id);
    return toggleSel(id);
  }
  if (e.shiftKey) { S.anchor = S.anchor || id; return rangeSel(id); }
  openItem(id, t);
});

content.addEventListener('contextmenu', (e) => {
  const t = e.target.closest('[data-id]');
  if (!t) return;
  e.preventDefault();
  if (!FINE) return;   // 터치에서는 길게 누르기 = 선택
  itemMenu(t.dataset.id, { x: e.clientX, y: e.clientY });
});

content.addEventListener('keydown', (e) => {
  const t = e.target.closest?.('[data-id]');
  if (t && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    if (e.key === ' ' || S.selMode) toggleSel(t.dataset.id); else openItem(t.dataset.id, t);
  }
});

/* 끌어서 폴더로 옮기기 + 바깥 파일 끌어다 놓기 */
let dragIds = null;
const dropzone = $('#dropzone');
const clearHL = () => $$('.drop-hl').forEach((x) => x.classList.remove('drop-hl'));
document.addEventListener('dragstart', (e) => {
  const t = e.target.closest?.('[data-id]');
  if (!t) return;
  if (S.view === 'trash') { e.preventDefault(); return; }
  const id = t.dataset.id;
  dragIds = S.sel.has(id) ? [...S.sel] : [id];
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', get(id)?.name || '');
});
document.addEventListener('dragend', () => { dragIds = null; clearHL(); });
document.addEventListener('dragover', (e) => {
  if (dragIds) {
    const t = e.target.closest?.('[data-drop]');
    clearHL();
    if (t && canMoveTo(dragIds, t.dataset.drop) && dragIds.some((id) => get(id)?.parent !== t.dataset.drop)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      t.classList.add('drop-hl');
    }
    return;
  }
  if (e.dataTransfer?.types?.includes('Files') && !V.open && S.view !== 'trash') {
    e.preventDefault();
    dropzone.classList.add('on');
  }
});
document.addEventListener('drop', async (e) => {
  if (dragIds) {
    e.preventDefault();
    const t = e.target.closest?.('[data-drop]');
    const ids = dragIds;
    dragIds = null;
    clearHL();
    if (t) moveItems(ids, t.dataset.drop);
    return;
  }
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dropzone.classList.remove('on');
  importFiles(await filesFromDrop(e.dataTransfer));
});
dropzone.addEventListener('dragleave', (e) => { if (!e.relatedTarget || e.target === dropzone) dropzone.classList.remove('on'); });

/* 붙여넣기로 올리기 */
document.addEventListener('paste', (e) => {
  if (e.target.closest?.('input, textarea') || V.open) return;
  const files = [...(e.clipboardData?.files || [])].filter(isImage);
  if (files.length) importFiles(files.map((file) => ({ file, dir: '' })));
});

/* 단축키 */
document.addEventListener('keydown', (e) => {
  if (V.open) return viewerKey(e);
  if (document.querySelector('dialog[open]') || e.target.closest?.('input, textarea')) return;
  if (e.key === 'Escape' && S.selMode) clearSel();
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel.size) {
    e.preventDefault();
    if (S.view === 'trash') purgeAsk([...S.sel]); else trash([...S.sel]);
  } else if (e.key === '/') { e.preventDefault(); $('#q').focus(); }
});

/* 머리말 버튼 */
$('#newBtn').addEventListener('click', (e) => newMenu(e.currentTarget));
$('#fab').addEventListener('click', (e) => newMenu(e.currentTarget));
$('#settingsBtn').addEventListener('click', openSettings);
$('#sortBtn').addEventListener('click', (e) => sortMenu(e.currentTarget));
$('#layoutBtn').addEventListener('click', () => {
  S.layout = S.layout === 'grid' ? 'list' : 'grid';
  pref.set('layout', S.layout);
  render();
});
$('#crumbs').addEventListener('click', (e) => {
  const b = e.target.closest('#curCrumb');
  if (b) folderMenu(b);
});

/* ───────── 사진 보기 ───────── */
const V = { open: false, ids: [], i: 0, url: null, tok: 0, scale: 1, tx: 0, ty: 0, info: false, acts: [] };
const viewer = $('#viewer'), stage = $('#vStage'), vImg = $('#vImg');

function openViewer(id, ids) {
  V.ids = ids.slice();
  V.i = Math.max(0, V.ids.indexOf(id));
  if (!V.open) {
    V.open = true;
    history.pushState({ pdViewer: true }, '');
    viewer.hidden = false;
    viewer.classList.remove('bare');
    document.documentElement.classList.add('lock');
  }
  viewer.classList.toggle('info', V.info);
  showPhoto();
}
function hideViewer() {
  if (!V.open) return;
  V.open = false;
  V.tok++;
  viewer.hidden = true;
  document.documentElement.classList.remove('lock');
  vImg.removeAttribute('src');
  if (V.url) { URL.revokeObjectURL(V.url); V.url = null; }
  document.body.append($('#toast'));
  render();
}
function closeViewer() {
  if (!V.open) return;
  hideViewer();
  if (history.state?.pdViewer) history.back();
}
/** 사진 보기를 닫고 다른 화면으로 (뒤로 가기 기록이 꼬이지 않게 현재 기록을 바꿔 씀) */
function closeViewerTo(hash) {
  hideViewer();
  history.replaceState(null, '', hash);
  route();
}
window.addEventListener('popstate', (e) => { if (V.open && !e.state?.pdViewer) hideViewer(); });

/** 보고 있던 목록에서 사라진 사진을 빼고 다음 사진을 보여 줌 */
function viewerRemoved(ids) {
  if (!V.open) return;
  const gone = new Set(ids);
  const cur = V.ids[V.i];
  V.ids = V.ids.filter((x) => !gone.has(x));
  if (!V.ids.length) { closeViewer(); return; }
  const at = V.ids.indexOf(cur);
  V.i = Math.min(at >= 0 ? at : V.i, V.ids.length - 1);
  showPhoto();
}

async function showPhoto() {
  const id = V.ids[V.i];
  const it = get(id);
  if (!it) { viewerRemoved([id]); return; }
  const tok = ++V.tok;
  resetZoom(false);
  $('#vName').textContent = it.name;
  $('#vSub').textContent = fmtFull(it.taken) + (V.ids.length > 1 ? ` · ${num(V.i + 1)} / ${num(V.ids.length)}` : '');
  $('[data-v=prev]').disabled = V.i === 0;
  $('[data-v=next]').disabled = V.i >= V.ids.length - 1;
  $('#vMsg').hidden = true;
  renderVActs(it);
  renderInfo(it);
  if (V.url) { URL.revokeObjectURL(V.url); V.url = null; }

  // 미리보기를 먼저 띄우고 원본이 준비되면 바꿔 끼움
  const tu = it.noThumb ? null : await thumbUrl(id);
  if (tok !== V.tok) return;
  if (tu) vImg.src = tu; else vImg.removeAttribute('src');
  const blob = await db.get('blobs', id).catch(() => null);
  if (tok !== V.tok) return;
  if (!blob) { if (!tu) $('#vMsg').hidden = false; return; }
  const url = URL.createObjectURL(blob);
  const pre = new Image();
  pre.src = url;
  try {
    await pre.decode();
  } catch {
    URL.revokeObjectURL(url);
    if (tok === V.tok && !tu) $('#vMsg').hidden = false;
    return;
  }
  if (tok !== V.tok) { URL.revokeObjectURL(url); return; }
  V.url = url;
  vImg.src = url;
}
function step(d) {
  const n = V.i + d;
  if (n < 0 || n >= V.ids.length) { resetZoom(true); return; }
  V.i = n;
  showPhoto();
}

function renderVActs(it) {
  V.acts = (it.trashed
    ? [
      ['restore', '복원', () => restore([it.id])],
      ['delete-forever', '영구 삭제', () => purgeAsk([it.id])],
      ['info', '정보', toggleInfo],
    ]
    : [
      [it.starred ? 'star' : 'star-o', it.starred ? '중요 표시 해제' : '중요 표시', () => setStar([it.id], !it.starred)],
      CAN_SHARE && ['share', '공유', () => share([it.id])],
      ['download', '다운로드', () => download([it.id])],
      ['trash', '휴지통으로 이동', () => trash([it.id])],
      ['info', '정보', toggleInfo],
    ]).filter(Boolean);
  $('#vActs').innerHTML = V.acts.map((a, i) => `<button class="icon-btn" data-va="${i}" title="${a[1]}" aria-label="${a[1]}">${ic(a[0], a[0] === 'star' ? 'gold' : '')}</button>`).join('');
}
function toggleInfo() {
  V.info = !V.info;
  viewer.classList.toggle('info', V.info);
  setTimeout(() => { clampPan(); applyT(false); }, 220);
}
function renderInfo(it) {
  const loc = it.trashed ? '휴지통' : [{ name: '내 드라이브' }, ...pathOf(it.parent)].map((f) => f.name).join(' › ');
  $('#vInfo').innerHTML = `<div class="vi-head"><h3>정보</h3><button class="icon-btn" data-v="info" aria-label="정보 닫기">${ic('close')}</button></div>
    <dl>
      <dt>이름</dt><dd>${esc(it.name)}</dd>
      <dt>촬영 날짜</dt><dd>${fmtFull(it.taken)}</dd>
      ${it.w ? `<dt>해상도</dt><dd>${num(it.w)} × ${num(it.h)} · ${(it.w * it.h / 1e6).toFixed(1)}MP</dd>` : ''}
      <dt>크기</dt><dd>${fmtSize(it.size)}${it.mime ? ` · ${esc(it.mime.replace('image/', '').toUpperCase())}` : ''}</dd>
      ${it.camera ? `<dt>카메라</dt><dd>${esc(it.camera)}</dd>` : ''}
      <dt>위치</dt><dd>${it.trashed ? loc : `<a href="${folderHash(it.parent)}" data-v="loc">${esc(loc)}</a>`}</dd>
      <dt>추가한 날짜</dt><dd>${fmtFull(it.added)}</dd>
      ${it.trashed ? `<dt>삭제한 날짜</dt><dd>${fmtFull(it.trashed)} · ${Math.max(0, TRASH_DAYS - Math.floor((Date.now() - it.trashed) / DAY))}일 뒤 완전 삭제</dd>` : ''}
    </dl>`;
}
function viewerMore(anchor) {
  const it = get(V.ids[V.i]);
  if (!it) return;
  if (it.trashed) {
    showMenu([
      { icon: 'restore', label: '복원', fn: () => restore([it.id]) },
      { icon: 'delete-forever', label: '영구 삭제', danger: true, fn: () => purgeAsk([it.id]) },
    ], anchor, it.name);
    return;
  }
  showMenu([
    { icon: 'download', label: '다운로드', fn: () => download([it.id]) },
    { icon: 'edit', label: '이름 바꾸기', fn: () => rename(it.id) },
    { icon: 'move', label: '이동', fn: () => moveDialog([it.id]) },
    { icon: 'folder', label: '파일 위치 보기', fn: () => closeViewerTo(folderHash(it.parent)) },
    '-',
    { icon: 'trash', label: '휴지통으로 이동', danger: true, fn: () => trash([it.id]) },
  ], anchor, it.name);
}

viewer.addEventListener('click', (e) => {
  const va = e.target.closest('[data-va]');
  if (va) { V.acts[+va.dataset.va]?.[2](); return; }
  const b = e.target.closest('[data-v]');
  if (!b) return;
  const a = b.dataset.v;
  if (a === 'close') closeViewer();
  else if (a === 'prev') step(-1);
  else if (a === 'next') step(1);
  else if (a === 'info') toggleInfo();
  else if (a === 'more') viewerMore(b);
  else if (a === 'loc') { e.preventDefault(); closeViewerTo(b.getAttribute('href')); }
});

function viewerKey(e) {
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') closeViewer();
  else if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === 'Delete') { const it = get(V.ids[V.i]); if (it && !it.trashed) trash([it.id]); }
  else if (e.key === 'i') toggleInfo();
  else return;
  e.preventDefault();
}

/* 확대·이동·넘기기 제스처 (손가락 두 개로 확대, 두 번 탭, 휠, 좌우로 넘기기, 아래로 내려 닫기) */
function applyT(anim) {
  vImg.style.transition = anim ? 'transform .22s ease' : 'none';
  vImg.style.transform = `translate3d(${V.tx}px, ${V.ty}px, 0) scale(${V.scale})`;
  viewer.classList.toggle('zoomed', V.scale > 1.01);
}
function resetZoom(anim) { V.scale = 1; V.tx = V.ty = 0; applyT(anim); viewer.style.background = ''; }
function clampPan() {
  const r = stage.getBoundingClientRect();
  const nw = vImg.naturalWidth || r.width, nh = vImg.naturalHeight || r.height;
  const fit = Math.min(r.width / nw, r.height / nh);
  const mx = Math.max(0, (nw * fit * V.scale - r.width) / 2);
  const my = Math.max(0, (nh * fit * V.scale - r.height) / 2);
  V.tx = Math.min(mx, Math.max(-mx, V.tx));
  V.ty = Math.min(my, Math.max(-my, V.ty));
}
function zoomAt(cx, cy, s) {
  s = Math.min(8, Math.max(1, s));
  const r = stage.getBoundingClientRect();
  const px = cx - (r.left + r.width / 2), py = cy - (r.top + r.height / 2);
  V.tx = px - (px - V.tx) * (s / V.scale);
  V.ty = py - (py - V.ty) * (s / V.scale);
  V.scale = s;
  if (s === 1) V.tx = V.ty = 0;
  clampPan();
}

const ptrs = new Map();
let g = null, lastTap = null;
const center = () => { const r = stage.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
const two = () => { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
function startPan(p) { g = { type: 'pan', sx: p.x, sy: p.y, tx: V.tx, ty: V.ty, t: performance.now(), moved: false }; }

stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
  if (ptrs.size === 1) startPan({ x: e.clientX, y: e.clientY });
  else if (ptrs.size === 2) { const m = two(); g = { type: 'pinch', d0: m.d, s0: V.scale, mx: m.x, my: m.y, tx: V.tx, ty: V.ty, moved: true }; }
});
stage.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId) || !g) return;
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
  if (g.type === 'pinch' && ptrs.size >= 2) {
    const m = two(), c = center();
    const s = Math.min(8, Math.max(1, g.s0 * (m.d / g.d0)));
    V.tx = (m.x - c.x) - ((g.mx - c.x) - g.tx) * (s / g.s0);
    V.ty = (m.y - c.y) - ((g.my - c.y) - g.ty) * (s / g.s0);
    V.scale = s;
    applyT(false);
    return;
  }
  const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
  if (Math.abs(dx) + Math.abs(dy) > 8) g.moved = true;
  if (!g.moved) return;
  if (V.scale > 1.01) {
    V.tx = g.tx + dx; V.ty = g.ty + dy;
    applyT(false);
  } else if (Math.abs(dx) > Math.abs(dy)) {
    vImg.style.transition = 'none';
    vImg.style.transform = `translate3d(${dx}px,0,0)`;
  } else if (dy > 0 && e.pointerType !== 'mouse') {
    vImg.style.transition = 'none';
    vImg.style.transform = `translate3d(0,${dy}px,0) scale(${Math.max(0.8, 1 - dy / 1200)})`;
    viewer.style.background = `rgba(0,0,0,${Math.max(0.3, 1 - dy / 400)})`;
  }
});
function endPtr(e) {
  if (!ptrs.has(e.pointerId)) return;
  ptrs.delete(e.pointerId);
  if (!g) return;
  if (g.type === 'pinch') {
    if (ptrs.size === 1) { startPan([...ptrs.values()][0]); g.moved = true; }
    else g = null;
    if (V.scale < 1.05) resetZoom(true); else { clampPan(); applyT(true); }
    return;
  }
  if (ptrs.size) return;
  const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
  const moved = g.moved;
  g = null;
  if (e.type === 'pointercancel') { resetZoom(true); return; }
  if (moved) {
    if (V.scale > 1.01) { clampPan(); applyT(true); return; }
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    else if (dy > 110 && Math.abs(dy) > Math.abs(dx) && e.pointerType !== 'mouse') closeViewer();
    else resetZoom(true);
    return;
  }
  // 탭: 두 번 탭하면 확대/원래대로, 한 번 탭하면 (터치에서) 메뉴 숨기기
  const now = performance.now();
  if (lastTap && now - lastTap.t < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    clearTimeout(lastTap.timer);
    lastTap = null;
    if (V.scale > 1.01) resetZoom(true); else { zoomAt(e.clientX, e.clientY, 2.5); applyT(true); }
  } else {
    const touchTap = e.pointerType !== 'mouse';
    lastTap = { t: now, x: e.clientX, y: e.clientY, timer: setTimeout(() => { lastTap = null; if (touchTap) viewer.classList.toggle('bare'); }, 300) };
  }
}
stage.addEventListener('pointerup', endPtr);
stage.addEventListener('pointercancel', endPtr);
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomAt(e.clientX, e.clientY, V.scale * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
  applyT(false);
}, { passive: false });
window.addEventListener('resize', () => { if (V.open) { clampPan(); applyT(false); } });

/* ───────── 시작 ───────── */
async function autoPurge() {
  const limit = Date.now() - TRASH_DAYS * DAY;
  const old = [...S.items.values()].filter((x) => x.trashed && x.trashed < limit).map((x) => x.id);
  if (old.length) await purge(old);
}

/** 안드로이드 '공유' 메뉴로 받은 사진(sw.js가 임시 보관)을 가져옵니다 */
async function checkInbox() {
  if (!('caches' in window) || !(await caches.has('photodrive-inbox'))) return;
  const c = await caches.open('photodrive-inbox');
  const keys = await c.keys();
  if (location.search) history.replaceState(history.state, '', location.pathname + location.hash);
  if (!keys.length) return;
  const list = [];
  for (const k of keys) {
    const r = await c.match(k);
    if (!r) continue;
    const b = await r.blob();
    const name = decodeURIComponent(r.headers.get('x-name') || '') || `공유한 사진 ${stamp()}.jpg`;
    list.push({ file: new File([b], name, { type: b.type, lastModified: +r.headers.get('x-modified') || Date.now() }), dir: '' });
  }
  await importFiles(list, ROOT, { label: '공유받은 사진 저장 중' });
  await Promise.all(keys.map((k) => c.delete(k)));
}

async function init() {
  if (FINE) document.body.classList.add('fine');
  if (history.state?.pdViewer) history.replaceState(null, '', location.href);
  try {
    (await db.allItems()).forEach(addItem);
  } catch (err) {
    console.error(err);
    $('#content').innerHTML = `<div class="empty">${ic('info', 'big')}<h3>저장소를 열 수 없습니다</h3><p>이 브라우저(또는 사생활 보호 모드)에서는 사진을 저장할 수 없습니다. 일반 창에서 열어 주세요.</p></div>`;
    return;
  }
  await autoPurge();
  route();
  checkInbox().catch((e) => console.warn(e));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}
init();
