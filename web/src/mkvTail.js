// MKV·WebM 의 뒷부분을 잘라낸다.
//
// 앞 자르기보다 쉽다. 앞은 키프레임부터여야 하지만 뒤는 아무 데서나 끊어도 풀
// 수 있어 **한 장 단위로** 잘린다. 뒤쪽 덩어리는 통째로 빼고, 걸친 덩어리는
// 넘어간 조각만 비운다.
//
// 조심할 것은 하나다. 영상은 보여 주는 순서와 담긴 순서가 다르다. 뒤에 보일
// 그림이 먼저 담기고 그 앞 그림이 거기에 기대는 일(B 프레임)이 흔해서, 시각만
// 보고 빼면 남은 그림이 깨진다. 그래서 **남길 그림 가운데 맨 나중에 담긴 것까지**
// 는 전부 둔다. 끝이 한두 장 길어질 수는 있어도 깨지지는 않는다.

import { readUint, readVint } from './mkv.js';
import { editedSize } from './mkvEdit.js';
import { ID, bodyOf, openSegment, settle, sizeBytes, uintBytes, voidEdit, walk } from './mkvSettle.js';

/** 블록의 시각은 덩어리에 대한 16비트 값이라 이만큼까지 떨어질 수 있다. */
const REACH = 32768;

