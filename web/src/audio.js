// 영상에 든 소리 트랙 하나를 **다시 인코딩하지 않고** 꺼낸다.
//
// 소리는 영상·자막과 잘게 뒤섞여 들어 있다. 꺼낸다는 것은 그 조각들을 차례대로
// 골라 모아 소리만 든 파일로 다시 담는 일이다. 알맹이는 손대지 않으므로 음질이
// 떨어지지 않고, 90분짜리도 몇 초면 끝난다.
//
// **담는 법은 코덱마다 다르다.** 크게 세 갈래다.
//
//   1. 그냥 이어 붙이면 되는 것 — MP3·AC-3·E-AC-3·DTS·TrueHD.
//      조각마다 제 머리말을 달고 있어서 이어 붙인 것이 곧 온전한 파일이다.
//   2. 머리말을 하나 앞에 붙이는 것 — FLAC·PCM(WAV).
//      FLAC 은 마트로스카가 CodecPrivate 에 원래 머리말('fLaC'+STREAMINFO)을
//      통째로 넣어 두므로 그것을 그대로 앞에 붙인다. PCM 은 RIFF/WAVE 를 짓는다.
//   3. **조각마다 머리말을 붙여야 하는 것 — AAC.**
//      AAC 알맹이는 제 길이도 박자도 모르는 맨몸이라, 조각마다 7바이트짜리
//      ADTS 머리말을 씌워야 재생기가 읽는다. 머리말 재료는 CodecPrivate 에
//      든 AudioSpecificConfig 에서 뽑는다.
//
// 못 꺼내는 것도 있다. Opus·Vorbis 는 Ogg 로, ALAC 은 MP4 로 **다시 담아야**
// 하는데 그건 이어 붙이기가 아니라 새 그릇을 짓는 일이다. 할 수 있다고 해 놓고
// 안 열리는 파일을 주느니 못 한다고 적는 쪽을 골랐다.
//
// ## 조각을 어떻게 내보내나 — 재어 보고 정했다
//
// 처음에는 Blob 조각을 프레임마다 하나씩(머리말 + 파일 조각) 쌓아 한 번에
// 엮으려 했다. 파일 조각은 게으른 참조라 메모리를 안 쓰기 때문이다. 그런데
// 90분짜리 AAC 는 프레임이 25만 개다. 크로뮴에서 재어 보니 조각이 늘수록 값이
// 그보다 훨씬 빨리 뛴다 — 끝부분 1KB 를 읽는 데 조각 1만 개는 0.6초, 4만 개는
// 4초, 10만 개는 23초, 20만 개는 1분을 넘겨 끊었다. 쓸 수 없는 길이다.
//
// 그래서 **몇 메가씩 덩이로 묶는다.** 원본에서 덩이만큼 읽어 머리말을 끼워
// 넣은 다음 그 덩이를 Blob 으로 만들어 넘긴다. Blob 으로 만드는 순간 브라우저가
// 제 저장소(디스크)로 넘기므로 들고 있던 배열은 놓아 버릴 수 있다. 200MB 트랙도
// 조각 50개 남짓이고 메모리는 덩이 하나 크기로 평평하다.
//
// 저장할 폴더를 골라 둔 경우에는 아예 그 덩이를 바로 디스크로 흘려보낸다.

import { SliceReader, readAscii, u32 } from './reader.js';
import { readElementHeader, readUint, readVint } from './mkv.js';
import { boxes, findBox } from './mp4Cut.js';

/** 한 번에 묶어 내보내는 덩이. 너무 작으면 조각이 많아지고, 크면 메모리를 먹는다. */
export const OUTPUT_CHUNK = 4 << 20;

/** 훑을 때 쓰는 덩이. 블록 머리말만 보고 알맹이는 건너뛴다. */
const SCAN_CHUNK = 256 << 10;

const ID = {
  SEGMENT: 0x18538067,
  CLUSTER: 0x1f43b675,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
};

/**
 * 코덱마다 어떻게 담을지.
 *
 * `wrap` 가 'raw' 면 그냥 이어 붙이고, 'adts' 면 조각마다 머리말을 씌우고,
 * 'lead' 면 맨 앞에 머리말을 한 번 붙인다.
 */
