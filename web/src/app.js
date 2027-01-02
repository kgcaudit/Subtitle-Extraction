// 화면 동작. 파일 고르기 → 트랙 목록 → 추출 → 내려받기.

import { ensureTesseract } from './config.js';
import {
  formatName,
  isBitmap,
  isSupported,
  listTracks,
  readAllTrackCues,
  readTrackCues,
  uniqueFileName,
} from './extract.js';
import { decodeSupFile } from './pgs.js';
import { classify, resolveSource } from './source.js';
import { measureLineHeight, prepareLines } from './bitmapPrep.js';
import { OcrPool, pickLanguage } from './ocr.js';
import { tidy } from './postprocess.js';
import { render, formatTimestamp } from './srt.js';
import { makeZip } from './zip.js';
import { formatTime } from './mkvCut.js';
import { fixedBlob, planFixes, writeFixed } from './fix.js';
import { FixPanel } from './fixPanel.js';
import { defaultIsMeaningful, languageName, trackBadges, trackHeadline } from './label.js';
// parts.js 에도 trackBadges 가 있다(종류 타일용). 이름이 겹치니 통째로 들여온다.
import * as parts from './parts.js';
import { attachmentBlob, readStructure } from './structure.js';
import { chaptersAsFfmetadata, chaptersAsText, pickChapters } from './chapters.js';
import { AudioPanel, audioOffer } from './audioPanel.js';
import {
  canPickFolder, loadFolder, rememberFolder, forgetFolder,
  pickFolder, ensureWritable, writeFiles,
} from './saveTo.js';

/**
 * 이 파일(app.js)의 판 번호. 올릴 때 바뀐다.
 *
 * index.html 과 app.js 는 따로 캐시되므로 서로 다른 판이 섞일 수 있다. 그러면
 * 오류 하나 없이 기능만 사라진 것처럼 보여 찾기가 아주 어렵다. 두 판이 다르면
 * 화면 아래에 둘 다 적어, 사진 한 장으로 바로 알아보게 한다.
 */
const BUILD = '개발중';

const ui = {
  drop: document.getElementById('drop'),
  file: document.getElementById('file'),
  status: document.getElementById('status'),
  bar: document.getElementById('bar'),
  barFill: document.getElementById('barFill'),
  trackSection: document.getElementById('trackSection'),
  tracks: document.getElementById('tracks'),
  extract: document.getElementById('extract'),
  resultSection: document.getElementById('resultSection'),
  results: document.getElementById('results'),
  ocrLang: document.getElementById('ocrLang'),
  ocrFit: document.getElementById('ocrFit'),
  trackCount: document.getElementById('trackCount'),
  selectAll: document.getElementById('selectAll'),
  selectNone: document.getElementById('selectNone'),
  langChips: document.getElementById('langChips'),
  resultCount: document.getElementById('resultCount'),
  resultAll: document.getElementById('resultAll'),
  resultNone: document.getElementById('resultNone'),
  downloadZip: document.getElementById('downloadZip'),
  extractBar: document.getElementById('extractBar'),
  extractFill: document.getElementById('extractFill'),
  dropEmpty: document.getElementById('dropEmpty'),
  dropOpen: document.getElementById('dropOpen'),
  openName: document.getElementById('openName'),
  openMeta: document.getElementById('openMeta'),
  saveTo: document.getElementById('saveTo'),
  saveDirName: document.getElementById('saveDirName'),
  pickDir: document.getElementById('pickDir'),
  clearDir: document.getElementById('clearDir'),
  fixSection: document.getElementById('fixSection'),
  cutAt: document.getElementById('cutAt'),
  cutEnd: document.getElementById('cutEnd'),
  cutLeft: document.getElementById('cutLeft'),
  cutKeyframe: document.getElementById('cutKeyframe'),
  fixTitle: document.getElementById('fixTitle'),
  fixTitleField: document.getElementById('fixTitleField'),
  fixTracks: document.getElementById('fixTracks'),
  fixMkvOnly: document.getElementById('fixMkvOnly'),
  chapterLocked: document.getElementById('chapterLocked'),
  chapterEdit: document.getElementById('chapterEdit'),
  fixChapters: document.getElementById('fixChapters'),
  chapterAdd: document.getElementById('chapterAdd'),
  fixBar: document.getElementById('fixBar'),
  fixFill: document.getElementById('fixFill'),
  fixCount: document.getElementById('fixCount'),
  fixReset: document.getElementById('fixReset'),
  fixSave: document.getElementById('fixSave'),
  lead: document.getElementById('lead'),
  modes: document.getElementById('modes'),
  modeExtract: document.getElementById('modeExtract'),
  modeEdit: document.getElementById('modeEdit'),
  editCount: document.getElementById('editCount'),
  extractPanel: document.getElementById('extractPanel'),
  editPanel: document.getElementById('editPanel'),
  nothingToExtract: document.getElementById('nothingToExtract'),
  partSummary: document.getElementById('partSummary'),
  audioSection: document.getElementById('audioSection'),
  audioList: document.getElementById('audioList'),
  chapterSection: document.getElementById('chapterSection'),
  chapterCount: document.getElementById('chapterCount'),
  chapterAll: document.getElementById('chapterAll'),
  chapterNone: document.getElementById('chapterNone'),
  attachSection: document.getElementById('attachSection'),
  ocrSettings: document.getElementById('ocrSettings'),
  fixChapterPart: document.getElementById('fixChapterPart'),
  fixChapterCount: document.getElementById('fixChapterCount'),
  fixChapterAll: document.getElementById('fixChapterAll'),
  fixChapterNone: document.getElementById('fixChapterNone'),
  fileCover: document.getElementById('fileCover'),
  build: document.getElementById('build'),
  topMark: document.getElementById('topMark'),
  insideSection: document.getElementById('insideSection'),
  fileTitle: document.getElementById('fileTitle'),
  fileFacts: document.getElementById('fileFacts'),
  fileParts: document.getElementById('fileParts'),
  fileMade: document.getElementById('fileMade'),
  partList: document.getElementById('partList'),
  chapterList: document.getElementById('chapterList'),
  chapterText: document.getElementById('chapterText'),
  chapterMeta: document.getElementById('chapterMeta'),
  attachSummary: document.getElementById('attachSummary'),
  attachList: document.getElementById('attachList'),
  tagFold: document.getElementById('tagFold'),
  tagSummary: document.getElementById('tagSummary'),
  tagList: document.getElementById('tagList'),
};

/** 그림 자막 인식 설정. 측정해 보면 자료에 따라 최선이 달라 고를 수 있게 했다. */
function ocrSettings() {
  return {
    language: ui.ocrLang?.value || 'auto',
    // 0 이면 '원본 크기 그대로'. 그 밖에는 이 높이에 맞춰 큰 글자만 줄인다.
    targetLineHeight: ui.ocrFit?.value === 'off' ? 0 : undefined,
  };
}

