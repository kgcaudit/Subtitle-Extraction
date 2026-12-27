// 마트로스카를 고칠 때 **위치 값들을 한꺼번에 맞춘다.**
//
// 파일 가운데를 빼거나 끼우면 그 뒤의 모든 것이 밀린다. 밀린 자리를 적어 둔
// 곳은 셋뿐이다 — 차례표(SeekHead), 색인(Cues), 세그먼트 크기. 고치는 쪽
// (뒤 자르기·이름 고치기·챕터 넣기)은 '무엇을 바꿨나' 만 넘기면 되고, 여기서
// 그 셋을 맞춘다.
//
// 위치 값은 **같은 자리 수로** 다시 적는다. 길이가 바뀌면 그 자체가 또 자리를
// 밀기 때문이다. 드물게 자리 수가 모자라면(65,500 → 65,600 이 두 바이트를
// 넘는 식) 그 항목만 비운다. 탐색점 하나를 잃을 뿐 틀린 자리를 가리키지 않는다.

import { SliceReader } from './reader.js';
import { readUint } from './mkv.js';
import { blankCrc, makeVoidBytes, readHead, sizeBytes, uintBytes, walk } from './mkvCut.js';

export const ID = {
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74, SEEK: 0x4dbb, SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966, TIMESTAMP_SCALE: 0x2ad7b1, DURATION: 0x4489, TITLE: 0x7ba9,
  TRACKS: 0x1654ae6b, TRACK_ENTRY: 0xae, TRACK_NUMBER: 0xd7, TRACK_TYPE: 0x83,
  FLAG_DEFAULT: 0x88, FLAG_FORCED: 0x55aa, NAME: 0x536e,
  LANGUAGE: 0x22b59c, LANGUAGE_IETF: 0x22b59d,
  CHAPTERS: 0x1043a770, EDITION: 0x45b9, CHAPTER_ATOM: 0xb6, CHAPTER_UID: 0x73c4,
  CHAPTER_START: 0x91, CHAPTER_END: 0x92, CHAPTER_HIDDEN: 0x98,
  CHAPTER_DISPLAY: 0x80, CHAP_STRING: 0x85, CHAP_LANGUAGE: 0x437c,
  TAGS: 0x1254c367, TAG: 0x7373, TARGETS: 0x63c0, SIMPLE_TAG: 0x67c8,
  TAG_NAME: 0x45a3, TAG_STRING: 0x4487,
  CLUSTER: 0x1f43b675, TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3, BLOCK_GROUP: 0xa0, BLOCK: 0xa1, BLOCK_DURATION: 0x9b,
  CUES: 0x1c53bb6b, CUE_POINT: 0xbb, CUE_TIME: 0xb3,
  CUE_TRACK_POSITIONS: 0xb7, CUE_CLUSTER_POSITION: 0xf1,
  CRC: 0xbf, VOID: 0xec,
};

const SCAN_CHUNK = 256 << 10;

/** 세그먼트와 그 바로 아래 부분들. 덩어리 속은 들여다보지 않는다. */
export async function openSegment(file, onProgress) {
  const reader = new SliceReader(file, SCAN_CHUNK);
  let segment = null;
  for await (const top of walk(reader, 0, file.size)) {
    if (top.id === ID.SEGMENT) { segment = top; break; }
  }
  if (!segment) {
    throw new Error('크기가 적혀 있지 않은 MKV·WebM(실시간 녹화본 등)이라 고칠 수 없습니다.');
  }
  const parts = [];
  let at = segment.dataStart;
  for await (const part of walk(reader, segment.dataStart, segment.end)) {
    parts.push(part);
    at = part.end;
    if (part.id === ID.CLUSTER) onProgress?.(part.end, file.size);
  }
  // 가운데서 걸음이 끊기면 그 뒤는 못 본 것이다. 모른 채 고치면 파일이 망가진다.
  if (at !== segment.end) throw new Error('파일 가운데가 끊겨 있어 고칠 수 없습니다.');
  return { reader, segment, parts };
}

export const bodyOf = (reader, head) => reader.ensure(head.dataStart, head.dataSize);

export const voidEdit = (head) => ({
  start: head.start, length: head.end - head.start, bytes: makeVoidBytes(head.end - head.start),
});

