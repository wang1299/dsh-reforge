import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { studyChildEnvironment } from './study-bounded-python.js';
import { studyRepository } from './study-owned-path.js';

const inference = z.object({ answer: z.string().max(8192), input: z.number().int().positive(), output: z.number().int().positive() }).strict();
export type Infer = (prompt: string, labels?: string[]) => Promise<z.infer<typeof inference>>;
const architecture = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const runtimeSchema = z.discriminatedUnion('device', [
  z.object({ device: z.literal('cuda'), format: z.literal('nf4'), compute: z.enum(['torch.float16', 'torch.bfloat16']), architecture }).strict(),
  z.object({ device: z.literal('cpu'), format: z.literal('fp32'), compute: z.literal('torch.float32'), architecture }).strict(),
]);
export type ModelRuntime = z.infer<typeof runtimeSchema>;

export function matchRuntime(a?: ModelRuntime, b?: ModelRuntime) {
  if (!a && !b) return 'legacy-unverified' as const;
  if (!a || !b || JSON.stringify(runtimeSchema.parse(a)) !== JSON.stringify(runtimeSchema.parse(b)))
    throw new Error('Different or incomplete model execution settings');
  return a;
}

export async function modelIdentity(model: string, adapter?: string) {
  if (!model) throw new Error('Set REFORGE_MODEL to a local model directory');
  const hash = createHash('sha256');
  for (const dir of adapter ? [model, adapter] : [model]) {
    const files = (await readdir(dir)).filter(name => /\.(safetensors|json|txt|jinja|model)$/.test(name)).sort();
    if (!files.some(name => name.endsWith('.safetensors'))) throw new Error('Missing safe weights');
    for (const file of files) {
      const part = createHash('sha256');
      for await (const chunk of createReadStream(join(dir, file))) part.update(chunk);
      hash.update(JSON.stringify([file, part.digest('hex')]));
    }
  }
  return hash.digest('hex');
}

function settings(root: string, model: string) {
  if (!model || !process.env.REFORGE_ML_PYTHON) throw new Error('Set REFORGE_ML_PYTHON and a local model path');
  return { python: process.env.REFORGE_ML_PYTHON, script: join(studyRepository, 'scripts/repair-local.py'),
    options: { cwd: root, windowsHide: true, env: { ...studyChildEnvironment(root),
      HF_HOME: root, TORCH_HOME: root, HF_HUB_OFFLINE: '1', PYTHONUTF8: '1', HF_HUB_DISABLE_PROGRESS_BARS: '1' } } };
}

export async function withLocalModel<T>(root: string, model: string, use: (infer: Infer, runtime: ModelRuntime) => Promise<T>, adapter?: string) {
  const { python, script, options } = settings(root, model);
  const child = spawn(python, ['-I', '-B', '-u', '-X', 'utf8', script, 'serve', resolve(model), ...(adapter ? ['--adapter', resolve(adapter)] : [])], options);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const done = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.stdout.destroy());
  child.stderr.resume();
  async function read() {
    const timer = setTimeout(() => child.kill(), 180000);
    try {
      const line = await lines.next();
      if (line.done || Buffer.byteLength(line.value) > 32768) throw new Error('Offline model response unavailable');
      return JSON.parse(line.value);
    } finally { clearTimeout(timer); }
  }
  try {
    const ready = await read();
    if (ready.ready !== true) throw new Error('Worker unavailable');
    const runtime = runtimeSchema.parse(ready.runtime);
    console.log('Offline worker', JSON.stringify(runtime));
    let queue = Promise.resolve();
    const infer: Infer = (prompt, labels) => {
      const next = queue.then(async () => {
        child.stdin.write(JSON.stringify({ prompt, labels }) + '\n');
        const result = inference.parse(await read());
        if (labels && !labels.includes(result.answer)) throw new Error('Unrecognized action');
        return result;
      });
      queue = next.then(() => {});
      queue.catch(() => {});
      return next;
    };
    return await use(infer, runtime);
  } finally { child.stdin.end(); child.kill(); await done; }
}

export interface TrainingRow { split: 'train'; accepted: true; prompt: string; completion: string }
export async function trainAdapter(root: string, model: string, rows: TrainingRow[], steps: number) {
  const { python, script, options } = settings(root, model);
  const child = spawn(python, ['-I', '-B', '-u', '-X', 'utf8', script, 'train', resolve(model),
    '--adapter', join(root, 'adapter'), '--steps', String(steps)], { ...options, stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin!.on('error', () => {});
  const status = new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('close', done); });
  child.stdin!.end(JSON.stringify(rows));
  if (await status !== 0) throw new Error('Training failed. Preserve the run for inspection.');
}
