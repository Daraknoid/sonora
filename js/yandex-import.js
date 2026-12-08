/**
 * Yandex Music playlist structure importer (CSV / JSON / Plain text)
 * and smart Cyrillic/Latin fuzzy matcher against local audio files.
 */

import { generateId } from './db.js';

export function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\((?:feat\.?|ft\.?|prod\.?|remix|remaster|version|live|radio edit|explicit)[^)]*\)/gi, ' ')
    .replace(/\[(?:feat\.?|ft\.?|prod\.?|remix|remaster|version|live|explicit)[^\]]*\]/gi, ' ')
    .replace(/\b(?:feat\.?|ft\.?|featuring)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(str) {
  const norm = normalizeText(str);
  return new Set(norm ? norm.split(' ').filter((w) => w.length > 0) : []);
}

function jaccard(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Scores how well a local track matches a playlist item (0..1).
 */
export function matchScore(item, track) {
  const iTitle = normalizeText(item.title);
  const tTitle = normalizeText(track.title);
  const iArtist = normalizeText(item.artist);
  const tArtist = normalizeText(track.artist);
  const tFile = normalizeText((track.fileName || '').replace(/\.[^/.]+$/, ''));

  if (!iTitle) return 0;

  // Exact normalized title + artist match
  if (iTitle === tTitle && iArtist && tArtist && (iArtist === tArtist || tArtist.includes(iArtist) || iArtist.includes(tArtist))) {
    return 1.0;
  }

  // Exact title match when artist matches partially or filename contains both
  const titleSim = iTitle === tTitle ? 1.0 : jaccard(tokenSet(iTitle), tokenSet(tTitle));
  const artistSim = iArtist && tArtist
    ? (iArtist === tArtist || tArtist.includes(iArtist) || iArtist.includes(tArtist) ? 1.0 : jaccard(tokenSet(iArtist), tokenSet(tArtist)))
    : 0;

  // Combined "artist title" vs track "artist title" or filename
  const fullItem = tokenSet(`${item.artist || ''} ${item.title || ''}`);
  const fullTrack = tokenSet(`${track.artist || ''} ${track.title || ''}`);
  const fullFile = tokenSet(tFile);

  const combinedSim = Math.max(jaccard(fullItem, fullTrack), jaccard(fullItem, fullFile));

  if (iArtist && tArtist) {
    return Math.max(titleSim * 0.65 + artistSim * 0.35, combinedSim * 0.95);
  }
  return Math.max(titleSim * 0.85, combinedSim);
}

export function findBestLocalMatch(item, localTracks, threshold = 0.62) {
  let best = null;
  let bestScore = 0;
  for (const track of localTracks) {
    const score = matchScore(item, track);
    if (score > bestScore) {
      bestScore = score;
      best = track;
    }
  }
  return bestScore >= threshold ? { track: best, score: bestScore } : null;
}

/**
 * Auto-matches unmatched items inside a list of playlists against localTracks.
 * Returns { updatedPlaylists, newlyMatchedCount }
 */
export function rematchAllPlaylists(playlists, localTracks) {
  const trackMap = new Set(localTracks.map((t) => t.id));
  let newlyMatchedCount = 0;
  const updatedPlaylists = [];

  for (const pl of playlists) {
    let changed = false;
    const nextItems = pl.items.map((item) => {
      // Clear stale link if track was deleted
      if (item.trackId && !trackMap.has(item.trackId)) {
        changed = true;
        item = { ...item, trackId: null };
      }
      if (!item.trackId) {
        const hit = findBestLocalMatch(item, localTracks);
        if (hit) {
          changed = true;
          newlyMatchedCount++;
          return { ...item, trackId: hit.track.id };
        }
      }
      return item;
    });

    if (changed) {
      updatedPlaylists.push({ ...pl, items: nextItems, updatedAt: Date.now() });
    }
  }

  return { updatedPlaylists, newlyMatchedCount };
}

// ---------- Parsers (CSV, JSON, Plain Text) ----------

export function parseImportInput(rawText, fileName = '', defaultPlaylistName = '') {
  const trimmed = (rawText || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('Файл или текст пуст.');
  }

  const lowerName = (fileName || '').toLowerCase();
  const baseName = fileName
    ? fileName.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim()
    : '';
  const fallbackName = defaultPlaylistName.trim() || baseName || 'Плейлист из Яндекс Музыки';

  // 1. M3U / M3U8 playlist detection (exported from Android / PC local players)
  if (lowerName.endsWith('.m3u') || lowerName.endsWith('.m3u8') || trimmed.startsWith('#EXTM3U')) {
    const items = parseM3UTracks(trimmed);
    if (items.length > 0) {
      return [{
        id: generateId('pl'),
        name: fallbackName,
        source: 'yandex',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        items
      }];
    }
  }

  // 2. JSON detection
  if (lowerName.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parseJSONPlaylists(parsed, fallbackName);
    } catch (e) {
      if (lowerName.endsWith('.json')) {
        throw new Error(`Некорректный JSON: ${e.message}`);
      }
    }
  }

  // 3. CSV / TSV detection
  if (lowerName.endsWith('.csv') || lowerName.endsWith('.tsv') || looksLikeCSV(trimmed)) {
    const playlists = parseCSVPlaylists(trimmed, fallbackName);
    if (playlists.length > 0 && playlists.some((p) => p.items.length > 0)) {
      return playlists;
    }
  }

  // 4. Direct copy-paste from Yandex Music web page (Title / Artist / MM:SS blocks)
  const webCopied = parseYandexWebPaste(trimmed);
  if (webCopied.length >= 2) {
    return [{
      id: generateId('pl'),
      name: fallbackName,
      source: 'yandex',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      items: webCopied
    }];
  }

  // 5. Plain text ("Исполнитель - Название")
  const items = parsePlainTextTracks(trimmed);
  if (items.length === 0) {
    throw new Error('Не удалось распознать треки. Вставь скопированный список со страницы Яндекс Музыки, M3U/CSV/JSON или строки «Исполнитель - Название».');
  }
  return [{
    id: generateId('pl'),
    name: fallbackName,
    source: 'yandex',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items
  }];
}

function parseM3UTracks(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  let pendingMeta = null;

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      if (comma >= 0) pendingMeta = line.slice(comma + 1).trim();
      continue;
    }
    if (line.startsWith('#')) continue;

    const raw = pendingMeta || line.split(/[\\/]/).pop().replace(/\.[^/.]+$/, '').replace(/_/g, ' ');
    pendingMeta = null;
    const parsed = splitArtistTitle(raw);
    if (parsed) items.push(parsed);
  }
  return items;
}

