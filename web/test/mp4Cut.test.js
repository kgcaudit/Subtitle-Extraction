// MP4 앞부분 잘라내기.
//
// MKV 와 달리 MP4 는 조각의 위치·길이·시각이 moov 안의 표에 모여 있다. 그래서
// 자른다는 것은 **표를 다시 짜는 일**이다. 표 하나만 어긋나도 파일 전체가
// 망가지므로, 여기서는 '깨지지 않았다' 가 아니라 **정확한 값**을 못 박는다.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { boxes, findBox, mp4CutBlob, planMp4Cut } from '../src/mp4Cut.js';
import { probeMp4 } from '../src/mp4.js';
import { u32, u64, readAscii } from '../src/reader.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const load = (name) => new File([readFileSync(fixture(name))], name);

async function cut(name, ms) {
  const file = load(name);
  const plan = await planMp4Cut(file, ms);
  const bytes = new Uint8Array(await mp4CutBlob(file, plan).arrayBuffer());
  return { file, plan, bytes };
}

/** 맨 바깥 상자들을 (종류, 길이) 로. */
function topLevel(bytes) {
  const out = [];
  for (let at = 0; at < bytes.length; ) {
    let size = u32(bytes, at);
    const type = readAscii(bytes.subarray(at + 4, at + 8));
    let header = 8;
    if (size === 1) { size = u64(bytes, at + 8); header = 16; }
    out.push({ type, size, start: at, dataStart: at + header });
    at += size;
  }
  return out;
}

test('요청한 바로 그 시각에서 잘린다 — 초 아래까지', async () => {
  // 키프레임이 아닌 자리도 그대로 맞춘다. 앞 키프레임까지 되감아 두고,
  // 그 사이 몇 장은 '풀어는 보되 보여 주지 말라' 고 편집 목록에 적는다.
  for (const ms of [7000, 7300, 500, 12345, 20750]) {
    const { plan } = await cut('clips.mp4', ms);
    assert.equal(plan.cutMs, ms, `${ms}ms 를 달라 했는데 ${plan.cutMs}ms 에서 잘렸습니다`);
    assert.ok(plan.keyframeMs <= ms, '키프레임이 요청 시각보다 뒤입니다');
    assert.equal(plan.prerollMs, ms - plan.keyframeMs);
  }
});

test('영상 길이를 넘는 요청은 거절한다', async () => {
  await assert.rejects(() => planMp4Cut(load('clips.mp4'), 60000), /영상 길이보다 뒤/);
});

test('덜어 낸 만큼만 작아진다', async () => {
  const { plan, bytes } = await cut('clips.mp4', 10000);
  assert.equal(bytes.length, plan.newSize);
  assert.ok(plan.dropBytes > 0, '앞부분을 하나도 덜어 내지 않았습니다');
  assert.ok(plan.newSize < plan.fileSize);
  // 1/3 을 잘랐으니 그만큼은 줄어야 한다 (표가 조금 작아지는 것은 덤).
  assert.ok(plan.fileSize - plan.newSize >= plan.dropBytes, '덜어 낸 것보다 덜 줄었습니다');
});

test('상자 짜임새가 그대로 남는다', async () => {
  const { file, bytes } = await cut('clips.mp4', 10000);
  const before = topLevel(new Uint8Array(await file.arrayBuffer())).map((b) => b.type);
  const after = topLevel(bytes).map((b) => b.type);
  assert.deepEqual(after, before, '맨 바깥 상자 차례가 바뀌었습니다');
});

test('mdat 머리말의 길이가 실제와 맞는다', async () => {
  const { bytes } = await cut('clips.mp4', 10000);
  const mdat = topLevel(bytes).find((b) => b.type === 'mdat');
  assert.ok(mdat, 'mdat 이 없습니다');
  // 적어 둔 길이가 실제 자리와 어긋나면 어떤 플레이어도 못 읽는다.
  assert.equal(mdat.start + mdat.size <= bytes.length, true, 'mdat 이 파일 밖으로 넘칩니다');
});

