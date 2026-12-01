import type { AppConfig } from '../config.js';
import type { Stores } from '../db/stores.js';
import type { GitEngine } from '../git/types.js';
import type { SecretBox } from '../security/crypto.js';
import type { GiteaBackupService } from './giteaBackupService.js';
import type { Mailer } from './mailer.js';
import type { Scheduler } from './scheduler.js';
import type { SyncService } from './syncService.js';

/**
 * Everything the HTTP layer and the background services share. Created once in
 * `src/server/index.ts` (and by the API tests with fakes).
 */
export interface AppContext {
  config: AppConfig;
  stores: Stores;
  secretBox: SecretBox;
  engine: GitEngine;
  mailer: Mailer;
  syncService: SyncService;
  giteaService: GiteaBackupService;
  scheduler: Scheduler;
}
