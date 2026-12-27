// 영상 앞부분을 잘라낸다.
//
// 자막 빼기(mkvTrim)와 달리 **바이트가 실제로 줄어든다.** 그래도 다시 엮지는
// 않는다. 지워지는 것은 앞쪽 한 덩이뿐이라, 남는 모든 것이 **똑같은 양(Δ)만큼**
// 앞으로 당겨지기 때문이다. 그래서 파일 안의 위치 값들은 전부 'Δ 빼기' 한 번으로
// 고쳐진다 — 색인(Cues)도, 탐색표(SeekHead)도.
//
// 시각도 마찬가지다. 덩어리마다 적힌 시각(Timestamp)에서 잘라낸 시간을 빼면
// 되고, 블록 안의 시각은 그 덩어리에 대한 상대값이라 **손댈 필요가 없다.**
// 숫자는 EBML 규격상 앞에 0 을 채워 적어도 되므로, 작아진 값을 같은 자리 수로
// 다시 적을 수 있다 — 그래서 요소 길이가 하나도 바뀌지 않는다.
//
// 자르는 지점은 **덩어리 경계**다. 그리고 그 덩어리의 첫 영상 블록이 키프레임
// 이어야 한다 — 아니면 그림이 깨진 채로 시작한다. ffmpeg 의 `-ss ... -c copy` 도
// 같은 이유로 키프레임에 맞춰 자른다.

import { SliceReader } from './reader.js';
import { readUint, readVint } from './mkv.js';
import { editedBlob, editedSize, writeEdited } from './mkvEdit.js';

const ID = {
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  CHAPTERS: 0x1043a770,
  EDITION: 0x45b9,
  CHAPTER_ATOM: 0xb6,
  CHAPTER_START: 0x91,
  CHAPTER_END: 0x92,
  CLUSTER: 0x1f43b675,
  TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  REFERENCE_BLOCK: 0xfb,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TIME: 0xb3,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_CLUSTER_POSITION: 0xf1,
  CRC: 0xbf,
  VOID: 0xec,
};

const SCAN_CHUNK = 256 << 10;
const VIDEO = 1;        // TrackType 1 = 영상
const NS_PER_MS = 1_000_000;

/**
 * `1:30`, `00:01:30.5`, `90` 같은 입력을 밀리초로. 못 읽으면 null.
 *
 * 폰에서 콜론을 넣기 번거로우니 숫자만 적으면 초로 본다.
 */
export function parseTime(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  if (!/^\d+(:[0-5]?\d){0,2}([.,]\d+)?$/.test(trimmed)) return null;

  const [whole, fraction = ''] = trimmed.replace(',', '.').split('.');
  const parts = whole.split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  // 뒤에서부터 초·분·시.
  const seconds = parts.reverse().reduce((sum, part, index) => sum + part * 60 ** index, 0);
  const millis = Number(`0.${fraction || 0}`) * 1000;
  return Math.round(seconds * 1000 + millis);
}

/** 밀리초를 `1:30.500` 으로. 어디서 잘렸는지 알려 줄 때 쓴다. */
export function formatTime(ms) {
  const whole = Math.floor(ms / 1000);
  const pad = (value) => String(value).padStart(2, '0');
  const head = whole >= 3600
    ? `${Math.floor(whole / 3600)}:${pad(Math.floor(whole / 60) % 60)}`
    : `${Math.floor(whole / 60)}`;
  return `${head}:${pad(whole % 60)}.${String(ms % 1000).padStart(3, '0')}`;
}

/** 같은 자리 수로 다시 적는다. EBML 의 정수는 앞을 0 으로 채워도 된다. */
export function uintBytes(value, width) {
  if (value < 0 || width < 1 || width > 8) throw new Error(`담을 수 없는 값입니다: ${value}/${width}`);
  const bytes = new Uint8Array(width);
  let left = value;
  for (let i = width - 1; i >= 0; i -= 1) {
    bytes[i] = left % 256;
    left = Math.floor(left / 256);
  }
  if (left !== 0) throw new Error(`${width}바이트에 담기지 않습니다: ${value}`);
  return bytes;
}

/** 요소 크기 칸을 같은 길이로 다시 적는다. */
export function sizeBytes(value, width) {
  const bytes = uintBytes(value, width);
  const marker = 1 << (8 - width);
  if (bytes[0] & marker) throw new Error(`크기 칸에 담기지 않습니다: ${value}`);
  bytes[0] |= marker;
  return bytes;
}

