// 잘라낸 영상을 **바깥 도구**가 흠 없이 읽는가.
//
// 앞부분 자르기는 바이트가 실제로 움직이는 유일한 조작이라, 위치 값이 한 군데만
// 어긋나도 색인이 엉뚱한 자리를 가리킨다. 우리 해석기는 그걸 눈치채지 못할 수
// 있으므로 ffmpeg · mkvmerge 에 직접 물어본다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cutBlob, planCut } from '../src/mkvCut.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function has(tool) {
  return ['--version', '-version'].some((flag) => {
    const run = spawnSync(tool, [flag], { stdio: 'ignore' });
    return !run.error && run.status === 0;
  });
}
const ready = has('ffmpeg') && has('ffprobe');

function complaintsOf(tool, args) {
  const run = spawnSync(tool, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, `${tool} 이 실패했다:\n${run.stderr}`);
  return (run.stderr || '').trim();
}

const probe = (args) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...args, '-of', 'json'],
                                                { encoding: 'utf8' }));

async function cutTo(work, wantMs) {
  const file = new File([readFileSync(fixture('clips.mkv'))], 'clips.mkv');
  const plan = await planCut(file, wantMs);
  const out = join(work, 'cut.mkv');
  writeFileSync(out, Buffer.from(await cutBlob(file, plan).arrayBuffer()));
  return { out, plan };
}

test('ffmpeg 이 경고 없이 끝까지 읽고 탐색한다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    const { out } = await cutTo(work, 10_000);
    assert.equal(complaintsOf('ffmpeg', ['-v', 'warning', '-i', out, '-f', 'null', '-']), '');
    // 색인이 성한지 — 어긋나 있으면 여기서 드러난다.
    assert.equal(complaintsOf('ffmpeg',
      ['-v', 'warning', '-ss', '12', '-i', out, '-map', '0:v', '-frames:v', '1', '-f', 'null', '-']), '');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('길이가 잘라낸 만큼 줄어든다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    const { out, plan } = await cutTo(work, 10_000);
    const was = Number(probe(['-show_entries', 'format=duration', fixture('clips.mkv')]).format.duration);
    const now = Number(probe(['-show_entries', 'format=duration', out]).format.duration);
    assert.ok(Math.abs((was - plan.cutMs / 1000) - now) < 0.2,
              `길이가 맞지 않는다: ${was}초에서 ${plan.cutMs / 1000}초를 잘랐는데 ${now}초`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('첫 그림이 키프레임이다 — 아니면 깨진 채로 시작한다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    const { out } = await cutTo(work, 10_000);
    const frames = probe(['-select_streams', 'v', '-show_entries', 'frame=key_frame',
                          '-read_intervals', '%+0.5', out]).frames;
    assert.ok(frames.length, '그림을 하나도 못 읽었다');
    assert.equal(frames[0].key_frame, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('챕터가 잘린 만큼 당겨지고, 통째로 잘린 장은 사라진다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    // 첫째 장은 0~10초, 둘째 장은 10~30초. 12초에서 자르면 첫째 장은 사라진다.
    const { out, plan } = await cutTo(work, 12_000);
    const chapters = probe(['-show_chapters', out]).chapters;
    assert.equal(chapters.length, 1, '통째로 잘려 나간 장이 남아 있다');
    assert.equal(chapters[0].tags.title, '둘째 장');
    assert.ok(Math.abs(Number(chapters[0].start_time)) < 0.1,
              `남은 장이 0 초에서 시작하지 않는다: ${chapters[0].start_time}`);
    assert.ok(plan.cutMs >= 12_000);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('mkvmerge 가 흠 없는 마트로스카로 읽는다', { timeout: 120000 }, async (t) => {
  if (!ready || !has('mkvmerge')) return t.skip('mkvmerge 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    const { out } = await cutTo(work, 10_000);
    const info = JSON.parse(execFileSync('mkvmerge', ['-J', out],
                                         { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } }));
    assert.equal(info.errors?.length ?? 0, 0, `mkvmerge 가 오류를 냈다: ${info.errors}`);
    assert.equal(info.container?.recognized, true);
    assert.equal(info.tracks.length, 4, '트랙이 사라졌다');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('남아 있는 CRC-32 가 전부 맞는다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-cut-'));
  try {
    const { out } = await cutTo(work, 10_000);
    const bytes = new Uint8Array(readFileSync(out));
    const { crc32 } = await import('../src/zip.js');
    const { readElementHeader } = await import('../src/mkv.js');
    const { SliceReader } = await import('../src/reader.js');
    const reader = new SliceReader(new File([bytes], 'cut.mkv'), 1 << 20);

    let checked = 0;
    const CONTAINERS = new Set([0x18538067, 0x1654ae6b, 0x1f43b675, 0x1c53bb6b, 0x1254c367,
                                0x1549a966, 0x114d9b74, 0x1043a770]);
    async function visit(from, to) {
      const kids = [];
      let at = from;
      while (at < to) {
        const head = await readElementHeader(reader, at);
        if (!head || !Number.isFinite(head.dataSize)) break;
        kids.push({ ...head, start: at, end: head.dataStart + head.dataSize });
        at = head.dataStart + head.dataSize;
      }
      const crc = kids.find((kid) => kid.id === 0xbf);
      if (crc) {
        const stored = await reader.ensure(crc.dataStart, 4);
        const want = (stored[0] | (stored[1] << 8) | (stored[2] << 16) | (stored[3] << 24)) >>> 0;
        const pieces = kids.filter((kid) => kid.id !== 0xbf)
                           .map((kid) => bytes.subarray(kid.start, kid.end));
        const joined = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
        let cursor = 0;
        for (const piece of pieces) {
          joined.set(piece, cursor);
          cursor += piece.length;
        }
        assert.equal(crc32(joined) >>> 0, want, `CRC 가 맞지 않는 요소가 있다 (${crc.start})`);
        checked += 1;
      }
      for (const kid of kids) if (CONTAINERS.has(kid.id)) await visit(kid.dataStart, kid.end);
    }
    await visit(0, bytes.length);
    // 손댄 것은 전부 비웠으므로, 남은 것이 하나라도 있으면 그건 맞아야 한다.
    assert.ok(checked >= 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
