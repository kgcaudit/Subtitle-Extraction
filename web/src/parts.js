// 영상 안에 든 것들을 화면에 그린다.
//
// OLO 세계관의 못 하나를 그대로 쓴다: **종류는 밝기가 아니라 색(hue)으로
// 가린다.** 아홉 가지 색이 글리프를 읽기 전에 먼저 눈에 들어오므로, 트랙이
// 열 몇 개여도 '읽지' 않고 '훑어서' 가려낼 수 있다.
//
// 바깥 연장들을 견줘 보고 정한 것: MKVToolNix 는 트랙 목록 하나에 모든 설정을
// 다 펼쳐 놓아 "자막 하나 붙이러 온 사람을 당황하게 한다" 는 평을 듣는다.
// 그래서 여기서는 **한 줄에 한 가지만** 적는다 — 종류·코덱·꼭 필요한 값 한둘.
// 나머지는 눌러서 편다.

import { languageName } from './label.js';
import { TILE_GLYPHS } from './tiles.js';

/** 트랙 종류 → 타일 색 이름(styles.css 의 .tile.<이름>). */
export function tileKind(track) {
  if (track.kind === 'video') return 'video';
  if (track.kind === 'audio') return 'audio';
  if (track.kind === 'chapters') return 'chapters';
  // 그림 자막과 글자 자막은 **다룰 수 있는 일이 다르다**. PGS·VobSub 은 사진이라
  // 글자로 읽어 내야 하고, SRT·ASS 는 그냥 글이다. 색으로 갈라 둔다.
  if (track.kind === 'subtitle') return track.pictorial ? 'picture' : 'text';
  return 'other';
}

const GLYPH_FOR = {
  video: 'video',
  audio: 'audio',
  text: 'document',
  picture: 'image',
  chapters: 'chapters',
  attachment: 'attachment',
  other: 'other',
};

/**
 * 타일 하나를 만든다.
 *
 * 글리프는 늘 흰색 두 톤이다(OLO 의 못). 반투명한 쪽은 바탕 노릇을 하는 면이라,
 * 색을 입히면 두 톤이 한 톤으로 뭉개져 모양이 사라진다.
 */
export function tile(kind, { small = false } = {}) {
  const box = document.createElement('span');
  box.className = `tile ${kind}${small ? ' small' : ''}`;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const entry of TILE_GLYPHS[GLYPH_FOR[kind] ?? 'other'] ?? []) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', entry.d);
    path.setAttribute('fill', '#fff');
    if (entry.o !== undefined) path.setAttribute('fill-opacity', String(entry.o));
    if (entry.e) path.setAttribute('fill-rule', 'evenodd');
    svg.append(path);
  }
  box.append(svg);
  return box;
}

// --- 사람 말로 적기 --------------------------------------------------------

/** 1,234,567 → '1.2MB'. 사람이 어림잡기 좋은 자리까지만. */
export function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}${units[unit]}`;
}

/** 밀리초 → '1:52:30' / '3:07'. 한 시간이 안 되면 시를 적지 않는다. */
export function humanTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const total = Math.round(ms / 1000);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const pad = (value) => String(value).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/**
 * 채널 수를 사람이 부르는 이름으로.
 *
 * '6채널' 보다 '5.1' 이 먼저 와 닿는다. 다만 6채널이 반드시 5.1 인 것은
 * 아니므로(6.0 도 있다) 흔한 짝만 이름을 붙이고 나머지는 숫자로 적는다.
 */
export function channelName(count) {
  if (!count) return '';
  const known = { 1: '모노', 2: '스테레오', 6: '5.1', 8: '7.1' };
  return known[count] ?? `${count}채널`;
}

/** 초당 장수. 23.976 처럼 끝이 지저분한 값이 흔해 세 자리까지 본다. */
export function humanFps(fps) {
  if (!fps) return '';
  const rounded = Math.round(fps * 1000) / 1000;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(3)}fps`;
}

