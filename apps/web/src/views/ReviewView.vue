<script setup lang="ts">
import { describeChoice } from '@knowsis/ai/catalog';
import { ankiFile } from '@knowsis/engines';
import { type Flag, type Review, checkPublishGate } from '@knowsis/core';
import {
  type HandoutJob,
  applyReview,
  handoutAnki,
  handoutQuestionBank,
  handoutHtml,
  jobClaims,
  pageOfClaim,
  rangeLabel,
  rawTextAt,
  reviewReport,
} from '@knowsis/pipelines';
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import FlagReview, { type ReviewedClaim } from '../components/FlagReview.vue';
import PublishDialog from '../components/PublishDialog.vue';
import { modelLabel, roles } from '../ai.ts';
import { download, fileStem, fitPreview, jobFile, printDocument, studyPage } from '../files.ts';
import { sendToAnki } from '../anki.ts';
import { fileBytes, fileUrl, listJobs, loadJob, saveJob } from '../jobs.ts';
import { githubLogin, pagesUrl, publishToPages, publishing, siteZip } from '../publish.ts';

const route = useRoute();
const job = ref<HandoutJob>();
const selected = ref<string>();
const busy = ref<string>();

const waiting = (j: HandoutJob) => j.flags.filter((f) => !j.reviews.some((r) => r.flagId === f.id)).length;

onMounted(async () => {
  const id = typeof route.query.job === 'string' ? route.query.job : undefined;
  const all = id ? [] : await listJobs();
  job.value = id ? await loadJob(id) : (all.find(waiting) ?? all.find((j) => j.flags.length > 0));
});

const claims = computed(() => new Map<string, ReviewedClaim>(job.value ? jobClaims(job.value).map((c) => [c.claim.id, c]) : []));
const gate = computed(() => (job.value ? checkPublishGate(job.value.flags, job.value.reviews) : { ok: false as const, blocking: [] }));
const open = computed(() => (job.value ? waiting(job.value) : 0));
const lockReason = computed(() =>
  gate.value.ok ? '' : `Publishing stays locked until ${gate.value.blocking.length === 1 ? 'the high-severity flag is' : `${gate.value.blocking.length} high-severity flags are`} approved, edited or rejected.`,
);

const pageOf = (f: Flag, c: ReviewedClaim | undefined) => {
  const loc = f.locator ?? c?.claim.citations[0]?.locator;
  return loc?.kind === 'page' ? loc.page : undefined;
};
const cited = (f: Flag, c: ReviewedClaim | undefined) => {
  const page = pageOf(f, c);
  if (!page || !job.value) return undefined;
  const label = job.value.numbering ? rangeLabel(job.value.numbering, page) : `page ${page}`;
  return { key: `full:${job.value.id}:${page}`, text: job.value.source.pages[page - 1]?.text ?? '', label, alt: `Lecture page ${page}` };
};

const where = (f: Flag) => {
  const at = pageOfClaim(job.value!, f.claimId);
  const c = f.claimId ? claims.value.get(f.claimId) : undefined;
  const page = pageOf(f, c);
  const label = page && job.value?.numbering ? `cites ${rangeLabel(job.value.numbering, page)}` : c ? c.label : 'code check';
  return at !== undefined ? `Page ${at + 1} · ${label}` : label;
};

async function decide(review: Review) {
  if (!job.value) return;
  job.value = applyReview(job.value, review);
  await saveJob(job.value);
  await renderPreview();
}

