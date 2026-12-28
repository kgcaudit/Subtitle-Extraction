// 「편집」 자리 — 길이·트랙·적힌 것·챕터를 한자리에서 고친다.
//
// 기능마다 단추와 저장을 따로 두지 않는다. 큰 영상을 고칠 때마다 새로 써야 하면
// 셋만 고쳐도 세 번을 기다려야 한다. 여기서는 **고칠 것을 다 적어 두고 저장은 한
// 번** 한다. 무엇이 바뀌는지는 아래 막대에 말로 적어 준다.
//
// 이 파일은 화면만 안다. 실제로 고치는 일은 fix.js 가 한다.

import { tile, tileKind, trackDetails } from './parts.js';
import { languageName } from './label.js';
import { LANGUAGE_CHOICES } from './mkvMeta.js';
import { formatTime, parseTime } from './mkvCut.js';

const TIME_HELP = "'1:30' 이나 '90' 처럼 적어 주세요.";

const KIND_NAMES = { video: '영상', audio: '소리', subtitle: '자막' };

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** 이름표 달린 입력 한 칸. */
const field = (label, input) => make('label', { className: 'field' }, make('span', { textContent: label }), input);

const textInput = (props) => make('input', { type: 'text', autocomplete: 'off', ...props });

/** 0:01.500 → 0:01.5, 0:10.000 → 0:10. 소수 셋째 자리까지 늘 있으므로 뒤의 0 은 소수의 0 이다. */
const clock = (ms) => formatTime(Math.round(ms)).replace(/0+$/, '').replace(/\.$/, '');

/** 시각 칸을 읽는다. 비었으면 null, 못 읽으면 까닭을 던진다. */
function readTime(input, what) {
  if (!input.value.trim()) return null;
  const ms = parseTime(input.value);
  if (ms === null) {
    const error = new Error(`${what}을(를) 읽을 수 없습니다. ${TIME_HELP}`);
    error.input = input;
    throw error;
  }
  return ms;
}

/**
 * 고치기 칸 하나. `ui` 는 index.html 의 자리들, `onChange` 는 무언가 바뀔 때마다.
 */
export class FixPanel {
  constructor(ui, onChange) {
    this.ui = ui;
    this.onChange = onChange;
    this.structure = null;
    this.rows = [];
    this.chapters = [];
    for (const input of [ui.cutAt, ui.cutEnd, ui.fixTitle]) {
      input.addEventListener('input', () => this.changed());
    }
    ui.chapterAdd.addEventListener('click', () => this.addChapter());
    ui.fixChapterAll.addEventListener('click', () => this.keepAllChapters(true));
    ui.fixChapterNone.addEventListener('click', () => this.keepAllChapters(false));
  }

  /** 새 파일. 못 고치는 것이면 null. */
  open(structure) {
    this.structure = structure;
    const { ui } = this;
    ui.fixSection.hidden = !structure;
    if (!structure) return;

    const isMkv = structure.container === 'mkv';
    ui.cutAt.value = '';
    ui.cutEnd.value = '';
    ui.cutEnd.placeholder = structure.durationMs ? clock(structure.durationMs) : '끝까지';
    ui.cutKeyframe.hidden = !isMkv;

    ui.fixTitle.value = structure.title ?? '';
    ui.fixTitleField.hidden = !isMkv;
    ui.fixMkvOnly.hidden = isMkv;

    this.rows = structure.tracks.map((track) => this.trackRow(track, isMkv));
    ui.fixTracks.replaceChildren(...this.trackGroups());

    ui.fixChapterPart.hidden = !isMkv;
    const locked = structure.chapters.locked;
    ui.chapterLocked.hidden = !locked;
    ui.chapterLocked.textContent = locked ? `${locked}.` : '';
    ui.chapterEdit.hidden = Boolean(locked);
    for (const node of [ui.fixChapterCount, ui.fixChapterAll, ui.fixChapterNone]) node.hidden = Boolean(locked) || !structure.chapters.length;
    this.chapters = structure.chapters.map((chapter) => ({ ...chapter, keep: true }));
    this.drawChapters();
    this.changed();
  }

