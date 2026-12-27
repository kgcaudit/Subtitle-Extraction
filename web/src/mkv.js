// MKV(Matroska)/WebM 의 자막 트랙만 뽑아낸다.
// 자막 블록만 모으므로 파일 전체를 메모리에 올리지 않는다.

import { SliceReader, readAscii, readUtf8 } from './reader.js';

const ID = {
  SEGMENT: 0x18538067,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  FLAG_DEFAULT: 0x88,
  // 자막 종류 표시. mkvmerge 가 쓴 파일에서 번호를 직접 확인했다.
  FLAG_FORCED: 0x55aa,
  FLAG_HEARING_IMPAIRED: 0x55ab,
  FLAG_VISUAL_IMPAIRED: 0x55ac,
  FLAG_TEXT_DESCRIPTIONS: 0x55ad,
  FLAG_ORIGINAL: 0x55ae,
  FLAG_COMMENTARY: 0x55af,
  NAME: 0x536e,
  CODEC_ID: 0x86,
  CODEC_PRIVATE: 0x63a2,
  LANGUAGE: 0x22b59c,
  LANGUAGE_IETF: 0x22b59d,
  CLUSTER: 0x1f43b675,
  CLUSTER_TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  BLOCK_DURATION: 0x9b,
  SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_TRACK: 0xf7,
  CUE_CLUSTER_POSITION: 0xf1,
  CUE_RELATIVE_POSITION: 0xf0,
};

/**
 * 색인을 따라갈 때 한 번에 가져올 크기.
 *
 * 자막 블록은 수백 바이트뿐인데 여기저기 흩어져 있다. 크게 잡으면 쓰지도 않을
 * 옆 영상 데이터까지 딸려 온다. 실측(374MB 영상): 64KB 로 잡으면 44.5MB 를
 * 읽고, 4KB 로 잡으면 3.0MB 만 읽는다.
 */
const CUE_CHUNK_SIZE = 4 << 10;

/**
 * 색인을 따라갈 때 한꺼번에 몇 자리를 읽을지.
 *
 * 자리를 미리 다 알고 있으므로 차례로 기다릴 이유가 없다. 이게 중요한 이유는
 * **휴대폰에서 파일 한 번 읽는 데 붙는 지연** 때문이다. 읽는 양이 아무리 적어도
 * 작은 읽기를 수백 번 줄 세우면 지연만 쌓인다.
 *
 * 실측(374MB 영상, 자막 1,200줄 / 한 번 읽을 때 5밀리초 지연을 가정):
 *
 *   전체 훑기        356번 읽기, 372.8MB  →  2.70초
 *   색인, 차례로     721번 읽기,   3.0MB  →  3.97초   ← 오히려 느리다
 *   색인, 한꺼번에   721번 읽기,   3.0MB  →  0.61초
 */
const CUE_FETCH_CONCURRENCY = 8;

/** 처음 이만큼을 읽어 보고 한 조각도 안 나오면 색인을 믿지 않는다. */
const CUE_TRUST_PROBE = 16;

/**
 * 훑을 때 한 번에 가져오는 크기. 색인과 견줄 때 '훑으면 몇 번 읽나' 의 기준이다.
 */
const SCAN_CHUNK_SIZE = 1 << 20;

/** 클러스터 앞머리에서 시각을 찾을 때 여기까지만 본다. */
const CLUSTER_HEAD_LIMIT = 4 << 10;

export function readVint(bytes, position, keepMarker) {
  const first = bytes[position];
  if (first === undefined || first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i += 1) value = value * 256 + bytes[position + i];
  return { value, length, unknown: !keepMarker && value === Math.pow(2, 7 * length) - 1 };
}

export async function readElementHeader(reader, offset) {
  const head = await reader.ensure(offset, 12);
  if (head.length < 2) return null;
  const id = readVint(head, 0, true);
  if (!id) return null;
  const size = readVint(head, id.length, false);
  if (!size) return null;
  return {
    id: id.value,
    dataStart: offset + id.length + size.length,
    dataSize: size.unknown ? Infinity : size.value,
  };
}

