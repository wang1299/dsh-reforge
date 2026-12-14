import { studyAdmissionContract, type StudyAdmissionDiagnostic } from './study-admission-contract.js';

export type Failure = 'admission' | 'behavior' | 'conflict' | 'duplicate' | 'transient' | 'unknown';
export type Recovery = { action: 'stop' | 'replan' | 'withdraw' | 'retry'; guidance: string; delayMs: number };

export function recoverRepair(failure: Failure, remaining: number, diagnostic?: StudyAdmissionDiagnostic,
  failedTests: string[] = [], retries = 0): Recovery {
  const stop = (guidance: string): Recovery => ({ action: 'stop', guidance, delayMs: 0 });
  if (failure === 'unknown') return stop('Reconcile the previous operation before any further work.');
  if (!Number.isSafeInteger(remaining) || remaining <= 0) return stop('Attempt budget exhausted.');
  if (failure === 'transient') return !Number.isSafeInteger(retries) || retries < 0 || retries >= 2 ? stop('Retry limit reached.')
    : { action: 'retry', guidance: 'Retry a confirmed no-effect operation.', delayMs: 250 * 2 ** retries };
  if (failure === 'conflict') return { action: 'withdraw', guidance: 'Remove the conflicting reference. Use the current contract or ask for clarification.', delayMs: 0 };
  if (failure === 'duplicate') return stop('Identical patch already checked. Repeating it cannot resolve the same failure.');
  const contract = studyAdmissionContract();
  const rejected = contract.read(diagnostic);
  const tests = failedTests.filter(t => /^test_[a-zA-Z0-9_]{1,80}$/.test(t)).slice(0, 8);
  const guidance = failure === 'admission'
    ? 'Rejected by the Python validator: ' + (rejected ? rejected.rule + ' (' + rejected.node + ')' : 'invalid code') + '. ' + contract.allowedSubset
    : 'Failing checks: ' + tests.join(', ') + '. Compare every branch to the stated contract. Find a counterexample to your previous change and revise only the faulty condition or ordering.';
  return { action: failure === 'admission' ? 'retry' : 'replan', guidance, delayMs: 0 };
}
