// 영상 파일의 속을 읽는다 — 트랙·챕터·첨부·태그.
//
// 여기서 못 박는 것은 두 가지다.
//   1. **값이 맞나** — mkvinfo·ffprobe 가 말하는 것과 같은가.
//   2. **읽는 양이 적나** — 구조만 보는데 알맹이까지 읽으면 휴대폰에서 못 쓴다.
//      첨부 글꼴 하나가 수 메가바이트라, 목록을 보여 주려고 내용까지 읽으면
//      차례표를 탄 뜻이 없어진다.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { attachmentBlob, readStructure } from '../src/structure.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const load = (name) => new File([readFileSync(fixture(name))], name);

const trackOf = (structure, kind) => structure.tracks.filter((track) => track.kind === kind);

test('속이 꽉 찬 MKV 에서 제목·트랙·챕터·첨부·태그를 다 읽는다', async () => {
  const structure = await readStructure(load('loaded.mkv'));

  assert.equal(structure.container, 'mkv');
  assert.equal(structure.title, '속이 꽉 찬 시험본');
  assert.match(structure.writingApp, /mkvmerge/);
  assert.ok(Math.abs(structure.durationMs - 6144) < 1, `길이 ${structure.durationMs}`);

  assert.equal(structure.tracks.length, 4);
  const [video] = trackOf(structure, 'video');
  assert.equal(video.codec, 'H.264');
  assert.equal(video.name, '본편 영상');
  assert.equal(video.video.width, 160);
  assert.equal(video.video.height, 90);
  assert.ok(Math.abs(video.fps - 10) < 0.01, `초당 장수 ${video.fps}`);

  const [audio] = trackOf(structure, 'audio');
  assert.equal(audio.codec, 'AAC');
  assert.equal(audio.name, '해설 음성');
  assert.equal(audio.language, 'ko');
  assert.equal(audio.audio.channels, 1);
  assert.equal(audio.audio.sampleRate, 8000);
  // 소리에는 초당 장수가 없다. DefaultDuration 이 붙어 있어도 그건 코덱 한
  // 묶음의 길이지 프레임률이 아니다 — 'AAC 7.81fps' 가 실제로 나왔던 자리다.
  assert.equal(audio.fps, null);

  const subtitles = trackOf(structure, 'subtitle');
  assert.equal(subtitles.length, 2);
  assert.deepEqual(subtitles.map((track) => track.name), ['한국어', 'English SDH']);
  assert.deepEqual(subtitles.map((track) => track.language), ['ko', 'en']);
  assert.deepEqual(subtitles.map((track) => track.default), [true, false]);
  assert.equal(subtitles[1].hearingImpaired, true);

  assert.deepEqual(
    structure.chapters.map((chapter) => [chapter.startMs, chapter.title]),
    [[0, '여는 장면'], [2000, '가운데'], [4500, '끝맺음']],
  );

  assert.deepEqual(
    structure.attachments.map((file) => [file.name, file.mime, file.size]),
    [['NotoSans.ttf', 'font/ttf', 20000], ['cover.png', 'image/png', 198]],
  );
  assert.equal(structure.attachments[1].description, '표지 그림');

  const byName = new Map(structure.tags.map((tag) => [tag.name, tag.value]));
  assert.equal(byName.get('TITLE'), '속이 꽉 찬 시험본');
  assert.equal(byName.get('ARTIST'), '감사팀');
});

test('구조만 읽을 때는 첨부 알맹이를 건드리지 않는다', async () => {
  const file = load('loaded.mkv');
  const structure = await readStructure(file);

  // 글꼴 하나만 20,000바이트다. 그보다 적게 읽었다면 알맹이를 지나쳤다는 뜻.
  const font = structure.attachments[0];
  assert.equal(font.size, 20000);
  assert.ok(
    structure.bytesRead < font.size,
    `${structure.bytesRead}바이트 읽음 — 글꼴(${font.size})보다 적어야 한다`,
  );
  // 파일 전체의 10% 미만. 실측 2.6KB / 68KB = 3.8%.
  assert.ok(
    structure.bytesRead < file.size * 0.1,
    `${structure.bytesRead} / ${file.size} = ${((100 * structure.bytesRead) / file.size).toFixed(1)}%`,
  );
});

