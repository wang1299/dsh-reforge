# ADR075 — Rank repair experiences using verified failure fields

Add an opt-in lexical policy to ordinary after-failure lookup. Configure it with `activeLookup.lexical: "failure-fields"`. Select either this policy or the existing neural ranker. Both trial arms require a fresh independent reproduction.

Port the per-field min–max normalization and weighted BM25 fusion from [ExpeRepair's test agent](https://github.com/ExpeRepair/ExpeRepair/blob/5594f2c02c23d2bf204e5db76949425e6d170922/ExpeRepair-v1.0/agents/agent_reproducer.py#L923). Adapt its execution-feedback field to the safe, bounded failed test identifiers already available on each side. Match current identifiers against failed cases from the source verification's baseline. Match the task summary against the experience title and strategy. Prespecify weights of 0.9 for failure and 0.1 for task text for this first comparison, following the upstream feedback-stage weighting. These inputs differ from the upstream traceback and test bodies.

Keep existing source, scope, lexical admission, owner and delivery checks. When there is no distinguishing failure evidence among admitted candidates, use the existing text ranking. Keep identifiers local and use the existing feedback and context budgets. No schema migration.

Require at least one query term present in some but not all candidates' failure fields. BM25 length normalization alone could otherwise promote a shorter test name when every candidate matches the same generic word such as `retry`. Also retain the baseline for a constant field score, missing source identifiers or fewer than two admitted candidates.

For repeated queries, keep one pair of in-memory inverted indexes per service. Bind them to the exact admitted document IDs, text and source failure terms, independent of the previous query order. Larger sets bypass the cache. Compare all resulting scores with rebuilding the two field corpora for every query, and report warm scorer latency separately from DSH latency.

Compare against BM25 in fresh ordinary DSH sessions on the same six previously studied, authored tasks using local Qwen 3B, at most two patch submissions, and the same independent tests. Alternate arm order and count paired gains, losses, abstentions, model calls, tokens and elapsed time. Treat these as regression cases, not a blind sample of future work.
