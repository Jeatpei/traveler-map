import { TAIWAN_MAP_PATHS, WORLD_MAP_PATHS } from '../data/maps.js';
import {
  TAIWAN_COUNTY_DATA,
  WORLD_COUNTRY_DATA,
  QUICK_ADD_COUNTRIES,
  EXTRA_WORLD_ZH
} from '../data/landmarks.js';
import { TRAVELER_SONGS } from '../data/songs-index.js';
import {
  getAllPhotos,
  savePhoto,
  deletePhoto,
  replaceAllPhotos,
  compressImageFile
} from './db.js';

const STORAGE_KEY = 'traveler_map_state_v1';
const SVG_NS = 'http://www.w3.org/2000/svg';

// =========================================================
// Persistent State
// =========================================================
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        twPlaces: parsed.twPlaces || {},
        worldPlaces: parsed.worldPlaces || {},
        customCountries: parsed.customCountries || []
      };
    }
  } catch {}
  return {
    twPlaces: {},
    worldPlaces: {},
    customCountries: []
  };
}

const persisted = loadState();

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
  } catch {}
}

// Runtime UI State
const ui = {
  mode: 'tw', // 'tw' | 'world'
  selectedTwId: 'TPE',
  selectedWorldId: '392', // Default Japan on World view
  showLabels: true,
  photos: [],
  pendingPhotoDataUrl: null,
  lightboxPhotoId: null,
  pickingMapCoord: false,
  newCountryCoord: { x: 780, y: 240 },
  worldSearch: ''
};

// Fast lookups
const TW_BY_ID = Object.fromEntries(TAIWAN_MAP_PATHS.map((c) => [c.id, c]));
const WORLD_BY_ISO = Object.fromEntries(WORLD_MAP_PATHS.map((c) => [c.iso, c]));
const SONG_BY_ID = Object.fromEntries(TRAVELER_SONGS.map((s) => [s.id, s]));

// =========================================================
// Toast Helper
// =========================================================
let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}

// =========================================================
// Place Data & Status Computation
// =========================================================
function getPlaceRecord(mode, placeId) {
  const bucket = mode === 'tw' ? persisted.twPlaces : persisted.worldPlaces;
  if (!bucket[placeId]) {
    bucket[placeId] = {
      status: 'unvisited', // 'unvisited' | 'wishlist' | 'visited'
      checked: [],
      customLandmarks: [],
      songId: ''
    };
  }
  return bucket[placeId];
}

function getPlaceMeta(mode, placeId) {
  if (mode === 'tw') {
    const geom = TW_BY_ID[placeId];
    const info = TAIWAN_COUNTY_DATA[placeId] || { region: '台灣', harborTag: '⚓ 旅人港灣', landmarks: [] };
    return {
      id: placeId,
      name: geom ? geom.name : placeId,
      eyebrow: `${info.region}・${info.harborTag}`,
      baseLandmarks: info.landmarks,
      isCustomCountry: false
    };
  }

  // Custom added country?
  const custom = persisted.customCountries.find((c) => c.id === placeId);
  if (custom) {
    return {
      id: custom.id,
      name: `${custom.flag || '🌍'} ${custom.name}`,
      plainName: custom.name,
      eyebrow: `${custom.continent || '自訂國家'}・✨ 自訂旅人地標`,
      baseLandmarks: custom.landmarks || [],
      isCustomCountry: true
    };
  }

  const featured = WORLD_COUNTRY_DATA[placeId];
  const geom = WORLD_BY_ISO[placeId];
  if (featured) {
    return {
      id: placeId,
      name: `${featured.flag} ${featured.zh}`,
      plainName: featured.zh,
      eyebrow: `${featured.continent}・🏛️ 世界景點挑戰`,
      baseLandmarks: featured.landmarks,
      isCustomCountry: false
    };
  }

  const zhName = EXTRA_WORLD_ZH[placeId] || (geom ? geom.en : placeId);
  return {
    id: placeId,
    name: `🌍 ${zhName}`,
    plainName: zhName,
    eyebrow: geom ? `${geom.en}・自由新增景點挑戰` : '世界國家',
    baseLandmarks: [`探索 ${zhName} 首都／代表地標`, `品嚐 ${zhName} 在地美食`],
    isCustomCountry: false
  };
}

function getAllLandmarksForPlace(mode, placeId) {
  const meta = getPlaceMeta(mode, placeId);
  const rec = getPlaceRecord(mode, placeId);
  const merged = [...meta.baseLandmarks.map((name) => ({ name, custom: false }))];
  (rec.customLandmarks || []).forEach((name) => {
    if (!merged.some((m) => m.name === name)) {
      merged.push({ name, custom: true });
    }
  });
  return merged;
}

function getVisualTier(mode, placeId) {
  const bucket = mode === 'tw' ? persisted.twPlaces : persisted.worldPlaces;
  const rec = bucket[placeId];
  if (!rec) return 'unvisited';

  const allLm = getAllLandmarksForPlace(mode, placeId);
  const checkedCount = (rec.checked || []).filter((n) => allLm.some((l) => l.name === n)).length;
  const hasPhoto = ui.photos.some((p) => p.mapType === mode && p.placeId === placeId);

  if (rec.status === 'wishlist' && checkedCount === 0 && !hasPhoto) {
    return 'wishlist';
  }
  if (rec.status === 'visited' || checkedCount > 0 || hasPhoto) {
    if (allLm.length > 0 && checkedCount >= allLm.length) return 'mastered';
    if (allLm.length > 0 && checkedCount / allLm.length >= 0.5) return 'explored';
    return 'visited';
  }
  return 'unvisited';
}