export async function readHead(reader, offset) {
  const head = await reader.ensure(offset, 12);
  if (head.length < 2) return null;
  const id = readVint(head, 0, true);
  if (!id) return null;
  const size = readVint(head, id.length, false);
  if (!size || size.unknown) return null;
  const dataStart = offset + id.length + size.length;
  return {
    id: id.value,
    idLength: id.length,
    sizeLength: size.length,
    start: offset,
    dataStart,
    dataSize: size.value,
    end: dataStart + size.value,
  };
}

export async function* walk(reader, from, to) {
  let offset = from;
  while (offset < to) {
    const head = await readHead(reader, offset);
    if (!head || head.end > to) return;
    yield head;
    offset = head.end;
  }
}

/** 그 덩어리의 첫 영상 블록이 키프레임인가. */
async function startsWithKeyframe(reader, cluster, videoTrack) {
  if (videoTrack === null) return true;
  for await (const child of walk(reader, cluster.dataStart, cluster.end)) {
    if (child.id === ID.SIMPLE_BLOCK) {
      const head = await reader.ensure(child.dataStart, 8);
      const track = readVint(head, 0, false);
      if (track?.value !== videoTrack) continue;
      // 트랙 번호 다음은 2바이트 시각, 그다음이 플래그다.
      return Boolean(head[track.length + 2] & 0x80);
    }
    if (child.id === ID.BLOCK_GROUP) {
      let isVideo = false;
      let referenced = false;
      for await (const inner of walk(reader, child.dataStart, child.end)) {
        if (inner.id === ID.BLOCK) {
          const head = await reader.ensure(inner.dataStart, 8);
          isVideo = readVint(head, 0, false)?.value === videoTrack;
        }
        // ReferenceBlock 이 있으면 다른 그림에 기대는 프레임이다.
        if (inner.id === ID.REFERENCE_BLOCK) referenced = true;
      }
      if (isVideo) return !referenced;
    }
  }
  return false;
}

/**
 * 어디를 지우고 어디를 고칠지 정한다. 파일은 바꾸지 않는다.
 *
 * 돌려주는 `cutMs` 는 **실제로 잘린 지점**이다. 덩어리 경계와 키프레임에 맞추느라
 * 요청한 값보다 조금 뒤일 수 있다.
 */
