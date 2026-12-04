import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './runs',
  testMatch: '**/generated.spec.ts',
  respectGitIgnore: false,
  workers: 1,
  use: { trace: 'retain-on-failure' },
});
