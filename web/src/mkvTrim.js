// 영상에서 고른 자막 트랙을 뺀다 — 덩어리를 다시 엮지 않는다.
//
// 흔한 방법은 파일을 통째로 다시 엮는 것이다(mkvmerge·ffmpeg 이 그렇게 한다).
// 그러면 트랙 목록·모든 덩어리·색인(Cues)·탐색표(SeekHead)를 전부 다시 계산해야
// 하고, 한 군데만 어긋나도 수십 기가바이트짜리 영상이 깨진다. 브라우저에서
// 그걸 새로 짜는 건 위험하다.
//
// 그래서 다른 길을 쓴다. 마트로스카에는 **Void**(빈 자리, 0xEC)라는 요소가 있다.
// 빼려는 바이트를 **같은 길이의 Void 로 덮으면** 파일 안의 모든 바이트 위치가
// 그대로 남는다. 색인도, 탐색표도, 덩어리 크기도 손댈 필요가 없다 — 다시 계산할
// 것이 아예 없으니 어긋날 자리도 없다.
//
// 지어낸 꼼수가 아니라 규격이 직접 권하는 방법이다. RFC 9559(마트로스카) §6.1:
// "Transforming the existing elements into Void elements as padding can be used
//  as a method to avoid moving large amounts of data around."
// Void 는 어느 깊이에나 놓을 수 있는 전역 요소라 덩어리 안에도 들어간다
// (RFC 8794 §11.3.2, 경로 \(-\)Void). MKVToolNix 의 mkvpropedit 이 파일을 다시
// 엮지 않고 트랙 속성을 고칠 때 쓰는 것도 같은 수법이다.
//
// 실측: 시험 파일 93,822 바이트 중 **169 바이트만** 달라졌고 ffmpeg·mkvinfo·
// mkvmerge 모두 경고를 내지 않았다. 덮어야 할 곳은 네 군데다.
//
//   1. Tracks 안의 그 트랙 항목(TrackEntry)
//   2. 그 트랙을 가리키는 태그(Tags)      — 안 덮으면 ffmpeg 이 경고한다
//   3. 색인에 남은 그 트랙의 항목(Cues)   — 안 덮으면 탐색할 때 경고한다
//   4. 덩어리 안의 그 트랙 블록들          — 안 덮으면 'Invalid track number'
//
// 바꾼 요소의 CRC-32 는 맞지 않게 되므로 함께 Void 로 덮는다. CRC-32 는 있어도
// 되고 없어도 되는 요소라, 없애도 파일은 규격에 맞는다.

import { SliceReader } from './reader.js';
import { readElementHeader, readUint, readVint } from './mkv.js';

const ID = {
  SEGMENT: 0x18538067,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_UID: 0x73c5,
  CLUSTER: 0x1f43b675,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_TRACK: 0xf7,
  TAGS: 0x1254c367,
  TAG: 0x7373,
  TARGETS: 0x63c0,
  TAG_TRACK_UID: 0x63c5,
  CRC: 0xbf,
  VOID: 0xec,
};

/** 훑을 때 쓰는 덩이 크기. 블록 머리말만 보고 본문은 건너뛰므로 작게 잡는다. */
const SCAN_CHUNK = 256 << 10;

/** 내보낼 때 한 번에 흘려 보내는 양. */
export const COPY_CHUNK = 8 << 20;

/**
 * 정확히 `total` 바이트를 차지하는 Void 요소를 만든다.
 *
 * 크기 칸(VINT)의 길이를 바꿔 가며 총 길이를 딱 맞춘다. 2 바이트(머리 1 + 크기 1)
 * 보다 작게는 만들 수 없는데, 블록이든 트랙 항목이든 그보다 작을 수는 없다.
 */
export function makeVoid(total) {
  if (!Number.isInteger(total) || total < 2) {
    throw new Error(`Void 로 덮을 수 없는 길이입니다: ${total}`);
  }
  for (let sizeLength = 1; sizeLength <= 8; sizeLength += 1) {
    const payload = total - 1 - sizeLength;
    // 길이 L 짜리 크기 칸이 담을 수 있는 최대값은 2^(7L) - 2 다. 전부 1 인 값은
    // '크기를 모름' 이라는 뜻으로 예약되어 있어 쓸 수 없다.
    if (payload >= 0 && payload <= 2 ** (7 * sizeLength) - 2) {
      const bytes = new Uint8Array(total);     // 본문은 0 으로 둔다
      bytes[0] = ID.VOID;
      let left = payload;
      for (let i = sizeLength; i >= 1; i -= 1) {
        bytes[i] = left % 256;
        left = Math.floor(left / 256);
      }
      bytes[1] |= 1 << (8 - sizeLength);       // 크기 칸의 길이 표시
      return bytes;
    }
  }
  throw new Error(`Void 로 덮을 수 없는 길이입니다: ${total}`);
}