export async function planTailCut(file, endMs, onProgress) {
  if (!(endMs > 0)) throw new Error('어디서 끝낼지 정해 주세요.');
  const opened = await openSegment(file, onProgress);
  const { reader, parts } = opened;

  // --- 눈금과 트랙 종류 ---
  let scale = 1_000_000;
  let duration = null;
  const types = new Map();
  for (const part of parts) {
    if (part.id === ID.INFO) {
      for await (const field of walk(reader, part.dataStart, part.end)) {
        if (field.id === ID.TIMESTAMP_SCALE) scale = readUint(await bodyOf(reader, field)) || scale;
        if (field.id === ID.DURATION) duration = field;
      }
    }
    if (part.id === ID.TRACKS) {
      for await (const entry of walk(reader, part.dataStart, part.end)) {
        if (entry.id !== ID.TRACK_ENTRY) continue;
        let number = null;
        let type = null;
        for await (const field of walk(reader, entry.dataStart, entry.end)) {
          if (field.id === ID.TRACK_NUMBER) number = readUint(await bodyOf(reader, field));
          if (field.id === ID.TRACK_TYPE) type = readUint(await bodyOf(reader, field));
        }
        types.set(number, type);
      }
    }
  }
  const endTicks = Math.round((endMs * 1e6) / scale);

  // --- 끝 언저리 덩어리의 블록만 들여다본다 ---
  const clusters = [];
  for (const part of parts) {
    if (part.id !== ID.CLUSTER) continue;
    for await (const child of walk(reader, part.dataStart, part.end)) {
      if (child.id !== ID.TIMESTAMP) continue;
      clusters.push({ ...part, ticks: readUint(await bodyOf(reader, child)) });
      break;
    }
  }
  if (!clusters.length) throw new Error('영상 덩어리를 찾지 못했습니다.');

  const blocks = [];
  for (const [index, cluster] of clusters.entries()) {
    if (Math.abs(cluster.ticks - endTicks) > REACH) continue;
    for await (const child of walk(reader, cluster.dataStart, cluster.end)) {
      let blockAt = child.id === ID.SIMPLE_BLOCK ? child.dataStart : null;
      let length = null;
      if (child.id === ID.BLOCK_GROUP) {
        for await (const inner of walk(reader, child.dataStart, child.end)) {
          if (inner.id === ID.BLOCK) blockAt = inner.dataStart;
          if (inner.id === ID.BLOCK_DURATION) length = inner;
        }
      }
      if (blockAt === null) continue;
      const head = await reader.ensure(blockAt, 12);
      const track = readVint(head, 0, false);
      if (!track) continue;
      const relative = new DataView(head.buffer, head.byteOffset + track.length, 2).getInt16(0);
      blocks.push({
        start: child.start, end: child.end, index, length,
        type: types.get(track.value), ticks: cluster.ticks + relative,
      });
    }
  }

  let lastPicture = -1;
  blocks.forEach((block, at) => {
    if (block.type === 1 && block.ticks < endTicks) lastPicture = at;
  });
  const gone = blocks.map((block, at) => (block.type === 1 ? at > lastPicture : block.ticks >= endTicks));

  // 남는 것이 있는 마지막 덩어리.
  let last = -1;
  clusters.forEach((cluster, index) => { if (cluster.ticks + REACH < endTicks) last = index; });
  blocks.forEach((block, at) => { if (!gone[at]) last = Math.max(last, block.index); });
  if (last < 0) throw new Error('남는 것이 없습니다. 끝낼 곳을 더 뒤로 잡아 주세요.');
  if (last === clusters.length - 1 && !gone.some(Boolean)) {
    throw new Error('영상 길이보다 뒤라서 잘라낼 것이 없습니다.');
  }

  const edits = [];
  const drop = (start, end) => {
    const before = edits[edits.length - 1];
    if (before && !before.bytes.length && before.start + before.length === start) before.length += end - start;
    else edits.push({ start, length: end - start, bytes: new Uint8Array(0) });
  };

  for (let index = 0; index <= last; index += 1) {
    const cluster = clusters[index];
    const mine = blocks.map((block, at) => ({ ...block, gone: gone[at] })).filter((block) => block.index === index);
    if (!mine.length) continue;
    let touched = false;

    // 덩어리 끝에 몰린 것은 떼어 내고, 남길 것 사이에 낀 것은 제자리에서 비운다.
    let tail = cluster.end;
    for (let i = mine.length - 1; i >= 0 && mine[i].gone && mine[i].end === tail; i -= 1) tail = mine[i].start;
    for (const block of mine) {
      if (block.gone) {
        if (block.start < tail) edits.push(voidEdit(block));
        touched = true;
      } else if (block.type === 17 && block.length) {
        // 끝을 넘겨 떠 있는 자막은 끝에 맞춰 줄인다. 안 줄이면 재생기가 길이를
        // 그 자막까지로 본다.
        const ticks = readUint(await bodyOf(reader, block.length));
        if (block.ticks + ticks <= endTicks) continue;
        const bytes = uintBytes(endTicks - block.ticks, block.length.dataSize);
        edits.push({ start: block.length.dataStart, length: bytes.length, bytes });
        touched = true;
      }
    }
    if (!touched) continue;
    if (tail < cluster.end) {
      drop(tail, cluster.end);
      const bytes = sizeBytes(tail - cluster.dataStart, cluster.sizeLength);
      edits.push({ start: cluster.dataStart - cluster.sizeLength, length: bytes.length, bytes });
    }
    await blankFirstCrc(reader, cluster, edits);
  }
  for (const cluster of clusters.slice(last + 1)) drop(cluster.start, cluster.end);

  if (duration) {
    const body = await bodyOf(reader, duration);
    const was = new DataView(body.buffer, body.byteOffset, duration.dataSize);
    const wide = duration.dataSize === 8;
    const bytes = new Uint8Array(duration.dataSize);
    const view = new DataView(bytes.buffer);
    const next = Math.min(endTicks, wide ? was.getFloat64(0) : was.getFloat32(0));
    if (wide) view.setFloat64(0, next); else view.setFloat32(0, next);
    edits.push({ start: duration.dataStart, length: bytes.length, bytes });
    await blankFirstCrc(reader, parts.find((part) => part.id === ID.INFO), edits);
  }

  // 끝난 뒤에 시작하는 챕터는 지우고, 걸친 챕터의 끝은 당긴다.
  const endNs = Math.round(endMs * 1e6);
  for (const part of parts.filter((one) => one.id === ID.CHAPTERS)) {
    let touched = false;
    for await (const edition of walk(reader, part.dataStart, part.end)) {
      if (edition.id !== ID.EDITION) continue;
      for await (const atom of walk(reader, edition.dataStart, edition.end)) {
        if (atom.id !== ID.CHAPTER_ATOM) continue;
        let startNs = 0;
        let end = null;
        for await (const field of walk(reader, atom.dataStart, atom.end)) {
          if (field.id === ID.CHAPTER_START) startNs = readUint(await bodyOf(reader, field));
          if (field.id === ID.CHAPTER_END) end = { field, ns: readUint(await bodyOf(reader, field)) };
        }
        if (startNs >= endNs) {
          edits.push(voidEdit(atom));
          touched = true;
        } else if (end && end.ns > endNs) {
          const bytes = uintBytes(endNs, end.field.dataSize);
          edits.push({ start: end.field.dataStart, length: bytes.length, bytes });
          touched = true;
        }
      }
    }
    if (touched) await blankFirstCrc(reader, part, edits);
  }

  const settled = await settle(opened, edits, { cueGone: (ticks) => ticks >= endTicks });
  onProgress?.(file.size, file.size);
  return {
    endMs, edits: settled, fileSize: file.size,
    newSize: editedSize(settled, file.size), bytesRead: reader.bytesFetched,
  };
}

async function blankFirstCrc(reader, parent, edits) {
  for await (const child of walk(reader, parent.dataStart, parent.end)) {
    if (child.id === ID.CRC) edits.push(voidEdit(child));
    break;                                       // CRC 는 늘 첫 자식이다
  }
}