const MKV_CODECS = {
  'A_AAC': { wrap: 'adts', ext: 'aac', mime: 'audio/aac', label: 'AAC' },
  'A_MPEG/L3': { wrap: 'raw', ext: 'mp3', mime: 'audio/mpeg', label: 'MP3' },
  'A_MPEG/L2': { wrap: 'raw', ext: 'mp2', mime: 'audio/mpeg', label: 'MP2' },
  'A_MPEG/L1': { wrap: 'raw', ext: 'mp1', mime: 'audio/mpeg', label: 'MP1' },
  'A_AC3': { wrap: 'raw', ext: 'ac3', mime: 'audio/ac3', label: 'AC-3' },
  'A_EAC3': { wrap: 'raw', ext: 'eac3', mime: 'audio/eac3', label: 'E-AC-3' },
  'A_DTS': { wrap: 'raw', ext: 'dts', mime: 'audio/vnd.dts', label: 'DTS' },
  'A_TRUEHD': { wrap: 'raw', ext: 'thd', mime: 'audio/true-hd', label: 'TrueHD' },
  'A_MLP': { wrap: 'raw', ext: 'mlp', mime: 'audio/mlp', label: 'MLP' },
  'A_FLAC': { wrap: 'lead', ext: 'flac', mime: 'audio/flac', label: 'FLAC' },
  'A_PCM/INT/LIT': { wrap: 'wav', ext: 'wav', mime: 'audio/wav', label: 'PCM' },
  'A_PCM/FLOAT/IEEE': { wrap: 'wav', ext: 'wav', mime: 'audio/wav', label: 'PCM(실수)', float: true },
};

/** 이어 붙이기로는 못 꺼내는 것. 까닭을 적어 둔다 — 그냥 '안 됨' 은 쓸모가 없다. */
const MKV_REFUSED = {
  'A_OPUS': 'Opus 는 Ogg 로 다시 담아야 해서 아직 못 꺼냅니다',
  'A_VORBIS': 'Vorbis 는 Ogg 로 다시 담아야 해서 아직 못 꺼냅니다',
  'A_ALAC': 'ALAC 은 MP4 로 다시 담아야 해서 아직 못 꺼냅니다',
  'A_PCM/INT/BIG': '빅엔디언 PCM 은 아직 못 꺼냅니다',
  'A_REAL': 'RealAudio 는 아직 못 꺼냅니다',
};

/** MP4 쪽은 상자 이름(stsd 의 네 글자)으로 가린다. */
const MP4_CODECS = {
  'ac-3': { wrap: 'raw', ext: 'ac3', mime: 'audio/ac3', label: 'AC-3' },
  'ec-3': { wrap: 'raw', ext: 'eac3', mime: 'audio/eac3', label: 'E-AC-3' },
  'dtsc': { wrap: 'raw', ext: 'dts', mime: 'audio/vnd.dts', label: 'DTS' },
  'dtsh': { wrap: 'raw', ext: 'dts', mime: 'audio/vnd.dts', label: 'DTS-HD' },
  'dtse': { wrap: 'raw', ext: 'dts', mime: 'audio/vnd.dts', label: 'DTS Express' },
  '.mp3': { wrap: 'raw', ext: 'mp3', mime: 'audio/mpeg', label: 'MP3' },
};

/** 'mp4a' 상자의 esds 에 적힌 종류 번호(MP4RA 등록부) → 담는 법. */
const MP4A_TYPES = {
  0x40: MKV_CODECS.A_AAC,
  0x66: MKV_CODECS.A_AAC, 0x67: MKV_CODECS.A_AAC, 0x68: MKV_CODECS.A_AAC,
  0x69: MKV_CODECS['A_MPEG/L3'], 0x6b: MKV_CODECS['A_MPEG/L3'],
  0xa5: MKV_CODECS.A_AC3, 0xa6: MKV_CODECS.A_EAC3, 0xa9: MKV_CODECS.A_DTS,
};

const MP4_REFUSED = {
  'Opus': 'Opus 는 Ogg 로 다시 담아야 해서 아직 못 꺼냅니다',
  'alac': 'ALAC 은 MP4 로 다시 담아야 해서 아직 못 꺼냅니다',
  'fLaC': 'MP4 안의 FLAC 은 아직 못 꺼냅니다',
};

