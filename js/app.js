import {
  generateId,
  saveTrack,
  updateTrackMeta,
  getAllTracks,
  deleteTrack,
  savePlaylist,
  getAllPlaylists,
  deletePlaylist,
  getStorageInfo,
  requestPersistentStorage
} from './db.js';
import { parseAudioFile, parseLyrics, resizeImageBlobToDataUrl } from './tags.js';
import { parseImportInput, rematchAllPlaylists, findBestLocalMatch, normalizeText } from './yandex-import.js';
import { parseZipBundle } from './sonora-bundle.js';
import { generateWaveBatch, getWaveSummaryLabel, WAVE_MODES, WAVE_MOODS } from './wave.js';
import { PlayerEngine } from './player.js';

const SVG_PLAY = '<svg viewBox="0 0 24 24" class="ico"><path d="M8 5v14l11-7z"/></svg>';
const SVG_PAUSE = '<svg viewBox="0 0 24 24" class="ico"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
const SVG_REPEAT_OFF = '<svg viewBox="0 0 24 24" class="ico"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg>';
const SVG_REPEAT_ONE = '<svg viewBox="0 0 24 24" class="ico"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z"/></svg>';
const SVG_MORE = '<svg viewBox="0 0 24 24" class="ico"><path d="M6 10c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm12 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>';

const state = {
  tracks: [],
  playlists: [],
  activeTab: 'library',
  openPlaylistId: null,
  lyricsMode: false,
  parsedLyrics: { isSynced: false, lines: [] },
  activeLyricIndex: -1,
  isSeeking: false,
  pcSyncAvailable: false,
  pendingLinkTarget: null, // { playlistId, itemId }
  pendingCoverCallback: null,
  pendingLyricsCallback: null
};

const player = new PlayerEngine();
const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(msg, duration = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 МБ';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} ГБ` : `${mb.toFixed(1)} МБ`;
}

function pluralRu(n, one, few, many) {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 > 10 && mod100 < 20) return many;
  if (mod10 > 1 && mod10 < 5) return few;
  if (mod10 === 1) return one;
  return many;
}

// ---------- Initialization ----------

async function boot() {
  registerServiceWorker();
  requestPersistentStorage();
  bindUI();
  bindPlayerEvents();

  await reloadData();
  player.setWaveRefillProvider((neededCount) => {
    const seed = player.waveSeedTrackId ? player.tracksById.get(player.waveSeedTrackId) : null;
    const recentExclude = player.queue.slice(Math.max(0, player.currentIndex - 12));
    const lastId = player.queue[player.queue.length - 1];
    const lastTr = lastId ? player.tracksById.get(lastId) : player.currentTrack;
    return generateWaveBatch({
      tracks: state.tracks,
      playlists: state.playlists,
      config: player.waveConfig,
      excludeIds: recentExclude,
      lastArtist: lastTr?.artist || '',
      seedTrack: seed,
      sessionPenalties: player.waveSessionPenalties,
      count: neededCount
    });
  });
  await player.init(state.tracks);
  renderAll();
  updateStorageInfo();
  detectPCCompanion();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function detectPCCompanion() {
  if (location.hostname.endsWith('github.io')) return;
  try {
    const res = await fetch('./api/status', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.ok) {
        state.pcSyncAvailable = true;
        $('btn-pc-sync').classList.remove('hidden');
        $('btn-empty-pc').classList.remove('hidden');
      }
    }
  } catch {
    // Running standalone / static host without PC companion
  }
}

async function reloadData() {
  const [tracks, playlists] = await Promise.all([getAllTracks(), getAllPlaylists()]);
  state.tracks = tracks;
  state.playlists = playlists;
  player.setLibrary(tracks);
}

async function updateStorageInfo() {
  const info = await getStorageInfo();
  const totalTrackBytes = state.tracks.reduce((sum, t) => sum + (t.size || 0), 0);
  if (info && info.quota > 0) {
    $('storage-info').textContent = `В офлайн-хранилище: ${formatBytes(info.usage || totalTrackBytes)} (треки: ${formatBytes(totalTrackBytes)})`;
  } else {
    $('storage-info').textContent = `Сохранено локально: ${formatBytes(totalTrackBytes)}`;
  }
}

// ---------- Event Binding ----------

function bindUI() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // My Wave controls
  $('btn-wave-play').addEventListener('click', () => {
    if (player.waveActive) {
      player.togglePlay();
    } else {
      startMyWave();
    }
  });
  $('btn-wave-settings').addEventListener('click', openWaveSettingsModal);
  $('np-wave-badge').addEventListener('click', openWaveSettingsModal);
  $('np-like-btn').addEventListener('click', () => {
    if (player.currentTrack) toggleTrackLike(player.currentTrack);
  });
  $('np-dislike-btn').addEventListener('click', () => {
    if (player.currentTrack) dislikeTrack(player.currentTrack);
  });

  // Library controls
  $('btn-add-files').addEventListener('click', () => $('file-audio-input').click());
  $('btn-empty-add').addEventListener('click', () => $('file-audio-input').click());
  $('btn-pc-sync').addEventListener('click', openPCSyncModal);
  $('btn-empty-pc').addEventListener('click', openPCSyncModal);

  $('library-search').addEventListener('input', renderLibrary);
  $('library-sort').addEventListener('change', renderLibrary);

  $('btn-play-all').addEventListener('click', () => {
    const ids = getFilteredTracks().map((t) => t.id);
    if (ids.length > 0) player.playTrackFromList(ids[0], ids);
  });

  $('btn-shuffle-all').addEventListener('click', () => {
    const ids = getFilteredTracks().map((t) => t.id);
    if (ids.length === 0) return;
    if (!player.shuffle) player.toggleShuffle();
    const randomId = ids[Math.floor(Math.random() * ids.length)];
    player.playTrackFromList(randomId, ids);
  });

  // File inputs
  $('file-audio-input').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length > 0) await importAudioFiles(files);
  });

  $('file-single-audio-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !state.pendingLinkTarget) return;
    const target = state.pendingLinkTarget;
    state.pendingLinkTarget = null;
    const saved = await importAudioFiles([file], { silent: true });
    if (saved.length > 0) {
      await linkTrackToPlaylistItem(target.playlistId, target.itemId, saved[0].id);
      showToast(`Файл «${saved[0].title}» привязан к треку`);
    }
  });

  $('file-cover-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && state.pendingCoverCallback) {
      const dataUrl = await resizeImageBlobToDataUrl(file, 512);
      state.pendingCoverCallback(dataUrl);
    }
  });

  $('file-lyrics-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && state.pendingLyricsCallback) {
      const text = await file.text();
      state.pendingLyricsCallback(text);
    }
  });

  // Playlists
  $('btn-new-playlist').addEventListener('click', openNewPlaylistModal);
  $('btn-go-import').addEventListener('click', () => switchTab('import'));
  $('btn-back-playlists').addEventListener('click', () => {
    state.openPlaylistId = null;
    renderPlaylists();
  });
  $('btn-pl-rematch').addEventListener('click', () => runAutoRematch(true));
  $('btn-pl-more').addEventListener('click', () => {
    const pl = state.playlists.find((p) => p.id === state.openPlaylistId);
    if (pl) openPlaylistActionsSheet(pl);
  });
  $('btn-pl-play').addEventListener('click', () => playCurrentPlaylist(false));
  $('btn-pl-shuffle').addEventListener('click', () => playCurrentPlaylist(true));
  $('btn-pl-add-track').addEventListener('click', () => {
    const pl = state.playlists.find((p) => p.id === state.openPlaylistId);
    if (pl) openAddLibraryTrackToPlaylistModal(pl);
  });

  // Yandex Music Import tab
  $('btn-pick-import-file').addEventListener('click', () => $('file-import-input').click());
  $('file-import-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip') || lower.endsWith('.sonora') || file.type === 'application/zip') {
        await importSonoraZipBundle(file);
      } else {
        const text = await file.text();
        await runYandexImport(text, file.name);
      }
    } catch (err) {
      showToast(err.message || 'Ошибка чтения файла', 3600);
    }
  });

  $('btn-run-import').addEventListener('click', async () => {
    const text = $('import-textarea').value;
    try {
      await runYandexImport(text, '');
      $('import-textarea').value = '';
      $('import-pl-name').value = '';
    } catch (err) {
      showToast(err.message || 'Не удалось импортировать список');
    }
  });

  $('btn-demo-import').addEventListener('click', async () => {
    const demoCsv = [
      'Track name,Artist name,Album,Playlist',
      'Группа крови,Кино,Группа крови,Мне нравится (Яндекс Музыка)',
      'Звезда по имени Солнце,Кино,Звезда по имени Солнце,Мне нравится (Яндекс Музыка)',
      'Life,Zivert,Vinyl #1,Мне нравится (Яндекс Музыка)',
      'Комета,JONY,Список твоих мыслей,Мне нравится (Яндекс Музыка)',
      'Седая ночь,Ласковый май,Белые розы,Мне нравится (Яндекс Музыка)'
    ].join('\n');
    await runYandexImport(demoCsv, 'yandex-demo.csv');
  });

  $('btn-rematch-all').addEventListener('click', () => runAutoRematch(true));
  $('btn-export-backup').addEventListener('click', exportPlaylistsJSON);

  // Queue
  $('btn-clear-queue').addEventListener('click', () => {
    player.clearUpcomingQueue();
    showToast('Последующая очередь очищена');
  });

  // Mini Player
  $('mini-open-trigger').addEventListener('click', () => openNowPlaying(true));
  $('mini-play-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    player.togglePlay();
  });
  $('mini-next-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    player.next(false);
  });

  // Full-Screen Now Playing
  $('np-close').addEventListener('click', () => openNowPlaying(false));
  $('np-play').addEventListener('click', () => player.togglePlay());
  $('np-prev').addEventListener('click', () => player.prev());
  $('np-next').addEventListener('click', () => player.next(false));
  $('np-shuffle').addEventListener('click', () => player.toggleShuffle());
  $('np-repeat').addEventListener('click', () => player.cycleRepeat());
  $('np-lyrics-toggle').addEventListener('click', () => {
    state.lyricsMode = !state.lyricsMode;
    renderNowPlayingLyrics();
  });
  $('np-edit-btn').addEventListener('click', () => {
    if (player.currentTrack) openTrackEditorModal(player.currentTrack);
  });
  $('btn-add-lyrics-quick').addEventListener('click', () => {
    if (player.currentTrack) openTrackEditorModal(player.currentTrack, true);
  });
  $('np-sleep-btn').addEventListener('click', openSleepTimerSheet);

  const seekEl = $('np-seek');
  seekEl.addEventListener('input', () => {
    state.isSeeking = true;
    const dur = player.getDuration();
    const pos = (Number(seekEl.value) / 1000) * dur;
    $('np-time-cur').textContent = formatTime(pos);
    $('np-time-rem').textContent = `-${formatTime(Math.max(0, dur - pos))}`;
  });
  seekEl.addEventListener('change', () => {
    const dur = player.getDuration();
    const pos = (Number(seekEl.value) / 1000) * dur;
    player.seek(pos);
    state.isSeeking = false;
  });

  // Modal backdrop close
  $('modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('modal-overlay')) closeModal();
  });
}