export async function planCut(file, requestedMs, onProgress) {
  if (!(requestedMs > 0)) throw new Error('잘라낼 길이를 정해 주세요.');
  const reader = new SliceReader(file, SCAN_CHUNK);

  const segment = await (async () => {
    for await (const top of walk(reader, 0, file.size)) {
      if (top.id === ID.SEGMENT) return top;
    }
    return null;
  })();
  if (!segment) throw new Error('마트로스카 파일이 아닙니다.');

  // --- 1차: 트랙(영상 번호)과 덩어리 목록을 모은다 ---
  const parts = [];
  for await (const part of walk(reader, segment.dataStart, segment.end)) {
    parts.push(part);
    if (part.id === ID.CLUSTER) onProgress?.(part.end, file.size);
  }

  // 시각은 '눈금 몇 개' 로 적혀 있다. 눈금 하나는 보통 1밀리초지만 아닌 파일도
  // 있어(소리만 든 것 따위) 요청한 시각을 그 파일의 눈금으로 바꿔 셈한다.
  let scale = NS_PER_MS;
  for (const part of parts) {
    if (part.id !== ID.INFO) continue;
    for await (const field of walk(reader, part.dataStart, part.end)) {
      if (field.id !== ID.TIMESTAMP_SCALE) continue;
      scale = readUint(await reader.ensure(field.dataStart, field.dataSize)) || scale;
    }
  }
  const wantMs = (requestedMs * NS_PER_MS) / scale;      // 아래로는 모두 눈금이다

  let videoTrack = null;
  for (const part of parts) {
    if (part.id !== ID.TRACKS) continue;
    for await (const entry of walk(reader, part.dataStart, part.end)) {
      if (entry.id !== ID.TRACK_ENTRY) continue;
      let number = null;
      let type = null;
      for await (const field of walk(reader, entry.dataStart, entry.end)) {
        const body = await reader.ensure(field.dataStart, field.dataSize);
        if (field.id === ID.TRACK_NUMBER) number = readUint(body);
        if (field.id === ID.TRACK_TYPE) type = readUint(body);
      }
      if (type === VIDEO) videoTrack = number;
    }
  }

  const clusters = [];
  for (const part of parts) {
    if (part.id !== ID.CLUSTER) continue;
    for await (const child of walk(reader, part.dataStart, part.end)) {
      if (child.id !== ID.TIMESTAMP) continue;
      const body = await reader.ensure(child.dataStart, child.dataSize);
      clusters.push({ ...part, ms: readUint(body), msAt: child.dataStart, msWidth: child.dataSize });
      break;
    }
  }
  if (clusters.length < 2) throw new Error('덩어리가 하나뿐이라 자를 자리가 없습니다.');

  // --- 자를 덩어리 고르기 ---
  let keep = null;
  for (const cluster of clusters) {
    if (cluster.ms < wantMs) continue;
    if (await startsWithKeyframe(reader, cluster, videoTrack)) {
      keep = cluster;
      break;
    }
  }
  if (!keep) throw new Error('그 지점 뒤로 자를 수 있는 자리가 없습니다.');
  if (keep === clusters[0]) throw new Error('맨 앞이라 잘라낼 것이 없습니다.');

  const dropFrom = clusters[0].start;
  const dropBytes = keep.start - dropFrom;
  // 덩어리에 적힌 시각이 곧 그 덩어리의 시작은 아니다. 블록의 시각은 덩어리에
  // 대한 **상대값이라 음수일 수 있고**, 실제로 영상 키프레임이 덩어리 시각보다
  // 앞서는 일이 흔하다(덩어리 시각을 소리가 정하기 때문이다). 그래서 가장 이른
  // 블록에 맞춘다 — 이렇게 해야 음수 시각이 생기지 않고, 키프레임을 잃지도 않는다.
  const cutMs = await earliestMs(reader, keep);

  const edits = [{ start: dropFrom, length: dropBytes, bytes: new Uint8Array(0) }];
  const patch = (start, bytes) => edits.push({ start, length: bytes.length, bytes });
  const blank = (head) => edits.push({
    start: head.start, length: head.end - head.start, bytes: makeVoidBytes(head.end - head.start),
  });

  // 세그먼트가 그만큼 짧아진다.
  patch(segment.dataStart - segment.sizeLength,
        sizeBytes(segment.dataSize - dropBytes, segment.sizeLength));

  for (const part of parts) {
    if (part.id === ID.SEEK_HEAD) {
      let touched = false;
      for await (const seek of walk(reader, part.dataStart, part.end)) {
        if (seek.id !== ID.SEEK) continue;
        for await (const field of walk(reader, seek.dataStart, seek.end)) {
          if (field.id !== ID.SEEK_POSITION) continue;
          const body = await reader.ensure(field.dataStart, field.dataSize);
          const position = readUint(body);
          // 위치는 세그먼트 본문 처음부터 센다. 지워지는 구간보다 뒤면 당겨진다.
          if (segment.dataStart + position >= keep.start) {
            patch(field.dataStart, uintBytes(position - dropBytes, field.dataSize));
            touched = true;
          }
        }
      }
      if (touched) await blankCrc(reader, part, blank);
    } else if (part.id === ID.INFO) {
      for await (const field of walk(reader, part.dataStart, part.end)) {
        if (field.id !== ID.DURATION) continue;
        const body = await reader.ensure(field.dataStart, field.dataSize);
        const view = new DataView(body.buffer, body.byteOffset, field.dataSize);
        const value = field.dataSize === 4 ? view.getFloat32(0) : view.getFloat64(0);
        const next = new Uint8Array(field.dataSize);
        const out = new DataView(next.buffer);
        if (field.dataSize === 4) out.setFloat32(0, Math.max(0, value - cutMs));
        else out.setFloat64(0, Math.max(0, value - cutMs));
        patch(field.dataStart, next);
      }
      await blankCrc(reader, part, blank);
    } else if (part.id === ID.CHAPTERS) {
      for await (const edition of walk(reader, part.dataStart, part.end)) {
        if (edition.id !== ID.EDITION) continue;
        const valueOf = async (field) =>
          readUint(await reader.ensure(field.dataStart, field.dataSize));
        const atoms = [];
        for await (const atom of walk(reader, edition.dataStart, edition.end)) {
          if (atom.id !== ID.CHAPTER_ATOM) continue;
          const found = { atom, startField: null, endField: null, start: 0, end: null };
          for await (const field of walk(reader, atom.dataStart, atom.end)) {
            if (field.id === ID.CHAPTER_START) { found.startField = field; found.start = await valueOf(field); }
            if (field.id === ID.CHAPTER_END) { found.endField = field; found.end = await valueOf(field); }
          }
          atoms.push(found);
        }
        const shiftNs = cutMs * scale;
        const starts = atoms.map((one) => one.start).sort((a, b) => a - b);
        for (const { atom, startField, endField, start, end } of atoms) {
          // 끝을 안 적은 챕터가 흔하다(mkvmerge 가 그렇다). 그때는 다음 장의 시작이
          // 곧 끝이다. 이걸 안 따졌더니 잘려 나간 장들이 모두 0초에 쌓였다.
          const until = end ?? starts.find((other) => other > start) ?? Infinity;
          if (until <= shiftNs) {
            blank(atom);                      // 통째로 잘려 나간 장
            continue;
          }
          if (startField) patch(startField.dataStart, uintBytes(Math.max(0, start - shiftNs), startField.dataSize));
          if (endField) patch(endField.dataStart, uintBytes(Math.max(0, end - shiftNs), endField.dataSize));
        }
      }
      await blankCrc(reader, part, blank);
    } else if (part.id === ID.CUES) {
      for await (const point of walk(reader, part.dataStart, part.end)) {
        if (point.id !== ID.CUE_POINT) continue;
        let timeField = null;
        for await (const field of walk(reader, point.dataStart, point.end)) {
          if (field.id === ID.CUE_TIME) timeField = field;
        }
        const time = timeField
          ? readUint(await reader.ensure(timeField.dataStart, timeField.dataSize))
          : null;
        if (time !== null && time < cutMs) {
          blank(point);                     // 잘려 나간 자리를 가리키던 항목
          continue;
        }
        if (timeField) patch(timeField.dataStart, uintBytes(time - cutMs, timeField.dataSize));
        for await (const spot of walk(reader, point.dataStart, point.end)) {
          if (spot.id !== ID.CUE_TRACK_POSITIONS) continue;
          for await (const field of walk(reader, spot.dataStart, spot.end)) {
            if (field.id !== ID.CUE_CLUSTER_POSITION) continue;
            const position = readUint(await reader.ensure(field.dataStart, field.dataSize));
            patch(field.dataStart, uintBytes(Math.max(0, position - dropBytes), field.dataSize));
          }
        }
      }
      await blankCrc(reader, part, blank);
    }
  }

  // 남는 덩어리마다 시각을 당긴다.
  for (const cluster of clusters) {
    if (cluster.start < keep.start) continue;
    patch(cluster.msAt, uintBytes(cluster.ms - cutMs, cluster.msWidth));
    await blankCrc(reader, cluster, blank);
  }

  onProgress?.(file.size, file.size);
  const ordered = edits.sort((a, b) => a.start - b.start);
  return {
    cutMs: Math.round((cutMs * scale) / NS_PER_MS),
    wantMs: requestedMs,
    dropBytes,
    edits: ordered,
    fileSize: file.size,
    newSize: editedSize(ordered, file.size),
    bytesRead: reader.bytesFetched,
  };
}