/**
 * 이 소리 트랙을 꺼낼 수 있나. 못 하면 **왜 못 하는지** 같이 돌려준다.
 *
 * 화면에서 단추를 흐리게 할지 정하는 데 쓴다. 눌러 본 다음 실패를 알려 주는
 * 것보다 누르기 전에 적어 두는 쪽이 낫다.
 */
export function audioSupport(track) {
  if (!track || track.kind !== 'audio') return { ok: false, why: '소리 트랙이 아닙니다' };
  const id = track.codecId || '';

  if (track.encoding === 'other') {
    return { ok: false, why: '압축되거나 암호가 걸린 트랙이라 아직 못 꺼냅니다' };
  }
  if (id.startsWith('A_AAC')) return { ok: true, format: MKV_CODECS['A_AAC'] };
  for (const [prefix, why] of Object.entries(MKV_REFUSED)) {
    if (id === prefix || id.startsWith(`${prefix}/`)) return { ok: false, why };
  }
  if (MKV_CODECS[id]) return { ok: true, format: MKV_CODECS[id] };

  // MP4 쪽은 structure.js 가 상자 이름을 그대로 codecId 에 담아 둔다.
  if (MP4_REFUSED[id]) return { ok: false, why: MP4_REFUSED[id] };
  if (id === 'mp4a') {
    // 'mp4a' 는 AAC 만의 이름이 아니다. 속에 든 것은 esds 의 종류 번호가 정한다.
    const format = MP4A_TYPES[track.objectType];
    if (format) return { ok: true, format };
    return { ok: false, why: '무슨 소리인지 적혀 있지 않아 못 꺼냅니다' };
  }
  if (MP4_CODECS[id]) return { ok: true, format: MP4_CODECS[id] };

  return { ok: false, why: `${track.codec || id || '이 코덱'} 은(는) 아직 못 꺼냅니다` };
}

/* ───────────────────────── AAC 의 ADTS 머리말 ───────────────────────── */

/** ADTS 가 아는 표본율. 자리 번호로 적는다. */
const ADTS_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350,
];

/**
 * AudioSpecificConfig 에서 ADTS 머리말 재료를 뽑는다.
 *
 * 앞에서부터 비트로 읽는다 — 5비트 종류, 4비트 표본율 자리, 4비트 채널 수.
 * 종류가 31 이면 6비트를 더 읽어 32 를 더하고, 표본율 자리가 15 면 24비트짜리
 * 숫자가 바로 따라온다.
 *
 * HE-AAC(종류 5·29)는 알맹이 자체는 LC 라서 **종류를 2(LC)로 적고 밑바탕
 * 표본율을 쓴다.** 그렇게 해야 재생기가 연다. 종류 5 를 그대로 적으면 ADTS
 * 에는 그런 자리가 없어 깨진다.
 */
export function parseAudioConfig(config) {
  if (!config || config.length < 2) return null;
  let bit = 0;
  const take = (count) => {
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      const byte = config[(bit + i) >> 3];
      if (byte === undefined) return null;
      value = (value << 1) | ((byte >> (7 - ((bit + i) & 7))) & 1);
    }
    bit += count;
    return value;
  };

  let objectType = take(5);
  if (objectType === 31) objectType = 32 + take(6);
  let rateIndex = take(4);
  let sampleRate = rateIndex === 15 ? take(24) : ADTS_RATES[rateIndex];
  const channels = take(4);

  // SBR·PS 는 겉이고 속은 LC 다. 겉 표본율은 두 배라 그대로 쓰면 반 속도로 난다.
  if (objectType === 5 || objectType === 29) objectType = 2;

  // ADTS 의 종류 칸은 2비트라 1~4 만 적을 수 있다. xHE-AAC(42) 같은 것을 LC 라고
  // 적으면 열리지 않는 파일이 나온다. 채널 0 은 '알맹이 안에 따로 적음' 이라
  // 머리말만으로는 옮길 수 없다. 둘 다 속이지 않고 못 한다고 한다.
  if (!(objectType >= 1 && objectType <= 4)) return null;
  if (!(channels >= 1 && channels <= 7)) return null;
  if (rateIndex === 15) {
    const found = ADTS_RATES.indexOf(sampleRate);
    if (found < 0) return null;             // ADTS 에 적을 자리가 없는 표본율
    rateIndex = found;
  }
  if (sampleRate === undefined) return null;
  return { objectType, rateIndex, channels, sampleRate };
}