/** 트랙이 이보다 많으면 자동으로 다 켜지 않는다. 28개짜리 영화가 실제로 있다. */
const AUTO_SELECT_LIMIT = 5;

/** 결과마다 미리 보여 줄 자막 개수. */
const PREVIEW_CUES = 5;

/** 받기 단추 옆 알림이 머무는 시간. */
const BAR_NOTICE_MS = 4000;

const state = {
  file: null,
  indexText: null,
  // DVD 자막(.idx/.sub)은 하나씩 와도 되도록, 먼저 온 것을 들고 있는다.
  held: { indexFile: null, mainFile: null },
  tracks: [],
  structure: null,
  container: null,
  context: {},
  selected: new Set(),
  busy: false,
  objectUrls: [],
  results: [],
  // 골라 둔 저장 폴더(File System Access). 없으면 브라우저에 맡긴다.
  saveDir: null,
  // 오래 걸리는 일(자막 빼기·앞부분 자르기)을 멈추라는 표시.
  stopWork: false,
  languageNotice: null,
  // 「편집」 에 적어 둔 것. 저장을 눌러야 실제로 쓴다.
  fix: { summary: [], error: null, changes: null },
  // 추출('extract') 과 편집('edit') 가운데 지금 보이는 쪽.
  mode: 'extract',
  // 추출할 챕터(몇째 장인지). 처음에는 다 고른다.
  chapterPicks: new Set(),
  // 펼쳐 본 소리 칸(트랙 번호 → AudioPanel).
  audioPanels: new Map(),
  saving: false,
};

let assetsPromise = null;

// --- 화면 갱신 -------------------------------------------------------------

function say(message, isError = false) {
  ui.status.textContent = message;
  ui.status.classList.toggle('error', isError);
  ui.status.classList.remove('waiting');
}

/** 짝이 되는 파일을 더 기다리는 중. 오류가 아니라 '다음 차례' 안내다. */
function sayWaiting(message) {
  ui.status.replaceChildren();
  // **굵게** 표시한 부분만 강조한다.
  message.split(/\*\*(.+?)\*\*/g).forEach((part, index) => {
    ui.status.append(index % 2 ? Object.assign(document.createElement('strong'), { textContent: part }) : part);
  });
  ui.status.classList.remove('error');
  ui.status.classList.add('waiting');
}