function getPhotosForPlace(mode, placeId) {
  return ui.photos
    .filter((p) => p.mapType === mode && p.placeId === placeId)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// =========================================================
// SVG Map Rendering (Taiwan 22 Counties + World 175+ Countries)
// =========================================================
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function renderMap() {
  const svg = document.getElementById('map-svg');
  const viewport = document.getElementById('map-viewport');
  svg.innerHTML = '';

  if (ui.mode === 'tw') {
    viewport.classList.remove('world-ratio');
    viewport.classList.add('taiwan-ratio');
    svg.setAttribute('viewBox', '0 0 600 760');
    renderTaiwanSVG(svg);
  } else {
    viewport.classList.remove('taiwan-ratio');
    viewport.classList.add('world-ratio');
    svg.setAttribute('viewBox', '0 0 1000 500');
    renderWorldSVG(svg);
  }
}

function appendCompassRose(svg, cx, cy, r) {
  const g = svgEl('g', { opacity: '0.28', 'pointer-events': 'none' });
  g.appendChild(svgEl('circle', { cx, cy, r, fill: 'none', stroke: '#165C63', 'stroke-width': '1.2' }));
  g.appendChild(svgEl('circle', { cx, cy, r: r * 0.72, fill: 'none', stroke: '#165C63', 'stroke-width': '0.8', 'stroke-dasharray': '3 3' }));
  // N/S/E/W star
  const pts = [
    [cx, cy - r * 1.15],
    [cx + r * 0.22, cy - r * 0.22],
    [cx + r * 1.15, cy],
    [cx + r * 0.22, cy + r * 0.22],
    [cx, cy + r * 1.15],
    [cx - r * 0.22, cy + r * 0.22],
    [cx - r * 1.15, cy],
    [cx - r * 0.22, cy - r * 0.22]
  ]
    .map((p) => p.join(','))
    .join(' ');
  g.appendChild(svgEl('polygon', { points: pts, fill: '#165C63' }));
  const nText = svgEl('text', {
    x: cx,
    y: cy - r * 1.25,
    'text-anchor': 'middle',
    fill: '#165C63',
    'font-size': '11',
    'font-weight': '900'
  });
  nText.textContent = 'N';
  g.appendChild(nText);
  svg.appendChild(g);
}

function appendPhotoPinSVG(layer, x, y, count, onClick) {
  const g = svgEl('g', { class: 'photo-pin-group', transform: `translate(${x}, ${y})` });
  // Miniature Polaroid drop pin
  g.appendChild(svgEl('path', {
    d: 'M0,4 L-5,-4 L5,-4 Z',
    fill: '#D44E42',
    stroke: '#1A2833',
    'stroke-width': '1'
  }));
  g.appendChild(svgEl('rect', {
    x: '-11',
    y: '-24',
    width: '22',
    height: '21',
    rx: '3',
    fill: '#FFFDF9',
    stroke: '#1A2833',
    'stroke-width': '1.4'
  }));
  g.appendChild(svgEl('rect', {
    x: '-8.5',
    y: '-21.5',
    width: '17',
    height: '12',
    rx: '1.5',
    fill: '#E07A38'
  }));
  // Tiny sun & wave inside Polaroid
  g.appendChild(svgEl('circle', { cx: '-3.5', cy: '-17.5', r: '2', fill: '#FDF4DD' }));
  g.appendChild(svgEl('path', { d: 'M-8,-11 L-2,-15 L3,-12 L8.5,-16 L8.5,-9.5 L-8.5,-9.5 Z', fill: '#165C63' }));
  if (count > 1) {
    g.appendChild(svgEl('circle', { cx: '10', cy: '-23', r: '6.5', fill: '#D44E42', stroke: '#FFFDF9', 'stroke-width': '1.2' }));
    const t = svgEl('text', {
      x: '10',
      y: '-20',
      'text-anchor': 'middle',
      fill: '#FFF',
      'font-size': '8.5',
      'font-weight': '900'
    });
    t.textContent = count > 9 ? '9+' : String(count);
    g.appendChild(t);
  }
  g.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  layer.appendChild(g);
}

function renderTaiwanSVG(svg) {
  // Subtle nautical sea title & compass
  appendCompassRose(svg, 526, 672, 26);

  const seaTitle = svgEl('text', {
    x: '87',
    y: '506',
    'text-anchor': 'middle',
    fill: '#2F5E6B',
    opacity: '0.52',
    'font-size': '12',
    'font-weight': '900',
    'letter-spacing': '0.18em'
  });
  seaTitle.textContent = '台灣海峽';
  svg.appendChild(seaTitle);

  const pacificTitle = svgEl('text', {
    x: '544',
    y: '390',
    'text-anchor': 'middle',
    fill: '#2F5E6B',
    opacity: '0.48',
    'font-size': '12',
    'font-weight': '900',
    'letter-spacing': '0.18em',
    writing_mode: 'tb'
  });
  pacificTitle.textContent = '太 平 洋';
  svg.appendChild(pacificTitle);

  // Outlying Island Inset Frames
  const insets = [
    { x: 20, y: 44, w: 134, h: 112, label: '連江縣（馬祖）', id: 'LIE' },
    { x: 20, y: 182, w: 134, h: 112, label: '金門縣', id: 'KIN' },
    { x: 20, y: 320, w: 134, h: 136, label: '澎湖縣', id: 'PEN' }
  ];
  insets.forEach((box) => {
    const rect = svgEl('rect', {
      x: box.x,
      y: box.y,
      width: box.w,
      height: box.h,
      class: 'inset-frame'
    });
    rect.style.cursor = 'pointer';
    rect.addEventListener('click', () => selectPlace('tw', box.id));
    svg.appendChild(rect);
    const lbl = svgEl('text', { x: box.x + 8, y: box.y + 18, class: 'inset-label' });
    lbl.textContent = box.label;
    svg.appendChild(lbl);
  });

  // Render counties: render large enclosing counties first so nested cities (TPE, HSZ, CYI, KEE) sit cleanly on top
  const TOP_IDS = new Set(['TPE', 'KEE', 'HSZ', 'CYI']);
  const ordered = [
    ...TAIWAN_MAP_PATHS.filter((c) => !TOP_IDS.has(c.id)),
    ...TAIWAN_MAP_PATHS.filter((c) => TOP_IDS.has(c.id))
  ];

  const landLayer = svgEl('g');
  const labelLayer = svgEl('g');
  const pinLayer = svgEl('g');

  ordered.forEach((county) => {
    const tier = getVisualTier('tw', county.id);
    const isSel = ui.selectedTwId === county.id;
    const path = svgEl('path', {
      d: county.d,
      class: `map-region status-${tier}${isSel ? ' selected' : ''}`,
      'data-id': county.id
    });
    path.addEventListener('click', () => selectPlace('tw', county.id));
    path.addEventListener('mouseenter', () => showHoverTip(`${county.name}｜點一下點亮足跡與挑戰景點`));
    path.addEventListener('mouseleave', hideHoverTip);
    landLayer.appendChild(path);

    if (ui.showLabels && !county.inset) {
      const shortName = county.name.replace(/[縣市]$/, '');
      const lbl = svgEl('text', {
        x: county.cx,
        y: county.cy + 4,
        class: `county-label${tier === 'mastered' || tier === 'explored' ? ' on-dark' : ''}`
      });
      lbl.textContent = shortName;
      labelLayer.appendChild(lbl);
    }

    const photos = getPhotosForPlace('tw', county.id);
    if (photos.length > 0) {
      appendPhotoPinSVG(pinLayer, county.cx, county.cy - 4, photos.length, () => {
        selectPlace('tw', county.id);
        openLightbox(photos[0].id);
      });
    }
  });

  svg.appendChild(landLayer);
  svg.appendChild(labelLayer);
  svg.appendChild(pinLayer);
}

function renderWorldSVG(svg) {
  // Faint equator & latitude aesthetic lines
  [125, 250, 375].forEach((y) => {
    svg.appendChild(svgEl('line', {
      x1: '0', y1: y, x2: '1000', y2: y,
      stroke: '#6C98A6', 'stroke-width': '0.6', 'stroke-dasharray': '4 6', opacity: '0.35'
    }));
  });
  appendCompassRose(svg, 66, 430, 24);

  const landLayer = svgEl('g');
  const markerLayer = svgEl('g');
  const pinLayer = svgEl('g');

  WORLD_MAP_PATHS.forEach((country) => {
    const tier = getVisualTier('world', country.iso);
    const isSel = ui.selectedWorldId === country.iso;
    const meta = getPlaceMeta('world', country.iso);

    const path = svgEl('path', {
      d: country.d,
      class: `map-region world-region status-${tier}${isSel ? ' selected' : ''}`,
      'data-iso': country.iso
    });
    path.addEventListener('click', (e) => {
      if (ui.pickingMapCoord) return;
      e.stopPropagation();
      selectPlace('world', country.iso);
    });
    path.addEventListener('mouseenter', () => {
      const lmCount = getAllLandmarksForPlace('world', country.iso).length;
      showHoverTip(`${meta.name}｜點擊挑戰 ${lmCount} 個重點景點`);
    });
    path.addEventListener('mouseleave', hideHoverTip);
    landLayer.appendChild(path);

    const photos = getPhotosForPlace('world', country.iso);
    if (photos.length > 0) {
      appendPhotoPinSVG(pinLayer, country.cx, country.cy, photos.length, () => {
        selectPlace('world', country.iso);
        openLightbox(photos[0].id);
      });
    }
  });

  // Render user-added Custom Countries as crisp interactive marker pins!
  persisted.customCountries.forEach((cc) => {
    const tier = getVisualTier('world', cc.id);
    const isSel = ui.selectedWorldId === cc.id;
    const fillMap = {
      unvisited: '#F7F1E2',
      wishlist: '#9DC8D6',
      visited: '#E6A93B',
      explored: '#E07A38',
      mastered: '#1F7A6E'
    };

    const g = svgEl('g', { class: 'custom-country-pin', transform: `translate(${cc.cx}, ${cc.cy})` });
    g.appendChild(svgEl('circle', {
      r: isSel ? '9.5' : '7.5',
      fill: fillMap[tier] || '#E07A38',
      class: 'custom-country-dot',
      stroke: isSel ? '#1A2833' : '#FFFDF9'
    }));

    if (ui.showLabels) {
      const lbl = svgEl('text', {
        y: '-12',
        class: 'county-label'
      });
      lbl.textContent = `${cc.flag || ''} ${cc.name}`;
      g.appendChild(lbl);
    }

    g.addEventListener('click', (e) => {
      if (ui.pickingMapCoord) return;
      e.stopPropagation();
      selectPlace('world', cc.id);
    });
    g.addEventListener('mouseenter', () => showHoverTip(`${cc.flag || '🌍'} ${cc.name}（自訂國家）`));
    g.addEventListener('mouseleave', hideHoverTip);
    markerLayer.appendChild(g);

    const photos = getPhotosForPlace('world', cc.id);
    if (photos.length > 0) {
      appendPhotoPinSVG(pinLayer, cc.cx + 12, cc.cy - 6, photos.length, () => {
        selectPlace('world', cc.id);
        openLightbox(photos[0].id);
      });
    }
  });

  svg.appendChild(landLayer);
  svg.appendChild(markerLayer);
  svg.appendChild(pinLayer);

  // Coordinate picking click handler for adding a custom country
  svg.onclick = (e) => {
    if (!ui.pickingMapCoord) return;
    const rect = svg.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * 1000);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * 500);
    ui.newCountryCoord = { x: Math.max(15, Math.min(985, x)), y: Math.max(15, Math.min(485, y)) };
    ui.pickingMapCoord = false;
    document.getElementById('map-viewport').classList.remove('picking-coord');
    document.getElementById('nc-coord-text').textContent = `📍 已選定座標：(${ui.newCountryCoord.x}, ${ui.newCountryCoord.y})`;
    document.getElementById('country-modal').classList.add('open');
    showToast('📍 已設定新國家在地圖上的座標！');
  };
}