  /**
   * 트랙을 종류별로 묶는다. 자막이 스물 몇 개씩 되는 영화에서 한국어만 남기려면
   * 하나씩 끌 수가 없다 — 그 종류를 다 풀고 남길 것만 켠다.
   */
  trackGroups() {
    const groups = new Map();
    for (const row of this.rows) {
      const kind = KIND_NAMES[row.track.kind] ?? '그 밖';
      groups.set(kind, [...(groups.get(kind) ?? []), row]);
    }
    this.groups = [];
    return [...groups].map(([kind, rows]) => {
      const count = make('span', { className: 'count' });
      const all = make('button', { type: 'button', textContent: '전체 선택' });
      const none = make('button', { type: 'button', textContent: '전체 해제' });
      const keepAll = (on) => {
        for (const row of rows) { row.keep.checked = on; row.show(); }
        this.changed();
      };
      all.addEventListener('click', () => keepAll(true));
      none.addEventListener('click', () => keepAll(false));
      this.groups.push({ rows, count, all, none });
      const head = make('div', { className: 'head-row' }, make('h3', { textContent: kind }));
      // 하나뿐이면 '전체' 가 뜻이 없다.
      if (rows.length > 1) head.append(count, all, none);
      return make('div', { className: 'fix-group' }, head,
        make('ul', { className: 'rows' }, ...rows.map((row) => row.node)));
    });
  }

  /** 트랙 한 줄: 남길지 말지, 그리고 (MKV 면) 펼쳐서 이름·언어·표시. */
  trackRow(track, isMkv) {
    const keep = make('input', { type: 'checkbox', checked: true });
    keep.setAttribute('aria-label', '남기기');
    const row = { track, keep, name: null, language: null, flags: {} };

    const kindName = KIND_NAMES[track.kind] ?? track.kindLabel;
    const title = track.name || kindName;
    const detail = [track.name ? kindName : '', languageName(track.language), trackDetails(track)]
      .filter(Boolean).join(' · ');
    const head = make('label', { className: 'fix-head' },
      keep, tile(tileKind(track)),
      make('span', { className: 'row-main' },
        make('span', { className: 'row-title' }, title, ' ',
          make('span', { className: 'badge gone-mark', textContent: '뺌' })),
        make('span', { className: 'row-detail', textContent: detail })));
    row.node = make('li', { className: 'fix-track' }, head);
    row.node.dataset.track = track.id;

    if (isMkv) {
      row.name = textInput({ value: track.name ?? '', placeholder: '이름 없음' });
      row.language = make('select');
      row.language.append(make('option', { value: '', textContent: `지금 그대로 — ${languageName(track.language)}` }));
      for (const code of [...LANGUAGE_CHOICES, 'und']) {
        row.language.append(make('option', { value: code, textContent: languageName(code) }));
      }
      const flag = (key, label) => {
        const box = make('input', { type: 'checkbox', checked: Boolean(track[key]) });
        box.addEventListener('change', () => this.changed());
        row.flags[key] = box;
        return make('label', { className: 'fix-flag' }, box, make('span', { textContent: label }));
      };
      row.name.addEventListener('input', () => this.changed());
      row.language.addEventListener('change', () => this.changed());
      row.more = make('details', { className: 'fix-more' },
        make('summary', { textContent: '이름 · 언어 · 표시' }),
        make('div', { className: 'fix-more-body' },
          field('이름', row.name), field('언어', row.language),
          make('div', { className: 'fix-flags' },
            flag('default', '기본으로 재생'), flag('forced', '강제 자막 표시'))));
      if (track.kind !== 'subtitle') row.flags.forced.parentElement.hidden = true;
      row.node.append(row.more);
    }

    row.show = () => {
      row.node.classList.toggle('gone', !keep.checked);
      if (row.more) row.more.hidden = !keep.checked;
    };
    keep.addEventListener('change', () => { row.show(); this.changed(); });
    return row;
  }

