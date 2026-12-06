<script setup lang="ts">
import { type HandoutJob, STAGES, type Stage, handoutHtml, nextStage, rangeLabel } from '@knowsis/pipelines';
import { checkPublishGate } from '@knowsis/core';
import { factcheckReport } from '@knowsis/factcheck';
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { preset } from '../ai.ts';
import { fitPreview, printDocument } from '../files.ts';
import { STAGE_TEXT, current, live, lockedNotice, pageUrls, queueHandouts, runBatch, runJob, startHandout, turns, unread } from '../handouts.ts';
import { listJobs, loadJob, opened, saveJob } from '../jobs.ts';
import { pickedPapers } from '../papers.ts';
import { profile } from '../profiles.ts';

const route = useRoute();
const router = useRouter();
const saved = ref<HandoutJob>();
const job = computed(() => (saved.value ? current(saved.value) : undefined));
const active = computed(() => (saved.value ? live[saved.value.id] : undefined));
const subject = ref('');
const starting = ref(false);
const lectures = ref<File[]>([]);
const paperFiles = ref<File[]>([]);
const busy = ref<string>();
const progress = ref(0);
const error = ref<string>();
const notice = ref<string>();

const running = computed(() => Boolean(busy.value) || active.value?.step !== undefined);
const next = computed(() => (job.value ? nextStage(job.value) : undefined));
const nowText = computed(
  () => busy.value ?? (active.value?.step !== undefined ? active.value.step || (next.value ? `${STAGE_TEXT[next.value][0]}…` : 'Running…') : undefined),
);
const nowProgress = computed(() => (busy.value ? progress.value : job.value ? job.value.done.length / STAGES.length : 0));

onMounted(async () => {
  saved.value = opened(await listJobs(), route.query.job);
});
watch(turns, async () => {
  if (saved.value) saved.value = (await loadJob(saved.value.id)) ?? saved.value;
});

function stageClass(stage: Stage) {
  if (job.value?.done.includes(stage)) return 'step done';
  if (running.value && next.value === stage) return 'step now';
  return 'step';
}

function stageNote(stage: Stage): string {
  const j = job.value;
  if (j?.done.includes('inventory') && stage === 'inventory' && j.numbering) {
    return j.numbering.source === 'slides' ? 'Numbered by the printed slide numbers' : 'Numbered by PDF page (the slides print none)';
  }
  if (j?.done.includes('plan') && stage === 'plan' && j.plan) {
    return `${j.plan.topics.length} topics; ${j.plan.skipped.length} pages skipped`;
  }
  if (j?.done.includes('papers') && stage === 'papers' && j.paperReport) {
    if (!j.papers.length) return 'No past papers given; every topic gets Check items';
    return `${j.pool.length} item${j.pool.length === 1 ? '' : 's'} kept, ${j.paperReport.merged} merged across years`;
  }
  if (j?.done.includes('pages') && stage === 'pages') {
    return `${j.pages.filter(Boolean).length} topic pages, ${j.summaries.length} summary, ${j.hooks.length} hooks`;
  }
  if (j?.done.includes('factcheck') && stage === 'factcheck') {
    const r = factcheckReport(j.verdicts, j.flags, j.reviews);
    return `${r.checked} claims checked; ${r.flags} Flags to review`;
  }
  if (j?.done.includes('build') && stage === 'build') {
    const long = issuesFor('build').length;
    return long ? `${long} problems left to review` : 'Every page fits A4';
  }
  return STAGE_TEXT[stage][1];
}

function pickLecture(event: Event) {
  lectures.value = [...((event.target as HTMLInputElement).files ?? [])];
}

function pickPapers(event: Event) {
  paperFiles.value = [...paperFiles.value, ...pickedPapers(event)];
}

const ui = {
  progress: (text: string, fraction?: number) => {
    busy.value = text;
    if (fraction !== undefined) progress.value = fraction;
  },
  show: (j: HandoutJob) => {
    saved.value = j;
    announce();
  },
};