function showHoverTip(msg) {
  const tip = document.getElementById('map-hover-tip');
  tip.textContent = msg;
  tip.classList.add('visible');
}

function hideHoverTip() {
  document.getElementById('map-hover-tip').classList.remove('visible');
}

// =========================================================
// Inspector Rendering
// =========================================================
function getCurrentPlaceId() {
  return ui.mode === 'tw' ? ui.selectedTwId : ui.selectedWorldId;
}

function selectPlace(mode, placeId) {
  if (mode === 'tw') ui.selectedTwId = placeId;
  else ui.selectedWorldId = placeId;
  renderMap();
  renderInspector();
  renderWorldQuickChips();
}

function renderInspector() {
  const mode = ui.mode;
  const placeId = getCurrentPlaceId();
  const meta = getPlaceMeta(mode, placeId);
  const rec = getPlaceRecord(mode, placeId);

  document.getElementById('place-eyebrow').textContent = meta.eyebrow;
  document.getElementById('place-title').textContent = meta.name;

  const delBtn = document.getElementById('btn-delete-custom-country');
  delBtn.hidden = !meta.isCustomCountry;

  // Status buttons
  const visualTier = getVisualTier(mode, placeId);
  const effectiveStatus = visualTier === 'unvisited' ? 'unvisited' : visualTier === 'wishlist' ? 'wishlist' : 'visited';
  document.getElementById('st-unvisited').className = `status-btn${effectiveStatus === 'unvisited' ? ' active-unvisited' : ''}`;
  document.getElementById('st-wishlist').className = `status-btn${effectiveStatus === 'wishlist' ? ' active-wishlist' : ''}`;
  document.getElementById('st-visited').className = `status-btn${effectiveStatus === 'visited' ? ' active-visited' : ''}`;

  // Landmarks Checklist
  const allLm = getAllLandmarksForPlace(mode, placeId);
  const checkedSet = new Set(rec.checked || []);
  const checkedCount = allLm.filter((l) => checkedSet.has(l.name)).length;
  const pct = allLm.length > 0 ? Math.round((checkedCount / allLm.length) * 100) : 0;

  document.getElementById('lm-progress-text').textContent = `${checkedCount} / ${allLm.length} 景點 (${pct}%)`;
  document.getElementById('lm-progress-fill').style.width = `${pct}%`;

  const listEl = document.getElementById('landmark-list');
  listEl.innerHTML = '';
  allLm.forEach((lm) => {
    const isChecked = checkedSet.has(lm.name);
    const label = document.createElement('label');
    label.className = `landmark-item${isChecked ? ' checked' : ''}`;
    label.innerHTML = `
      <input type="checkbox" ${isChecked ? 'checked' : ''} />
      <span>${escapeHtml(lm.name)}</span>
      ${lm.custom ? '<button type="button" class="lm-del" title="移除自訂景點">✕</button>' : ''}
    `;
    const cb = label.querySelector('input');
    cb.addEventListener('change', () => {
      toggleLandmark(mode, placeId, lm.name, cb.checked);
    });
    const del = label.querySelector('.lm-del');
    if (del) {
      del.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        rec.customLandmarks = (rec.customLandmarks || []).filter((x) => x !== lm.name);
        rec.checked = (rec.checked || []).filter((x) => x !== lm.name);
        persist();
        renderAll();
      });
    }
    listEl.appendChild(label);
  });

  // Photos for this place
  const photos = getPhotosForPlace(mode, placeId);
  document.getElementById('place-photo-count').textContent = `${photos.length} 張`;
  const pGrid = document.getElementById('place-polaroids');
  const pEmpty = document.getElementById('place-empty-photos');
  pGrid.innerHTML = '';
  pEmpty.hidden = photos.length > 0;

  photos.forEach((p) => {
    const card = document.createElement('div');
    card.className = 'polaroid-card';
    card.innerHTML = `
      <img src="${p.dataUrl}" alt="${escapeHtml(p.caption)}" class="polaroid-img" />
      <div class="polaroid-cap">${escapeHtml(p.caption || '旅途回憶')}</div>
      <div class="polaroid-date">${escapeHtml(p.date || '')}</div>
    `;
    card.addEventListener('click', () => openLightbox(p.id));
    pGrid.appendChild(card);
  });

  // Harbor Theme Song Selector
  const songSel = document.getElementById('place-song-select');
  songSel.value = rec.songId || '';
  updateSongBar(rec.songId);
}

