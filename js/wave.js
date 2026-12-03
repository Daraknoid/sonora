/**
 * Offline "Моя волна" (My Wave) Recommendation Engine for Sonora.
 * Learns locally on-device from:
 *  - ❤️ Likes & 👎 Dislikes
 *  - Completed plays vs quick skips
 *  - Artist & Playlist co-occurrence graph (including imported Yandex Music playlists)
 *  - Recency cooldown (avoids repeats & surfaces forgotten gems)
 *  - Mood inference from track mood tag + playlist/album context
 */

export const WAVE_MODES = [
  { id: 'taste', label: 'По вкусу', desc: 'Баланс любимых, похожих и свежих треков' },
  { id: 'favorite', label: 'Любимое', desc: 'Лайкнутые и чаще всего дослушанные' },
  { id: 'forgotten', label: 'Забытое', desc: 'Давно не слушанные и редкие треки' },
  { id: 'frequent', label: 'Твои хиты', desc: 'То, что чаще всего звучит в плеере' }
];

export const WAVE_MOODS = [
  { id: 'any', label: 'Любое' },
  { id: 'energetic', label: 'Бодрое' },
  { id: 'chill', label: 'Спокойное' },
  { id: 'sad', label: 'Грустное' },
  { id: 'drive', label: 'В дорогу' }
];

const MOOD_KEYWORDS = {
  energetic: /(бодр|спорт|тренир|бег|драйв|энерг|клуб|танц|фонк|рок|метал|вечерин|gym|workout|run|party|phonk|rock|energy|hype|pump|dance)/i,
  chill: /(спокой|чил|релакс|сон|ноч|вечер|уют|фонов|работ|учеб|лоуфай|chill|relax|calm|sleep|night|lofi|lo-fi|ambient|soft|study|focus)/i,
  sad: /(груст|печал|лирик|дожд|осен|меланх|разбит|тоск|sad|melanchol|rain|lonely|cry|heartbreak|slow)/i,
  drive: /(дорог|машин|авто|трасс|путешеств|поездк|ночной город|drive|car|road|highway|cruise|trip)/i
};

function normArtist(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[,&]|feat\.?|ft\.?/i)[0]
    .trim();
}

/**
 * Infers mood tags for a track from its explicit mood field, playlists it belongs to, and album name.
 */
export function inferTrackMoods(track, playlists) {
  const moods = new Set();
  if (track.mood && track.mood !== 'any') {
    moods.add(track.mood);
  }

  const contextParts = [track.album || '', track.title || ''];
  for (const pl of playlists) {
    if (pl.items && pl.items.some((i) => i.trackId === track.id)) {
      contextParts.push(pl.name || '');
    }
  }
  const haystack = contextParts.join(' ');
  for (const [mood, regex] of Object.entries(MOOD_KEYWORDS)) {
    if (regex.test(haystack)) moods.add(mood);
  }

  // Soft duration heuristic fallback when no explicit tag or playlist keyword matched
  if (moods.size === 0 && track.duration > 0) {
    if (track.duration <= 195) moods.add('energetic');
    else if (track.duration >= 255) moods.add('chill');
  }
  return moods;
}

/**
 * Builds local taste profile from user's likes, plays, skips, and playlist co-occurrence.
 */
function buildTasteProfile(tracks, playlists, seedTrack = null, sessionPenalties = new Map()) {
  const artistAffinity = new Map();
  const playlistAffinity = new Map();
  const trackPlaylists = new Map();

  for (const pl of playlists) {
    for (const item of pl.items || []) {
      if (!item.trackId) continue;
      if (!trackPlaylists.has(item.trackId)) trackPlaylists.set(item.trackId, []);
      trackPlaylists.get(item.trackId).push(pl.id);
    }
  }

  for (const t of tracks) {
    const art = normArtist(t.artist);
    let signal = 0;
    if (t.liked) signal += 3.0;
    if (t.disliked) signal -= 3.5;
    signal += Math.min(4, (t.playCount || 0) * 0.45);
    signal -= Math.min(3, (t.skipCount || 0) * 0.55);

    if (art && art !== 'неизвестный исполнитель') {
      artistAffinity.set(art, (artistAffinity.get(art) || 0) + signal);
    }
    const pls = trackPlaylists.get(t.id) || [];
    for (const plId of pls) {
      playlistAffinity.set(plId, (playlistAffinity.get(plId) || 0) + signal * 0.6);
    }
  }

  // Strong boost if user launched "Волна по треку" (seed track)
  const seedArtist = seedTrack ? normArtist(seedTrack.artist) : '';
  const seedPlaylists = new Set(seedTrack ? (trackPlaylists.get(seedTrack.id) || []) : []);

  return { artistAffinity, playlistAffinity, trackPlaylists, seedArtist, seedPlaylists, sessionPenalties };
}

/**
 * Computes weighted score for a candidate track under current Wave config.
 */
