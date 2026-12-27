// MP4(ISO 기반 미디어 파일)의 앞부분을 잘라낸다.
//
// MKV 와 구조가 전혀 다르다. MKV 는 조각(블록)이 시각과 함께 파일 곳곳에 흩어져
// 있지만, MP4 는 **조각은 mdat 에 몰아 두고 그 위치·길이·시각을 moov 안의 표로
// 따로 관리한다.** 그래서 자르는 방법도 다르다.
//
//   1. moov 의 표에서 앞쪽 조각들을 지운다 (stts·ctts·stss·stsc·stsz·stco)
//   2. mdat 앞부분에서 그만큼의 바이트를 덜어 낸다
//   3. 남은 조각의 위치를 덜어 낸 만큼 당긴다
//
// MKV 때와 같은 꾀를 쓴다. **moov 는 줄어든 만큼을 `free` 상자로 채워 길이를
// 그대로 둔다.** 그러면 mdat 이 제자리에 남아, 움직이는 것은 '덜어 낸 앞부분'
// 하나뿐이다 — 위치 값은 전부 그 하나를 빼는 것으로 끝난다. (`free` 는 마트로스카
// 의 `Void` 와 같은 '빈 자리' 상자다.)
//
// 자르는 자리는 **덩이(chunk) 경계이면서 키프레임**인 곳이다. 덩이 가운데를
// 자르면 표를 통째로 다시 짜야 하고, 키프레임이 아니면 그림이 깨진 채 시작한다.

import { SliceReader, readAscii, u16, u32, u64 } from './reader.js';
import { editedBlob, editedSize, writeEdited } from './mkvEdit.js';

/** 자식을 담는 상자들. 이 안으로 더 들어간다. */
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);

/**
 * 조각마다 하나씩 들어 있는 상자들. 앞부분을 지우면 어긋나는데, 없어도 되는
 * 것들이라 통째로 뺀다 — 틀린 채로 두느니 없는 편이 낫다.
 */
const DROP = new Set(['sdtp', 'sbgp', 'sgpd', 'subs', 'cslg', 'stps', 'edts']);
// edts 는 '버리는' 것이 아니라 **다시 쓴다**(makeEdts). 원본 값에는 AAC 앞머리
// 보정 같은 것이 들어 있어, 그냥 버리면 소리가 그만큼 어긋난다.

const VIDEO_HANDLER = 'vide';

/**
 * 글자 자막 트랙. 여기서는 편집 목록을 쓰지 않는다.
 *
 * 자막 조각은 드문드문하고 길다(빈 조각 하나가 몇 초씩 간다). 그런 트랙에
 * 편집 목록을 걸면 **ffmpeg 이 media_time 을 조각 경계까지 올려 버린다** —
 * 실측: 0.345초라고 적었는데 3초로 읽어, 자막이 2.655초 일찍 떴다. 그래서
 * 자막은 **첫 조각의 길이를 줄이는** 쪽으로 맞춘다. 조각 길이표(stts)는
 * 편집 목록을 안 보는 읽개까지 똑같이 읽으므로, 양쪽 다 맞는다.
 */
const TEXT_HANDLERS = new Set(['sbtl', 'text', 'subt', 'clcp']);

/** 상자 하나를 읽는다. 머리말은 8바이트, 큰 상자는 16바이트다. */
function readBox(bytes, offset, limit) {
  if (offset + 8 > limit) return null;
  let size = u32(bytes, offset);
  const type = readAscii(bytes.subarray(offset + 4, offset + 8));
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    size = u64(bytes, offset + 8);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { type, start: offset, dataStart: offset + headerSize, end: offset + size };
}

/** 상자들을 차례로. */
function* boxes(bytes, start, end) {
  let at = start;
  while (at < end) {
    const box = readBox(bytes, at, end);
    if (!box) return;
    yield box;
    at = box.end;
  }
}

function findBox(bytes, start, end, type) {
  for (const box of boxes(bytes, start, end)) if (box.type === type) return box;
  return null;
}