// The handout re-renders after every decision, scrolled to the page the Flag sits on.
const preview = ref<string>();
const frame = ref<HTMLIFrameElement>();
async function renderPreview() {
  if (!job.value) return;
  const urls = new Map<number, string>();
  for (const p of job.value.source.pages) {
    const url = await fileUrl(`full:${job.value.id}:${p.page}`);
    if (url) urls.set(p.page, url);
  }
  preview.value = handoutHtml(job.value, (page) => urls.get(page));
}
function scrollPreview() {
  fitPreview(frame.value);
  const at = pageOfClaim(job.value!, job.value?.flags.find((f) => f.id === selected.value)?.claimId);
  const page = frame.value?.contentDocument?.querySelectorAll('section.page')[at ?? 0];
  page?.scrollIntoView({ block: 'start' });
}
watch(job, (j) => j && !preview.value && renderPreview(), { immediate: true });
watch(selected, scrollPreview);

const models = () => ({ writer: describeChoice(roles.value.writer), verifier: modelLabel(job.value?.verdicts[0]?.model) ?? 'Code checks' });

function downloadReport() {
  if (!job.value) return;
  download(`${fileStem(job.value)}-fact-check.md`, reviewReport(job.value, models()), 'text/markdown');
}

async function downloadJobFile() {
  if (!job.value) return;
  download(`${fileStem(job.value)}.job.json`, await jobFile(job.value), 'application/json');
}

const printError = ref<string>();
async function exportPdf() {
  if (!job.value || !gate.value.ok || !preview.value) return;
  printError.value = undefined;
  try {
    await printDocument(preview.value);
  } catch (e) {
    printError.value = e instanceof Error ? e.message : String(e);
  }
}

const dialog = ref<InstanceType<typeof PublishDialog>>();
const repo = ref('');
const drive = ref('');
const publishError = ref<string>();
const stillBuilding = ref(false);

function openPublish() {
  const current = job.value;
  if (!current || !gate.value.ok) return;
  // One repository per subject block, like gi-1-handouts; a handout published before keeps its repository.
  repo.value = current.published ? (new URL(current.published.url).pathname.split('/')[1] ?? '') : `${current.subject ?? 'lecture'}-handouts`;
  drive.value = current.published?.drive ?? '';
  publishError.value = undefined;
  dialog.value?.open();
}

const siteFiles = async (current: HandoutJob) => {
  const stem = fileStem(current);
  return [
    { path: `${stem}-handout.html`, content: await studyPage(current) },
    { path: `${stem}-fact-check.md`, content: reviewReport(current, models()) },
  ];
};
const exported = (current: HandoutJob): HandoutJob => ({ ...current, done: [...new Set([...current.done, 'export' as const])] });

async function publishPages() {
  const current = job.value;
  if (!current || !gate.value.ok || !repo.value) return;
  publishError.value = undefined;
  try {
    busy.value = 'Signing in to GitHub…';
    const owner = await githubLogin(publishing.token);
    const published = { url: pagesUrl(owner, repo.value, `${fileStem(current)}-handout.html`), ...(drive.value ? { drive: drive.value } : {}), at: new Date().toISOString() };
    // The cover's QR codes point at the page's own address, so it is fixed before the page is built.
    const next: HandoutJob = { ...current, published };
    busy.value = 'Building the study page…';
    const status = await publishToPages(publishing.token, { owner, repo: repo.value, description: 'Lecture handouts made with Knowsis', files: await siteFiles(next) }, (text) => (busy.value = text));
    stillBuilding.value = status === 'building';
    job.value = exported(next);
    await saveJob(job.value);
    await renderPreview();
    dialog.value?.close();
  } catch (error) {
    publishError.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = undefined;
  }
}

// The Anki deck is a personal export: open Flags only warn, as docs/PLAN.md sets for personal exports.
const ankiDialog = ref<HTMLDialogElement>();
const deckName = ref('');
const ankiBusy = ref<string>();
const ankiDone = ref<string>();
const ankiError = ref<string>();

function openAnki() {
  if (!job.value) return;
  deckName.value = job.value.plan?.lecture?.title ?? job.value.title;
  ankiDone.value = undefined;
  ankiError.value = undefined;
  bankNote.value = undefined;
  ankiDialog.value?.showModal();
}

