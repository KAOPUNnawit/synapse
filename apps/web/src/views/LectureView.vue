<script setup lang="ts">
import { describeChoice } from '@knowsis/ai/catalog';
import type { Flag } from '@knowsis/core';
import {
  FETCH_ON_THIS_COMPUTER,
  type LectureJob,
  type Segment,
  checkLectureLink,
  fileLectureJob,
  handoutTerms,
  lectureDescription,
  newLectureJob,
  notesHtml,
  notesMarkdown,
  reviewLectureFlag,
  runLecture,
  stamp,
  toVtt,
  youtubeId,
} from '@knowsis/pipelines';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { gateway, roles } from '../ai.ts';
import { download, printDocument } from '../files.ts';
import { detectCompanion, local, transcribeFile, transcribeLink } from '../companion.ts';
import { listJobs, listLectures, opened, saveLecture } from '../jobs.ts';
import { type VideoPlayer, filePlayer, youtubePlayer } from '../youtube-player.ts';

const route = useRoute();
const link = ref('');
const job = ref<LectureJob>();
const starting = ref(false);
const checked = ref<{ videoId: string; url: string; title?: string; channel?: string }>();
const error = ref<string>();
const busy = ref<string>();
const progress = ref(0);
const tab = ref<'transcript' | 'summary' | 'glossary' | 'quiz' | 'flags'>('transcript');
const showDescription = ref(false);
const quizAt = ref(0);
const picked = ref<Record<string, string>>({});
const playerEl = ref<HTMLElement>();
const localFile = ref<File>();
const browser = ref('');
const handouts = ref<Array<{ id: string; title: string; terms: string[] }>>([]);
const handoutId = ref('');
let player: VideoPlayer | undefined;

const lecture = computed(() => job.value?.lecture);
const flags = computed(() => lecture.value?.flags ?? []);
const reviewOf = (f: Flag) => job.value?.reviews.find((r) => r.flagId === f.id);
const flagAt = (start: number) => flags.value.find((f) => f.locator?.kind === 'time' && f.locator.start === start);
const description = computed(() => (job.value ? lectureDescription(job.value) : ''));
const question = computed(() => lecture.value?.quiz[quizAt.value]);
const t = (sec: number) => stamp(Math.floor(sec));
const canFetch = computed(() => !!local.capabilities?.cookieBrowsers);
const browserName = (name: string) => name[0]!.toUpperCase() + name.slice(1);

onMounted(async () => {
  void detectCompanion();
  handouts.value = (await listJobs())
    .map((j) => ({ id: j.id, title: j.plan?.lecture?.title ?? j.title, terms: handoutTerms(j) }))
    .filter((h) => h.terms.length);
  job.value = opened(await listLectures(), route.query.job);
  if (job.value?.videoId) await mountPlayer(job.value.videoId);
});

function attachFile(file: File | undefined) {
  if (!file || !playerEl.value) return;
  player?.destroy();
  const host = document.createElement('div');
  playerEl.value.replaceChildren(host);
  player = filePlayer(host, URL.createObjectURL(file));
}

function pickFile(event: Event) {
  localFile.value = (event.target as HTMLInputElement).files?.[0];
  checked.value = undefined;
  job.value = undefined;
  starting.value = false;
  nextTick(() => attachFile(localFile.value));
}

/** Knowsis Local: the Companion transcribes the file on this computer, then the writer analyses it as usual. */
async function startFile() {
  const file = localFile.value;
  if (!file) return;
  error.value = undefined;
  try {
    busy.value = 'Sending the file to the Companion…';
    const segments = await transcribeFile(file, (fraction, message) => {
      busy.value = `Transcribing on this computer: ${message}`;
      progress.value = fraction * 0.8;
    });
    const durationSec = player?.duration() || Math.max(1, ...segments.map((s) => s.end));
    localFile.value = undefined;
    await analyseHere({ name: file.name }, durationSec, segments);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    busy.value = undefined;
  }
}

/** Knowsis Local: the Companion fetches the link (Drive, MDCU E-Learning, HLS, a file, a YouTube video you can watch signed in) and transcribes it. */
async function startLink() {
  error.value = undefined;
  checked.value = undefined;
  try {
    busy.value = 'Asking the Companion to fetch the link…';
    const got = await transcribeLink(link.value.trim(), browser.value || undefined, (fraction, message) => {
      busy.value = message;
      progress.value = fraction * 0.8;
    });
    const title = got.title ?? 'Lecture';
    await analyseHere({ name: title, title }, got.durationSec ?? Math.max(1, ...got.segments.map((s) => s.end)), got.segments);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    busy.value = undefined;
  }
}