function toggleLandmark(mode, placeId, lmName, checked) {
  const rec = getPlaceRecord(mode, placeId);
  const set = new Set(rec.checked || []);
  if (checked) {
    set.add(lmName);
    rec.status = 'visited';
    const meta = getPlaceMeta(mode, placeId);
    showToast(`✨ 征服【${lmName}】！已點亮 ${meta.plainName || meta.name}`);
  } else {
    set.delete(lmName);
  }
  rec.checked = Array.from(set);
  persist();
  renderAll();
}

function updateSongBar(songId) {
  const bar = document.getElementById('song-player-bar');
  const titleEl = document.getElementById('song-now-title');
  const audio = document.getElementById('harbor-audio');
  const playBtn = document.getElementById('btn-song-toggle');

  const song = SONG_BY_ID[songId];
  if (!song) {
    bar.classList.remove('visible');
    audio.pause();
    return;
  }
  bar.classList.add('visible');
  titleEl.textContent = `${song.harbor}｜《${song.title}》`;
  if (audio.dataset.songId !== song.id) {
    audio.pause();
    audio.src = song.audio;
    audio.dataset.songId = song.id;
    playBtn.textContent = '▶ 試聽';
  }
}

// =========================================================
// Stats & Traveler Rank
// =========================================================
function renderStats() {
  if (ui.mode === 'tw') {
    const litCount = TAIWAN_MAP_PATHS.filter((c) => {
      const t = getVisualTier('tw', c.id);
      return t === 'visited' || t === 'explored' || t === 'mastered';
    }).length;
    const lmCount = Object.values(persisted.twPlaces).reduce((acc, r) => acc + (r.checked?.length || 0), 0);
    const photoCount = ui.photos.filter((p) => p.mapType === 'tw').length;

    document.getElementById('stat-lit-label').textContent = '已點亮縣市';
    document.getElementById('stat-lit-val').textContent = `${litCount} / 22`;
    document.getElementById('stat-lm-val').textContent = String(lmCount);
    document.getElementById('stat-photo-val').textContent = String(photoCount);

    let rank = '🌱 啟航旅人';
    if (litCount >= 22) rank = '🏆 台灣全制霸傳奇';
    else if (litCount >= 15) rank = '🧭 環島收藏家';
    else if (litCount >= 8) rank = '⚓ 港灣行者';
    else if (litCount >= 3) rank = '🚲 輕旅探險家';
    document.getElementById('stat-rank').textContent = rank;
  } else {
    const allWorldIds = [
      ...WORLD_MAP_PATHS.map((c) => c.iso),
      ...persisted.customCountries.map((c) => c.id)
    ];
    const litCount = allWorldIds.filter((id) => {
      const t = getVisualTier('world', id);
      return t === 'visited' || t === 'explored' || t === 'mastered';
    }).length;
    const lmCount = Object.values(persisted.worldPlaces).reduce((acc, r) => acc + (r.checked?.length || 0), 0);
    const photoCount = ui.photos.filter((p) => p.mapType === 'world').length;

    document.getElementById('stat-lit-label').textContent = '已踏足國家';
    document.getElementById('stat-lit-val').textContent = `${litCount} 國`;
    document.getElementById('stat-lm-val').textContent = String(lmCount);
    document.getElementById('stat-photo-val').textContent = String(photoCount);

    let rank = '✈️ 夢想啟航';
    if (litCount >= 20) rank = '👑 環球大航海家';
    else if (litCount >= 10) rank = '🌍 跨洲旅人';
    else if (litCount >= 4) rank = '🧭 世界探索者';
    else if (litCount >= 1) rank = '🧳 護照蓋章新手';
    document.getElementById('stat-rank').textContent = rank;
  }
}