/**
 * 바꾼 것(edits)에 맞춰 차례표·색인·세그먼트 크기를 고친 **온전한 목록**을 낸다.
 *
 * `cueGone(눈금)` 이 참이면 그 시각의 색인을 비운다. `dead` 에 든 자리를 가리키던
 * 차례표 항목도 비운다(통째로 없앤 부분).
 */
export async function settle({ reader, segment, parts }, edits, { cueGone, dead = new Set() } = {}) {
  const base = [...edits].sort((a, b) => a.start - b.start);
  const out = [...base];
  const total = base.reduce((sum, edit) => sum + edit.bytes.length - edit.length, 0);

  const ends = [];
  const sums = [];
  let sum = 0;
  for (const edit of base) {
    sum += edit.bytes.length - edit.length;
    ends.push(edit.start + edit.length);
    sums.push(sum);
  }
  /** 옛 자리 → 새 자리. 그 자리가 사라졌으면 null. */
  const moved = (position) => {
    let low = 0;
    let high = ends.length;                      // 끝이 position 이하인 고침의 수
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ends[mid] <= position) low = mid + 1; else high = mid;
    }
    const next = base[low];
    if (next && next.bytes.length === 0 && next.start <= position) return null;
    return position + (low ? sums[low - 1] : 0);
  };
  const untouched = (part) => !base.some((edit) => edit.length > 0
    && edit.start < part.end && edit.start + edit.length > part.start);

  /** 위치 한 칸을 고친다. 못 고치면 false — 부른 쪽이 항목을 비운다. */
  const patchPosition = async (field, list) => {
    const old = segment.dataStart + readUint(await bodyOf(reader, field));
    const now = dead.has(old) ? null : moved(old);
    if (now === null) return false;
    if (now === old) return true;
    try {
      const bytes = uintBytes(now - segment.dataStart, field.dataSize);
      list.push({ start: field.dataStart, length: bytes.length, bytes });
      return true;
    } catch {
      return false;
    }
  };

  for (const cues of parts.filter((part) => part.id === ID.CUES && untouched(part))) {
    const list = [];
    let alive = 0;
    for await (const point of walk(reader, cues.dataStart, cues.end)) {
      if (point.id !== ID.CUE_POINT) continue;
      const mine = [];
      let ok = true;
      for await (const field of walk(reader, point.dataStart, point.end)) {
        if (field.id === ID.CUE_TIME && cueGone?.(readUint(await bodyOf(reader, field)))) ok = false;
        if (!ok || field.id !== ID.CUE_TRACK_POSITIONS) continue;
        for await (const spot of walk(reader, field.dataStart, field.end)) {
          if (spot.id === ID.CUE_CLUSTER_POSITION && !(await patchPosition(spot, mine))) ok = false;
        }
      }
      if (ok) { alive += 1; list.push(...mine); } else list.push(voidEdit(point));
    }
    if (!alive) {
      // 색인에는 항목이 적어도 하나 있어야 한다. 다 비면 색인째로 비운다.
      out.push(voidEdit(cues));
      dead.add(cues.start);
    } else if (list.length) {
      out.push(...list);
      await blankCrc(reader, cues, (head) => out.push(voidEdit(head)));
    }
  }

  for (const seekHead of parts.filter((part) => part.id === ID.SEEK_HEAD && untouched(part))) {
    const list = [];
    for await (const seek of walk(reader, seekHead.dataStart, seekHead.end)) {
      if (seek.id !== ID.SEEK) continue;
      const mine = [];
      let ok = true;
      for await (const field of walk(reader, seek.dataStart, seek.end)) {
        if (field.id === ID.SEEK_POSITION && !(await patchPosition(field, mine))) ok = false;
      }
      if (ok) list.push(...mine); else list.push(voidEdit(seek));
    }
    if (list.length) {
      out.push(...list);
      await blankCrc(reader, seekHead, (head) => out.push(voidEdit(head)));
    }
  }

  if (total !== 0) {
    // 위치는 모두 세그먼트 **본문 처음**부터 세므로, 크기 칸이 넓어져도 안 어긋난다.
    const size = segment.dataSize + total;
    const fits = size <= 2 ** (7 * segment.sizeLength) - 2;
    out.push({
      start: segment.dataStart - segment.sizeLength,
      length: segment.sizeLength,
      bytes: sizeBytes(size, fits ? segment.sizeLength : 8),
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

export { blankCrc, makeVoidBytes, readHead, sizeBytes, uintBytes, walk };