async function analyseHere(named: { name: string; title?: string }, durationSec: number, segments: Segment[]) {
  starting.value = false;
  job.value = fileLectureJob({ id: `l-${Date.now().toString(36)}`, ...named, durationSec, segments, backend: local.capabilities?.auto ?? 'local Whisper' });
  await saveLecture(job.value);
  await run();
}

async function printNotes() {
  if (!lecture.value) return;
  error.value = undefined;
  try {
    await printDocument(notesHtml(lecture.value));
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}
onBeforeUnmount(() => player?.destroy());

async function mountPlayer(videoId: string) {
  player?.destroy();
  await nextTick();
  if (!playerEl.value) return;
  const host = document.createElement('div');
  playerEl.value.replaceChildren(host);
  player = await youtubePlayer(host, videoId);
}

function seek(sec: number) {
  player?.seek(sec);
  playerEl.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function check() {
  error.value = undefined;
  checked.value = undefined;
  if (canFetch.value && !youtubeId(link.value)) {
    error.value = FETCH_ON_THIS_COMPUTER;
    return;
  }
  const result = await checkLectureLink(link.value);
  if (!result.ok) {
    error.value = result.message;
    return;
  }
  checked.value = result;
  job.value = undefined;
  starting.value = false;
  await mountPlayer(result.videoId);
}

async function start() {
  if (!checked.value || !player) return;
  const durationSec = player.duration();
  if (!durationSec) {
    error.value = 'The player has not read the video’s length yet. Wait a moment and press Start again.';
    return;
  }
  const handout = handouts.value.find((h) => h.id === handoutId.value);
  job.value = newLectureJob({
    id: `l-${Date.now().toString(36)}`,
    url: checked.value.url,
    videoId: checked.value.videoId,
    title: checked.value.title ?? 'Lecture',
    ...(checked.value.channel ? { channel: checked.value.channel } : {}),
    durationSec,
    ...(handout ? { handout } : {}),
  });
  checked.value = undefined;
  await saveLecture(job.value);
  await run();
}

async function run() {
  if (!job.value) return;
  error.value = undefined;
  try {
    job.value = await runLecture(job.value, {
      gateway: await gateway(),
      save: async (j) => {
        job.value = j;
        await saveLecture(j);
      },
      progress: (text, fraction) => {
        busy.value = text;
        progress.value = fraction;
      },
    });
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = undefined;
  }
}

async function decide(flag: Flag, decision: 'approve' | 'reject') {
  if (!job.value) return;
  const reviewer = localStorage.getItem('synapse.reviewer') || 'Tutor';
  job.value = reviewLectureFlag(job.value, { flagId: flag.id, decision, reviewer, at: new Date().toISOString() });
  await saveLecture(job.value);
}

function answer(option: number) {
  const q = question.value;
  if (!q) return;
  picked.value = { ...picked.value, [q.item.id]: 'ABCDE'[option]! };
}

async function copyDescription() {
  try {
    await navigator.clipboard.writeText(description.value);
  } catch {
    document.querySelector<HTMLTextAreaElement>('#yt-text')?.select();
  }
}

const KIND: Record<string, string> = {
  factual_error: 'Factual error',
  misspoken: 'Misspoken',
  unclear: 'Unclear',
  oversimplified: 'Oversimplified',
  inconsistent: 'Inconsistent',
  possible_asr_error: 'Check the audio',
};
const resumable = computed(() => job.value && !job.value.done.includes('analyze') && !busy.value);
</script>

<template>
  <header class="head">
    <div>
      <p class="crumbs"><span>Lecture</span><template v-if="job"><span>/</span><span>{{ job.channel ?? (job.source === 'file' ? 'Companion' : 'YouTube') }}</span></template></p>
      <h1>{{ lecture?.source.title ?? job?.title ?? 'Lecture' }}</h1>
      <p class="lede">
        <template v-if="job">
          <template v-if="job.source === 'file'">{{ job.url }} · {{ t(job.durationSec) }} · transcribed on this computer by the Companion</template>
          <template v-else>
            {{ job.channel ? `${job.channel} on YouTube` : 'YouTube' }} · {{ t(job.durationSec) }} · Thai with English terms ·
            transcribed by {{ describeChoice(roles.transcriber) }}<template v-if="job.handout">
              · {{ job.handout.terms.length }} key terms from “{{ job.handout.title }}” as spelling hints</template>
          </template>
        </template>
        <template v-else>Paste a public YouTube lecture to get a transcript, chapters, a summary, a quiz that jumps to its moment and flagged errors.</template>
      </p>
    </div>
    <div v-if="job" class="actions">
      <template v-if="lecture">
        <button class="btn" type="button" @click="download(`${job!.videoId ?? job!.id}.vtt`, toVtt(lecture.segments), 'text/vtt')">Download captions</button>
        <button class="btn" type="button" :aria-pressed="showDescription" @click="showDescription = !showDescription">YouTube description</button>
        <button class="btn" type="button" @click="download(`${job!.videoId ?? job!.id}.lecture.json`, JSON.stringify(lecture, null, 2), 'application/json')">Lecture Format</button>
        <button class="btn" type="button" @click="download(`${job!.videoId ?? job!.id}.notes.md`, notesMarkdown(lecture), 'text/markdown')">Download notes (Markdown)</button>
        <button class="btn" type="button" @click="printNotes">Print notes to PDF</button>
      </template>
      <button v-if="!starting" class="btn" type="button" :disabled="!!busy" @click="starting = true">New lecture</button>
    </div>
  </header>

  <form v-if="!job || starting || checked || localFile" class="sheet pad start" @submit.prevent="check">
    <label class="field">
      <span>{{ canFetch ? 'YouTube link, or any lecture link' : 'YouTube link' }}</span>
      <input v-model="link" class="select" type="url" inputmode="url" placeholder="https://www.youtube.com/watch?v=…" required />
    </label>
    <label v-if="handouts.length" class="field">
      <span>Handout, for spelling hints (optional)</span>
      <select v-model="handoutId" class="select">
        <option value="">None</option>
        <option v-for="h in handouts" :key="h.id" :value="h.id">{{ h.title }} · {{ h.terms.length }} key terms</option>
      </select>
      <span class="muted small">For a YouTube lecture, its key terms go to the transcriber, so English terms are spelled as the handout spells them. A lecture the Companion transcribes does not use them.</span>
    </label>
    <div class="actions">
      <button class="btn" type="submit">Check link</button>
      <button v-if="checked" class="btn btn-primary" type="button" @click="start">Start: transcribe and analyse</button>
      <button v-if="job" class="btn btn-quiet" type="button" @click="starting = false">Cancel</button>
    </div>
    <p v-if="checked" class="muted small">{{ checked.title }}{{ checked.channel ? ` · ${checked.channel}` : '' }}</p>
    <div v-if="canFetch" class="field local">
      <span>Or let the Companion fetch the link above on this computer (Knowsis Local)</span>
      <span class="muted small">It reads Google Drive, MDCU E-Learning, an HLS stream, a video file link, or a YouTube video you can watch while signed in.</span>
      <label class="field">
        <span>Sign-in to use</span>
        <select v-model="browser" class="select">
          <option value="">None: the link is public</option>
          <option v-for="b in local.capabilities?.cookieBrowsers" :key="b" :value="b">Use my {{ browserName(b) }} sign-in</option>
        </select>
        <span class="muted small">For a video that plays only while you are signed in. The Companion reads that browser’s sign-in on this computer and never sends it anywhere else.</span>
      </label>
      <button class="btn btn-primary" type="button" :disabled="!link.trim() || !!busy" @click="startLink">Start: fetch and transcribe on this computer</button>
    </div>
    <div v-if="local.version" class="field local">
      <span>Or a lecture file, transcribed on this computer (Knowsis Local)</span>
      <input type="file" accept="video/*,audio/*" aria-label="Lecture file" @change="pickFile" />
      <span class="muted small">The Companion {{ local.version }} runs Whisper with {{ local.capabilities?.auto ?? 'the best backend it finds' }}; the file never leaves this computer.</span>
      <button v-if="localFile" class="btn btn-primary" type="button" @click="startFile">Start: transcribe on this computer</button>
    </div>
  </form>
  <p v-if="job?.source === 'file' && !busy" class="muted small">
    To play the recording beside the transcript, choose the file again:
    <input type="file" accept="video/*,audio/*" aria-label="Play the lecture file" @change="attachFile(($event.target as HTMLInputElement).files?.[0])" />
  </p>

  <p v-if="error" class="inset err" role="alert">{{ error }}</p>
  <section v-if="busy" class="sheet pad stack" aria-live="polite">
    <h2>{{ busy }}</h2>
    <div class="bar"><i :style="{ width: `${Math.round(progress * 100)}%` }"></i></div>
  </section>
  <div v-if="resumable" class="actions"><button class="btn btn-primary" type="button" @click="run">Continue</button></div>

  <div class="cols">
    <div class="col-wide">
      <div class="stack">
        <div ref="playerEl" class="video-frame" :hidden="!job && !checked && !localFile"></div>
        <div v-if="lecture" class="timeline" role="img" :aria-label="`${flags.length} flagged moments`">
          <span class="track"></span>
          <span v-for="f in flags" :key="f.id" class="mark" :style="{ left: `${((f.locator as { start: number }).start / lecture.source.durationSec) * 100}%` }"></span>
        </div>
        <p v-if="lecture && flags.length" class="muted small">Amber marks are the {{ flags.length }} flagged moments; each waits for the tutor’s decision.</p>
      </div>

      <section v-if="lecture" class="sheet pad stack" aria-labelledby="ch-h">
        <h2 id="ch-h">Chapters</h2>
        <ul class="chapters">
          <li v-for="c in lecture.chapters" :key="c.start">
            <button class="ts num link" type="button" @click="seek(c.start)">{{ t(c.start) }}</button><span>{{ c.title }}</span>
          </li>
        </ul>
      </section>

      <section v-if="question" class="sheet pad stack" aria-labelledby="quiz-h">
        <div class="section-h"><h2 id="quiz-h">Quiz</h2><span class="mono muted num">Question {{ quizAt + 1 }} of {{ lecture!.quiz.length }}</span></div>
        <p class="q">{{ question.item.stem }}</p>
        <div class="opts">
          <button
            v-for="(o, i) in question.item.options"
            :key="o"
            class="opt"
            type="button"
            :class="{ right: picked[question.item.id] && 'ABCDE'[i] === question.item.answer, wrong: picked[question.item.id] === 'ABCDE'[i] && 'ABCDE'[i] !== question.item.answer }"
            @click="answer(i)"
          >
            <span class="l">{{ 'ABCDE'[i] }}</span><span>{{ o }}</span>
          </button>
        </div>
        <p v-if="picked[question.item.id]" class="small">{{ question.item.explanation }}</p>
        <p class="muted small">
          Taught at <button class="link mono" type="button" @click="seek(question.anchor.start)">{{ t(question.anchor.start) }}</button>. The answer jumps the video to that moment.
        </p>
        <div class="actions">
          <button class="btn" type="button" :disabled="quizAt === 0" @click="quizAt--">Previous</button>
          <button class="btn" type="button" :disabled="quizAt >= lecture!.quiz.length - 1" @click="quizAt++">Next question</button>
        </div>
      </section>

      <section v-if="showDescription && lecture" class="sheet pad stack" aria-labelledby="yt-h">
        <div class="section-h"><h2 id="yt-h">YouTube description</h2><span class="muted">Starts at 0:00, no &lt; or &gt;, under 5,000 characters</span></div>
        <textarea id="yt-text" class="select yt" readonly :value="description" rows="12"></textarea>
        <div class="actions"><button class="btn" type="button" @click="copyDescription">Copy</button></div>
      </section>
    </div>

    <section v-if="lecture" class="sheet tx-panel" aria-labelledby="tx-h">
      <h2 id="tx-h" class="pad tx-h">Transcript</h2>
      <div class="tabs tx-tabs" role="group" aria-label="Lecture panels">
        <button type="button" :aria-pressed="tab === 'transcript'" @click="tab = 'transcript'">Transcript</button>
        <button type="button" :aria-pressed="tab === 'summary'" @click="tab = 'summary'">Summary</button>
        <button v-if="lecture.glossary" type="button" :aria-pressed="tab === 'glossary'" @click="tab = 'glossary'">Glossary {{ lecture.glossary.length }}</button>
        <button type="button" :aria-pressed="tab === 'quiz'" @click="tab = 'quiz'">Quiz</button>
        <button type="button" :aria-pressed="tab === 'flags'" @click="tab = 'flags'">Flags {{ flags.length }}</button>
      </div>
      <div v-if="tab === 'transcript'" class="tx">
        <div v-for="s in lecture.segments" :key="s.start" class="tx-line" :class="{ flagged: flagAt(s.start) }">
          <button class="ts num link" type="button" :aria-label="`Play from ${t(s.start)}`" @click="seek(s.start)">{{ t(s.start) }}</button>
          <span lang="th" class="said" @click="seek(s.start)">{{ s.text }}</span>
          <div v-if="flagAt(s.start)" class="fix">
            <span class="top"><span class="v v-warn">{{ KIND[flagAt(s.start)!.kind] ?? flagAt(s.start)!.kind }}</span><span class="sev">{{ flagAt(s.start)!.severity }}</span></span>
            <p lang="th">{{ flagAt(s.start)!.suggestion }}</p>
            <div v-if="!reviewOf(flagAt(s.start)!)" class="actions">
              <button class="btn btn-primary" type="button" @click="decide(flagAt(s.start)!, 'approve')">Approve and pin</button>
              <button class="btn" type="button" @click="decide(flagAt(s.start)!, 'reject')">Dismiss</button>
            </div>
            <span v-else class="v v-ok">{{ reviewOf(flagAt(s.start)!)!.decision === 'reject' ? 'Dismissed' : 'Pinned to the description' }}</span>
          </div>
        </div>
      </div>
      <div v-else-if="tab === 'summary'" class="pad stack">
        <p lang="th">{{ lecture.summary.overview }}</p>
        <ul class="plain">
          <li v-for="b in lecture.summary.bullets" :key="b.text">
            <button v-if="b.start !== undefined" class="link mono" type="button" @click="seek(b.start)">{{ t(b.start) }}</button> <span lang="th">{{ b.text }}</span>
          </li>
        </ul>
      </div>
      <div v-else-if="tab === 'glossary'" class="pad stack">
        <div v-for="g in lecture.glossary" :key="g.term" class="qrow">
          <p><b>{{ g.term }}</b> <button class="link mono" type="button" @click="seek(g.start)">{{ t(g.start) }}</button></p>
          <p lang="th" class="small">{{ g.definition }}</p>
        </div>
      </div>
      <div v-else-if="tab === 'quiz'" class="pad stack">
        <div v-for="(q, i) in lecture.quiz" :key="q.item.id" class="qrow">
          <p><b>{{ i + 1 }}.</b> {{ q.item.stem }} <span class="muted">({{ q.item.answer }})</span></p>
          <p class="small muted">{{ q.item.explanation }} <button class="link mono" type="button" @click="seek(q.anchor.start)">{{ t(q.anchor.start) }}</button></p>
        </div>
      </div>
      <div v-else class="pad stack">
        <div v-for="f in flags" :key="f.id" class="qrow">
          <p><button class="link mono" type="button" @click="seek((f.locator as { start: number }).start)">{{ t((f.locator as { start: number }).start) }}</button> <span class="v v-warn">{{ KIND[f.kind] ?? f.kind }}</span> {{ f.severity }}</p>
          <p lang="th" class="small">{{ f.message }}</p>
          <p lang="th" class="small"><b>Fix:</b> {{ f.suggestion }}</p>
          <span v-if="reviewOf(f)" class="v v-ok">{{ reviewOf(f)!.decision === 'reject' ? 'Dismissed' : 'Pinned' }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.start { display: flex; flex-direction: column; gap: 12px; max-width: 72ch; }
.field { display: flex; flex-direction: column; gap: 6px; font-weight: 600; font-size: 14px; }
.stack { display: flex; flex-direction: column; gap: 10px; }
.small { font-size: 13.5px; }
.err { color: var(--bad); }
.video-frame { aspect-ratio: 16 / 9; width: 100%; border-radius: 8px; overflow: hidden; background: #1b2230; }
.video-frame :deep(iframe), .video-frame :deep(div), .video-frame :deep(video) { width: 100%; height: 100%; border: 0; }
.local { border-top: 1px solid var(--rule); padding-top: 12px; font-weight: 600; }
.link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.chapters li { align-items: baseline; }
.q { font-weight: 500; }
.opt.wrong { border-color: var(--bad); background: var(--bad-soft); }
.tx-panel { flex: 1 1 400px; min-width: 0; display: flex; flex-direction: column; max-height: 90vh; }
.tx-h { padding-bottom: 0; }
.tx-tabs { padding: 0 12px; }
.tx { overflow-y: auto; }
.said { cursor: pointer; }
.plain { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
.qrow { display: flex; flex-direction: column; gap: 4px; padding-bottom: 10px; border-bottom: 1px solid var(--rule); }
.yt { width: 100%; padding: 10px; font: 13px/1.5 var(--f-mono); min-height: 220px; }
</style>