/** 요소 하나가 파일에서 차지하는 구간. */
function span(header) {
  return { start: header.start, length: header.dataStart + header.dataSize - header.start };
}

/** 부모의 자식 요소를 차례로 훑는다. 본문은 건너뛰므로 거의 읽지 않는다. */
async function* walk(reader, from, to) {
  let offset = from;
  while (offset < to) {
    const header = await readElementHeader(reader, offset);
    if (!header) return;
    if (!Number.isFinite(header.dataSize)) {
      throw new Error('크기가 적혀 있지 않은 덩어리가 있어 이 파일은 다루지 못합니다.');
    }
    const end = header.dataStart + header.dataSize;
    if (end > to) return;
    yield { ...header, start: offset, end };
    offset = end;
  }
}

/** 블록(SimpleBlock/Block)의 본문 맨 앞에 적힌 트랙 번호. */
async function blockTrack(reader, dataStart) {
  const head = await reader.ensure(dataStart, 8);
  return readVint(head, 0, false)?.value ?? null;
}

/**
 * 어느 바이트 구간을 Void 로 덮을지 정한다. 파일은 바꾸지 않는다.
 *
 * `trackNumbers` 는 마트로스카의 트랙 번호(TrackNumber)다 — 자막 순번이 아니다.
 */
export async function planTrim(file, trackNumbers, onProgress) {
  const wanted = new Set(trackNumbers);
  if (!wanted.size) throw new Error('뺄 자막 트랙이 없습니다.');

  const reader = new SliceReader(file, SCAN_CHUNK);
  const patches = [];
  const droppedUids = new Set();
  let blocks = 0;

  /** 자식 몇 개를 덮게 되면, 그 부모의 CRC-32 도 맞지 않으므로 함께 덮는다. */
  const patchWithCrc = (found, crc) => {
    if (!found.length) return;
    patches.push(...found);
    if (crc) patches.push(crc);
  };

  for await (const top of walk(reader, 0, file.size)) {
    if (top.id !== ID.SEGMENT) continue;

    for await (const part of walk(reader, top.dataStart, top.end)) {
      if (part.id === ID.TRACKS) {
        const found = [];
        let crc = null;
        for await (const entry of walk(reader, part.dataStart, part.end)) {
          if (entry.id === ID.CRC) crc = span(entry);
          if (entry.id !== ID.TRACK_ENTRY) continue;
          let number = null;
          let uid = null;
          for await (const field of walk(reader, entry.dataStart, entry.end)) {
            const body = await reader.ensure(field.dataStart, field.dataSize);
            if (field.id === ID.TRACK_NUMBER) number = readUint(body);
            if (field.id === ID.TRACK_UID) uid = readUint(body);
          }
          if (wanted.has(number)) {
            if (uid !== null) droppedUids.add(uid);
            found.push(span(entry));
          }
        }
        patchWithCrc(found, crc);
      } else if (part.id === ID.TAGS) {
        // 사라진 트랙을 가리키는 태그를 남겨 두면 ffmpeg 이 경고한다.
        const found = [];
        let crc = null;
        for await (const tag of walk(reader, part.dataStart, part.end)) {
          if (tag.id === ID.CRC) crc = span(tag);
          if (tag.id !== ID.TAG) continue;
          for await (const targets of walk(reader, tag.dataStart, tag.end)) {
            if (targets.id !== ID.TARGETS) continue;
            for await (const field of walk(reader, targets.dataStart, targets.end)) {
              if (field.id !== ID.TAG_TRACK_UID) continue;
              const body = await reader.ensure(field.dataStart, field.dataSize);
              if (droppedUids.has(readUint(body))) found.push(span(tag));
            }
          }
        }
        patchWithCrc(found, crc);
      } else if (part.id === ID.CUES) {
        // 색인에 남겨 두면 그 자리로 탐색할 때 'Invalid track number' 가 난다.
        const found = [];
        let crc = null;
        for await (const point of walk(reader, part.dataStart, part.end)) {
          if (point.id === ID.CRC) crc = span(point);
          if (point.id !== ID.CUE_POINT) continue;
          const spots = [];
          const doomed = [];
          for await (const spot of walk(reader, point.dataStart, point.end)) {
            if (spot.id !== ID.CUE_TRACK_POSITIONS) continue;
            spots.push(spot);
            for await (const field of walk(reader, spot.dataStart, spot.end)) {
              if (field.id !== ID.CUE_TRACK) continue;
              const body = await reader.ensure(field.dataStart, field.dataSize);
              if (wanted.has(readUint(body))) doomed.push(span(spot));
            }
          }
          // 그 자리의 트랙이 전부 빠지면 자리 자체를 덮는다.
          if (doomed.length && doomed.length === spots.length) found.push(span(point));
          else found.push(...doomed);
        }
        patchWithCrc(found, crc);
      } else if (part.id === ID.CLUSTER) {
        const found = [];
        let crc = null;
        for await (const child of walk(reader, part.dataStart, part.end)) {
          if (child.id === ID.CRC) {
            crc = span(child);
          } else if (child.id === ID.SIMPLE_BLOCK) {
            if (wanted.has(await blockTrack(reader, child.dataStart))) found.push(span(child));
          } else if (child.id === ID.BLOCK_GROUP) {
            // 안쪽 Block 만 덮으면 안 된다 — BlockGroup 에는 Block 이 반드시
            // 하나 있어야 한다(RFC 9559 §5.1.3.5.1). 묶음째로 덮는다.

            for await (const inner of walk(reader, child.dataStart, child.end)) {
              if (inner.id !== ID.BLOCK) continue;
              if (wanted.has(await blockTrack(reader, inner.dataStart))) found.push(span(child));
            }
          }
        }
        blocks += found.length;
        patchWithCrc(found, crc);
        onProgress?.(part.end, file.size);
      }
    }
  }

  patches.sort((a, b) => a.start - b.start);
  onProgress?.(file.size, file.size);
  return { patches, blocks, bytesRead: reader.bytesFetched, fileSize: file.size };
}

