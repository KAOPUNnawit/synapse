import { defineConfig, devices } from '@playwright/test';

// Screens are checked at desktop and phone width against the dev server; model APIs are mocked per test.
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: 'http://localhost:5173/knowsis/', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    // Safari Private Browsing is a WebKit context with no stored state, which is what every Playwright context is.
    { name: 'webkit', use: { ...devices['iPad (gen 11)'] }, testMatch: /private-browsing/ },
  ],
  webServer: { command: 'pnpm exec vite --port 5173 --strictPort', url: 'http://localhost:5173/knowsis/', reuseExistingServer: !process.env.CI },
});
