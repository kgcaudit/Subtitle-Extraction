// 원본을 거의 그대로 두고 몇 군데만 바꿔 새 파일을 만든다.
//
// mkvTrim(자막 빼기)과 mkvCut(앞부분 자르기)이 함께 쓴다. 두 기능 모두 '원본
// 바이트를 그대로 흘려 보내다가, 정해진 자리에서만 다른 바이트를 끼워 넣는다'
// 는 모양이 같기 때문이다.
//
// 고치는 곳(edit)은 { start, length, bytes } 다. `bytes` 가 비어 있으면 그 구간을
// **빼 버린다**(앞부분 자르기가 이렇게 쓴다). 길이가 같은 바이트를 주면 제자리
// 고치기가 된다(자막 빼기의 Void 덮기가 이렇게 쓴다).

/** 내보낼 때 한 번에 흘려 보내는 양. */
export const COPY_CHUNK = 8 << 20;

/** 고치는 곳들이 겹치거나 뒤섞여 있으면 결과가 조용히 망가진다. 미리 막는다. */
export function orderEdits(edits, fileSize) {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let at = 0;
  for (const edit of sorted) {
    if (edit.start < at) {
      throw new Error(`고칠 자리가 겹칩니다 (${edit.start} < ${at})`);
    }
    if (edit.start + edit.length > fileSize) {
      throw new Error(`고칠 자리가 파일 밖입니다 (${edit.start}+${edit.length} > ${fileSize})`);
    }
    at = edit.start + edit.length;
  }
  return sorted;
}

/** 결과 크기. 빼 버리는 구간이 있으면 그만큼 작아진다. */
export function editedSize(edits, fileSize) {
  return edits.reduce((size, edit) => size + edit.bytes.length - edit.length, fileSize);
}

/**
 * 결과를 Blob 으로 엮는다 — 파일에 직접 쓸 수 없는 브라우저(아이폰)용.
 *
 * 바이트를 베끼지 않는다. Blob 은 원본 파일의 조각을 참조로 들고 있을 뿐이다
 * (300MB 짜리로 재어 보니 1.2밀리초, 메모리 증가 0바이트). 실제 복사는 사용자가
 * 내려받을 때 브라우저가 한다.
 *
 * **고칠 곳이 수천 군데를 넘으면 이 길을 쓰면 안 된다.** solidBlob 을 볼 것.
 */
export function editedBlob(file, edits, type) {
  const ordered = orderEdits(edits, file.size);
  const parts = [];
  let at = 0;
  for (const edit of ordered) {
    if (edit.start > at) parts.push(file.slice(at, edit.start));
    if (edit.bytes.length) parts.push(edit.bytes);
    at = edit.start + edit.length;
  }
  if (at < file.size) parts.push(file.slice(at));
  return new Blob(parts, { type: type || file.type || 'video/x-matroska' });
}

/** 한 덩이 안에 고칠 곳이 이보다 많으면 읽어서 메모리에서 고친다. */
const SPARSE = 4;

/** 고칠 곳이 이보다 많으면 조각으로 엮지 않는다. 5천 조각의 끝읽기가 0.6초였다. */
const LAZY_LIMIT = 2500;

/**
 * 결과를 차례대로 덩이로 낸다. 손댈 곳이 드문 구간은 원본 조각(Blob) 그대로,
 * 촘촘한 구간은 읽어서 고친 바이트로.
 *
 * 영화에서 소리 트랙을 빼면 고칠 곳이 20만 군데다. 하나씩 엮거나 쓰면 끝나지
 * 않는다 — 크로뮴에서 조각 20만 개짜리 Blob 은 1분이 지나도 못 읽었다.
 */
async function* outputChunks(file, edits, shouldStop) {
  const ordered = orderEdits(edits, file.size);
  let next = 0;
  let at = 0;
  while (at < file.size || next < ordered.length) {
    if (shouldStop?.()) throw new DOMException('사용자가 멈췄습니다', 'AbortError');
    let end = Math.min(at + COPY_CHUNK, file.size);
    const mine = [];
    // 경계에 걸친 고침은 이번 덩이에 통째로 넣고 덩이를 그만큼 늘린다.
    while (next < ordered.length && (ordered[next].start < end || end === file.size)) {
      const edit = ordered[next];
      mine.push(edit);
      end = Math.max(end, edit.start + edit.length);
      next += 1;
    }
    if (mine.length <= SPARSE) {
      for (const edit of mine) {
        if (edit.start > at) yield file.slice(at, edit.start);
        if (edit.bytes.length) yield edit.bytes;
        at = edit.start + edit.length;
      }
      if (end > at) yield file.slice(at, end);
    } else {
      const source = new Uint8Array(await file.slice(at, end).arrayBuffer());
      const out = new Uint8Array(source.length + mine.reduce((sum, e) => sum + e.bytes.length - e.length, 0));
      let from = 0;
      let to = 0;
      for (const edit of mine) {
        const keep = source.subarray(from, edit.start - at);
        out.set(keep, to);
        out.set(edit.bytes, to + keep.length);
        to += keep.length + edit.bytes.length;
        from = edit.start - at + edit.length;
      }
      out.set(source.subarray(from), to);
      yield out;
    }
    at = end;
  }
}

/** editedBlob 과 같되, 고칠 곳이 많으면 덩이마다 굳혀서 조각 수를 줄인다. */
export async function solidBlob(file, edits, type, { onProgress, shouldStop } = {}) {
  if (edits.length <= LAZY_LIMIT) return editedBlob(file, edits, type);
  const total = editedSize(edits, file.size);
  const parts = [];
  let done = 0;
  for await (const chunk of outputChunks(file, edits, shouldStop)) {
    // Blob 으로 굳히면 브라우저가 제 저장소로 넘긴다. 배열을 들고 있지 않는다.
    const piece = chunk instanceof Blob ? chunk : new Blob([chunk]);
    parts.push(piece);
    done += piece.size;
    onProgress?.(done, total);
  }
  return new Blob(parts, { type: type || file.type || 'video/x-matroska' });
}

/**
 * 결과를 파일로 흘려 쓴다.
 *
 * 손대지 않는 구간은 브라우저에게 통째로 넘긴다 — 자바스크립트가 바이트를
 * 하나씩 만지지 않으므로 빠르다.
 */
export async function writeEdited(file, edits, writable, { onProgress, shouldStop } = {}) {
  const total = editedSize(edits, file.size);
  let written = 0;
  for await (const chunk of outputChunks(file, edits, shouldStop)) {
    await writable.write(chunk);
    written += chunk instanceof Blob ? chunk.size : chunk.length;
    onProgress?.(written, total);
  }
  onProgress?.(total, total);
  return written;
}