  drawChapters() {
    this.ui.fixChapters.replaceChildren(...this.chapters.map((chapter) => {
      const at = textInput({ value: clock(chapter.startMs), inputMode: 'text' });
      at.className = 'time';
      at.setAttribute('aria-label', '챕터 시작 시각');
      const title = textInput({ value: chapter.title, placeholder: '챕터 이름' });
      title.setAttribute('aria-label', '챕터 이름');
      const keep = make('input', { type: 'checkbox', checked: chapter.keep });
      keep.setAttribute('aria-label', '남기기');

      chapter.input = at;
      chapter.touched = false;
      // 손대지 않은 시각은 원본 값을 그대로 쓴다. 화면 글자를 되읽으면 밀리초
      // 아래가 깎여, 이름만 고쳐도 시각이 바뀐다.
      at.addEventListener('input', () => { chapter.touched = true; this.changed(); });
      title.addEventListener('input', () => { chapter.title = title.value; this.changed(); });
      const node = make('li', { className: 'fix-chapter' }, keep, at, title);
      const show = () => {
        node.classList.toggle('gone', !keep.checked);
        at.disabled = !keep.checked;
        title.disabled = !keep.checked;
      };
      keep.addEventListener('change', () => { chapter.keep = keep.checked; show(); this.changed(); });
      show();
      return node;
    }));
  }

  keepAllChapters(on) {
    this.settleChapterTimes();
    for (const chapter of this.chapters) chapter.keep = on;
    this.drawChapters();
    this.changed();
  }

  /** 목록을 다시 그리기 전에, 적다 만 시각을 값으로 옮긴다. */
  settleChapterTimes() {
    for (const chapter of this.chapters) {
      if (!chapter.touched) continue;
      chapter.startMs = parseTime(chapter.input.value) ?? chapter.startMs;
    }
  }

  addChapter() {
    this.settleChapterTimes();
    const last = this.chapters.at(-1);
    // 맨 앞이면 0초, 아니면 마지막 장과 영상 끝의 가운데. 어차피 고쳐 적을 값이다.
    const end = this.structure.durationMs ?? 0;
    const startMs = last ? Math.round(Math.max(last.startMs + 1000, (last.startMs + end) / 2) / 1000) * 1000 : 0;
    this.chapters.push({ startMs, title: '', language: last?.language, keep: true, added: true });
    this.drawChapters();
    this.ui.fixChapters.lastElementChild.querySelectorAll('input')[2].focus();
    this.changed();
  }