function showProgress(ratio) {
  // 페이지 맨 위의 막대와, 화면을 따라다니는 실행 막대 양쪽에 같이 그린다.
  // 자막이 많은 파일에서는 위쪽 막대가 몇 화면 위에 있어 보이지 않는다.
  const bars = [[ui.bar, ui.barFill], [ui.extractBar, ui.extractFill], [ui.fixBar, ui.fixFill]];
  if (ratio === null) {
    for (const [bar] of bars) if (bar) bar.hidden = true;
    return;
  }
  const percent = `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
  for (const [bar, fill] of bars) {
    if (!bar) continue;
    bar.hidden = false;
    fill.style.width = percent;
  }
}

/**
 * 실행 막대의 단추에 지금 무엇을 하고 있는지 적는다.
 *
 * 상태 글(`#status`)은 페이지 맨 위에 있어 자막이 많으면 화면 밖이다. 단추는
 * 눈앞에 있으므로 여기에도 짧게 적어 준다. `null` 이면 원래 이름으로 돌린다.
 */
function showWork(label) {
  ui.extract.textContent = label ?? '선택한 자막 추출';
}

/** 확장자별로 기대되는 속. 이름과 속이 다르면 화면에 알려 준다. */
const EXPECTED_FORMAT = {
  mkv: ['mkv', 'webm', 'mka', 'mks'],
  mp4: ['mp4', 'm4v', 'mov', 'm4a'],
  sup: ['sup'],
  vobsub: ['sub'],
};

/**
 * 이름과 속이 다를 때만 속을 적는다.
 *
 * 이름이 `.mkv` 인데 속은 MP4 인 파일이 실제로 있다. 그러면 MKV 에서만 되는
 * 기능이 조용히 사라져 고장으로 보인다.
 */
function formatNote(container, name) {
  const dot = name.lastIndexOf('.');
  const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
  const expected = EXPECTED_FORMAT[container];
  if (!expected || expected.includes(extension)) return '';
  return ` · 속은 ${container.toUpperCase()}`;
}

/** 1.2GB 처럼 사람이 읽는 크기로. */
function fileSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)}${units[unit]}`;
}

/**
 * 「이 파일에 뭐가 들었나」를 그린다.
 *
 * 자막만 찾던 때와 달리 영상·소리·챕터·첨부·적힌 것까지 다 보여 준다. 구조만
 * 읽으므로 기가바이트짜리 영상에서도 몇 킬로바이트만 읽는다 — 실측 790KB
 * 파일에서 2.6KB.
 *
 * 자막 트랙 찾기와 따로 파일을 읽는다. 같은 자리를 두 번 읽는 셈이지만 둘 다
 * 수 킬로바이트라, 모듈을 섞어 묶는 쪽이 더 비싸다.
 */
async function showInside(file) {
  state.structure = null;
  // 앞 파일에서 하던 변환은 멈춘다.
  for (const panel of state.audioPanels.values()) panel.dispose();
  state.audioPanels.clear();
  for (const part of [ui.insideSection, ui.audioSection, ui.chapterSection, ui.attachSection]) part.hidden = true;
  if (!file) return;

  let structure;
  try {
    structure = await readStructure(file);
  } catch {
    // 속을 못 읽는 것(그림 자막 파일 따위)은 잘못이 아니다. 그 칸만 접는다.
    return;
  }
  state.structure = structure;

  // 파일 이름은 바로 위 칸에 있다. 제목이 없거나 파일 이름과 같으면 두 번 적지 않는다 —
  // 배포본은 제목 칸에 파일 이름을 그대로 넣어 두는 일이 흔하고, 이름이 길면 폰에서
  // 정작 누를 것이 첫 화면 밖으로 밀린다.
  const plain = (text) => text.toLowerCase().replace(/[\s._-]+/g, ' ').trim();
  const title = structure.title || '';
  const same = [file.name, baseName(file.name)].some((name) => plain(name) === plain(title));
  ui.fileTitle.textContent = same ? '' : title;
  ui.fileTitle.parentElement.hidden = same || !title;
  ui.fileFacts.textContent = parts.fileSummary(structure);
  ui.fileParts.textContent = parts.partsSummary(structure);

  const made = structure.writingApp || structure.muxingApp;
  ui.fileMade.hidden = !made;
  if (made) ui.fileMade.textContent = `만든 프로그램: ${made}`;

  // 여기는 읽기만 하는 자리다. 받는 일은 추출에, 빼는 일은 편집에 있다.
  ui.partSummary.textContent = `자세히 — 트랙 ${structure.tracks.length}개`;
  parts.renderTracks(structure.tracks, ui.partList);

  // 소리 트랙에는 '받기' 단추를 단다. 못 꺼내는 코덱이면 **왜 못 하는지** 를
  // 단추 자리에 적어 둔다 — 눌러 보고 실패를 알려 주는 것보다 낫다.
  const sounds = structure.tracks.filter((track) => track.kind === 'audio');
  ui.audioSection.hidden = sounds.length === 0;
  parts.renderTracks(sounds, ui.audioList, (track) => {
    const support = audioOffer(track);
    if (!support.ok) {
      const note = document.createElement('span');
      note.className = 'row-why';
      note.textContent = support.why;
      return note;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-action';
    button.textContent = '소리 받기';
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => toggleAudioPanel(file, structure, track, button));
    return button;
  });

  ui.chapterSection.hidden = structure.chapters.length === 0;
  setAllChapters(true);

  ui.attachSection.hidden = structure.attachments.length === 0;
  if (structure.attachments.length) {
    ui.attachSummary.textContent = `첨부 ${structure.attachments.length}개`;
    parts.renderAttachments(structure.attachments, ui.attachList, (entry) => {
      saveBlob(attachmentBlob(file, entry), entry.name || 'attachment.bin');
    });
  }

  const tags = parts.usefulTags(structure.tags);
  ui.tagFold.hidden = tags.length === 0;
  if (tags.length) {
    ui.tagSummary.textContent = `적혀 있는 것 ${tags.length}가지`;
    parts.renderTags(tags, ui.tagList);
  }

  showCover(file, structure.attachments);
  fixPanel.open(CAN_FIX.has(structure.container) ? structure : null);
  ui.insideSection.hidden = false;
}

/** 고칠 수 있는 그릇. */
const CAN_FIX = new Set(['mkv', 'mp4']);

/**
 * 표지 그림을 보여 준다.
 *
 * MKV 는 `cover.jpg` 같은 **이름으로** 표지를 가린다(규격의 약속). 그림이지만
 * 표지라는 말이 없는 첨부는 표지로 치지 않는다.
 */
function showCover(file, attachments) {
  ui.fileCover.hidden = true;
  const cover = attachments.find((one) => one.cover)
    ?? attachments.find((one) => /^(small_)?cover/i.test(one.name) && /^image\//.test(one.mime));
  if (!cover) return;
  const url = URL.createObjectURL(attachmentBlob(file, cover));
  ui.fileCover.onload = () => { ui.fileCover.hidden = false; URL.revokeObjectURL(url); };
  ui.fileCover.onerror = () => URL.revokeObjectURL(url);
  ui.fileCover.src = url;
}

/** 소리 칸에서 만든 것을 저장한다. 폴더를 골라 뒀으면 거기에 쓰고 그 이름을 돌려준다. */
async function saveSounds(files, { auto = false, folderOnly = false } = {}) {
  if (state.saveDir && (await ensureWritable(state.saveDir).catch(() => false))) {
    await writeFiles(state.saveDir, files.map(({ name, blob }) => ({ name, text: blob })));
    if (!auto) say(`'${state.saveDir.name}' 폴더에 저장했습니다.`);
    return state.saveDir.name;
  }
  // 여럿을 한꺼번에 내려받게 하면 브라우저가 막는다. 목록에서 골라 받게 둔다.
  if (folderOnly || (auto && files.length > 1)) return null;
  for (const { name, blob } of files) saveBlob(blob, name);
  return null;
}

/** 「소리 받기」 를 누르면 그 줄 아래에 고르는 칸을 편다. 다시 누르면 접는다. */
function toggleAudioPanel(file, structure, track, button) {
  const row = button.closest('.row');
  let panel = state.audioPanels.get(track.id);
  if (!panel) {
    panel = new AudioPanel({
      file,
      structure,
      track,
      // 같은 언어의 소리가 둘인 파일이 흔하다(본편·해설). 트랙 번호까지 붙여야
      // 폴더에 저장할 때 앞서 받은 것을 덮어쓰지 않는다.
      name: [baseName(file.name), track.language, `track${track.id}`].filter(Boolean).join('.'),
      save: saveSounds,
      ready: async () => { if (state.saveDir) await ensureWritable(state.saveDir).catch(() => false); },
      say,
    });
    state.audioPanels.set(track.id, panel);
    panel.node.hidden = true;
    row.after(panel.node);
  }
  panel.node.hidden = !panel.node.hidden;
  row.classList.toggle('open', !panel.node.hidden);
  button.setAttribute('aria-expanded', String(!panel.node.hidden));
}

/** 연 파일의 이름에서 확장자를 뗀다 — 꺼낸 것에 같은 이름을 붙이려고. */
function baseName(name) {
  return (name || 'video').replace(/\.[^.]+$/, '');
}

/** 추출할 챕터를 한꺼번에 고르거나 푼다. */
function setAllChapters(on) {
  const chapters = state.structure?.chapters ?? [];
  state.chapterPicks = new Set(on ? chapters.keys() : []);
  parts.renderChapters(chapters, state.chapterPicks, ui.chapterList, updateChapterCount);
  updateChapterCount();
}

function updateChapterCount() {
  const total = state.structure?.chapters.length ?? 0;
  const count = state.chapterPicks.size;
  ui.chapterCount.textContent = `${total}개 중 ${count}개 선택`;
  ui.chapterAll.disabled = count === total;
  ui.chapterNone.disabled = count === 0;
  ui.chapterText.disabled = count === 0;
  ui.chapterMeta.disabled = count === 0;
}

function downloadChapters(kind) {
  const { structure } = state;
  if (!structure) return;
  const chosen = pickChapters(structure.chapters, state.chapterPicks);
  if (!chosen.length) return;
  const text = kind === 'meta'
    ? chaptersAsFfmetadata(chosen, structure.durationMs)
    : chaptersAsText(chosen);
  const suffix = kind === 'meta' ? '.chapters.ffmetadata.txt' : '.chapters.txt';
  saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), baseName(structure.name) + suffix);
}

/**
 * 지금 연 파일이 무엇인지 드롭 칸에 적는다.
 *
 * 이게 없으면 화면만 봐서는 어느 영상에서 뽑은 자막인지 알 수가 없다. 상태 글에
 * 잠깐 스쳤다가 '자막 트랙 28개를 찾았습니다' 로 덮여 사라졌다.
 * DVD 자막은 .idx 와 .sub 두 파일이 짝이므로 둘 다 적는다.
 */
function showOpenedFile(file, indexName = null) {
  ui.lead.hidden = true;                    // 소개말은 처음 온 사람에게만 쓸모가 있다
  if (!file) {
    ui.dropEmpty.hidden = false;
    ui.dropOpen.hidden = true;
    return;
  }
  ui.openName.textContent = indexName ? `${file.name} + ${indexName}` : file.name;
  ui.openMeta.textContent = fileSize(file.size);
  ui.dropEmpty.hidden = true;
  ui.dropOpen.hidden = false;
}

function setBusy(busy) {
  state.busy = busy;
  ui.extract.disabled = busy || state.selected.size === 0;
  if (!busy) showWork(null);
  if (ui.trackCount) updateTrackCount();
  if (ui.downloadZip) updateResultCount();
  fixPanel.setBusy(busy);
  renderFixBar();
  ui.file.disabled = busy;
  if (ui.ocrLang) ui.ocrLang.disabled = busy;
  if (ui.ocrFit) ui.ocrFit.disabled = busy;
}

function renderTracks() {
  ui.tracks.replaceChildren();
  const showDefault = defaultIsMeaningful(state.tracks);
  for (const track of state.tracks) {
    const supported = isSupported(track);
    const item = document.createElement('li');
    item.className = supported ? 'track' : 'track unsupported';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = supported && state.selected.has(track.subtitleIndex);
    checkbox.disabled = !supported;
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(track.subtitleIndex);
      else state.selected.delete(track.subtitleIndex);
      updateTrackCount();
      setBusy(state.busy);
    });

    // 종류 타일. 그림 자막과 글자 자막은 **다룰 수 있는 일이 다르므로**
    // 색으로 갈라 둔다 — 「이 파일에 뭐가 들었나」 쪽과 같은 색이다.
    const kindTile = parts.tile(isBitmap(track) ? 'picture' : 'text', { small: true });

    const main = document.createElement('div');
    main.className = 'track-main';
    const title = document.createElement('div');
    title.className = 'track-title';
    title.textContent = trackHeadline(track, formatName(track.mimeType));
    // 자막 종류 표시(강제·청각장애인용 …). 파일에 적혀 있는 것만 보여 준다.
    for (const badge of trackBadges(track, { showDefault })) {
      const tag = document.createElement('span');
      tag.className = 'badge';
      tag.textContent = badge;
      title.append(' ', tag);
    }

    main.append(title);

    // 만든 사람이 붙여 둔 이름. 'Forced (Signs)' 처럼 표시보다 자세할 때가 많다.
    if (track.name) {
      const given = document.createElement('div');
      given.className = 'track-given';
      given.textContent = track.name;
      main.append(given);
    }

    const note = document.createElement('div');
    note.className = 'track-note';
    note.textContent = !supported
      ? `${formatName(track.mimeType)} 은(는) 아직 지원하지 않습니다`
      : isBitmap(track)
        ? '그림 자막 — 글자로 읽어 내는 데 시간이 걸립니다'
        : '글자 자막 — 바로 변환됩니다';

    main.append(note);
    item.append(checkbox, kindTile, main);
    // 줄 어디를 눌러도 골라진다. 폰에서 20px 네모만 맞혀 누르기는 어렵다.
    item.addEventListener('click', (event) => {
      if (event.target !== checkbox) checkbox.click();
    });
    ui.tracks.append(item);
  }
  ui.trackSection.hidden = state.tracks.length === 0;
  dockBars();
  renderLanguageChips();
  updateTrackCount();
}

/** 고를 수 있는 트랙. 지원하지 않는 형식은 빼고 센다. */
function selectableTracks() {
  return state.tracks.filter(isSupported);
}

/** 저장할 곳을 직접 고를 수 있는 브라우저인가. */
function canPickSaveFile() {
  return typeof globalThis.showSaveFilePicker === 'function';
}

function updateTrackCount() {
  const total = selectableTracks().length;
  ui.trackCount.textContent = total
    ? `자막 ${total}개 중 ${state.selected.size}개`
    : '';
  ui.selectAll.disabled = state.busy || state.selected.size === total;
  ui.selectNone.disabled = state.busy || state.selected.size === 0;
  for (const chip of ui.langChips.querySelectorAll('button')) {
    const indexes = selectableTracks()
      .filter((track) => trackLanguage(track) === chip.dataset.lang)
      .map((track) => track.subtitleIndex);
    chip.setAttribute('aria-pressed', String(indexes.every((i) => state.selected.has(i))));
    chip.disabled = state.busy;
  }
}

/** 고치기 막대: 무엇이 바뀌는지 말로 적고, 바뀐 것이 있을 때만 저장을 연다. */
function renderFixBar() {
  const { summary, error } = state.fix;
  const pending = Boolean(error) || summary.length > 0;
  ui.fixCount.textContent = error ? error.message : summary.join(' · ') || '아직 바꾼 것이 없습니다';
  ui.fixCount.classList.toggle('error', Boolean(error));
  // 저장하는 동안에는 같은 단추가 '멈추기' 다.
  ui.fixSave.disabled = state.busy ? !state.saving : !pending;
  ui.fixReset.hidden = !pending || state.busy;
  // 추출 쪽에 가 있어도 편집에 적어 둔 것이 있음을 알 수 있어야 한다.
  ui.editCount.hidden = summary.length === 0;
  ui.editCount.textContent = String(summary.length);
  ui.editCount.setAttribute('aria-label', `바꾼 것 ${summary.length}가지`);
}

const fixPanel = new FixPanel(ui, (result) => {
  state.fix = { summary: result.summary, error: result.error ?? null, changes: result.changes };
  renderFixBar();
});

function trackLanguage(track) {
  return (track.language || 'und').toUpperCase();
}

/**
 * 언어별 빠른 선택.
 *
 * 자막이 28개씩 들어 있는 영화가 있다. 그중 한국어 두 개만 뽑고 싶은데 하나씩
 * 눌러야 하면 쓸 수가 없다. 언어가 여러 개일 때만 보여 준다.
 */
function renderLanguageChips() {
  const tracks = selectableTracks();
  const languages = [...new Set(tracks.map(trackLanguage))];
  ui.langChips.replaceChildren();
  ui.langChips.hidden = languages.length < 2;
  if (languages.length < 2) return;

  for (const language of languages) {
    const indexes = tracks
      .filter((track) => trackLanguage(track) === language)
      .map((track) => track.subtitleIndex);

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.dataset.lang = language;
    chip.textContent = `${languageName(language)} ${indexes.length}`;
    chip.addEventListener('click', () => {
      const allOn = indexes.every((index) => state.selected.has(index));
      for (const index of indexes) {
        if (allOn) state.selected.delete(index);
        else state.selected.add(index);
      }
      renderTracks();
      setBusy(state.busy);
    });
    ui.langChips.append(chip);
  }
}

function setAllTracks(on) {
  state.selected = on
    ? new Set(selectableTracks().map((track) => track.subtitleIndex))
    : new Set();
  renderTracks();
  setBusy(state.busy);
}

function addResult(fileName, cues) {
  const text = render(cues);
  const blob = new Blob([text], { type: 'application/x-subrip;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  state.objectUrls.push(url);
  state.results.push({ name: fileName, text });

  const item = document.createElement('li');
  item.className = 'result';

  const head = document.createElement('div');
  head.className = 'result-head';

  // 뽑은 자막이 여럿이면 하나씩 받기가 번거롭다. 골라서 한 번에 받게 한다.
  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.checked = true;
  pick.dataset.name = fileName;
  pick.addEventListener('change', updateResultCount);

  const label = document.createElement('div');
  label.className = 'result-label';
  const name = document.createElement('div');
  name.className = 'result-name';
  name.textContent = fileName;
  const count = document.createElement('div');
  count.className = 'result-count';
  count.textContent = `${cues.length}줄`;
  label.append(name, count);

  const download = document.createElement('a');
  download.className = 'button';
  download.href = url;
  download.download = fileName;
  download.textContent = '내려받기';
  // 폴더를 골라 뒀으면 거기에 쓴다. 아니면 <a download> 그대로 브라우저에 맡긴다
  // (PC 에서 '다른 이름으로 링크 저장' 도 살아 있다).
  download.addEventListener('click', (event) => {
    if (!state.saveDir) return;
    event.preventDefault();
    saveChosen([{ name: fileName, text }]);
  });

  head.append(pick, label, download);

  // 미리보기에 시작 시각을 붙인다. 대사만 있으면 어느 대목인지 알 수 없고,
  // 어디까지가 자막 하나인지도 구별되지 않았다(두 줄짜리 자막이 두 개처럼 보였다).
  const preview = document.createElement('div');
  preview.className = 'preview';
  for (const cue of cues.slice(0, PREVIEW_CUES)) {
    const at = document.createElement('span');
    at.className = 'at';
    // 자막 파일 안과 똑같이 쉼표(SRT 규칙)로 적는다 — 화면에서 본 값을 파일에서
    // 그대로 찾을 수 있어야 한다.
    at.textContent = formatTimestamp(cue.startMs);
    const line = document.createElement('span');
    line.className = 'line';
    line.textContent = cue.text;
    preview.append(at, line);
  }

  item.append(head, preview);
  ui.results.append(item);
  ui.resultSection.hidden = false;
  dockBars();
  updateResultCount();
}

function resultPicks() {
  return [...ui.results.querySelectorAll('input[type="checkbox"]')];
}

function updateResultCount() {
  clearTimeout(barNotice);
  const picks = resultPicks();
  const chosen = picks.filter((pick) => pick.checked);
  ui.resultCount.textContent = picks.length
    ? `${picks.length}개 중 ${chosen.length}개 선택`
    : '';
  ui.downloadZip.disabled = state.busy || chosen.length === 0;
  ui.resultAll.disabled = state.busy || chosen.length === picks.length;
  ui.resultNone.disabled = state.busy || chosen.length === 0;
  if (state.saveDir) {
    ui.downloadZip.textContent = chosen.length > 1
      ? `${chosen.length}개 폴더에 저장`
      : '폴더에 저장';
  } else {
    ui.downloadZip.textContent = chosen.length > 1
      ? `${chosen.length}개 한 번에 받기 (zip)`
      : '선택한 것 받기';
  }
}

function setAllResults(on) {
  for (const pick of resultPicks()) pick.checked = on;
  updateResultCount();
}

/**
 * 다 뽑고 나면 결과로 데려다 준다.
 *
 * 추출 단추가 화면을 따라다니게 되면서, 다 끝나도 결과가 화면 밖에 있는 일이
 * 생겼다. 움직임을 줄여 달라고 설정한 분에게는 건너뛰듯 옮긴다.
 */
function showResults() {
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  ui.resultSection.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
}

/**
 * 고른 결과를 한 번에 내려받는다.
 *
 * 여러 개면 zip 하나로 묶는다. 브라우저에게 파일 여러 개를 한꺼번에 내려받게
 * 하면 '여러 파일 내려받기를 허용하시겠습니까' 를 묻거나 그냥 막아 버리는 일이
 * 많은데, 특히 휴대폰에서 그렇다. 하나로 묶으면 그런 일이 없다.
 */
function downloadChosen() {
  const wanted = new Set(resultPicks().filter((pick) => pick.checked).map((pick) => pick.dataset.name));
  const chosen = state.results.filter((result) => wanted.has(result.name));
  if (chosen.length) saveChosen(chosen);
}

/**
 * 고른 자막을 저장한다.
 *
 * 폴더를 골라 뒀으면 거기에 **파일 그대로** 쓴다 — 묶을 이유가 없고, 푸는 수고도
 * 없다. 폴더가 없거나 쓰기가 막히면 예전처럼 브라우저에 맡긴다. 어느 쪽이든
 * 자막을 못 받는 일은 없어야 한다.
 *
 * 허락을 묻는 창은 사용자가 누른 직후에만 뜬다. 그래서 다른 일을 기다리기 전에
 * ensureWritable 부터 부른다.
 */
async function saveChosen(chosen) {
  if (state.saveDir && (await ensureWritable(state.saveDir))) {
    try {
      await writeFiles(state.saveDir, chosen);
      say(`'${state.saveDir.name}' 폴더에 ${chosen.length}개를 저장했습니다.`);
      sayInBar(`'${state.saveDir.name}' 폴더에 저장함`);
      return;
    } catch (error) {
      say(`폴더에 쓰지 못해 그냥 내려받습니다: ${error.message}`, true);
    }
  }

  if (chosen.length === 1) {
    saveBlob(new Blob([chosen[0].text], { type: 'application/x-subrip;charset=utf-8' }),
             chosen[0].name);
    return;
  }

  // 묶음 이름은 우리가 짓는 부분을 영문·숫자로만 둔다. 크로뮴은 내려받을 파일
  // 이름이 시스템 로케일로 옮겨지지 않으면 이름 전체를 버리고 확장자 없는
  // 'download' 로 저장해 버린다(로케일이 UTF-8 이 아닌 PC 에서 재현했다).
  // 확장자를 잃으면 폰에서 zip 으로 열리지 않으므로, 한글은 쓰지 않는다.
  const base = (state.file?.name ?? 'subtitles').replace(/\.[^.]+$/, '');
  saveBlob(makeZip(chosen), `${base}.subtitles-${chosen.length}.zip`);
}

/**
 * 받기 단추 옆에 잠깐 알린다.
 *
 * 상태 글은 페이지 맨 위에 있는데 단추는 화면 아래에 있다. 누른 자리에서
 * 보이지 않으면 저장이 됐는지 알 수가 없다.
 */
let barNotice = null;
function sayInBar(message) {
  clearTimeout(barNotice);
  ui.resultCount.textContent = message;
  barNotice = setTimeout(updateResultCount, BAR_NOTICE_MS);
}

/** 저장 위치 줄을 다시 그린다. 폴더를 못 고르는 브라우저에서는 아예 감춘다. */
function renderSaveTo() {
  ui.saveTo.hidden = !canPickFolder();
  const folder = state.saveDir;
  ui.saveDirName.textContent = folder ? folder.name : '브라우저 기본(다운로드 폴더)';
  ui.pickDir.textContent = folder ? '바꾸기' : '폴더 지정';
  ui.clearDir.hidden = !folder;
  updateResultCount();
}

function saveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  state.objectUrls.push(url);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
}

/**
 * 바닥에 붙일 막대를 하나만 고른다.
 *
 * 결과가 나와 있으면 '받기' 가 지금 할 일이고, 아니면 '추출' 이 지금 할 일이다.
 * 둘 다 붙이면 서로 포개진다.
 */
function dockBars() {
  const extracting = state.mode === 'extract';
  const showingResults = !ui.resultSection.hidden;
  const dock = (section, on) => section.querySelector('.actionbar').classList.toggle('docked', on && !section.hidden);
  dock(ui.trackSection, extracting && !showingResults);
  dock(ui.resultSection, extracting);
  dock(ui.fixSection, !extracting);
}

/** 추출과 편집을 오간다. 한쪽만 보인다. */
function setMode(mode) {
  state.mode = mode;
  const edit = mode === 'edit';
  for (const [button, panel, on] of [
    [ui.modeExtract, ui.extractPanel, !edit], [ui.modeEdit, ui.editPanel, edit],
  ]) {
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    panel.hidden = !on;
  }
  dockBars();
  // 긴 목록 한가운데서 옮겨 왔으면 새 화면의 처음부터 보여 준다.
  const top = ui.modes.offsetTop;
  if (window.scrollY > top) window.scrollTo(0, top);
}

/**
 * 파일을 연 뒤 두 자리를 준비한다.
 *
 * 자막만 든 파일(.sup)은 편집할 것이 없으므로 탭을 아예 안 보인다. 거꾸로 꺼낼
 * 것이 하나도 없는 영상이면 편집부터 연다.
 */
function openModes() {
  const canEdit = !ui.fixSection.hidden;
  const canExtract = [ui.trackSection, ui.audioSection, ui.chapterSection, ui.attachSection]
    .some((section) => !section.hidden);
  ui.modes.hidden = !canEdit;
  ui.nothingToExtract.hidden = canExtract;
  setMode(canEdit && !canExtract ? 'edit' : 'extract');
}

function closeModes() {
  ui.modes.hidden = true;
  ui.extractPanel.hidden = true;
  ui.editPanel.hidden = true;
}

function clearResults() {
  for (const url of state.objectUrls) URL.revokeObjectURL(url);
  state.objectUrls = [];
  state.results = [];
  ui.results.replaceChildren();
  ui.resultSection.hidden = true;
  dockBars();
  updateResultCount();
}

// --- 동작 -----------------------------------------------------------------

async function openFiles(files) {
  setBusy(true);
  let handedOver = false;

  try {
    const picked = await classify(files);

    // 새로 고른 것을 앞서 고른 것 위에 얹는다. 같은 자리면 새것이 이긴다.
    if (picked.indexFile) state.held.indexFile = picked.indexFile;
    if (picked.mainFile) state.held.mainFile = picked.mainFile;

    const source = await resolveSource(state.held);
    if (!source.ready) {
      // 아직 짝이 덜 왔다. 들고 있으면서 무엇을 더 고르면 되는지 알려 준다.
      clearResults();
      closeModes();
      ui.trackSection.hidden = true;
      if (source.message) sayWaiting(source.message);
      return;
    }

    state.held = { indexFile: null, mainFile: null };
    handedOver = true;
    await openFile(source.file, source.indexText, source.indexName);
  } catch (error) {
    say(`파일을 읽지 못했습니다: ${error.message}`, true);
  } finally {
    // openFile 로 넘겼으면 그쪽이 스스로 푼다. 아니면 여기서 풀어야
    // 기다리는 동안에도 다음 파일을 고를 수 있다.
    if (!handedOver) setBusy(false);
  }
}

/**
 * 자막은 없지만 **무엇은 찾았는지** 를 적는다.
 *
 * '자막이 없는 영상' 과 '우리가 못 읽은 영상' 은 전혀 다른 일인데, 화면이 똑같이
 * 보이면 가릴 수가 없다. 영상·소리를 찾았다면 읽기는 제대로 된 것이다.
 */
function foundNote(container, others) {
  // MP4 쪽은 자막 아닌 트랙을 세지 않는다. 그래도 '무엇으로 읽었는지' 는 적는다.
  const parts = [container.toUpperCase()];
  if (others?.video) parts.push(`영상 ${others.video}`);
  if (others?.audio) parts.push(`소리 ${others.audio}`);
  if (others?.other) parts.push(`그 밖 ${others.other}`);
  return ` (${parts.join(' · ')})`;
}

async function openFile(file, indexText = null, indexName = null) {
  state.file = file;
  state.indexText = indexText;
  showOpenedFile(file, indexName);
  state.tracks = [];
  state.structure = null;
  state.selected = new Set();
  clearResults();
  ui.trackSection.hidden = true;
  ui.insideSection.hidden = true;
  fixPanel.open(null);
  closeModes();
  setBusy(true);
  say(`${file.name} — 자막 트랙을 찾는 중…`);

  try {
    const { container, tracks, context, others } = await listTracks(file, { indexText });
    state.container = container;
    state.tracks = tracks;
    state.context = context;
    ui.openMeta.textContent = `${fileSize(file.size)}${formatNote(container, file.name)}`;
    await showInside(file);

    // 트랙이 몇 개 없으면 다 켜 두는 게 편하다. 스물 몇 개씩 되는 영화도 있는데
    // 그때 전부 켜 두면 누르는 순간 필요 없는 것까지 다 뽑는다.
    const selectable = state.tracks.filter(isSupported);
    state.selected = new Set(
      selectable.length <= AUTO_SELECT_LIMIT ? selectable.map((t) => t.subtitleIndex) : [],
    );
    renderTracks();
    ui.ocrSettings.hidden = !selectable.some(isBitmap);
    openModes();
    say(
      state.tracks.length
        ? `자막 트랙 ${state.tracks.length}개를 찾았습니다.`
        : `자막 트랙이 없습니다${foundNote(container, others)}. ` +
          '화면에 새겨진(번인) 자막이거나 자막이 없는 영상일 수 있습니다.',
      state.tracks.length === 0,
    );
  } catch (error) {
    say(`파일을 열지 못했습니다: ${error.message}`, true);
  } finally {
    setBusy(false);
  }
}

async function extractSelected() {
  if (!state.file || state.busy) return;
  clearResults();
  setBusy(true);
  state.languageNotice = null;

  const chosen = state.tracks.filter((t) => state.selected.has(t.subtitleIndex) && isSupported(t));
  const usedNames = new Set();
  const settings = ocrSettings();
  let pool = null;

  // 여러 트랙을 고르면 파일을 한 번만 지나가며 다 읽는다. 트랙마다 따로 읽으면
  // MKV 는 파일을 트랙 수만큼 반복해서 읽는다(실측: 트랙 3개면 파일의 299%).
  let readTogether = null;
  if (chosen.length > 1 && !chosen.some((track) => track.standaloneSup)) {
    say(`자막 ${chosen.length}개를 한 번에 꺼내는 중…`);
    showWork('자막 꺼내는 중…');
    readTogether = await readAllTrackCues(
      state.file, chosen, state.container, state.context,
      (read, total) => showProgress(total ? read / total : null),
    );
    showProgress(null);
  }

  try {
    for (const [position, track] of chosen.entries()) {
      const label = `트랙 #${track.subtitleIndex} (${formatName(track.mimeType)})`;
      const startedAt = performance.now();
      showWork(`추출 중… ${position + 1}/${chosen.length}`);

      let cues = readTogether?.get(track.subtitleIndex);
      if (cues) {
        // 다 쓴 것은 바로 놓아 준다 — 그림 자막은 트랙마다 수십 메가바이트다.
        readTogether.delete(track.subtitleIndex);
      } else {
        say(`${label} — 자막을 꺼내는 중…`);
        cues = track.standaloneSup
          ? await readStandaloneSup(state.file)
          : await readTrackCues(state.file, track, state.container, state.context, (read, total) =>
              showProgress(total ? read / total : null),
            );
        showProgress(null);
      }

      let textCues = cues;
      if (cues.some((cue) => cue.image)) {
        const prepared = prepareImages(cues, settings.targetLineHeight);
        pool ??= await startOcr(settings.language, prepared.images);
        textCues = await recognizeCues(cues, prepared, pool, label);
      }

      const tidied = tidy(
        textCues.map((cue) => ({ startMs: cue.startMs, endMs: cue.endMs, text: cue.text ?? '' })),
        // 글자 자막에는 ASS 스타일 태그가 섞여 있을 수 있지만 인식 결과에는 없다.
        { stripStyling: !isBitmap(track) },
      );

      if (tidied.length) {
        const fileName = uniqueFileName(state.file.name, track, usedNames);
        usedNames.add(fileName);
        addResult(fileName, tidied);
      }
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      const note = state.languageNotice ? ` · ${state.languageNotice}` : '';
      say(`${label} 완료 (${tidied.length}줄, ${seconds}초) — ${position + 1}/${chosen.length}${note}`);
    }

    if (!ui.results.childElementCount) say('추출된 자막이 없습니다.', true);
    else showResults();
  } catch (error) {
    say(`추출 중 문제가 생겼습니다: ${error.message}`, true);
  } finally {
    showProgress(null);
    await pool?.terminate();
    setBusy(false);
  }
}

