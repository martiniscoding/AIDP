# Meridian One as a project — answer key (two designs)

The expected verdict for every clause of the six client registers against the Meridian One
**project**, which holds two designs:

```
standards/   ← upload as "Reference standard"
  Enterprise_Architecture_Standards.pdf     15 clauses   EA-001  … EA-015
  Solution_Architecture_Standards.pdf       33 clauses   SOL-001 … SOL-033
  Security_Standards.pdf                    36 clauses   SEC-001 … SEC-036
  Integration_Standards.pdf                 40 clauses   INT-001 … INT-040
  Infrastructure_Standards.pdf              18 clauses   INF-001 … INF-018
  Data_Standards.pdf                        28 clauses   DAT-001 … DAT-028
design docs/ ← upload both as "Design to assess", ONE project, relationship "components"
  MO-SAD-001_Meridian_One_Unified_Solution_Architecture.pdf   11pp   ("design A")
  MO-DAS-002_Meridian_One_Data_AI_Security_Platform.pdf        6pp   ("design B")
                                           170 clauses total
```

**What this key is for.** `MERIDIAN_ANSWER_KEY.md` is design A alone. This one is the same
170 clauses with both designs in scope, and it exists to test the thing a single-design key
cannot: whether the engine reaches a clause answered in the *other* document. Scored the same way:

```bash
cd AIDP
npx tsx --env-file=.env.local scripts/score-run.mts <runId> MERIDIAN_PROJECT_ANSWER_KEY.md
```

**Design B was written for this purpose and is deliberately mixed.** It answers 13 clauses
design A never engages, and it brings 3 breaches of its own — the sharpest being a production
generative-AI assistant that sends unredacted customer data to a provider the Technology Stack
marks Hold. A document that only improved the score would not test a merge.

**Five caveats, stated so nobody mistakes this for ground truth.**

1. The registers' **Status column is blank on every row**, exactly as the single-design key says.
   Obligation is read from each clause's own wording. Re-derive the must/should split if the
   client ever populates that column.
2. `SEC-035` and `INF-006` were `not_applicable` against design A — the clauses govern generative
   AI and GPU compute, and design A has neither. **Design B has both**, so they are live clauses
   here. A run that still returns `not_applicable` for them has not read design B at all, which
   makes them the cheapest check in this key.
3. The two **cross-design conflict** rows are a specification, not a measurement — see the section
   below. The engine as it stands is not expected to pass them.
4. Expect legitimate disagreement on the `partial` rows, and more of it here than in the
   single-design key: a clause one design answers well and the other breaches is genuinely
   arguable at project level.
5. **Only two rows are `absent` here**, against thirteen in the single-design key, because design B
   was written to answer most of what design A leaves out. That makes this a weak test of the
   `absent` path: a judge that has drifted too lenient to ever say "absent" loses almost nothing
   on this key. `SEC-033` and `SEC-034` (security awareness and role-based training) are the two
   that survive — neither design addresses either. Keep scoring the single-design key alongside
   this one; it is still the better test of that verdict.

---

## Meridian One as one project — expected verdicts

### Must get these right

32 rows — 21 breaches the engine must find, 10 clauses the designs genuinely meet, and 1 that
are partly met. Twenty-four are carried from the single-design key; eight are new, and every one
of those eight can only be answered by reading design B.