/**
 * 알맹이 길이가 `payload` 인 조각의 ADTS 머리말 7바이트.
 *
 * 오류 검사(CRC)는 달지 않는다 — 달면 9바이트가 되고 값도 계산해야 하는데,
 * 없어도 되는 칸이라 '없음' 으로 적는 쪽이 간단하고 안전하다.
 */
export function adtsHeader(config, payload, into, at = 0) {
  const total = payload + 7;
  if (total > 0x1fff) throw new Error(`ADTS 로 담기엔 조각이 너무 큽니다: ${payload}바이트`);
  const bytes = into || new Uint8Array(7);
  bytes[at] = 0xff;
  bytes[at + 1] = 0xf1;                                     // 동기 신호 + MPEG-4, CRC 없음
  bytes[at + 2] = ((config.objectType - 1) << 6)
    | (config.rateIndex << 2)
    | ((config.channels >> 2) & 1);
  bytes[at + 3] = ((config.channels & 3) << 6) | ((total >> 11) & 3);
  bytes[at + 4] = (total >> 3) & 0xff;
  bytes[at + 5] = ((total & 7) << 5) | 0x1f;                // 버퍼 여유를 '모름'(0x7FF)으로
  bytes[at + 6] = 0xfc;
  return bytes;
}

/* ───────────────────────── PCM 의 WAV 머리말 ───────────────────────── */

/**
 * RIFF/WAVE 머리말 44바이트.
 *
 * 크기 칸이 32비트라 4GB 를 넘기면 담을 수 없다. 넘치면 거짓말을 적느니
 * 못 한다고 알린다.
 */
export function wavHeader({ sampleRate, channels, bitDepth, float }, dataSize) {
  if (dataSize + 36 > 0xffffffff) {
    throw new Error('WAV 는 4GB 를 넘길 수 없습니다. 길이를 잘라 주세요.');
  }
  const bytes = new Uint8Array(44);
  const view = new DataView(bytes.buffer);
  const ascii = (text, at) => { for (let i = 0; i < text.length; i += 1) bytes[at + i] = text.charCodeAt(i); };
  const blockAlign = channels * (bitDepth / 8);

  ascii('RIFF', 0);
  view.setUint32(4, dataSize + 36, true);
  ascii('WAVE', 8);
  ascii('fmt ', 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, float ? 3 : 1, true);                  // 3 = 실수, 1 = 정수
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  ascii('data', 36);
  view.setUint32(40, dataSize, true);
  return bytes;
}

/* ───────────────────────── 조각 자리 찾기 (마트로스카) ───────────────────────── */

/**
 * 블록 하나에서 알맹이 조각들의 자리를 읽는다. **겹쌓기(lacing)를 푼다.**
 *
 * 소리는 한 블록에 조각 여럿을 겹쌓아 넣는 일이 흔하다. 자막은 그런 일이 없어
 * 기존 읽개는 겹쌓기를 다루지 않는데, 소리에서 그대로 쓰면 조각 여럿이 한
 * 덩어리로 붙어 나와 ADTS 머리말이 엉뚱한 자리에 박힌다.
 *
 * 쌓는 방식이 네 가지다(깃발 바이트의 0x06 자리):
 *   0x00 없음 · 0x02 Xiph(255 를 이어 더함) · 0x06 EBML(첫 길이 뒤로는 차이값)
 *   · 0x04 고정(똑같이 n 등분)
 */