async function start() {
  const [file, ...more] = lectures.value;
  if (!file) return;
  error.value = undefined;
  notice.value = undefined;
  // The profile as Start was pressed: switching it in AI connections meanwhile must not mix two profiles in one Job.
  const options = { ...(subject.value ? { subject: subject.value } : {}), profile: profile.value, papers: paperFiles.value };
  try {
    if (more.length) {
      const batch = await queueHandouts(lectures.value, options, ui.progress);
      busy.value = undefined;
      if (unread.value.length === lectures.value.length) throw new Error(`No PDF could be read: ${unread.value.join('; ')}`);
      void runBatch(batch);
      await router.push('/');
      return;
    }
    saved.value = await startHandout(file, options, ui.progress);
    starting.value = false;
    lectures.value = [];
    paperFiles.value = [];
    await saveJob(saved.value);
    await run();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    busy.value = undefined;
  }
}

async function run() {
  const id = saved.value?.id;
  if (!id) return;
  error.value = undefined;
  notice.value = undefined;
  try {
    const res = await runJob(id, ui);
    if (res.job) saved.value = res.job;
    if (res.status === 'locked') notice.value = lockedNotice(id);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = undefined;
  }
}

function announce() {
  const j = job.value;
  const stage = j ? nextStage(j) : undefined;
  if (j && stage === 'pages' && j.plan) {
    const written = j.pages.filter(Boolean).length;
    const total = j.plan.topics.length;
    busy.value = written < total ? `Writing topic ${written + 1} of ${total}: ${j.plan.topics[written]!.title}` : 'Writing the summary pages and hooks…';
    progress.value = written / total;
    return;
  }
  busy.value = stage ? `${STAGE_TEXT[stage][0]}…` : undefined;
  progress.value = j ? j.done.length / STAGES.length : 0;
}

