// 챕터를 글로 꺼낸다.
//
// 두 가지 꼴로 낸다. 쓰임이 다르기 때문이다.
//
//   · **그냥 글** — 사람이 읽으려는 것. 시각과 이름만 있으면 된다.
//   · **FFMETADATA** — ffmpeg 이 그대로 되먹일 수 있는 꼴. 챕터를 다른 파일로
//     옮기거나, 지웠다가 되살릴 때 쓴다.
//
// mkvmerge 의 '간단한 챕터'(CHAPTER01=…/CHAPTER01NAME=…) 꼴은 일부러 내지
// 않는다. 그 꼴은 **mkvmerge 가 읽을 때 이름을 자주 흘린다** — 실제로 그 꼴로
// 넣었더니 이름이 다 'Chapter 01' 로 들어갔다. 되먹일 수 없는 꼴을 '꺼내기'
// 라고 내놓는 것은 거짓말에 가깝다.

/** 00:01:30.500 — 시:분:초.밀리초. FFMETADATA 가 아니라 사람이 읽을 쪽. */
function stamp(ms) {
  const total = Math.max(0, Math.round(ms));
  const milliseconds = total % 1000;
  const seconds = Math.floor(total / 1000) % 60;
  const minutes = Math.floor(total / 60000) % 60;
  const hours = Math.floor(total / 3600000);
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(milliseconds, 3)}`;
}

/** 사람이 읽을 챕터 목록. */
export function chaptersAsText(chapters) {
  if (!chapters.length) return '';
  return chapters
    .map((chapter, index) => `${stamp(chapter.startMs)}\t${chapter.title || `${index + 1}번째 장`}`)
    .join('\n') + '\n';
}

/**
 * ffmpeg 이 읽는 꼴.
 *
 * `TIMEBASE=1/1000` 으로 못 박아 밀리초로 적는다. 끝 시각이 적혀 있지 않으면
 * **다음 장이 시작하는 자리** 를 끝으로 삼는다 — ffmpeg 은 END 가 없으면 그
 * 장을 건너뛰므로, 비워 두면 챕터가 사라진다.
 *
 * 되먹이는 법:
 *   ffmpeg -i 영상.mkv -i chapters.txt -map_metadata 1 -c copy 새영상.mkv
 */
export function chaptersAsFfmetadata(chapters, durationMs = null) {
  const lines = [';FFMETADATA1'];
  chapters.forEach((chapter, index) => {
    const next = chapters[index + 1];
    const end = chapter.endMs ?? next?.startMs ?? durationMs ?? chapter.startMs + 1000;
    lines.push(
      '',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${Math.round(chapter.startMs)}`,
      `END=${Math.round(end)}`,
      // 등호와 세미콜론·줄바꿈은 FFMETADATA 에서 뜻이 있어 역슬래시로 막아야 한다.
      `title=${escapeMeta(chapter.title || `${index + 1}번째 장`)}`,
    );
  });
  return lines.join('\n') + '\n';
}

/**
 * 고른 장만. `picked` 는 몇째 장인지의 모음.
 *
 * 끝 시각은 **고르기 전에** 채운다. 뒤엣장을 빼고 나서 채우면 앞 장이 빠진 장의
 * 자리까지 늘어난다.
 */
export function pickChapters(chapters, picked) {
  return chapters
    .map((chapter, index) => ({ ...chapter, endMs: chapter.endMs ?? chapters[index + 1]?.startMs ?? null,
      title: chapter.title || `${index + 1}번째 장` }))
    .filter((_, index) => picked.has(index));
}

function escapeMeta(text) {
  return text.replace(/([=;#\\\n])/g, '\\$1');
}
