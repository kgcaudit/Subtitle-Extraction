// 영상 파일 안에 무엇이 들었는지 읽는다 — 트랙, 챕터, 첨부, 태그, 제목.
//
// 자막만 읽던 때와 다른 점은 **읽는 양**이다. 자막은 알맹이(클러스터)까지
// 들어가야 하지만, '뭐가 들었나' 는 앞쪽 차례표만 보면 된다. 그래서 여기서는
// SeekHead(맨 앞의 차례표)를 타고 필요한 자리로 바로 건너뛴다.
//
// 실측(8.1MB MKV): 맨 위를 차례로 훑으면 7,668KB 를 읽고, 차례표를 타면 65KB 만
// 읽는다. 휴대폰에서 기가바이트짜리 영상을 열 때 이 차이가 전부다.
//
// 첨부 파일은 **머리말만** 읽는다. 글꼴 하나가 수 메가바이트라 내용까지 읽으면
// 차례표를 탄 보람이 없어진다. 자리와 크기만 적어 두고, 실제로 내려받을 때
// 비로소 그 자리를 읽는다.

import { SliceReader, readAscii, readUtf8, u32, u64 } from './reader.js';
import { iterateElements, readUint, readVint } from './mkv.js';
import { boxes, findBox } from './mp4Cut.js';
import { sniff } from './container.js';
import { esdsConfig } from './audio.js';

const ID = {
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  CLUSTER: 0x1f43b675,

  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TITLE: 0x7ba9,
  MUXING_APP: 0x4d80,
  WRITING_APP: 0x5741,
  DATE_UTC: 0x4461,

  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_UID: 0x73c5,
  TRACK_TYPE: 0x83,
  FLAG_ENABLED: 0xb9,
  FLAG_DEFAULT: 0x88,
  FLAG_FORCED: 0x55aa,
  FLAG_HEARING_IMPAIRED: 0x55ab,
  FLAG_VISUAL_IMPAIRED: 0x55ac,
  FLAG_TEXT_DESCRIPTIONS: 0x55ad,
  FLAG_ORIGINAL: 0x55ae,
  FLAG_COMMENTARY: 0x55af,
  NAME: 0x536e,
  LANGUAGE: 0x22b59c,
  LANGUAGE_IETF: 0x22b59d,
  CODEC_ID: 0x86,
  CODEC_PRIVATE: 0x63a2,
  CODEC_NAME: 0x258688,
  DEFAULT_DURATION: 0x23e383,
  CONTENT_ENCODINGS: 0x6d80,
  CONTENT_ENCODING: 0x6240,
  CONTENT_ENCODING_TYPE: 0x5033,
  CONTENT_ENCODING_SCOPE: 0x5032,
  CONTENT_COMPRESSION: 0x5034,
  CONTENT_COMP_ALGO: 0x4254,
  CONTENT_COMP_SETTINGS: 0x4255,

  VIDEO: 0xe0,
  PIXEL_WIDTH: 0xb0,
  PIXEL_HEIGHT: 0xba,
  DISPLAY_WIDTH: 0x54b0,
  DISPLAY_HEIGHT: 0x54ba,

  AUDIO: 0xe1,
  SAMPLING_FREQUENCY: 0xb5,
  CHANNELS: 0x9f,
  BIT_DEPTH: 0x6264,

  CHAPTERS: 0x1043a770,
  EDITION_ENTRY: 0x45b9,
  EDITION_FLAG_HIDDEN: 0x45bd,
  EDITION_FLAG_ORDERED: 0x45dd,
  CHAPTER_ATOM: 0xb6,
  CHAPTER_UID: 0x73c4,
  CHAPTER_TIME_START: 0x91,
  CHAPTER_TIME_END: 0x92,
  CHAPTER_FLAG_HIDDEN: 0x98,
  CHAPTER_DISPLAY: 0x80,
  CHAP_STRING: 0x85,
  CHAP_LANGUAGE: 0x437c,

  ATTACHMENTS: 0x1941a469,
  ATTACHED_FILE: 0x61a7,
  FILE_DESCRIPTION: 0x467e,
  FILE_NAME: 0x466e,
  FILE_MIME_TYPE: 0x4660,
  FILE_DATA: 0x465c,
  FILE_UID: 0x46ae,

  TAGS: 0x1254c367,
  TAG: 0x7373,
  TARGETS: 0x63c0,
  TARGET_TYPE_VALUE: 0x68ca,
  TARGET_TYPE: 0x63ca,
  TAG_TRACK_UID: 0x63c5,
  SIMPLE_TAG: 0x67c8,
  TAG_NAME: 0x45a3,
  TAG_STRING: 0x4487,
  TAG_LANGUAGE: 0x447a,
};

/**
 * 요소 하나를 읽을 때 머리말로 떼어 보는 양. EBML 머리말은 번호 4바이트 +
 * 길이 8바이트가 최대다.
 *
 * **버퍼를 쓰지 않는 것이 핵심이다.** 처음에는 64KB 씩 미리 당겨 오는
 * SliceReader.ensure 를 썼는데, 머리말 12바이트를 보자고 64KB 를 끌어오는 바람에
 * 790KB 짜리 파일에서 318KB(40%)를 읽었다. 자리를 이미 알고 건너뛰는 일이라
 * 미리 당겨 올 이유가 없다 — 그래서 `read`(정확히 그만큼만)만 쓴다.
 */
const HEADER_BYTES = 12;

/** 한 요소를 통째로 메모리에 올릴 때의 상한. 이보다 크면 손대지 않는다. */
const BODY_CAP = 16 << 20;

/** 차례표를 몇 개까지 따라가나. 보통 1~2개다. */
const SEEK_HEAD_LIMIT = 8;

/** 트랙 종류(RFC 9559). 3·16·18·32·33 은 실제로 거의 안 쓰이지만 적어 둔다. */
const TRACK_TYPE = {
  1: { kind: 'video', label: '영상' },
  2: { kind: 'audio', label: '소리' },
  3: { kind: 'complex', label: '영상＋소리' },
  16: { kind: 'logo', label: '로고' },
  17: { kind: 'subtitle', label: '자막' },
  18: { kind: 'buttons', label: '단추' },
  32: { kind: 'control', label: '조종' },
  33: { kind: 'metadata', label: '덧정보' },
};

