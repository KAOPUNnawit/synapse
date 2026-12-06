<script setup lang="ts">
import { describeChoice } from '@knowsis/ai/catalog';
import { type Library, type Workspace, codeTurn, newWorkspace, openTemplate, previewDoc, previewError, recordError, siteFiles } from '@knowsis/pipelines';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import PublishDialog from '../components/PublishDialog.vue';
import { anyConnection, gateway, roles } from '../ai.ts';
import { download } from '../files.ts';
import { listWorkspaces, saveWorkspace } from '../jobs.ts';
import { githubLogin, pagesUrl, publishToPages, publishing, siteZip } from '../publish.ts';
import { TEMPLATES, type TemplateCard, loadTemplate } from '../templates.ts';

const saved = ref<Workspace[]>([]);
const ws = ref<Workspace>();
const message = ref('');
const busy = ref(false);
const error = ref<string>();
const frame = ref<HTMLIFrameElement>();
// A new key remounts the preview, so it reloads after every coder turn even when the document is unchanged.
const loads = ref(0);
// A site that hangs freezes the app with it, so a saved site waits for a click; it runs on its own only after a coder turn.
const running = ref(false);
const files = computed(() => ws.value?.files ?? {});
// Only the document built here knows this key, so a page the preview navigates to cannot report errors.
const key = crypto.randomUUID();
const preview = computed(() => previewDoc(files.value, key));
const kb = (text: string) => `${Math.max(1, Math.round(text.length / 1024))} KB`;

onMounted(async () => {
  window.addEventListener('message', onPreviewMessage);
  saved.value = await listWorkspaces();
  ws.value = saved.value[0];
});
onBeforeUnmount(() => window.removeEventListener('message', onPreviewMessage));

// Only this preview frame may report errors; anything else posting to the app is ignored.
function onPreviewMessage(event: MessageEvent) {
  const text = previewError(event.data, key);
  if (text === undefined || !ws.value || event.source !== frame.value?.contentWindow) return;
  const next = recordError(ws.value, text);
  if (next === ws.value) return;
  ws.value = next;
  void saveWorkspace(next);
}

async function library(name: Library): Promise<string> {
  const response = await fetch(`${import.meta.env.BASE_URL}vendor/${name}.js`);
  if (!response.ok) throw new Error(`The ${name} library is missing from this copy of Knowsis.`);
  return response.text();
}

const newId = () => `p-${Date.now().toString(36)}`;

// Shows a site that has just changed, runs it, saves it and leaves `next` in the chat box.
async function adopt(workspace: Workspace, next: string) {
  ws.value = workspace;
  running.value = true;
  loads.value++;
  message.value = next;
  await saveWorkspace(workspace);
  saved.value = await listWorkspaces();
}

