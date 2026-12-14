import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, hashSchema } from './domain.js';

const name = z.string().regex(/^[a-z0-9_-]{1,64}$/);
const role = z.enum(['planner', 'worker', 'reviewer']);
type Role = z.infer<typeof role>;
const job = z.object({ key: name, role, input: hashSchema, token: z.string().uuid() }).strict();
type Claim = z.infer<typeof job>;
const acknowledgement = z.object({ result: hashSchema, status: z.enum(['passed', 'failed', 'completed']) }).strict();
type Ack = z.infer<typeof acknowledgement>;

/** One private sidecar per campaign. No credentials, task bodies or tool transcripts. */
export class RepairMailbox {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, role TEXT NOT NULL, input TEXT NOT NULL, token TEXT, result TEXT, status TEXT NOT NULL)");
  }
  close() { this.db.close(); }
  enqueue(key: string, recipient: Role, input: string) {
    name.parse(key); role.parse(recipient); hashSchema.parse(input);
    this.db.prepare("INSERT OR IGNORE INTO jobs(key,role,input,status) VALUES(?,?,?,'ready')").run(key, recipient, input);
    const saved = this.inspect(key);
    if (saved.role !== recipient || saved.input !== input) throw new Error('Idempotency key bound to another request');
    return saved;
  }
  inspect(key: string) {
    const row = this.db.prepare('SELECT key,role,input,status,result FROM jobs WHERE key=?').get(name.parse(key));
    return z.object({ key: name, role, input: hashSchema, result: hashSchema.nullable(),
      status: z.enum(['ready', 'inflight', 'passed', 'failed', 'completed']) }).parse(row);
  }
  claim(key: string, recipient: Role): Claim | null {
    const claim = this.db.prepare("UPDATE jobs SET token=?,status='inflight' WHERE key=? AND role=? AND status='ready' RETURNING key,role,input,token")
      .get(randomUUID(), name.parse(key), role.parse(recipient));
    return claim ? job.parse(claim) : null;
  }
  acknowledge(claim: Claim, receipt: Ack) {
    job.parse(claim); acknowledgement.parse(receipt);
    const { changes } = this.db.prepare("UPDATE jobs SET status=?,result=? WHERE key=? AND role=? AND input=? AND token=? AND status='inflight'")
      .run(receipt.status, receipt.result, claim.key, claim.role, claim.input, claim.token);
    if (!changes) throw new Error('Stale claim or duplicate acknowledgement');
  }
  /** A crash can leave a task inflight. Only a host-validated receipt can close it. */
  reconcile(key: string, input: string, receipt: Ack) {
    const current = this.inspect(key);
    if (current.input !== input || current.status !== 'inflight') throw new Error('Unmatched effect');
    acknowledgement.parse(receipt);
    const update = this.db.prepare("UPDATE jobs SET status=?,result=? WHERE key=? AND input=? AND status='inflight'")
      .run(receipt.status, receipt.result, key, input);
    if (!update.changes) throw new Error('Concurrent reconciliation');
  }
  /** Offloaded artifacts may be read only by their recorded digest. */
  verify(key: string, bytes: string) {
    const row = this.inspect(key);
    if (!row.result || digest(bytes) !== row.result) throw new Error('Missing or changed checkpoint');
    return row;
  }
}