/**
 * 「편집」 에 적어 둔 것을 한 번에 저장한다.
 *
 * 다시 엮거나 압축하지 않는다. 여러 고침을 겹쳐 두었다가 쓰는 일은 한 번만 한다
 * (fix.js).
 */
async function saveFixes() {
  if (!state.file || state.busy) return;
  const { changes, summary, error } = state.fix;
  if (error) {
    say(error.message, true);
    error.input?.focus();
    return;
  }
  if (!summary.length) return;

  const dot = state.file.name.lastIndexOf('.');
  const cut = dot < 0 ? state.file.name.length : dot;
  const outputName = `${state.file.name.slice(0, cut)}.edited${state.file.name.slice(cut)}`;
  const handle = await askWhereToSave(outputName);
  if (handle === false) return;              // 사용자가 창을 닫았다

  state.saving = true;
  state.stopWork = false;
  setBusy(true);
  ui.fixSave.textContent = '멈추기';
  const watch = {
    onProgress: (done, total) => {
      if (state.stopWork) throw new DOMException('사용자가 멈췄습니다', 'AbortError');
      showProgress(total ? done / total : null);
    },
    shouldStop: () => state.stopWork,
  };
  let writable = null;

  try {
    const plan = await planFixes(state.file, state.container, changes, {
      ...watch, onStep: (label) => { say(`${label}…`); ui.fixCount.textContent = `${label}…`; },
    });
    // MP4 는 요청한 바로 그 시각에서 잘린다(편집 목록). MKV 는 키프레임까지만.
    const where = plan.cutMs === null ? ''
      : plan.exact ? ` 정확히 ${formatTime(plan.cutMs)} 에서 시작합니다.`
        : ` 시작은 ${formatTime(plan.cutMs)} 지점(키프레임)입니다.`;
    const done = summary.join(' · ');

    say('새 파일을 쓰는 중…');
    ui.fixCount.textContent = '쓰는 중…';
    if (handle) {
      writable = await handle.createWritable();
      await writeFixed(plan, writable, watch);
      await writable.close();
      writable = null;
      say(`'${handle.name}' 에 저장했습니다 — ${done}.${where}`);
    } else {
      saveBlob(await fixedBlob(plan, watch), outputName);
      say(`'${outputName}' 내려받기를 시작했습니다 — ${done}.${where}`);
    }
  } catch (failure) {
    await writable?.abort?.().catch(() => {});
    if (failure?.name === 'AbortError') say('멈췄습니다. 만들던 파일은 지웠습니다.');
    else say(`편집하지 못했습니다: ${failure.message}`, true);
  } finally {
    showProgress(null);
    state.saving = false;
    ui.fixSave.textContent = '편집한 영상 저장';
    setBusy(false);
  }
}

