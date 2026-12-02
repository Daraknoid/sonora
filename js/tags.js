/**
 * Pure JavaScript audio metadata, embedded cover art, and lyrics parser.
 * Zero external dependencies — works 100% offline on iOS Safari.
 * Supports:
 *  - MP3 (ID3v2.2 / v2.3 / v2.4: TIT2, TPE1, TALB, APIC/PIC, USLT)
 *  - M4A / MP4 (iTunes atoms: ©nam, ©ART, ©alb, covr, ©lyr)
 *  - FLAC (Vorbis Comments + METADATA_BLOCK_PICTURE)
 *  - Filename fallback ("Artist - Title.mp3")
 *  - Synced .LRC lyrics parser
 */

export async function parseAudioFile(file) {
  const fallback = parseFilename(file.name);
  const result = {
    title: fallback.title,
    artist: fallback.artist,
    album: '',
    lyrics: '',
    coverDataUrl: '',
    duration: 0
  };

  try {
    // Read first 4MB for tags & embedded artwork (covers >99% of MP3/FLAC/M4A headers)
    const sliceSize = Math.min(file.size, 4 * 1024 * 1024);
    const buffer = await file.slice(0, sliceSize).arrayBuffer();
    const bytes = new Uint8Array(buffer);

    let parsed = null;
    if (bytes.length > 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      parsed = parseID3v2(bytes);
    } else if (bytes.length > 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
      parsed = parseFLAC(bytes);
    } else if (bytes.length > 12 && ascii(bytes, 4, 4) === 'ftyp') {
      // M4A metadata (moov/udta/meta) can live at the end of the file; inspect end too if needed
      parsed = parseMP4(bytes);
      if (!parsed.title && !parsed.coverBlob && file.size > sliceSize) {
        const tailStart = Math.max(0, file.size - 2 * 1024 * 1024);
        const tailBuf = await file.slice(tailStart).arrayBuffer();
        const tailParsed = parseMP4(new Uint8Array(tailBuf));
        parsed = { ...parsed, ...stripEmpty(tailParsed) };
      }
    }

    if (parsed) {
      if (parsed.title) result.title = parsed.title.trim();
      if (parsed.artist) result.artist = parsed.artist.trim();
      if (parsed.album) result.album = parsed.album.trim();
      if (parsed.lyrics) result.lyrics = parsed.lyrics.trim();
      if (parsed.coverBlob) {
        result.coverDataUrl = await resizeImageBlobToDataUrl(parsed.coverBlob, 512);
      }
    }
  } catch (err) {
    console.warn('Tag parse warning:', err);
  }

  // Probe audio duration via lightweight <audio> metadata load
  result.duration = await probeAudioDuration(file);
  return result;
}

function stripEmpty(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v) out[k] = v;
  }
  return out;
}

export function parseFilename(fileName) {
  const clean = fileName
    .replace(/\.[^/.]+$/, '')
    .replace(/_/g, ' ')
    .replace(/^\d{1,3}[\s.\-_]+/, '')
    .trim();

  const separators = [' — ', ' – ', ' - '];
  for (const sep of separators) {
    const idx = clean.indexOf(sep);
    if (idx > 0 && idx < clean.length - sep.length) {
      return {
        artist: clean.slice(0, idx).trim(),
        title: clean.slice(idx + sep.length).trim()
      };
    }
  }
  return { artist: 'Неизвестный исполнитель', title: clean || 'Без названия' };
}

function ascii(bytes, start, len) {
  let s = '';
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function readUint32BE(b, o) {
  return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
}

function readUint32LE(b, o) {
  return (b[o]) + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0);
}

function readSyncSafe32(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function decodeID3Text(bytes, encoding) {
  if (!bytes || bytes.length === 0) return '';
  try {
    if (encoding === 0) {
      // ISO-8859-1 or Windows-1251 (very common for Russian MP3 tags!)
      // Heuristic: if high bytes fall in Cyrillic 0xC0..0xFF range, decode windows-1251
      let cyrillicHits = 0;
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] >= 0xc0) cyrillicHits++;
      }
      const label = cyrillicHits >= 2 ? 'windows-1251' : 'iso-8859-1';
      return new TextDecoder(label).decode(bytes).replace(/\0+$/g, '').trim();
    }
    if (encoding === 1) {
      // UTF-16 with BOM
      if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2)).replace(/\0+$/g, '').trim();
      }
      const start = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe ? 2 : 0;
      return new TextDecoder('utf-16le').decode(bytes.subarray(start)).replace(/\0+$/g, '').trim();
    }
    if (encoding === 2) {
      return new TextDecoder('utf-16be').decode(bytes).replace(/\0+$/g, '').trim();
    }
    return new TextDecoder('utf-8').decode(bytes).replace(/\0+$/g, '').trim();
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0+$/g, '').trim();
  }
}

