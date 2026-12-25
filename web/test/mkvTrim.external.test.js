// 우리가 만든 영상을 **바깥 도구**가 흠 없이 읽는가.
//
// 우리 해석기로만 확인하면, 우리가 잘못 이해한 부분은 영원히 드러나지 않는다.
// ffmpeg 과 mkvmerge(마트로스카를 만든 쪽의 도구)에 직접 물어본다.
// 두 도구가 없으면 건너뛴다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { planTrim, writeTrimmed } from '../src/mkvTrim.js';
import { listSubtitleTracks } from '../src/mkv.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function has(tool) {
  // mkvmerge 는 --version, ffmpeg 은 -version 을 쓴다.
  return ['--version', '-version'].some((flag) => {
    const run = spawnSync(tool, [flag], { stdio: 'ignore' });
    return !run.error && run.status === 0;
  });
}

/** 바깥 도구를 돌리고 stderr 를 돌려준다 — 경고는 거기로 나온다. */
function complaintsOf(tool, args) {
  const run = spawnSync(tool, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, `${tool} 이 실패했다:\n${run.stderr}`);
  return (run.stderr || '').trim();
}

const ready = has('ffmpeg') && has('ffprobe');

async function trimmedBytes(name, pickLanguage) {
  const file = new File([readFileSync(fixture(name))], name);
  const { tracks } = await listSubtitleTracks(file);
  const doomed = tracks.filter((track) => track.language === pickLanguage);
  assert.ok(doomed.length, `${pickLanguage} 트랙이 없다`);
  const plan = await planTrim(file, doomed.map((track) => track.trackNumber));

  const parts = [];
  await writeTrimmed(file, plan, {
    write: async (data) => parts.push(
      data instanceof Blob ? Buffer.from(await data.arrayBuffer()) : Buffer.from(data),
    ),
  });
  return { bytes: Buffer.concat(parts), tracks, doomed };
}

test('ffmpeg 이 경고 없이 끝까지 읽고, 뺀 트랙만 사라져 있다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-trim-'));
  try {
    const { bytes, tracks, doomed } = await trimmedBytes('many.mkv', 'jpn');
    const out = join(work, 'out.mkv');
    writeFileSync(out, bytes);

    // 1) 끝까지 풀어 본다. 경고 한 줄도 없어야 한다.
    const complaints = complaintsOf('ffmpeg', ['-v', 'warning', '-i', out, '-f', 'null', '-']);
    assert.equal(complaints, '', `ffmpeg 이 불평했다:\n${complaints}`);

    // 2) 트랙 목록이 기대대로다.
    const listed = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-show_streams', '-select_streams', 's', '-of', 'json', out,
    // ffprobe 는 'und' 를 아예 적지 않는다. 우리 쪽 표기에 맞춘다.
    ], { encoding: 'utf8' })).streams.map((s) => s.tags?.language ?? 'und');
    assert.deepEqual(listed, tracks.filter((x) => !doomed.includes(x)).map((x) => x.language));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('가운데로 탐색해도 경고가 없다 — 색인이 성하다는 뜻', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg/ffprobe 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-trim-'));
  try {
    const { bytes } = await trimmedBytes('many.mkv', 'jpn');
    const out = join(work, 'out.mkv');
    writeFileSync(out, bytes);
    const complaints = complaintsOf('ffmpeg',
      ['-v', 'warning', '-ss', '6', '-i', out, '-map', '0:v', '-frames:v', '1', '-f', 'null', '-']);
    assert.equal(complaints, '', `탐색할 때 불평했다:\n${complaints}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('mkvmerge 가 흠 없는 마트로스카로 읽는다', { timeout: 120000 }, async (t) => {
  if (!ready || !has('mkvmerge')) return t.skip('mkvmerge 없음');
  const work = mkdtempSync(join(tmpdir(), 'subex-trim-'));
  try {
    const { bytes, tracks, doomed } = await trimmedBytes('many.mkv', 'jpn');
    const out = join(work, 'out.mkv');
    writeFileSync(out, bytes);
    const info = JSON.parse(execFileSync('mkvmerge', ['-J', out],
                                         { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } }));
    assert.equal(info.errors?.length ?? 0, 0, `mkvmerge 가 오류를 냈다: ${info.errors}`);
    assert.equal(info.container?.recognized, true);
    const subtitles = info.tracks.filter((track) => track.type === 'subtitles');
    assert.equal(subtitles.length, tracks.length - doomed.length);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('남아 있는 CRC-32 가 전부 맞는다', { timeout: 120000 }, async (t) => {
  if (!ready) return t.skip('ffmpeg 없음');
  // mkvinfo 는 CRC 를 검사해 주지 않는다(일부러 바이트를 망가뜨려 확인했다).
  // 그래서 직접 센다. CRC 가 틀리면 엄격한 플레이어가 파일을 거부할 수 있다.
  const { bytes } = await trimmedBytes('many.mkv', 'jpn');
  const { crc32 } = await import('../src/zip.js');
  const { readElementHeader, readVint } = await import('../src/mkv.js');
  const file = new File([bytes], 'out.mkv');
  const { SliceReader } = await import('../src/reader.js');
  const reader = new SliceReader(file, 1 << 20);

  let checked = 0;
  const CONTAINERS = new Set([0x18538067, 0x1654ae6b, 0x1f43b675, 0x1c53bb6b, 0x1254c367]);

  async function visit(from, to) {
    const kids = [];
    let at = from;
    while (at < to) {
      const header = await readElementHeader(reader, at);
      if (!header || !Number.isFinite(header.dataSize)) break;
      kids.push({ ...header, start: at, end: header.dataStart + header.dataSize });
      at = header.dataStart + header.dataSize;
    }
    const crc = kids.find((kid) => kid.id === 0xbf);
    if (crc) {
      const stored = await reader.ensure(crc.dataStart, 4);
      const want = stored[0] | (stored[1] << 8) | (stored[2] << 16) | (stored[3] << 24);
      // CRC 는 CRC 요소를 뺀 나머지 자식 전부를 이어 붙인 것에 대해 계산한다.
      const pieces = kids.filter((kid) => kid.id !== 0xbf)
                         .map((kid) => bytes.subarray(kid.start, kid.end));
      const joined = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
      let at2 = 0;
      for (const piece of pieces) {
        joined.set(piece, at2);
        at2 += piece.length;
      }
      assert.equal(crc32(joined) >>> 0, want >>> 0, `CRC 가 맞지 않는 요소가 있다 (${crc.start})`);
      checked += 1;
    }
    for (const kid of kids) {
      if (CONTAINERS.has(kid.id)) await visit(kid.dataStart, kid.end);
    }
  }
  await visit(0, file.size);
  assert.ok(checked > 0, '검사할 CRC 가 하나도 없다면 이 시험은 뜻이 없다');
});
