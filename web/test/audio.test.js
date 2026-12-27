// 소리 트랙 꺼내기 — 바깥 도구 없이 할 수 있는 몫.
//
// ffmpeg 과 맞춰 보는 시험은 audio.external.test.js 에 따로 있다. 여기서는
// 머리말을 바르게 짓는가, 겹쌓기를 제대로 푸는가, 못 하는 코덱을 **미리**
// 거절하는가를 본다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { readStructure } from '../src/structure.js';
import {
  adtsHeader, audioBlob, audioSupport, laceSpans, parseAudioConfig, planAudio, wavHeader,
} from '../src/audio.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const open = (name) => new File([readFileSync(fixture(name))], name);

test('AAC 설정을 읽어 ADTS 머리말을 짓는다', () => {
  // 48kHz 스테레오 AAC-LC 의 AudioSpecificConfig: 00010 0011 0010 000...
  const config = parseAudioConfig(new Uint8Array([0x11, 0x90]));
  assert.deepEqual(config, { objectType: 2, rateIndex: 3, channels: 2, sampleRate: 48000 });

  const header = adtsHeader(config, 100);
  assert.equal(header.length, 7);
  assert.equal(header[0], 0xff);
  assert.equal(header[1], 0xf1, '동기 신호 + MPEG-4, CRC 없음');
  // 종류(2-1=1) · 표본율 자리(3) · 채널 위 1비트(0)
  assert.equal(header[2], (1 << 6) | (3 << 2) | 0);
  // 길이는 머리말까지 쳐서 107 — 13비트에 걸쳐 들어간다.
  const total = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
  assert.equal(total, 107);
});

test('HE-AAC 는 LC 로 적고 밑바탕 표본율을 쓴다', () => {
  // 종류 5(SBR), 겉 표본율 48kHz, 속 24kHz, 스테레오.
  // 00101 0011 0010 ... → SBR 신호가 붙은 꼴.
  const config = parseAudioConfig(new Uint8Array([0x29, 0x90, 0x00]));
  assert.equal(config.objectType, 2, 'ADTS 에는 SBR 자리가 없다 — LC 로 적는다');
});

test('ADTS 에 적을 수 없는 AAC 는 LC 라고 속이지 않는다', () => {
  // xHE-AAC: 11111 001010 0011 0010 … (종류 32+10=42)
  assert.equal(parseAudioConfig(new Uint8Array([0xf9, 0x46, 0x40])), null);
  // 채널 0 — 알맹이 안에 따로 적어 두었다는 뜻.
  assert.equal(parseAudioConfig(new Uint8Array([0x11, 0x80])), null);
});

test('ADTS 에 못 담을 만큼 큰 조각은 거절한다', () => {
  const config = { objectType: 2, rateIndex: 3, channels: 2 };
  // 길이 칸이 13비트라 8191 바이트가 한계다. 거짓말을 적느니 멈춘다.
  assert.throws(() => adtsHeader(config, 0x2000), /너무 큽니다/);
});

test('WAV 머리말이 규격대로 나온다', () => {
  const header = wavHeader({ sampleRate: 48000, channels: 2, bitDepth: 16 }, 1000);
  const text = (at, length) => String.fromCharCode(...header.subarray(at, at + length));
  assert.equal(text(0, 4), 'RIFF');
  assert.equal(text(8, 4), 'WAVE');
  assert.equal(text(36, 4), 'data');
  const view = new DataView(header.buffer);
  assert.equal(view.getUint32(4, true), 1036, '통 크기는 알맹이 + 36');
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint32(28, true), 48000 * 4, '초당 바이트');
  assert.equal(view.getUint16(32, true), 4, '한 표본 묶음의 크기');
  assert.equal(view.getUint32(40, true), 1000);
});

test('4GB 를 넘는 WAV 는 거짓말 대신 거절한다', () => {
  assert.throws(() => wavHeader({ sampleRate: 48000, channels: 2, bitDepth: 16 }, 0xffffffff),
    /4GB/);
});