// --- 표 읽기 ---------------------------------------------------------------

const entriesOf = (bytes, box) => u32(bytes, box.dataStart + 4);

/** stts: (개수, 간격) 묶음. 조각마다의 시각을 펼쳐 낸다. */
function readStts(bytes, box) {
  const count = entriesOf(bytes, box);
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    const at = box.dataStart + 8 + i * 8;
    runs.push({ count: u32(bytes, at), delta: u32(bytes, at + 4) });
  }
  return runs;
}

function readCtts(bytes, box) {
  const count = entriesOf(bytes, box);
  const runs = [];
  const version = bytes[box.dataStart];
  for (let i = 0; i < count; i += 1) {
    const at = box.dataStart + 8 + i * 8;
    const raw = u32(bytes, at + 4);
    // 1판은 부호 있는 값이다(B 프레임이 뒤로 가는 경우).
    runs.push({ count: u32(bytes, at), offset: version === 1 && raw > 0x7fffffff ? raw - 0x100000000 : raw });
  }
  return { runs, version };
}

/** stss: 키프레임인 조각 번호(1부터). */
function readStss(bytes, box) {
  const count = entriesOf(bytes, box);
  const list = new Array(count);
  for (let i = 0; i < count; i += 1) list[i] = u32(bytes, box.dataStart + 8 + i * 4);
  return list;
}

function readStsc(bytes, box) {
  const count = entriesOf(bytes, box);
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const at = box.dataStart + 8 + i * 12;
    list.push({ firstChunk: u32(bytes, at), perChunk: u32(bytes, at + 4), description: u32(bytes, at + 8) });
  }
  return list;
}

function readStsz(bytes, box) {
  const uniform = u32(bytes, box.dataStart + 4);
  const count = u32(bytes, box.dataStart + 8);
  if (uniform) return { uniform, count, sizes: null };
  const sizes = new Array(count);
  for (let i = 0; i < count; i += 1) sizes[i] = u32(bytes, box.dataStart + 12 + i * 4);
  return { uniform: 0, count, sizes };
}

function readOffsets(bytes, box) {
  const count = entriesOf(bytes, box);
  const wide = box.type === 'co64';
  const list = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const at = box.dataStart + 8 + i * (wide ? 8 : 4);
    list[i] = wide ? u64(bytes, at) : u32(bytes, at);
  }
  return list;
}

// --- 표 쓰기 ---------------------------------------------------------------

function box(type, body) {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}

function fullBox(versionFlags, rows, width, fill) {
  const body = new Uint8Array(8 + rows.length * width);
  const view = new DataView(body.buffer);
  body.set(versionFlags, 0);
  view.setUint32(4, rows.length);
  rows.forEach((row, index) => fill(view, 8 + index * width, row));
  return body;
}

const versionFlagsOf = (bytes, box) => bytes.subarray(box.dataStart, box.dataStart + 4);

// --- 시각 읽고 고치기 ------------------------------------------------------

/** mvhd·tkhd·mdhd 의 '길이' 자리를 찾는다. 판에 따라 자리와 너비가 다르다. */
function durationSlot(bytes, box) {
  const version = bytes[box.dataStart];
  const base = box.dataStart + 4;
  if (box.type === 'mvhd') return version === 1 ? { at: base + 20, width: 8 } : { at: base + 12, width: 4 };
  if (box.type === 'mdhd') return version === 1 ? { at: base + 20, width: 8 } : { at: base + 12, width: 4 };
  // tkhd 는 trackID 와 reserved 가 사이에 있다.
  return version === 1 ? { at: base + 28, width: 8 } : { at: base + 20, width: 4 };
}

function timescaleOf(bytes, box) {
  const version = bytes[box.dataStart];
  const base = box.dataStart + 4;
  return version === 1 ? u32(bytes, base + 16) : u32(bytes, base + 8);
}