/** 종류별 사람 말. MP4 의 챕터 트랙처럼 표에 없는 것도 여기서 이름을 얻는다. */
export const KIND_LABEL = {
  video: '영상', audio: '소리', subtitle: '자막', chapters: '챕터',
  complex: '영상＋소리', logo: '로고', buttons: '단추', control: '조종',
  metadata: '덧정보', other: '그 밖',
};

/**
 * 코덱 이름을 사람 말로.
 *
 * 앞에서부터 맞춰 보므로 긴 것을 먼저 적는다 — `A_AAC/MPEG4/LC` 가
 * `A_AAC` 보다 앞에 와야 한다는 뜻은 아니고, 접두사가 겹칠 때 긴 쪽이
 * 이기도록 아래에서 길이순으로 고른다.
 */
const CODEC_NAMES = {
  'V_MPEG4/ISO/AVC': 'H.264',
  'V_MPEGH/ISO/HEVC': 'H.265 (HEVC)',
  'V_MPEG4/ISO/ASP': 'MPEG-4',
  'V_MPEG4/ISO/SP': 'MPEG-4',
  V_MPEG2: 'MPEG-2',
  V_MPEG1: 'MPEG-1',
  V_AV1: 'AV1',
  V_VP9: 'VP9',
  V_VP8: 'VP8',
  V_THEORA: 'Theora',
  'V_MS/VFW/FOURCC': 'VfW',
  V_QUICKTIME: 'QuickTime',
  V_PRORES: 'ProRes',
  A_AAC: 'AAC',
  A_AC3: 'AC-3 (돌비 디지털)',
  A_EAC3: 'E-AC-3 (돌비 디지털 플러스)',
  'A_DTS/EXPRESS': 'DTS Express',
  'A_DTS/LOSSLESS': 'DTS-HD MA',
  A_DTS: 'DTS',
  A_TRUEHD: '돌비 TrueHD',
  'A_MPEG/L3': 'MP3',
  'A_MPEG/L2': 'MP2',
  'A_MPEG/L1': 'MP1',
  A_FLAC: 'FLAC',
  A_OPUS: 'Opus',
  A_VORBIS: 'Vorbis',
  A_ALAC: 'ALAC',
  A_PCM: 'PCM',
  A_MS: 'WMA',
  'S_TEXT/UTF8': 'SRT',
  'S_TEXT/ASCII': 'SRT',
  'S_TEXT/ASS': 'ASS',
  'S_TEXT/SSA': 'SSA',
  'S_TEXT/WEBVTT': 'WebVTT',
  'S_TEXT/USF': 'USF',
  'S_HDMV/PGS': 'PGS (그림)',
  'S_HDMV/TEXTST': 'TextST',
  S_VOBSUB: 'VobSub (그림)',
  S_DVBSUB: 'DVB (그림)',
  S_KATE: 'Kate',
};

/** 그림으로 된 자막. 글자가 아니라 사진이라 글자처럼 다룰 수 없다. */
const PICTORIAL = new Set(['S_HDMV/PGS', 'S_VOBSUB', 'S_DVBSUB', 'subp', 'mp4s']);

function codecName(codecId) {
  if (!codecId) return '';
  if (CODEC_NAMES[codecId]) return CODEC_NAMES[codecId];
  // 접두사로 맞춘다. `A_AAC/MPEG4/LC` 처럼 뒤에 세부가 붙는 것들.
  const keys = Object.keys(CODEC_NAMES).sort((a, b) => b.length - a.length);
  for (const key of keys) if (codecId.startsWith(key)) return CODEC_NAMES[key];
  return codecId;
}

// --- 값 읽개 ---------------------------------------------------------------

/** EBML 실수. Duration 과 SamplingFrequency 가 이 꼴이다. */
function readFloat(bytes) {
  if (bytes.length === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length === 4) return view.getFloat32(0);
  if (bytes.length === 8) return view.getFloat64(0);
  // 규격 위반이지만 정수로 적어 둔 파일이 있다.
  return readUint(bytes);
}

/**
 * 마트로스카의 DateUTC — 2001-01-01 00:00 UTC 부터 센 나노초.
 *
 * 유닉스 기준(1970)이 아니라는 데 한 번 당했다. 978,307,200초 차이가 난다.
 */
