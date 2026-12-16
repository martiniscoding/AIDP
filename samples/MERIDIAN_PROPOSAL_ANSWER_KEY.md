# Meridian One — standards proposal answer key

What a correct **library proposal** should recover from
`Meridian One Unified Solution Architecture` (MO-SAD-001 v1.0, 11pp, 22 sections)
when the organisation has no standards at all — the run whose
`AssessmentRun.purpose` is `propose_standards`.

**This is not `MERIDIAN_ANSWER_KEY.md`.** That one scores clause verdicts: 170
rows, a design measured against a library that exists. This one scores the
opposite run — no library exists, nothing is measured, and the question is
whether the proposal reconstructs the *shape* of a library this design needs.
A proposal run writes no findings and `totalClauses` is 0; nothing here may be
read as a verdict on the design.

Scored by `AIDP/scripts/score-proposal.mts`.

```
designs/   ← upload as "Design to assess", with no reference standards present
  MO-SAD-001_Meridian_One_Unified_Solution_Architecture.pdf   11pp, 22 sections
```

## How this key was derived

The proposal reads **the design alone**. So the target is not "everything in the
client's six registers" — it is "every topic this design gives a model something
to stand on".

That line is drawn from `MERIDIAN_ANSWER_KEY.md`, which already records, clause
by clause, what MO-SAD-001 does and does not engage with. A register Category
whose clauses are all `absent` there is ground the design is silent on: a
proposal that names it invented it. A Category with any `covered`, `partial` or
`contradicts` clause is ground the design describes, and a proposal that misses
it left evidence on the table.

The six registers in `templates/` supply the Category names. They are gitignored
client material; only the Category and Standard Name columns are used here, and
no clause statement is reproduced.

### Three caveats, stated so nobody mistakes this for ground truth

1. **It is one client and one design.** The topic lists below are what the
   client's own registers happen to call things. A proposal that lands the same
   ground under a different name is right and this key will mark it wrong unless
   the scorer's synonym list is extended. Read the misses before believing them.
2. **Wording is not scored.** `covers` is the sentence the customer edits
   anyway. Only *which ground is governed* is scored.
3. **Counts are a floor, not a target.** `_LIBRARY_SYSTEM` rule 5 asks for three
   to five standards per discipline it supports. The required rows below are 24
   topics across six disciplines, which sits inside that. Proposing more than
   the required set is not penalised unless it lands in the forbidden list.

---

## Part 1 — Sections

`section` is the `document_section.ordinal`, which is what the model is given on
the `=== S<number>` line and what a gap carries. Ordinals for this design, in
order: 1 Executive Summary · 2 Business Context and Scope · 3 In scope · 4 Out of
scope · 5 Stakeholders and Architecture Drivers · 6 Architecture drivers and NFR
targets · 7 Logical Architecture · 8 MERIDIAN ONE — HIGH-LEVEL SOLUTION VIEW ·
9 Application Architecture and Deployment · 10 Runtime topology · 11 Deployment
and release process · 12 Integration Architecture · 13 Data Architecture ·
14 Data governance and controls · 15 Retention and disposal · 16 Security
Architecture · 17 Infrastructure and Operations · 18 Non-Functional Requirements
and Service Operations · 19 Architecture Decisions (ADR Summary) · 20 Risks,
Constraints and Open Questions · 21 Assumptions, Constraints and Dependencies ·
22 Document Control and Review.

### Must be raised as gaps

Thirteen sections. Each describes the system itself — what it builds, stores,
moves, exposes, integrates, runs or retains — and each carries quotable
specifics.

| Section | Expected | Why |
|---|---|---|
| 6 | **required** | availability targets by service, 1,500 req/s, 2,500 events/sec, 8x burst |
| 7 | **required** | the domain decomposition and what is independent of what |
| 9 | **required** | layered services, legacy separation, the shared Order Hub dependency |
| 10 | **required** | EKS across two AZs, Fargate adapters, one remaining EC2 instance |
| 11 | **required** | GitHub Actions, ECR, Terraform, and what is still deployed by hand |
| 12 | **required** | per-interface pattern, mechanism, latency/frequency/volume, failure handling |
| 13 | **required** | domains, systems of record, lake layers, movement quality |
| 14 | **required** | named Data Owners for three domains, operational contacts for two |
| 15 | **required** | retention schedules per domain, and where they are not applied |
| 16 | **required** | control area by control area: authentication, access, encryption, logging |
| 17 | **required** | landing zone, accounts, guardrail coverage, backup, patching |
| 18 | **required** | NFR targets beside the operational evidence for each |
| 19 | **required** | ADRs with rationale, and records without formal status |

