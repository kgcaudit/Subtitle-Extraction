// 영상 속에 적힌 글 — 제목·트랙 이름·언어·표시·챕터 — 를 고친다.
//
// mkvpropedit 이 하는 일이다. 알맹이는 한 바이트도 안 건드린다. 고칠 부분만
// 새로 지어 바꿔 끼우는데, 뒤에 빈 자리(Void)가 있으면 거기까지 써서 파일 안의
// 다른 것이 움직이지 않게 한다. mkvmerge 는 바로 이런 때 쓰라고 트랙 뒤에 빈
// 자리를 넉넉히 둔다. 모자라면 뒤를 밀고 위치 값을 맞춘다(mkvSettle).
//
// 모르는 요소는 바이트 그대로 옮긴다.

import { iterateElements, readUint } from './mkv.js';
import { readUtf8 } from './reader.js';
import { editedSize } from './mkvEdit.js';
import { ID, makeVoidBytes, openSegment, settle, sizeBytes } from './mkvSettle.js';

const encoder = new TextEncoder();

function join(pieces) {
  const out = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let at = 0;
  for (const piece of pieces) { out.set(piece, at); at += piece.length; }
  return out;
}

/** 요소 하나를 짓는다. */
export function element(id, body) {
  const head = [];
  for (let left = id; left > 0; left = Math.floor(left / 256)) head.unshift(left % 256);
  let width = 1;
  while (body.length > 2 ** (7 * width) - 2) width += 1;
  return join([Uint8Array.from(head), sizeBytes(body.length, width), body]);
}

const text = (id, value) => element(id, encoder.encode(value));

function uint(id, value) {
  const bytes = [];
  let left = value;
  do { bytes.unshift(left % 256); left = Math.floor(left / 256); } while (left > 0);
  return element(id, Uint8Array.from(bytes));
}

/** 자식들을 그대로 옮기되 `drop` 에 든 것은 빼고 `add` 를 끝에 붙인다. */
function remake(body, from, to, drop, add, rewrite) {
  const pieces = [];
  let at = from;
  for (const child of iterateElements(body, from, to)) {
    const end = child.dataStart + child.dataSize;
    // CRC-32 는 내용이 바뀌면 틀린 값이 된다. 없어도 되는 요소라 뺀다.
    if (child.id !== ID.CRC && !drop.has(child.id)) {
      pieces.push(rewrite?.(child, body.subarray(at, end)) ?? body.subarray(at, end));
    }
    at = end;
  }
  return join([...pieces, ...add]);
}

/**
 * 두 글자 코드 → 마트로스카의 옛 언어 칸(서지용 세 글자).
 *
 * 칸이 둘이다. 새 칸(BCP 47)이 있으면 그쪽이 이기지만 옛 재생기는 옛 칸만
 * 본다. mkvmerge 처럼 둘 다 적는다.
 */
const LEGACY = {
  ko: 'kor', en: 'eng', ja: 'jpn', zh: 'chi', 'zh-Hans': 'chi', 'zh-Hant': 'chi',
  fr: 'fre', de: 'ger', es: 'spa', pt: 'por', 'pt-BR': 'por', it: 'ita', ru: 'rus',
  vi: 'vie', th: 'tha', id: 'ind', ar: 'ara', hi: 'hin', tr: 'tur', nl: 'dut',
  pl: 'pol', sv: 'swe', uk: 'ukr',
};
export const LANGUAGE_CHOICES = Object.keys(LEGACY);

function trackEntry(body, entry, change) {
  const drop = new Set();
  const add = [];
  if (change.name !== undefined) {
    drop.add(ID.NAME);
    if (change.name) add.push(text(ID.NAME, change.name));
  }
  if (change.language !== undefined) {
    drop.add(ID.LANGUAGE).add(ID.LANGUAGE_IETF);
    const tag = change.language || 'und';
    add.push(text(ID.LANGUAGE, LEGACY[tag] ?? 'und'), text(ID.LANGUAGE_IETF, tag));
  }
  for (const [key, id] of [['default', ID.FLAG_DEFAULT], ['forced', ID.FLAG_FORCED]]) {
    if (change[key] === undefined) continue;
    drop.add(id);
    add.push(uint(id, change[key] ? 1 : 0));
  }
  return element(ID.TRACK_ENTRY,
    remake(body, entry.dataStart, entry.dataStart + entry.dataSize, drop, add));
}

/** 챕터 목록을 통째로 새로 짓는다. 끝 시각은 적지 않는다 — 다음 장의 시작이 곧 끝이다. */
export function chaptersElement(chapters) {
  const used = new Set();
  const freshUid = () => {
    let uid;
    do { uid = 1 + Math.floor(Math.random() * 0xfffffffe); } while (used.has(uid));
    used.add(uid);
    return uid;
  };
  const atoms = [...chapters].sort((a, b) => a.startMs - b.startMs).map((chapter) => {
    const display = join([
      text(ID.CHAP_STRING, chapter.title || ''),
      text(ID.CHAP_LANGUAGE, chapter.language || 'und'),
    ]);
    return element(ID.CHAPTER_ATOM, join([
      chapter.uidBytes?.length ? element(ID.CHAPTER_UID, chapter.uidBytes) : uint(ID.CHAPTER_UID, freshUid()),
      uint(ID.CHAPTER_START, Math.round(chapter.startMs * 1e6)),
      ...(chapter.hidden ? [uint(ID.CHAPTER_HIDDEN, 1)] : []),
      element(ID.CHAPTER_DISPLAY, display),
    ]));
  });
  return element(ID.CHAPTERS, element(ID.EDITION, join(atoms)));
}

