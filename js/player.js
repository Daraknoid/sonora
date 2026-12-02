/**
 * Core HTML5 Audio Player Engine with Queue, Shuffle, Repeat,
 * Sleep Timer, and iOS Lock Screen / Control Center (Media Session API).
 */

import { getAudioBlob, getSetting, setSetting } from './db.js';

export class PlayerEngine extends EventTarget {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.audio.setAttribute('webkit-playsinline', '');

    this.tracksById = new Map();
    this.queue = [];       // array of track IDs
    this.currentIndex = -1;
    this.currentTrack = null;
    this.currentBlobUrl = null;
    this.isPlaying = false;

    this.shuffle = false;
    this.repeat = 'off';   // 'off' | 'all' | 'one'

    this.sleepTimerId = null;
    this.sleepEndsAt = null;

    this._bindAudioEvents();
    this._setupMediaSession();
  }

  async init(tracks) {
    this.setLibrary(tracks);
    this.shuffle = Boolean(await getSetting('shuffle', false));
    this.repeat = (await getSetting('repeat', 'off')) || 'off';
    const savedQueue = await getSetting('queue', []);
    const savedTrackId = await getSetting('currentTrackId', null);

    if (Array.isArray(savedQueue) && savedQueue.length > 0) {
      this.queue = savedQueue.filter((id) => this.tracksById.has(id));
      if (savedTrackId && this.queue.includes(savedTrackId)) {
        this.currentIndex = this.queue.indexOf(savedTrackId);
        this.currentTrack = this.tracksById.get(savedTrackId) || null;
      } else if (this.queue.length > 0) {
        this.currentIndex = 0;
        this.currentTrack = this.tracksById.get(this.queue[0]) || null;
      }
    }
    this._emit('state');
  }

  setLibrary(tracks) {
    this.tracksById = new Map(tracks.map((t) => [t.id, t]));
    if (this.currentTrack && this.tracksById.has(this.currentTrack.id)) {
      this.currentTrack = this.tracksById.get(this.currentTrack.id);
      this._updateMediaSessionMetadata();
    }
    this.queue = this.queue.filter((id) => this.tracksById.has(id));
    if (this.currentTrack && !this.tracksById.has(this.currentTrack.id)) {
      this.stop();
    }
    this._emit('state');
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _bindAudioEvents() {
    this.audio.addEventListener('play', () => {
      this.isPlaying = true;
      this._updatePlaybackState();
      this._emit('state');
    });

    this.audio.addEventListener('pause', () => {
      this.isPlaying = false;
      this._updatePlaybackState();
      this._emit('state');
    });

    this.audio.addEventListener('timeupdate', () => {
      this._emit('time', {
        currentTime: this.audio.currentTime || 0,
        duration: this.getDuration()
      });
    });

    this.audio.addEventListener('loadedmetadata', () => {
      this._updatePositionState();
      this._emit('time', {
        currentTime: this.audio.currentTime || 0,
        duration: this.getDuration()
      });
    });

    this.audio.addEventListener('ended', () => {
      if (this.repeat === 'one') {
        this.audio.currentTime = 0;
        this.audio.play().catch(() => {});
      } else {
        this.next(true);
      }
    });

    this.audio.addEventListener('error', () => {
      this.isPlaying = false;
      this._emit('error', { message: 'Не удалось воспроизвести аудиофайл. Проверь формат файла.' });
      this._emit('state');
    });
  }

  _setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeHandler = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // Unsupported action on older iOS versions
      }
    };

    safeHandler('play', () => this.resume());
    safeHandler('pause', () => this.pause());
    safeHandler('previoustrack', () => this.prev());
    safeHandler('nexttrack', () => this.next(false));
    safeHandler('seekbackward', (details) => {
      const offset = details?.seekOffset || 15;
      this.seek(Math.max(0, (this.audio.currentTime || 0) - offset));
    });
    safeHandler('seekforward', (details) => {
      const offset = details?.seekOffset || 15;
      this.seek(Math.min(this.getDuration(), (this.audio.currentTime || 0) + offset));
    });
    safeHandler('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') {
        this.seek(details.seekTime);
      }
    });
  }

  _updateMediaSessionMetadata() {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    if (!this.currentTrack) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const artwork = [];
    if (this.currentTrack.coverDataUrl) {
      artwork.push({ src: this.currentTrack.coverDataUrl, sizes: '512x512', type: 'image/jpeg' });
    } else {
      artwork.push({ src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' });
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.currentTrack.title || 'Без названия',
        artist: this.currentTrack.artist || 'Неизвестный исполнитель',
        album: this.currentTrack.album || 'Sonora',
        artwork
      });
    } catch {
      // Ignore iOS quirks
    }
    this._updatePositionState();
  }

  _updatePlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = this.isPlaying ? 'playing' : 'paused';
    } catch {
      // Ignore
    }
    this._updatePositionState();
  }

  _updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const duration = this.getDuration();
    const position = Math.min(duration, Math.max(0, this.audio.currentTime || 0));
    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(position)) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: this.audio.playbackRate || 1,
          position
        });
      } catch {
        // Ignore
      }
    }
  }

  getDuration() {
    if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      return this.audio.duration;
    }
    return this.currentTrack?.duration || 0;
  }

  async playTrackFromList(trackId, listIds = null) {
    if (Array.isArray(listIds) && listIds.length > 0) {
      this.queue = listIds.filter((id) => this.tracksById.has(id));
    } else if (!this.queue.includes(trackId)) {
      this.queue = [...this.tracksById.keys()];
    }

    const idx = this.queue.indexOf(trackId);
    if (idx === -1) return;
    await this._loadAndPlayIndex(idx, true);
  }

  async _loadAndPlayIndex(index, autoPlay = true) {
    if (index < 0 || index >= this.queue.length) return;
    const trackId = this.queue[index];
    const track = this.tracksById.get(trackId);
    if (!track) return;

    this.currentIndex = index;
    this.currentTrack = track;

    const blob = await getAudioBlob(trackId);
    if (!blob) {
      this._emit('error', { message: `Аудиофайл для «${track.title}» не найден в хранилище.` });
      return;
    }

    const oldUrl = this.currentBlobUrl;
    const nextUrl = URL.createObjectURL(blob);
    this.currentBlobUrl = nextUrl;
    this.audio.src = nextUrl;
    if (oldUrl) {
      setTimeout(() => URL.revokeObjectURL(oldUrl), 1500);
    }

    this._updateMediaSessionMetadata();
    this._persistQueue();
    this._emit('state');

    if (autoPlay) {
      try {
        await this.audio.play();
      } catch (err) {
        console.warn('Autoplay prevented:', err);
        this.isPlaying = false;
        this._emit('state');
      }
    }
  }

  async togglePlay() {
    if (!this.currentTrack) {
      if (this.queue.length > 0) {
        await this._loadAndPlayIndex(0, true);
      } else {
        const firstId = this.tracksById.keys().next().value;
        if (firstId) await this.playTrackFromList(firstId);
      }
      return;
    }

    if (!this.audio.src) {
      await this._loadAndPlayIndex(Math.max(0, this.currentIndex), true);
      return;
    }

    if (this.isPlaying) {
      this.pause();
    } else {
      await this.resume();
    }
  }

  async resume() {
    if (!this.currentTrack) return;
    if (!this.audio.src) {
      await this._loadAndPlayIndex(Math.max(0, this.currentIndex), true);
      return;
    }
    try {
      await this.audio.play();
    } catch (err) {
      console.warn('Resume failed:', err);
    }
  }

  pause() {
    this.audio.pause();
  }

  stop() {
    this.audio.pause();
    this.audio.src = '';
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
    this.currentTrack = null;
    this.currentIndex = -1;
    this.isPlaying = false;
    this._updateMediaSessionMetadata();
    this._emit('state');
  }

  seek(seconds) {
    const dur = this.getDuration();
    if (!dur) return;
    const clamped = Math.max(0, Math.min(dur, seconds));
    this.audio.currentTime = clamped;
    this._updatePositionState();
    this._emit('time', { currentTime: clamped, duration: dur });
  }

  async next(fromEnded = false) {
    if (this.queue.length === 0) return;

    if (this.shuffle && this.queue.length > 1) {
      let nextIdx = this.currentIndex;
      while (nextIdx === this.currentIndex) {
        nextIdx = Math.floor(Math.random() * this.queue.length);
      }
      await this._loadAndPlayIndex(nextIdx, true);
      return;
    }

    const nextIdx = this.currentIndex + 1;
    if (nextIdx < this.queue.length) {
      await this._loadAndPlayIndex(nextIdx, true);
    } else if (this.repeat === 'all' || !fromEnded) {
      await this._loadAndPlayIndex(0, true);
    } else {
      this.isPlaying = false;
      this._emit('state');
    }
  }

  async prev() {
    if (this.queue.length === 0) return;
    if ((this.audio.currentTime || 0) > 3.5) {
      this.seek(0);
      return;
    }
    const prevIdx = this.currentIndex > 0 ? this.currentIndex - 1 : this.queue.length - 1;
    await this._loadAndPlayIndex(prevIdx, true);
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    setSetting('shuffle', this.shuffle).catch(() => {});
    this._emit('state');
  }

  cycleRepeat() {
    const order = ['off', 'all', 'one'];
    this.repeat = order[(order.indexOf(this.repeat) + 1) % order.length];
    setSetting('repeat', this.repeat).catch(() => {});
    this._emit('state');
  }

  playNextInQueue(trackId) {
    if (!this.tracksById.has(trackId)) return;
    if (this.queue.length === 0) {
      this.queue = [trackId];
      this.currentIndex = 0;
    } else {
      const insertAt = Math.max(0, this.currentIndex + 1);
      this.queue.splice(insertAt, 0, trackId);
    }
    this._persistQueue();
    this._emit('state');
  }

  addToQueue(trackId) {
    if (!this.tracksById.has(trackId)) return;
    this.queue.push(trackId);
    this._persistQueue();
    this._emit('state');
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.queue.length) return;
    if (index === this.currentIndex) return; // keep currently playing track
    this.queue.splice(index, 1);
    if (index < this.currentIndex) this.currentIndex--;
    this._persistQueue();
    this._emit('state');
  }

  moveQueueItem(fromIndex, toIndex) {
    if (fromIndex < 0 || toIndex < 0 || fromIndex >= this.queue.length || toIndex >= this.queue.length) return;
    const [moved] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, moved);
    if (this.currentTrack) {
      this.currentIndex = this.queue.indexOf(this.currentTrack.id);
    }
    this._persistQueue();
    this._emit('state');
  }

  clearUpcomingQueue() {
    if (this.currentIndex >= 0 && this.queue[this.currentIndex]) {
      this.queue = [this.queue[this.currentIndex]];
      this.currentIndex = 0;
    } else {
      this.queue = [];
      this.currentIndex = -1;
    }
    this._persistQueue();
    this._emit('state');
  }

  setSleepTimer(minutes) {
    if (this.sleepTimerId) {
      clearTimeout(this.sleepTimerId);
      this.sleepTimerId = null;
      this.sleepEndsAt = null;
    }
    if (minutes > 0) {
      this.sleepEndsAt = Date.now() + minutes * 60 * 1000;
      this.sleepTimerId = setTimeout(() => {
        this.pause();
        this.sleepTimerId = null;
        this.sleepEndsAt = null;
        this._emit('state');
        this._emit('sleep-fired');
      }, minutes * 60 * 1000);
    }
    this._emit('state');
  }

  _persistQueue() {
    setSetting('queue', this.queue).catch(() => {});
    setSetting('currentTrackId', this.currentTrack ? this.currentTrack.id : null).catch(() => {});
  }
}