// =========================================================
// World Quick Search & Country Chips
// =========================================================
function renderWorldQuickChips() {
  const wrap = document.getElementById('world-country-chips');
  if (!wrap || ui.mode !== 'world') return;

  const q = ui.worldSearch.trim().toLowerCase();
  const featuredList = Object.entries(WORLD_COUNTRY_DATA).map(([iso, info]) => ({
    id: iso,
    label: `${info.flag} ${info.zh}`,
    search: `${info.zh} ${info.continent} ${WORLD_BY_ISO[iso]?.en || ''}`.toLowerCase()
  }));

  const customList = persisted.customCountries.map((c) => ({
    id: c.id,
    label: `${c.flag || '🌍'} ${c.name}`,
    search: `${c.name} ${c.continent}`.toLowerCase()
  }));

  let pool = [...customList, ...featuredList];
  if (q) {
    // Also search all 175 countries when typing
    const extraMatches = WORLD_MAP_PATHS.filter((c) => !WORLD_COUNTRY_DATA[c.iso]).map((c) => {
      const zh = EXTRA_WORLD_ZH[c.iso] || c.en;
      return { id: c.iso, label: `🌍 ${zh}`, search: `${zh} ${c.en}`.toLowerCase() };
    });
    pool = [...pool, ...extraMatches].filter((item) => item.search.includes(q));
  }

  wrap.innerHTML = '';
  if (pool.length === 0) {
    wrap.innerHTML = '<span style="font-size:0.8rem;color:var(--ink-soft);">找不到符合的國家，點右上方「＋ 自訂新國家」馬上新增！</span>';
    return;
  }

  pool.slice(0, 36).forEach((item) => {
    const tier = getVisualTier('world', item.id);
    const isLit = tier === 'visited' || tier === 'explored' || tier === 'mastered';
    const isActive = ui.selectedWorldId === item.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `country-chip${isLit ? ' lit' : ''}${isActive ? ' active' : ''}`;
    btn.textContent = item.label;
    btn.addEventListener('click', () => selectPlace('world', item.id));
    wrap.appendChild(btn);
  });
}

// =========================================================
// Photo Pinning & Lightbox & Gallery
// =========================================================
function openLightbox(photoId) {
  const p = ui.photos.find((x) => x.id === photoId);
  if (!p) return;
  ui.lightboxPhotoId = photoId;
  const meta = getPlaceMeta(p.mapType, p.placeId);
  document.getElementById('lb-img').src = p.dataUrl;
  document.getElementById('lb-title').textContent = p.caption || '旅途照片';
  document.getElementById('lb-meta').textContent = `📍 ${meta.name}${p.date ? ` ・ 📅 ${p.date}` : ''}`;
  document.getElementById('lb-note').textContent = p.note || '（無文字日記）';
  document.getElementById('lightbox-modal').classList.add('open');
}

function openAllPhotosGallery() {
  const grid = document.getElementById('all-photos-grid');
  const empty = document.getElementById('all-photos-empty');
  const sorted = [...ui.photos].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  grid.innerHTML = '';
  empty.hidden = sorted.length > 0;

  sorted.forEach((p) => {
    const meta = getPlaceMeta(p.mapType, p.placeId);
    const card = document.createElement('div');
    card.className = 'polaroid-card';
    card.innerHTML = `
      <img src="${p.dataUrl}" alt="${escapeHtml(p.caption)}" class="polaroid-img" />
      <div class="polaroid-cap">${escapeHtml(p.caption || '旅途回憶')}</div>
      <div class="polaroid-date">${escapeHtml(meta.name)} ${escapeHtml(p.date || '')}</div>
    `;
    card.addEventListener('click', () => {
      document.getElementById('gallery-modal').classList.remove('open');
      openLightbox(p.id);
    });
    grid.appendChild(card);
  });
  document.getElementById('gallery-modal').classList.add('open');
}

