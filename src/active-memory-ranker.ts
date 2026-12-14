import { spawn } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { hybridCrossDecision, localCrossGate, selectCandidate } from './candidate-memory-ranking.js';

const absolutePath = z.string().min(1).max(4096).refine(path => isAbsolute(path) && !path.includes('\0'));
export const activeRankerConfigSchema = z.object({
  python: absolutePath,
  modelDir: absolutePath,
  timeoutMs: z.number().int().min(100).max(30000).optional(),
  recall: z.enum(['hybrid', 'rrf']).optional(),
}).strict();
export type ActiveRankerConfig = z.infer<typeof activeRankerConfigSchema>;
export interface ActiveRankCandidate { id: string; text: string }
export interface HybridShortlist { lexical: number; dense: number; overlap: number; union: number }
export type ActiveRankResult =
  | { kind: 'selected'; id: string; shortlist?: HybridShortlist }
  | { kind: 'abstained'; reason: 'ambiguous' | 'low_score'; shortlist?: HybridShortlist }
  | { kind: 'aborted' }
  | { kind: 'unavailable'; reason: 'configuration' | 'capacity' | 'runtime' | 'timeout' | 'invalid_scores' | 'busy' };

const worker = fileURLToPath(new URL('../../scripts/candidate-memory-score.py', import.meta.url));
const maxInputBytes = 16384;
const maxOutputBytes = 8192;
// A single DSH process may host multiple conversations. Do not queue private text behind CPU work.
let busy = false;

export async function rankActiveMemory(config: ActiveRankerConfig, query: string, candidates: readonly ActiveRankCandidate[],
  signal?: AbortSignal, lexicalIds?: readonly string[]): Promise<ActiveRankResult> {
  if (signal?.aborted) return { kind: 'aborted' };
  if (!activeRankerConfigSchema.safeParse(config).success) return { kind: 'unavailable', reason: 'configuration' };
  if ((config.recall !== undefined) !== (lexicalIds !== undefined)) return { kind: 'unavailable', reason: 'configuration' };
  if (busy) return { kind: 'unavailable', reason: 'busy' };
  if (!query.trim() || query.length > 1000 || !candidates.length || candidates.length > 12
    || candidates.some(c => !c.id || c.id.length > 96 || !c.text.trim() || c.text.length > maxInputBytes)
    || new Set(candidates.map(c => c.id)).size !== candidates.length
    || (lexicalIds && (lexicalIds.length > 3 || new Set(lexicalIds).size !== lexicalIds.length
      || lexicalIds.some(id => !candidates.some(c => c.id === id))))) return { kind: 'unavailable', reason: 'capacity' };
  // Send exactly two qualified fields per document, even if the caller holds a richer object.
  const input = JSON.stringify({ query, candidates: candidates.map(({ id, text }) => ({ id, text })), ...(lexicalIds && { lexicalIds }),
    ...(config.recall === 'rrf' && { fusion: 'rrf' }) });
  if (Buffer.byteLength(input) > maxInputBytes) return { kind: 'unavailable', reason: 'capacity' };
  busy = true;
  try {
    return await runWorker(config, input, candidates.map(c => c.id), signal, lexicalIds);
  } catch {
    return { kind: 'unavailable', reason: 'runtime' };
  } finally {
    busy = false;
  }
}

function runWorker(config: ActiveRankerConfig, input: string, ids: string[], signal?: AbortSignal, lexicalIds?: readonly string[]): Promise<ActiveRankResult> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { TOKENIZERS_PARALLELISM: 'false', HF_HUB_OFFLINE: '1', OPENBLAS_NUM_THREADS: '1' };
    for (const key of ['SystemRoot', 'WINDIR']) if (process.env[key]) env[key] = process.env[key];
    const child = spawn(config.python, ['-I', '-B', worker, 'live-rank', config.modelDir], {
      env, cwd: dirname(worker), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stopped: ActiveRankResult | undefined;
    const stop = (result: ActiveRankResult) => {
      if (stopped) return;
      stopped = result;
      if (child.pid !== undefined && child.exitCode === null) child.kill('SIGKILL');
    };
    const cancel = () => stop({ kind: 'aborted' });
    const deadline = setTimeout(() => stop({ kind: 'unavailable', reason: 'timeout' }), config.timeoutMs ?? 15000);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let bytes = 0;
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) stop({ kind: 'unavailable', reason: 'invalid_scores' });
      else chunks.push(chunk);
    });
    child.on('error', () => { stopped ??= { kind: 'unavailable', reason: 'runtime' }; });
    child.stdin.on('error', () => { /* A worker can exit before reading its bounded request. */ });
    child.on('close', code => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      if (stopped) return resolve(stopped);
      if (code !== 0) return resolve({ kind: 'unavailable', reason: 'runtime' });
      try {
        const output = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (lexicalIds) {
          const hybrid = hybridCrossDecision(output?.rows, output?.denseIds, lexicalIds, ids, config.recall === 'rrf');
          if (!hybrid) return resolve({ kind: 'unavailable', reason: 'invalid_scores' });
          const { decision, shortlist } = hybrid;
          return resolve(decision.reason === 'provided' ? { kind: 'selected', id: decision.id, shortlist }
            : { kind: 'abstained', reason: decision.reason, shortlist });
        }
        const decision = selectCandidate(output?.rows, ids, 'cross', localCrossGate);
        if (decision.reason === 'provided') return resolve({ kind: 'selected', id: decision.id });
        if (decision.reason !== 'invalid_scores') return resolve({ kind: 'abstained', reason: decision.reason });
      } catch { /* Malformed or missing model scores may use the lexical fallback. */ }
      resolve({ kind: 'unavailable', reason: 'invalid_scores' });
    });
    child.stdin.end(input);
  });
}
