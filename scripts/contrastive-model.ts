import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { studyChildEnvironment } from './study-bounded-python.js';

export async function openChoiceModel(python: string, temp: string) {
  const path = fileURLToPath(new URL('../../scripts/contrastive-model.py', import.meta.url));
  const worker = spawn(python, ['-I','-B','-u',path], { windowsHide: true, cwd: temp,
    env: { ...studyChildEnvironment(temp), HF_HOME: temp, TORCH_HOME: temp, HF_HUB_OFFLINE: '1' }, stdio: ['pipe','pipe','inherit'] });
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  // An absent interpreter also closes stdout. Always settle the reader and cancel on timeout.
  worker.once('error', () => worker.stdout.destroy());
  worker.stdin.on('error', () => {});
  async function next(ms: number) {
    const timer = setTimeout(() => worker.kill(), ms);
    try { const line = await lines.next(); assert(!line.done && line.value.length < 1024, 'Local inference worker exited'); return JSON.parse(line.value); }
    finally { clearTimeout(timer); }
  }
  try {
    const ready = await next(180000); assert(ready.ready === true);
    const tokens: number[] = [];
    async function score(prompt: string, options: string[]) {
      assert(Buffer.byteLength(prompt) < 8192 && options.length && options.length <= 8);
      worker.stdin.write(JSON.stringify({ prompt, options })+'\n');
      const result = await next(30000);
      assert(Number.isInteger(result.choice) && result.choice >= 0 && result.choice < options.length
        && Number.isInteger(result.inputTokens) && result.inputTokens > 0 && result.inputTokens <= 1024);
      const logits: number[] = result.logits;
      assert(Array.isArray(logits) && logits.length === options.length && logits.every(Number.isFinite)
        && logits.indexOf(Math.max(...logits)) === result.choice, 'Invalid constrained model scores');
      tokens.push(result.inputTokens);
      return { choice: result.choice as number, logits, inputTokens: result.inputTokens as number };
    }
    return { device: String(ready.device), weights: String(ready.weights), tokens, score,
      async choose(prompt: string, options: string[]) { return (await score(prompt,options)).choice; },
      close() { worker.stdin.end(); worker.kill(); } };
  } catch (error) { worker.kill(); throw error; }
}