function readSlot(bytes, slot) {
  return slot.width === 8 ? u64(bytes, slot.at) : u32(bytes, slot.at);
}

function writeSlot(bytes, slot, value) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  if (slot.width === 8) view.setBigUint64(slot.at, BigInt(Math.max(0, Math.round(value))));
  else view.setUint32(slot.at, Math.max(0, Math.round(value)));
}

export { boxes, findBox, readBox };

// --- 트랙 읽기 -------------------------------------------------------------

/**
 * 원본 편집 목록의 `media_time`. 없으면 0.
 *
 * 여기에는 AAC 앞머리(priming) 보정 같은 값이 들어 있다. 실측한 파일의 소리
 * 트랙은 1024(44100 눈금에서 23밀리초)였다. 이걸 무시하면 소리가 23밀리초
 * 어긋난다 — 우리가 실제로 그러고 있었다.
 */
function editOffsetOf(bytes, trak) {
  const edts = findBox(bytes, trak.dataStart, trak.end, 'edts');
  const elst = edts && findBox(bytes, edts.dataStart, edts.end, 'elst');
  if (!elst || entriesOf(bytes, elst) < 1) return 0;
  const version = bytes[elst.dataStart];
  const at = elst.dataStart + 8 + (version === 1 ? 8 : 4);
  const raw = version === 1 ? u64(bytes, at) : u32(bytes, at);
  const signed = version === 1 ? raw : (raw > 0x7fffffff ? raw - 0x100000000 : raw);
  return signed > 0 ? signed : 0;              // 빈 묶음(-1)은 셈에서 뺀다
}

/**
 * 새 편집 목록. **'그 시각에 정확히' 를 가능하게 하는 바로 그 상자다.**
 *
 * 영상은 키프레임에서만 풀어 볼 수 있다. 그래서 요청한 시각 **바로 앞** 키프레임
 * 까지 남겨 두고, 그 사이 몇 장은 '풀어는 보되 보여 주지는 말라' 고 적는다.
 * 그러면 다시 압축하지 않고도 요청한 바로 그 시각에서 시작한다.
 *
 * ffmpeg 의 `-ss … -c copy` 가 쓰는 방법과 같다. 값까지 맞춰 보았다 — 30초짜리를
 * 7.3초에서 자르게 하니 영상 elst 에 media_time 3072(10240 눈금 = 0.300초)가
 * 적혔고, 그것은 곧 `7.3초 − 키프레임 7.0초` 였다.
 */
function makeEdts(mediaTime, segmentDuration) {
  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  view.setUint32(4, 1);                                  // 묶음 하나
  view.setUint32(8, Math.max(0, Math.round(segmentDuration)));
  view.setInt32(12, Math.max(0, Math.round(mediaTime)));
  view.setUint32(16, 0x00010000);                        // 보통 속도
  return box('edts', box('elst', body));
}

function parseTrack(bytes, trak) {
  const mdia = findBox(bytes, trak.dataStart, trak.end, 'mdia');
  if (!mdia) return null;
  const mdhd = findBox(bytes, mdia.dataStart, mdia.end, 'mdhd');
  const hdlr = findBox(bytes, mdia.dataStart, mdia.end, 'hdlr');
  const minf = findBox(bytes, mdia.dataStart, mdia.end, 'minf');
  const stbl = minf && findBox(bytes, minf.dataStart, minf.end, 'stbl');
  if (!mdhd || !stbl) return null;

  const find = (type) => findBox(bytes, stbl.dataStart, stbl.end, type);
  const stts = find('stts');
  const stsc = find('stsc');
  const stsz = find('stsz') ?? find('stz2');
  const offsets = find('stco') ?? find('co64');
  if (!stts || !stsc || !stsz || !offsets) return null;

  const stss = find('stss');
  const ctts = find('ctts');
  return {
    trak,
    mdhd,
    tkhd: findBox(bytes, trak.dataStart, trak.end, 'tkhd'),
    handler: hdlr ? readAscii(bytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12)) : '',
    editOffset: editOffsetOf(bytes, trak),
    timescale: timescaleOf(bytes, mdhd),
    boxes: { stts, ctts, stss, stsc, stsz, offsets },
    stts: readStts(bytes, stts),
    ctts: ctts ? readCtts(bytes, ctts) : null,
    stss: stss ? readStss(bytes, stss) : null,
    stsc: readStsc(bytes, stsc),
    stsz: readStsz(bytes, stsz),
    offsets: readOffsets(bytes, offsets),
  };
}