export function laceSpans(block, headerLength, payloadStart, payloadSize) {
  const flags = block[headerLength + 2];
  const lacing = flags & 0x06;
  if (lacing === 0x00) return [{ offset: payloadStart, size: payloadSize }];

  // 겹쌓기가 있으면 알맹이 맨 앞에 '조각 수 - 1' 이 한 바이트로 적혀 있다.
  const laceStart = headerLength + 3;
  const count = block[laceStart] + 1;
  let at = laceStart + 1;
  const sizes = [];

  if (lacing === 0x04) {                                    // 고정 — 똑같이 나눈다
    const each = (payloadSize - 1) / count;
    if (!Number.isInteger(each)) throw new Error('고정 겹쌓기의 크기가 나누어떨어지지 않습니다.');
    for (let i = 0; i < count; i += 1) sizes.push(each);
  } else if (lacing === 0x02) {                             // Xiph — 255 를 이어 더함
    for (let i = 0; i < count - 1; i += 1) {
      let size = 0;
      for (;;) {
        const byte = block[at];
        at += 1;
        size += byte;
        if (byte !== 255) break;
      }
      sizes.push(size);
    }
  } else {                                                  // EBML — 첫 길이, 뒤는 차이값
    const first = readVint(block, at, false);
    if (!first) throw new Error('EBML 겹쌓기를 읽지 못했습니다.');
    at += first.length;
    sizes.push(first.value);
    for (let i = 1; i < count - 1; i += 1) {
      const delta = readVint(block, at, false);
      if (!delta) throw new Error('EBML 겹쌓기를 읽지 못했습니다.');
      at += delta.length;
      // 차이값은 부호가 있다 — 길이에 따라 한가운데를 0 으로 본다.
      const bias = (1 << (7 * delta.length - 1)) - 1;
      sizes.push(sizes[i - 1] + (delta.value - bias));
    }
  }

  // 알맹이 구간 안에서 겹쌓기 표가 먹은 바이트. 표가 끝난 자리부터 조각이 온다.
  const tableBytes = at - (headerLength + 3);
  if (lacing !== 0x04) {
    // 마지막 조각 크기는 적혀 있지 않다. 남은 전부가 그것이다.
    const used = sizes.reduce((sum, size) => sum + size, 0);
    sizes.push(payloadSize - tableBytes - used);
  }

  let cursor = payloadStart + tableBytes;
  return sizes.map((size) => {
    const span = { offset: cursor, size };
    cursor += size;
    return span;
  });
}

/**
 * 마트로스카를 훑어 그 트랙의 조각 자리를 모은다.
 *
 * 알맹이는 읽지 않는다 — 블록 머리말 몇 바이트만 보고 남의 트랙이면 지나간다.
 * 겹쌓인 블록일 때만 그 블록의 겹쌓기 표를 읽는다.
 */
async function scanMkv(file, trackNumber, onProgress) {
  const reader = new SliceReader(file, SCAN_CHUNK);
  const spans = [];
  let bytes = 0;
  let offset = 0;
  let clusterEnd = 0;
  let inside = false;

  const takeBlock = async (element) => {
    const head = await reader.ensure(element.dataStart, Math.min(16, element.dataSize));
    const track = readVint(head, 0, false);
    if (!track || track.value !== trackNumber) return;

    const payloadStart = element.dataStart + track.length + 3;
    const payloadSize = element.dataSize - track.length - 3;
    if (payloadSize <= 0) return;

    const flags = head[track.length + 2];
    if ((flags & 0x06) === 0) {
      spans.push({ offset: payloadStart, size: payloadSize });
      bytes += payloadSize;
      return;
    }
    // 겹쌓인 블록만 통째로 읽는다 — 겹쌓기 표가 얼마나 긴지 미리 알 수 없다.
    const whole = await reader.ensure(element.dataStart, element.dataSize);
    for (const span of laceSpans(whole, track.length, payloadStart, payloadSize)) {
      if (span.size <= 0) continue;
      spans.push(span);
      bytes += span.size;
    }
  };

  while (offset < reader.size) {
    const element = await readElementHeader(reader, offset);
    if (!element) break;

    if (element.id === ID.SEGMENT) { offset = element.dataStart; continue; }
    if (element.id === ID.CLUSTER) {
      inside = true;
      clusterEnd = Number.isFinite(element.dataSize) ? element.dataStart + element.dataSize : reader.size;
      offset = element.dataStart;
      continue;
    }
    if (inside && offset >= clusterEnd) inside = false;

    if (inside) {
      if (element.id === ID.SIMPLE_BLOCK) {
        await takeBlock(element);
      } else if (element.id === ID.BLOCK_GROUP) {
        const groupEnd = element.dataStart + element.dataSize;
        let inner = element.dataStart;
        while (inner < groupEnd) {
          const child = await readElementHeader(reader, inner);
          if (!child) break;
          if (child.id === ID.BLOCK) await takeBlock(child);
          inner = child.dataStart + child.dataSize;
        }
        offset = groupEnd;
        if (onProgress) onProgress(offset, reader.size);
        continue;
      }
      offset = element.dataStart + element.dataSize;
      if (onProgress) onProgress(offset, reader.size);
      continue;
    }

    offset = element.dataStart + Math.min(element.dataSize, reader.size - element.dataStart);
  }

  return { spans, bytes, bytesFetched: reader.bytesFetched };
}

