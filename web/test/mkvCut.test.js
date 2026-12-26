// 영상 앞부분 잘라내기.
//
// 자막 빼기와 달리 **바이트가 실제로 줄어든다.** 지워지는 것은 앞쪽 한 덩이뿐이라
// 남는 모든 것이 똑같은 양만큼 앞으로 당겨지는데, 그 '똑같은 양' 이 한 군데라도
// 어긋나면 색인이 엉뚱한 자리를 가리키고 영상이 못 쓰게 된다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { cutBlob, formatTime, parseTime, planCut, sizeBytes, uintBytes } from '../src/mkvCut.js';
import { listSubtitleTracks, readSamplesForTracks } from '../src/mkv.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const load = (name) => new File([readFileSync(fixture(name))], name);

test('시간 입력을 여러 모양으로 받아 준다', () => {
  // 폰에서 콜론을 넣기 번거로우니 숫자만 적으면 초로 본다.
  assert.equal(parseTime('90'), 90_000);
  assert.equal(parseTime('1:30'), 90_000);
  assert.equal(parseTime('00:01:30'), 90_000);
  assert.equal(parseTime('2:03:04'), 7_384_000);
  assert.equal(parseTime('1:30.5'), 90_500);
  assert.equal(parseTime('1:30,5'), 90_500);
  assert.equal(parseTime(' 45 '), 45_000);
});

test('시간이 아닌 입력은 거절한다 — 엉뚱한 데서 자르면 안 된다', () => {
  for (const bad of ['', '   ', 'abc', '1:99', '1:2:3:4', '-5', '1분', null, undefined]) {
    assert.equal(parseTime(bad), null, `${JSON.stringify(bad)} 를 받아 버렸다`);
  }
});

test('잘린 지점을 사람이 읽게 적는다', () => {
  assert.equal(formatTime(10_008), '0:10.008');
  assert.equal(formatTime(90_500), '1:30.500');
  assert.equal(formatTime(3_723_456), '1:02:03.456');
});

test('숫자를 같은 자리 수로 다시 적는다 — 요소 길이가 바뀌면 안 된다', () => {
  // EBML 은 앞을 0 으로 채워도 되므로, 작아진 값도 같은 길이로 적을 수 있다.
  assert.deepEqual([...uintBytes(5, 4)], [0, 0, 0, 5]);
  assert.deepEqual([...uintBytes(0, 1)], [0]);
  assert.deepEqual([...uintBytes(258, 2)], [1, 2]);
  assert.throws(() => uintBytes(256, 1), /담기지/);
  assert.throws(() => uintBytes(-1, 2), /담을 수 없는/);
});

test('요소 크기 칸도 같은 길이로 다시 적는다', () => {
  assert.deepEqual([...sizeBytes(5, 1)], [0x85]);
  assert.deepEqual([...sizeBytes(5, 2)], [0x40, 5]);
  assert.deepEqual([...sizeBytes(0, 8)], [0x01, 0, 0, 0, 0, 0, 0, 0]);
  // 길이 표시 비트와 값이 겹치면 안 된다.
  assert.throws(() => sizeBytes(0xff, 1), /크기 칸/);
});

test('자를 지점을 못 주면 거절한다', async () => {
  await assert.rejects(() => planCut(load('clips.mkv'), 0), /정해 주세요/);
  // 영상보다 뒤를 주면 자를 자리가 없다.
  await assert.rejects(() => planCut(load('clips.mkv'), 999_000), /자를 수 있는 자리가 없습니다/);
});

test('잘린 지점은 요청한 곳 이후의 덩어리 경계다', async () => {
  const file = load('clips.mkv');
  const plan = await planCut(file, 10_000);
  // 덩어리 경계에 맞추느라 조금 앞이거나 뒤일 수 있다. 덩어리 하나(여기서는 2초)
  // 보다 멀어지면 안 된다.
  assert.ok(Math.abs(plan.cutMs - 10_000) < 3_000, `너무 멀리서 잘랐다: ${plan.cutMs}ms`);
  assert.ok(plan.dropBytes > 0);
  assert.equal(plan.newSize, plan.fileSize - plan.dropBytes);
});

test('결과는 덜어 낸 만큼만 작아진다', async () => {
  const file = load('clips.mkv');
  const plan = await planCut(file, 10_000);
  const blob = cutBlob(file, plan);
  assert.equal(blob.size, plan.newSize);
  assert.equal(blob.size, file.size - plan.dropBytes);
});

test('앞쪽 자막은 사라지고, 남은 자막은 잘린 만큼 당겨진다', async () => {
  const file = load('clips.mkv');
  const before = await listSubtitleTracks(file);
  const korean = before.tracks.find((track) => track.language === 'kor');

  const plan = await planCut(file, 10_000);
  const out = new File([await cutBlob(file, plan).arrayBuffer()], 'out.mkv');
  const after = await listSubtitleTracks(out);

  const was = (await readSamplesForTracks(file, [korean.trackNumber], before.timestampScale))
    .get(korean.trackNumber).samples;
  const now = (await readSamplesForTracks(out, [korean.trackNumber], after.timestampScale))
    .get(korean.trackNumber).samples;

  const kept = was.filter((sample) => sample.startMs >= plan.cutMs);
  assert.ok(kept.length > 0 && kept.length < was.length, '시험이 뜻이 있으려면 일부만 남아야 한다');
  assert.deepEqual(
    now.map((sample) => [sample.startMs, [...sample.data]]),
    kept.map((sample) => [sample.startMs - plan.cutMs, [...sample.data]]),
    '남은 자막의 시각이 잘린 만큼 당겨지지 않았다',
  );
  assert.ok(now.every((sample) => sample.startMs >= 0),
            '새 영상이 시작하기도 전에 뜨는 자막이 남았다');
  assert.equal(now[0].startMs, 0, '첫 자막이 0 초에서 시작해야 한다');
});

test('트랙 구성은 그대로다 — 자르기지 빼기가 아니다', async () => {
  const file = load('clips.mkv');
  const plan = await planCut(file, 10_000);
  const out = new File([await cutBlob(file, plan).arrayBuffer()], 'out.mkv');
  assert.deepEqual(
    (await listSubtitleTracks(out)).tracks.map((track) => track.language),
    (await listSubtitleTracks(file)).tracks.map((track) => track.language),
  );
});