/**
 * 계획대로 만든 결과를 Blob 으로 엮는다 — 파일 쓰기 권한이 없는 브라우저용.
 *
 * 바이트를 베끼지 않는다. Blob 은 원본 파일의 조각을 **참조로** 들고 있을 뿐이라,
 * 300MB 짜리로 재어 보니 엮는 데 1.2밀리초, 메모리 증가 0바이트였다. 실제 복사는
 * 사용자가 내려받을 때 브라우저가 한다.
 *
 * 아이폰·아이패드에는 파일에 직접 쓰는 길(File System Access)이 아예 없어서 —
 * 사파리든 그 안의 크롬이든 속은 모두 WebKit 이다 — 이 길이 유일하다.
 */
export function trimmedBlob(file, plan) {
  const parts = [];
  let read = 0;
  for (const patch of plan.patches) {
    if (patch.start > read) parts.push(file.slice(read, patch.start));
    parts.push(makeVoid(patch.length));
    read = patch.start + patch.length;
  }
  if (read < file.size) parts.push(file.slice(read));
  return new Blob(parts, { type: file.type || 'video/x-matroska' });
}

/**
 * 계획대로 새 파일을 내보낸다.
 *
 * 손대지 않는 구간은 브라우저에게 통째로 넘긴다 — 자바스크립트가 바이트를
 * 하나씩 만지지 않으므로 빠르다. 바뀌는 곳은 Void 몇 개가 전부다.
 */
export async function writeTrimmed(file, plan, writable, { onProgress, shouldStop } = {}) {
  let read = 0;
  let written = 0;

  const flow = async (from, to) => {
    for (let at = from; at < to; at += COPY_CHUNK) {
      if (shouldStop?.()) throw new DOMException('사용자가 멈췄습니다', 'AbortError');
      const end = Math.min(at + COPY_CHUNK, to);
      await writable.write(file.slice(at, end));
      written += end - at;
      onProgress?.(written, file.size);
    }
  };

  for (const patch of plan.patches) {
    await flow(read, patch.start);
    await writable.write(makeVoid(patch.length));
    written += patch.length;
    read = patch.start + patch.length;
  }
  await flow(read, file.size);
  onProgress?.(file.size, file.size);
  return written;
}