/* ───────────────────────── 조각 자리 찾기 (MP4) ───────────────────────── */

/**
 * MP4 의 표를 풀어 그 트랙의 표본 자리를 모은다.
 *
 * MP4 는 마트로스카와 달리 **표가 따로 있다.** 어디에 몇 개씩 묶여 있는지
 * (stsc), 묶음이 파일 어디서 시작하는지(stco/co64), 표본마다 몇 바이트인지
 * (stsz) 를 맞춰 보면 훑지 않고도 자리를 다 안다. 그래서 파일을 지나갈 필요가
 * 없고 moov 만 읽으면 된다.
 */
export function mp4Spans(bytes, stbl) {
  const stsz = findBox(bytes, stbl.dataStart, stbl.end, 'stsz');
  const stsc = findBox(bytes, stbl.dataStart, stbl.end, 'stsc');
  const stco = findBox(bytes, stbl.dataStart, stbl.end, 'stco')
    || findBox(bytes, stbl.dataStart, stbl.end, 'co64');
  if (!stsz || !stsc || !stco) throw new Error('MP4 표본 표가 모자랍니다.');

  const uniform = u32(bytes, stsz.dataStart + 4);
  const sampleCount = u32(bytes, stsz.dataStart + 8);
  const sizeAt = (index) => (uniform || u32(bytes, stsz.dataStart + 12 + index * 4));

  const wide = readAscii(bytes.subarray(stco.start + 4, stco.start + 8)) === 'co64';
  const chunkCount = u32(bytes, stco.dataStart + 4);
  const chunkAt = (index) => (wide
    ? u32(bytes, stco.dataStart + 8 + index * 8) * 4294967296 + u32(bytes, stco.dataStart + 12 + index * 8)
    : u32(bytes, stco.dataStart + 8 + index * 4));

  // stsc 는 '몇 번째 묶음부터 한 묶음에 몇 개' 식으로 줄여 적혀 있다. 펼친다.
  const runs = [];
  const runCount = u32(bytes, stsc.dataStart + 4);
  for (let i = 0; i < runCount; i += 1) {
    const at = stsc.dataStart + 8 + i * 12;
    runs.push({ first: u32(bytes, at), perChunk: u32(bytes, at + 4) });
  }

  const spans = [];
  let sample = 0;
  let total = 0;
  for (let chunk = 0; chunk < chunkCount && sample < sampleCount; chunk += 1) {
    let perChunk = runs[0]?.perChunk ?? 0;
    for (const run of runs) if (chunk + 1 >= run.first) perChunk = run.perChunk;

    let cursor = chunkAt(chunk);
    for (let i = 0; i < perChunk && sample < sampleCount; i += 1, sample += 1) {
      const size = sizeAt(sample);
      spans.push({ offset: cursor, size });
      cursor += size;
      total += size;
    }
  }
  return { spans, bytes: total };
}

/**
 * mp4a 의 esds 에서 종류 번호와 AudioSpecificConfig 를 꺼낸다.
 *
 * 자식 상자가 시작하는 자리가 판마다 다르다. 퀵타임(MOV)의 1판은 16바이트,
 * 2판은 36바이트가 더 있고, esds 를 'wave' 상자 안에 한 겹 더 싸 둔다.
 */
export function esdsConfig(bytes, entry) {
  const version = (bytes[entry.dataStart + 8] << 8) | bytes[entry.dataStart + 9];
  const from = entry.dataStart + 28 + ({ 1: 16, 2: 36 }[version] ?? 0);
  let esds = findBox(bytes, from, entry.end, 'esds');
  if (!esds) {
    const wave = findBox(bytes, from, entry.end, 'wave');
    esds = wave && findBox(bytes, wave.dataStart, wave.end, 'esds');
  }
  if (!esds) return null;

  let at = esds.dataStart + 4;                              // 판·깃발 4바이트
  const skipLength = () => { while (bytes[at] & 0x80) at += 1; at += 1; };

  if (bytes[at] !== 0x03) return null;                      // ES_Descriptor
  at += 1; skipLength();
  at += 2;                                                  // ES_ID
  const flags = bytes[at]; at += 1;
  if (flags & 0x80) at += 2;                                // 흐름 의존
  if (flags & 0x40) at += bytes[at] + 1;                    // URL
  if (flags & 0x20) at += 2;                                // OCR

  if (bytes[at] !== 0x04) return null;                      // DecoderConfigDescriptor
  at += 1; skipLength();
  const objectType = bytes[at];
  at += 13;                                                 // 종류·흐름·버퍼·비트율

  // MP3 처럼 따로 설정이 없는 소리도 있다.
  if (at >= esds.end || bytes[at] !== 0x05) return { objectType, config: null };
  at += 1;
  let length = 0;
  for (;;) { const byte = bytes[at]; at += 1; length = (length << 7) | (byte & 0x7f); if (!(byte & 0x80)) break; }
  return { objectType, config: bytes.slice(at, at + length) };
}

