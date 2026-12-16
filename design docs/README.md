# Design docs

The two designs of the **Meridian One** project, as a project is assessed: one
platform described across two documents, neither complete on its own.

| File | Doc ID | Pages | What it is |
|---|---|---|---|
| `MO-SAD-001_Meridian_One_Unified_Solution_Architecture.pdf` | MO-SAD-001 v1.0 | 11 | The platform end to end — commerce, embedded finance, clinic care. Domain services, integration, data, security, infrastructure, ADRs, risks. |
| `MO-DAS-002_Meridian_One_Data_AI_Security_Platform.pdf` | MO-DAS-002 v1.0 | 6 | The companion. Data modelling, the streaming backbone, CQRS and saga, the ML and generative-AI estate, data protection, security operations. |

Both are fictional and say so. Neither carries a compliance verdict — that is
what the engine is for.

## Why two

MO-SAD-001 treats the data platform, the model estate and the security
operating model as summary concerns. MO-DAS-002 takes them in detail. So a
clause about data modelling, event ordering, GPU compute or generative AI is
answered **only** in the second document, and a clause about the Legacy Order
Hub or the clinic integrations **only** in the first.

That is the point of the pair. A single-design run cannot test whether the
engine reaches a clause answered in the other document; this pair can.

They also **disagree on one fact**, deliberately. MO-SAD-001 §9 records the
analytics account as sitting outside the landing zone with incomplete
guardrails; MO-DAS-002 §9 records it as migrated into the landing zone in
October 2026, superseding MO-ADR-006. Two documents of one project drift — that
is what real estates do, and `INF-001` and `SEC-022` are where the engine has to
say so rather than quietly believe whichever it read last.

## Uploading them

Both go into **one project**, each uploaded as *Design to assess*, with the
project's design relationship left as **components** — not `alternatives`.

- `components` — one system described by several documents. One finding per
  clause, across all of them. This is what the answer key assumes.
- `alternatives` — competing candidate designs, each judged separately. Findings
  are written per clause *per design*, which the scorer cannot key on: it
  collides on `clauseRef` and silently keeps the last of each.

A design still parsing is left out of the run and named in the run's note, so
wait for both to reach `ready` before pressing assess.

**Mode.** A project run with more than one design always assesses by **search**,
never by reading the whole document — see `_resolve_mode` in
`Workers/aidp/stages/analyse.py`. Scores from this pair are therefore not
comparable with the single-design whole-document runs. Each design is still read
whole, one at a time, by the absent re-read.

## Answer keys

In `samples/`, not here:

- `MERIDIAN_ANSWER_KEY.md` — MO-SAD-001 alone, 170 rows, 24 must-get.
- `MERIDIAN_PROJECT_ANSWER_KEY.md` — both designs, 170 rows, 32 must-get.

```bash
cd AIDP
npx tsx --env-file=.env.local scripts/score-run.mts <runId> MERIDIAN_PROJECT_ANSWER_KEY.md
```

Keep scoring the single-design key too. The project key has only two `absent`
rows against the single key's thirteen, so it is the weaker test of that verdict.