/**
 * 겹쌓기 — 소리에만 나타나는 꼴이라 따로 못 박아 둔다.
 *
 * 블록 = 트랙번호(1) + 시각(2) + 깃발(1) + [겹쌓기 표] + 조각들.
 */
test('겹쌓기 세 가지를 모두 푼다', () => {
  const block = (flags, rest) => Uint8Array.from([0x81, 0, 0, flags, ...rest]);

  // 없음 — 알맹이가 통째로 조각 하나.
  assert.deepEqual(
    laceSpans(block(0x00, [1, 2, 3, 4]), 1, 100, 4),
    [{ offset: 100, size: 4 }],
  );

  // 고정(0x04) — 3등분. 표는 '조각 수 - 1' 한 바이트뿐이다.
  assert.deepEqual(
    laceSpans(block(0x04, [2, ...new Array(9).fill(0)]), 1, 100, 10),
    [{ offset: 101, size: 3 }, { offset: 104, size: 3 }, { offset: 107, size: 3 }],
  );

  // Xiph(0x02) — 255 를 이어 더한다. 여기서는 4, 6, 그리고 남은 전부.
  assert.deepEqual(
    laceSpans(block(0x02, [2, 4, 6, ...new Array(15).fill(0)]), 1, 100, 15),
    [{ offset: 103, size: 4 }, { offset: 107, size: 6 }, { offset: 113, size: 2 }],
  );

  // EBML(0x06) — 첫 길이는 그대로, 뒤는 차이값.
  // 0x84 = 4. 차이값은 부호가 있어 한 바이트짜리는 63 을 빼서 읽는다.
  // 0xBE = 62 → 62 - 63 = -1 이므로 두 번째 조각은 3. 남은 것이 마지막.
  assert.deepEqual(
    laceSpans(block(0x06, [2, 0x84, 0xbe, ...new Array(12).fill(0)]), 1, 100, 12),
    [{ offset: 103, size: 4 }, { offset: 107, size: 3 }, { offset: 110, size: 2 }],
  );
});

test('못 꺼내는 코덱은 누르기 전에 까닭을 알려 준다', () => {
  assert.equal(audioSupport({ kind: 'audio', codecId: 'A_OPUS' }).ok, false);
  assert.match(audioSupport({ kind: 'audio', codecId: 'A_OPUS' }).why, /Ogg/);
  assert.match(audioSupport({ kind: 'audio', codecId: 'A_VORBIS' }).why, /Ogg/);
  assert.match(audioSupport({ kind: 'audio', codecId: 'A_ALAC' }).why, /MP4/);
  assert.match(audioSupport({ kind: 'audio', codecId: 'Opus' }).why, /Ogg/);

  // 되는 것.
  assert.equal(audioSupport({ kind: 'audio', codecId: 'A_AAC' }).ok, true);
  assert.equal(audioSupport({ kind: 'audio', codecId: 'A_AAC/MPEG4/LC/SBR' }).ok, true);
  assert.equal(audioSupport({ kind: 'audio', codecId: 'A_AC3' }).ok, true);
  // MP4 의 'mp4a' 는 속에 든 종류 번호가 정한다.
  assert.equal(audioSupport({ kind: 'audio', codecId: 'mp4a', objectType: 0x40 }).format.ext, 'aac');
  assert.equal(audioSupport({ kind: 'audio', codecId: 'mp4a', objectType: 0x6b }).format.ext, 'mp3');
  assert.equal(audioSupport({ kind: 'audio', codecId: 'mp4a' }).ok, false);
  // zlib 로 누르거나 암호를 건 트랙.
  assert.equal(audioSupport({ kind: 'audio', codecId: 'A_AC3', encoding: 'other' }).ok, false);

  // 소리가 아닌 것을 넘기면 그렇다고 한다.
  assert.equal(audioSupport({ kind: 'video', codecId: 'V_MPEG4/ISO/AVC' }).ok, false);
});

