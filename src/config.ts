import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { snapshot } from './repository.js';
import { Store } from './store.js';
import { EvolveService } from './service.js';
import { extractionPolicySchema } from './extraction-domain.js';
import { legacyConfigEnvironment } from './legacy.js';
import { memoryContextSchema } from './agent-context.js';
import { activeRankerConfigSchema } from './active-memory-ranker.js';
import { repairApprovalsSchema } from './repair-demonstration.js';

export const configSchema = z.object({
  repoRoot: z.string().min(1), dataDir: z.string().min(1).optional(),
  executionTrusted: z.boolean().default(false), shareWithModel: z.boolean().default(false),
  backgroundVerification: z.boolean().default(false),
  automaticLearning: z.boolean().default(false),
  extraction: extractionPolicySchema.optional(),
  memoryContext: memoryContextSchema.optional(),
  activeLookup: z.object({ mode: z.literal('after-failure'), lexical: z.literal('failure-fields').optional(),
    ranker: activeRankerConfigSchema.optional(), approvedRepairExamples: repairApprovalsSchema.optional() }).strict().refine(c => !(c.lexical && c.ranker),
    'Select one after-failure retrieval policy').optional(),
  acceptanceDir: z.string().min(1).optional(), python: z.string().min(1).default('python'),
  regressionPath: z.string().min(1).default('tests'), timeoutMs: z.number().int().min(100).max(120000).default(15000),
}).strict().refine(c => !c.automaticLearning || c.executionTrusted && c.backgroundVerification && c.shareWithModel && c.extraction !== undefined && c.acceptanceDir !== undefined,
  'Automatic learning requires explicit execution, background verification, sharing, extraction and independent acceptance configuration')
  .refine(c => !c.activeLookup || c.executionTrusted && c.shareWithModel && c.acceptanceDir !== undefined,
    'Active lookup requires executionTrusted, shareWithModel and an independent acceptanceDir');
export type Config = z.input<typeof configSchema>;
export function environmentConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const current = env.DSH_REFORGE_CONFIG; const legacy = env[legacyConfigEnvironment];
  if (current && legacy && realpathSync.native(resolve(current)) !== realpathSync.native(resolve(legacy))) throw new Error('Current and legacy configuration variables select different files');
  const path = current || legacy;
  return path ? loadConfig(path) : { repoRoot: process.cwd() };
}
export function loadConfig(path: string): Config { return configSchema.parse(JSON.parse(readFileSync(path, 'utf8'))); }
export function createService(input: Config): { service: EvolveService; config: z.output<typeof configSchema> } {
  const config = configSchema.parse(input); const repoRoot = resolve(config.repoRoot);
  const current = snapshot(repoRoot);
  const dataDir = config.dataDir ? resolve(config.dataDir) : join(homedir(), '.dsh', 'evolve', current.scope.repoId);
  const store = new Store(join(dataDir, 'evolve.sqlite'));
  const service = new EvolveService(store, repoRoot, {
    trusted: config.executionTrusted, python: config.python,
    acceptanceDir: config.acceptanceDir ? resolve(config.acceptanceDir) : join(dataDir, 'acceptance-not-configured'),
    regressionPath: config.regressionPath, timeoutMs: config.timeoutMs,
  }, config.backgroundVerification, config.extraction, config.shareWithModel, config.automaticLearning, undefined, config.memoryContext, config.activeLookup);
  return { service, config };
}