function scoreCandidate(track, config, profile, playlists, now) {
  if (track.disliked) return 0; // Never recommend disliked tracks in Wave

  const mode = config.mode || 'taste';
  const mood = config.mood || 'any';
  const art = normArtist(track.artist);
  const plays = track.playCount || 0;
  const skips = track.skipCount || 0;
  const lastPlayed = track.lastPlayedAt || 0;
  const hoursSincePlayed = lastPlayed > 0 ? (now - lastPlayed) / 3600000 : 999;

  let score = 2.0;

  // 1. Mode-specific weighting
  if (mode === 'taste') {
    if (track.liked) score += 3.4;
    score += Math.min(2.5, plays * 0.4);
    score -= Math.min(1.6, skips * 0.5);
    // Boost artists and playlists the user enjoys
    const artAff = profile.artistAffinity.get(art) || 0;
    score += Math.max(-1.2, Math.min(2.8, artAff * 0.35));
    const pls = profile.trackPlaylists.get(track.id) || [];
    for (const plId of pls) {
      const plAff = profile.playlistAffinity.get(plId) || 0;
      score += Math.max(-0.5, Math.min(1.6, plAff * 0.2));
    }
  } else if (mode === 'favorite') {
    score = track.liked ? 8.0 : 1.0;
    score += Math.min(4.0, plays * 0.7);
    score -= Math.min(1.5, skips * 0.5);
  } else if (mode === 'forgotten') {
    // Prefer unplayed or long-unplayed tracks
    score = 1.5 + Math.min(5.0, Math.log1p(hoursSincePlayed) * 0.9);
    if (plays === 0) score += 2.6;
    else score -= Math.min(2.0, plays * 0.25);
    if (track.liked) score += 1.2;
  } else if (mode === 'frequent') {
    score = 0.8 + plays * 1.4 + (track.liked ? 2.0 : 0) - skips * 0.4;
  }

  // 2. Seed track boost ("Волна по треку")
  if (profile.seedArtist && art && art === profile.seedArtist) {
    score += 3.2;
  }
  if (profile.seedPlaylists.size > 0) {
    const pls = profile.trackPlaylists.get(track.id) || [];
    for (const plId of pls) {
      if (profile.seedPlaylists.has(plId)) {
        score += 2.4;
        break;
      }
    }
  }

  // 3. Mood filter boost (soft boost so Wave still plays even if library is small)
  if (mood !== 'any') {
    const trackMoods = inferTrackMoods(track, playlists);
    if (trackMoods.has(mood)) {
      score *= 3.2;
    } else {
      score *= 0.28;
    }
  }

  // 4. Recency cooldown & session dislike penalty
  if (hoursSincePlayed < 0.4) score *= 0.12;
  else if (hoursSincePlayed < 2) score *= 0.45;
  else if (hoursSincePlayed < 12) score *= 0.78;

  const artPenalty = profile.sessionPenalties.get(art) || 0;
  if (artPenalty > 0) {
    score *= Math.max(0.2, 1 - artPenalty * 0.35);
  }

  // Small organic randomness so every Wave session feels alive
  score *= 0.8 + Math.random() * 0.45;
  return Math.max(0.05, score);
}

/**
 * Picks the next `count` tracks for "Моя волна", avoiding duplicates and back-to-back same artist.
 */
export function generateWaveBatch({
  tracks,
  playlists,
  config = { mode: 'taste', mood: 'any' },
  excludeIds = [],
  lastArtist = '',
  seedTrack = null,
  sessionPenalties = new Map(),
  count = 10
}) {
  const usable = tracks.filter((t) => !t.disliked);
  if (usable.length === 0) return [];

  const excludeSet = new Set(excludeIds);
  const now = Date.now();
  const profile = buildTasteProfile(tracks, playlists, seedTrack, sessionPenalties);

  const picked = [];
  let prevArtist = normArtist(lastArtist);

  for (let step = 0; step < count; step++) {
    let pool = usable.filter((t) => !excludeSet.has(t.id));
    if (pool.length === 0) {
      // Library smaller than batch: allow cycling once exhausted, except immediate last track
      const lastPickedId = picked.length > 0 ? picked[picked.length - 1] : excludeIds[excludeIds.length - 1];
      pool = usable.filter((t) => t.id !== lastPickedId);
      if (pool.length === 0) pool = usable;
      excludeSet.clear();
      if (lastPickedId) excludeSet.add(lastPickedId);
    }

    // Weighted roulette selection with anti-consecutive-artist penalty
    const weighted = pool.map((t) => {
      let w = scoreCandidate(t, config, profile, playlists, now);
      const art = normArtist(t.artist);
      if (prevArtist && art && art === prevArtist && pool.length > 1) {
        w *= 0.15;
      }
      return { track: t, weight: w };
    });

    const totalWeight = weighted.reduce((acc, x) => acc + x.weight, 0);
    let r = Math.random() * totalWeight;
    let chosen = weighted[weighted.length - 1].track;
    for (const item of weighted) {
      r -= item.weight;
      if (r <= 0) {
        chosen = item.track;
        break;
      }
    }

    picked.push(chosen.id);
    excludeSet.add(chosen.id);
    prevArtist = normArtist(chosen.artist);
  }

  return picked;
}

export function getWaveSummaryLabel(config, seedTrack = null) {
  if (seedTrack) {
    return `По треку «${seedTrack.title}»`;
  }
  const modeObj = WAVE_MODES.find((m) => m.id === config.mode) || WAVE_MODES[0];
  const moodObj = WAVE_MOODS.find((m) => m.id === config.mood) || WAVE_MOODS[0];
  if (moodObj.id === 'any') return modeObj.label;
  return `${modeObj.label} • ${moodObj.label}`;
}