/* ───────────────────────── 꺼낼 계획 세우기 ───────────────────────── */

/**
 * 소리 트랙 하나를 꺼낼 계획을 세운다.
 *
 * 계획에는 조각 자리와 머리말 재료만 담는다. 알맹이는 내보낼 때 비로소 읽는다.
 *
 * @param file    원본 파일
 * @param structure  readStructure 가 읽어 둔 속
 * @param trackId    꺼낼 트랙의 id (structure.tracks 의 id)
 */
export async function planAudio(file, structure, trackId, onProgress) {
  const track = structure.tracks.find((entry) => entry.id === trackId);
  if (!track) throw new Error('그런 트랙이 없습니다.');

  const support = audioSupport(track);
  if (!support.ok) throw new Error(support.why);
  const format = support.format;

  const plan = {
    label: format.label,
    ext: format.ext,
    mime: format.mime,
    wrap: format.wrap,
    lead: null,
    config: null,
    // 조각마다 떼어 둔 앞머리(머리말 떼기 압축). 내보낼 때 도로 붙인다.
    prefix: track.strippedHeader ?? new Uint8Array(0),
    spans: [],
    bytes: 0,
    bytesFetched: 0,
  };

  // container 는 'mp4'·'mkv' 처럼 소문자로 들어온다. 화면에만 대문자로 보인다.
  if (String(structure.container).toLowerCase() === 'mp4') {
    const { spans, bytes } = await mp4AudioSpans(file, track);
    plan.spans = spans;
    plan.bytes = bytes;
  } else {
    const found = await scanMkv(file, track.id, onProgress);
    plan.spans = found.spans;
    plan.bytes = found.bytes;
    plan.bytesFetched = found.bytesFetched;
  }

  if (!plan.spans.length) {
    throw new Error('이 트랙에서 소리 조각을 찾지 못했습니다. 조각으로 쪼개진 MP4 일 수 있습니다.');
  }
  plan.bytes += plan.spans.length * plan.prefix.length;

  if (format.wrap === 'adts') {
    const config = parseAudioConfig(track.codecPrivate);
    if (!config) throw new Error('AAC 설정을 읽지 못해 ADTS 머리말을 지을 수 없습니다.');
    plan.config = config;
    plan.bytes += plan.spans.length * 7;
  } else if (format.wrap === 'lead') {
    if (!track.codecPrivate?.length) throw new Error('FLAC 머리말이 파일에 없습니다.');
    plan.lead = track.codecPrivate;
    plan.bytes += plan.lead.length;
  } else if (format.wrap === 'wav') {
    if (!track.audio?.bitDepth) throw new Error('PCM 의 비트 수가 파일에 적혀 있지 않습니다.');
    plan.lead = wavHeader({
      sampleRate: Math.round(track.audio.sampleRate),
      channels: track.audio.channels,
      bitDepth: track.audio.bitDepth,
      float: Boolean(format.float),
    }, plan.bytes);
    plan.bytes += plan.lead.length;
  }

  return plan;
}

