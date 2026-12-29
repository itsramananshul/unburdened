// Wires a WorkerContext from config + environment. Secrets are read only from the
// environment variables named in the config and are never returned in errors or logs.

import { withBulwarkEnv, type AppConfig, type EnvMap } from '../config.ts';
import { createProvider } from '../classify/provider.ts';
import { createMailStore } from '../backends/index.ts';
import { Store } from '../store/store.ts';
import { createWorkerContext, type WorkerContext } from './context.ts';

export interface BuildContextOptions {
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Backend warnings, e.g. a refused removal on IMAP. */
  onWarn?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function buildContext(config: AppConfig, env: EnvMap, opts: BuildContextOptions = {}): WorkerContext {
  const effectiveConfig = withBulwarkEnv(config, env, (message) => {
    if (opts.onWarn) opts.onWarn(message);
    else console.warn(`warning: ${message}`);
  });
  // Validate AI settings and read secrets before opening any resources.
  const provider = createProvider(effectiveConfig.ai, env);
  const mail = createMailStore(effectiveConfig, env, {
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.onWarn ? { onWarn: opts.onWarn } : {}),
  });
  const store = new Store(effectiveConfig.worker.dbPath);
  return createWorkerContext({
    config: effectiveConfig,
    mail,
    store,
    provider,
    env,
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
  });
}