/** 화면 크기를 흔히 부르는 이름으로. 모르면 숫자 그대로. */
export function resolutionName(width, height) {
  if (!width || !height) return '';
  const known = {
    '3840x2160': '4K', '2560x1440': '1440p', '1920x1080': '1080p',
    '1280x720': '720p', '854x480': '480p', '640x480': '480p',
  };
  const exact = known[`${width}x${height}`];
  return exact ? `${width}×${height} (${exact})` : `${width}×${height}`;
}

/** 트랙 한 줄에 적을 자잘한 값들. 없는 것은 적지 않는다. */
export function trackDetails(track) {
  const bits = [];
  if (track.codec) bits.push(track.codec);
  if (track.video) {
    const size = resolutionName(track.video.width, track.video.height);
    if (size) bits.push(size);
    const fps = humanFps(track.fps);
    if (fps) bits.push(fps);
  }
  if (track.audio) {
    const channels = channelName(track.audio.channels);
    if (channels) bits.push(channels);
    if (track.audio.sampleRate) bits.push(`${Math.round(track.audio.sampleRate / 100) / 10}kHz`);
  }
  if (track.sizeBytes) bits.push(humanSize(track.sizeBytes));
  return bits.join(' · ');
}

/**
 * 트랙에 붙은 깃발들.
 *
 * **파일에 적혀 있는 것만** 보여 준다. 이름에 'SDH' 라고 적혀 있다고 짐작해서
 * 붙이지 않는다 — 짐작이 틀리면 엉뚱한 자막을 고르게 된다.
 */
export function trackBadges(track) {
  const badges = [];
  if (track.language) badges.push({ text: languageName(track.language), tone: 'cool' });
  if (track.default) badges.push({ text: '기본', tone: 'on' });
  if (track.forced) badges.push({ text: '강제', tone: 'on' });
  if (track.hearingImpaired) badges.push({ text: '청각 장애인용', tone: '' });
  if (track.visualImpaired) badges.push({ text: '시각 장애인용', tone: '' });
  if (track.textDescriptions) badges.push({ text: '화면 해설', tone: '' });
  if (track.commentary) badges.push({ text: '해설', tone: '' });
  if (track.original) badges.push({ text: '원어', tone: '' });
  if (track.enabled === false) badges.push({ text: '꺼 둠', tone: '' });
  if (track.compressed) badges.push({ text: '압축됨', tone: '' });
  return badges;
}

function badgeNode({ text, tone }) {
  const span = document.createElement('span');
  span.className = tone ? `badge ${tone}` : 'badge';
  span.textContent = text;
  return span;
}

/** 목록 줄 하나. 타일 + 제목줄(이름과 쪽지) + 잔 설명. */
function rowNode(kind, title, badges, detail, action) {
  const row = document.createElement('li');
  row.className = 'row';
  row.append(tile(kind));

  const main = document.createElement('div');
  main.className = 'row-main';

  const head = document.createElement('div');
  head.className = 'row-title';
  const name = document.createElement('span');
  name.textContent = title;
  head.append(name);
  for (const badge of badges) head.append(badgeNode(badge));
  main.append(head);

  if (detail) {
    const line = document.createElement('div');
    line.className = 'row-detail';
    line.textContent = detail;
    main.append(line);
  }

  row.append(main);
  if (action) row.append(action);
  return row;
}

/**
 * 트랙 이름으로 무엇을 쓸까.
 *
 * 파일에 이름이 적혀 있으면 그것이 가장 쓸모 있다('감독 해설' 처럼). 없으면
 * 종류 이름을 쓴다 — 번호(#3)를 앞세우면 사람이 읽을 것이 없어진다.
 */
function trackTitle(track) {
  return track.name || track.kindLabel;
}

/** 트랙 목록을 그린다. */
/**
 * 트랙 줄을 그린다.
 *
 * `actionFor` 를 주면 줄마다 단추를 하나 달 수 있다 — 소리 트랙의 '받기' 가
 * 그것이다. 여기서는 단추를 만들 줄만 알고, 눌렀을 때 뭘 할지는 모른다.
 */