// =========================================================
// Export Map as High-Res PNG Poster
// =========================================================
function exportMapPoster() {
  const svg = document.getElementById('map-svg');
  const clone = svg.cloneNode(true);
  const isTw = ui.mode === 'tw';
  const w = isTw ? 1200 : 1600;
  const h = isTw ? 1520 : 840;
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));

  // Inline computed styles so exported SVG renders colors faithfully
  const styleEl = document.createElementNS(SVG_NS, 'style');
  styleEl.textContent = `
    .inset-frame { fill: rgba(255,253,249,0.6); stroke: #7FA3AE; stroke-width: 1.5; stroke-dasharray: 5 4; }
    .inset-label { fill: #3A5A66; font-size: 12px; font-weight: 800; font-family: sans-serif; }
    .map-region { fill: #F7F1E2; stroke: #A79A82; stroke-width: 1.1; stroke-linejoin: round; }
    .world-region { stroke-width: 0.7; }
    .status-wishlist { fill: #9DC8D6; }
    .status-visited { fill: #E6A93B; }
    .status-explored { fill: #E07A38; }
    .status-mastered { fill: #1F7A6E; }
    .county-label { fill: #2B3B45; font-size: 10.5px; font-weight: 800; text-anchor: middle; font-family: sans-serif; paint-order: stroke; stroke: rgba(255,253,249,0.88); stroke-width: 2.6px; }
    .county-label.on-dark { fill: #FFFDF9; stroke: rgba(22,62,69,0.7); }
    .custom-country-dot { stroke: #FFFDF9; stroke-width: 2; }
  `;
  clone.insertBefore(styleEl, clone.firstChild);

  const xml = new XMLSerializer().serializeToString(clone);
  const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h + 110;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    grad.addColorStop(0, '#DCECEF');
    grad.addColorStop(1, '#C5DFE4');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 20, w, h);

    // Vintage poster footer stamp
    ctx.fillStyle = '#165C63';
    ctx.fillRect(0, h + 18, w, 92);
    ctx.fillStyle = '#FFFDF9';
    ctx.font = 'bold 34px "Noto Sans TC", sans-serif';
    ctx.fillText(
      isTw ? '🇹🇼 台灣旅人港口足跡地圖' : '🌍 世界旅人景點挑戰地圖',
      42,
      h + 76
    );
    ctx.fillStyle = '#F6D37B';
    ctx.font = 'bold 26px "Noto Sans TC", sans-serif';
    const statText = `${document.getElementById('stat-lit-label').textContent} ${document.getElementById('stat-lit-val').textContent} ｜ 征服 ${document.getElementById('stat-lm-val').textContent} 景點 ｜ ${document.getElementById('stat-photo-val').textContent} 張照片`;
    ctx.textAlign = 'right';
    ctx.fillText(statText, w - 42, h + 75);

    URL.revokeObjectURL(url);
    const a = document.createElement('a');
    a.download = isTw ? 'taiwan-harbor-map.png' : 'world-traveler-map.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
    showToast('🖼️ 已匯出高解析旅人地圖海報！');
  };
  img.src = url;
}

// =========================================================
// Mode Switching & Master Render
// =========================================================
function switchMode(mode) {
  ui.mode = mode;
  ui.pickingMapCoord = false;
  document.getElementById('map-viewport').classList.remove('picking-coord');

  const isTw = mode === 'tw';
  document.getElementById('btn-mode-tw').classList.toggle('active', isTw);
  document.getElementById('btn-mode-tw').setAttribute('aria-selected', String(isTw));
  document.getElementById('btn-mode-world').classList.toggle('active', !isTw);
  document.getElementById('btn-mode-world').setAttribute('aria-selected', String(!isTw));

  document.getElementById('map-heading').textContent = isTw
    ? '🇹🇼 台灣旅人港口地圖（點縣市即可點亮與打卡）'
    : '🌍 世界景點挑戰地圖（點任一國家挑戰景點，或按＋新增國家）';
  document.getElementById('btn-add-country').hidden = isTw;
  document.getElementById('world-quick-bar').hidden = isTw;

  renderAll();
}

function renderAll() {
  renderMap();
  renderInspector();
  renderStats();
  renderWorldQuickChips();
}