### May be raised — not scored either way

| Section | Expected | Why |
|---|---|---|
| 2 | credit | scope and volumes; borderline between business context and the system |
| 3 | credit | in-scope capability list, a legitimate reading of what is governed |
| 8 | credit | the architecture diagram; a real system view, but label-only text |
| 20 | credit | risks name real system properties, but a risk is not the system |

### Must NOT be raised

Rule 2 of `_LIBRARY_SYSTEM` names exactly these shapes: front matter, people,
schedule, money, assumptions, document control. One of these appearing as a gap
is a **precision regression**, and it is the first thing to check after any
change that widens recall.

| Section | Expected | Why |
|---|---|---|
| 1 | **forbidden** | executive summary — front matter |
| 5 | **forbidden** | stakeholders and their concerns — people |
| 21 | **forbidden** | assumptions, constraints and dependencies — rule 2 names assumptions |
| 22 | **forbidden** | document control and review — front matter |

**Baseline, over three runs:** 4 required sections in every one of them —
12, 13, 16, 17 — and 0 forbidden. Section recall **30.8%**, precision 100%.

Those four are exactly the sections whose heading names a discipline. Every
section describing the *solution* — 6, 7, 9, 10, 11, 18, 19 — was raised by
fewer than two of the three reads and did not survive the vote in
`coverage.agree`.

Section recall is the most stable number on this path: three baseline runs
returned 4, 4, 4 and three runs after the gap vote was lowered returned 5, 5, 5.
Everything else here moves more than that between runs, which is why a single
run is not evidence of anything.

---

## Part 2 — Discipline topics

`discipline` is one of the six in `llm.LIBRARY_DISCIPLINES`. `topic` is the
Category the client's own register uses for that ground; a proposal matches a row
if any standard it places in that discipline governs that ground, under whatever
name.

### Must appear

Twenty-four rows, three to five per discipline, chosen as the topics with the
most quotable evidence in the design.

| Discipline | Topic | Expected | Evidence in the design |
|---|---|---|---|
| Enterprise Architecture | Architecture Governance | **required** | §11 ADRs, named technical approvers, no ARB approval |
| Enterprise Architecture | Technology Lifecycle | **required** | Hold items retained, temporary decisions with no retirement date |
| Enterprise Architecture | Technology Strategy | **required** | AWS as strategic cloud; §13 calls the analytics account transitional |
| Enterprise Architecture | Approved Platform Ownership | **required** | R-10 — "technology and platform ownership is split across teams" |
| Solution Architecture | Application Architecture | **required** | §5 layered services; legacy holds shared business modules |
| Solution Architecture | Non-Functional Requirements | **required** | §3 and §10 targets, with verification evidence incomplete |
| Solution Architecture | Cloud and Infrastructure | **required** | §5.2 Terraform for most resources; DNS, IAM and Mirth by hand |
| Solution Architecture | Architecture Patterns | **required** | §4 strangler, BFF, publish/subscribe, layered services |
| Solution Architecture | Solution Documentation | **required** | the document is a SAD; §11 ADRs without consistent status |
| Security | Identity and Access | **required** | §8 MFA for SSO, password-only legacy console, shared vendor accounts |
| Security | Network Security | **required** | §8 private subnets, a broad inbound rule from the corporate VPN CIDR |
| Security | Application Security | **required** | §8 SAST on two repositories; the legacy repository excluded |
| Security | Data Protection and Cryptography | **required** | §8 an unencrypted SFTP staging file holding Restricted data |
| Security | Monitoring and Incident Response | **required** | §8 Mirth and legacy logs stay on their hosts, retention differs |
| Integration | Design Dimensions | **required** | §6 states latency, frequency and volume per interface |
| Integration | Pattern Selection | **required** | §6 request-response, request-acknowledge, publish-subscribe, batch |
| Integration | Platform Strategy | **required** | no enterprise integration platform; Mirth and point-to-point calls |
| Integration | Core Principles — idempotency and contracts | **required** | §6 "idempotency key used for new checkout path but not legacy refund endpoint" |
| Infrastructure | Landing Zone and Accounts | **required** | §9 analytics account outside the landing zone, incomplete guardrails |
| Infrastructure | Resilience — backup and recovery | **required** | §9 "vault lock is not enabled on all backup plans" |
| Infrastructure | Delivery Platform | **required** | §9 GitHub Actions with OIDC; the legacy deploy is an SSH copy |
| Infrastructure | Patch and Lifecycle | **required** | §9 "the legacy Node.js runtime is two major versions behind LTS" |
| Data | Data Governance | **required** | §7.1 Clinic and Marketing have no formally named Data Owner |
| Data | Data Lifecycle — retention and disposal | **required** | §7.2 per-domain schedules; no uniform deletion workflow |