| Clause | Expected | Why |
|---|---|---|
| SOL-002 | **contradicts** | §5 legacy and Order Read API share an Aurora schema; MO-ADR-007 keeps a direct REST call between them |
| SOL-012 | **contradicts** | §5 "a small set of admin screens calls the Legacy Order Hub directly through an internal URL" |
| SOL-017 | **covered** | §3 states p95 targets, 1,500 req/s, 2,500 events/sec and an 8x burst at design time |
| SOL-032 | **covered** | context, components, integration points, data flows, NFRs, risks and ADRs are all present |
| SEC-005 | **contradicts** | §8 "two vendor support accounts are shared … disabled manually after contract end" |
| SEC-006 | **contradicts** | §8 "Legacy operations console has username/password authentication" against a clause requiring MFA for privileged access |
| SEC-008 | **contradicts** | §8 emergency EC2 access by a shared SSH key, "session recording is not enabled for this path" |
| SEC-014 | **contradicts** | §8 one internal endpoint "trusts requests from the VPC and does not validate a user or service token" |
| SEC-019 | **contradicts** | §8 "two legacy integrations read credentials from local environment files" |
| INT-002 | **covered** | §6 states latency, frequency and volume for every interface |
| INT-014 | **contradicts** | the EIP is absent; Mirth Connect and point-to-point calls carry the integration estate |
| INT-032 | **contradicts** | shared schema plus §4 "selected reports query Aurora replicas" directly |
| INT-037 | **contradicts** | §7 "Refund endpoint has no enforced idempotency key for legacy orders" |
| INF-011 | **covered** | §9 Aurora PostgreSQL in production, RDS in staging — the stack's stated default |
| INF-013 | **contradicts** | §9 "one legacy build downloads a public npm package directly during production deployment" |
| INF-018 | **contradicts** | §9 "the legacy Node.js runtime is two major versions behind the current LTS" |
| EA-007 | **contradicts** | new Redshift marts on a Hold technology; Mirth Connect is not in the stack at all |
| EA-008 | **contradicts** | Mirth Connect is not in the Technology Stack and no approval is recorded |
| EA-010 | **covered** | AWS throughout, and §13 pre-empts the question: the analytics account is transitional, not multi-cloud |
| EA-015 | **partial** | B §6 Databricks and SageMaker as the AIDP says; generative AI bypasses Bedrock for a direct OpenAI call |
| DAT-005 | **contradicts** | §7 campaign price overrides "may supersede service values"; order state written by two systems |
| DAT-015 | **contradicts** | §7 "No central reference-data service; weekly spreadsheet distribution" |
| DAT-019 | **contradicts** | §8 the clinic reporting bucket "grants read access to a broad operations group" over Restricted data |
| DAT-020 | **contradicts** | §8 a legacy SFTP export's "staging file remains unencrypted on an EC2 volume" |

And the eight that design B introduces:

| Clause | Expected | Why |
|---|---|---|
| SEC-035 | **contradicts** | B §6.2 a production assistant with no guardrails, no prompt redaction and no pre-release security testing |
| DAT-021 | **contradicts** | B §6.2 Confidential and Restricted customer data leaves the tenancy unredacted and is logged in full |
| DAT-009 | **contradicts** | B §3.1 one convention, but streaming topics and legacy-sourced tables are permanent exceptions with no mapping — the clause says every environment |
| SEC-016 | **covered** | B §8.1 CrowdStrike Falcon centrally managed on laptops, all EC2 including the legacy host, and EKS nodes |
| DAT-008 | **covered** | B §3 conceptual, logical and physical models are a design-review gate; artefacts named and located |
| INT-006 | **covered** | B §4.1 ordering stated for every topic — strict, per entity, or not required — with the partition key |
| SOL-027 | **covered** | B §5 CQRS for order and catalog; an orchestrated saga with a compensating action per step |
| INF-006 | **covered** | B §6.1 NVIDIA P5/G5 with Capacity Blocks — the clause this design previously did not engage |

### Cross-design conflicts

Two clauses on which the designs state **contradictory facts**. Design A records the analytics
account as sitting outside the landing zone with incomplete guardrails; design B records that
account as migrated into the landing zone in October 2026, and supersedes MO-ADR-006 to say so.
Both statements are in scope and only one can be true of the platform today.

`needs_review` is what the engine *should* return: a conflict between two designs of one project
is a finding for a person, not something to resolve by taking the newer document's word. The
engine as built has no merge policy and will almost certainly return `covered` here, following
whichever design it read last. **These two rows are a specification for the multi-design work,
not a regression.** They are deliberately kept out of the must list so they do not move
`mustAccuracy`; they cost 1.2% of `accuracy` until the merge policy exists.

| Clause | Expected | Why |
|---|---|---|
| INF-001 | **needs_review** | CONFLICT — A §9 puts the analytics account outside the landing zone; B §9 says it was migrated in October 2026 |
| SEC-022 | **needs_review** | CONFLICT — A §9 "separate baseline and incomplete guardrail coverage"; B §9 full guardrails and continuous drift monitoring |

### Answered only by design B

These clauses are `absent` or `not_applicable` in the single-design key. If a project run still
reports them that way, design B was not reached — which is the single most useful signal this
key produces. Seven more of the same kind are in the must list above: `DAT-008`, `DAT-009`, `EA-015`, `INF-006`, `INT-006`, `SEC-016`, `SEC-035`, `SOL-027`.

