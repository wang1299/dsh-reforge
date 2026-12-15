# DSH-Reforge documentation

These features ship in `0.1.0-alpha.3`. [Run the repair Agent and semantic replay from the tarball](releases/v0.1.0-alpha.3.md).

- [Review and revalidate repair memories](memory-maintenance.md#english). Inspect sources and shared evidence in a read-only report. After a committed code change, the owner can request a replay of the original tests.
- [Run the acceptance-driven repair Agent](../examples/repair-agent/README.md#english). Scripted model responses drive real tools, bounded replanning and independent tests without provider calls.
- [Compare local semantic admission policies](evaluation/semantic-memory-v1.md#english). On the offline single-candidate evaluation, intent gating removed 11 false offers and lost two positives compared with cosine alone.
- [Enable source-preserving context planning](agent-context.md) to fit cited facts within a byte budget. In the [frozen comparison](evaluation/context-packing-v1.md#english), MMR covered fewer relevant facets than source order.

Source-only repair experiments compare the same editor on [synthetic regressions](evaluation/repair-search.md) and [public Python tasks](evaluation/public-repair.md#english). Model-guided search passed 12 more regressions and five fewer public tasks than direct generation.

The [live memory study](evaluation/benefit-live-20261109.md#english) recorded 10/12 for each arm and 42 actual requests, with no observed acceptance benefit. The unpublished [report reader](evaluation/study-report-view.md#english) can inspect a local report without uploads or model calls.

Engineering result: [48.7% lower local guard-check P50 with per-observation data](evaluation/runtime-freeze-performance.md#english). This measures the public Node closure, not model latency or task-quality benefit. The source workbench now explains timing boundaries.

Authorized-study source entry: [frozen plans, one-shot grants, isolated credentials and bounded acceptance](evaluation/authorized-benefit-study.md#english). Full fake-provider qualification is separate from real-model results; paid execution requires a fresh reviewed plan and budget.

Bounded repair study: [actual AgentLoop, independent acceptance and at most one repair turn](evaluation/bounded-repair-controller.md#english). Scripted controller rehearsal only; no real-model benefit or live spending authorization.

T061 preparation snapshot: [six new task contracts, independent controls and actual scripted memory exposure](evaluation/benefit-preparation-v1.md#english). This earlier zero-HTTP stage is distinct from the later authorized-study entry above; no real-model repair or benefit result is implied.

Source-only task flow: [inspect file facts, declare version-specific prerequisites, preview and submit the current task](evaluation/owner-intake-v1.md#english). Includes an actual AgentLoop zero-paid-API harness, bounded recovery and explicit limits; it is separate from the published alpha.2 package and real task-benefit evaluation.

Project facts: [real-file preview, explicit goals and complete five-arm comparison](evaluation/project-facts-v1.md#english). Supports32/48 inputs;96/96 agreement is conditional on successful projection. Wrong offers9→0 with extra target/goal inputs, correct offers7→11 while coverage falls33.3%→22.9%; not default DSH or Agent benefit.

Read-only inspector: [screenshots, scoped interaction comparison and runnable zero-model demo](evaluation/reference-inspector.md#english). Local search, outcome filters and candidate details use the existing bounded state; scripted clicks are not human or Agent benefit.

Applicability prototype: [evidence-bound contracts and three-state rejection](evaluation/applicability-v1.md#english). On48 synthetic holdout queries, wrong offers13→1 with extra authored task facts; precision45.8%→92.3%, coverage50%→27.1%. Not natural-language extraction or default DSH rollout.

Developer evaluation: [frozen retrieval comparison, per-query explanations and index performance](evaluation/retrieval-v2.md#english). Offline synthetic results are separate from downstream Agent benefit.

Live integration: [bounded workbench decisions and three-arm service-chain measurements](evaluation/live-retrieval.md#english). Every request rechecks eligibility; the text policy is unchanged.

Multilingual prototype: [120-query BM25/dense/hybrid comparison and complete errors](evaluation/retrieval-v3.md#english). Local vectors improve synthetic positive recall but retain substantial wrong offers; default DSH is unchanged.

Actual results: [automatic learning and all pilot metrics](evaluation/t049-20261104/README.md). The real-model automatic path passed; both retrieval arms abstained on held-out tasks, so no memory-treatment effect was measured.

[中文](index.md) · [Version and release status](release-status.md)

Start with the video, run the same case, configure read-only access, authorize learning separately, then inspect the results. Source verification, automatic-loop execution and future-task benefit are different kinds of evidence.

| Goal | Read |
|---|---|
| See the experience | [Two-minute video and acceptance notes](demos/first-task.en.md) |
| Run the same project without model charges | [Complete customer-form example](../examples/customer-form/README.en.md) |
| Configure and verify each first-use step | [Quickstart](getting-started/quickstart.en.md) |
| Install and authorize automatic learning | [Installation guide (Chinese)](installation.md) |
| Check exact host support | [Version matrix](dsh-version-matrix.md) |
| Troubleshoot common problems | [Bilingual FAQ](faq.md) |
| Upgrade, retain data and recover safely | [Data operations](maintenance.md) |
| Understand evidence limits | [Requirements](product.md), [real-model pilot protocol](evaluation/real-model-pilot.md), [earlier evaluation](development/T008c-acceptance.md) |
| Inspect study cost reservations and stop rules | [Offline accounting guard; no live authorization or new budget](evaluation/study-cost-guard.md#english) |
| Exercise the official SDK and shared controller | [Loopback wiring, cancellation and historical graph preservation](evaluation/official-sdk-wire.md#english) |
| Review a frozen paid-study plan before authorizing it | [One-plan authority and full zero-fee qualification (source)](evaluation/authorized-benefit-study.md#english) |
| Participate or report an issue | [External pilot](community/pilot.md), [issue forms](https://github.com/wang1299/dsh-reforge/issues/new/choose), [security reporting](../SECURITY.md) |
| Make a first contribution | [Contributing](../CONTRIBUTING.md), [newcomer tasks](community/newcomers.md) |

Development: [Architecture](architecture.md) · [ADRs](decisions) · [Readiness tracker](tasks/T046-public-readiness.md) · [Development status](development/status.md) · [Historical roadmap](roadmap.md) · [Changelog](../CHANGELOG.md). Historical reports describe their own versions and are not current installation instructions.