test('한 통에 든 네 코덱을 저마다 맞는 그릇으로 꺼낸다', async () => {
  const file = open('sound.mkv');
  const structure = await readStructure(file);
  const audio = structure.tracks.filter((track) => track.kind === 'audio');
  assert.equal(audio.length, 5);

  const made = [];
  for (const track of audio) {
    const support = audioSupport(track);
    if (!support.ok) { made.push([track.codecId, null]); continue; }
    const plan = await planAudio(file, structure, track.id);
    made.push([track.codecId, plan.ext]);
  }
  assert.deepEqual(made, [
    ['A_AAC', 'aac'],
    ['A_AC3', 'ac3'],
    ['A_MPEG/L3', 'mp3'],
    ['A_FLAC', 'flac'],
    ['A_OPUS', null],
  ]);
});

test('FLAC 은 파일에 든 머리말을 그대로 앞에 붙인다', async () => {
  const file = open('sound.mkv');
  const structure = await readStructure(file);
  const flac = structure.tracks.find((track) => track.codecId === 'A_FLAC');
  const plan = await planAudio(file, structure, flac.id);

  // 머리말은 우리가 짓지 않는다 — CodecPrivate 에 든 것을 옮길 뿐이다.
  assert.deepEqual(plan.lead, flac.codecPrivate);
  const bytes = new Uint8Array(await (await audioBlob(file, plan)).arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0x66, 0x4c, 0x61, 0x43], "'fLaC' 로 시작해야 한다");
});

test('AAC 는 조각마다 ADTS 머리말이 하나씩 붙는다', async () => {
  const file = open('sound.mkv');
  const structure = await readStructure(file);
  const aac = structure.tracks.find((track) => track.codecId === 'A_AAC');
  const plan = await planAudio(file, structure, aac.id);

  const bytes = new Uint8Array(await (await audioBlob(file, plan)).arrayBuffer());
  assert.equal(bytes.length, plan.bytes, '계획한 크기와 실제가 같아야 한다');

  // 머리말에 적힌 길이를 따라가며 끝까지 맞아떨어지는지 센다. 한 군데라도
  // 어긋나면 그 다음부터 전부 어긋나므로 이 걸음이 가장 매서운 시험이다.
  let at = 0;
  let frames = 0;
  while (at < bytes.length) {
    assert.equal(bytes[at], 0xff, `${at} 바이트에서 동기 신호가 끊겼습니다`);
    assert.equal(bytes[at + 1] & 0xf0, 0xf0);
    const total = ((bytes[at + 3] & 3) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    at += total;
    frames += 1;
  }
  assert.equal(at, bytes.length, '마지막 조각이 파일 끝과 딱 맞아야 한다');
  assert.equal(frames, plan.spans.length);
});

test('MP4 의 표를 풀어 같은 소리를 꺼낸다', async () => {
  const mkv = open('sound.mkv');
  const mp4 = open('sound.mp4');
  const fromMkv = await readStructure(mkv);
  const fromMp4 = await readStructure(mp4);

  for (const [mkvCodec, mp4Codec] of [['A_AAC', 'mp4a'], ['A_AC3', 'ac-3']]) {
    const a = fromMkv.tracks.find((track) => track.codecId === mkvCodec);
    const b = fromMp4.tracks.find((track) => track.codecId === mp4Codec);
    const left = await audioBlob(mkv, await planAudio(mkv, fromMkv, a.id));
    const right = await audioBlob(mp4, await planAudio(mp4, fromMp4, b.id));
    // 같은 알맹이를 두 그릇에 담아 둔 것이므로 꺼낸 바이트도 같아야 한다.
    assert.deepEqual(
      new Uint8Array(await right.arrayBuffer()),
      new Uint8Array(await left.arrayBuffer()),
      `${mkvCodec} 을 MP4 에서 꺼낸 결과가 MKV 쪽과 다릅니다`,
    );
  }
});

test('소리를 꺼내도 원본은 건드리지 않는다', async () => {
  const before = readFileSync(fixture('sound.mkv'));
  const file = open('sound.mkv');
  const structure = await readStructure(file);
  await audioBlob(file, await planAudio(file, structure, structure.tracks[0].id));
  assert.deepEqual(readFileSync(fixture('sound.mkv')), before);
});