/**
 * 저장할 곳을 묻는다. 창이 없는 브라우저(아이폰)에서는 null 을 돌려주어
 * 나중에 평소처럼 내려받게 한다. 사용자가 창을 닫으면 false.
 */
const VIDEO_TYPES = {
  mkv: 'video/x-matroska', webm: 'video/webm', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
};

function saveTypes(name) {
  const extension = name.split('.').pop().toLowerCase();
  const mime = VIDEO_TYPES[extension];
  return mime ? { types: [{ description: '영상', accept: { [mime]: [`.${extension}`] } }] } : {};
}

async function askWhereToSave(suggestedName) {
  if (!canPickSaveFile()) return null;
  try {
    return await globalThis.showSaveFilePicker({
      suggestedName,
      // 형식 이름을 실제 확장자에 맞춘다. MKV 로만 적어 두었더니 MP4 를 저장할 때
      // 이름 뒤에 .mkv 를 덧붙이는 일이 생길 수 있었다.
      ...saveTypes(suggestedName),
    });
  } catch (error) {
    if (error?.name !== 'AbortError') say(`저장할 곳을 정하지 못했습니다: ${error.message}`, true);
    return false;
  }
}

async function readStandaloneSup(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return decodeSupFile(bytes);
}

const LANGUAGE_LABELS = { kor: '한국어만', 'kor+eng': '한국어+영어', eng: '영어만' };