/** 그 덩어리에서 가장 이른 블록의 절대 시각. */
async function earliestMs(reader, cluster) {
  let earliest = cluster.ms;
  for await (const child of walk(reader, cluster.dataStart, cluster.end)) {
    const isSimple = child.id === ID.SIMPLE_BLOCK;
    if (!isSimple && child.id !== ID.BLOCK_GROUP) continue;
    let blockAt = child.dataStart;
    if (!isSimple) {
      blockAt = null;
      for await (const inner of walk(reader, child.dataStart, child.end)) {
        if (inner.id === ID.BLOCK) blockAt = inner.dataStart;
      }
      if (blockAt === null) continue;
    }
    const head = await reader.ensure(blockAt, 8);
    const track = readVint(head, 0, false);
    if (!track) continue;
    // 트랙 번호 다음 2바이트가 상대 시각(부호 있는 정수)이다.
    const relative = new DataView(head.buffer, head.byteOffset + track.length, 2).getInt16(0);
    earliest = Math.min(earliest, cluster.ms + relative);
  }
  return Math.max(0, earliest);
}

/** 손댄 요소의 CRC-32 는 맞지 않게 되므로 비운다(있어도 없어도 되는 요소다). */
export async function blankCrc(reader, parent, blank) {
  for await (const child of walk(reader, parent.dataStart, parent.end)) {
    if (child.id === ID.CRC) blank(child);
    // CRC 는 늘 첫 자식이다. 더 볼 것 없다.
    break;
  }
}

/** 정확히 그 길이를 차지하는 Void. (mkvTrim 과 같은 규칙) */
export function makeVoidBytes(total) {
  for (let sizeLength = 1; sizeLength <= 8; sizeLength += 1) {
    const payload = total - 1 - sizeLength;
    if (payload >= 0 && payload <= 2 ** (7 * sizeLength) - 2) {
      const bytes = new Uint8Array(total);
      bytes[0] = ID.VOID;
      bytes.set(sizeBytes(payload, sizeLength), 1);
      return bytes;
    }
  }
  throw new Error(`Void 로 덮을 수 없는 길이입니다: ${total}`);
}

export function cutBlob(file, plan) {
  return editedBlob(file, plan.edits);
}

export function writeCut(file, plan, writable, options) {
  return writeEdited(file, plan.edits, writable, options);
}
