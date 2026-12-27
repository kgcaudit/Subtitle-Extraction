// 영상에서 자막 트랙을 빼기 — 덩어리를 다시 엮지 않는 방식.
//
// 핵심은 '뺐는가' 보다 **'나머지가 하나도 안 달라졌는가'** 다. 바이트 위치가
// 그대로이기 때문에 색인·탐색표·덩어리 크기를 손대지 않아도 되는 것이 이 방식의
// 전부이고, 그 전제가 깨지면 영상이 통째로 못 쓰게 된다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { makeVoid, planTrim, writeTrimmed } from '../src/mkvTrim.js';
import { listSubtitleTracks, readSamplesForTracks } from '../src/mkv.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const load = (name) => new File([readFileSync(fixture(name))], name);

/** 계획대로 바이트를 만들어 돌려준다(시험에서는 메모리에 담아 본다). */
async function applyPlan(file, plan) {
  const parts = [];
  const sink = {
    write: async (data) => parts.push(
      data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data,
    ),
  };
  await writeTrimmed(file, plan, sink);
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

test('Void 는 요청한 길이를 정확히 채운다', () => {
  // 크기 칸(VINT)의 길이가 1~8 바이트로 바뀌는 경계를 모두 지난다.
  for (const total of [2, 3, 4, 10, 127, 128, 129, 1000, 16383, 16384, 100000, 1 << 24]) {
    const bytes = makeVoid(total);
    assert.equal(bytes.length, total, `${total} 바이트를 채우지 못했다`);
    assert.equal(bytes[0], 0xec, 'Void 의 요소 번호는 0xEC 다');
    assert.notEqual(bytes[1], 0, '크기 칸의 길이 표시가 비어 있다');
  }
});

test('Void 로 만들 수 없는 길이는 거절한다', () => {
  // 머리 1 바이트 + 크기 1 바이트가 최소다. 블록이든 트랙 항목이든 이보다 크다.
  for (const bad of [0, 1, -5, 2.5, NaN]) {
    assert.throws(() => makeVoid(bad), /Void/);
  }
});

test('Void 의 크기 칸이 담은 값이 실제 본문 길이와 같다', () => {
  // 여기가 틀리면 그 다음 요소를 엉뚱한 자리에서 읽기 시작해 파일이 깨진다.
  for (const total of [2, 50, 200, 20000, 3000000]) {
    const bytes = makeVoid(total);
    let mask = 0x80;
    let sizeLength = 1;
    while (!(bytes[1] & mask)) {
      mask >>= 1;
      sizeLength += 1;
    }
    let value = bytes[1] & (mask - 1);
    for (let i = 2; i <= sizeLength; i += 1) value = value * 256 + bytes[i];
    assert.equal(value, total - 1 - sizeLength, `${total} 바이트짜리 Void 의 크기 칸이 틀렸다`);
  }
});

test('뺄 자막이 없으면 거절한다', async () => {
  await assert.rejects(() => planTrim(load('many.mkv'), []), /트랙/);
});

test('결과는 원본과 크기가 같고, 뺀 트랙만 사라진다', async () => {
  const file = load('many.mkv');
  const before = await listSubtitleTracks(file);
  const doomed = before.tracks.filter((track) => ['kor', 'jpn'].includes(track.language));
  assert.equal(doomed.length, 2);

  const plan = await planTrim(file, doomed.map((track) => track.trackNumber));
  const out = await applyPlan(file, plan);

  // 바이트 위치가 그대로여야 색인·탐색표를 손대지 않아도 된다.
  assert.equal(out.length, file.size, '크기가 달라지면 이 방식의 전제가 깨진 것이다');

  const after = await listSubtitleTracks(new File([out], 'out.mkv'));
  assert.deepEqual(
    after.tracks.map((track) => track.language),
    before.tracks.filter((track) => !doomed.includes(track)).map((track) => track.language),
  );
});

test('남은 자막의 내용과 시각이 글자 하나 달라지지 않는다', async () => {
  const file = load('many.mkv');
  const before = await listSubtitleTracks(file);
  const doomed = before.tracks.find((track) => track.language === 'jpn');
  const survivor = before.tracks.find((track) => track.language === 'kor');

  const plan = await planTrim(file, [doomed.trackNumber]);
  const out = new File([await applyPlan(file, plan)], 'out.mkv');

  const original = (await readSamplesForTracks(file, [survivor.trackNumber], before.timestampScale))
    .get(survivor.trackNumber).samples;
  const trimmed = (await readSamplesForTracks(out, [survivor.trackNumber], before.timestampScale))
    .get(survivor.trackNumber).samples;

  assert.deepEqual(
    trimmed.map((s) => [s.startMs, s.endMs, [...s.data]]),
    original.map((s) => [s.startMs, s.endMs, [...s.data]]),
  );
});

test('뺀 트랙의 조각은 한 개도 남지 않는다', async () => {
  const file = load('many.mkv');
  const { tracks, timestampScale } = await listSubtitleTracks(file);
  const doomed = tracks.find((track) => track.language === 'jpn');

  const plan = await planTrim(file, [doomed.trackNumber]);
  assert.ok(plan.blocks > 0, '뺄 블록을 하나도 못 찾았다면 시험이 뜻이 없다');
  const out = new File([await applyPlan(file, plan)], 'out.mkv');

  const found = await readSamplesForTracks(out, [doomed.trackNumber], timestampScale);
  assert.equal(found.get(doomed.trackNumber)?.samples.length ?? 0, 0);
});

test('바뀐 자리 말고는 원본 바이트 그대로다', async () => {
  const file = load('many.mkv');
  const { tracks } = await listSubtitleTracks(file);
  const doomed = tracks.find((track) => track.language === 'jpn');
  const plan = await planTrim(file, [doomed.trackNumber]);
  const out = await applyPlan(file, plan);
  const source = new Uint8Array(readFileSync(fixture('many.mkv')));

  const patched = new Set();
  for (const patch of plan.patches) {
    for (let i = patch.start; i < patch.start + patch.length; i += 1) patched.add(i);
  }
  let strayed = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (!patched.has(i) && source[i] !== out[i]) strayed += 1;
  }
  assert.equal(strayed, 0, '계획에 없는 바이트가 달라졌다');
  // 그리고 실제로 바꾸는 양은 아주 적어야 한다 — 이 방식을 쓰는 이유다.
  assert.ok(patched.size < source.length * 0.2,
            `바꾸는 양이 ${(100 * patched.size / source.length).toFixed(1)}% 나 된다`);
});