/**
 * 고칠 계획.
 *
 * changes = {
 *   title:    '새 제목',
 *   tracks:   Map(트랙 번호 → { name, language, default, forced }),  적은 것만 고친다
 *   chapters: [{ startMs, title, … }],                              있으면 통째로 바꾼다
 * }
 */
export async function planMeta(file, changes, onProgress) {
  const opened = await openSegment(file, onProgress);
  const { reader, parts } = opened;
  const edits = [];
  const dead = new Set();
  const usedVoids = new Set();

  /** 부분 하나를 새것으로 바꾼다. 뒤의 빈 자리를 먼저 쓴다. */
  const swap = (part, bytes) => {
    const next = parts[parts.indexOf(part) + 1];
    let length = part.end - part.start;
    if (next?.id === ID.VOID && next.start === part.end && !usedVoids.has(next)) {
      usedVoids.add(next);
      length += next.end - next.start;
    }
    const spare = length - bytes.length;
    edits.push({
      start: part.start, length,
      bytes: spare >= 2 ? join([bytes, makeVoidBytes(spare)]) : bytes,
    });
  };

  if (changes.title !== undefined) {
    const info = parts.find((part) => part.id === ID.INFO);
    if (!info) throw new Error('파일 정보 칸을 찾지 못했습니다.');
    const body = await reader.read(info.dataStart, info.dataSize);
    swap(info, element(ID.INFO, remake(body, 0, body.length, new Set([ID.TITLE]),
      changes.title ? [text(ID.TITLE, changes.title)] : [])));

    // 제목은 태그에도 한 번 더 적혀 있을 수 있다. 그대로 두면 태그를 먼저 보는
    // 재생기에는 옛 제목이 뜬다.
    for (const tags of parts.filter((part) => part.id === ID.TAGS)) {
      const whole = await reader.read(tags.dataStart, tags.dataSize);
      const next = retitle(whole, changes.title);
      if (next) swap(tags, element(ID.TAGS, next));
    }
  }

  if (changes.tracks?.size) {
    const tracks = parts.find((part) => part.id === ID.TRACKS);
    if (!tracks) throw new Error('트랙 목록을 찾지 못했습니다.');
    const body = await reader.read(tracks.dataStart, tracks.dataSize);
    swap(tracks, element(ID.TRACKS, remake(body, 0, body.length, new Set(), [], (child) => {
      if (child.id !== ID.TRACK_ENTRY) return null;
      let number = null;
      for (const field of iterateElements(body, child.dataStart, child.dataStart + child.dataSize)) {
        if (field.id === ID.TRACK_NUMBER) {
          number = readUint(body.subarray(field.dataStart, field.dataStart + field.dataSize));
        }
      }
      const change = changes.tracks.get(number);
      return change ? trackEntry(body, child, change) : null;
    })));
  }

  if (changes.chapters) {
    const old = parts.find((part) => part.id === ID.CHAPTERS);
    if (old && changes.chapters.length) {
      swap(old, chaptersElement(changes.chapters));
    } else if (old) {
      edits.push({ start: old.start, length: old.end - old.start, bytes: makeVoidBytes(old.end - old.start) });
      dead.add(old.start);
    } else if (changes.chapters.length) {
      // 처음 넣는 챕터는 첫 덩어리 바로 앞에 둔다. 차례표에 없어도 앞에서부터
      // 읽는 재생기가 영상보다 먼저 만난다.
      const first = parts.find((part) => part.id === ID.CLUSTER);
      if (!first) throw new Error('영상 덩어리를 찾지 못했습니다.');
      edits.push({ start: first.start, length: 0, bytes: chaptersElement(changes.chapters) });
    }
  }

  const settled = await settle(opened, edits, { dead });
  return {
    edits: settled, fileSize: file.size,
    newSize: editedSize(settled, file.size), bytesRead: reader.bytesFetched,
  };
}

/** 파일 전체에 걸린 TITLE 태그를 새 제목으로. 고칠 것이 없으면 null. */
function retitle(body, title) {
  let touched = false;
  const valueOf = (child) => body.subarray(child.dataStart, child.dataStart + child.dataSize);
  const out = remake(body, 0, body.length, new Set(), [], (tag) => {
    if (tag.id !== ID.TAG) return null;
    const end = tag.dataStart + tag.dataSize;
    // 트랙·챕터를 가리키는 태그의 TITLE 은 파일 제목이 아니다. UID 가 하나라도
    // 있거나, 영상보다 큰 단위(시즌·모음집 = 60·70)를 가리키면 손대지 않는다.
    for (const targets of iterateElements(body, tag.dataStart, end)) {
      if (targets.id !== ID.TARGETS) continue;
      for (const field of iterateElements(body, targets.dataStart, targets.dataStart + targets.dataSize)) {
        const isUid = [0x63c5, 0x63c4, 0x63c9, 0x63c6].includes(field.id);
        if (isUid && readUint(valueOf(field)) !== 0) return null;
        if (field.id === 0x68ca && readUint(valueOf(field)) !== 50) return null;
      }
    }
    return element(ID.TAG, remake(body, tag.dataStart, end, new Set(), [], (simple) => {
      if (simple.id !== ID.SIMPLE_TAG) return null;
      const stop = simple.dataStart + simple.dataSize;
      let isTitle = false;
      for (const field of iterateElements(body, simple.dataStart, stop)) {
        if (field.id === ID.TAG_NAME && readUtf8(valueOf(field)).toUpperCase() === 'TITLE') isTitle = true;
      }
      if (!isTitle) return null;
      touched = true;
      return element(ID.SIMPLE_TAG,
        remake(body, simple.dataStart, stop, new Set([ID.TAG_STRING]), [text(ID.TAG_STRING, title)]));
    }));
  });
  return touched ? out : null;
}
