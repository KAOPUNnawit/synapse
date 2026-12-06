<script setup lang="ts">
import { describeChoice } from '@knowsis/ai/catalog';
import { ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute } from 'vue-router';
import { anyConnection, preset, roles } from './ai.ts';
import { detectCompanion, local } from './companion.ts';

// Flags still waiting for a Review across saved handouts, refreshed on every screen change.
const route = useRoute();
const waiting = ref(0);
watch(
  () => route.fullPath,
  async () => {
    void detectCompanion();
    const { listJobs } = await import('./jobs.ts');
    const jobs = await listJobs();
    waiting.value = jobs.reduce((n, j) => n + j.flags.filter((f) => !j.reviews.some((r) => r.flagId === f.id)).length, 0);
  },
  { immediate: true },
);

const main = [
  { to: '/', label: 'Library' },
  { to: '/lecture', label: 'Lecture' },
  { to: '/tutoring', label: 'Peer Tutoring Studio' },
  { to: '/handout', label: 'Handout Pro Max' },
  { to: '/playground', label: 'Playground' },
  { to: '/review', label: 'Review' },
];
</script>

<template>
  <div class="app">
    <aside class="side" aria-label="Knowsis">
      <div class="brand">
        <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
          <path d="M1.5 11h4" />
          <path d="M5.5 6.5a4.5 4.5 0 0 1 0 9" />
          <path d="M16.5 6.5a4.5 4.5 0 0 0 0 9" />
          <path d="M16.5 11h4" />
          <circle cx="11" cy="11" r="0.9" fill="currentColor" stroke="none" />
        </svg>
        Knowsis
      </div>
      <RouterLink class="btn btn-primary" to="/handout">New material</RouterLink>
      <nav class="nav" aria-label="Main">
        <RouterLink v-for="item in main" :key="item.to" :to="item.to">
          {{ item.label }}<span v-if="item.to === '/review' && waiting" class="count">{{ waiting }}</span>
        </RouterLink>
      </nav>
      <div class="model">
        <template v-if="anyConnection">
          <span class="eyebrow">Preset · {{ preset.name }}</span>
          <span>{{ describeChoice(roles.writer) }} writes</span>
          <span>{{ describeChoice(roles.verifier) }} checks</span>
        </template>
        <template v-else>
          <span class="eyebrow">No AI connected yet</span>
          <span>Add a key or a local model to start.</span>
        </template>
        <span class="mode" :class="{ on: local.version }">{{ local.version ? `Knowsis Local · Companion ${local.version}` : 'Knowsis Web' }}</span>
        <RouterLink to="/connections">AI connections</RouterLink>
      </div>
    </aside>
    <main class="main">
      <div class="wrap">
        <!-- The Review screen loads its handout once, so another handout mounts it again. -->
        <RouterView :key="route.name === 'review' ? route.fullPath : ''" />
      </div>
    </main>
  </div>
</template>

<style scoped>
.mode { margin-top: 6px; font: 500 11.5px var(--f-mono); letter-spacing: 0.04em; color: var(--ink-2); }
.mode.on { color: var(--ok); }
</style>