/** 조각마다의 시작 시각(그 트랙의 눈금). */
function sampleTimes(runs, total) {
  const times = new Array(total);
  let index = 0;
  let now = 0;
  for (const run of runs) {
    for (let i = 0; i < run.count && index < total; i += 1) {
      times[index] = now;
      now += run.delta;
      index += 1;
    }
  }
  while (index < total) times[index++] = now;
  return times;
}

/** 덩이마다 '첫 조각 번호'(0부터). */
function chunkFirstSamples(stsc, chunkCount) {
  const first = new Array(chunkCount);
  let sample = 0;
  let entry = 0;
  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    while (entry + 1 < stsc.length && stsc[entry + 1].firstChunk <= chunk + 1) entry += 1;
    first[chunk] = sample;
    sample += stsc[entry].perChunk;
  }
  return first;
}

/** 그 트랙에서 '덩이의 첫 조각' 들만 추린다. */
function chunkStarts(track) {
  const total = track.stsz.count;
  const first = chunkFirstSamples(track.stsc, track.offsets.length);
  const times = sampleTimes(track.stts, total);
  return first
    .map((sample, chunk) => ({ chunk, sample, time: times[sample] ?? Infinity }))
    .filter((spot) => spot.sample < total);
}

// --- 표 다시 짓기 ----------------------------------------------------------

/** 앞의 `drop` 개를 덜어 낸 (개수, 값) 묶음. */
function trimRuns(runs, drop) {
  const out = [];
  let left = drop;
  for (const run of runs) {
    if (left >= run.count) {
      left -= run.count;
      continue;
    }
    out.push({ ...run, count: run.count - left });
    left = 0;
  }
  return out;
}

/** 덩이마다 몇 조각이 들어 있는지 펼친다. */
function perChunkList(stsc, chunkCount) {
  const list = new Array(chunkCount);
  let entry = 0;
  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    while (entry + 1 < stsc.length && stsc[entry + 1].firstChunk <= chunk + 1) entry += 1;
    list[chunk] = { perChunk: stsc[entry].perChunk, description: stsc[entry].description };
  }
  return list;
}

/**
 * 트랙 하나를 `fromSample` 부터 남기도록 표를 다시 짠다.
 *
 * 자르는 자리가 **덩이 한가운데**일 수 있다. 자막은 덩이 하나에 여러 개가 묶여
 * 있는 일이 흔해서, 덩이 경계만 고집하면 바로 뒤의 자막을 통째로 잃는다
 * (실측: 14초 자막이 4초에서 시작하는 덩이 안에 들어 있었다). 그래서 첫 덩이는
 * **남는 조각 수만큼으로 줄이고, 시작 위치를 그만큼 뒤로 밀어** 준다.
 */