const MATROSKA_EPOCH_MS = Date.UTC(2001, 0, 1);
function readDate(bytes) {
  if (bytes.length !== 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
  const ns = view.getBigInt64(0);
  return new Date(MATROSKA_EPOCH_MS + Number(ns / 1000000n));
}

/** 바이트 묶음 앞에서 요소 머리말을 푼다. */
function parseHeader(bytes, at = 0) {
  const id = readVint(bytes, at, true);
  if (!id) return null;
  const size = readVint(bytes, at + id.length, false);
  if (!size) return null;
  return {
    id: id.value,
    headerSize: id.length + size.length,
    dataSize: size.unknown ? Infinity : size.value,
  };
}

/** 그 자리의 요소 머리말만 읽는다 — 12바이트. */
async function headerAt(reader, position) {
  if (position < 0 || position >= reader.size) return null;
  const parsed = parseHeader(await reader.read(position, HEADER_BYTES));
  if (!parsed) return null;
  return { id: parsed.id, dataStart: position + parsed.headerSize, dataSize: parsed.dataSize };
}

/**
 * 그 자리의 요소를 통째로 읽어 알맹이를 돌려준다.
 *
 * Info·Tracks·Chapters·Tags 는 다 합쳐도 보통 수 KB 라 한 번에 올려 놓고
 * 동기로 훑는 쪽이 빠르고 읽기도 쉽다. 첨부만은 이렇게 하면 안 된다 —
 * 글꼴 하나가 수 메가바이트다.
 */
async function wholeElement(reader, position, expectedId) {
  if (position === undefined || position === null) return null;
  const element = await headerAt(reader, position);
  if (!element || element.id !== expectedId) return null;
  if (!Number.isFinite(element.dataSize) || element.dataSize > BODY_CAP) return null;
  return await reader.read(element.dataStart, element.dataSize);
}

/** 알맹이 안의 자식 요소 값을 바이트로. */
const valueOf = (body, element) => body.subarray(element.dataStart, element.dataStart + element.dataSize);

// --- 차례표 ----------------------------------------------------------------

/** SeekHead 를 읽어 `요소 번호 → 파일 안 자리` 로 만든다. */
function seekEntries(body, segmentStart, into) {
  for (const seek of iterateElements(body)) {
    if (seek.id !== ID.SEEK) continue;
    let elementId = null;
    let position = null;
    for (const field of iterateElements(body, seek.dataStart, seek.dataStart + seek.dataSize)) {
      const data = body.subarray(field.dataStart, field.dataStart + field.dataSize);
      if (field.id === ID.SEEK_ID) elementId = readUint(data);
      if (field.id === ID.SEEK_POSITION) position = readUint(data);
    }
    if (elementId !== null && position !== null && !into.has(elementId)) {
      into.set(elementId, segmentStart + position);
    }
  }
  return into;
}

/**
 * 세그먼트 맨 위를 훑어 '어디에 뭐가 있나' 를 모은다.
 *
 * 차례표가 있으면 그걸 믿고, 없으면 클러스터를 만날 때까지만 직접 훑는다.
 * 어느 쪽이든 **알맹이는 지나가지 않는다** — 클러스터를 보는 순간 멈춘다.
 */
async function mapSegment(reader) {
  // EBML 머리말을 지나 세그먼트를 찾는다.
  let segmentStart = null;
  let at = 0;
  for (let guard = 0; guard < 8; guard += 1) {
    const element = await headerAt(reader, at);
    if (!element) return null;
    if (element.id === ID.SEGMENT) {
      segmentStart = element.dataStart;
      break;
    }
    if (!Number.isFinite(element.dataSize)) return null;
    at = element.dataStart + element.dataSize;
  }
  if (segmentStart === null) return null;

  const found = new Map();
  let offset = segmentStart;
  let seekHeads = 0;

  for (let guard = 0; guard < 64; guard += 1) {
    const element = await headerAt(reader, offset);
    if (!element || !Number.isFinite(element.dataSize)) break;
    if (element.id === ID.CLUSTER) break;        // 여기서부터는 알맹이다
    if (element.id === ID.SEEK_HEAD && seekHeads < SEEK_HEAD_LIMIT) {
      seekHeads += 1;
      const body = await reader.read(element.dataStart, element.dataSize);
      seekEntries(body, segmentStart, found);
    } else if (!found.has(element.id)) {
      found.set(element.id, offset);
    }
    offset = element.dataStart + element.dataSize;
  }

  // 차례표가 가리킨 두 번째 SeekHead 도 펼쳐 준다 — 뒤쪽에 둔 Tags·Cues 를
  // 거기서 가리키는 파일이 있다.
  const nested = found.get(ID.SEEK_HEAD);
  if (nested !== undefined && seekHeads < SEEK_HEAD_LIMIT) {
    const element = await headerAt(reader, nested);
    if (element && Number.isFinite(element.dataSize)) {
      seekEntries(await reader.read(element.dataStart, element.dataSize), segmentStart, found);
    }
  }

  return { segmentStart, found };
}

// --- MKV: 각 부분 ----------------------------------------------------------

function readInfo(body) {
  const info = {
    title: '', durationMs: null, timestampScale: 1000000,
    muxingApp: '', writingApp: '', date: null,
  };
  if (!body) return info;
  let rawDuration = null;
  for (const child of iterateElements(body)) {
    const data = valueOf(body, child);
    switch (child.id) {
      case ID.TITLE: info.title = readUtf8(data); break;
      case ID.TIMESTAMP_SCALE: info.timestampScale = readUint(data) || 1000000; break;
      case ID.DURATION: rawDuration = readFloat(data); break;
      case ID.MUXING_APP: info.muxingApp = readUtf8(data); break;
      case ID.WRITING_APP: info.writingApp = readUtf8(data); break;
      case ID.DATE_UTC: info.date = readDate(data); break;
      default: break;
    }
  }
  // Duration 은 '눈금 몇 개' 로 적혀 있다. 눈금 하나가 TimestampScale 나노초.
  if (rawDuration !== null) info.durationMs = (rawDuration * info.timestampScale) / 1e6;
  return info;
}

function readTracks(body) {
  const tracks = [];
  if (!body) return tracks;
  for (const entry of iterateElements(body)) {
    if (entry.id === ID.TRACK_ENTRY) tracks.push(readOneTrack(body, entry));
  }
  return tracks;
}

function readOneTrack(body, entry) {
  const track = {
    id: 0,
    uid: null,
    kind: 'other',
    kindLabel: '그 밖',
    codecId: '',
    codec: '',
    codecName: '',
    codecPrivate: null,
    name: '',
    language: null,
    languageIetf: null,
    languageLegacy: null,
    enabled: true,
    default: true,          // 안 적혀 있으면 1 이 규격 기본값
    forced: false,
    hearingImpaired: false,
    visualImpaired: false,
    textDescriptions: false,
    original: false,
    commentary: false,
    compressed: false,
    pictorial: false,
    video: null,
    audio: null,
    defaultDurationNs: null,
    fps: null,
  };

  const end = entry.dataStart + entry.dataSize;
  for (const child of iterateElements(body, entry.dataStart, end)) {
    if (child.id === ID.VIDEO) { track.video = readVideo(body, child); continue; }
    if (child.id === ID.AUDIO) { track.audio = readAudio(body, child); continue; }
    if (child.id === ID.CONTENT_ENCODINGS) { readEncodings(body, child, track); continue; }
    const data = valueOf(body, child);
    switch (child.id) {
      case ID.TRACK_NUMBER: track.id = readUint(data); break;
      case ID.TRACK_UID: track.uid = readUint(data); break;
      case ID.TRACK_TYPE: {
        const type = TRACK_TYPE[readUint(data)];
        if (type) { track.kind = type.kind; track.kindLabel = type.label; }
        break;
      }
      case ID.CODEC_ID: track.codecId = readAscii(data); break;
      // 코덱 설정. AAC 의 ADTS 머리말, FLAC 의 'fLaC' 머리말이 여기 들어 있어
      // 소리 트랙을 꺼낼 때 쓴다. 길어야 수십 바이트다.
      case ID.CODEC_PRIVATE: track.codecPrivate = new Uint8Array(data); break;
      case ID.CODEC_NAME: track.codecName = readUtf8(data); break;
      case ID.NAME: track.name = readUtf8(data); break;
      case ID.LANGUAGE: track.languageLegacy = readAscii(data); break;
      case ID.LANGUAGE_IETF: track.languageIetf = readAscii(data); break;
      case ID.FLAG_ENABLED: track.enabled = readUint(data) === 1; break;
      case ID.FLAG_DEFAULT: track.default = readUint(data) === 1; break;
      case ID.FLAG_FORCED: track.forced = readUint(data) === 1; break;
      case ID.FLAG_HEARING_IMPAIRED: track.hearingImpaired = readUint(data) === 1; break;
      case ID.FLAG_VISUAL_IMPAIRED: track.visualImpaired = readUint(data) === 1; break;
      case ID.FLAG_TEXT_DESCRIPTIONS: track.textDescriptions = readUint(data) === 1; break;
      case ID.FLAG_ORIGINAL: track.original = readUint(data) === 1; break;
      case ID.FLAG_COMMENTARY: track.commentary = readUint(data) === 1; break;
      case ID.DEFAULT_DURATION: track.defaultDurationNs = readUint(data); break;
      default: break;
    }
  }

  // 규격상 IETF 가 우선. 'und' 는 '모름' 이라 적어 둔 것이라 비운 것과 같다 —
  // ffmpeg 은 말을 모를 때 꼬박꼬박 und 를 적으므로, 그대로 두면 화면이 und 로
  // 뒤덮인다.
  const tag = track.languageIetf || track.languageLegacy || '';
  track.language = tag && tag !== 'und' && tag !== 'mul' ? tag : null;
  track.codec = codecName(track.codecId);
  track.pictorial = PICTORIAL.has(track.codecId);
  // DefaultDuration 은 소리 트랙에도 붙는다(코덱 한 묶음의 길이). 거기서 초당
  // 장수를 셈하면 'AAC 7.81fps' 같은 소리가 나온다 — mkvinfo 조차 "for a video
  // track" 이라고 단서를 단다. 그래서 영상일 때만 셈한다.
  if (track.kind === 'video' && track.defaultDurationNs) track.fps = 1e9 / track.defaultDurationNs;
  return track;
}

function readVideo(body, element) {
  const video = { width: null, height: null, displayWidth: null, displayHeight: null };
  for (const child of iterateElements(body, element.dataStart, element.dataStart + element.dataSize)) {
    const data = valueOf(body, child);
    switch (child.id) {
      case ID.PIXEL_WIDTH: video.width = readUint(data); break;
      case ID.PIXEL_HEIGHT: video.height = readUint(data); break;
      case ID.DISPLAY_WIDTH: video.displayWidth = readUint(data); break;
      case ID.DISPLAY_HEIGHT: video.displayHeight = readUint(data); break;
      default: break;
    }
  }
  return video;
}

/**
 * 알맹이를 어떻게 눌러 담았나.
 *
 * '머리말 떼기'(algo 3)는 조각마다 똑같은 앞머리를 떼어 여기 한 번만 적어 둔
 * 것이다 — 도로 붙이면 그만이다. zlib 이나 암호는 'other' 로만 적어 둔다.
 */
function readEncodings(body, element, track) {
  track.compressed = true;
  track.encoding = 'other';
  const inside = (e) => iterateElements(body, e.dataStart, e.dataStart + e.dataSize);
  const entries = [...inside(element)].filter((e) => e.id === ID.CONTENT_ENCODING);
  if (entries.length !== 1) return;
  let type = 0;                 // 규격 기본값: 0 = 압축
  let scope = 1;                // 규격 기본값: 1 = 조각마다
  let algo = 0;                 // 규격 기본값: 0 = zlib
  let settings = new Uint8Array(0);
  for (const field of inside(entries[0])) {
    if (field.id === ID.CONTENT_ENCODING_TYPE) type = readUint(valueOf(body, field));
    if (field.id === ID.CONTENT_ENCODING_SCOPE) scope = readUint(valueOf(body, field));
    if (field.id !== ID.CONTENT_COMPRESSION) continue;
    for (const item of inside(field)) {
      if (item.id === ID.CONTENT_COMP_ALGO) algo = readUint(valueOf(body, item));
      if (item.id === ID.CONTENT_COMP_SETTINGS) settings = new Uint8Array(valueOf(body, item));
    }
  }
  if (type === 0 && scope === 1 && algo === 3) {
    track.encoding = 'stripped';
    track.strippedHeader = settings;
  }
}

/**
 * 소리 트랙의 됨됨이.
 *
 * 적혀 있지 않으면 **규격의 기본값** 이다 — 채널 1, 8000Hz. mkvmerge 는 값이
 * 기본값과 같으면 아예 안 적으므로, 비워 두면 '0채널 0Hz' 가 된다.
 */
function readAudio(body, element) {
  const audio = { sampleRate: 8000, channels: 1, bitDepth: null };
  for (const child of iterateElements(body, element.dataStart, element.dataStart + element.dataSize)) {
    const data = valueOf(body, child);
    switch (child.id) {
      case ID.SAMPLING_FREQUENCY: audio.sampleRate = readFloat(data); break;
      case ID.CHANNELS: audio.channels = readUint(data); break;
      case ID.BIT_DEPTH: audio.bitDepth = readUint(data); break;
      default: break;
    }
  }
  return audio;
}

function readChapters(body) {
  const chapters = [];
  if (!body) return chapters;
  let editions = 0;
  for (const edition of iterateElements(body)) {
    if (edition.id !== ID.EDITION_ENTRY) continue;
    editions += 1;
    const editionEnd = edition.dataStart + edition.dataSize;
    for (const atom of iterateElements(body, edition.dataStart, editionEnd)) {
      if (atom.id === ID.CHAPTER_ATOM) chapters.push(readChapterAtom(body, atom));
      // 순서를 바꿔 잇는 챕터(ordered)는 시각이 재생 순서까지 정한다.
      if (atom.id === ID.EDITION_FLAG_ORDERED && readUint(valueOf(body, atom))) {
        chapters.locked = '순서를 바꿔 잇는 챕터라 고칠 수 없습니다';
      }
    }
  }
  // 우리가 아는 꼴로 다시 지으면 무언가를 잃게 되는 파일은 손대지 않는다.
  if (editions > 1) chapters.locked = '챕터가 여러 벌이라 고칠 수 없습니다';
  if (chapters.some((one) => one.nested)) chapters.locked = '챕터 안에 챕터가 있어 고칠 수 없습니다';
  if (chapters.some((one) => one.names > 1)) chapters.locked = '챕터 이름이 여러 언어라 고칠 수 없습니다';
  return chapters.sort((a, b) => a.startMs - b.startMs);
}

function readChapterAtom(body, atom) {
  const chapter = {
    uid: null, uidBytes: null, startMs: 0, endMs: null, title: '', language: '', hidden: false, names: 0, nested: false,
  };
  for (const child of iterateElements(body, atom.dataStart, atom.dataStart + atom.dataSize)) {
    if (child.id === ID.CHAPTER_ATOM) { chapter.nested = true; continue; }
    if (child.id === ID.CHAPTER_DISPLAY) {
      chapter.names += 1;
      for (const field of iterateElements(body, child.dataStart, child.dataStart + child.dataSize)) {
        // 여러 말로 적혀 있으면 첫 번째를 쓴다.
        if (field.id === ID.CHAP_STRING && !chapter.title) {
          chapter.title = readUtf8(valueOf(body, field));
        }
        if (field.id === ID.CHAP_LANGUAGE && !chapter.language) {
          chapter.language = readAscii(valueOf(body, field));
        }
      }
      continue;
    }
    const data = valueOf(body, child);
    switch (child.id) {
      case ID.CHAPTER_UID:
        chapter.uid = readUint(data);
        chapter.uidBytes = new Uint8Array(data);   // 8바이트 값은 숫자로 옮기면 끝자리가 깎인다
        break;
      // 챕터 시각은 **언제나 나노초** 다. TimestampScale 을 곱하면 안 된다.
      case ID.CHAPTER_TIME_START: chapter.startMs = readUint(data) / 1e6; break;
      case ID.CHAPTER_TIME_END: chapter.endMs = readUint(data) / 1e6; break;
      case ID.CHAPTER_FLAG_HIDDEN: chapter.hidden = readUint(data) === 1; break;
      default: break;
    }
  }
  return chapter;
}

/**
 * 첨부 목록. **알맹이는 읽지 않는다** — 자리와 크기만 적는다.
 *
 * 글꼴 하나가 수 메가바이트라, 목록을 보여 주려고 내용까지 읽으면 차례표를 탄
 * 뜻이 없어진다. 내려받을 때 그 자리만 잘라 쓴다(`attachmentBlob`).
 */
async function readAttachments(reader, position) {
  const files = [];
  const element = await headerAt(reader, position);
  if (!element || element.id !== ID.ATTACHMENTS || !Number.isFinite(element.dataSize)) return files;

  const end = element.dataStart + element.dataSize;
  for (let at = element.dataStart; at < end; ) {
    const attached = await headerAt(reader, at);
    if (!attached || !Number.isFinite(attached.dataSize)) break;
    const attachedEnd = attached.dataStart + attached.dataSize;
    if (attachedEnd > end) break;

    if (attached.id === ID.ATTACHED_FILE) {
      const file = { uid: null, name: '', mime: '', description: '', size: 0, offset: 0 };
      for (let inner = attached.dataStart; inner < attachedEnd; ) {
        const child = await headerAt(reader, inner);
        if (!child || !Number.isFinite(child.dataSize)) break;
        if (child.id === ID.FILE_DATA) {
          file.offset = child.dataStart;       // 내용은 건드리지 않는다
          file.size = child.dataSize;
        } else {
          const data = await reader.read(child.dataStart, child.dataSize);
          switch (child.id) {
            case ID.FILE_NAME: file.name = readUtf8(data); break;
            case ID.FILE_MIME_TYPE: file.mime = readAscii(data); break;
            case ID.FILE_DESCRIPTION: file.description = readUtf8(data); break;
            case ID.FILE_UID: file.uid = readUint(data); break;
            default: break;
          }
        }
        inner = child.dataStart + child.dataSize;
      }
      files.push(file);
    }
    at = attachedEnd;
  }
  return files;
}

function readTags(body) {
  const tags = [];
  if (!body) return tags;
  for (const tag of iterateElements(body)) {
    if (tag.id !== ID.TAG) continue;
    let trackUid = null;
    let targetType = '';
    const simple = [];
    for (const child of iterateElements(body, tag.dataStart, tag.dataStart + tag.dataSize)) {
      if (child.id === ID.TARGETS) {
        for (const field of iterateElements(body, child.dataStart, child.dataStart + child.dataSize)) {
          const data = valueOf(body, field);
          if (field.id === ID.TAG_TRACK_UID) trackUid = readUint(data);
          if (field.id === ID.TARGET_TYPE) targetType = readAscii(data);
        }
        continue;
      }
      if (child.id === ID.SIMPLE_TAG) simple.push(readSimpleTag(body, child));
    }
    for (const entry of simple) {
      if (entry.name) tags.push({ ...entry, trackUid: trackUid || null, targetType });
    }
  }
  return tags;
}

function readSimpleTag(body, element) {
  const entry = { name: '', value: '' };
  for (const child of iterateElements(body, element.dataStart, element.dataStart + element.dataSize)) {
    const data = valueOf(body, child);
    if (child.id === ID.TAG_NAME) entry.name = readUtf8(data);
    if (child.id === ID.TAG_STRING) entry.value = readUtf8(data);
  }
  return entry;
}

// --- MKV 전체 --------------------------------------------------------------

async function readMkvStructure(file) {
  const reader = new SliceReader(file, HEADER_BYTES);
  const map = await mapSegment(reader);
  if (!map) throw new Error('MKV 안에서 세그먼트를 찾지 못했습니다.');

  const { segmentStart, found } = map;
  const info = readInfo(await wholeElement(reader, found.get(ID.INFO), ID.INFO));
  const tracks = readTracks(await wholeElement(reader, found.get(ID.TRACKS), ID.TRACKS));
  const chapters = readChapters(await wholeElement(reader, found.get(ID.CHAPTERS), ID.CHAPTERS));
  const tags = readTags(await wholeElement(reader, found.get(ID.TAGS), ID.TAGS));
  const attachments = found.has(ID.ATTACHMENTS)
    ? await readAttachments(reader, found.get(ID.ATTACHMENTS))
    : [];

  return {
    container: 'mkv',
    segmentStart,
    title: info.title,
    durationMs: info.durationMs,
    timestampScale: info.timestampScale,
    muxingApp: info.muxingApp,
    writingApp: info.writingApp,
    date: info.date,
    tracks,
    chapters,
    attachments,
    tags,
    bytesRead: reader.bytesFetched,
  };
}

// --- MP4 -------------------------------------------------------------------

/** 처리기(handler) 네 글자 → 트랙 종류. MP4RA 에 등록된 것들. */
const MP4_HANDLERS = {
  vide: { kind: 'video', label: '영상' },
  soun: { kind: 'audio', label: '소리' },
  subt: { kind: 'subtitle', label: '자막' },
  sbtl: { kind: 'subtitle', label: '자막' },
  text: { kind: 'subtitle', label: '자막' },
  clcp: { kind: 'subtitle', label: '자막' },
  hint: { kind: 'other', label: '전송용' },
  meta: { kind: 'metadata', label: '덧정보' },
  auxv: { kind: 'other', label: '보조 영상' },
  pict: { kind: 'other', label: '그림' },
};

/** stsd 의 네 글자 → 사람 말. */
const MP4_CODECS = {
  avc1: 'H.264', avc3: 'H.264', hev1: 'H.265 (HEVC)', hvc1: 'H.265 (HEVC)',
  av01: 'AV1', vp09: 'VP9', vp08: 'VP8', mp4v: 'MPEG-4', 'ap4h': 'ProRes',
  apch: 'ProRes', apcn: 'ProRes', jpeg: 'JPEG', 'dvh1': 'Dolby Vision',
  mp4a: 'AAC', 'ac-3': 'AC-3 (돌비 디지털)', 'ec-3': 'E-AC-3 (돌비 디지털 플러스)',
  Opus: 'Opus', fLaC: 'FLAC', alac: 'ALAC', '.mp3': 'MP3', 'dtsc': 'DTS',
  twos: 'PCM', sowt: 'PCM', lpcm: 'PCM', 'in24': 'PCM',
  tx3g: 'mov_text', wvtt: 'WebVTT', stpp: 'TTML', c608: 'CEA-608', c708: 'CEA-708',
  subp: 'VobSub (그림)', mp4s: 'VobSub (그림)', text: '텍스트',
};

/** ISO 6937 처럼 5비트씩 꾸려 넣은 mdhd 의 말 코드. */
function mp4Language(packed) {
  if (!packed || packed === 0x7fff) return null;
  const letters = [(packed >> 10) & 0x1f, (packed >> 5) & 0x1f, packed & 0x1f];
  if (letters.some((value) => value < 1 || value > 26)) return null;
  const text = letters.map((value) => String.fromCharCode(value + 0x60)).join('');
  return text === 'und' ? null : text;
}

async function readMp4Structure(file) {
  const reader = new SliceReader(file, HEADER_BYTES);

  // 맨 위 상자들을 머리말만 보고 훑는다. moov 가 뒤에 있는 파일이 흔하다.
  let moovAt = null;
  let fragmented = false;
  let brand = '';
  for (let at = 0; at + 8 <= file.size; ) {
    const bytes = await reader.read(at, 16);
    if (bytes.length < 8) break;
    let size = u32(bytes, 0);
    const type = readAscii(bytes.subarray(4, 8));
    if (size === 1) size = u64(bytes, 8);
    else if (size === 0) size = file.size - at;
    if (size < 8) break;
    if (type === 'ftyp' && !brand) brand = readAscii(bytes.subarray(8, 12));
    if (type === 'moov') { moovAt = { start: at, size }; break; }
    if (type === 'moof') fragmented = true;
    at += size;
  }
  if (!moovAt) {
    throw new Error(fragmented
      ? '조각으로 쪼개진 MP4(fragmented) 는 아직 읽지 못합니다.'
      : 'MP4 안에서 moov 를 찾지 못했습니다.');
  }

  const bytes = await reader.read(moovAt.start, moovAt.size);
  const moov = { dataStart: 8, end: bytes.length };
  // 큰 상자(64비트 크기)라면 머리말이 16바이트다.
  if (u32(bytes, 0) === 1) moov.dataStart = 16;

  const mvhd = findBox(bytes, moov.dataStart, moov.end, 'mvhd');
  let movieTimescale = 1000;
  let durationMs = null;
  if (mvhd) {
    const version = bytes[mvhd.dataStart];
    const base = mvhd.dataStart + 4;
    movieTimescale = version === 1 ? u32(bytes, base + 16) : u32(bytes, base + 8);
    const raw = version === 1 ? u64(bytes, base + 20) : u32(bytes, base + 12);
    if (movieTimescale) durationMs = (raw / movieTimescale) * 1000;
  }

  // 챕터 트랙을 먼저 가려낸다. ffmpeg 은 챕터를 `text` 처리기를 쓴 트랙 하나에
  // 담고, 영상·소리·자막 트랙마다 `tref/chap` 으로 그 트랙을 가리킨다. 가려내지
  // 않으면 **있지도 않은 자막 트랙 하나** 가 목록에 떠 버린다 — 실제로 떴다.
  const chapterTrackIds = chapterReferences(bytes, moov);

  const tracks = [];
  for (const trak of boxes(bytes, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const track = readMp4Track(bytes, trak, movieTimescale);
    if (!track) continue;
    if (chapterTrackIds.has(track.id)) { track.kind = 'chapters'; track.kindLabel = '챕터'; }
    tracks.push(track);
  }

  const udta = findBox(bytes, moov.dataStart, moov.end, 'udta');
  // 표지의 자리는 **파일 기준** 이어야 한다. bytes 는 moov 만 떼어 온 것이라
  // 그 안의 자리를 그대로 적으면 엉뚱한 데를 잘라 낸다 — 실제로 PNG 대신
  // 쓰레기가 나왔다.
  const meta = readMp4Meta(bytes, udta, moovAt.start);

  return {
    container: 'mp4',
    brand,
    title: meta.title,
    durationMs,
    timescale: movieTimescale,
    muxingApp: '',
    writingApp: meta.writingApp,
    date: null,
    tracks,
    chapters: readMp4Chapters(bytes, udta, movieTimescale),
    attachments: meta.cover ? [meta.cover] : [],
    tags: meta.tags,
    bytesRead: reader.bytesFetched,
  };
}

/** 어느 트랙이 챕터를 담고 있나 — 다른 트랙의 `tref/chap` 이 가리키는 번호들. */
function chapterReferences(bytes, moov) {
  const ids = new Set();
  for (const trak of boxes(bytes, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tref = findBox(bytes, trak.dataStart, trak.end, 'tref');
    if (!tref) continue;
    for (const kind of boxes(bytes, tref.dataStart, tref.end)) {
      if (kind.type !== 'chap') continue;
      for (let at = kind.dataStart; at + 4 <= kind.end; at += 4) ids.add(u32(bytes, at));
    }
  }
  return ids;
}

function readMp4Track(bytes, trak, movieTimescale) {
  const tkhd = findBox(bytes, trak.dataStart, trak.end, 'tkhd');
  const mdia = findBox(bytes, trak.dataStart, trak.end, 'mdia');
  if (!mdia) return null;
  const mdhd = findBox(bytes, mdia.dataStart, mdia.end, 'mdhd');
  const hdlr = findBox(bytes, mdia.dataStart, mdia.end, 'hdlr');
  if (!hdlr) return null;

  const handler = readAscii(bytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12));
  const type = MP4_HANDLERS[handler] ?? { kind: 'other', label: '그 밖' };

  const track = {
    id: 0,
    uid: null,
    kind: type.kind,
    kindLabel: type.label,
    handler,
    codecId: '',
    codec: '',
    codecName: '',
    codecPrivate: null,
    name: readMp4HandlerName(bytes, hdlr),
    language: null,
    languageIetf: null,
    languageLegacy: null,
    enabled: true,
    default: false,
    forced: false,
    hearingImpaired: false,
    visualImpaired: false,
    textDescriptions: false,
    original: false,
    commentary: false,
    compressed: false,
    pictorial: false,
    video: null,
    audio: null,
    defaultDurationNs: null,
    fps: null,
    durationMs: null,
    sizeBytes: null,
  };

  if (tkhd) {
    const version = bytes[tkhd.dataStart];
    const base = tkhd.dataStart + 4;
    track.id = version === 1 ? u32(bytes, base + 16) : u32(bytes, base + 8);
    // tkhd 의 flags 아래쪽 한 비트가 '켬'. 꺼 둔 트랙은 플레이어가 무시한다.
    track.enabled = (u32(bytes, tkhd.dataStart) & 0x1) === 1;
    track.default = track.enabled;
  }

  let mediaTimescale = movieTimescale;
  if (mdhd) {
    const version = bytes[mdhd.dataStart];
    const base = mdhd.dataStart + 4;
    mediaTimescale = version === 1 ? u32(bytes, base + 16) : u32(bytes, base + 8);
    const raw = version === 1 ? u64(bytes, base + 20) : u32(bytes, base + 12);
    if (mediaTimescale) track.durationMs = (raw / mediaTimescale) * 1000;
    const packed = version === 1 ? u32(bytes, base + 32) >>> 16 : u32(bytes, base + 16) >>> 16;
    track.language = mp4Language(packed);
    track.languageLegacy = track.language;
  }

  const minf = findBox(bytes, mdia.dataStart, mdia.end, 'minf');
  const stbl = minf && findBox(bytes, minf.dataStart, minf.end, 'stbl');
  if (stbl) {
    readMp4SampleDescription(bytes, stbl, track);
    readMp4Measures(bytes, stbl, track, mediaTimescale);
  }

  track.codec = MP4_CODECS[track.codecId] ?? track.codecId;
  track.pictorial = PICTORIAL.has(track.codecId);
  return track;
}

/** hdlr 끝에 붙은 이름. 판에 따라 길이가 앞에 붙기도 하고 0 으로 끝나기도 한다. */
function readMp4HandlerName(bytes, hdlr) {
  const start = hdlr.dataStart + 24;
  if (start >= hdlr.end) return '';
  let slice = bytes.subarray(start, hdlr.end);
  // 퀵타임 꼴: 첫 바이트가 글자 수.
  if (slice.length > 1 && slice[0] === slice.length - 1) slice = slice.subarray(1);
  const text = readUtf8(slice).trim();
  // ffmpeg 이 붙이는 안내문은 이름이 아니다.
  return /handler|^$/i.test(text) ? '' : text;
}

function readMp4SampleDescription(bytes, stbl, track) {
  const stsd = findBox(bytes, stbl.dataStart, stbl.end, 'stsd');
  if (!stsd) return;
  const first = findFirstEntry(bytes, stsd);
  if (!first) return;
  track.codecId = first.type;

  if (track.kind === 'video' && first.end - first.dataStart >= 78) {
    const at = first.dataStart + 24;
    track.video = {
      width: (bytes[at] << 8) | bytes[at + 1],
      height: (bytes[at + 2] << 8) | bytes[at + 3],
      displayWidth: null,
      displayHeight: null,
    };
  }
  if (track.kind === 'audio' && first.end - first.dataStart >= 28) {
    // SampleEntry 8바이트(reserved 6 + 색인 2) 다음에 version·revision·vendor
    // 8바이트가 더 있다. 그래서 채널 수는 +16 자리다 — +8 로 읽었더니 판 번호가
    // 채널 수로 나와 '0채널 1Hz' 가 됐다.
    const at = first.dataStart + 16;
    track.audio = {
      channels: (bytes[at] << 8) | bytes[at + 1],
      bitDepth: (bytes[at + 2] << 8) | bytes[at + 3],
      // 16.16 고정소수점. 위 16비트가 정수부다.
      sampleRate: u32(bytes, at + 8) / 65536,
    };
    // AAC 의 설정은 esds 상자 속 DecoderSpecificInfo 에 들어 있다. 마트로스카의
    // CodecPrivate 와 같은 내용이라 같은 이름에 담아 둔다.
    if (first.type === 'mp4a') {
      try {
        const found = esdsConfig(bytes, first);
        track.objectType = found?.objectType ?? null;
        if (found?.config?.length) track.codecPrivate = found.config;
      } catch { /* 설정을 못 읽어도 나머지는 그대로 보여 준다 */ }
    }
  }
}

/** stsd 안의 첫 설명 칸. 앞 8바이트는 판·칸수다. */
function findFirstEntry(bytes, stsd) {
  for (const entry of boxes(bytes, stsd.dataStart + 8, stsd.end)) return entry;
  return null;
}

/** 조각 수·바이트 수·초당 장수를 표에서 센다. 표는 이미 메모리에 있다. */
function readMp4Measures(bytes, stbl, track, mediaTimescale) {
  const stsz = findBox(bytes, stbl.dataStart, stbl.end, 'stsz');
  if (stsz) {
    const uniform = u32(bytes, stsz.dataStart + 4);
    const count = u32(bytes, stsz.dataStart + 8);
    if (uniform) {
      track.sizeBytes = uniform * count;
    } else {
      let total = 0;
      for (let i = 0; i < count; i += 1) total += u32(bytes, stsz.dataStart + 12 + i * 4);
      track.sizeBytes = total;
    }
    track.sampleCount = count;
  }

  const stts = findBox(bytes, stbl.dataStart, stbl.end, 'stts');
  if (stts && mediaTimescale && track.kind === 'video') {
    // 가장 흔한 간격을 초당 장수로 본다. 가변 프레임률이면 고르게 안 나온다.
    const count = u32(bytes, stts.dataStart + 4);
    let best = 0;
    let bestDelta = 0;
    for (let i = 0; i < count; i += 1) {
      const at = stts.dataStart + 8 + i * 8;
      const runCount = u32(bytes, at);
      if (runCount > best) { best = runCount; bestDelta = u32(bytes, at + 4); }
    }
    if (bestDelta) track.fps = mediaTimescale / bestDelta;
  }
}

/** udta 의 제목·태그·표지. iTunes 꼴(meta/ilst)과 3GPP 꼴을 둘 다 본다. */
function readMp4Meta(bytes, udta, fileBase) {
  const out = { title: '', writingApp: '', tags: [], cover: null };
  if (!udta) return out;

  const meta = findBox(bytes, udta.dataStart, udta.end, 'meta');
  // meta 는 '꽉 찬 상자' 라 앞에 4바이트가 더 있다.
  const ilst = meta && findBox(bytes, meta.dataStart + 4, meta.end, 'ilst');
  if (ilst) {
    for (const item of boxes(bytes, ilst.dataStart, ilst.end)) {
      const data = findBox(bytes, item.dataStart, item.end, 'data');
      if (!data) continue;
      const label = ITUNES_TAGS[item.type];
      if (item.type === 'covr') {
        out.cover = {
          name: '표지',
          mime: u32(bytes, data.dataStart) === 13 ? 'image/jpeg' : 'image/png',
          description: '',
          size: data.end - data.dataStart - 8,
          offset: fileBase + data.dataStart + 8,
          cover: true,
        };
        continue;
      }
      if (!label) continue;
      const text = readUtf8(bytes.subarray(data.dataStart + 8, data.end)).trim();
      if (!text) continue;
      if (item.type === '\u00a9nam') out.title = text;
      else if (item.type === '\u00a9too') out.writingApp = text;
      out.tags.push({ name: label, value: text, trackUid: null, targetType: '' });
    }
  }

  // 3GPP 꼴: udta 바로 밑에 titl·auth 같은 상자가 온다.
  for (const item of boxes(bytes, udta.dataStart, udta.end)) {
    const label = THREEGPP_TAGS[item.type];
    if (!label || item.end - item.dataStart < 6) continue;
    const text = readUtf8(bytes.subarray(item.dataStart + 6, item.end)).trim();
    if (!text) continue;
    if (item.type === 'titl' && !out.title) out.title = text;
    out.tags.push({ name: label, value: text, trackUid: null, targetType: '' });
  }

  return out;
}

const ITUNES_TAGS = {
  '\u00a9nam': '제목',
  '\u00a9ART': '만든이',
  '\u00a9alb': '앨범',
  '\u00a9day': '연도',
  '\u00a9cmt': '덧말',
  '\u00a9gen': '갈래',
  '\u00a9too': '만든 프로그램',
  desc: '설명',
  ldes: '긴 설명',
  '\u00a9wrt': '글쓴이',
  '\u00a9dir': '감독',
};

const THREEGPP_TAGS = { titl: '제목', auth: '만든이', dscp: '설명', cprt: '저작권', gnre: '갈래' };

/** 퀵타임 챕터 목록(chpl). 트랙으로 넣은 챕터는 아직 안 읽는다. */
function readMp4Chapters(bytes, udta, movieTimescale) {
  if (!udta) return [];
  const chpl = findBox(bytes, udta.dataStart, udta.end, 'chpl');
  if (!chpl) return [];

  const chapters = [];
  // 판 1: version/flags(4) + 알 수 없는 1바이트 + 개수(4). 판 0 은 개수(4)만.
  const version = bytes[chpl.dataStart];
  let at = chpl.dataStart + 4;
  let count;
  if (version === 1) { at += 1; count = u32(bytes, at); at += 4; }
  else { count = bytes[at]; at += 1; }

  for (let i = 0; i < count && at + 9 <= chpl.end; i += 1) {
    // 시각은 100나노초 단위다 — 마트로스카의 나노초와 다르다.
    const startMs = u64(bytes, at) / 10000;
    at += 8;
    const length = bytes[at];
    at += 1;
    const title = readUtf8(bytes.subarray(at, at + length));
    at += length;
    chapters.push({ uid: null, startMs, endMs: null, title, hidden: false });
  }
  return chapters.sort((a, b) => a.startMs - b.startMs);
}

// --- 바깥에서 쓰는 것 ------------------------------------------------------

/**
 * 파일 하나의 속을 다 읽는다.
 *
 * @returns 위의 MKV·MP4 읽개가 돌려주는 모양 + 파일 이름·크기
 */
export async function readStructure(file) {
  const kind = await sniff(file);
  let structure;
  if (kind === 'mkv') structure = await readMkvStructure(file);
  else if (kind === 'mp4') structure = await readMp4Structure(file);
  else throw new Error('속을 들여다볼 수 있는 것은 MKV · WebM · MP4 · MOV 입니다.');

  return { ...structure, name: file.name ?? '', size: file.size };
}

/** 첨부 하나를 꺼낸다. 이때 비로소 그 자리를 읽는다. */
export function attachmentBlob(file, attachment) {
  return file.slice(attachment.offset, attachment.offset + attachment.size,
    attachment.mime || 'application/octet-stream');
}
