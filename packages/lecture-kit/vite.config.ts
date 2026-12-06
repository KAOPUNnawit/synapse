import { defineConfig } from 'vite';

// One ES module with no dependencies, for a page that has no bundler.
export default defineConfig({ build: { lib: { entry: 'src/index.ts', formats: ['es'], fileName: 'lecture-kit' } } });