/**
 * Parses raw text copied directly from music.yandex.ru playlist page (Ctrl+C -> Ctrl+V),
 * where tracks appear as: Title \n Artist \n 3:45 (with optional index/noise lines).
 */
function parseYandexWebPaste(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const durRe = /^\d{1,2}:\d{2}$/;
  const noiseRe = /^(слушать|скачать|нравится|поделиться|ещё|трек|исполнитель|альбом|длительность|E|explicit|\d{1,4})$/i;

  const durationIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (durRe.test(lines[i])) durationIndices.push(i);
  }
  if (durationIndices.length < 2) return [];

  const items = [];
  let prevEnd = -1;
  for (const dIdx of durationIndices) {
    const chunk = lines
      .slice(prevEnd + 1, dIdx)
      .filter((l) => !noiseRe.test(l) && !durRe.test(l));
    prevEnd = dIdx;
    if (chunk.length >= 2) {
      const title = chunk[chunk.length - 2];
      const artist = chunk[chunk.length - 1];
      items.push({
        id: generateId('item'),
        title,
        artist,
        album: '',
        trackId: null
      });
    } else if (chunk.length === 1) {
      const parsed = splitArtistTitle(chunk[0]);
      if (parsed) items.push(parsed);
    }
  }
  return items;
}

function splitArtistTitle(raw) {
  const line = (raw || '').replace(/^\d{1,4}[\s.)]+/, '').trim();
  if (!line) return null;
  let artist = '';
  let title = line;
  for (const sep of [' — ', ' – ', ' - ', ' —', '— ']) {
    const idx = line.indexOf(sep);
    if (idx > 0 && idx < line.length - sep.length) {
      artist = line.slice(0, idx).trim();
      title = line.slice(idx + sep.length).trim();
      break;
    }
  }
  return {
    id: generateId('item'),
    title: title || line,
    artist: artist || 'Неизвестный исполнитель',
    album: '',
    trackId: null
  };
}