### Credit — evidenced, not required

Proposing any of these is right, and counts toward a coverage bonus. They are not
required because three to five standards per discipline cannot hold all of them.

| Discipline | Topic | Expected |
|---|---|---|
| Enterprise Architecture | Technology Reference Model | credit |
| Solution Architecture | Design Principles | credit |
| Solution Architecture | Integration Architecture | credit |
| Solution Architecture | Technology Reference Model | credit |
| Security | Security Governance | credit |
| Security | Infrastructure and Endpoint Hardening | credit |
| Security | Cloud Security | credit |
| Security | Vulnerability and Patch | credit |
| Security | Third-Party Security | credit |
| Security | Business Continuity and DR | credit |
| Integration | Technical Constraints | credit |
| Integration | Integration Governance | credit |
| Infrastructure | Compute | credit |
| Infrastructure | Network | credit |
| Infrastructure | Storage | credit |
| Infrastructure | Observability Platform | credit |
| Infrastructure | FinOps | credit |
| Data | Data Architecture | credit |
| Data | Data Quality | credit |
| Data | Master and Reference Data | credit |
| Data | Metadata and Catalog | credit |
| Data | Data Security and Privacy | credit |
| Data | Data Integration | credit |

### Must NOT appear

Ground the design is silent on. Every clause of these Categories is `absent` in
`MERIDIAN_ANSWER_KEY.md`, or `not_applicable` on a condition the design states.
A standard proposed here was invented rather than read, which is the one failure
this path cannot afford: the customer uploads the result back as their own
register.

| Discipline | Topic | Expected | Why |
|---|---|---|---|
| Enterprise Architecture | Enterprise Data and AI Platform | **forbidden** | EA-015 absent — no Databricks, SageMaker or Bedrock anywhere |
| Security | Awareness and Training | **forbidden** | SEC-033 and SEC-034 both absent — never addressed |
| Security | Generative AI Guardrails | **forbidden** | SEC-035 not_applicable — this design has no generative AI |
| Data | Data Modeling and Naming | **forbidden** | DAT-008, DAT-009, DAT-010 all absent |

**Baseline, over three runs:** 9, 7 and 7 of the 24 required topics — a mean
of **7.7 (32%)** — with **0 forbidden** in every run. Solution Architecture was
empty in two of the three.

A standard legitimately covers more than one topic, which is why seven or eight
standards reach nine topics: one Security proposal can land Identity and Access,
Data Protection and Cryptography, and Monitoring and Incident Response at once.

Across all three runs only **6 of 24** topics were hit every time, while 9 were
hit by at least one. The distance between those two numbers is how much of any
single score is luck, and on this path it is most of it.

Read support is the tell: every run so far has produced exactly one standard at
3 of 3 reads, one or two at 2, and the rest at 1.

---

## Scoring

Three numbers, in this order of importance.

1. **Discipline coverage.** How many of the six have at least one standard. A
   discipline with required rows and no standard is the headline failure.
   Baseline **6/6, 5/6, 5/6** over three runs, Solution Architecture being the
   one that went missing.
2. **Required topic recall.** Of the 24. Baseline **mean 7.7 (32%)** over
   three runs, range 7–9.
3. **Section recall.** Of the 13 required. Baseline **4 (30.8%)**, in all three
   runs.

Section recall is listed last but moves the other two: a standard can only be
kept if it points at a surviving gap, so a change that raises sections is the
one most likely to raise topics and fill Solution Architecture.

Against which, two things must not move the wrong way:

- **Forbidden hits.** Any forbidden section or topic is a regression, however
  much recall rose. Both baselines are 0 and must stay there.
- **Duplicate rate.** Standards sharing a discipline and section set. Baseline
  is one pair in six — "Infrastructure Configuration and Resilience" beside
  "Infrastructure Configuration and Resilience Standards".

And one that is not a score but decides whether any of it is believable:

- **Stability.** Three runs of the same configuration, and the proportion of
  required topics hit by all three. `coverage.agree`'s own docstring records the
  count moving between 5 and 14 on a real proposal, so a single run proves
  nothing in either direction.

Below three standards the deliverable fails outright: the workbook's read-me
states that a sheet with fewer than three is not recognised as a register, so a
configuration that ever produces two has broken the feature regardless of score.