test('Blob 으로 엮은 결과가 흘려 쓴 것과 바이트까지 같다', async () => {
  // 아이폰에는 파일에 직접 쓰는 길이 없어 이쪽으로만 간다. 두 길의 결과가
  // 갈리면 한쪽 기기에서만 깨지는, 가장 찾기 어려운 종류의 결함이 된다.
  const { trimmedBlob } = await import('../src/mkvTrim.js');
  const file = load('many.mkv');
  const { tracks } = await listSubtitleTracks(file);
  const doomed = tracks.filter((track) => ['jpn', 'chi'].includes(track.language));
  const plan = await planTrim(file, doomed.map((track) => track.trackNumber));

  const streamed = await applyPlan(file, plan);
  const blob = trimmedBlob(file, plan);
  assert.equal(blob.size, file.size);
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...streamed]);
});

test('Blob 은 원본을 읽지 않고 조각으로 참조만 한다', async () => {
  // 수십 기가바이트짜리 영상을 메모리에 들 수는 없다. 엮는 동안 파일 내용을
  // 한 번도 읽지 않아야 한다 — 실제 복사는 내려받을 때 브라우저가 한다.
  // (브라우저에서 재어 보니 300MB 짜리를 1.2밀리초에, 메모리 증가 0으로 엮는다.)
  const { trimmedBlob } = await import('../src/mkvTrim.js');
  const real = load('many.mkv');
  const { tracks } = await listSubtitleTracks(real);
  const doomed = tracks.find((track) => track.language === 'jpn');
  const plan = await planTrim(real, [doomed.trackNumber]);

  const touched = [];
  const spy = {
    size: real.size,
    type: 'video/x-matroska',
    slice: (from, to) => {
      touched.push(['slice', from, to]);
      return real.slice(from, to);
    },
    arrayBuffer: () => touched.push(['arrayBuffer']),
    text: () => touched.push(['text']),
    stream: () => touched.push(['stream']),
    bytes: () => touched.push(['bytes']),
  };

  const blob = trimmedBlob(spy, plan);
  assert.equal(blob.size, real.size);
  assert.deepEqual(
    touched.filter(([name]) => name !== 'slice'),
    [],
    '엮기만 해야 하는데 파일 내용을 읽었다',
  );
  // 덮는 자리마다 앞뒤로 갈리므로, 조각 수는 자리 수를 넘지 않는다.
  assert.ok(touched.length <= plan.patches.length + 1);
  assert.ok(touched.length > 1, '조각이 하나뿐이면 통째로 베낀 것이다');
});

/**
 * 고칠 곳이 아주 많을 때 — 영화에서 소리 트랙을 빼면 20만 군데다.
 *
 * 조각으로 엮으면 브라우저가 못 읽으므로 덩이째 읽어 고친다. 두 길의 결과는
 * 바이트까지 같아야 한다. 덩이 경계(8MB)에 걸친 고침과 빼기·끼우기를 섞는다.
 */
test('촘촘한 고침은 덩이째 고치되 결과가 같다', async () => {
  const { COPY_CHUNK, editedBlob, solidBlob } = await import('../src/mkvEdit.js');
  const size = COPY_CHUNK * 2 + 12345;
  const source = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) source[i] = (i * 31 + (i >> 11)) & 0xff;
  const file = new File([source], 'x.mkv');

  const edits = [];
  for (let at = 100; at < size - 5000; at += 4001) {
    edits.push({ start: at, length: 9, bytes: new Uint8Array(9).fill(0xec) });
  }
  edits.splice(5, 0, { start: 2000 + 100 + 4001 * 4, length: 50, bytes: new Uint8Array(0) });
  const across = edits.findIndex((edit) => edit.start > COPY_CHUNK);
  const from = edits[across - 1].start + 9;
  edits.splice(across, 0, { start: from, length: edits[across].start - from, bytes: new Uint8Array(77).fill(1) });
  edits.push({ start: size, length: 0, bytes: new Uint8Array([1, 2, 3]) });

  assert.ok(edits.length > 2500);
  const bytesOf = async (blob) => Buffer.from(await blob.arrayBuffer());
  const want = await bytesOf(editedBlob(file, edits));
  assert.ok((await bytesOf(await solidBlob(file, edits))).equals(want));
});