test('첨부는 꺼낼 때 비로소 그 자리를 읽는다', async () => {
  const file = load('loaded.mkv');
  const structure = await readStructure(file);
  const font = structure.attachments.find((entry) => entry.name.endsWith('.ttf'));

  const bytes = new Uint8Array(await attachmentBlob(file, font).arrayBuffer());
  assert.equal(bytes.length, 20000);
  // TrueType 글꼴의 머리 네 바이트는 0x00010000 이다.
  assert.deepEqual([...bytes.subarray(0, 4)], [0x00, 0x01, 0x00, 0x00]);
  assert.equal(attachmentBlob(file, font).type, 'font/ttf');
});

test('MP4 도 제목·챕터·표지를 읽고, 챕터 트랙을 자막으로 세지 않는다', async () => {
  const structure = await readStructure(load('loaded.mp4'));

  assert.equal(structure.container, 'mp4');
  assert.equal(structure.title, '속이 꽉 찬 시험본');

  assert.deepEqual(
    structure.chapters.map((chapter) => [Math.round(chapter.startMs), chapter.title]),
    [[0, '여는 장면'], [2000, '가운데'], [4500, '끝맺음']],
  );

  // ffmpeg 은 챕터를 `text` 처리기 트랙에 담고 `tref/chap` 으로 가리킨다.
  // 가려내지 않으면 있지도 않은 자막 트랙이 하나 더 보인다.
  assert.equal(trackOf(structure, 'subtitle').length, 1);
  assert.equal(trackOf(structure, 'chapters').length, 1);
  assert.equal(trackOf(structure, 'chapters')[0].enabled, false);

  const [audio] = trackOf(structure, 'audio');
  assert.equal(audio.audio.channels, 1);
  assert.equal(audio.audio.sampleRate, 8000);
  assert.equal(audio.language, 'kor');

  // 표지 그림은 트랙이 아니라 udta 의 covr 에 들어간다 — 첨부로 센다.
  assert.equal(structure.attachments.length, 1);
  assert.equal(structure.attachments[0].mime, 'image/png');
  assert.equal(structure.attachments[0].cover, true);
});

test('MP4 표지를 꺼내면 진짜 PNG 다', async () => {
  const file = load('loaded.mp4');
  const structure = await readStructure(file);
  const bytes = new Uint8Array(await attachmentBlob(file, structure.attachments[0]).arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('자막이 없는 파일에서도 영상·소리를 제대로 센다', async () => {
  for (const name of ['nosubs.mkv', 'nosubs.mp4']) {
    const structure = await readStructure(load(name));
    assert.equal(trackOf(structure, 'subtitle').length, 0, name);
    assert.equal(trackOf(structure, 'video').length, 1, name);
    assert.ok(structure.tracks.every((track) => track.codec), `${name}: 코덱 이름이 빈 트랙`);
  }
});

test('그림 자막과 글자 자막을 가린다', async () => {
  const structure = await readStructure(load('sample.mkv'));
  const subtitles = trackOf(structure, 'subtitle');
  assert.deepEqual(
    subtitles.map((track) => [track.codec, track.pictorial]),
    [['SRT', false], ['PGS (그림)', true], ['VobSub (그림)', true]],
  );
});

test('트랙이 많아도 앞부분만 읽는다', async () => {
  const file = load('many.mkv');
  const structure = await readStructure(file);
  assert.equal(trackOf(structure, 'subtitle').length, 8);
  assert.ok(structure.bytesRead < 8 << 10, `${structure.bytesRead}바이트`);
});

test('읽을 수 없는 형식은 그렇다고 말한다', async () => {
  await assert.rejects(
    () => readStructure(new File([new Uint8Array(64)], 'nope.bin')),
    /MKV · WebM · MP4 · MOV/,
  );
});

test('원본은 손대지 않는다', async () => {
  const bytes = readFileSync(fixture('loaded.mkv'));
  const before = Buffer.from(bytes);
  await readStructure(new File([bytes], 'loaded.mkv'));
  assert.ok(before.equals(bytes), '읽기만 했는데 원본 바이트가 바뀌었다');
});
