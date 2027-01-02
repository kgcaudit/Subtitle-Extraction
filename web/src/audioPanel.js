// 「소리 받기」 를 누르면 그 줄 아래에 펼쳐지는 칸 — 음질과 크기를 고르고 받는다.
//
// 고르기 전에 **몇 MB 가 되고 몇 개로 나뉘는지** 를 먼저 보여 준다. 두 시간짜리를
// 5분 걸려 바꾼 다음에야 크기를 아는 것은 소용이 없다.

import { audioBlob, audioSupport, planAudio } from './audio.js';
import { canEncode, convertAudio, convertSupport } from './audioConvert.js';
import { PRESETS, encodingFor, estimate, partLabel, splitPlan, usableBytes } from './audioSplit.js';
import { humanSize, humanTime } from './parts.js';
import { zipBlobs } from './zip.js';

const DEFAULT_PRESET = 'speech';
const DEFAULT_LIMIT = '30';

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** 이 트랙에서 할 수 있는 일이 하나라도 있나. 없으면 까닭을 돌려준다. */
export function audioOffer(track) {
  const original = audioSupport(track);
  const convert = convertSupport(track);
  return original.ok || convert.ok ? { ok: true } : { ok: false, why: original.why };
}

export class AudioPanel {
  /**
   * @param context.save (blob, name) => 저장. 폴더를 골라 뒀으면 거기에 쓴다.
   * @param context.ready () => 사용자가 누른 직후에 폴더 허락을 받아 둔다.
   */
  constructor({ file, structure, track, name, save, ready, say }) {
    Object.assign(this, { file, structure, track, name, save, ready, say });
    this.id = `audio${track.id}`;
    this.seconds = (structure.durationMs || 0) / 1000;
    this.original = audioSupport(track);
    this.convert = convertSupport(track);
    this.stop = new AbortController();
    this.touched = false;
    this.build();
  }

  build() {
    this.choices = new Map();
    const list = make('div', { className: 'pick-list' });
    list.setAttribute('role', 'radiogroup');
    list.setAttribute('aria-label', '음질');
    for (const [id, preset] of Object.entries(PRESETS)) {
      const radio = make('input', { type: 'radio', name: this.id, value: id });
      const size = make('span', { className: 'pick-size' });
      const note = make('span', { className: 'pick-note', textContent: preset.note });
      const row = make('label', { className: 'pick' }, radio,
        make('span', { className: 'pick-main' }, make('strong', { textContent: preset.label }), note), size);
      radio.addEventListener('change', () => { this.touched = true; this.refresh(); });
      this.choices.set(id, { radio, size, note, row, why: null });
      list.append(row);
    }
    if (!this.original.ok) this.refuse('original', this.original.why);
    if (!this.convert.ok) for (const id of ['listen', 'speech', 'small']) this.refuse(id, this.convert.why);

    this.limit = make('select', {},
      make('option', { value: '30', textContent: '30MB 아래로 (기본)' }),
      make('option', { value: '25', textContent: '25MB 아래로' }),
      make('option', { value: '0', textContent: '나누지 않음' }),
      make('option', { value: 'own', textContent: '직접 적기' }));
    this.limit.value = DEFAULT_LIMIT;
    this.own = make('input', { type: 'text', inputMode: 'decimal', value: '50', hidden: true });
    this.own.setAttribute('aria-label', '파일 하나의 크기(MB)');
    this.limit.addEventListener('change', () => {
      this.own.hidden = this.limit.value !== 'own';
      if (!this.own.hidden) this.own.focus();
      this.refresh();
    });
    this.own.addEventListener('input', () => this.refresh());

    this.summary = make('p', { className: 'audio-summary' });
    this.summary.setAttribute('aria-live', 'polite');
    this.go = make('button', { type: 'button', className: 'primary' });
    this.go.addEventListener('click', () => (this.running ? this.running.abort() : this.run()));
    this.fill = make('div', { className: 'bar-fill' });
    this.bar = make('div', { className: 'bar', hidden: true }, this.fill);
    this.made = make('ul', { className: 'rows audio-made' });
    this.all = make('button', { type: 'button', hidden: true });
    this.all.addEventListener('click', () => this.saveAll());

    this.node = make('li', { className: 'audio-panel' }, list,
      make('label', { className: 'field' }, make('span', { textContent: '파일 하나의 크기' }), this.limit), this.own,
      this.summary, this.bar, this.go, this.made, this.all);

    this.choose([DEFAULT_PRESET, 'original', 'listen', 'small'].find((id) => !this.choices.get(id).why));
    this.refresh();
    this.measure();
  }

  refuse(id, why) {
    const choice = this.choices.get(id);
    choice.why = why;
    choice.radio.disabled = true;
    choice.row.classList.add('off');
    choice.note.textContent = why;
    choice.size.textContent = '';
  }

