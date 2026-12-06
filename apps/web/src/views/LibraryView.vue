<script setup lang="ts">
import { DECK_STAGES, type HandoutJob, LECTURE_STAGES, PLAN_WAIT, STAGES, waitingFor } from '@knowsis/pipelines';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { download } from '../files.ts';
import { approveJobPlan, current, lockedNotice, runBatch, running, stateLine, turns, unread } from '../handouts.ts';
import { exportJob, importJob, listAllJobs } from '../jobs.ts';
import { type AnyJob, zipName } from '../job-zip.ts';

const KIND = { handout: 'Handout', deck: 'Deck', lecture: 'Lecture' } as const;
const SCREEN = { handout: '/handout', deck: '/tutoring', lecture: '/lecture' } as const;
const STAGE_COUNT = { handout: STAGES.length, deck: DECK_STAGES.length, lecture: LECTURE_STAGES.length } as const;

const jobs = ref<AnyJob[]>([]);
const notice = ref<{ text: string; failed: boolean }>();

onMounted(async () => {
  jobs.value = await listAllJobs();
});
watch(turns, async () => (jobs.value = await listAllJobs()));

const queued = (job: AnyJob): job is HandoutJob & { batch: string } => job.kind === 'handout' && Boolean(job.batch);
const batches = computed(() => {
  const all = new Map<string, HandoutJob[]>();
  for (const job of jobs.value.filter(queued)) all.set(job.batch, [...(all.get(job.batch) ?? []), current(job)]);
  return [...all].map(([id, list]) => ({ id, total: list.length, toRun: list.filter((j) => !waitingFor(j)).length }));
});

/** Starts the batch's runner here, unless another tab has it. */
async function resume(batch: string, retry = false) {
  notice.value = (await runBatch(batch, retry)) ? undefined : { text: 'This batch is running in another tab of Knowsis.', failed: false };
}

async function approve(job: HandoutJob & { batch: string }) {
  const res = await approveJobPlan(job.id);
  jobs.value = await listAllJobs();
  if (res === 'approved') await resume(job.batch);
  else if (res === 'locked') notice.value = { text: lockedNotice(job.id), failed: false };
}

const title = (job: AnyJob) => (job.kind === 'deck' ? job.course : job.title);
const progress = (job: AnyJob) => {
  if (job.kind === 'handout') job = current(job);
  const flags = job.kind === 'handout' && job.flags.length ? ` · ${job.reviews.length} of ${job.flags.length} flags reviewed` : '';
  return `${KIND[job.kind]} · ${job.done.length} of ${STAGE_COUNT[job.kind]} Stages done${flags}`;
};

async function exportZip(job: AnyJob) {
  notice.value = undefined;
  try {
    download(zipName(job), await exportJob(job));
  } catch (e) {
    notice.value = { text: e instanceof Error ? e.message : String(e), failed: true };
  }
}

async function importZip(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const kept = await importJob(file, (job) =>
      confirm(`This browser already has the ${KIND[job.kind].toLowerCase()} "${title(job)}". Replace it with the one in the ZIP? Its Stage, flags and reviews are replaced too.`),
    );
    notice.value = { text: kept ? `Imported the ${KIND[kept.kind].toLowerCase()} "${title(kept)}".` : 'Nothing was imported.', failed: false };
    jobs.value = await listAllJobs();
  } catch (e) {
    notice.value = { text: e instanceof Error ? e.message : String(e), failed: true };
  }
}
</script>

<template>
  <header class="head">
    <div>
      <h1>Library</h1>
      <p class="lede">
        Every handout, deck and lecture in this browser, and what still needs a person's review before classmates see it.
      </p>
    </div>
  </header>

  <section class="section" aria-labelledby="jobs-h">
    <div class="section-h">
      <h2 id="jobs-h">Your Jobs</h2>
      <label class="btn">Import ZIP<input class="sr" type="file" accept=".zip,application/zip" @change="importZip" /></label>
    </div>
    <p v-if="notice" class="inset" :class="{ err: notice.failed }" :role="notice.failed ? 'alert' : 'status'">{{ notice.text }}</p>
    <p v-if="unread.length" class="inset err" role="alert">Not queued, because the PDF could not be read: {{ unread.join('; ') }}</p>
    <div class="sheet rows">
      <div v-for="batch in batches" :key="batch.id" class="row">
        <div class="what">
          <b>Batch of {{ batch.total }} handouts</b>
          <span class="meta">{{ batch.toRun }} still to run here, {{ batch.total - batch.toRun }} waiting for you</span>
        </div>
        <span v-if="running.has(batch.id)" class="tag">Running</span>
        <button v-else-if="batch.toRun" class="btn btn-primary" type="button" @click="resume(batch.id, true)">Resume the batch</button>
      </div>
      <div v-for="job in jobs" :key="job.id" class="row">
        <div class="what">
          <b>{{ title(job) }}</b>
          <span class="meta">{{ progress(job) }}</span>
          <span v-if="queued(job)" class="meta">{{ stateLine(job) }}</span>
        </div>
        <button v-if="queued(job) && waitingFor(current(job)) === PLAN_WAIT" class="btn btn-primary" type="button" :aria-label="`Approve the topic plan of ${title(job)}`" @click="approve(job)">Approve plan</button>
        <RouterLink class="btn btn-quiet" :to="{ path: SCREEN[job.kind], query: { job: job.id } }">Open</RouterLink>
        <button class="btn" type="button" :aria-label="`Export ZIP of ${title(job)}`" @click="exportZip(job)">Export ZIP</button>
      </div>
      <p v-if="!jobs.length" class="row muted">No Jobs in this browser yet. Start one from New material, or import a ZIP made on another computer.</p>
    </div>
  </section>
</template>

<style scoped>
.err { color: var(--bad); }
label.btn { position: relative; }
</style>