export function renderTracks(tracks, host, actionFor) {
  host.replaceChildren();
  for (const track of tracks) {
    host.append(rowNode(
      tileKind(track),
      trackTitle(track),
      trackBadges(track),
      trackDetails(track),
      actionFor?.(track) ?? null,
    ));
  }
}

/** 챕터 목록을 그린다. 시각을 앞에 세워 '어디부터' 가 먼저 읽히게 한다. */
export function renderChapters(chapters, picked, host, onChange) {
  host.replaceChildren();
  chapters.forEach((chapter, index) => {
    const title = chapter.title || `${index + 1}번째 장`;
    const badges = chapter.hidden ? [{ text: '숨김', tone: '' }] : [];
    const row = rowNode('chapters', title, badges, humanTime(chapter.startMs));
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.checked = picked.has(index);
    pick.addEventListener('change', () => {
      if (pick.checked) picked.add(index); else picked.delete(index);
      onChange();
    });
    // 줄 어디를 눌러도 체크되게 이름표로 감싼다.
    const label = document.createElement('label');
    label.className = 'row-pick';
    label.append(pick, ...row.childNodes);
    row.append(label);
    host.append(row);
  });
}

/** 첨부 목록을 그린다. 크기를 적는 까닭은 내려받을지 정하는 데 쓰이기 때문이다. */
export function renderAttachments(files, host, onDownload) {
  host.replaceChildren();
  for (const file of files) {
    const badges = file.cover ? [{ text: '표지', tone: 'on' }] : [];
    const detail = [file.mime, humanSize(file.size), file.description]
      .filter(Boolean)
      .join(' · ');
    const row = rowNode('attachment', file.name || '이름 없는 첨부', badges, detail);

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '받기';
    button.addEventListener('click', () => onDownload(file));
    row.append(button);

    host.append(row);
  }
}

/** 파일 자체에 대한 한 줄. 그릇·길이·크기 차례로. */
export function fileSummary(structure) {
  const bits = [structure.container.toUpperCase()];
  if (structure.durationMs) bits.push(humanTime(structure.durationMs));
  bits.push(humanSize(structure.size));
  return bits.join(' · ');
}

/** 트랙을 종류별로 몇 개씩인지 — '영상 1 · 소리 2 · 자막 3'. */
export function partsSummary(structure) {
  const counts = new Map();
  for (const track of structure.tracks) {
    const label = track.kindLabel;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (structure.chapters.length) counts.set('챕터', structure.chapters.length);
  if (structure.attachments.length) counts.set('첨부', structure.attachments.length);
  return [...counts].map(([label, count]) => `${label} ${count}`).join(' · ');
}

/**
 * 쓸 만한 태그만 골라 낸다.
 *
 * 영상 파일의 태그는 대부분 통계다 — mkvmerge 가 트랙마다 BPS · DURATION ·
 * NUMBER_OF_FRAMES · _STATISTICS_* 를 달아 둬서, 트랙 넷짜리 파일에 태그가
 * 서른 개씩 붙는다. 그걸 다 늘어놓으면 **사람이 적어 둔 제목·만든이가 통계
 * 더미에 묻힌다.** 그래서 통계는 걷어 내고 사람이 적은 것만 남긴다.
 */
const STATISTIC_TAGS = /^(BPS|DURATION|NUMBER_OF_(FRAMES|BYTES)|_STATISTICS_|ENCODER$)/;

export function usefulTags(tags) {
  const out = [];
  const seen = new Set();
  for (const tag of tags) {
    if (STATISTIC_TAGS.test(tag.name)) continue;
    const key = `${tag.name}=${tag.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** 태그를 이름=값 줄로 그린다. */
export function renderTags(tags, host) {
  host.replaceChildren();
  for (const tag of tags) {
    const row = document.createElement('li');
    row.className = 'row';
    const main = document.createElement('div');
    main.className = 'row-main';
    const head = document.createElement('div');
    head.className = 'row-title';
    head.textContent = tag.name;
    const line = document.createElement('div');
    line.className = 'row-detail';
    line.textContent = tag.value;
    main.append(head, line);
    row.append(main);
    host.append(row);
  }
}