export function readUint(bytes) {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

const CODEC_MIME = {
  'S_HDMV/PGS': 'application/pgs',
  S_VOBSUB: 'application/vobsub',
  S_DVBSUB: 'application/dvbsubs',
  'S_TEXT/UTF8': 'application/x-subrip',
  'S_TEXT/ASCII': 'application/x-subrip',
  'S_TEXT/ASS': 'text/x-ssa',
  'S_TEXT/SSA': 'text/x-ssa',
  'S_TEXT/WEBVTT': 'text/vtt',
};

/** 자막 트랙 목록을 읽는다. Tracks 요소만 훑으므로 파일 앞부분만 건드린다. */
export async function listSubtitleTracks(file) {
  const reader = new SliceReader(file);
  const tracks = [];
  // 자막이 아닌 트랙도 센다. '자막이 없다' 와 '아무것도 못 읽었다' 는 전혀 다른
  // 일인데, 세어 두지 않으면 화면에서 둘을 가릴 수가 없다.
  const others = { video: 0, audio: 0, other: 0 };
  let timestampScale = 1000000;

  let offset = 0;
  while (offset < reader.size) {
    const element = await readElementHeader(reader, offset);
    if (!element) break;

    if (element.id === ID.SEGMENT) {
      offset = element.dataStart;
      continue;
    }
    if (element.id === ID.INFO || element.id === ID.TRACKS) {
      const end = element.dataStart + element.dataSize;
      let inner = element.dataStart;
      while (inner < end) {
        const child = await readElementHeader(reader, inner);
        if (!child) break;
        if (child.id === ID.TIMESTAMP_SCALE) {
          timestampScale = readUint(await reader.ensure(child.dataStart, child.dataSize));
        } else if (child.id === ID.TRACK_ENTRY) {
          const track = await readTrackEntry(reader, child);
          if (track.trackType === 17) tracks.push(track);
          else if (track.trackType === 1) others.video += 1;
          else if (track.trackType === 2) others.audio += 1;
          else others.other += 1;
        }
        inner = child.dataStart + child.dataSize;
      }
      offset = end;
      continue;
    }
    if (element.id === ID.CLUSTER) break; // 트랙 정보는 클러스터 앞에 있다
    offset = element.dataStart + element.dataSize;
  }

  tracks.forEach((track, index) => {
    track.subtitleIndex = index;
  });
  return { tracks, others, timestampScale, bytesFetched: reader.bytesFetched };
}

async function readTrackEntry(reader, element) {
  const end = element.dataStart + element.dataSize;
  let offset = element.dataStart;
  const entry = {
    trackNumber: 0,
    trackType: 0,
    codecId: '',
    language: null,
    // 옛 Language(ISO 639-2)와 LanguageIETF(BCP 47) 둘 다 들어 있을 수 있다.
    // 규격상 IETF 가 우선이라 따로 받아 두고 마지막에 고른다 — 덮어쓰기에
    // 맡기면 파일에 적힌 순서에 결과가 달라진다.
    languageLegacy: null,
    languageIetf: null,
    name: null,
    codecPrivate: null,
    // FlagDefault 는 적혀 있지 않으면 1 이다(규격 기본값). false 로 두면 '기본'
    // 트랙을 기본이 아니라고 읽게 된다 — mkvmerge 도 ffprobe 도 1 로 읽는 것을
    // 실제 파일로 확인했다.
    default: true,
    forced: false,
    hearingImpaired: false,
    visualImpaired: false,
    textDescriptions: false,
    original: false,
    commentary: false,
  };

  while (offset < end) {
    const child = await readElementHeader(reader, offset);
    if (!child) break;
    const data = await reader.ensure(child.dataStart, Math.min(child.dataSize, 1 << 16));
    switch (child.id) {
      case ID.TRACK_NUMBER: entry.trackNumber = readUint(data); break;
      case ID.TRACK_TYPE: entry.trackType = readUint(data); break;
      case ID.CODEC_ID: entry.codecId = readAscii(data); break;
      case ID.LANGUAGE: entry.languageLegacy = readAscii(data) || entry.languageLegacy; break;
      case ID.LANGUAGE_IETF: entry.languageIetf = readAscii(data) || entry.languageIetf; break;
      case ID.NAME: entry.name = readUtf8(data) || entry.name; break;
      case ID.CODEC_PRIVATE: entry.codecPrivate = new Uint8Array(data); break;
      case ID.FLAG_DEFAULT: entry.default = readUint(data) === 1; break;
      case ID.FLAG_FORCED: entry.forced = readUint(data) === 1; break;
      case ID.FLAG_HEARING_IMPAIRED: entry.hearingImpaired = readUint(data) === 1; break;
      case ID.FLAG_VISUAL_IMPAIRED: entry.visualImpaired = readUint(data) === 1; break;
      case ID.FLAG_TEXT_DESCRIPTIONS: entry.textDescriptions = readUint(data) === 1; break;
      case ID.FLAG_ORIGINAL: entry.original = readUint(data) === 1; break;
      case ID.FLAG_COMMENTARY: entry.commentary = readUint(data) === 1; break;
      default: break;
    }
    offset = child.dataStart + child.dataSize;
  }

  // 자막이 아닌 트랙도 돌려준다. 거르는 일은 부르는 쪽이 한다 — 무엇이 들어
  // 있었는지 세어야 하기 때문이다(17 = 자막).
  entry.language = entry.languageIetf || entry.languageLegacy;
  entry.mimeType = CODEC_MIME[entry.codecId] || entry.codecId;
  return entry;
}

/**
 * 자막 트랙의 샘플을 모은다.
 *
 * 클러스터 안을 걸으면서 자막이 아닌 블록은 내용을 읽지 않고 건너뛴다.
 * 덕분에 실제로 내려받는 양이 파일 크기보다 훨씬 적다.
 */
/**
 * 색인(Cues)을 따라 자막 블록 자리로 바로 건너뛴다. 못 쓰면 null.
 *
 * MKV 는 자막 조각이 영상·소리와 뒤섞여 파일 전체에 흩어져 있다. 그래서 그냥
 * 훑으면 **영상 파일을 통째로 읽게 된다**(실측: 374MB 영상에서 27KB 의 자막을
 * 얻으려고 372.8MB 를 읽었다 — 파일의 99.6%).
 *
 * 다행히 대부분의 MKV 에는 Cues 라는 색인이 있고, 만드는 도구들이 **자막
 * 트랙까지** 색인해 둔다. CueRelativePosition 까지 있으면 블록이 클러스터
 * 안 어디인지도 정확히 알 수 있어 그 자리만 집어 읽으면 된다.
 *
 * 실측(같은 374MB 영상): 372.8MB → 3.0MB 로 **125배** 줄었고, 나온 자막은
 * 훑어서 얻은 것과 바이트 하나까지 같았다.
 *
 * 색인이 없거나, 우리 트랙이 색인에 없거나, CueRelativePosition 이 빠진 옛날
 * 파일이면 null 을 돌려주고 원래대로 훑는다.
 */
async function readSamplesViaCues(file, trackNumbers, timestampScale, onProgress) {
  const reader = new SliceReader(file, CUE_CHUNK_SIZE);
  const scaleMs = timestampScale / 1e6;

  const segmentStart = await findSegmentStart(reader);
  if (segmentStart === null) return null;

  const cuesPosition = await findCuesPosition(reader, segmentStart);
  if (cuesPosition === null) return null;

  // 트랙마다 색인 자리를 따로 모은 뒤 하나로 합쳐 읽는다. 여러 트랙의 자막이
  // 같은 클러스터에 들어 있는 일이 흔해서, 합쳐 읽으면 머리말을 나눠 쓴다.
  const cues = await readCuePoints(reader, cuesPosition, trackNumbers);
  if (globalThis.__DBG) console.error('  cues:', cues && [...cues].map(([k,v])=>`${k}=${v.length}`).join(','));
  if (!cues) return null;

  const points = [];
  for (const [track, list] of cues) {
    list.forEach((point, order) => points.push({ ...point, track, order }));
  }
  if (!points.length) return null;
  if (!worthFollowingCues(points.length, file.size)) return null;

  // 파일 앞쪽부터 읽도록 자리 순으로 정렬한다. 결과는 트랙별 차례대로 담는다.
  points.sort((a, b) => a.cluster - b.cluster || a.relative - b.relative);

  const clusters = new Map();
  const found = new Array(points.length).fill(null);
  const readers = [reader];

  // 색인을 곧이곧대로 믿지 않는다. 앞쪽 몇 자리를 먼저 읽어 보고 한 조각도
  // 안 나오면, 나머지 수백 자리를 헛되이 읽지 말고 바로 훑는 쪽으로 넘긴다.
  // (자리 계산이 다른 만듦새의 파일에서 헛수고 + 훑기로 두 배 느려지는 것을 막는다.)
  const probe = Math.min(CUE_TRUST_PROBE, points.length);
  const context = { file, segmentStart, scaleMs, clusters, readers };
  await fetchPoints(points, 0, probe, found, context);
  if (globalThis.__DBG) console.error('  probe 결과:', found.slice(0, probe).filter(Boolean).length, '/', probe);
  if (!found.slice(0, probe).some(Boolean)) return null;

  await fetchPoints(points, probe, points.length, found, {
    ...context,
    onProgress: onProgress && ((done) => onProgress(done, points.length)),
  });

  const bytesFetched = readers.reduce((total, one) => total + one.bytesFetched, 0);
  const byTrack = new Map([...cues.keys()].map((track) => [track, []]));
  let total = 0;
  points.forEach((point, index) => {
    const sample = found[index];
    if (!sample) return;
    byTrack.get(point.track)[point.order] = sample;
    total += 1;
  });
  if (!total) return null;

  onProgress?.(points.length, points.length);
  return new Map(
    [...byTrack].map(([track, list]) => [track, { samples: list.filter(Boolean), bytesFetched }]),
  );
}

/**
 * 색인을 따라가는 게 훑는 것보다 싼가.
 *
 * 둘 다 '파일을 몇 번 나눠 읽나' 로 값을 매긴다. 휴대폰에서는 한 번 읽을 때마다
 * 붙는 지연이 읽는 양보다 크게 작용하기 때문이다.
 *
 *   훑기   : 파일 크기 ÷ 1MB 번   (대신 파일을 통째로 읽는다)
 *   색인   : 자막 수 ÷ 동시에 읽는 수   (대신 몇 메가바이트만 읽는다)
 *
 * 작은 파일은 몇 번만 읽으면 끝이라 훑는 쪽이 낫고, 큰 파일은 색인이 압도적이다.
 * 색인이 이기는 쪽만 고르므로 어느 경우에도 손해가 없다.
 */
export function worthFollowingCues(pointCount, fileSize) {
  const scanReads = Math.ceil(fileSize / SCAN_CHUNK_SIZE);
  const cueReads = Math.ceil(pointCount / CUE_FETCH_CONCURRENCY);
  return cueReads < scanReads;
}

/**
 * 자막 자리 [from, to) 를 여러 개씩 한꺼번에 읽어 found 에 채운다.
 *
 * 읽는 순서는 섞여도 결과는 자리 번호대로 들어가므로 차례가 흐트러지지 않는다.
 * 일꾼마다 자기 읽기 버퍼를 따로 쓴다 — 하나를 나눠 쓰면 서로 덮어쓴다.
 */
async function fetchPoints(points, from, to, found, context) {
  const { file, segmentStart, scaleMs, clusters, readers, onProgress } = context;
  const workers = Math.min(CUE_FETCH_CONCURRENCY, to - from);
  if (workers <= 0) return;

  let next = from;
  let done = 0;

  await Promise.all(Array.from({ length: workers }, async (_unused, slot) => {
    const reader = readers[slot] ?? (readers[slot] = new SliceReader(file, CUE_CHUNK_SIZE));
    for (;;) {
      const index = next;
      next += 1;
      if (index >= to) return;

      const point = points[index];
      const cluster = await readClusterHead(reader, segmentStart + point.cluster, clusters);
      if (cluster) {
        found[index] = await readBlockAt(reader, cluster.dataStart + point.relative,
                                         point.track, cluster.timestamp, scaleMs);
      }
      done += 1;
      if (onProgress && done % 32 === 0) onProgress(from + done);
    }
  }));
}

async function findSegmentStart(reader) {
  let offset = 0;
  for (let guard = 0; guard < 8; guard += 1) {
    const element = await readElementHeader(reader, offset);
    if (!element) return null;
    if (element.id === ID.SEGMENT) return element.dataStart;
    if (!Number.isFinite(element.dataSize)) return null;
    offset = element.dataStart + element.dataSize;
  }
  return null;
}

/** SeekHead(맨 앞의 차례표)에서 Cues 가 어디 있는지 찾는다. */
async function findCuesPosition(reader, segmentStart) {
  let offset = segmentStart;
  for (let guard = 0; guard < 32; guard += 1) {
    const element = await readElementHeader(reader, offset);
    if (!element || !Number.isFinite(element.dataSize)) return null;
    if (element.id === ID.CLUSTER) return null;        // 차례표 없이 알맹이가 시작됐다
    if (element.id === ID.CUES) return offset;          // 차례표가 없어도 직접 만났다면 그대로
    if (element.id === ID.SEEK_HEAD) {
      const body = await reader.read(element.dataStart, element.dataSize);
      const found = findCuesInSeekHead(body, segmentStart);
      if (found !== null) return found;
    }
    offset = element.dataStart + element.dataSize;
  }
  return null;
}

function findCuesInSeekHead(body, segmentStart) {
  for (const seek of iterateElements(body)) {
    if (seek.id !== ID.SEEK) continue;
    let elementId = null;
    let position = null;
    for (const field of iterateElements(body, seek.dataStart, seek.dataStart + seek.dataSize)) {
      if (field.id === ID.SEEK_ID) elementId = readUint(body.subarray(field.dataStart, field.dataStart + field.dataSize));
      if (field.id === ID.SEEK_POSITION) position = readUint(body.subarray(field.dataStart, field.dataStart + field.dataSize));
    }
    if (elementId === ID.CUES && position !== null) return segmentStart + position;
  }
  return null;
}

/** Cues 안에서 이 트랙의 (클러스터 위치, 블록 상대 위치)만 모은다. */
async function readCuePoints(reader, cuesPosition, trackNumbers) {
  const cues = await readElementHeader(reader, cuesPosition);
  if (!cues || cues.id !== ID.CUES || !Number.isFinite(cues.dataSize)) return null;

  const body = await reader.read(cues.dataStart, cues.dataSize);
  const wanted = new Set(trackNumbers);
  const byTrack = new Map(trackNumbers.map((number) => [number, []]));

  for (const point of iterateElements(body)) {
    if (point.id !== ID.CUE_POINT) continue;
    for (const positions of iterateElements(body, point.dataStart, point.dataStart + point.dataSize)) {
      if (positions.id !== ID.CUE_TRACK_POSITIONS) continue;
      let track = null;
      let cluster = null;
      let relative = null;
      for (const field of iterateElements(body, positions.dataStart, positions.dataStart + positions.dataSize)) {
        const value = () => readUint(body.subarray(field.dataStart, field.dataStart + field.dataSize));
        if (field.id === ID.CUE_TRACK) track = value();
        else if (field.id === ID.CUE_CLUSTER_POSITION) cluster = value();
        else if (field.id === ID.CUE_RELATIVE_POSITION) relative = value();
      }
      if (!wanted.has(track)) continue;
      // 블록 자리를 모르면 클러스터를 통째로 읽어야 해서 남는 게 없다. 훑는 쪽이 낫다.
      if (cluster === null || relative === null) return null;
      byTrack.get(track).push({ cluster, relative });
    }
  }

  // 한 트랙이라도 색인에 없으면 그 트랙만 따로 훑어야 해서 이득이 사라진다.
  // 차라리 다 같이 한 번 훑는 편이 낫다.
  for (const list of byTrack.values()) if (!list.length) return null;
  return byTrack;
}

/** 클러스터 앞머리에서 시각을 읽는다. 같은 클러스터는 한 번만 읽는다. */
function readClusterHead(reader, clusterPosition, cache) {
  // 여러 자리가 같은 클러스터에 들어 있다. 한꺼번에 읽을 때 같은 머리말을 두 번
  // 읽지 않도록, 결과가 아니라 '읽고 있는 중' 을 담아 둔다.
  const cached = cache.get(clusterPosition);
  if (cached) return cached;

  const pending = loadClusterHead(reader, clusterPosition);
  cache.set(clusterPosition, pending);
  return pending;
}

async function loadClusterHead(reader, clusterPosition) {
  const cluster = await readElementHeader(reader, clusterPosition);
  if (!cluster || cluster.id !== ID.CLUSTER) return null;

  // 시각이 첫 자식이라는 보장이 없다 — 앞에 CRC-32 나 Void 가 오기도 한다.
  // 다만 블록보다는 반드시 앞이므로 첫 블록을 만나면 멈춘다.
  let timestamp = 0;
  let offset = cluster.dataStart;
  const limit = cluster.dataStart + Math.min(cluster.dataSize, CLUSTER_HEAD_LIMIT);
  while (offset < limit) {
    const child = await readElementHeader(reader, offset);
    if (!child || !Number.isFinite(child.dataSize)) break;
    if (child.id === ID.CLUSTER_TIMESTAMP) {
      timestamp = readUint(await reader.ensure(child.dataStart, child.dataSize));
      break;
    }
    if (child.id === ID.SIMPLE_BLOCK || child.id === ID.BLOCK_GROUP) break;
    offset = child.dataStart + child.dataSize;
  }

  return { dataStart: cluster.dataStart, timestamp };
}

/** 블록 하나를 읽어 자막 조각으로 만든다. 남의 트랙이면 null. */
async function readBlockAt(reader, position, trackNumber, clusterTimestamp, scaleMs) {
  const element = await readElementHeader(reader, position);
  if (!element || !Number.isFinite(element.dataSize)) return null;

  let block = element;
  let duration = null;

  if (element.id === ID.BLOCK_GROUP) {
    const end = element.dataStart + element.dataSize;
    let inner = element.dataStart;
    block = null;
    while (inner < end) {
      const child = await readElementHeader(reader, inner);
      if (!child || !Number.isFinite(child.dataSize)) break;
      if (child.id === ID.BLOCK) block = child;
      else if (child.id === ID.BLOCK_DURATION) {
        duration = readUint(await reader.ensure(child.dataStart, child.dataSize));
      }
      inner = child.dataStart + child.dataSize;
    }
    if (!block) return null;
  } else if (element.id !== ID.SIMPLE_BLOCK) {
    return null;
  }

  const samples = [];
  await collectBlock(reader, block, new Map([[trackNumber, samples]]),
                     clusterTimestamp, scaleMs, duration);
  return samples[0] ?? null;
}

/** 바이트 덩어리 안의 EBML 요소를 차례로 훑는다(이미 메모리에 있는 것 전용). */
export function* iterateElements(bytes, start = 0, end = bytes.length) {
  let offset = start;
  while (offset < end) {
    const id = readVint(bytes, offset, true);
    if (!id) return;
    const size = readVint(bytes, offset + id.length, false);
    if (!size) return;
    const dataStart = offset + id.length + size.length;
    if (dataStart + size.value > end) return;
    yield { id: id.value, dataStart, dataSize: size.value };
    offset = dataStart + size.value;
  }
}

export async function readSubtitleSamples(file, trackNumber, timestampScale, onProgress) {
  const byTrack = await readSamplesForTracks(file, [trackNumber], timestampScale, onProgress);
  return byTrack.get(trackNumber) ?? { samples: [], bytesFetched: 0 };
}

/**
 * 여러 트랙의 자막 조각을 **파일을 한 번만 지나가며** 모은다.
 *
 * 트랙마다 따로 읽으면 파일을 트랙 수만큼 반복해서 읽는다(실측: 83MB 파일에서
 * 자막 트랙 3개를 뽑으면 247.9MB — 파일의 299% 를 읽었다). mkvextract 처럼 한 번
 * 지나가며 필요한 트랙을 동시에 주워 담으면 한 번으로 끝난다.
 *
 * @returns Map<트랙번호, { samples, bytesFetched }>
 */
export async function readSamplesForTracks(file, trackNumbers, timestampScale, onProgress) {
  const wanted = [...new Set(trackNumbers)];
  if (!wanted.length) return new Map();

  // 색인이 있으면 자막 자리로 바로 건너뛴다. 없으면 처음부터 훑는다.
  try {
    const viaCues = await readSamplesViaCues(file, wanted, timestampScale, onProgress);
    if (viaCues) return viaCues;
  } catch (error) {
    // 색인이 깨져 있어도 훑어서 얻을 수 있으니 넘어간다. 다만 **우리 코드의 잘못**
    // 까지 삼키면 안 된다 — 실제로 함수 하나를 지워 놓고도 조용히 훑기로 돌아가는
    // 바람에 색인이 통째로 죽은 것을 한참 뒤에야 알았다.
    if (error instanceof ReferenceError || error instanceof TypeError) throw error;
    console.warn('색인을 읽지 못해 훑어서 찾습니다:', error);
  }
  return readSamplesByScanning(file, wanted, timestampScale, onProgress);
}

/**
 * 파일을 처음부터 끝까지 훑어 자막 블록을 모은다. 색인을 못 쓸 때의 길이다.
 *
 * 자막 조각이 영상·소리와 뒤섞여 흩어져 있고 어디 있는지 알려 주는 표가 없으므로,
 * 덩어리 머리말을 하나씩 짚어 가며 지나갈 수밖에 없다. 남의 트랙 알맹이는 읽지
 * 않지만 머리말이 수십 킬로바이트마다 흩어져 있어 결국 파일 대부분을 지나간다.
 * (시험에 쓰려고 따로 내보낸다 — 색인 경로와 결과가 같은지 맞춰 보기 위해서다.)
 */
export async function readSamplesByScanning(file, trackNumbers, timestampScale, onProgress) {
  const wanted = Array.isArray(trackNumbers) ? [...new Set(trackNumbers)] : [trackNumbers];
  const reader = new SliceReader(file);
  const buckets = new Map(wanted.map((number) => [number, []]));
  const scaleMs = timestampScale / 1e6;

  let offset = 0;
  let clusterEnd = 0;
  let clusterTimestamp = 0;
  let insideCluster = false;

  while (offset < reader.size) {
    const element = await readElementHeader(reader, offset);
    if (!element) break;

    if (element.id === ID.SEGMENT) {
      offset = element.dataStart;
      continue;
    }
    if (element.id === ID.CLUSTER) {
      insideCluster = true;
      clusterEnd = Number.isFinite(element.dataSize) ? element.dataStart + element.dataSize : reader.size;
      offset = element.dataStart;
      continue;
    }

    if (insideCluster && offset >= clusterEnd) insideCluster = false;

    if (insideCluster) {
      if (element.id === ID.CLUSTER_TIMESTAMP) {
        clusterTimestamp = readUint(await reader.ensure(element.dataStart, element.dataSize));
      } else if (element.id === ID.SIMPLE_BLOCK) {
        await collectBlock(reader, element, buckets, clusterTimestamp, scaleMs, null);
      } else if (element.id === ID.BLOCK_GROUP) {
        const groupEnd = element.dataStart + element.dataSize;
        let inner = element.dataStart;
        let duration = null;
        let blockElement = null;
        while (inner < groupEnd) {
          const child = await readElementHeader(reader, inner);
          if (!child) break;
          if (child.id === ID.BLOCK) blockElement = child;
          else if (child.id === ID.BLOCK_DURATION) {
            duration = readUint(await reader.ensure(child.dataStart, child.dataSize));
          }
          inner = child.dataStart + child.dataSize;
        }
        if (blockElement) {
          await collectBlock(reader, blockElement, buckets, clusterTimestamp, scaleMs, duration);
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

  // 한 번 지나가며 모았으므로 읽은 양은 트랙들이 나눠 쓴 값이다.
  return new Map(
    [...buckets].map(([number, samples]) => [number, { samples, bytesFetched: reader.bytesFetched }]),
  );
}

async function collectBlock(reader, element, buckets, clusterTimestamp, scaleMs, duration) {
  // 블록의 앞 4바이트만 읽어 트랙 번호를 확인한다. 남의 트랙이면 내용은 건드리지 않는다.
  const head = await reader.ensure(element.dataStart, Math.min(8, element.dataSize));
  const track = readVint(head, 0, false);
  if (!track) return;
  const samples = buckets.get(track.value);
  if (!samples) return;

  const payloadStart = element.dataStart + track.length + 3;
  const payloadSize = element.dataSize - track.length - 3;
  if (payloadSize <= 0) return;

  const full = await reader.ensure(element.dataStart, element.dataSize);
  const relative = (full[track.length] << 8) | full[track.length + 1];
  const signed = relative > 0x7fff ? relative - 0x10000 : relative;

  samples.push({
    startMs: Math.round((clusterTimestamp + signed) * scaleMs),
    durationMs: duration === null ? null : Math.round(duration * scaleMs),
    data: new Uint8Array(full.subarray(track.length + 3, element.dataSize)),
  });
}