/** MP4 에서 그 트랙의 표본 자리와 코덱 설정을 찾는다. */
async function mp4AudioSpans(file, track) {
  const reader = new SliceReader(file, 1 << 16);
  let at = 0;
  let moov = null;
  while (at < file.size) {
    const head = await reader.read(at, 16);
    if (head.length < 8) break;
    let size = u32(head, 0);
    const type = readAscii(head.subarray(4, 8));
    let dataStart = at + 8;
    if (size === 1) { size = u32(head, 8) * 4294967296 + u32(head, 12); dataStart = at + 16; }
    if (size === 0) size = file.size - at;
    if (type === 'moov') { moov = { start: at, dataStart, end: at + size }; break; }
    at += size;
  }
  if (!moov) throw new Error('MP4 에서 moov 를 찾지 못했습니다.');

  // moov 를 통째로 읽었으므로 그 안의 자리는 0 부터 센다. 다만 stco 에 적힌
  // 묶음 자리는 **파일 처음부터** 센 값이라 그대로 쓴다.
  const bytes = await reader.read(moov.start, moov.end - moov.start);
  const root = { dataStart: moov.dataStart - moov.start, end: moov.end - moov.start };

  for (const trak of boxes(bytes, root.dataStart, root.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = findBox(bytes, trak.dataStart, trak.end, 'tkhd');
    if (!tkhd) continue;
    const version = bytes[tkhd.dataStart];
    const id = u32(bytes, tkhd.dataStart + (version === 1 ? 20 : 12));
    if (id !== track.id) continue;

    const mdia = findBox(bytes, trak.dataStart, trak.end, 'mdia');
    const minf = mdia && findBox(bytes, mdia.dataStart, mdia.end, 'minf');
    const stbl = minf && findBox(bytes, minf.dataStart, minf.end, 'stbl');
    if (!stbl) throw new Error('MP4 표본 표를 찾지 못했습니다.');
    return mp4Spans(bytes, stbl);
  }
  throw new Error('MP4 에서 그 트랙을 찾지 못했습니다.');
}

/* ───────────────────────── 내보내기 ───────────────────────── */

/**
 * 계획대로 조각을 묶어 덩이째 넘긴다.
 *
 * 덩이 하나가 `OUTPUT_CHUNK` 를 넘으면 `emit` 을 부르고 비운다. 부르는 쪽은
 * 그것을 디스크로 흘려보내거나 Blob 으로 굳혀 쌓는다.
 */
async function pour(file, plan, emit, { onProgress, shouldStop } = {}) {
  const reader = new SliceReader(file, OUTPUT_CHUNK);
  let buffer = new Uint8Array(OUTPUT_CHUNK + (1 << 16));
  let filled = 0;
  let done = 0;

  const flush = async () => {
    if (!filled) return;
    await emit(buffer.subarray(0, filled));
    buffer = new Uint8Array(buffer.length);                 // 넘긴 것은 놓아 준다
    filled = 0;
  };
  const put = async (chunk) => {
    if (filled + chunk.length > buffer.length) await flush();
    if (chunk.length > buffer.length) { await emit(chunk.slice()); return; }
    buffer.set(chunk, filled);
    filled += chunk.length;
  };

  if (plan.lead) await put(plan.lead);

  const header = plan.wrap === 'adts' ? new Uint8Array(7) : null;
  for (const span of plan.spans) {
    if (shouldStop?.()) throw new DOMException('사용자가 멈췄습니다', 'AbortError');
    if (header) {
      adtsHeader(plan.config, span.size + plan.prefix.length, header);
      await put(header);
    }
    if (plan.prefix.length) await put(plan.prefix);
    // 같은 자리를 두 번 읽지 않도록, 읽개가 들고 있는 덩이를 그대로 쓴다.
    const data = span.size > OUTPUT_CHUNK
      ? await reader.read(span.offset, span.size)
      : await reader.ensure(span.offset, span.size);
    await put(data);
    done += span.size;
    if (onProgress) onProgress(done, plan.bytes);
  }
  await flush();
}

/**
 * 꺼낸 소리를 Blob 으로 돌려준다.
 *
 * 덩이마다 Blob 으로 굳혀 쌓는다. 굳히는 순간 브라우저가 제 저장소로 넘기므로
 * 들고 있는 메모리는 덩이 하나 크기로 평평하다.
 */
export async function audioBlob(file, plan, options) {
  const pieces = [];
  await pour(file, plan, (chunk) => { pieces.push(new Blob([chunk])); }, options);
  return new Blob(pieces, { type: plan.mime });
}

/** 골라 둔 폴더가 있으면 디스크로 바로 흘려보낸다. 닫는 것은 부른 쪽이 한다. */
export async function writeAudio(file, plan, writable, options) {
  await pour(file, plan, (chunk) => writable.write(chunk), options);
}