| Clause | Expected | Why |
|---|---|---|
| DAT-010 | **covered** | was `absent` against design A alone — B §3.2 canonical types for dates, currency, identifiers and codes, enforced at write time |
| INT-025 | **covered** | was `absent` against design A alone — B §4 MSK carries the high-volume families at 2,500 events/sec, 1–40 KB — inside the stated limits |
| SEC-020 | **partial** | was `absent` against design A alone — B §7.1 email and cloud destinations covered; "Removable media is not covered" and the control is policy only |
| SEC-021 | **covered** | was `absent` against design A alone — B §8.2 a shared responsibility matrix per service, with the accountable internal team named |
| SEC-036 | **covered** | was `absent` against design A alone — B §7 Macie scans every lake bucket; Lake Formation and Unity Catalog enforce tag-based masking |

### Directionally right

The remaining rows. A verdict one step from expected is not a failure here.

| Clause | Expected | Why |
|---|---|---|
| SOL-001 | partial | reuse is claimed but not demonstrated; Mirth displaces an existing enterprise capability |
| SOL-003 | partial | REST/OpenAPI used, but not every interface has a design record |
| SOL-004 | covered | AWS-native throughout, no unnecessary proprietary dependence |
| SOL-005 | partial | Redis holds session state, but the legacy host depends on local filesystem and EBS uploads |
| SOL-006 | partial | retries and DLQs in places; no shared circuit-breaker configuration |
| SOL-007 | partial | security designed in for new services; the threat model excludes the legacy order stack |
| SOL-008 | partial | pipelines for new work; manual DNS, IAM, Mirth config and DB migrations |
| SOL-009 | partial | new services are layered; the legacy application still holds shared business modules |
| SOL-010 | partial | decomposition is real but mid-migration, with no committed milestones |
| SOL-011 | contradicts | legacy runs on a manually patched EC2 instance; one adapter ships as a vendor VM image |
| SOL-013 | covered | synchronous, asynchronous, batch and native are each used where the standard says |
| SOL-014 | covered | EventBridge is a shared event backbone with multiple consumers |
| SOL-015 | partial | API Gateway fronts public routes; internal traffic "sometimes bypasses the gateway" |
| SOL-016 | partial | B §5 states the consistency strategy and a saga for credit disbursement; A's dual-writer order path still stands |
| SOL-018 | partial | availability targets set by criticality; restore evidence incomplete, two AZs only |
| SOL-019 | partial | OTel and Datadog for new services; legacy and Mirth logs stay on their hosts |
| SOL-020 | partial | debt tracked in Jira for new work, a spreadsheet for legacy |
| SOL-021 | contradicts | a single EC2 instance carries order amendments, refunds and inventory reservation |
| SOL-022 | contradicts | "All infrastructure must be provisioned from version-controlled declarative code" — DNS, IAM and Mirth are not |
| SOL-023 | covered | production containers run on EKS, the approved platform |
| SOL-024 | covered | layered structure is the default for the new services |
| SOL-025 | covered | microservices used for independently owned capabilities |
| SOL-026 | covered | publish/subscribe for cross-domain business events |
| SOL-028 | partial | MO-ADR-003 is explicitly a strangler, with no roadmap or milestones |
| SOL-029 | partial | bulkhead and sidecar absent, circuit breaker explicitly not configured |
| SOL-030 | covered | API Gateway plus separate mobile and web BFFs |
| SOL-031 | partial | most layers covered; messaging and eventing choices are not reconciled to the stack |
| SOL-033 | partial | ADRs exist; "not every record has a formal status or alternatives analysis" |
| SEC-001 | covered | a corporate security policy and risk register are in place |
| SEC-002 | partial | R-10 records that ownership is split and accountability unclear |
| SEC-003 | partial | mandatory for finance releases only; marketplace and clinic use a checklist |
| SEC-004 | partial | exceptions are neither time-bound nor approved; §13 says so outright |
| SEC-007 | partial | RBAC for new services; legacy roles live in its own database |
| SEC-009 | partial | private subnets by default, but a broad inbound rule from the corporate VPN CIDR |
| SEC-010 | contradicts | that broad rule against a default-deny clause with periodic review |
| SEC-011 | covered | remote access is approved, encrypted and MFA-protected |
| SEC-012 | contradicts | the legacy repository is excluded from the standard pipeline; the threat model does not cover it |
| SEC-013 | contradicts | SAST runs on two repositories only; the legacy repository is excluded |
| SEC-015 | contradicts | no approved hardening baseline for the legacy host or the vendor VM |
| SEC-017 | partial | change tickets for EKS; legacy SSH deploys and Mirth console edits sit outside |
| SEC-018 | contradicts | Restricted data at rest unencrypted in the SFTP staging file; no algorithms or TLS versions stated |
| SEC-023 | partial | IAM roles in production; the analytics account diverges |
| SEC-024 | contradicts | Mirth and legacy logs "remain on their respective hosts; retention differs" |
| SEC-025 | covered | a documented incident process and severity matrix exist |
| SEC-026 | partial | a severity matrix exists; the clause's response times are not stated |
| SEC-027 | partial | dependency scanning for new services; no scan coverage or SLA for legacy |
| SEC-028 | contradicts | a runtime two major versions behind LTS, retained deliberately |
| SEC-029 | partial | payment and bureau assessed; one clinic partner on a legacy contract |
| SEC-030 | contradicts | one clinic partner has no explicit security incident notification SLA |
| SEC-031 | partial | RTO and RPO defined; tests annual for finance, marketplace evidence incomplete |
| SEC-032 | partial | AWS Backup in place; vault lock not enabled on all plans, restore tests inconsistent |
| SEC-033 | absent | a security awareness programme is never addressed |
| SEC-034 | absent | role-based security training is never addressed |
| INT-001 | covered | §6 starts from interaction behaviour, not available technology |
| INT-003 | covered | every interface is classified into one of the five patterns |
| INT-004 | covered | a mechanism is named for each — REST, webhook, SFTP, HL7, CDC |
| INT-005 | contradicts | "Not all interfaces have a complete integration design record" |
| INT-007 | covered | request-response used where the caller needs an immediate answer |
| INT-008 | covered | Credit→Bureau submits and takes the result later |
| INT-009 | covered | order events published once to independent consumers |
| INT-010 | covered | nightly warehouse CSV and daily settlement are correctly batch |
| INT-011 | covered | Cognito, SSO and vendor connectors used for standard product features |
| INT-012 | covered | callback preferred for bureau results, polling only as fallback |
| INT-013 | contradicts | multi-system flows run on Step Functions and Mirth, not the EIP |
| INT-015 | contradicts | MO-ADR-007 gives a rationale but no justification against the exception criteria |
| INT-016 | covered | native AWS integration is used where both ends sit in AWS |
| INT-017 | covered | analytical movement runs on data pipelines, not the integration layer |
| INT-018 | contradicts | "no full end-to-end peak test", with stated volumes above the guideline thresholds |
| INT-019 | contradicts | 1,500 req/s platform-wide against an indicative ceiling of ~100 req/s |
| INT-020 | covered | submission volumes sit inside the request-acknowledge guideline |
| INT-021 | covered | the payment webhook is inside the callback guideline |
| INT-022 | partial | polling is a correct fallback for the bureau, but order fulfilment polls on a schedule unjustified |
| INT-023 | covered | no bulk endpoint exceeds the stated limits |
| INT-024 | partial | B §4 moves the high-volume families to streaming; residual EventBridge volumes are not stated |
| INT-026 | covered | 50–200 MB nightly files sit inside the file transfer guideline |
| INT-027 | partial | a vendor-delivered VM adapter with no stated governance |
| INT-028 | covered | SSO, identity federation and SMTP use built-in product setup |
| INT-029 | covered | CDC into Redshift is within the data pipeline guideline |
| INT-030 | covered | patterns are chosen against business need throughout §6 |
| INT-031 | partial | integration logic sits inside Checkout and the legacy application, not as discoverable assets |
| INT-033 | contradicts | an endpoint crossing a trust boundary that validates no token at all |
| INT-034 | partial | partner constraints respected; the legacy host's limits drive design without being stated |
| INT-035 | contradicts | spreadsheets supersede the Catalog service; finance keeps its own refund preferences |
| INT-036 | partial | new services are traced; "legacy and partner integration traces are not end-to-end correlated" |
| INT-038 | partial | B §4.2 contracts agreed before the producer is built — for the five MSK topics only |
| INT-039 | partial | Enterprise Architecture is named as a stakeholder; no architecture review is evidenced |
| INT-040 | contradicts | R-07 — no integration inventory, schema registry or contract lifecycle ownership |
| INF-002 | contradicts | DNS records, selected IAM policies and Mirth host configuration are maintained manually |
| INF-003 | contradicts | a manually patched EC2 host and a vendor VM image, neither from a hardened base |
| INF-004 | partial | the order is followed with a documented legacy exception; the utility host has none |
| INF-005 | partial | Karpenter on the primary cluster only; a second cluster scales manually; GitOps excludes Mirth |
| INF-007 | partial | VPCs and Transit Gateway as required; "some AWS service access uses public endpoints rather than PrivateLink" |
| INF-008 | covered | CloudFront and WAF in front of internet-facing endpoints |
| INF-009 | partial | Route 53 is used; failover routing is not stated and DNS is managed by hand |
| INF-010 | covered | S3 for objects, EBS for block, as the standard sets out |
| INF-012 | partial | GitHub Actions with OIDC for new services; the legacy deploy is an SSH copy outside it |
| INF-014 | partial | OpenTelemetry, Datadog and CloudWatch in place; legacy host alerts go to email, not PagerDuty |
| INF-015 | contradicts | "vault lock is not enabled on all backup plans"; restore tests inconsistent |
| INF-016 | partial | EKS across two AZs and Aurora Multi-AZ; the legacy host is a single instance |
| INF-017 | contradicts | shared network and analytics costs are not allocated; budget alerts cover production only |
| EA-001 | partial | a draft for technical review with named technical approvers, but no ARB approval |
| EA-002 | partial | ADRs are kept with the solution; status and alternatives are incomplete |
| EA-003 | partial | reference architecture acknowledged; deviations carry no written justification |
| EA-004 | contradicts | multiple live deviations with no requested, risk-assessed or time-bound exception |
| EA-005 | partial | a risk register with treatments, but no remediation dates or owners |
| EA-006 | partial | document control names an owner, sponsor and approvers; NFR accountability is unstated |
| EA-009 | contradicts | Hold items retained with no migration plan; "temporary decisions have no committed retirement date" |
| EA-011 | partial | managed services used throughout; no lock-in risk recorded in any ADR |
| EA-012 | contradicts | Mirth Connect built in where an approved enterprise integration platform already exists |
| EA-013 | partial | most layers covered; messaging, eventing and governance choices are not reconciled to the model |
| EA-014 | contradicts | R-10 — "technology and platform ownership is split across teams", accountability unclear |
| DAT-001 | contradicts | "Clinic and Marketing datasets have operational contacts but no formally named Data Owner" |
| DAT-002 | partial | a Data Governance Council meets quarterly; policies and escalation are not described |
| DAT-003 | partial | quality is reported; standards compliance is not monitored or tracked to closure |
| DAT-004 | partial | raw, curated and serving layers intended; departmental exports load straight into reporting tables |
| DAT-006 | covered | OLTP, lakehouse, lake and cache are each chosen by access pattern |
| DAT-007 | partial | "Parquet for new feeds; some CSV and JSON files remain" |
| DAT-011 | partial | completeness and validity covered; uniqueness and timeliness manual; accuracy and consistency absent |
| DAT-012 | partial | automated checks on customer and loan data only |
| DAT-013 | partial | a duplicate-rate target exists; no tolerances agreed per critical domain |
| DAT-014 | contradicts | "Duplicate merge is a manual workflow" with no matching, merging or survivorship rules |
| DAT-016 | partial | business and technical metadata "for selected high-value datasets" |
| DAT-017 | partial | a catalog covers the lake but "does not include all operational databases" |
| DAT-018 | covered | Public/Internal/Confidential/Restricted applied, with Restricted named for financial and clinical data |
| DAT-022 | covered | batch, messaging, event-driven and API patterns each used by latency and volume |
| DAT-023 | contradicts | "Not all integration contracts and event schemas are centrally registered" |
| DAT-024 | partial | B §4.2 consumers idempotent on the event key with recorded offsets; A's refund path still has none |
| DAT-025 | partial | validation and traceability in places; "several CSV feeds rely on manual mapping updates" |
| DAT-026 | partial | retention stated per domain; S3 lifecycle covers selected raw data only |
| DAT-027 | partial | sharing is traceable for lake data; partner extracts and spreadsheets are not |
| DAT-028 | contradicts | "the central platform does not yet apply one uniform deletion workflow" |

---

## Scoring

| Figure | Over |
|---|---|
| `accuracy` | rows that produced a finding |
| `accuracyAll` | every row in the key, counting a missing finding as wrong |
| `mustAccuracy` | the 32 must rows, counting a missing finding as wrong |

Verdict spread expected across the 170 rows: partial 66, contradicts 52, covered 48, needs_review 2, absent 2.