async function send() {
  const text = message.value.trim();
  if (!text || busy.value) return;
  busy.value = true;
  error.value = undefined;
  try {
    const current = ws.value ?? newWorkspace(newId(), text.slice(0, 60));
    const { workspace, problems } = await codeTurn(await gateway(), current, text, library);
    if (problems.length) {
      error.value = `The coder broke the rules for a site twice, so nothing changed. Try again or reword it.\n${problems.join('\n')}`;
      return;
    }
    await adopt(workspace, '');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

// A template opens as a new site with its message in the chat box, for the person to edit and send.
async function useTemplate(card: TemplateCard) {
  if (busy.value) return;
  busy.value = true;
  error.value = undefined;
  try {
    // Every template's message ends with "My notes:", so notes typed before picking it land there.
    await adopt(await openTemplate(await loadTemplate(card), newId(), library), card.prompt + message.value.trim());
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

const dialog = ref<InstanceType<typeof PublishDialog>>();
const repo = ref('');
const publishBusy = ref<string>();
// A publish belongs to the site it started on: the person may close the dialog and open another site while it runs.
const publishError = ref<{ id: string; message: string }>();
const published = ref<{ id: string; url: string; building: boolean }>();

function open(id: string) {
  ws.value = saved.value.find((w) => w.id === id);
  running.value = false;
  loads.value++;
  error.value = undefined;
}

function start() {
  ws.value = undefined;
  message.value = '';
  error.value = undefined;
}

// The published files are the workspace's own, with an import map in place of the preview's bridge and policy.
const site = () => Object.entries(siteFiles(files.value)).map(([path, content]) => ({ path, content }));
// A repository name takes ASCII letters, digits and dashes. It ends with the site's own id, so two sites never share a
// repository by default, whatever their titles.
const siteName = () => [ws.value!.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, ''), ws.value!.id].filter(Boolean).join('-');

// The site the open dialog is for. The dialog's close event arrives after the click, by which time the person may have picked another site.
let dialogSite = '';

function openPublish() {
  dialogSite = ws.value!.id;
  repo.value = ws.value!.repo ?? siteName();
  dialog.value?.open();
}

// The dialog showed its site's error, so it is spent. Another site's error stays for when the person opens that site.
function seenPublishError() {
  if (publishError.value?.id === dialogSite) publishError.value = undefined;
}

async function publishPages() {
  const name = repo.value;
  if (!name) return;
  // The site keeps the repository, so the next Publish, after a reload too, offers it and not a new repository.
  const current = { ...ws.value!, repo: name };
  const id = current.id;
  const files = site();
  ws.value = current;
  publishError.value = undefined;
  await saveWorkspace(current);
  saved.value = await listWorkspaces();
  try {
    publishBusy.value = 'Signing in to GitHub…';
    const owner = await githubLogin(publishing.token);
    const status = await publishToPages(publishing.token, { owner, repo: name, description: 'A site made with Knowsis', files }, (text) => (publishBusy.value = text));
    published.value = { id, url: pagesUrl(owner, name, ''), building: status === 'building' };
    if (ws.value?.id === id) dialog.value?.close();
  } catch (e) {
    publishError.value = { id, message: e instanceof Error ? e.message : String(e) };
  } finally {
    publishBusy.value = undefined;
  }
}

function downloadZip() {
  download(`${siteName()}.zip`, new Blob([siteZip(site(), 'site').slice()], { type: 'application/zip' }));
}
</script>

<template>
  <header class="head">
    <div>
      <p class="crumbs"><span>Playground</span></p>
      <h1>{{ ws?.title ?? 'Playground' }}</h1>
      <p class="lede">
        Describe a game or a study tool in plain English. {{ describeChoice(roles.coder) }} writes a small site that runs in a sandboxed preview, and you change it by chatting.
      </p>
    </div>
    <div class="actions">
      <select v-if="saved.length > 1" class="select" aria-label="Saved sites" :value="ws?.id" @change="open(($event.target as HTMLSelectElement).value)">
        <option v-for="w in saved" :key="w.id" :value="w.id">{{ w.title }}</option>
      </select>
      <button v-if="'index.html' in files" class="btn btn-primary" type="button" :disabled="busy" @click="openPublish">Publish</button>
      <button v-if="ws" class="btn" type="button" @click="start">New site</button>
    </div>
  </header>
  <p v-if="published && published.id === ws?.id" class="inset" role="status">
    Published at <a :href="published.url" target="_blank" rel="noopener">{{ published.url }}</a><template v-if="published.building">; GitHub Pages is still building, so the link works in a few minutes</template>.
  </p>

  <p v-if="!anyConnection" class="inset">The coder needs a model. Add a key or a local model in <RouterLink to="/connections">AI connections</RouterLink>.</p>

  <div class="pg">
    <div class="sheet preview" :class="{ empty: !('index.html' in files) }">
      <iframe v-if="'index.html' in files && running" ref="frame" :key="loads" title="Site preview" sandbox="allow-scripts" :srcdoc="preview"></iframe>
      <p v-else-if="'index.html' in files" class="pad"><button class="btn" type="button" @click="running = true">Run the site</button></p>
      <div v-else class="gallery">
        <p class="muted pad">The site appears here as soon as the coder has written it.</p>
        <section aria-labelledby="gallery-h">
          <h2 id="gallery-h" class="pad">Or start from a template</h2>
          <ul class="rows">
            <li v-for="card in TEMPLATES" :key="card.id" class="row">
              <span class="what"><b>{{ card.title }}</b><span class="meta">{{ card.blurb }}</span></span>
              <button class="btn" type="button" :disabled="busy" @click="useTemplate(card)">Start with {{ card.title }}</button>
            </li>
          </ul>
        </section>
      </div>
    </div>

    <div class="side-col">
      <section class="sheet pad stack" aria-labelledby="chat-h">
        <h2 id="chat-h">Chat</h2>
        <ol v-if="ws?.turns.length" class="turns">
          <li v-for="(turn, i) in ws.turns" :key="i" :class="turn.from">
            <span class="label">{{ turn.from === 'person' ? 'You' : 'Coder' }}</span>
            <p>{{ turn.text }}</p>
          </li>
        </ol>
        <p v-else class="muted">For example: a flashcard page for a list of terms I paste in, or a 3D maze game with a ball.</p>
        <div v-if="ws?.errors.length" class="inset" aria-live="polite">
          <p><b>Console errors in the preview</b></p>
          <ul class="errors"><li v-for="e in ws.errors" :key="e" class="mono">{{ e }}</li></ul>
          <p class="muted small">The coder reads these with your next message.</p>
        </div>
        <p v-if="error" class="err small" role="alert">{{ error }}</p>
        <form class="stack" @submit.prevent="send">
          <label class="field">
            <span>Describe the site or the change</span>
            <textarea v-model="message" class="select" rows="3" :disabled="busy" required></textarea>
          </label>
          <div class="actions"><button class="btn btn-primary" type="submit" :disabled="busy || !anyConnection">{{ busy ? 'Writing the site…' : 'Send' }}</button></div>
        </form>
      </section>

      <section v-if="Object.keys(files).length" class="sheet" aria-labelledby="files-h">
        <h2 id="files-h" class="pad files-h">Files</h2>
        <ul class="rows">
          <li v-for="(text, path) in files" :key="path" class="row">
            <span class="what"><b class="mono path">{{ path }}</b></span>
            <span v-if="path.startsWith('vendor/')" class="tag">vendored</span>
            <span class="tag">{{ kb(text) }}</span>
          </li>
        </ul>
      </section>
    </div>
  </div>

  <PublishDialog
    ref="dialog"
    v-model:repo="repo"
    heading="Publish this site"
    repo-label="Repository for this site"
    zip-note="The site’s files and the steps to publish them yourself, in one ZIP. It also runs from any static web server."
    :busy="publishBusy"
    :error="publishError?.id === ws?.id ? publishError?.message : undefined"
    @publish="publishPages"
    @zip="downloadZip"
    @close="seenPublishError"
  >
    <p class="inset">The site is published as you wrote it, in a public repository. Knowsis does not fact-check it, so check any medical content yourself before you share the link.</p>
  </PublishDialog>
</template>

<style scoped>
/* The title is the first message, which can start with a long link. */
.head h1 { overflow-wrap: anywhere; }
.pg { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); gap: 24px; align-items: start; }
.side-col { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
.preview { height: clamp(360px, 72vh, 760px); overflow: auto; }
.preview.empty { height: auto; min-height: 0; }
.preview iframe { display: block; width: 100%; height: 100%; border: 0; background: #ffffff; }
.stack { display: flex; flex-direction: column; gap: 12px; }
.field { display: flex; flex-direction: column; gap: 6px; font-weight: 600; font-size: 14px; }
/* 16px keeps iOS from zooming the page when the box takes focus. */
.field textarea { padding: 10px; font: 16px/1.4 var(--f-body); resize: vertical; }
.small { font-size: 13.5px; }
.err { color: var(--bad); white-space: pre-line; }
.turns { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; max-height: 40vh; overflow-y: auto; }
.turns li { display: flex; flex-direction: column; gap: 2px; overflow-wrap: anywhere; }
.turns .person p { color: var(--ink-2); }
.errors { margin: 4px 0; padding-left: 18px; font-size: 12.5px; overflow-wrap: anywhere; }
.files-h, .gallery h2 { padding-bottom: 6px; }
.rows { margin: 0; padding: 0; list-style: none; }
.row { padding: 10px 18px; }
.row .what { flex-basis: 120px; }
.gallery .what { flex-basis: 240px; }
.path { overflow-wrap: anywhere; font-weight: 500; }
@media (max-width: 820px) {
  .pg { grid-template-columns: minmax(0, 1fr); }
  .preview { order: -1; height: 56vh; min-height: 320px; }
}
</style>