const preview = ref<string>();
const frame = ref<HTMLIFrameElement>();
async function showPreview() {
  if (!job.value) return;
  const urls = await pageUrls(job.value);
  preview.value = handoutHtml(job.value, (page) => urls.get(page));
}
async function printHandout() {
  if (!preview.value || !gateOpen.value) return;
  error.value = undefined;
  try {
    await printDocument(preview.value);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}
const built = computed(() => job.value?.done.includes('build') ?? false);
const gateOpen = computed(() => (job.value ? checkPublishGate(job.value.flags, job.value.reviews).ok : false));
const report = computed(() => (job.value?.done.includes('factcheck') ? factcheckReport(job.value.verdicts, job.value.flags, job.value.reviews) : undefined));
const issuesFor = (stage: Stage) => job.value?.issues.filter((i) => i.stage === stage) ?? [];

const numberingLine = computed(() => {
  const n = job.value?.numbering;
  if (!n) return undefined;
  if (n.source === 'pages') return 'The slides print no numbers, so the handout uses PDF page numbers.';
  const missing = n.unreadable.length ? ` PDF page ${n.unreadable.join(', ')} printed no readable number and keeps its PDF page number.` : '';
  return `Printed slide numbers, read from the page images.${missing}`;
});
</script>

<template>
  <div :data-subject="job?.subject" class="handout">
    <header class="head">
      <div>
        <p class="crumbs"><span>Handout Pro Max</span><template v-if="job"><span>/</span><span>{{ job.title }}</span></template></p>
        <h1>{{ job ? job.title : 'Handout Pro Max' }}</h1>
        <p class="lede">
          <template v-if="job">{{ job.source.pageCount }} pages, {{ preset.name }} preset. </template>
          Every bullet cites its slide; nothing is published until a person has reviewed the flags.
        </p>
      </div>
      <div class="actions">
        <button v-if="job && next && !running" class="btn btn-primary" type="button" @click="run">
          Continue: {{ STAGE_TEXT[next][0] }}
        </button>
        <RouterLink v-if="report && report.flags" class="btn" :to="{ path: '/review', query: { job: job!.id } }">Review {{ report.open }} flags</RouterLink>
        <button v-if="built && !preview" class="btn" type="button" @click="showPreview">Preview pages</button>
        <button v-if="preview" class="btn" type="button" :disabled="!gateOpen" :title="gateOpen ? '' : 'Review the high-severity flags first'" @click="printHandout">Print to PDF</button>
        <button v-if="job && !starting" class="btn" type="button" :disabled="running" @click="starting = true">New handout</button>
      </div>
    </header>

    <section v-if="!job || starting" class="sheet pad start" aria-labelledby="start-h">
      <h2 id="start-h">Start from a lecture PDF</h2>
      <p class="muted">
        Knowsis draws each page in this browser, reads the printed slide numbers, and plans one topic per handout page in
        the lecturer’s order. The PDF and its pages stay on this device; only the models in your Preset see them.
      </p>
      <label class="field">
        <span>Lecture PDF</span>
        <input type="file" accept="application/pdf" multiple :disabled="running" @change="pickLecture" />
      </label>
      <p class="muted small">Choose 10 to 20 PDFs to queue a block: one Job each, run one at a time, each checked and reviewed on its own.</p>
      <div class="field">
        <span id="papers-l">Past papers and answer keys (optional)</span>
        <p class="muted small">PDFs or photos. Choose files, or a course folder from the AC drive so its MDCU year folders give each paper its year.</p>
        <div class="actions">
          <label class="btn">Choose files<input class="sr" type="file" multiple accept="application/pdf,image/*" aria-describedby="papers-l" :disabled="running" @change="pickPapers" /></label>
          <label class="btn">Choose a folder<input class="sr" type="file" webkitdirectory aria-describedby="papers-l" :disabled="running" @change="pickPapers" /></label>
        </div>
        <span v-if="paperFiles.length" class="meta">{{ paperFiles.length }} file{{ paperFiles.length === 1 ? '' : 's' }} chosen</span>
      </div>
      <label class="field">
        <span>Subject block (sets the accent colour)</span>
        <select v-model="subject" class="select">
          <option value="">General or mixed</option>
          <option v-for="s in profile.subjects" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </label>
      <div class="actions">
        <button class="btn btn-primary" type="button" :disabled="!lectures.length || running" @click="start">{{ lectures.length > 1 ? `Queue ${lectures.length} handouts` : 'Start the handout' }}</button>
        <button v-if="job" class="btn btn-quiet" type="button" @click="starting = false">Cancel</button>
      </div>
    </section>

    <p v-if="notice" class="inset" role="status">{{ notice }}</p>
    <p v-if="error" class="inset err" role="alert">{{ error }}</p>

    <div v-if="job" class="cols">
      <section class="col-narrow sheet" aria-labelledby="stages-h">
        <h2 id="stages-h" class="pad stages-h">Stages</h2>
        <ol class="steps">
          <li v-for="(stage, i) in STAGES" :key="stage" :class="stageClass(stage)">
            <span class="dot">{{ i + 1 }}</span><span class="t">{{ STAGE_TEXT[stage][0] }}</span><span class="d">{{ stageNote(stage) }}</span>
          </li>
        </ol>
      </section>

      <div class="col-wide">
        <section v-if="nowText" class="sheet pad now" aria-live="polite">
          <h2>{{ nowText }}</h2>
          <div class="bar" role="progressbar" :aria-valuenow="Math.round(nowProgress * 100)" aria-valuemin="0" aria-valuemax="100">
            <i :style="{ width: `${Math.round(nowProgress * 100)}%` }"></i>
          </div>
        </section>

        <section class="section" aria-labelledby="source-h">
          <div class="section-h"><h2 id="source-h">Source</h2><span class="muted">Stage 1</span></div>
          <div class="sheet rows">
            <div class="row">
              <div class="what">
                <b>{{ job.source.name }}</b>
                <span class="meta">{{ job.source.pageCount }} pages · lecture handout</span>
                <span v-if="numberingLine" class="meta">{{ numberingLine }}</span>
              </div>
              <span v-if="job.numbering" class="tag">{{ job.numbering.source === 'slides' ? 'Slides' : 'Pages' }}</span>
            </div>
          </div>
        </section>

        <section v-if="job.plan && job.numbering" class="section" aria-labelledby="plan-h">
          <div class="section-h"><h2 id="plan-h">Topic plan</h2><span class="muted">In the lecturer’s order</span></div>
          <div class="sheet scroll">
            <table class="table">
              <thead>
                <tr><th scope="col">#</th><th scope="col">Topic</th><th scope="col">{{ job.numbering.source === 'slides' ? 'Slides' : 'Pages' }}</th><th scope="col">{{ job.profile.exam.label }} items</th><th scope="col">Diagram</th><th scope="col">Page</th></tr>
              </thead>
              <tbody>
                <tr v-for="(topic, i) in job.plan.topics" :key="i" :class="{ now: running && next === 'pages' && !job.pages[i] && job.pages.findIndex((p) => !p) === i }">
                  <td class="mono num">{{ i + 1 }}</td>
                  <td>{{ topic.title }}</td>
                  <td class="mono num">{{ rangeLabel(job.numbering, topic.from, topic.to) }}</td>
                  <td class="num">{{ job.pool.filter((p) => p.topic === i + 1).length }}</td>
                  <td :class="{ muted: !job.pages[i]?.diagram }">{{ job.pages[i]?.diagram ? 'Mermaid' : 'None' }}</td>
                  <td>
                    <span v-if="job.pages[i] && issuesFor('pages').some((x) => x.topic === i + 1)" class="v v-warn">Check</span>
                    <span v-else-if="job.pages[i]" class="v v-ok">Written</span>
                    <span v-else class="tag">Waiting</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="job.plan.skipped.length" class="muted small">
            Skipped:
            <template v-for="(s, i) in job.plan.skipped" :key="s.page">
              <span class="mono">{{ rangeLabel(job.numbering, s.page) }}</span> ({{ s.reason }})<template v-if="i < job.plan.skipped.length - 1">; </template>
            </template>
          </p>
        </section>

        <section v-if="job.paperReport && job.papers.length" class="section" aria-labelledby="papers-h">
          <div class="section-h"><h2 id="papers-h">Past papers</h2><span class="muted">Items kept word for word, every year listed</span></div>
          <div class="sheet rows">
            <div v-for="r in job.paperReport.read" :key="r.file" class="row">
              <div class="what"><b>{{ r.file }}</b><span class="meta">{{ r.year }} · {{ r.kind === 'key' ? 'answer key' : 'past paper' }} · {{ r.kept }} item{{ r.kept === 1 ? '' : 's' }} on this lecture</span></div>
              <span class="tag">Read</span>
            </div>
            <div v-for="r in job.paperReport.skipped" :key="r.file" class="row">
              <div class="what"><b>{{ r.file }}</b><span class="meta">{{ r.reason }}</span></div>
              <span class="tag">Skipped</span>
            </div>
          </div>
          <p v-if="job.paperReport.dropped.length" class="muted small dropped">
            Left out: <template v-for="(d, i) in job.paperReport.dropped" :key="i">{{ d.file }} item {{ d.number }} ({{ d.reason }})<template v-if="i < job.paperReport.dropped.length - 1">; </template></template>
          </p>
        </section>

        <section v-if="job.numbering" class="section" aria-labelledby="checks-h">
          <div class="section-h"><h2 id="checks-h">Checks so far</h2><span class="muted">Run by code, before any AI review</span></div>
          <div class="sheet rows">
            <div class="row">
              <span :class="job.numbering.doubts.length ? 'v v-warn' : 'v v-ok'">{{ job.numbering.doubts.length ? 'Check' : 'Pass' }}</span>
              <div class="what">
                <b>Slide numbers</b>
                <span v-if="!job.numbering.doubts.length" class="meta">Read from the page images, never guessed; gaps from hidden slides kept</span>
                <span v-for="d in job.numbering.doubts" :key="d" class="meta">{{ d }}</span>
              </div>
            </div>
            <div v-if="job.plan" class="row">
              <span :class="issuesFor('plan').length ? 'v v-bad' : 'v v-ok'">{{ issuesFor('plan').length ? 'Fail' : 'Pass' }}</span>
              <div class="what">
                <b>Topic plan</b>
                <span v-if="!issuesFor('plan').length" class="meta">Every page sits in exactly one topic or the skip list, in the lecture’s order</span>
                <span v-for="p in issuesFor('plan')" :key="p.message" class="meta">{{ p.message }}</span>
              </div>
            </div>
            <div v-if="job.done.includes('pages')" class="row">
              <span :class="issuesFor('pages').length ? 'v v-warn' : 'v v-ok'">{{ issuesFor('pages').length ? 'Check' : 'Pass' }}</span>
              <div class="what">
                <b>Bullets and citations</b>
                <span v-if="!issuesFor('pages').length" class="meta">Every bullet cites a page inside its topic; tape targets, markup and doses follow the handout rules</span>
                <span v-for="p in issuesFor('pages')" :key="p.message" class="meta">Topic {{ p.topic }}: {{ p.message }}</span>
              </div>
            </div>
            <div v-if="job.done.includes('pages')" class="row">
              <span :class="job.hooks.length ? 'v v-ok' : 'tag'">{{ job.hooks.length ? 'Pass' : 'None' }}</span>
              <div class="what">
                <b>Hooks</b>
                <span class="meta">{{ job.hooks.length ? job.hooks.map((h) => `${h.row.id} on topic ${h.topic}`).join('; ') + ', each a row of the drama list' : 'No drama list episode matches a topic of this lecture' }}</span>
              </div>
            </div>
            <div v-if="report" class="row">
              <span :class="report.openHigh ? 'v v-bad' : report.open ? 'v v-warn' : 'v v-ok'">{{ report.openHigh ? 'Review' : report.open ? 'Check' : 'Pass' }}</span>
              <div class="what">
                <b>Fact-check</b>
                <span class="meta">
                  {{ report.checked }} claims checked blind by {{ report.model || 'the verifier' }}: {{ report.supported }} supported,
                  {{ report.contradicted }} contradicted, {{ report.unsupported + report.uncertain }} unsupported or uncertain.
                </span>
                <span class="meta">{{ report.flags }} Flags, {{ report.open }} still to review ({{ report.openHigh }} high).</span>
              </div>
            </div>
            <div v-if="built" class="row">
              <span :class="issuesFor('build').length ? 'v v-warn' : 'v v-ok'">{{ issuesFor('build').length ? 'Check' : 'Pass' }}</span>
              <div class="what">
                <b>Page fit</b>
                <span v-if="!issuesFor('build').length" class="meta">Every page fits A4; diagrams and equations rendered</span>
                <span v-for="p in issuesFor('build')" :key="p.message" class="meta">{{ p.message }}</span>
                <span v-for="e in job.log.filter((x) => x.stage === 'build' && x.kind === 'note')" :key="e.message" class="meta">{{ e.message }}</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <section v-if="preview" class="section" aria-labelledby="preview-h">
      <div class="section-h"><h2 id="preview-h">Pages</h2><span class="muted">The A4 handout as it prints; use Print to PDF for GoodNotes</span></div>
      <iframe ref="frame" class="preview" title="Handout preview" :srcdoc="preview" @load="fitPreview(frame)"></iframe>
    </section>
  </div>
</template>

<style scoped>
.handout { display: flex; flex-direction: column; gap: 32px; }
.start { display: flex; flex-direction: column; gap: 12px; max-width: 72ch; }
.field { display: flex; flex-direction: column; gap: 6px; font-weight: 600; font-size: 14px; }
.field .select { max-width: 360px; font-weight: 400; }
.stages-h { padding-bottom: 4px; }
.now { display: flex; flex-direction: column; gap: 12px; }
.err { color: var(--bad); }
.small { font-size: 13.5px; }
.dropped { overflow-wrap: anywhere; }
.preview { width: 100%; height: 80vh; border: 1px solid var(--rule); border-radius: 10px; background: #ddd; }
label.btn { position: relative; }
</style>