async function startOcr(language, images) {
  say('문자 인식 엔진을 준비하는 중…');
  assetsPromise ??= ensureTesseract();
  const assets = await assetsPromise;

  let chosen = language;
  if (language === 'auto') {
    say('어느 언어로 읽을지 앞부분을 살펴보는 중…');
    const decision = await pickLanguage(assets, images);
    chosen = decision.language;
    const detail = decision.latinWords
      ? `낱말 ${decision.totalWords}개 중 영문 ${decision.latinWords}개` +
        `(${(decision.latinShare * 100).toFixed(0)}%), 확신도 ${decision.latinConfidence.toFixed(0)}`
      : '영문이 보이지 않음';
    const notice = `인식 언어를 '${LANGUAGE_LABELS[chosen] ?? chosen}' 로 정했습니다 (${detail})`;
    state.languageNotice = notice;
    say(notice);
  }
  return OcrPool.create(assets, { language: chosen });
}

/**
 * 그림 자막을 인식기에 넣을 수 있게 다듬는다.
 *
 * 자막 한 덩이가 여러 줄일 수 있고 줄마다 따로 인식하므로, 줄을 한 줄로 펴서
 * 넘기고 어느 자막의 몇 번째 줄인지를 함께 기억해 둔다.
 */
function prepareImages(cues, targetLineHeight) {
  // 글자 한 줄의 높이는 트랙 전체에서 한 번 잰다. 자막 하나만 보고 재면
  // 짧은 줄에서 크게 어긋나, 한 줄이 두 조각으로 끊기거나 잘린다.
  const lineHeight = measureLineHeight(cues.filter((cue) => cue.image).map((cue) => cue.image));
  const options = { lineHeight, ...(targetLineHeight === undefined ? {} : { targetLineHeight }) };
  const images = [];
  const owners = [];      // images[i] 가 어느 자막의 것인지
  const prefixes = [];    // 그림에서 찾아낸 음표(♪) 등

  cues.forEach((cue, position) => {
    if (!cue.image) return;
    for (const line of prepareLines(cue.image, options)) {
      images.push(line.image);
      owners.push(position);
      prefixes.push(line.prefix);
    }
  });
  return { images, owners, prefixes };
}