function findTerminator(bytes, start, isUtf16) {
  if (isUtf16) {
    for (let i = start; i < bytes.length - 1; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
    }
    return bytes.length;
  }
  for (let i = start; i < bytes.length; i++) {
    if (bytes[i] === 0) return i;
  }
  return bytes.length;
}

function parseID3v2(bytes) {
  const out = {};
  const major = bytes[3];
  const flags = bytes[5];
  const tagSize = readSyncSafe32(bytes, 6);
  const tagEnd = Math.min(bytes.length, 10 + tagSize);
  let pos = 10;

  // Skip extended header if present
  if ((flags & 0x40) && pos + 4 < tagEnd) {
    const extSize = major === 4 ? readSyncSafe32(bytes, pos) : readUint32BE(bytes, pos);
    pos += extSize + (major === 4 ? 0 : 4);
  }

  while (pos < tagEnd - 10) {
    let frameId, frameSize, headerLen;
    if (major === 2) {
      frameId = ascii(bytes, pos, 3);
      frameSize = (bytes[pos + 3] << 16) + (bytes[pos + 4] << 8) + bytes[pos + 5];
      headerLen = 6;
    } else {
      frameId = ascii(bytes, pos, 4);
      frameSize = major === 4 ? readSyncSafe32(bytes, pos + 4) : readUint32BE(bytes, pos + 4);
      headerLen = 10;
    }

    if (!frameId || frameId.charCodeAt(0) === 0 || frameSize <= 0) break;
    const dataStart = pos + headerLen;
    const dataEnd = Math.min(tagEnd, dataStart + frameSize);
    if (dataStart >= tagEnd) break;

    const frame = bytes.subarray(dataStart, dataEnd);
    const enc = frame[0];

    if (frameId === 'TIT2' || frameId === 'TT2') {
      out.title = decodeID3Text(frame.subarray(1), enc);
    } else if (frameId === 'TPE1' || frameId === 'TP1') {
      out.artist = decodeID3Text(frame.subarray(1), enc);
    } else if (frameId === 'TALB' || frameId === 'TAL') {
      out.album = decodeID3Text(frame.subarray(1), enc);
    } else if (frameId === 'USLT' || frameId === 'ULT') {
      if (frame.length > 4) {
        const isUtf16 = enc === 1 || enc === 2;
        const descEnd = findTerminator(frame, 4, isUtf16);
        const textStart = descEnd + (isUtf16 ? 2 : 1);
        if (textStart < frame.length) {
          out.lyrics = decodeID3Text(frame.subarray(textStart), enc);
        }
      }
    } else if ((frameId === 'APIC' || frameId === 'PIC') && !out.coverBlob) {
      const pic = parseAPIC(frame, frameId === 'PIC');
      if (pic) out.coverBlob = pic;
    }

    pos = dataEnd;
  }

  return out;
}

function parseAPIC(frame, isV22) {
  if (frame.length < 16) return null;
  const enc = frame[0];
  let p = 1;
  let mime = 'image/jpeg';

  if (isV22) {
    const fmt = ascii(frame, p, 3).toUpperCase();
    mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
    p += 3;
  } else {
    const mimeEnd = findTerminator(frame, p, false);
    const rawMime = ascii(frame, p, mimeEnd - p).toLowerCase();
    if (rawMime.includes('png')) mime = 'image/png';
    else if (rawMime.includes('webp')) mime = 'image/webp';
    else if (rawMime.startsWith('image/')) mime = rawMime;
    p = mimeEnd + 1;
  }

  p += 1; // picture type byte
  const isUtf16 = enc === 1 || enc === 2;
  const descEnd = findTerminator(frame, p, isUtf16);
  const imgStart = descEnd + (isUtf16 ? 2 : 1);
  if (imgStart >= frame.length) return null;

  return new Blob([frame.subarray(imgStart)], { type: mime });
}