function trimTrack(track, fromSample, shorten, shift) {
  const chunkCount = track.offsets.length;
  const firsts = chunkFirstSamples(track.stsc, chunkCount);
  const perChunk = perChunkList(track.stsc, chunkCount);
  const sizeOf = (index) => (track.stsz.sizes ? track.stsz.sizes[index] : track.stsz.uniform);

  // 잘린 조각이 든 덩이를 찾는다.
  let chunk = 0;
  while (chunk + 1 < chunkCount && firsts[chunk + 1] <= fromSample) chunk += 1;
  const skipInChunk = fromSample - firsts[chunk];

  const offsets = [];
  const layout = [];
  for (let index = chunk; index < chunkCount; index += 1) {
    let offset = track.offsets[index];
    let count = perChunk[index].perChunk;
    if (index === chunk && skipInChunk > 0) {
      // 앞서 버린 조각들의 길이만큼 시작 위치를 민다.
      for (let s = firsts[index]; s < fromSample; s += 1) offset += sizeOf(s);
      count -= skipInChunk;
    }
    if (count <= 0) continue;
    offsets.push(offset + shift);
    layout.push({ perChunk: count, description: perChunk[index].description });
  }

  // 같은 모양이 이어지면 한 묶음으로 접는다(stsc 는 원래 그런 표다).
  const stsc = [];
  layout.forEach((entry, index) => {
    const last = stsc[stsc.length - 1];
    if (!last || last.perChunk !== entry.perChunk || last.description !== entry.description) {
      stsc.push({ firstChunk: index + 1, perChunk: entry.perChunk, description: entry.description });
    }
  });

  // 보통은 조각 길이를 손대지 않는다(편집 목록이 맡는다). 자막만, 첫 조각을
  // 요청 시각까지 줄여 뒤따르는 자막이 제 시각에 뜨게 한다.
  const stts = trimRuns(track.stts, fromSample);
  if (shorten > 0 && stts.length) {
    const first = stts[0];
    const shortened = { count: 1, delta: Math.max(0, first.delta - shorten) };
    if (first.count > 1) stts.splice(0, 1, shortened, { count: first.count - 1, delta: first.delta });
    else stts[0] = shortened;
  }

  return {
    stts,
    ctts: track.ctts ? { ...track.ctts, runs: trimRuns(track.ctts.runs, fromSample) } : null,
    stss: track.stss
      ? track.stss.filter((number) => number > fromSample).map((number) => number - fromSample)
      : null,
    stsc,
    sizes: track.stsz.sizes ? track.stsz.sizes.slice(fromSample) : null,
    uniform: track.stsz.uniform,
    count: track.stsz.count - fromSample,
    offsets,
  };
}

/** 새 표를 상자 본문으로. */
function tableBody(bytes, track, trimmed, type) {
  const vf = (box) => versionFlagsOf(bytes, box);
  if (type === 'stts') {
    return fullBox(vf(track.boxes.stts), trimmed.stts, 8, (view, at, run) => {
      view.setUint32(at, run.count);
      view.setUint32(at + 4, run.delta);
    });
  }
  if (type === 'ctts') {
    return fullBox(vf(track.boxes.ctts), trimmed.ctts.runs, 8, (view, at, run) => {
      view.setUint32(at, run.count);
      if (run.offset < 0) view.setInt32(at + 4, run.offset);
      else view.setUint32(at + 4, run.offset);
    });
  }
  if (type === 'stss') {
    return fullBox(vf(track.boxes.stss), trimmed.stss, 4, (view, at, number) => view.setUint32(at, number));
  }
  if (type === 'stsc') {
    return fullBox(vf(track.boxes.stsc), trimmed.stsc, 12, (view, at, entry) => {
      view.setUint32(at, entry.firstChunk);
      view.setUint32(at + 4, entry.perChunk);
      view.setUint32(at + 8, entry.description);
    });
  }
  if (type === 'stsz') {
    const rows = trimmed.sizes ?? [];
    const body = new Uint8Array(12 + rows.length * 4);
    const view = new DataView(body.buffer);
    body.set(vf(track.boxes.stsz), 0);
    view.setUint32(4, trimmed.uniform);
    view.setUint32(8, trimmed.count);
    rows.forEach((size, index) => view.setUint32(12 + index * 4, size));
    return body;
  }
  // stco / co64
  const wide = track.boxes.offsets.type === 'co64';
  return fullBox(vf(track.boxes.offsets), trimmed.offsets, wide ? 8 : 4, (view, at, offset) => {
    if (wide) view.setBigUint64(at, BigInt(Math.max(0, Math.round(offset))));
    else view.setUint32(at, Math.max(0, Math.round(offset)));
  });
}