function looksLikeCSV(text) {
  const firstLine = text.split(/\r?\n/)[0] || '';
  const lower = firstLine.toLowerCase();
  const hasSep = firstLine.includes(',') || firstLine.includes(';') || firstLine.includes('\t');
  const hasHeaderWord = /(track|title|artist|album|playlist|название|трек|исполнитель|артист|альбом|плейлист)/.test(lower);
  return hasSep && hasHeaderWord;
}

function detectDelimiter(line) {
  const counts = {
    ',': (line.match(/,/g) || []).length,
    ';': (line.match(/;/g) || []).length,
    '\t': (line.match(/\t/g) || []).length
  };
  let best = ',';
  let max = -1;
  for (const [delim, c] of Object.entries(counts)) {
    if (c > max) {
      max = c;
      best = delim;
    }
  }
  return best;
}

function parseCSVRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r') {
        // skip
      } else if (ch === '\n') {
        row.push(field.trim());
        if (row.some((cell) => cell !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

function parseCSVPlaylists(text, fallbackName) {
  const firstLine = text.split(/\r?\n/)[0] || '';
  const delim = detectDelimiter(firstLine);
  const rows = parseCSVRows(text, delim);
  if (rows.length === 0) return [];

  const header = rows[0].map((h) => h.toLowerCase().trim());
  const findCol = (patterns) => header.findIndex((h) => patterns.some((p) => h === p || h.includes(p)));

  let titleCol = findCol(['track name', 'track', 'title', 'song', 'название', 'трек', 'композиция']);
  let artistCol = findCol(['artist name', 'artist', 'artists', 'исполнитель', 'артист', 'автор']);
  let albumCol = findCol(['album name', 'album', 'альбом']);
  let playlistCol = findCol(['playlist name', 'playlist', 'плейлист']);
  let genreCol = findCol(['genre', 'жанр']);
  let likedCol = findCol(['liked', 'favorite', 'нравится']);

  const hasHeader = titleCol !== -1 || artistCol !== -1;
  const startRow = hasHeader ? 1 : 0;

  if (!hasHeader) {
    // Assume Artist, Title, [Album]
    artistCol = 0;
    titleCol = rows[0].length > 1 ? 1 : 0;
    albumCol = rows[0].length > 2 ? 2 : -1;
  } else if (titleCol === -1) {
    titleCol = artistCol === 0 ? 1 : 0;
  }

  const byPlaylist = new Map();

  for (let i = startRow; i < rows.length; i++) {
    const r = rows[i];
    const title = (r[titleCol] || '').trim();
    const artist = artistCol >= 0 ? (r[artistCol] || '').trim() : '';
    const album = albumCol >= 0 ? (r[albumCol] || '').trim() : '';
    const plName = (playlistCol >= 0 ? (r[playlistCol] || '').trim() : '') || fallbackName;
    const genre = genreCol >= 0 ? (r[genreCol] || '').trim() : '';
    const likedVal = likedCol >= 0 ? (r[likedCol] || '').trim().toLowerCase() : '';
    const liked = likedVal === '1' || likedVal === 'true' || likedVal === 'yes' || likedVal === 'да';

    if (!title && !artist) continue;
    if (!byPlaylist.has(plName)) byPlaylist.set(plName, []);
    byPlaylist.get(plName).push({
      id: generateId('item'),
      title: title || artist,
      artist: artist || 'Неизвестный исполнитель',
      album,
      genre,
      liked,
      trackId: null
    });
  }

  const now = Date.now();
  return [...byPlaylist.entries()].map(([name, items], idx) => ({
    id: generateId('pl'),
    name,
    source: 'yandex',
    createdAt: now + idx,
    updatedAt: now + idx,
    items
  }));
}

function extractTrackFromJSONObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  // Yandex Music API wrapper format: { track: { title, artists: [{name}], albums: [{title}] } }
  const t = obj.track && typeof obj.track === 'object' ? obj.track : obj;

  const title = t.title || t.trackName || t.name || t.song || '';
  let artist = '';
  if (Array.isArray(t.artists)) {
    artist = t.artists.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(', ');
  } else {
    artist = t.artist || t.artistName || t.author || '';
  }
  let album = '';
  if (Array.isArray(t.albums) && t.albums.length > 0) {
    album = typeof t.albums[0] === 'string' ? t.albums[0] : (t.albums[0]?.title || t.albums[0]?.name || '');
  } else {
    album = t.album || t.albumName || '';
  }

  if (!title && !artist) return null;
  return {
    id: generateId('item'),
    title: String(title || artist).trim(),
    artist: String(artist || 'Неизвестный исполнитель').trim(),
    album: String(album || '').trim(),
    genre: String(t.genre || '').trim(),
    mood: String(t.mood || '').trim(),
    liked: Boolean(t.liked),
    bundlePath: String(t.bundlePath || '').trim(),
    fileName: String(t.fileName || '').trim(),
    durationSec: Number(t.durationSec || 0) || 0,
    trackId: null
  };
}

function parseJSONPlaylists(data, fallbackName) {
  const now = Date.now();

  // Case 1: Sonora backup / Yandex2Sonora export: { playlists: [...] }
  if (data && typeof data === 'object' && Array.isArray(data.playlists)) {
    return data.playlists
      .map((pl, idx) => {
        const rawTracks = pl.items || pl.tracks || [];
        const items = rawTracks.map(extractTrackFromJSONObject).filter(Boolean);
        return {
          id: generateId('pl'),
          name: pl.name || pl.title || `${fallbackName} ${idx + 1}`,
          source: pl.source || 'yandex',
          isLikes: Boolean(pl.isLikes),
          createdAt: now + idx,
          updatedAt: now + idx,
          items
        };
      })
      .filter((p) => p.items.length > 0);
  }

  // Case 2: Yandex Music playlist object { title, tracks: [...] } or { result: { title, tracks: [...] } }
  const root = data?.result && typeof data.result === 'object' ? data.result : data;
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    const rawTracks = root.tracks || root.items || root.songs || [];
    if (Array.isArray(rawTracks)) {
      const items = rawTracks.map(extractTrackFromJSONObject).filter(Boolean);
      return [{
        id: generateId('pl'),
        name: root.title || root.name || fallbackName,
        source: 'yandex',
        createdAt: now,
        updatedAt: now,
        items
      }];
    }
  }

  // Case 3: Plain array of tracks or playlists
  if (Array.isArray(data)) {
    if (data.length > 0 && (Array.isArray(data[0]?.tracks) || Array.isArray(data[0]?.items))) {
      return parseJSONPlaylists({ playlists: data }, fallbackName);
    }
    const items = data.map(extractTrackFromJSONObject).filter(Boolean);
    return [{
      id: generateId('pl'),
      name: fallbackName,
      source: 'yandex',
      createdAt: now,
      updatedAt: now,
      items
    }];
  }

  throw new Error('Неподдерживаемая структура JSON. Ожидается массив треков или объект с полем tracks/playlists.');
}

function parsePlainTextTracks(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const raw of lines) {
    // Strip leading numbering like "1. " or "01) "
    const line = raw.replace(/^\d{1,4}[\s.)]+/, '').trim();
    if (!line) continue;
    let artist = '';
    let title = line;
    for (const sep of [' — ', ' – ', ' - ', ' —', '— ']) {
      const idx = line.indexOf(sep);
      if (idx > 0 && idx < line.length - sep.length) {
        artist = line.slice(0, idx).trim();
        title = line.slice(idx + sep.length).trim();
        break;
      }
    }
    items.push({
      id: generateId('item'),
      title: title || line,
      artist: artist || 'Неизвестный исполнитель',
      album: '',
      trackId: null
    });
  }
  return items;
}