async function recognizeCues(cues, prepared, pool, label) {
  say(`${label} — 글자를 읽는 중 0/${prepared.images.length}`);
  const texts = await pool.recognizeAll(prepared.images, (done, total) => {
    showProgress(done / total);
    say(`${label} — 글자를 읽는 중 ${done}/${total}`);
  });
  showProgress(null);

  // 줄 단위로 읽은 결과를 다시 자막 덩이별로 모은다.
  const parts = cues.map(() => []);
  prepared.owners.forEach((position, order) => {
    const text = (texts[order] ?? '').trim();
    const prefix = prepared.prefixes[order];
    if (text || prefix) parts[position].push(prefix + text);
  });

  return cues.map((cue, position) =>
    cue.image ? { ...cue, text: parts[position].join('\n') } : { ...cue },
  );
}

// --- 붙이기 ---------------------------------------------------------------

ui.file.addEventListener('change', () => {
  const files = [...(ui.file.files ?? [])];
  // 값을 비워 둬야 같은 파일을 다시 골라도 change 가 난다.
  ui.file.value = '';
  if (files.length) openFiles(files);
});

ui.extract.addEventListener('click', extractSelected);
ui.selectAll.addEventListener('click', () => setAllTracks(true));
ui.selectNone.addEventListener('click', () => setAllTracks(false));
ui.resultAll.addEventListener('click', () => setAllResults(true));
ui.resultNone.addEventListener('click', () => setAllResults(false));
ui.downloadZip.addEventListener('click', downloadChosen);
ui.chapterText.addEventListener('click', () => downloadChapters('text'));
ui.chapterMeta.addEventListener('click', () => downloadChapters('meta'));