function downloadAnki() {
  if (job.value) download(`${fileStem(job.value)}-anki.txt`, ankiFile(handoutAnki(job.value)), 'text/plain');
}

const bankNote = ref<string>();
function downloadBank() {
  if (!job.value) return;
  const bank = handoutQuestionBank(job.value);
  download(`${fileStem(job.value)}-question-bank.csv`, bank.csv, 'text/csv');
  const left = bank.skipped.map((s) => `“${s.stem}” (${s.reason})`).join('; ');
  bankNote.value = `${bank.rows} question${bank.rows === 1 ? '' : 's'} saved.${left ? ` Left out: ${left}.` : ''}`;
}

async function sendAnki() {
  const current = job.value;
  if (!current || !deckName.value) return;
  ankiError.value = undefined;
  try {
    const { added, refused } = await sendToAnki(deckName.value, handoutAnki(current, { images: true }), (page) => fileBytes(`full:${current.id}:${page}`), (text) => (ankiBusy.value = text));
    ankiDone.value = `Added ${added} notes to “${deckName.value}”.${refused.length ? ` Anki already had ${refused.join(', ')}, so it kept its own.` : ''}`;
  } catch (error) {
    ankiError.value = error instanceof Error ? error.message : String(error);
  } finally {
    ankiBusy.value = undefined;
  }
}

async function downloadZip() {
  const current = job.value;
  if (!current || !gate.value.ok) return;
  busy.value = 'Building the study page…';
  try {
    download(`${fileStem(current)}-handout.zip`, new Blob([siteZip(await siteFiles(current), 'handout').slice()], { type: 'application/zip' }));
    job.value = exported(current);
    await saveJob(job.value);
  } finally {
    busy.value = undefined;
  }
}
</script>