function parseFLAC(bytes) {
  const out = {};
  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3];
    pos += 4;
    if (pos + length > bytes.length) break;

    if (type === 4) {
      // VORBIS_COMMENT
      let p = pos;
      const vendorLen = readUint32LE(bytes, p);
      p += 4 + vendorLen;
      if (p + 4 <= pos + length) {
        const count = readUint32LE(bytes, p);
        p += 4;
        const decoder = new TextDecoder('utf-8');
        for (let i = 0; i < count && p + 4 <= pos + length; i++) {
          const cLen = readUint32LE(bytes, p);
          p += 4;
          const str = decoder.decode(bytes.subarray(p, Math.min(pos + length, p + cLen)));
          p += cLen;
          const eq = str.indexOf('=');
          if (eq > 0) {
            const key = str.slice(0, eq).toUpperCase();
            const val = str.slice(eq + 1).trim();
            if (key === 'TITLE') out.title = val;
            else if (key === 'ARTIST') out.artist = val;
            else if (key === 'ALBUM') out.album = val;
            else if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') out.lyrics = val;
          }
        }
      }
    } else if (type === 6 && !out.coverBlob) {
      // PICTURE
      let p = pos + 4; // skip picture type
      const mimeLen = readUint32BE(bytes, p);
      p += 4;
      const mime = ascii(bytes, p, mimeLen) || 'image/jpeg';
      p += mimeLen;
      const descLen = readUint32BE(bytes, p);
      p += 4 + descLen + 16; // skip width/height/depth/colors
      if (p + 4 <= pos + length) {
        const dataLen = readUint32BE(bytes, p);
        p += 4;
        if (p + dataLen <= pos + length) {
          out.coverBlob = new Blob([bytes.subarray(p, p + dataLen)], { type: mime });
        }
      }
    }

    pos += length;
    if (isLast) break;
  }
  return out;
}

function parseMP4(bytes) {
  const out = {};
  const decoder = new TextDecoder('utf-8');

  // Scan for iTunes ilst atoms directly (resilient even when scanning tail slice)
  const keys = {
    '\xa9nam': 'title',
    '\xa9ART': 'artist',
    '\xa9alb': 'album',
    '\xa9lyr': 'lyrics',
    'covr': 'cover'
  };

  for (let i = 0; i < bytes.length - 16; i++) {
    // Look for 'data' sub-atom right after a known 4-byte atom tag
    if (
      bytes[i + 8] === 0x64 &&
      bytes[i + 9] === 0x61 &&
      bytes[i + 10] === 0x74 &&
      bytes[i + 11] === 0x61
    ) {
      const atomName = ascii(bytes, i, 4);
      const field = keys[atomName];
      if (!field) continue;
      const dataSize = readUint32BE(bytes, i + 4);
      if (dataSize < 16 || i + 4 + dataSize > bytes.length) continue;
      const payloadStart = i + 20; // 4(atomName) + 4(dataSize) + 4('data') + 4(type) + 4(locale)
      const payloadEnd = i + 4 + dataSize;
      const payload = bytes.subarray(payloadStart, payloadEnd);

      if (field === 'cover' && !out.coverBlob) {
        const typeFlag = readUint32BE(bytes, i + 12);
        const mime = typeFlag === 14 ? 'image/png' : 'image/jpeg';
        out.coverBlob = new Blob([payload], { type: mime });
      } else if (field !== 'cover' && !out[field]) {
        out[field] = decoder.decode(payload).trim();
      }
      i = payloadEnd - 1;
    }
  }
  return out;
}

export async function resizeImageBlobToDataUrl(blob, maxSize = 512) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxSize / Math.max(img.width || maxSize, img.height || maxSize));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch {
        URL.revokeObjectURL(url);
        resolve('');
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve('');
    };
    img.src = url;
  });
}

function probeAudioDuration(file) {
  return new Promise((resolve) => {
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      audio.src = '';
      resolve(Number.isFinite(val) && val > 0 ? val : 0);
    };
    const timer = setTimeout(() => finish(0), 2500);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      clearTimeout(timer);
      finish(audio.duration);
    };
    audio.onerror = () => {
      clearTimeout(timer);
      finish(0);
    };
    audio.src = url;
  });
}

/**
 * Parses synced .LRC lyrics or falls back to plain text lines.
 * Returns { isSynced: boolean, lines: [{ time: number|null, text: string }] }
 */
export function parseLyrics(raw) {
  if (!raw || !raw.trim()) return { isSynced: false, lines: [] };
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  const timeRe = /\[(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\]/g;
  const synced = [];

  for (const line of rawLines) {
    const matches = [...line.matchAll(timeRe)];
    if (matches.length > 0) {
      const text = line.replace(timeRe, '').trim();
      for (const m of matches) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
        synced.push({ time: min * 60 + sec + frac, text: text || '♪' });
      }
    }
  }

  if (synced.length >= 2) {
    synced.sort((a, b) => a.time - b.time);
    return { isSynced: true, lines: synced };
  }

  return {
    isSynced: false,
    lines: rawLines.map((text) => ({ time: null, text }))
  };
}