  choose(id) { if (id) this.choices.get(id).radio.checked = true; }

  get preset() { return [...this.choices].find(([, one]) => one.radio.checked)?.[0]; }

  /** 파일 하나의 크기(MB). 0 은 나누지 않음, NaN 은 잘못 적음. */
  get limitMB() {
    if (this.limit.value !== 'own') return Number(this.limit.value);
    const value = Number(this.own.value.trim().replace(',', '.'));
    return value >= 1 && value <= 4000 ? value : NaN;
  }

  /** 원본 크기는 파일을 훑어야 안다. 칸을 편 뒤에 재고, 그동안은 '재는 중' 이라고 적는다. */
  measure() {
    if (this.convert.ok && !this.choices.get('small').why) {
      canEncode(encodingFor('small', this.track.audio ?? {})).then((ok) => {
        if (!ok) { this.refuse('small', '이 브라우저는 Opus 로 만들지 못합니다'); this.leaveRefused(); }
      });
    }
    if (!this.original.ok) return;
    this.planning = planAudio(this.file, this.structure, this.track.id);
    this.planning.then((plan) => {
      this.plan = plan;
      // 원본이 이미 더 작으면 바꿔 봐야 음질만 잃는다.
      for (const id of ['listen', 'speech', 'small']) {
        if (this.choices.get(id).why || !this.seconds) continue;
        const { bytes } = estimate(encodingFor(id, this.track.audio ?? {}), this.seconds, Infinity);
        if (plan.bytes <= bytes * 1.05) this.refuse(id, '원본이 이미 이보다 작습니다');
      }
      this.leaveRefused();
      this.refresh();
    }, (error) => {
      this.refuse('original', error.message);
      this.leaveRefused();
      this.refresh();
    });
  }

  /** 고른 것이 못 하는 것으로 드러났으면 할 수 있는 것으로 옮긴다. */
  leaveRefused() {
    if (this.running || (this.preset && !this.choices.get(this.preset).why)) return;
    this.choose([...this.choices].find(([, one]) => !one.why)?.[0]);
    this.refresh();
  }

  guess(id) {
    const limit = this.limitMB;
    if (Number.isNaN(limit)) return null;
    const usable = usableBytes(limit);
    if (id === 'original') {
      return this.plan ? { bytes: this.plan.bytes, parts: Math.ceil(this.plan.bytes / usable) || 1 } : null;
    }
    return this.seconds ? estimate(encodingFor(id, this.track.audio ?? {}), this.seconds, usable) : null;
  }

  refresh() {
    if (this.running) return;
    for (const [id, choice] of this.choices) {
      if (choice.why) continue;
      const guess = this.guess(id);
      choice.size.textContent = guess
        ? `${id === 'original' ? '' : '약 '}${humanSize(guess.bytes)}${guess.parts > 1 ? ` · ${guess.parts}개` : ''}`
        : id === 'original' ? '재는 중…' : '';
    }
    const guess = this.preset && this.guess(this.preset);
    const bad = Number.isNaN(this.limitMB);
    this.summary.textContent = bad ? '크기는 1에서 4000 사이 숫자로 적어 주세요.'
      : !guess ? ''
        : guess.parts > 1 ? `${humanSize(guess.bytes)}쯤 되어 ${guess.parts}개 안팎으로 나눕니다.`
          : '파일 하나로 받습니다.';
    this.go.textContent = this.preset === 'original' ? '꺼내기' : '변환하기';
    this.go.disabled = bad || !this.preset;
  }

  async run() {
    const { preset } = this;
    const usable = usableBytes(this.limitMB);
    this.running = new AbortController();
    const { signal } = this.running;
    const stop = () => this.running?.abort();
    this.stop.signal.addEventListener('abort', stop);
    this.results = [];
    this.made.replaceChildren();
    this.all.hidden = true;
    this.lock(true);
    // 폴더 허락 창은 누른 직후에만 뜬다. 오래 걸리는 일보다 먼저 묻는다.
    await this.ready();
    const awake = await keepAwake();
    const began = Date.now();
    const show = (share) => {
      this.fill.style.width = `${Math.round(share * 100)}%`;
      const spent = (Date.now() - began) / 1000;
      const left = share > 0.03 && spent > 5 ? ` · ${roughly((spent / share) * (1 - share))} 남음` : '';
      this.summary.textContent = `${Math.min(99, Math.floor(share * 100))}%${left}`;
    };
    this.summary.textContent = '준비하는 중…';
    this.fill.style.width = '0%';
    try {
      if (preset === 'original') await this.extract(usable, show, signal);
      else await this.transcode(preset, usable, show, signal);
      this.showResults();
      this.summary.textContent = this.results.length > 1
        ? `${this.results.length}개로 나누었습니다. 모두 ${humanSize(this.results.reduce((sum, one) => sum + one.blob.size, 0))}.`
        : `다 됐습니다. ${humanSize(this.results[0].blob.size)}.`;
      // 하나뿐이면 바로 받는다. 여럿을 한꺼번에 받게 하면 폰에서는 막힌다.
      const folder = await this.save(this.results.map(({ blob, name }) => ({ blob, name })), { auto: true });
      if (folder) this.summary.textContent += ` '${folder}' 폴더에 저장했습니다.`;
    } catch (error) {
      if (error?.name === 'AbortError') {
        this.summary.textContent = '멈췄습니다.';
      } else {
        this.summary.textContent = `소리를 만들지 못했습니다: ${error?.message ?? error}`;
        this.summary.classList.add('failed');
      }
      // 먼저 된 것이 있으면 버리지 않는다.
      if (this.results.length) { this.showResults(); this.summary.textContent += ` 앞의 ${this.results.length}개는 받을 수 있습니다.`; }
    } finally {
      awake?.release?.().catch(() => {});
      this.stop.signal.removeEventListener('abort', stop);
      this.running = null;
      this.lock(false);
    }
  }