// 상단 띠의 표식. 식구의 그림첩에 있는 글리프를 그대로 쓴다.
ui.topMark.append(parts.tile('video').firstChild);

ui.chapterAll.addEventListener('click', () => setAllChapters(true));
ui.chapterNone.addEventListener('click', () => setAllChapters(false));

for (const [button, mode] of [[ui.modeExtract, 'extract'], [ui.modeEdit, 'edit']]) {
  button.addEventListener('click', () => setMode(mode));
}
// 탭 묶음의 약속: 좌우 화살표로 옮겨 다닌다.
ui.modes.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  setMode(state.mode === 'edit' ? 'extract' : 'edit');
  (state.mode === 'edit' ? ui.modeEdit : ui.modeExtract).focus();
});

ui.fixSave.addEventListener('click', () => {
  if (state.saving) state.stopWork = true;
  else saveFixes();
});
ui.fixReset.addEventListener('click', () => fixPanel.open(state.structure));
for (const input of [ui.cutAt, ui.cutEnd]) {
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') saveFixes(); });
}

ui.pickDir.addEventListener('click', async () => {
  try {
    const folder = await pickFolder();
    if (!folder) return;                 // 그냥 닫았다
    state.saveDir = folder;
    await rememberFolder(folder);
    renderSaveTo();
    say(`'${folder.name}' 폴더에 저장합니다.`);
  } catch (error) {
    say(`폴더를 고르지 못했습니다: ${error.message}`, true);
  }
});

ui.clearDir.addEventListener('click', async () => {
  state.saveDir = null;
  await forgetFolder();
  renderSaveTo();
  say('브라우저 기본 위치(다운로드 폴더)로 되돌렸습니다.');
});

// 화면(index.html)과 이 파일의 판이 다르면 둘 다 적는다 — 섞였다는 뜻이다.
if (ui.build) {
  const fromPage = ui.build.textContent.trim();
  if (fromPage !== BUILD) ui.build.textContent = `${fromPage} · 화면 ${BUILD}`;
}

// 지난번에 고른 폴더가 있으면 되살린다. 창을 닫았다 열어도 남는다.
loadFolder().then((folder) => {
  state.saveDir = folder;
  renderSaveTo();
});

for (const type of ['dragenter', 'dragover']) {
  ui.drop.addEventListener(type, (event) => {
    event.preventDefault();
    ui.drop.classList.add('over');
  });
}
for (const type of ['dragleave', 'drop']) {
  ui.drop.addEventListener(type, () => ui.drop.classList.remove('over'));
}
ui.drop.addEventListener('drop', (event) => {
  event.preventDefault();
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length && !state.busy) openFiles(files);
});

setBusy(false);
say('영상 파일을 고르면 자막 트랙을 보여 드립니다.');
