import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../src/domain.js';
import { RepairMailbox } from '../src/repair-mailbox.js';
import { ownedStudyPath } from './study-owned-path.js';

type Recipient = Parameters<RepairMailbox['claim']>[1];

/** Trusted local scheduler; the model never supplies a path, digest or final status. */
export async function checkpoint<T>(root: string, mailbox: RepairMailbox, key: string, role: Recipient,
  request: unknown, work: () => Promise<T>, accepted?: (output: T) => boolean): Promise<T> {
  const input = digest(JSON.stringify([role, key, request]));
  const previous = mailbox.enqueue(key, role, input);
  const path = join(root, key + '.receipt.json');
  if (previous.result) {
    await ownedStudyPath(path);
    if ((await stat(path)).size > 32768) throw new Error('Exceeded artifact limit');
    const bytes = await readFile(path, 'utf8');
    mailbox.verify(key, bytes);
    const restored = JSON.parse(bytes);
    if (restored.input !== input || restored.status !== previous.status) throw new Error('Mismatched checkpoint');
    return restored.output;
  }
  const claim = mailbox.claim(key, role);
  if (!claim) throw new Error('Unconfirmed effect: reconcile before resuming ' + key);
  const output = await work();
  const status = accepted ? accepted(output) ? 'passed' : 'failed' : 'completed';
  const bytes = JSON.stringify({ input, output, status });
  if (Buffer.byteLength(bytes) > 32768) throw new Error('Exceeded artifact limit');
  await writeFile(await ownedStudyPath(path, true), bytes, { flag: 'wx', mode: 0o600 });
  mailbox.acknowledge(claim, { status, result: digest(bytes) });
  return output;
}
