import { defineConfig, devices } from '@playwright/test';

const here = new URL('.', import.meta.url).pathname;

export default defineConfig({
  testDir: './e2e',
  timeout: 15000,
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  webServer: [
    {
      command: 'npm run dev',
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      timeout: 30000,
      cwd: here,
    },
    {
      // Second dev server with auth turned on, for the login-page specs.
      // supabase.test never resolves: the specs mock every Supabase call.
      // Uncommon port, and never reused: a plain `npm run dev` that drifted
      // off a busy 5173 must not be mistaken for this auth-enabled server.
      command: 'npm run dev -- --port 5199 --strictPort',
      url: 'http://localhost:5199',
      reuseExistingServer: false,
      timeout: 30000,
      cwd: here,
      env: {
        VITE_SUPABASE_URL: 'https://supabase.test',
        VITE_SUPABASE_ANON_KEY: 'test-anon-key',
      },
    },
  ],
  projects: [
    {
      name: 'chromium',
      testIgnore: /auth-enabled\//,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'auth-enabled',
      testMatch: /auth-enabled\/.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:5199' },
    },
  ],
});