<template>
  <template v-if="job">
    <header class="head" :data-subject="job.subject">
      <div>
        <p class="crumbs"><RouterLink to="/handout">Handout Pro Max</RouterLink><span>/</span><span>Review</span></p>
        <h1>{{ job.plan?.lecture?.title ?? job.title }}</h1>
        <p class="lede">
          {{ job.flags.length }} flags, {{ open }} still to review.
          <template v-if="!gate.ok">{{ lockReason }}</template>
          <template v-else>Every high-severity flag has a decision; the handout can be exported and published.</template>
        </p>
        <p v-if="job.published" class="lede" role="status">
          Published at <a :href="job.published.url" target="_blank" rel="noopener">{{ job.published.url }}</a><template v-if="stillBuilding">; GitHub Pages is still building, so the link works in a few minutes</template>.
        </p>
      </div>
      <div class="actions">
        <button class="btn btn-quiet" type="button" title="This handout's data and page images in one file, for the evals harness" @click="downloadJobFile">Job file</button>
        <button class="btn" type="button" @click="downloadReport">Download report</button>
        <button class="btn" type="button" @click="openAnki">Exports</button>
        <button class="btn" type="button" :disabled="!gate.ok" :title="lockReason" @click="exportPdf">Print to PDF</button>
        <button class="btn btn-primary" type="button" :disabled="!gate.ok || Boolean(busy)" :title="lockReason" @click="openPublish">{{ busy ?? 'Publish' }}</button>
      </div>
    </header>
    <p v-if="!gate.ok" class="inset lock" role="status">{{ lockReason }}</p>
    <p v-if="printError" class="inset lock" role="alert">{{ printError }}</p>

    <FlagReview
      v-if="job.flags.length"
      v-model:selected="selected"
      :data-subject="job.subject"
      :flags="job.flags"
      :reviews="job.reviews"
      :verdicts="job.verdicts"
      :claims="claims"
      :raw-text="(id) => rawTextAt(job!, id)"
      :where="where"
      :cited="cited"
      :decide="decide"
      edit-hint="wrap a tape target in [[ ]]"
      noun="handout"
    >
      <section v-if="preview" class="section" aria-labelledby="page-h">
        <div class="section-h"><h2 id="page-h">The page</h2><span class="muted">Re-rendered after every decision</span></div>
        <iframe ref="frame" class="preview" title="Handout page" :srcdoc="preview" @load="scrollPreview"></iframe>
      </section>
    </FlagReview>
    <p v-else class="sheet pad">This handout has no flags. Its fact-check found nothing to review.</p>

    <dialog ref="ankiDialog" class="sheet pad publish" aria-labelledby="exports-h">
      <div class="stack">
        <h2 id="exports-h">Exports</h2>
        <h3>Anki deck</h3>
        <p class="muted small">One cloze note per topic in slide order. The clozes are the handout’s tape targets; the back holds its m.), x.), [USMLE] and episode lines. The summary pages come last.</p>
        <p v-if="!gate.ok" class="inset lock" role="status">{{ lockReason }} Until then, cards can carry the errors those flags point at.</p>
        <label class="field">Anki deck name
          <input v-model.trim="deckName" class="select" required />
        </label>
        <div class="actions">
          <button class="btn btn-primary" type="button" :disabled="!deckName || Boolean(ankiBusy)" @click="sendAnki">{{ ankiBusy ?? 'Send to Anki' }}</button>
          <button class="btn" type="button" @click="downloadAnki">Download for import (.txt)</button>
          <button class="btn btn-quiet" type="button" @click="ankiDialog?.close()">Close</button>
        </div>
        <p class="muted small">Send to Anki needs Anki open with the AnkiConnect add-on, and adds each slide image. The file imports as note type Cloze, columns Text, Back Extra and Tags, with HTML allowed, and has no images.</p>
        <p v-if="ankiDone" role="status">{{ ankiDone }}</p>
        <p v-if="ankiError" class="inset lock" role="alert">{{ ankiError }}</p>
        <h3>Question bank</h3>
        <p class="muted small">The AC and Check items with two to four options, in the sheet the Anatomy Zombie Quiz loads: Category, Text, Choice1 to Choice4, CorrectIndex, ImageId and Explanation.</p>
        <div class="actions">
          <button class="btn" type="button" @click="downloadBank">Download question bank (.csv)</button>
        </div>
        <p v-if="bankNote" class="small" role="status">{{ bankNote }}</p>
      </div>
    </dialog>

    <PublishDialog
      ref="dialog"
      v-model:repo="repo"
      heading="Publish this handout"
      repo-label="Repository for this subject block"
      :confirm="`These pages show the lecturer’s slides from ${job.source.name}. I have permission to put them on a public website.`"
      zip-note="The study page, the fact-check report and the steps to publish them yourself, in one ZIP."
      :busy="busy"
      :error="publishError"
      @publish="publishPages"
      @zip="downloadZip"
    >
      <label class="field">Google Drive folder of the block (optional)
        <input v-model.trim="drive" class="select" type="url" pattern="https?://.+" placeholder="https://drive.google.com/drive/folders/…" />
      </label>
      <p class="muted small">The cover gets a QR code for the published page{{ drive ? ' and one for the Drive folder' : '' }}.</p>
    </PublishDialog>
  </template>
  <section v-else class="sheet pad stack">
    <h1>Review</h1>
    <p class="muted">No handout is waiting for review. Flags appear here after a handout’s fact-check.</p>
    <RouterLink class="btn" to="/handout">Go to Handout Pro Max</RouterLink>
  </section>
</template>

<style scoped>
.stack { display: flex; flex-direction: column; gap: 10px; }
.small { font-size: 12.5px; }
.lock { color: var(--warn); }
.field { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.publish { width: min(560px, calc(100vw - 32px)); border: 1px solid var(--rule); }
.publish::backdrop { background: rgb(15 20 30 / 0.35); }
.preview { width: 100%; height: 70vh; border: 1px solid var(--rule); border-radius: 10px; background: #ddd; }
</style>