function bindPlayerEvents() {
  player.addEventListener('state', () => {
    renderWaveCard();
    renderMiniPlayer();
    renderNowPlaying();
    renderLibrary();
    renderPlaylists();
    renderQueue();
  });

  player.addEventListener('track-completed', async (e) => {
    const tr = state.tracks.find((t) => t.id === e.detail.trackId);
    if (!tr) return;
    const updated = {
      ...tr,
      playCount: (tr.playCount || 0) + 1,
      lastPlayedAt: Date.now()
    };
    await updateTrackMeta(updated).catch(() => {});
    await reloadData();
  });

  player.addEventListener('track-skipped', async (e) => {
    const tr = state.tracks.find((t) => t.id === e.detail.trackId);
    if (!tr) return;
    const updated = {
      ...tr,
      skipCount: (tr.skipCount || 0) + 1,
      lastPlayedAt: Date.now()
    };
    await updateTrackMeta(updated).catch(() => {});
    await reloadData();
  });

  player.addEventListener('time', (e) => {
    const { currentTime, duration } = e.detail;
    const pct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
    $('mini-progress-fill').style.width = `${pct}%`;

    if (!state.isSeeking) {
      $('np-seek').value = duration > 0 ? Math.round((currentTime / duration) * 1000) : 0;
      $('np-time-cur').textContent = formatTime(currentTime);
      $('np-time-rem').textContent = `-${formatTime(Math.max(0, duration - currentTime))}`;
    }

    if (state.lyricsMode && state.parsedLyrics.isSynced) {
      highlightSyncedLyric(currentTime);
    }
  });

  player.addEventListener('error', (e) => {
    showToast(e.detail.message || 'Ошибка воспроизведения');
  });

  player.addEventListener('sleep-fired', () => {
    showToast('Таймер сна завершил воспроизведение');
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-view').forEach((v) => v.classList.toggle('active', v.id === `tab-${tab}`));
  if (tab === 'import') updateStorageInfo();
}

function renderAll() {
  renderWaveCard();
  renderLibrary();
  renderPlaylists();
  renderQueue();
  renderMiniPlayer();
  renderNowPlaying();
}

// ---------- My Wave ("Моя волна") ----------

function renderWaveCard() {
  const card = $('wave-card');
  const hasTracks = state.tracks.length > 0;
  card.classList.toggle('playing', player.waveActive && player.isPlaying);
  $('btn-wave-play').innerHTML = (player.waveActive && player.isPlaying) ? SVG_PAUSE : SVG_PLAY;

  const seed = player.waveSeedTrackId ? player.tracksById.get(player.waveSeedTrackId) : null;
  const label = getWaveSummaryLabel(player.waveConfig, seed);
  $('wave-card-title').textContent = player.waveActive ? 'Моя волна играет' : 'Моя волна';

  if (!hasTracks) {
    $('wave-card-sub').textContent = 'Добавь локальные треки, чтобы запустить поток';
  } else if (player.waveActive && player.currentTrack) {
    $('wave-card-sub').textContent = `${label} • ${player.currentTrack.artist} — ${player.currentTrack.title}`;
  } else {
    const likedCount = state.tracks.filter((t) => t.liked).length;
    const hint = likedCount > 0 ? `лайков: ${likedCount}` : 'подстраивается под тебя';
    $('wave-card-sub').textContent = `${label} • ${hint}`;
  }
}

async function startMyWave(seedTrack = null) {
  const usable = state.tracks.filter((t) => !t.disliked);
  if (usable.length === 0) {
    showToast(state.tracks.length === 0 ? 'Сначала добавь треки в Медиатеку' : 'Все треки скрыты дизлайком — сбрось их в настройках Волны');
    return;
  }

  const batch = generateWaveBatch({
    tracks: state.tracks,
    playlists: state.playlists,
    config: player.waveConfig,
    excludeIds: seedTrack ? [seedTrack.id] : [],
    lastArtist: seedTrack?.artist || '',
    seedTrack,
    count: 12
  });

  const initialQueue = seedTrack ? [seedTrack.id, ...batch] : batch;
  if (initialQueue.length === 0) return;

  await player.startWave(initialQueue, { seedTrackId: seedTrack?.id || null });
  const label = getWaveSummaryLabel(player.waveConfig, seedTrack);
  showToast(`Моя волна: ${label}`);
}

async function toggleTrackLike(track) {
  const nextLiked = !track.liked;
  const updated = {
    ...track,
    liked: nextLiked,
    disliked: nextLiked ? false : Boolean(track.disliked)
  };
  await updateTrackMeta(updated);
  await reloadData();
  renderAll();
  showToast(nextLiked ? '❤️ Добавлено в любимое (учту в Волне)' : 'Лайк убран');
}

async function dislikeTrack(track) {
  const nextDisliked = !track.disliked;
  const updated = {
    ...track,
    disliked: nextDisliked,
    liked: nextDisliked ? false : Boolean(track.liked)
  };
  await updateTrackMeta(updated);
  player.recordSessionArtistPenalty(track.artist);
  await reloadData();
  renderAll();
  if (nextDisliked) {
    showToast('👎 Скрыто из Моей волны');
    if (player.currentTrack?.id === track.id && player.queue.length > 1) {
      player.next(false);
    }
  } else {
    showToast('Трек снова доступен в Моей волне');
  }
}

function openWaveSettingsModal() {
  let draftMode = player.waveConfig.mode || 'taste';
  let draftMood = player.waveConfig.mood || 'any';
  const dislikedCount = state.tracks.filter((t) => t.disliked).length;

  const renderContent = () => {
    openModal(`
      <h3 class="modal-title">Настройка Моей волны</h3>
      <label class="field-label">Характер подборки</label>
      <div class="wave-mode-grid">
        ${WAVE_MODES.map((m) => `
          <button type="button" class="wave-mode-card ${draftMode === m.id ? 'selected' : ''}" data-mode="${m.id}">
            <strong>${esc(m.label)}</strong>
            <span>${esc(m.desc)}</span>
          </button>
        `).join('')}
      </div>
      <label class="field-label">Настроение</label>
      <div class="chip-group">
        ${WAVE_MOODS.map((m) => `
          <button type="button" class="wave-chip ${draftMood === m.id ? 'selected' : ''}" data-mood="${m.id}">${esc(m.label)}</button>
        `).join('')}
      </div>
      ${dislikedCount > 0 ? `<button id="wave-reset-dislikes" class="sheet-btn danger" style="margin-bottom:10px;" type="button">Вернуть скрытые треки (${dislikedCount})</button>` : ''}
      <div class="form-actions row">
        <button id="wave-cfg-cancel" class="pill-btn secondary" type="button">Отмена</button>
        <button id="wave-cfg-apply" class="pill-btn primary" type="button">Запустить волну</button>
      </div>
    `);

    document.querySelectorAll('.wave-mode-card').forEach((btn) => {
      btn.onclick = () => {
        draftMode = btn.dataset.mode;
        renderContent();
      };
    });
    document.querySelectorAll('.wave-chip').forEach((btn) => {
      btn.onclick = () => {
        draftMood = btn.dataset.mood;
        renderContent();
      };
    });
    if ($('wave-reset-dislikes')) {
      $('wave-reset-dislikes').onclick = async () => {
        for (const t of state.tracks.filter((x) => x.disliked)) {
          await updateTrackMeta({ ...t, disliked: false });
        }
        await reloadData();
        closeModal();
        showToast('Скрытые треки возвращены в Мою волну');
      };
    }
    $('wave-cfg-cancel').onclick = closeModal;
    $('wave-cfg-apply').onclick = async () => {
      player.setWaveConfig({ mode: draftMode, mood: draftMood });
      closeModal();
      await startMyWave(null);
    };
  };

  renderContent();
}

// ---------- Audio File Import ----------

async function importAudioFiles(files, { silent = false } = {}) {
  const savedTracks = [];
  if (!silent) showToast(`Обработка ${files.length} файл(ов)...`, 4000);

  for (const file of files) {
    try {
      const tags = await parseAudioFile(file);
      const trackMeta = {
        id: generateId('trk'),
        title: tags.title,
        artist: tags.artist,
        album: tags.album,
        lyrics: tags.lyrics,
        coverDataUrl: tags.coverDataUrl,
        duration: tags.duration,
        fileName: file.name,
        mimeType: file.type || 'audio/mpeg',
        size: file.size || 0,
        createdAt: Date.now()
      };
      await saveTrack(trackMeta, file);
      savedTracks.push(trackMeta);
    } catch (err) {
      console.error('Import track failed:', file.name, err);
    }
  }

  await reloadData();
  const matched = await runAutoRematch(false);
  renderAll();
  updateStorageInfo();

  if (!silent) {
    const suffix = matched > 0 ? ` • Связано в плейлистах: ${matched}` : '';
    showToast(`Добавлено: ${savedTracks.length} ${pluralRu(savedTracks.length, 'трек', 'трека', 'треков')}${suffix}`, 3200);
  }
  return savedTracks;
}

// ---------- Library Rendering ----------

function getFilteredTracks() {
  const q = ($('library-search').value || '').trim().toLowerCase();
  const sort = $('library-sort').value;
  let list = state.tracks;

  if (q) {
    list = list.filter((t) =>
      (t.title || '').toLowerCase().includes(q) ||
      (t.artist || '').toLowerCase().includes(q) ||
      (t.album || '').toLowerCase().includes(q)
    );
  }

  const copy = [...list];
  if (sort === 'title') {
    copy.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ru'));
  } else if (sort === 'artist') {
    copy.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'ru'));
  } else {
    copy.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  return copy;
}

function renderLibrary() {
  const count = state.tracks.length;
  $('library-subtitle').textContent = `${count} ${pluralRu(count, 'трек', 'трека', 'треков')} • офлайн`;
  $('library-empty').classList.toggle('hidden', count > 0);
  $('library-quick-bar').classList.toggle('hidden', count === 0);

  const listEl = $('library-list');
  if (count === 0) {
    listEl.innerHTML = '';
    return;
  }

  const filtered = getFilteredTracks();
  const filteredIds = filtered.map((t) => t.id);

  listEl.innerHTML = filtered.map((t) => {
    const isCurrent = player.currentTrack?.id === t.id;
    const coverHtml = t.coverDataUrl ? `<img src="${t.coverDataUrl}" alt="" loading="lazy" />` : '♫';
    const eqHtml = isCurrent ? `<div class="eq-badge ${player.isPlaying ? '' : 'paused'}"><span></span><span></span><span></span></div>` : '';
    return `
      <div class="track-row ${isCurrent ? 'playing' : ''}" data-track-id="${esc(t.id)}">
        <div class="track-cover">${coverHtml}${eqHtml}</div>
        <div class="track-info">
          <div class="track-title">${esc(t.title)}</div>
          <div class="track-sub">${esc(t.artist)}${t.album ? ' • ' + esc(t.album) : ''}</div>
        </div>
        <div class="track-right">
          ${t.liked ? '<span class="track-like-dot" title="В любимом">♥</span>' : ''}
          <span class="track-dur">${t.duration ? formatTime(t.duration) : ''}</span>
          <button class="icon-btn track-more-btn" type="button" data-more-id="${esc(t.id)}" aria-label="Меню трека">${SVG_MORE}</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.track-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.track-more-btn')) return;
      player.playTrackFromList(row.dataset.trackId, filteredIds);
    });
  });

  listEl.querySelectorAll('.track-more-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = state.tracks.find((t) => t.id === btn.dataset.moreId);
      if (track) openTrackActionSheet(track);
    });
  });
}

// ---------- Playlists Rendering & Yandex Import ----------

async function enrichMatchedTrack(track, item) {
  let dirty = false;
  const next = { ...track };
  if (item.liked && !next.liked) {
    next.liked = true;
    next.disliked = false;
    dirty = true;
  }
  if (item.mood && item.mood !== 'any' && (!next.mood || next.mood === 'any')) {
    next.mood = item.mood;
    dirty = true;
  }
  if (item.genre && !next.genre) {
    next.genre = item.genre;
    dirty = true;
  }
  if (dirty) {
    await updateTrackMeta(next);
  }
}

async function importSonoraZipBundle(zipFile) {
  openModal(`
    <h3 class="modal-title">Импорт пакета Sonora</h3>
    <p id="zip-progress-text" class="small-text muted-text">Читаю оглавление архива ${esc(zipFile.name)}...</p>
  `);
  const setZipStatus = (msg) => {
    const el = $('zip-progress-text');
    if (el) el.textContent = msg;
  };

  try {
    const entries = await parseZipBundle(zipFile);
    if (entries.length === 0) {
      throw new Error('Архив пуст.');
    }

    // 1. Look for sonora-export.json (or any playlist JSON/CSV)
    const manifestEntry = entries.find((e) => e.name.toLowerCase().endsWith('sonora-export.json'))
      || entries.find((e) => e.name.toLowerCase().endsWith('.json'));
    const csvEntry = entries.find((e) => e.name.toLowerCase().endsWith('.csv'));

    let manifest = null;
    if (manifestEntry) {
      try {
        manifest = JSON.parse(await manifestEntry.getText());
      } catch {
        manifest = null;
      }
    }

    const catalogByPath = new Map();
    if (manifest && Array.isArray(manifest.audioCatalog)) {
      for (const rec of manifest.audioCatalog) {
        if (rec?.bundlePath) catalogByPath.set(rec.bundlePath, rec);
      }
    }

    // Build deduplication index of already-imported tracks
    const existingByFileKey = new Map();
    const existingByTitleArtist = new Map();
    for (const t of state.tracks) {
      if (t.fileName) existingByFileKey.set(`${t.fileName.toLowerCase()}::${t.size || 0}`, t);
      const taKey = `${normalizeText(t.artist)}::${normalizeText(t.title)}`;
      if (taKey !== '::') existingByTitleArtist.set(taKey, t);
    }

    // 2. Extract and save audio entries one-by-one (low RAM on iOS)
    const audioEntries = entries.filter((e) => e.isAudio);
    const trackIdByBundlePath = new Map();
    let addedAudio = 0;
    let reusedAudio = 0;

    for (let i = 0; i < audioEntries.length; i++) {
      const entry = audioEntries[i];
      const cat = catalogByPath.get(entry.name) || null;
      const fileName = cat?.fileName || entry.name.split('/').pop() || `track_${i + 1}.mp3`;
      setZipStatus(`Распаковка аудио (${i + 1} / ${audioEntries.length}): ${fileName}`);

      // Check existing duplicate first
      const fileKey = `${fileName.toLowerCase()}::${entry.uncompSize || 0}`;
      const taKey = cat ? `${normalizeText(cat.artist)}::${normalizeText(cat.title)}` : '';
      const existing = existingByFileKey.get(fileKey) || (taKey && taKey !== '::' ? existingByTitleArtist.get(taKey) : null);

      if (existing) {
        trackIdByBundlePath.set(entry.name, existing.id);
        reusedAudio++;
        if (cat) await enrichMatchedTrack(existing, cat);
        continue;
      }

      try {
        const blob = await entry.getBlob(cat?.mimeType || '');
        const fileObj = new File([blob], fileName, { type: blob.type || cat?.mimeType || 'audio/mpeg' });
        const tags = await parseAudioFile(fileObj);

        const cleanTitle = (tags.title && tags.title !== fileName.replace(/\.[^/.]+$/, ''))
          ? tags.title
          : (cat?.title || tags.title || fileName);
        const cleanArtist = (tags.artist && tags.artist !== 'Неизвестный исполнитель')
          ? tags.artist
          : (cat?.artist || tags.artist || 'Неизвестный исполнитель');
        const cleanAlbum = tags.album || cat?.album || '';

        const trackMeta = {
          id: generateId('trk'),
          title: cleanTitle,
          artist: cleanArtist,
          album: cleanAlbum,
          lyrics: tags.lyrics || '',
          coverDataUrl: tags.coverDataUrl || '',
          duration: tags.duration || cat?.durationSec || 0,
          genre: cat?.genre || '',
          mood: cat?.mood && cat.mood !== 'any' ? cat.mood : 'any',
          liked: Boolean(cat?.liked),
          disliked: false,
          fileName,
          mimeType: fileObj.type || 'audio/mpeg',
          size: blob.size || entry.uncompSize || 0,
          createdAt: Date.now() + i
        };

        await saveTrack(trackMeta, blob);
        trackIdByBundlePath.set(entry.name, trackMeta.id);
        existingByFileKey.set(`${fileName.toLowerCase()}::${trackMeta.size}`, trackMeta);
        existingByTitleArtist.set(`${normalizeText(trackMeta.artist)}::${normalizeText(trackMeta.title)}`, trackMeta);
        addedAudio++;
      } catch (err) {
        console.error('Bundle audio import failed:', entry.name, err);
      }
    }

    await reloadData();

    // 3. Import playlists from manifest JSON (or fallback CSV)
    let importedPlaylists = [];
    if (manifest) {
      setZipStatus('Импортирую плейлисты и связываю треки...');
      importedPlaylists = parseImportInput(JSON.stringify(manifest), manifestEntry.name, '');
    } else if (csvEntry) {
      setZipStatus('Импортирую плейлисты из CSV...');
      importedPlaylists = parseImportInput(await csvEntry.getText(), csvEntry.name, '');
    }

    let totalItems = 0;
    let totalMatched = 0;

    for (const pl of importedPlaylists) {
      const enrichedItems = [];
      for (const item of pl.items) {
        totalItems++;
        let matchedId = item.bundlePath ? (trackIdByBundlePath.get(item.bundlePath) || null) : null;
        if (!matchedId) {
          const hit = findBestLocalMatch(item, state.tracks);
          if (hit) {
            matchedId = hit.track.id;
            await enrichMatchedTrack(hit.track, item);
          }
        }
        if (matchedId) totalMatched++;
        enrichedItems.push({ ...item, trackId: matchedId });
      }
      pl.items = enrichedItems;

      // Update existing playlist with same name + source instead of creating duplicates
      const samePl = state.playlists.find((p) => p.name === pl.name && p.source === pl.source);
      if (samePl) {
        pl.id = samePl.id;
        pl.createdAt = samePl.createdAt;
      }
      await savePlaylist(pl);
    }

    await reloadData();
    await runAutoRematch(false);
    renderAll();
    updateStorageInfo();
    closeModal();

    if (importedPlaylists.length > 0) {
      state.openPlaylistId = importedPlaylists.length === 1 ? importedPlaylists[0].id : null;
      renderPlaylists();
      switchTab('playlists');
    } else {
      switchTab('library');
    }

    const parts = [];
    if (addedAudio > 0) parts.push(`треков: +${addedAudio}`);
    if (reusedAudio > 0) parts.push(`уже в медиатеке: ${reusedAudio}`);
    if (importedPlaylists.length > 0) parts.push(`плейлистов: ${importedPlaylists.length} (связано ${totalMatched}/${totalItems})`);
    showToast(`Пакет импортирован • ${parts.join(' • ') || 'готово'}`, 4500);
  } catch (err) {
    closeModal();
    throw err;
  }
}

async function runYandexImport(rawText, fileName) {
  const customName = $('import-pl-name').value || '';
  const imported = parseImportInput(rawText, fileName, customName);
  let totalItems = 0;
  let totalMatched = 0;

  for (const pl of imported) {
    const mappedItems = [];
    for (const item of pl.items) {
      totalItems++;
      const hit = findBestLocalMatch(item, state.tracks);
      if (hit) {
        totalMatched++;
        await enrichMatchedTrack(hit.track, item);
        mappedItems.push({ ...item, trackId: hit.track.id });
      } else {
        mappedItems.push(item);
      }
    }
    pl.items = mappedItems;
    await savePlaylist(pl);
  }

  await reloadData();
  state.openPlaylistId = imported.length === 1 ? imported[0].id : null;
  renderAll();
  switchTab('playlists');
  showToast(`Импортировано: ${imported.length} плейлист(ов), ${totalItems} треков (найдено файлов: ${totalMatched})`, 3600);
}

async function runAutoRematch(showFeedback = false) {
  const { updatedPlaylists, newlyMatchedCount } = rematchAllPlaylists(state.playlists, state.tracks);
  for (const pl of updatedPlaylists) {
    await savePlaylist(pl);
  }
  if (updatedPlaylists.length > 0) {
    await reloadData();
    renderPlaylists();
  }
  if (showFeedback) {
    showToast(
      newlyMatchedCount > 0
        ? `Автопоиск: привязано ${newlyMatchedCount} ${pluralRu(newlyMatchedCount, 'трек', 'трека', 'треков')}`
        : 'Новых совпадений с локальными файлами не найдено'
    );
  }
  return newlyMatchedCount;
}

function getPlaylistCover(pl) {
  for (const item of pl.items) {
    if (item.trackId) {
      const tr = player.tracksById.get(item.trackId);
      if (tr?.coverDataUrl) return tr.coverDataUrl;
    }
  }
  return '';
}

function renderPlaylists() {
  const count = state.playlists.length;
  $('playlists-subtitle').textContent = `${count} ${pluralRu(count, 'плейлист', 'плейлиста', 'плейлистов')}`;

  const activePl = state.openPlaylistId
    ? state.playlists.find((p) => p.id === state.openPlaylistId)
    : null;

  $('playlists-overview').classList.toggle('hidden', Boolean(activePl));
  $('playlist-detail').classList.toggle('hidden', !activePl);

  if (activePl) {
    renderPlaylistDetail(activePl);
    return;
  }

  $('playlists-empty').classList.toggle('hidden', count > 0);
  const grid = $('playlists-grid');
  if (count === 0) {
    grid.innerHTML = '';
    return;
  }

  grid.innerHTML = state.playlists.map((pl) => {
    const total = pl.items.length;
    const matched = pl.items.filter((i) => i.trackId && player.tracksById.has(i.trackId)).length;
    const cover = getPlaylistCover(pl);
    const isYandex = pl.source === 'yandex';
    return `
      <div class="playlist-card" data-pl-id="${esc(pl.id)}">
        <div class="playlist-thumb ${isYandex && !cover ? 'yandex-grad' : ''}">
          ${cover ? `<img src="${cover}" alt="" loading="lazy" />` : (isYandex ? 'Я' : '♫')}
        </div>
        <div class="playlist-card-body">
          <div class="playlist-card-title">${esc(pl.name)}</div>
          <div class="playlist-card-meta">
            ${isYandex ? '<span class="badge yandex">Яндекс Музыка</span>' : ''}
            <span class="badge ${matched === total && total > 0 ? 'ok' : ''}">${matched} / ${total} файлов</span>
          </div>
        </div>
        <svg viewBox="0 0 24 24" class="ico muted"><path d="M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.playlist-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.openPlaylistId = card.dataset.plId;
      renderPlaylists();
    });
  });
}