  /**
   * 적힌 것을 고침 목록으로. 바뀐 것만 담는다.
   *
   * `summary` 는 사람에게 보여 줄 말. 잘못 적은 칸이 있으면 던진다.
   */
  read() {
    const { ui, structure } = this;
    const changes = { drop: [] };
    const summary = [];
    if (!structure) return { changes, summary };

    const from = readTime(ui.cutAt, '시작할 곳');
    const until = readTime(ui.cutEnd, '끝낼 곳');
    if (from !== null && until !== null && from >= until) {
      throw Object.assign(new Error('시작할 곳이 끝낼 곳보다 뒤입니다.'), { input: ui.cutEnd });
    }
    if (from) { changes.fromMs = from; summary.push(`앞 ${clock(from)} 버리기`); }
    if (until !== null) { changes.untilMs = until; summary.push(`${clock(until)} 에서 끝내기`); }

    const title = ui.fixTitle.value.trim();
    if (structure.container === 'mkv' && title !== (structure.title ?? '').trim()) {
      changes.title = title;
      summary.push(title ? '제목 고치기' : '제목 지우기');
    }

    const dropped = {};
    const tracks = new Map();
    for (const row of this.rows) {
      const { track } = row;
      if (!row.keep.checked) {
        changes.drop.push(track.id);
        const kind = KIND_NAMES[track.kind] ?? '그 밖';
        dropped[kind] = (dropped[kind] ?? 0) + 1;
        continue;
      }
      if (!row.name) continue;
      const change = {};
      if (row.name.value.trim() !== (track.name ?? '').trim()) change.name = row.name.value.trim();
      if (row.language.value) change.language = row.language.value;
      for (const [key, box] of Object.entries(row.flags)) {
        if (box.checked !== Boolean(track[key])) change[key] = box.checked;
      }
      if (Object.keys(change).length) tracks.set(track.id, change);
    }
    if (changes.drop.length && changes.drop.length === this.rows.length) {
      throw new Error('트랙을 모두 뺄 수는 없습니다. 하나는 남겨 주세요.');
    }
    for (const [kind, count] of Object.entries(dropped)) summary.push(`${kind} ${count}개 빼기`);
    if (tracks.size) { changes.tracks = tracks; summary.push(`트랙 ${tracks.size}개 정보 고치기`); }

    if (structure.container === 'mkv' && !structure.chapters.locked) {
      const kept = this.chapters.filter((chapter) => chapter.keep);
      const next = kept.map((chapter) => {
        const startMs = chapter.touched ? readTime(chapter.input, '챕터 시각') : chapter.startMs;
        if (startMs === null) {
          throw Object.assign(new Error(`챕터 시각이 비어 있습니다. ${TIME_HELP}`), { input: chapter.input });
        }
        return {
          startMs, title: chapter.title.trim(), language: chapter.language,
          hidden: chapter.hidden, uidBytes: chapter.uidBytes,
        };
      });
      const key = (list) => JSON.stringify(list.map((one) => [one.startMs, one.title.trim()]));
      if (key(next) !== key(structure.chapters)) {
        changes.chapters = next;
        // 빼기만 했으면 몇 개를 뺐는지, 다른 것도 바꿨으면 그것도 적는다.
        const had = structure.chapters.length;
        const gone = had - kept.filter((one) => !one.added).length;
        const stayed = structure.chapters.filter((_, index) => this.chapters[index].keep);
        if (gone) summary.push(gone === had ? '챕터 모두 빼기' : `챕터 ${gone}개 빼기`);
        if (key(next) !== key(stayed)) summary.push(had ? '챕터 고치기' : '챕터 넣기');
      }
    }
    return { changes, summary };
  }

  /** 묶음마다 몇 개가 남는지 적고, 할 것이 없는 단추는 끈다. */
  showCounts() {
    const { ui } = this;
    const tally = (count, all, none, total, kept) => {
      count.textContent = `${total}개 중 ${kept}개 남김`;
      all.disabled = kept === total;
      none.disabled = kept === 0;
    };
    for (const { rows, count, all, none } of this.groups ?? []) {
      tally(count, all, none, rows.length, rows.filter((row) => row.keep.checked).length);
    }
    const chapters = this.chapters;
    if (!this.structure?.chapters.locked) {
      for (const node of [ui.fixChapterCount, ui.fixChapterAll, ui.fixChapterNone]) node.hidden = !chapters.length;
    }
    tally(ui.fixChapterCount, ui.fixChapterAll, ui.fixChapterNone,
      chapters.length, chapters.filter((one) => one.keep).length);
  }

  changed() {
    const { ui, structure } = this;
    this.showCounts();
    let result;
    try {
      result = this.read();
    } catch (error) {
      result = { error, summary: [] };
    }
    if (structure) {
      const { fromMs = 0, untilMs = structure.durationMs } = result.changes ?? {};
      const left = Math.min(untilMs ?? 0, structure.durationMs ?? 0) - fromMs;
      const cutting = result.changes && (result.changes.fromMs || result.changes.untilMs !== undefined);
      ui.cutLeft.textContent = cutting && left > 0 ? `남는 길이 ${clock(left)}` : '';
    }
    this.onChange(result);
  }

  setBusy(busy) {
    for (const control of this.ui.fixSection.querySelectorAll('input, select, button:not(#fixSave)')) {
      control.disabled = busy;
    }
    if (busy || !this.structure) return;
    // 뺀 챕터의 칸과, 할 것이 없는 '전체' 단추는 다시 꺼 둔다.
    for (const input of this.ui.fixChapters.querySelectorAll('.gone input[type="text"]')) input.disabled = true;
    this.showCounts();
  }
}