  lock(on) {
    for (const choice of this.choices.values()) choice.radio.disabled = on || Boolean(choice.why);
    this.limit.disabled = on;
    this.own.disabled = on;
    this.bar.hidden = !on;
    this.go.disabled = false;
    this.go.classList.toggle('primary', !on);
    if (on) { this.summary.classList.remove('failed'); this.go.textContent = '멈추기'; }
    else this.go.textContent = this.preset === 'original' ? '꺼내기' : '변환하기';
  }

  /** 원본 그대로. */
  async extract(usable, show, signal) {
    const plan = this.plan ?? await this.planning;
    const parts = await splitPlan(this.file, plan, usable);
    let before = 0;
    for (const part of parts) {
      const blob = await audioBlob(this.file, part, {
        onProgress: (done) => show((before + done) / plan.bytes),
        shouldStop: () => signal.aborted,
      });
      before += part.bytes;
      this.results.push({ blob, ext: plan.ext, from: part.from * this.seconds, to: part.to * this.seconds });
    }
  }

  async transcode(preset, usable, show, signal) {
    await convertAudio(this.file, this.track, {
      preset, usable, durationMs: this.structure.durationMs, signal, onProgress: show,
      onPart: ({ blob, from, to, encoding }) => {
        this.results.push({ blob, ext: encoding.ext, from, to, tag: `${Math.round(PRESETS[preset].bitrate / 1000)}k` });
      },
    });
  }

  /** 몇 개인지 알고 나서야 이름을 지을 수 있다(part1 인지 part01 인지). */
  showResults() {
    const total = this.results.length;
    this.results.forEach((one, index) => {
      one.name = [this.name, one.tag, total > 1 && partLabel(index, total), one.ext].filter(Boolean).join('.');
    });
    this.made.replaceChildren(...this.results.map((one) => {
      const button = make('button', { type: 'button', className: 'row-action', textContent: '받기' });
      button.addEventListener('click', () => this.save([{ blob: one.blob, name: one.name }]));
      const span = this.seconds ? `${humanTime(one.from * 1000)} – ${humanTime(one.to * 1000)} · ` : '';
      return make('li', { className: 'row' }, make('div', { className: 'row-main' },
        make('div', { className: 'row-title' }, make('span', { textContent: one.name })),
        make('div', { className: 'row-detail', textContent: span + humanSize(one.blob.size) })), button);
    }));
    this.all.hidden = total < 2;
    this.all.textContent = `${total}개 한 번에 받기 (zip)`;
  }

  async saveAll() {
    this.all.disabled = true;
    try {
      await this.ready();
      const files = this.results.map(({ blob, name }) => ({ blob, name }));
      if (!(await this.save(files, { auto: true, folderOnly: true }))) {
        await this.save([{ blob: await zipBlobs(files), name: `${this.name}.${this.results[0].tag ?? this.results[0].ext}.zip` }]);
      }
    } catch (error) {
      this.say(`묶지 못했습니다: ${error.message}`, true);
    } finally {
      this.all.disabled = false;
    }
  }

  /** 다른 파일을 열면 하던 일을 멈춘다. */
  dispose() { this.stop.abort(); }
}

/** 화면이 꺼지면 폰이 변환을 멈춘다. 하는 동안만 켜 둔다. 못 하는 브라우저면 그냥 간다. */
async function keepAwake() {
  try { return await navigator.wakeLock?.request('screen'); } catch { return null; }
}

function roughly(seconds) {
  return seconds < 60 ? `${Math.max(1, Math.ceil(seconds / 10) * 10)}초쯤` : `${Math.ceil(seconds / 60)}분쯤`;
}