const TABLE_TYPES = new Set(['stts', 'ctts', 'stss', 'stsc', 'stsz', 'stco', 'co64']);

/**
 * moov 를 통째로 다시 쓴다.
 *
 * 모르는 상자는 바이트 그대로 옮긴다 — 우리가 이해 못 하는 것을 함부로 버리지
 * 않는다. 조각마다 하나씩 들어 있어 어긋나 버리는 상자들만 뺀다(DROP).
 */
function rebuild(bytes, node, plans, state) {
  const pieces = [];
  for (const child of boxes(bytes, node.dataStart, node.end)) {
    if (DROP.has(child.type)) continue;

    if (child.type === 'trak') {
      const plan = plans.get(child.start);
      if (!plan) continue;                       // 다룰 수 없는 트랙은 뺀다
      pieces.push(box('trak', rebuild(bytes, child, plans, { ...state, plan })));
      continue;
    }
    if (CONTAINERS.has(child.type)) {
      pieces.push(box(child.type, rebuild(bytes, child, plans, state)));
      continue;
    }
    if (state.plan && TABLE_TYPES.has(child.type)) {
      const { track, trimmed } = state.plan;
      if (child.type === 'ctts' && !trimmed.ctts) continue;
      if (child.type === 'stss' && !trimmed.stss) continue;
      pieces.push(box(child.type, tableBody(bytes, track, trimmed, child.type)));
      continue;
    }
    // mvhd · tkhd · mdhd 의 '길이' 는 빼기로 구하지 않고 **새 표에서 직접 센다.**
    // 잘린 자리가 조각 한가운데면 빼기와 실제 길이가 몇 밀리초 어긋난다.
    if (child.type === 'mvhd' || child.type === 'tkhd' || child.type === 'mdhd') {
      const copy = bytes.slice(child.start, child.end);
      const inner = { ...child, start: 0, dataStart: child.dataStart - child.start, end: child.end - child.start };
      const slot = durationSlot(copy, inner);
      const duration = child.type === 'mvhd'
        ? state.movieTicks
        : child.type === 'mdhd'
          ? state.plan.mediaDuration        // 실제로 든 매체
          : state.plan.movieTicks;          // 보여 주는 길이
      writeSlot(copy, slot, duration);
      pieces.push(copy);
      // 편집 목록은 tkhd 바로 뒤에 온다. 옛것은 뺐으니 새로 끼워 넣는다.
      if (child.type === 'tkhd' && state.plan) pieces.push(state.plan.edts);
      continue;
    }
    pieces.push(bytes.subarray(child.start, child.end));
  }

  const total = pieces.reduce((size, piece) => size + piece.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

// --- 계획 세우기 -----------------------------------------------------------

/**
 * 어디를 지우고 moov 를 어떻게 다시 쓸지 정한다. 파일은 바꾸지 않는다.
 *
 * 돌려주는 `cutMs` 는 **실제로 잘린 지점**이다. 덩이 경계이면서 키프레임인 곳을
 * 찾느라 요청한 값보다 뒤일 수 있다.
 */
export async function planMp4Cut(file, wantMs, onProgress) {
  if (!(wantMs > 0)) throw new Error('잘라낼 길이를 정해 주세요.');
  const reader = new SliceReader(file, 1 << 20);

  // 1) moov 와 mdat 을 찾는다. 머리말만 읽으므로 거의 공짜다.
  let moovBox = null;
  let mdatBox = null;
  for (let at = 0; at < file.size; ) {
    // 맨 바깥 상자는 파일만큼 클 수 있다. 머리말만 보고 건너뛴다.
    const head = await reader.ensure(at, 16);
    if (head.length < 8) break;
    let size = u32(head, 0);
    const type = readAscii(head.subarray(4, 8));
    let headerSize = 8;
    if (size === 1) {
      if (head.length < 16) break;
      size = u64(head, 8);
      headerSize = 16;
    } else if (size === 0) {
      size = file.size - at;
    }
    if (size < headerSize) break;
    const span = { type, start: at, dataStart: at + headerSize, end: at + size };
    if (type === 'moov') moovBox = span;
    if (type === 'mdat') mdatBox = span;
    // 쪼개진 MP4(DASH·HLS 용)는 표가 조각마다 흩어져 있어 방식이 다르다.
    if (type === 'moof') {
      throw new Error('조각으로 쪼개진 MP4(fragmented) 는 아직 자를 수 없습니다.');
    }
    at = span.end;
    onProgress?.(at, file.size);
  }
  if (!moovBox || !mdatBox) throw new Error('moov 또는 mdat 을 찾지 못했습니다.');

  // 2) moov 는 통째로 읽는다(보통 몇 메가바이트다).
  const bytes = await reader.read(moovBox.start, moovBox.end - moovBox.start);
  const moov = readBox(bytes, 0, bytes.length);
  const mvhd = findBox(bytes, moov.dataStart, moov.end, 'mvhd');
  if (!mvhd) throw new Error('mvhd 를 찾지 못했습니다.');
  const movieTimescale = timescaleOf(bytes, mvhd);

  const tracks = [];
  for (const trak of boxes(bytes, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const parsed = parseTrack(bytes, trak);
    if (parsed) tracks.push(parsed);
  }
  if (!tracks.length) throw new Error('다룰 수 있는 트랙이 없습니다.');

  // 3) 자를 자리: 영상 트랙에서 '덩이의 첫 조각이면서 키프레임' 인 곳.
  const video = tracks.find((track) => track.handler === VIDEO_HANDLER) ?? tracks[0];
  const videoTimes = sampleTimes(video.stts, video.stsz.count);
  const videoMediaTicks = video.stts.reduce((sum, run) => sum + run.count * run.delta, 0);
  const wantSeconds = wantMs / 1000;
  if (wantSeconds * video.timescale + video.editOffset >= videoMediaTicks) {
    throw new Error('영상 길이보다 뒤를 잘라낼 수는 없습니다.');
  }

  // 풀어 보기는 키프레임에서만 시작할 수 있다. 그래서 요청 시각 **바로 앞**
  // 키프레임을 고른다. 뒤쪽을 고르면 요청한 그림 자체를 잃는다.
  const syncs = video.stss ?? videoTimes.map((_, index) => index + 1);
  const wantTicks = wantSeconds * video.timescale + video.editOffset;
  let cutSample = 0;
  for (const number of syncs) {
    if (videoTimes[number - 1] <= wantTicks) cutSample = number;
    else break;
  }
  if (!cutSample) throw new Error('그 앞에 키프레임이 없어 자를 수 없습니다.');
  const anchorSeconds = (videoTimes[cutSample - 1] - video.editOffset) / video.timescale;

  // 4) 트랙마다 어디서부터 남길지. 키프레임까지 되감아 두고, 요청 시각과의
  //    차이는 편집 목록에 적어 **'풀어는 보되 보여 주지는 말라'** 고 시킨다.
  const plans = new Map();
  let keepFrom = Infinity;
  for (const track of tracks) {
    const times = sampleTimes(track.stts, track.stsz.count);
    let from = cutSample - 1;
    if (track !== video) {
      const anchorTicks = anchorSeconds * track.timescale + track.editOffset;
      from = 0;
      while (from + 1 < times.length && times[from + 1] <= anchorTicks) from += 1;
    }
    const firsts = chunkFirstSamples(track.stsc, track.offsets.length);
    let chunk = 0;
    while (chunk + 1 < firsts.length && firsts[chunk + 1] <= from) chunk += 1;
    const sizeOf = (index) => (track.stsz.sizes ? track.stsz.sizes[index] : track.stsz.uniform);
    let offset = track.offsets[chunk];
    for (let s = firsts[chunk]; s < from; s += 1) offset += sizeOf(s);

    // 실측으로 맞춘 ffmpeg 의 셈: 요청 시각 − 남긴 첫 조각의 시각.
    const behind = Math.max(0, wantSeconds * track.timescale + track.editOffset - times[from]);
    plans.set(track.trak.start, {
      track,
      from,
      // 영상·소리는 편집 목록으로 숨기고, 자막은 첫 조각을 줄여서 맞춘다.
      mediaTime: TEXT_HANDLERS.has(track.handler) ? 0 : behind,
      shorten: TEXT_HANDLERS.has(track.handler) ? behind : 0,
    });
    keepFrom = Math.min(keepFrom, offset);
  }

  const mdatDataStart = mdatBox.dataStart;
  const dropBytes = Math.max(0, Math.floor(keepFrom - mdatDataStart));

  // 5) moov 를 두 번 짓는다. 길이를 먼저 재야 옮길 양을 알 수 있기 때문이다.
  const build = (shift) => {
    let movieTicks = 0;
    for (const plan of plans.values()) {
      plan.trimmed = trimTrack(plan.track, plan.from, plan.shorten, shift);
      // mdhd 에는 **실제 매체 길이**(앞에 숨긴 몇 장까지)를, tkhd·mvhd 에는
      // **보여 주는 길이**를 적는다. ffmpeg 도 그렇게 적는다(실측).
      plan.mediaDuration = plan.trimmed.stts.reduce((sum, run) => sum + run.count * run.delta, 0);
      plan.presented = Math.max(0, plan.mediaDuration - plan.mediaTime);
      plan.movieTicks = (plan.presented / plan.track.timescale) * movieTimescale;
      plan.edts = makeEdts(plan.mediaTime, plan.movieTicks);
      movieTicks = Math.max(movieTicks, plan.movieTicks);
    }
    return box('moov', rebuild(bytes, moov, plans, { movieTimescale, movieTicks }));
  };

  const measured = build(0);
  const moovShift = moovBox.start < mdatBox.start ? measured.length - (moovBox.end - moovBox.start) : 0;
  const newMoov = build(moovShift - dropBytes);

  // 6) 고칠 곳: moov 를 통째로 갈고, mdat 머리말의 길이를 줄이고, 앞부분을 덜어 낸다.
  const mdatHeader = mdatBox.dataStart - mdatBox.start;
  const newMdatSize = mdatBox.end - mdatBox.start - dropBytes;
  const header = new Uint8Array(mdatHeader);
  header.set(bytes.length ? new Uint8Array(0) : new Uint8Array(0));
  const mdatHead = await reader.read(mdatBox.start, mdatHeader);
  header.set(mdatHead);
  const view = new DataView(header.buffer);
  if (mdatHeader === 16) view.setBigUint64(8, BigInt(newMdatSize));
  else view.setUint32(0, newMdatSize);

  const edits = [
    { start: moovBox.start, length: moovBox.end - moovBox.start, bytes: newMoov },
    { start: mdatBox.start, length: mdatHeader, bytes: header },
  ];
  if (dropBytes > 0) edits.push({ start: mdatDataStart, length: dropBytes, bytes: new Uint8Array(0) });
  edits.sort((a, b) => a.start - b.start);

  onProgress?.(file.size, file.size);
  return {
    cutMs: wantMs,                       // 요청한 바로 그 시각에서 시작한다
    keyframeMs: Math.round(anchorSeconds * 1000),   // 풀어 보기를 시작하는 자리
    prerollMs: Math.round((wantSeconds - anchorSeconds) * 1000),
    wantMs,
    dropBytes,
    edits,
    fileSize: file.size,
    newSize: editedSize(edits, file.size),
    bytesRead: reader.bytesFetched,
  };
}

export function mp4CutBlob(file, plan) {
  return editedBlob(file, plan.edits, 'video/mp4');
}

export function writeMp4Cut(file, plan, writable, options) {
  return writeEdited(file, plan.edits, writable, options);
}
