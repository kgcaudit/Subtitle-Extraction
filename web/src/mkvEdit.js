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

/**
 * 결과를 파일로 흘려 쓴다.
 *
 * 손대지 않는 구간은 브라우저에게 통째로 넘긴다 — 자바스크립트가 바이트를
 * 하나씩 만지지 않으므로 빠르다.
 */
export async function writeEdited(file, edits, writable, { onProgress, shouldStop } = {}) {
  const ordered = orderEdits(edits, file.size);
  const total = editedSize(ordered, file.size);
  let written = 0;

  const flow = async (from, to) => {
    for (let at = from; at < to; at += COPY_CHUNK) {
      if (shouldStop?.()) throw new DOMException('사용자가 멈췄습니다', 'AbortError');
      const end = Math.min(at + COPY_CHUNK, to);
      await writable.write(file.slice(at, end));
      written += end - at;
      onProgress?.(written, total);
    }
  };

  let at = 0;
  for (const edit of ordered) {
    await flow(at, edit.start);
    if (edit.bytes.length) {
      await writable.write(edit.bytes);
      written += edit.bytes.length;
    }
    at = edit.start + edit.length;
  }
  await flow(at, file.size);
  onProgress?.(total, total);
  return written;
}