test('조각 위치가 전부 mdat 안을 가리킨다', async () => {
  // 위치를 하나라도 잘못 당기면 엉뚱한 바이트를 조각으로 읽는다.
  const { bytes } = await cut('clips.mp4', 10000);
  const top = topLevel(bytes);
  const mdat = top.find((b) => b.type === 'mdat');
  const moov = top.find((b) => b.type === 'moov');
  let checked = 0;

  const walk = (start, end) => {
    for (const child of boxes(bytes, start, end)) {
      if (child.type === 'stco' || child.type === 'co64') {
        const wide = child.type === 'co64';
        const count = u32(bytes, child.dataStart + 4);
        for (let i = 0; i < count; i += 1) {
          const at = child.dataStart + 8 + i * (wide ? 8 : 4);
          const offset = wide ? u64(bytes, at) : u32(bytes, at);
          assert.ok(
            offset >= mdat.dataStart && offset < mdat.start + mdat.size,
            `조각 위치 ${offset} 이 mdat(${mdat.dataStart}~${mdat.start + mdat.size}) 밖입니다`,
          );
          checked += 1;
        }
      }
      if (['trak', 'mdia', 'minf', 'stbl'].includes(child.type)) walk(child.dataStart, child.end);
    }
  };
  walk(moov.dataStart, moov.start + moov.size);
  assert.ok(checked > 10, `확인한 위치가 너무 적습니다 (${checked})`);
});

test('표들의 조각 수가 서로 맞는다', async () => {
  // stsz 가 말하는 조각 수와 stts·stsc 가 세는 수가 다르면 재생이 어긋난다.
  const { bytes } = await cut('clips.mp4', 10000);
  const moov = topLevel(bytes).find((b) => b.type === 'moov');
  let traks = 0;

  for (const trak of boxes(bytes, moov.dataStart, moov.start + moov.size)) {
    if (trak.type !== 'trak') continue;
    const mdia = findBox(bytes, trak.dataStart, trak.end, 'mdia');
    const minf = findBox(bytes, mdia.dataStart, mdia.end, 'minf');
    const stbl = findBox(bytes, minf.dataStart, minf.end, 'stbl');
    const get = (type) => findBox(bytes, stbl.dataStart, stbl.end, type);

    const stsz = get('stsz');
    const total = u32(bytes, stsz.dataStart + 8);

    const stts = get('stts');
    let counted = 0;
    const runs = u32(bytes, stts.dataStart + 4);
    for (let i = 0; i < runs; i += 1) counted += u32(bytes, stts.dataStart + 8 + i * 8);
    assert.equal(counted, total, 'stts 가 세는 조각 수가 stsz 와 다릅니다');

    const stsc = get('stsc');
    const chunks = u32(bytes, (get('stco') ?? get('co64')).dataStart + 4);
    const entries = u32(bytes, stsc.dataStart + 4);
    let inChunks = 0;
    for (let i = 0; i < entries; i += 1) {
      const at = stsc.dataStart + 8 + i * 12;
      const first = u32(bytes, at);
      const per = u32(bytes, at + 4);
      const next = i + 1 < entries ? u32(bytes, at + 12 + 0) : chunks + 1;
      inChunks += (next - first) * per;
    }
    assert.equal(inChunks, total, 'stsc 가 세는 조각 수가 stsz 와 다릅니다');
    traks += 1;
  }
  assert.equal(traks, 3, '트랙 수가 바뀌었습니다');
});

test('자막 트랙과 그 언어가 살아남는다', async () => {
  const { bytes } = await cut('clips.mp4', 10000);
  const probe = await probeMp4(new File([bytes], 'out.mp4'));
  assert.equal(probe.tracks.length, 1, '자막 트랙이 사라졌습니다');
  assert.equal(probe.tracks[0].language, 'kor');
});

test('자막이 잘린 만큼 앞으로 당겨진다', async () => {
  // clips.mp4 의 자막은 0·5·10·15·20·25초에 있다. 10초를 자르면 남는 것은
  // 10·15·20·25초짜리이고, 각각 0·5·10·15초로 당겨져야 한다.
  const { bytes } = await cut('clips.mp4', 10000);
  const probe = await probeMp4(new File([bytes], 'out.mp4'));
  const starts = probe.tracks[0].samples
    .filter((sample) => sample.size > 2)              // 빈 조각은 자리 채움이다
    .map((sample) => Math.round(sample.startMs / 1000));
  assert.deepEqual(starts, [0, 5, 10, 15], `자막 시각이 어긋납니다: ${starts}`);
});

test('쪼개진 MP4 는 자를 수 없다고 말한다', async () => {
  await assert.rejects(
    () => planMp4Cut(load('fragmented.mp4'), 10000),
    /쪼개진 MP4/,
    '쪼개진 MP4 를 조용히 망가뜨리면 안 됩니다',
  );
});

test('자를 자리가 없으면 거절한다', async () => {
  await assert.rejects(() => planMp4Cut(load('clips.mp4'), 999000), /영상 길이보다 뒤/);
  await assert.rejects(() => planMp4Cut(load('clips.mp4'), 0), /잘라낼 길이/);
});

test('원본은 건드리지 않는다', async () => {
  const before = readFileSync(fixture('clips.mp4'));
  await cut('clips.mp4', 10000);
  assert.deepEqual(readFileSync(fixture('clips.mp4')), before);
});