function renderPlaylistDetail(pl) {
  const total = pl.items.length;
  const matched = pl.items.filter((i) => i.trackId && player.tracksById.has(i.trackId)).length;
  const cover = getPlaylistCover(pl);

  $('pl-detail-title').textContent = pl.name;
  $('pl-detail-badge').classList.toggle('hidden', pl.source !== 'yandex');
  $('pl-detail-stats').textContent = `${total} ${pluralRu(total, 'трек', 'трека', 'треков')} • доступно офлайн: ${matched}`;
  $('pl-detail-cover').innerHTML = cover ? `<img src="${cover}" alt="" />` : (pl.source === 'yandex' ? 'Я' : '♫');

  const playableIds = pl.items
    .map((i) => i.trackId)
    .filter((id) => id && player.tracksById.has(id));

  const container = $('pl-detail-tracks');
  if (total === 0) {
    container.innerHTML = `<div class="empty-state"><p>В плейлисте пока нет треков. Нажми «+ Трек» выше.</p></div>`;
    return;
  }

  container.innerHTML = pl.items.map((item) => {
    const track = item.trackId ? player.tracksById.get(item.trackId) : null;
    const isCurrent = track && player.currentTrack?.id === track.id;
    const coverHtml = track?.coverDataUrl ? `<img src="${track.coverDataUrl}" alt="" loading="lazy" />` : (track ? '♫' : '○');
    const eqHtml = isCurrent ? `<div class="eq-badge ${player.isPlaying ? '' : 'paused'}"><span></span><span></span><span></span></div>` : '';

    return `
      <div class="track-row ${isCurrent ? 'playing' : ''} ${track ? '' : 'unmatched'}" data-item-id="${esc(item.id)}" data-track-id="${esc(track?.id || '')}">
        <div class="track-cover">${coverHtml}${eqHtml}</div>
        <div class="track-info">
          <div class="track-title">${esc(track ? track.title : item.title)}</div>
          <div class="track-sub">${esc(track ? track.artist : item.artist)}${track ? '' : ' • Нет файла'}</div>
        </div>
        <div class="track-right">
          ${track
            ? `<span class="track-dur">${track.duration ? formatTime(track.duration) : ''}</span>
               <button class="icon-btn pl-item-more" type="button" data-item-id="${esc(item.id)}" aria-label="Меню">${SVG_MORE}</button>`
            : `<button class="link-pill pl-link-btn" type="button" data-item-id="${esc(item.id)}">Привязать</button>`
          }
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.track-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const trackId = row.dataset.trackId;
      if (trackId) {
        player.playTrackFromList(trackId, playableIds);
      } else {
        openLinkTrackModal(pl, row.dataset.itemId);
      }
    });
  });

  container.querySelectorAll('.pl-link-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openLinkTrackModal(pl, btn.dataset.itemId);
    });
  });

  container.querySelectorAll('.pl-item-more').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = pl.items.find((i) => i.id === btn.dataset.itemId);
      const track = item?.trackId ? player.tracksById.get(item.trackId) : null;
      if (track) openTrackActionSheet(track, { playlist: pl, itemId: item.id });
    });
  });
}

function playCurrentPlaylist(shuffled) {
  const pl = state.playlists.find((p) => p.id === state.openPlaylistId);
  if (!pl) return;
  const playableIds = pl.items.map((i) => i.trackId).filter((id) => id && player.tracksById.has(id));
  if (playableIds.length === 0) {
    showToast('Привяжи локальные аудиофайлы к трекам этого плейлиста');
    return;
  }
  if (shuffled && !player.shuffle) player.toggleShuffle();
  if (!shuffled && player.shuffle) player.toggleShuffle();
  const startId = shuffled ? playableIds[Math.floor(Math.random() * playableIds.length)] : playableIds[0];
  player.playTrackFromList(startId, playableIds);
}

async function linkTrackToPlaylistItem(playlistId, itemId, trackId) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl) return;
  pl.items = pl.items.map((item) => (item.id === itemId ? { ...item, trackId } : item));
  pl.updatedAt = Date.now();
  await savePlaylist(pl);
  await reloadData();
  renderPlaylists();
}

// ---------- Queue Rendering ----------

function renderQueue() {
  const hasQueue = player.queue.length > 0 && player.currentTrack;
  $('queue-empty').classList.toggle('hidden', Boolean(hasQueue));
  $('queue-now-section').classList.toggle('hidden', !hasQueue);

  const upcomingCount = hasQueue ? Math.max(0, player.queue.length - player.currentIndex - 1) : 0;
  $('queue-subtitle').textContent = hasQueue
    ? `${player.queue.length} в списке • далее: ${upcomingCount}`
    : 'Пусто';

  if (!hasQueue) {
    $('queue-now-card').innerHTML = '';
    $('queue-next-section').classList.add('hidden');
    $('queue-next-list').innerHTML = '';
    return;
  }

  const cur = player.currentTrack;
  $('queue-now-card').innerHTML = `
    <div class="track-row playing">
      <div class="track-cover">
        ${cur.coverDataUrl ? `<img src="${cur.coverDataUrl}" alt="" />` : '♫'}
        <div class="eq-badge ${player.isPlaying ? '' : 'paused'}"><span></span><span></span><span></span></div>
      </div>
      <div class="track-info">
        <div class="track-title">${esc(cur.title)}</div>
        <div class="track-sub">${esc(cur.artist)}</div>
      </div>
      <span class="track-dur">${cur.duration ? formatTime(cur.duration) : ''}</span>
    </div>
  `;

  $('queue-next-section').classList.toggle('hidden', upcomingCount === 0);
  const nextList = $('queue-next-list');
  if (upcomingCount === 0) {
    nextList.innerHTML = '';
    return;
  }

  const rows = [];
  for (let i = player.currentIndex + 1; i < player.queue.length; i++) {
    const tr = player.tracksById.get(player.queue[i]);
    if (!tr) continue;
    rows.push(`
      <div class="track-row" data-q-idx="${i}">
        <div class="track-cover">${tr.coverDataUrl ? `<img src="${tr.coverDataUrl}" alt="" loading="lazy" />` : '♫'}</div>
        <div class="track-info">
          <div class="track-title">${esc(tr.title)}</div>
          <div class="track-sub">${esc(tr.artist)}</div>
        </div>
        <div class="track-right">
          ${i > player.currentIndex + 1 ? `<button class="icon-btn q-up" data-idx="${i}" type="button" title="Выше">↑</button>` : ''}
          <button class="icon-btn q-del" data-idx="${i}" type="button" title="Убрать">✕</button>
        </div>
      </div>
    `);
  }
  nextList.innerHTML = rows.join('');

  nextList.querySelectorAll('.track-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const idx = Number(row.dataset.qIdx);
      player._loadAndPlayIndex(idx, true);
    });
  });

  nextList.querySelectorAll('.q-up').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.idx);
      player.moveQueueItem(idx, idx - 1);
    });
  });

  nextList.querySelectorAll('.q-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      player.removeFromQueue(Number(btn.dataset.idx));
    });
  });
}

// ---------- Mini Player & Full-Screen Now Playing ----------

function renderMiniPlayer() {
  const tr = player.currentTrack;
  $('mini-player').classList.toggle('hidden', !tr);
  if (!tr) return;

  $('mini-title').textContent = tr.title || 'Без названия';
  $('mini-artist').textContent = tr.artist || 'Неизвестный исполнитель';
  $('mini-cover').innerHTML = tr.coverDataUrl ? `<img src="${tr.coverDataUrl}" alt="" />` : '♫';
  $('mini-play-btn').innerHTML = player.isPlaying ? SVG_PAUSE : SVG_PLAY;
}

function openNowPlaying(open) {
  const el = $('now-playing');
  el.classList.toggle('open', open);
  el.setAttribute('aria-hidden', String(!open));
  if (open) renderNowPlaying();
}

function renderNowPlaying() {
  const tr = player.currentTrack;
  if (!tr) {
    openNowPlaying(false);
    return;
  }

  $('np-title').textContent = tr.title || 'Без названия';
  $('np-artist').textContent = tr.artist + (tr.album ? ` — ${tr.album}` : '');
  $('np-cover').innerHTML = tr.coverDataUrl ? `<img src="${tr.coverDataUrl}" alt="" />` : '♫';
  $('np-cover').classList.toggle('playing', player.isPlaying);

  $('np-backdrop').style.backgroundImage = tr.coverDataUrl
    ? `url("${tr.coverDataUrl}")`
    : 'radial-gradient(circle at 30% 25%, #fa2d48, #1a1830 70%)';

  $('np-play').innerHTML = player.isPlaying ? SVG_PAUSE : SVG_PLAY;
  $('np-shuffle').classList.toggle('active', player.shuffle);
  $('np-repeat').innerHTML = player.repeat === 'one' ? SVG_REPEAT_ONE : SVG_REPEAT_OFF;
  $('np-repeat').classList.toggle('active', player.repeat !== 'off');

  $('np-like-btn').classList.toggle('liked', Boolean(tr.liked));
  $('np-dislike-btn').classList.toggle('disliked', Boolean(tr.disliked));

  const waveBadge = $('np-wave-badge');
  if (player.waveActive) {
    const seed = player.waveSeedTrackId ? player.tracksById.get(player.waveSeedTrackId) : null;
    waveBadge.textContent = `Моя волна • ${getWaveSummaryLabel(player.waveConfig, seed)}`;
    waveBadge.classList.remove('hidden');
  } else {
    waveBadge.classList.add('hidden');
  }

  const sleepBadge = $('np-sleep-badge');
  if (player.sleepEndsAt && player.sleepEndsAt > Date.now()) {
    const mins = Math.max(1, Math.ceil((player.sleepEndsAt - Date.now()) / 60000));
    sleepBadge.textContent = `Сон через ${mins} мин`;
    sleepBadge.classList.remove('hidden');
  } else {
    sleepBadge.classList.add('hidden');
  }

  state.parsedLyrics = parseLyrics(tr.lyrics || '');
  state.activeLyricIndex = -1;
  renderNowPlayingLyrics();
}

function renderNowPlayingLyrics() {
  $('np-lyrics-toggle').classList.toggle('active', state.lyricsMode);
  $('np-art-pane').classList.toggle('hidden', state.lyricsMode);
  $('np-lyrics-pane').classList.toggle('hidden', !state.lyricsMode);

  if (!state.lyricsMode) return;

  const { isSynced, lines } = state.parsedLyrics;
  const scroll = $('np-lyrics-scroll');
  const empty = $('np-lyrics-empty');

  if (lines.length === 0) {
    scroll.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');
  scroll.innerHTML = lines.map((l, idx) => `
    <div class="lyric-line ${isSynced ? '' : 'plain'}" data-l-idx="${idx}" ${isSynced ? `data-time="${l.time}"` : ''}>
      ${esc(l.text || ' ')}
    </div>
  `).join('');

  if (isSynced) {
    scroll.querySelectorAll('.lyric-line').forEach((el) => {
      el.addEventListener('click', () => {
        const t = Number(el.dataset.time);
        if (Number.isFinite(t)) player.seek(t);
      });
    });
    highlightSyncedLyric(player.audio.currentTime || 0);
  }
}

function highlightSyncedLyric(currentTime) {
  const { lines } = state.parsedLyrics;
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= currentTime + 0.15) active = i;
    else break;
  }
  if (active === state.activeLyricIndex) return;
  state.activeLyricIndex = active;

  const scroll = $('np-lyrics-scroll');
  scroll.querySelectorAll('.lyric-line').forEach((el, idx) => {
    const isAct = idx === active;
    el.classList.toggle('active', isAct);
    if (isAct) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
}

// ---------- Modals & Action Sheets ----------

function openModal(html) {
  $('modal-sheet').innerHTML = html;
  $('modal-overlay').classList.remove('hidden');
}

function closeModal() {
  $('modal-overlay').classList.add('hidden');
  $('modal-sheet').innerHTML = '';
  state.pendingCoverCallback = null;
  state.pendingLyricsCallback = null;
}

function openTrackActionSheet(track, playlistContext = null) {
  openModal(`
    <h3 class="modal-title">${esc(track.title)}</h3>
    <p class="small-text muted-text" style="margin-bottom: 14px;">${esc(track.artist)}</p>
    <div class="sheet-actions">
      <button class="sheet-btn" id="act-wave-seed" type="button" style="background: linear-gradient(135deg, rgba(255,204,0,0.2), rgba(250,45,72,0.25));">Запустить Мою волну по треку</button>
      <button class="sheet-btn" id="act-like" type="button">${track.liked ? 'Убрать из любимого (♥)' : 'Нравится (учесть в Волне ♥)'}</button>
      <button class="sheet-btn" id="act-play-next" type="button">Играть следующим</button>
      <button class="sheet-btn" id="act-add-queue" type="button">Добавить в конец очереди</button>
      <button class="sheet-btn" id="act-add-pl" type="button">Добавить в плейлист</button>
      <button class="sheet-btn" id="act-edit" type="button">Обложка, теги, настроение и текст</button>
      ${playlistContext ? '<button class="sheet-btn danger" id="act-rm-pl" type="button">Убрать из этого плейлиста</button>' : ''}
      <button class="sheet-btn danger" id="act-delete" type="button">Удалить файл из медиатеки</button>
      <button class="sheet-btn" id="act-cancel" type="button">Отмена</button>
    </div>
  `);

  $('act-wave-seed').onclick = async () => {
    closeModal();
    await startMyWave(track);
  };
  $('act-like').onclick = async () => {
    closeModal();
    await toggleTrackLike(track);
  };
  $('act-play-next').onclick = () => {
    player.playNextInQueue(track.id);
    closeModal();
    showToast('Поставлен следующим в очередь');
  };
  $('act-add-queue').onclick = () => {
    player.addToQueue(track.id);
    closeModal();
    showToast('Добавлен в очередь');
  };
  $('act-add-pl').onclick = () => openChoosePlaylistForTrackModal(track);
  $('act-edit').onclick = () => openTrackEditorModal(track);
  if (playlistContext) {
    $('act-rm-pl').onclick = async () => {
      const pl = playlistContext.playlist;
      pl.items = pl.items.filter((i) => i.id !== playlistContext.itemId);
      pl.updatedAt = Date.now();
      await savePlaylist(pl);
      await reloadData();
      renderPlaylists();
      closeModal();
      showToast('Убрано из плейлиста');
    };
  }
  $('act-delete').onclick = async () => {
    await deleteTrack(track.id);
    await reloadData();
    await runAutoRematch(false);
    renderAll();
    updateStorageInfo();
    closeModal();
    showToast('Трек удалён');
  };
  $('act-cancel').onclick = closeModal;
}

function openTrackEditorModal(track, focusLyrics = false) {
  let draftCover = track.coverDataUrl || '';

  openModal(`
    <h3 class="modal-title">Обложка, теги и текст</h3>
    <div class="cover-edit-row">
      <div id="edit-cover-preview" class="cover-preview">${draftCover ? `<img src="${draftCover}" alt="" />` : '♫'}</div>
      <div style="display:flex; flex-direction:column; gap:6px; flex:1;">
        <button id="edit-pick-cover" class="pill-btn secondary" type="button">Выбрать обложку</button>
        ${draftCover ? '<button id="edit-clear-cover" class="pill-btn danger" type="button">Удалить обложку</button>' : ''}
      </div>
    </div>
    <label class="field-label">Название</label>
    <input id="edit-title" class="text-input" value="${esc(track.title)}" />
    <label class="field-label">Исполнитель</label>
    <input id="edit-artist" class="text-input" value="${esc(track.artist)}" />
    <label class="field-label">Альбом</label>
    <input id="edit-album" class="text-input" value="${esc(track.album || '')}" />
    <label class="field-label">Настроение (для Моей волны)</label>
    <select id="edit-mood" class="text-input">
      <option value="any" ${(!track.mood || track.mood === 'any') ? 'selected' : ''}>Автоопределение</option>
      <option value="energetic" ${track.mood === 'energetic' ? 'selected' : ''}>Бодрое</option>
      <option value="chill" ${track.mood === 'chill' ? 'selected' : ''}>Спокойное</option>
      <option value="sad" ${track.mood === 'sad' ? 'selected' : ''}>Грустное</option>
      <option value="drive" ${track.mood === 'drive' ? 'selected' : ''}>В дорогу</option>
    </select>
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
      <label class="field-label" style="margin:0;">Текст песни (обычный или .LRC)</label>
      <button id="edit-load-lrc" class="link-pill" type="button">Загрузить .LRC / .TXT</button>
    </div>
    <textarea id="edit-lyrics" class="text-area" rows="5" placeholder="[00:12.00] Первая строка...">${esc(track.lyrics || '')}</textarea>
    <div class="form-actions row">
      <button id="edit-cancel" class="pill-btn secondary" type="button">Отмена</button>
      <button id="edit-save" class="pill-btn primary" type="button">Сохранить</button>
    </div>
  `);

  state.pendingCoverCallback = (dataUrl) => {
    draftCover = dataUrl;
    const prev = $('edit-cover-preview');
    if (prev) prev.innerHTML = draftCover ? `<img src="${draftCover}" alt="" />` : '♫';
  };
  state.pendingLyricsCallback = (text) => {
    const ta = $('edit-lyrics');
    if (ta) ta.value = text;
  };

  $('edit-pick-cover').onclick = () => $('file-cover-input').click();
  if ($('edit-clear-cover')) {
    $('edit-clear-cover').onclick = () => {
      draftCover = '';
      $('edit-cover-preview').innerHTML = '♫';
    };
  }
  $('edit-load-lrc').onclick = () => $('file-lyrics-input').click();
  $('edit-cancel').onclick = closeModal;

  $('edit-save').onclick = async () => {
    const updated = {
      ...track,
      title: $('edit-title').value.trim() || track.title,
      artist: $('edit-artist').value.trim() || 'Неизвестный исполнитель',
      album: $('edit-album').value.trim(),
      mood: $('edit-mood').value || 'any',
      lyrics: $('edit-lyrics').value,
      coverDataUrl: draftCover
    };
    await updateTrackMeta(updated);
    await reloadData();
    renderAll();
    closeModal();
    showToast('Изменения сохранены');
  };

  if (focusLyrics) {
    setTimeout(() => $('edit-lyrics')?.focus(), 80);
  }
}

function openNewPlaylistModal() {
  openModal(`
    <h3 class="modal-title">Новый плейлист</h3>
    <input id="new-pl-name" class="text-input" placeholder="Название плейлиста" autofocus />
    <div class="form-actions row">
      <button id="new-pl-cancel" class="pill-btn secondary" type="button">Отмена</button>
      <button id="new-pl-create" class="pill-btn primary" type="button">Создать</button>
    </div>
  `);
  $('new-pl-cancel').onclick = closeModal;
  $('new-pl-create').onclick = async () => {
    const name = $('new-pl-name').value.trim();
    if (!name) return;
    const pl = {
      id: generateId('pl'),
      name,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      items: []
    };
    await savePlaylist(pl);
    await reloadData();
    state.openPlaylistId = pl.id;
    renderPlaylists();
    closeModal();
    showToast(`Плейлист «${name}» создан`);
  };
}

function openPlaylistActionsSheet(pl) {
  openModal(`
    <h3 class="modal-title">${esc(pl.name)}</h3>
    <div class="sheet-actions">
      <button class="sheet-btn" id="pl-act-rename" type="button">Переименовать</button>
      <button class="sheet-btn" id="pl-act-export" type="button">Экспортировать плейлист (JSON)</button>
      <button class="sheet-btn danger" id="pl-act-delete" type="button">Удалить плейлист</button>
      <button class="sheet-btn" id="pl-act-cancel" type="button">Отмена</button>
    </div>
  `);

  $('pl-act-rename').onclick = () => {
    openModal(`
      <h3 class="modal-title">Переименовать</h3>
      <input id="rename-pl-input" class="text-input" value="${esc(pl.name)}" />
      <div class="form-actions row">
        <button id="rename-cancel" class="pill-btn secondary" type="button">Отмена</button>
        <button id="rename-save" class="pill-btn primary" type="button">Сохранить</button>
      </div>
    `);
    $('rename-cancel').onclick = closeModal;
    $('rename-save').onclick = async () => {
      const next = $('rename-pl-input').value.trim();
      if (!next) return;
      await savePlaylist({ ...pl, name: next, updatedAt: Date.now() });
      await reloadData();
      renderPlaylists();
      closeModal();
    };
  };

  $('pl-act-export').onclick = () => {
    downloadJSON({ playlists: [pl] }, `${pl.name.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.json`);
    closeModal();
  };

  $('pl-act-delete').onclick = async () => {
    await deletePlaylist(pl.id);
    state.openPlaylistId = null;
    await reloadData();
    renderPlaylists();
    closeModal();
    showToast('Плейлист удалён');
  };

  $('pl-act-cancel').onclick = closeModal;
}

function openChoosePlaylistForTrackModal(track) {
  if (state.playlists.length === 0) {
    showToast('Сначала создай плейлист во вкладке «Плейлисты»');
    closeModal();
    return;
  }
  openModal(`
    <h3 class="modal-title">Добавить в плейлист</h3>
    <div class="sheet-actions">
      ${state.playlists.map((pl) => `<button class="sheet-btn pick-pl-btn" data-id="${esc(pl.id)}" type="button">${esc(pl.name)} (${pl.items.length})</button>`).join('')}
      <button class="sheet-btn" id="pick-pl-cancel" type="button">Отмена</button>
    </div>
  `);
  document.querySelectorAll('.pick-pl-btn').forEach((btn) => {
    btn.onclick = async () => {
      const pl = state.playlists.find((p) => p.id === btn.dataset.id);
      if (!pl) return;
      pl.items.push({
        id: generateId('item'),
        title: track.title,
        artist: track.artist,
        album: track.album || '',
        trackId: track.id
      });
      pl.updatedAt = Date.now();
      await savePlaylist(pl);
      await reloadData();
      renderPlaylists();
      closeModal();
      showToast(`Добавлено в «${pl.name}»`);
    };
  });
  $('pick-pl-cancel').onclick = closeModal;
}

function openAddLibraryTrackToPlaylistModal(pl) {
  if (state.tracks.length === 0) {
    showToast('Сначала добавь аудиофайлы в «Медиатеку»');
    return;
  }
  openModal(`
    <h3 class="modal-title">Добавить трек в «${esc(pl.name)}»</h3>
    <div class="sheet-actions">
      ${state.tracks.slice(0, 60).map((t) => `<button class="sheet-btn pick-trk-btn" data-id="${esc(t.id)}" type="button">${esc(t.title)} — <span class="muted-text">${esc(t.artist)}</span></button>`).join('')}
      <button class="sheet-btn" id="pick-trk-cancel" type="button">Закрыть</button>
    </div>
  `);
  document.querySelectorAll('.pick-trk-btn').forEach((btn) => {
    btn.onclick = async () => {
      const tr = state.tracks.find((t) => t.id === btn.dataset.id);
      if (!tr) return;
      pl.items.push({
        id: generateId('item'),
        title: tr.title,
        artist: tr.artist,
        album: tr.album || '',
        trackId: tr.id
      });
      pl.updatedAt = Date.now();
      await savePlaylist(pl);
      await reloadData();
      renderPlaylists();
      closeModal();
      showToast(`«${tr.title}» добавлен`);
    };
  });
  $('pick-trk-cancel').onclick = closeModal;
}

function openLinkTrackModal(pl, itemId) {
  const item = pl.items.find((i) => i.id === itemId);
  if (!item) return;

  openModal(`
    <h3 class="modal-title">Привязать локальный файл</h3>
    <p class="small-text muted-text" style="margin-bottom:12px;">Трек из списка: <strong>${esc(item.artist)} — ${esc(item.title)}</strong></p>
    <div class="sheet-actions">
      <button class="sheet-btn" id="link-pick-file" type="button" style="background: var(--accent); color:#fff;">Выбрать новый аудиофайл из «Файлов» iPhone</button>
      ${state.tracks.length > 0 ? '<div class="section-label">Или выбрать из медиатеки</div>' : ''}
      ${state.tracks.slice(0, 40).map((t) => `<button class="sheet-btn link-lib-btn" data-id="${esc(t.id)}" type="button">${esc(t.title)} — <span class="muted-text">${esc(t.artist)}</span></button>`).join('')}
      <button class="sheet-btn danger" id="link-rm-item" type="button">Удалить строку из плейлиста</button>
      <button class="sheet-btn" id="link-cancel" type="button">Отмена</button>
    </div>
  `);

  $('link-pick-file').onclick = () => {
    state.pendingLinkTarget = { playlistId: pl.id, itemId };
    closeModal();
    $('file-single-audio-input').click();
  };

  document.querySelectorAll('.link-lib-btn').forEach((btn) => {
    btn.onclick = async () => {
      await linkTrackToPlaylistItem(pl.id, itemId, btn.dataset.id);
      closeModal();
      showToast('Трек успешно привязан');
    };
  });

  $('link-rm-item').onclick = async () => {
    pl.items = pl.items.filter((i) => i.id !== itemId);
    pl.updatedAt = Date.now();
    await savePlaylist(pl);
    await reloadData();
    renderPlaylists();
    closeModal();
  };

  $('link-cancel').onclick = closeModal;
}

function openSleepTimerSheet() {
  openModal(`
    <h3 class="modal-title">Таймер сна</h3>
    <div class="sheet-actions">
      <button class="sheet-btn sleep-opt" data-min="15" type="button">Через 15 минут</button>
      <button class="sheet-btn sleep-opt" data-min="30" type="button">Через 30 минут</button>
      <button class="sheet-btn sleep-opt" data-min="45" type="button">Через 45 минут</button>
      <button class="sheet-btn sleep-opt" data-min="60" type="button">Через 1 час</button>
      <button class="sheet-btn danger sleep-opt" data-min="0" type="button">Выключить таймер</button>
      <button class="sheet-btn" id="sleep-cancel" type="button">Отмена</button>
    </div>
  `);
  document.querySelectorAll('.sleep-opt').forEach((btn) => {
    btn.onclick = () => {
      const m = Number(btn.dataset.min);
      player.setSleepTimer(m);
      closeModal();
      showToast(m > 0 ? `Таймер сна установлен на ${m} мин` : 'Таймер сна выключен');
    };
  });
  $('sleep-cancel').onclick = closeModal;
}

// ---------- Local PC Wi-Fi Transfer Modal ----------

async function openPCSyncModal() {
  openModal(`
    <h3 class="modal-title">Загрузка с ПК по Wi-Fi</h3>
    <p class="small-text muted-text">Читаю папку <code>music/</code> на компьютере...</p>
  `);

  try {
    const res = await fetch('./api/pc-files', { cache: 'no-store' });
    if (!res.ok) throw new Error('Сервер ПК не отвечает');
    const data = await res.json();
    const audioFiles = data.audio || [];
    const playlistFiles = data.playlists || [];
    const existingNames = new Set(state.tracks.map((t) => t.fileName));
    const newAudio = audioFiles.filter((f) => !existingNames.has(f.name));

    openModal(`
      <h3 class="modal-title">Папка music/ на ПК</h3>
      <p class="small-text muted-text" style="margin-bottom:12px;">
        Найдено аудиофайлов: <strong>${audioFiles.length}</strong> (новых: ${newAudio.length}) • списков плейлистов: <strong>${playlistFiles.length}</strong>.
        Файлы сохранятся в память iPhone для офлайн-прослушивания.
      </p>
      <div class="sheet-actions">
        ${newAudio.length > 0 ? `<button id="pc-pull-all" class="sheet-btn" style="background:var(--accent); color:#fff;" type="button">Скачать все новые треки (${newAudio.length}) в iPhone</button>` : ''}
        ${playlistFiles.map((f) => `<button class="sheet-btn pc-pull-pl" data-name="${esc(f.name)}" type="button">Импортировать плейлист: ${esc(f.name)}</button>`).join('')}
        ${audioFiles.length === 0 && playlistFiles.length === 0 ? '<p class="small-text muted-text">Положи MP3/M4A/FLAC или CSV/JSON в папку <code>music/</code> рядом с <code>start-player.bat</code> и нажми снова.</p>' : ''}
        <button id="pc-close" class="sheet-btn" type="button">Закрыть</button>
      </div>
    `);

    if ($('pc-pull-all')) {
      $('pc-pull-all').onclick = async () => {
        closeModal();
        showToast(`Загружаю ${newAudio.length} файл(ов) с ПК...`, 6000);
        const files = [];
        for (const f of newAudio) {
          try {
            const resp = await fetch(`./api/pc-file?name=${encodeURIComponent(f.name)}`);
            if (!resp.ok) continue;
            const blob = await resp.blob();
            files.push(new File([blob], f.name, { type: blob.type || 'audio/mpeg' }));
          } catch {
            // Skip failed file
          }
        }
        if (files.length > 0) await importAudioFiles(files);
      };
    }

    document.querySelectorAll('.pc-pull-pl').forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.name;
        closeModal();
        try {
          const resp = await fetch(`./api/pc-file?name=${encodeURIComponent(name)}`);
          const text = await resp.text();
          await runYandexImport(text, name);
        } catch {
          showToast(`Не удалось загрузить ${name}`);
        }
      };
    });

    $('pc-close').onclick = closeModal;
  } catch {
    openModal(`
      <h3 class="modal-title">ПК не подключён</h3>
      <p class="small-text muted-text" style="margin-bottom:14px;">Убедись, что на компьютере запущен <code>start-player.bat</code> и оба устройства в одной сети Wi-Fi.</p>
      <button id="pc-err-close" class="pill-btn secondary full" type="button">Закрыть</button>
    `);
    $('pc-err-close').onclick = closeModal;
  }
}

// ---------- Backup Export ----------

function exportPlaylistsJSON() {
  if (state.playlists.length === 0) {
    showToast('Нет плейлистов для экспорта');
    return;
  }
  downloadJSON({ exportedAt: new Date().toISOString(), playlists: state.playlists }, 'sonora-playlists-backup.json');
  showToast('Резервная копия JSON сохранена');
}

function downloadJSON(obj, fileName) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

boot();