// =========================================================
// Event Wiring
// =========================================================
function initEvents() {
  // Mode tabs
  document.getElementById('btn-mode-tw').addEventListener('click', () => switchMode('tw'));
  document.getElementById('btn-mode-world').addEventListener('click', () => switchMode('world'));

  // Toggle labels
  const btnLbl = document.getElementById('btn-toggle-labels');
  btnLbl.addEventListener('click', () => {
    ui.showLabels = !ui.showLabels;
    btnLbl.textContent = ui.showLabels ? '🏷️ 隱藏地名' : '🏷️ 顯示地名';
    renderMap();
  });

  // Top header actions
  document.getElementById('btn-all-photos').addEventListener('click', openAllPhotosGallery);
  document.getElementById('btn-export-poster').addEventListener('click', exportMapPoster);
  document.getElementById('btn-backup').addEventListener('click', () => {
    document.getElementById('backup-modal').classList.add('open');
  });

  // Status buttons
  ['unvisited', 'wishlist', 'visited'].forEach((st) => {
    document.getElementById(`st-${st}`).addEventListener('click', () => {
      const mode = ui.mode;
      const pid = getCurrentPlaceId();
      const rec = getPlaceRecord(mode, pid);
      rec.status = st;
      if (st === 'unvisited') {
        rec.checked = [];
      }
      persist();
      renderAll();
      const meta = getPlaceMeta(mode, pid);
      if (st === 'visited') showToast(`✨ 已點亮【${meta.plainName || meta.name}】！`);
      else if (st === 'wishlist') showToast(`💙 已加入想去清單！`);
      else showToast(`已設回未造訪`);
    });
  });

  // Add custom landmark
  const addLmAction = () => {
    const input = document.getElementById('new-landmark-input');
    const name = input.value.trim();
    if (!name) return;
    const mode = ui.mode;
    const pid = getCurrentPlaceId();
    const rec = getPlaceRecord(mode, pid);
    rec.customLandmarks = rec.customLandmarks || [];
    if (!rec.customLandmarks.includes(name)) {
      rec.customLandmarks.push(name);
    }
    input.value = '';
    persist();
    renderAll();
    showToast(`🏛️ 已加入新景點挑戰「${name}」！`);
  };
  document.getElementById('btn-add-landmark').addEventListener('click', addLmAction);
  document.getElementById('new-landmark-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addLmAction();
    }
  });

  // Populate 90 Traveler Songs dropdown
  const songSel = document.getElementById('place-song-select');
  songSel.innerHTML = '<option value="">— 挑選一首《旅人停泊的歌》當作這站主題曲 —</option>';
  TRAVELER_SONGS.forEach((s) => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.harbor}｜${s.title}`;
    songSel.appendChild(opt);
  });
  songSel.addEventListener('change', () => {
    const rec = getPlaceRecord(ui.mode, getCurrentPlaceId());
    rec.songId = songSel.value;
    persist();
    updateSongBar(rec.songId);
    if (rec.songId) showToast('🎵 已綁定這座港灣的專屬主題曲！');
  });

  // Audio play/pause
  const audio = document.getElementById('harbor-audio');
  const playBtn = document.getElementById('btn-song-toggle');
  playBtn.addEventListener('click', () => {
    if (!audio.src) return;
    if (audio.paused) {
      audio.play().then(() => {
        playBtn.textContent = '⏸ 暫停';
      }).catch(() => {
        showToast('需要連網才能串流播放這首旅人之歌喔！');
      });
    } else {
      audio.pause();
      playBtn.textContent = '▶ 試聽';
    }
  });
  audio.addEventListener('ended', () => {
    playBtn.textContent = '▶ 試聽';
  });

  // Photo pinning modal
  const photoModal = document.getElementById('photo-modal');
  const photoFile = document.getElementById('photo-file-input');
  const photoPreview = document.getElementById('photo-preview');

  document.getElementById('btn-open-pin-photo').addEventListener('click', () => {
    ui.pendingPhotoDataUrl = null;
    photoFile.value = '';
    photoPreview.hidden = true;
    const meta = getPlaceMeta(ui.mode, getCurrentPlaceId());
    document.getElementById('photo-modal-title').textContent = `📌 釘一張照片在【${meta.plainName || meta.name}】`;
    document.getElementById('photo-caption-input').value = '';
    document.getElementById('photo-note-input').value = '';
    document.getElementById('photo-date-input').value = new Date().toISOString().slice(0, 10);
    photoModal.classList.add('open');
  });

  photoFile.addEventListener('change', async () => {
    const file = photoFile.files?.[0];
    if (!file) return;
    try {
      ui.pendingPhotoDataUrl = await compressImageFile(file);
      photoPreview.src = ui.pendingPhotoDataUrl;
      photoPreview.hidden = false;
    } catch (err) {
      showToast('無法讀取這張圖片，請換一張試試');
    }
  });

  document.getElementById('btn-sample-photo').addEventListener('click', () => {
    const meta = getPlaceMeta(ui.mode, getCurrentPlaceId());
    const c = document.createElement('canvas');
    c.width = 640;
    c.height = 480;
    const ctx = c.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 320);
    sky.addColorStop(0, '#1B4965');
    sky.addColorStop(0.55, '#E07A38');
    sky.addColorStop(1, '#F6D37B');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 640, 320);
    // Sunset glow
    ctx.beginPath();
    ctx.arc(320, 255, 58, 0, Math.PI * 2);
    ctx.fillStyle = '#FFF6D6';
    ctx.fill();
    // Mountains silhouette
    ctx.beginPath();
    ctx.moveTo(0, 300);
    ctx.lineTo(130, 220);
    ctx.lineTo(250, 280);
    ctx.lineTo(420, 210);
    ctx.lineTo(540, 265);
    ctx.lineTo(640, 235);
    ctx.lineTo(640, 320);
    ctx.lineTo(0, 320);
    ctx.closePath();
    ctx.fillStyle = '#254C5A';
    ctx.fill();
    // Harbor ocean waves
    const sea = ctx.createLinearGradient(0, 300, 0, 480);
    sea.addColorStop(0, '#165C63');
    sea.addColorStop(1, '#0E343C');
    ctx.fillStyle = sea;
    ctx.fillRect(0, 300, 640, 180);
    // Golden reflection ripples
    ctx.fillStyle = 'rgba(255, 235, 165, 0.55)';
    for (let i = 0; i < 6; i++) {
      ctx.fillRect(265 + i * 8, 318 + i * 20, 110 - i * 14, 5);
    }
    // Sailboat silhouette
    ctx.fillStyle = '#FFFDF9';
    ctx.beginPath();
    ctx.moveTo(455, 345);
    ctx.lineTo(455, 290);
    ctx.lineTo(492, 345);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#E07A38';
    ctx.fillRect(438, 346, 62, 10);
    // Postcard caption stamp
    ctx.fillStyle = 'rgba(255, 253, 249, 0.92)';
    ctx.font = 'bold 26px "Noto Sans TC", sans-serif';
    ctx.fillText(`⚓ ${meta.plainName || meta.name}・旅人港灣夕照`, 26, 444);

    ui.pendingPhotoDataUrl = c.toDataURL('image/jpeg', 0.86);
    photoPreview.src = ui.pendingPhotoDataUrl;
    photoPreview.hidden = false;
    if (!document.getElementById('photo-caption-input').value.trim()) {
      document.getElementById('photo-caption-input').value = `${meta.plainName || meta.name}港灣夕陽`;
    }
    showToast('🌅 已載入範例風景明信片，點下方即可釘上地圖！');
  });

  document.getElementById('btn-save-photo').addEventListener('click', async () => {
    if (!ui.pendingPhotoDataUrl) {
      showToast('請先選擇一張照片！');
      return;
    }
    const mode = ui.mode;
    const placeId = getCurrentPlaceId();
    const meta = getPlaceMeta(mode, placeId);
    const photo = {
      id: `ph_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      mapType: mode,
      placeId,
      caption: document.getElementById('photo-caption-input').value.trim() || `${meta.plainName || meta.name}的風景`,
      date: document.getElementById('photo-date-input').value || '',
      note: document.getElementById('photo-note-input').value.trim(),
      dataUrl: ui.pendingPhotoDataUrl,
      createdAt: Date.now()
    };
    await savePhoto(photo);
    ui.photos.push(photo);

    // Automatically light up the place when pinning a photo!
    const rec = getPlaceRecord(mode, placeId);
    rec.status = 'visited';
    persist();

    photoModal.classList.remove('open');
    renderAll();
    showToast(`📸 已把照片釘在【${meta.plainName || meta.name}】地圖上！`);
  });

  // Delete photo in lightbox
  document.getElementById('btn-lb-delete').addEventListener('click', async () => {
    if (!ui.lightboxPhotoId) return;
    await deletePhoto(ui.lightboxPhotoId);
    ui.photos = ui.photos.filter((p) => p.id !== ui.lightboxPhotoId);
    ui.lightboxPhotoId = null;
    document.getElementById('lightbox-modal').classList.remove('open');
    renderAll();
    showToast('🗑️ 已移除這張地圖照片');
  });

  // World search & Add New Country Modal
  document.getElementById('world-search-input').addEventListener('input', (e) => {
    ui.worldSearch = e.target.value;
    renderWorldQuickChips();
  });

  const openAddCountry = () => {
    if (ui.mode !== 'world') switchMode('world');
    document.getElementById('nc-name').value = '';
    document.getElementById('nc-flag').value = '🏝️';
    document.getElementById('nc-landmarks').value = '';
    document.getElementById('nc-coord-text').textContent = `📍 地圖座標：(${ui.newCountryCoord.x}, ${ui.newCountryCoord.y})`;
    document.getElementById('country-modal').classList.add('open');
  };
  document.getElementById('btn-add-country').addEventListener('click', openAddCountry);
  document.getElementById('btn-world-pick-new').addEventListener('click', openAddCountry);

  // Quick-add popular microstates/territories chips
  const quickWrap = document.getElementById('quick-add-country-chips');
  QUICK_ADD_COUNTRIES.forEach((qc) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mini-btn';
    chip.textContent = `＋ ${qc.flag} ${qc.name}`;
    chip.addEventListener('click', () => {
      document.getElementById('nc-name').value = qc.name;
      document.getElementById('nc-flag').value = qc.flag;
      document.getElementById('nc-continent').value = qc.continent;
      document.getElementById('nc-landmarks').value = qc.landmarks.join('\n');
      ui.newCountryCoord = { x: qc.cx, y: qc.cy };
      document.getElementById('nc-coord-text').textContent = `📍 已自動帶入 ${qc.name} 座標：(${qc.cx}, ${qc.cy})`;
    });
    quickWrap.appendChild(chip);
  });

  // Pick coordinate directly on World Map
  document.getElementById('btn-pick-on-map').addEventListener('click', () => {
    document.getElementById('country-modal').classList.remove('open');
    ui.pickingMapCoord = true;
    document.getElementById('map-viewport').classList.add('picking-coord');
    showToast('📍 請直接點一下世界地圖上的位置！');
  });

  // Save new custom country
  document.getElementById('btn-save-country').addEventListener('click', () => {
    const name = document.getElementById('nc-name').value.trim();
    if (!name) {
      showToast('請輸入國家或地區名稱！');
      return;
    }
    const flag = document.getElementById('nc-flag').value.trim() || '🌍';
    const continent = document.getElementById('nc-continent').value;
    const landmarks = document
      .getElementById('nc-landmarks')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const newCountry = {
      id: `custom_${Date.now()}`,
      name,
      flag,
      continent,
      cx: ui.newCountryCoord.x,
      cy: ui.newCountryCoord.y,
      landmarks: landmarks.length > 0 ? landmarks : [`探索 ${name} 代表地標`, `品嚐 ${name} 特色料理`]
    };
    persisted.customCountries.push(newCountry);
    persist();
    ui.selectedWorldId = newCountry.id;
    document.getElementById('country-modal').classList.remove('open');
    renderAll();
    showToast(`🌍 已將【${flag} ${name}】加入世界地圖！`);
  });

  // Delete custom country
  document.getElementById('btn-delete-custom-country').addEventListener('click', () => {
    const pid = ui.selectedWorldId;
    const idx = persisted.customCountries.findIndex((c) => c.id === pid);
    if (idx === -1) return;
    const removed = persisted.customCountries.splice(idx, 1)[0];
    delete persisted.worldPlaces[pid];
    persist();
    ui.selectedWorldId = '392';
    renderAll();
    showToast(`已從世界地圖移除「${removed.name}」`);
  });

  // Backup Export & Import
  document.getElementById('btn-do-export').addEventListener('click', () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      state: persisted,
      photos: ui.photos
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `traveler-map-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    showToast('💾 已下載完整足跡與照片備份檔！');
  });

  document.getElementById('backup-import-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed.state) throw new Error('格式錯誤');
      persisted.twPlaces = parsed.state.twPlaces || {};
      persisted.worldPlaces = parsed.state.worldPlaces || {};
      persisted.customCountries = parsed.state.customCountries || [];
      persist();
      if (Array.isArray(parsed.photos)) {
        await replaceAllPhotos(parsed.photos);
        ui.photos = parsed.photos;
      }
      document.getElementById('backup-modal').classList.remove('open');
      renderAll();
      showToast('✅ 備份還原成功！你的足跡與照片都回來了');
    } catch {
      showToast('備份檔格式不正確，請確認選擇的檔案');
    }
    e.target.value = '';
  });

  // Universal Modal Close
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close)?.classList.remove('open');
    });
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.remove('open');
    });
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function boot() {
  ui.photos = await getAllPhotos();
  initEvents();
  renderAll();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

boot();
