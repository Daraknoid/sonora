/**
 * Streaming, zero-dependency ZIP reader for Sonora Bundle (.zip / .sonora.zip).
 * Reads only the Central Directory into memory and slices each STORED audio entry
 * directly from the File object so large libraries unpack smoothly on iOS Safari.
 */

const AUDIO_EXT_RE = /\.(mp3|m4a|aac|flac|wav|ogg|opus|mp4)$/i;

function guessAudioMime(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = {
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    flac: 'audio/flac',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    opus: 'audio/opus'
  };
  return map[ext] || 'audio/mpeg';
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Parses Central Directory of a ZIP File/Blob without loading the entire file into RAM.
 * Returns array of descriptors with lazy `.getBlob()` and `.getText()`.
 */
export async function parseZipBundle(file) {
  const fileSize = file.size;
  if (fileSize < 22) {
    throw new Error('Файл слишком маленький — это не ZIP-архив.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 in the last 65KB
  const tailSize = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailSize;
  const tailBuf = await file.slice(tailOffset, fileSize).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error('Не найден заголовок ZIP (EOCD). Проверь, что файл скачался полностью.');
  }

  const totalEntries = tailView.getUint16(eocdPos + 10, true);
  const cdSize = tailView.getUint32(eocdPos + 12, true);
  const cdOffset = tailView.getUint32(eocdPos + 16, true);

  if (cdOffset + cdSize > fileSize) {
    throw new Error('Архив повреждён или скачался не полностью.');
  }

  const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);

  const entries = [];
  let ptr = 0;

  for (let idx = 0; idx < totalEntries && ptr + 46 <= cdSize; idx++) {
    const sig = cdView.getUint32(ptr, true);
    if (sig !== 0x02014b50) break;

    const method = cdView.getUint16(ptr + 10, true);
    const compSize = cdView.getUint32(ptr + 20, true);
    const uncompSize = cdView.getUint32(ptr + 24, true);
    const nameLen = cdView.getUint16(ptr + 28, true);
    const extraLen = cdView.getUint16(ptr + 30, true);
    const commentLen = cdView.getUint16(ptr + 32, true);
    const localHeaderOffset = cdView.getUint32(ptr + 42, true);

    const name = decodeUtf8(cdBytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue;

    entries.push({
      name,
      method,
      compSize,
      uncompSize,
      localHeaderOffset,
      isAudio: AUDIO_EXT_RE.test(name),
      async getBlob(mimeType = '') {
        // Read 30-byte local file header to compute exact data start
        const lhBuf = await file.slice(localHeaderOffset, localHeaderOffset + 30).arrayBuffer();
        const lhView = new DataView(lhBuf);
        if (lhView.getUint32(0, true) !== 0x04034b50) {
          throw new Error(`Повреждённый элемент ZIP: ${name}`);
        }
        const lhNameLen = lhView.getUint16(26, true);
        const lhExtraLen = lhView.getUint16(28, true);
        const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
        const rawSlice = file.slice(dataStart, dataStart + compSize);

        const finalMime = mimeType || (AUDIO_EXT_RE.test(name) ? guessAudioMime(name) : 'application/octet-stream');

        if (method === 0) {
          // STORED: zero-copy slice!
          return finalMime ? rawSlice.slice(0, rawSlice.size, finalMime) : rawSlice;
        }
        if (method === 8) {
          if (typeof DecompressionStream === 'undefined') {
            throw new Error(`Сжатый элемент «${name}» не поддерживается этой версией браузера. Используй пакет Yandex2Sonora (STORED).`);
          }
          const ds = new DecompressionStream('deflate-raw');
          const stream = rawSlice.stream().pipeThrough(ds);
          const buf = await new Response(stream).arrayBuffer();
          return new Blob([buf], { type: finalMime });
        }
        throw new Error(`Неподдерживаемый метод сжатия ZIP (${method}) для ${name}`);
      },
      async getText() {
        const blob = await this.getBlob('text/plain; charset=utf-8');
        return blob.text();
      }
    });
  }

  return entries;
}
