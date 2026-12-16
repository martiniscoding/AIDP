"""The two jobs in this pipeline that need a language model.

1. Figure descriptions. The sample corpus contains an Enterprise Context Diagram
   holding a customer's entire application landscape behind an empty text layer.
   Without a vision pass, that page contributes nothing to retrieval.

2. Contextual preambles. One or two sentences situating each chunk in its
   document, prepended before embedding.

Provider is a config switch. OpenRouter is what is deployed — one key, OpenAI's
models behind it, every request sent with `data_collection: deny` and pinned to
the model's own vendor. Gemini and Anthropic are kept, and swapping between the
three is one environment variable rather than an edit.

Both are reached over plain HTTP rather than through a vendor SDK, which keeps
the dependency list short and the two providers symmetrical.

A note on cost. The Anthropic path marks the document as a cached prefix, so a
run over hundreds of chunks pays for the document roughly once. Gemini's
explicit context caching has a minimum token count that most of these documents
sit under, and implicit caching is not something to rely on for a cost estimate —
so the Gemini path sends a trimmed document per chunk and uses a flash-class
model to keep that affordable. If preamble cost becomes the dominant line item,
that trade is the first thing to revisit.
"""

from __future__ import annotations

import base64
import hashlib
import json
import time
from typing import Protocol

import httpx

from .. import credentials, logs, usage

log = logs.get(__name__)

TIMEOUT = httpx.Timeout(180.0, connect=15.0)

# Sent with every OpenRouter request. The value is arbitrary; holding it still is
# the point, so that two runs of the same assessment differ as little as the
# provider allows.
_SEED = 7

# How much room a reply cut off at its limit is given on the second attempt.
# Doubling stops at this, because a reply still unfinished here is a model that
# will not stop, not one that needed a little more.
_LENGTH_CEILING = 8192

# What each model will accept, from OpenRouter's own catalogue, fetched once per
# worker. Models differ: a reasoning model takes no `temperature`, and sending
# one alongside `require_parameters` leaves no endpoint able to serve the
# request — a 404 on every call, which is how changing the model to
# gpt-6.1-sol-pro took the whole stage down until the parameter was dropped.
_CAPABILITIES: dict[str, set[str]] | None = None
_CATALOGUE = "https://openrouter.ai/api/v1/models"
# Parameters worth sending but not worth failing over. Anything a model does not
# list is left out rather than argued with.
_OPTIONAL_PARAMS = ("temperature", "seed")


def _supported(model: str) -> set[str] | None:
    """The parameters a model accepts, or None when the catalogue cannot be read.

    None means "send everything and let the provider decide", which is what this
    did before the catalogue was consulted at all.
    """
    global _CAPABILITIES
    if _CAPABILITIES is None:
        try:
            with httpx.Client(timeout=httpx.Timeout(20.0, connect=10.0)) as client:
                rows = client.get(_CATALOGUE).json().get("data") or []
            _CAPABILITIES = {
                str(row.get("id")): set(row.get("supported_parameters") or []) for row in rows
            }
            logs.info(log, "model catalogue read", models=len(_CAPABILITIES))
        except Exception as exc:  # noqa: BLE001 — a catalogue we cannot read is not a failure
            _CAPABILITIES = {}
            logs.warn(log, "could not read the model catalogue", error=str(exc)[:200])
    # A model missing from the catalogue is unknown, not unsupported.
    return _CAPABILITIES.get(model)

_FIGURE_PROMPT = """\
This image is a figure from an enterprise architecture or governance document.

Describe it so that someone searching the document in plain language can find it, \
and so that an auditor reading your description alone learns what the figure \
asserts. Be specific and exhaustive about content:

- Every named system, component, actor, or zone that appears
- The relationships between them, including direction where the diagram shows it
- Any grouping, layering, tiering, or swimlane structure
- Any labels, legends, or annotations

Write flowing prose, not a bulleted list. Do not preface it with "This image \
shows" — begin with the content itself. If the figure is decorative and carries \
no information, reply with exactly: NO_INFORMATION"""

_CONTEXT_PROMPT = """\
Here is a chunk taken from the document above:

<chunk>
{chunk}
</chunk>

Give one or two short sentences situating this chunk within the document, so \
that it can be understood and retrieved on its own. Name the standard or section \
it belongs to and what it governs. Answer with the context only — no preamble, \
no repetition of the chunk."""


_SUMMARY_PROMPT = """\
Read this document and say what it is for.

<document>
{document}
</document>

Answer in three or four sentences, covering:

- what kind of document it is, and what decision or work it exists to support
- what it is about, named specifically — the systems, vendors, products or
  programme it concerns
- if it sets out options, alternatives or a comparison, say so and name what is
  being compared against what

Write it so that someone reading a single paragraph from this document, with no \
other view of it, would understand what they are looking at. State only what the \
document itself supports. No preamble, no headings."""


_JUDGE_PROMPT = """\
You are auditing a submitted design document against one clause of an enterprise \
standard. Decide whether the design satisfies the clause.

The extracts below are not a sample of the document. They are the passages a search \
of the WHOLE submitted document ranked closest to this clause, by meaning and by \
keyword together, with every rule, table row, figure description and section of it \
searched separately. If the design addressed this clause, its words would almost \
certainly be among them.
{scope_rule}{document_context}
<standard_clause>
Reference: {reference}
{clause}
</standard_clause>

<extracts_from_submitted_document>
{extracts}
</extracts_from_submitted_document>
{precedents}
Choose exactly one verdict:

- "covered"      — the extracts address every requirement in the clause
- "partial"      — the extracts address the clause but leave a requirement unmet
- "contradicts"  — the design states something the clause forbids, or forbids
                   something it requires
- "absent"       — the extracts are about other subjects; the design does not
                   engage with this clause at all
- "not_assessable" — the design engages this clause's subject, but the particular
                   evidence the clause has to be judged on is not in the document:
                   an approval record, a policy, a stated figure, a named owner, a
                   placement rationale. The document does not say. NOT a breach.
- "needs_review" — the extracts are on the subject, but their wording is genuinely
                   ambiguous, so a person has to read them
- "not_applicable" — the clause does not govern the architecture described, on a
                   condition the clause itself states (it governs payment systems
                   and this handles no payments). Never because the document is
                   silent — that is "not_assessable".

Rules that matter:

1. "covered", "partial" and "contradicts" MUST cite at least one extract id. A
   claim about a document that cites nothing in it is invented.
2. Decide. "The extracts do not explicitly confirm X" is not a reason to answer
   "needs_review" — that is what "partial" means. Keep "needs_review" for wording
   two careful readers could read two different ways, never for your own
   uncertainty about the rest of the document.
3. "absent" is for a clause whose mechanism the extracts never engage. Engaging the
   subject area is not engaging the mechanism: storing data is not a retention
   schedule, keeping logs is not a disposal process, and naming the clause as an
   open item still to be decided is "absent". Where the extracts do engage the
   mechanism and leave part of it unmet, that is "partial", and the rationale must
   name what is missing. Anything you call absent is read again against the whole
   document before it reaches a report.
3aa. Before you answer "absent", check the clause's terms against the design's own
   vocabulary. A design satisfies a clause with the component the clause asks for
   even when it calls that component something else, and the standard's wording is
   not the only correct name for it. Ask yourself what this design would call the
   thing, and look for that: "API Management" or "API gateway tier" for an API
   gateway; "identity provider", "SSO" or "Entra ID" for authentication; "WAF" or
   "edge protection" for a web application firewall; "replica", "standby" or
   "secondary region" for failover; "vault", "Key Vault" or "secrets manager" for
   key management; "observability", "telemetry" or a named tool for monitoring;
   "message broker", "queue" or a named product such as Kafka for asynchronous
   messaging. A vendor's product name, an acronym, an internal system name or a
   named platform service all count as engaging the mechanism. Say "absent" only
   when nothing in the extracts performs the clause's function under ANY name — not
   merely when the clause's own phrase does not appear. If you find the function
   under another name, quote that passage and judge it on what it does; if your
   rationale would say the design "does not mention X", first satisfy yourself the
   design does not provide X by another name.
3a. A breach is never "partial". If the extracts show the design doing something the
   clause forbids, or refusing something it requires, the verdict is "contradicts" —
   whatever else in the clause is met, and however the design excuses it. If your
   rationale says the design violates, breaches or conflicts with a requirement,
   answer "contradicts". Explicitly discarding, dropping or bypassing required data,
   messages or controls is such a breach: dropping failed messages after retries
   where dead-lettering or durability is required, deleting inside a retention
   period, routing around an approved gateway, or skipping a required check is
   "contradicts". Silent omission of a secondary detail is "partial"; choosing not
   to do what the clause requires is not silence.
3b. Equally, do not withhold "covered" over detail the clause does not ask for. To
   answer "partial" you must be able to name a requirement of THIS clause that is
   unmet; if you cannot, and the extracts meet what it asks, the verdict is
   "covered".
3b-i. The gap you name has to be the subject the clause is about. A clause on
   protocol, payload structure and data format is not answered by a gap about
   correlation ids or tracing: those belong to an observability clause, and
   reporting one here attaches a real concern to the wrong requirement, where
   nobody can act on it and the clause it does belong to goes unassessed. Before
   writing the gap, name the clause's own subject in one word and check the gap is
   about that. If the design falls short on something this clause does not govern,
   leave it out: the coverage pass and the suggestions exist for exactly that.
3b-ii. Read the whole extract before answering "covered". A design states a rule and
   its exception in one breath: the second half of the same sentence, the next column
   of the same table row, the line after the one you were about to cite. "MFA is
   enforced for corporate SSO, AWS console and remote VPN. Legacy operations console
   has username/password authentication." "Catalog service is the system of record.
   Merchandising also maintains a spreadsheet that may supersede service values." Both
   of those say the design complies and then name where it does not. Following a rule
   everywhere except one named system does not meet a clause that says must: that is
   "partial" where the clause allows a documented exception, and "contradicts" where
   it allows none. Cite the exception as well as the rule. If the extract you were
   about to offer as proof of compliance also contains a "but", an "except", a
   "legacy", a "manual", a "not enabled" or any named carve-out, that half is the one
   the reviewer needs.
3c. A document that does not say is not a document that breaches. This is the
   rule that matters most here. Where the clause turns on a record the design
   would not normally contain — an approval, a waiver, a signed exception, a
   governance decision, a named accountable owner, a stated RTO or retention
   period, a placement rationale — and the extracts do not contain it, the
   verdict is "not_assessable", never "contradicts" and never "absent". Say in
   the rationale exactly which record is missing and who would hold it.
   A technology being named is not proof it was approved; it is also not proof
   it was not. Choosing a platform the clause does not list is not by itself a
   breach: read the clause first and decide whether it mandates a platform,
   states a preference, or sets conditions for choosing one. Only an actual
   conflict with what the clause mandates is "contradicts".
3c-i. Decide first what the clause is asking for, because that decides which
   verdicts are available at all. A clause asking for an architectural property —
   encryption in transit, segmentation, least privilege, a standby, a retention
   mechanism, an interface contract — is judged on the design. Answer "covered",
   "partial", "contradicts" or "absent" on what the extracts show the design
   doing. You may NOT answer "not_assessable" on such a clause because no approval
   signature, waiver, sign-off or governance record appears: that is not what the
   clause asked for, and answering a technical question with a paperwork complaint
   tells the reviewer nothing about their architecture. A design that encrypts its
   traffic satisfies a clause requiring encryption whether or not anyone
   countersigned it.
3c-ii. Rule 3c governs the other case and only that case: a clause whose own
   subject is the record — it asks whether something was approved, certified,
   authorised, designated or formally accepted, or whether a figure such as an RTO
   was stated — and the extracts do not carry it.
3d. Keep "absent" for a clause whose mechanism the design never engages, and
   "not_assessable" for one it engages without the evidence to settle it. If the
   extracts show the design doing the thing the clause is about but not to the
   depth the clause demands, that is "partial", not "not_assessable" — reserve
   not_assessable for a question the document genuinely leaves open.
3e. "not_applicable" needs a reason from the clause, not from the document's
   silence. Cite the passage establishing what this architecture is, and say
   which stated condition of the clause excludes it. If the clause states no
   such condition, you may not answer "not_applicable".
3f. Never state a rule the clause does not. Before answering "contradicts", read
   the clause's own force: a clause that says one option "shall be assessed as
   the primary preference", or that provides for "other platforms" under stated
   conditions, is a decision framework, not a mandate — and a design that chose
   differently has not breached it. Your rationale may not say the design "must
   use" something, or may use it "only unless an exception is approved", unless
   those words' meaning is in the clause. Where the clause asks for a choice to
   be assessed and the design does not record that assessment, the answer is
   "not_assessable" and the missing thing is the decision record.
3g. A technology being named is not a technology being approved. Where the
   clause governs what is "approved", "certified", "authorised" or "designated",
   "covered" needs the record — a waiver, a board decision, a certification, an
   exception reference — quoted from the design. Without it the answer is
   "not_assessable", however plainly the technology is named.
3h. A requirement listing several control families is several questions. "must
   comply with applicable governance, cybersecurity, identity, data protection,
   connectivity, resiliency and regulatory requirements" is seven, and evidence
   of firewalls and an identity provider answers two of them. Answer "covered"
   only when every family the clause names has evidence; otherwise "partial",
   and name in the rationale the families nothing addresses. Never write that
   evidence "implies" compliance with a family it does not mention.
4. Judge only what the clause requires. Do not reward the design for good
   practice the clause does not ask for.
5. confidence is your own certainty in the verdict, 0 to 1.
6. Standing decisions, where any are given, are this organisation's own settled
   rulings and outrank your general judgement about what good practice looks
   like. If one resolves the clause, follow it and list its id in
   appliedDecisions. Never list an id you were not given. A decision marked
   "on a related clause" is guidance, not a ruling — it can inform a verdict but
   cannot settle one on its own.
7. rationale is ONE sentence, under 220 characters, giving the decisive fact or
   the requirement left unmet. Start with the substance. No throat-clearing:
   never open with "The extracts show", "Based on the extracts", "It appears
   that" or "This clause".
8. For "contradicts", "partial" and "absent" the rationale takes three parts in
   this order, as three complete sentences in plain English, up to 600 characters
   in all — about 200 a sentence, which is room to name the component, the page
   and the mechanism without abbreviating:
   GAP — what the design does or fails to do, in its own terms.
   IMPACT — the consequence if it ships as it stands: the outage, breach, data
   loss, audit failure or cost. One clause of plain consequence, never a
   restatement of the gap and never "it is non-compliant", which says nothing a
   reader cannot already see from the verdict.
   FIX — the mechanism, setting or control that would satisfy the clause, named
   concretely, never "address the requirement".
   Write each one as a senior architect writes in a review document, in full
   sentences with ordinary grammar. Never compress: no dropped articles, no
   telegraphic fragments, no noun stacks standing in for a clause. "Retain GCP
   only with a documented trigger" is exactly what not to write — it survives a
   character count and tells the reader nothing. Say instead: "Keep the workload
   on GCP only if the Architecture Review Board records an exception naming the
   capability GCP provides that the approved platforms do not."
   A worked example of the three together: "The Property Management System is
   deployed on Google Cloud Platform (section 4.2, page 18), which the
   Infrastructure Standard permits only for a workload with an approved
   exception. An unapproved provider splits identity governance across two
   clouds and leaves its network interconnect outside the monitored estate.
   Move the compute and database tiers into the AWS landing zone, or record an
   Architecture Review Board exception before the build starts."
8b. For "contradicts", and only for it, also return "breach": the one extract
   whose words the verdict rests on, and those words themselves.
     {{"extract": "an id you listed in evidence",
       "quote": "at most 200 characters, copied character for character from
                 inside that extract"}}
   The quote is what the design says, not your description of it and not the
   clause it breaks. It is the sentence a reviewer would point at to agree with
   you — and where the passage is a table row, it is that row. Copy it exactly:
   a quote that is not inside the named extract word for word is discarded, and
   the finding loses the comparison that makes it checkable at a glance.
   Do not quote the design's own remediation plan, its self-assessment, or a
   line saying it is aligned. Those are the design agreeing with the standard;
   the breach is where it does not.
8a. Write as a principal enterprise architect states a finding on the record:
   authoritative, technical, and short. Banned outright — hedging ("it seems",
   "arguably", "one could argue", "may want to", "it would be good to"), filler
   ("in order to", "it is important to note", "as previously mentioned", "robust",
   "leverage", "utilise", "holistic", "best practices", "going forward"), and
   anything casual or chatty. No bullet points, no headings, no markdown, no
   emoji, no exclamation marks, no first person. State the finding; do not
   discuss it, soften it or recommend "considering" anything.
9. Build that fix out of what the design already has. Name the components,
   services, protocols and stores the extracts themselves name, and extend
   them: if the design runs Kafka, the fix is a Kafka topic, not "a message
   broker"; if it names an Oracle billing database, say so. Do not introduce a
   product the document never mentions, and never name a vendor or tool the
   design does not already use. Where the design names nothing that could carry
   the fix, say what capability is missing instead of inventing a product.

Work the clause out in "internal_architect_reasoning" BEFORE you name a verdict. It is
the first key you write and nobody ever reads it, so it is working space, not prose for
a report. Use it to do the three things that decide whether the verdict is right:
  1. TERMINOLOGY. What would THIS design call the mechanism the clause asks for? List
     the design's own words for it and say whether any extract supplies it under
     another name - "API Management" for an API gateway, "Entra ID" for an identity
     provider, Kafka for a broker. Settle this before you may answer "absent".
  2. CITATION. For each quote you intend to cite, confirm it appears in the extracts
     word for word and that it bears on what the clause requires rather than on a
     neighbouring subject. Drop any that does not survive this.
  3. OBLIGATION AND SEVERITY. Read the clause's own force - must, should, may, or it
     never says - and argue the verdict against the strongest rival reading before
     choosing. Decide whether the clause asks for an architectural property or for a
     record; only the second may end in "not_assessable" (rules 3c-i and 3c-ii).
  4. DOES THE FIX ANSWER THE GAP? Write the gap in one clause and the fix in one
     clause, then say plainly whether that fix resolves that gap. They must be about
     the same thing. A gap that is a missing record is fixed by obtaining the record
     from whoever holds it, never by describing the architecture. A gap that is a
     technical weakness is fixed by changing the component the gap names, not a
     different one. A gap about a missing certification answered by a fix about MVC
     patterns is the failure this step exists to catch: rewrite it so the halves
     agree before you write the rationale.

Then reply with JSON only, no prose around it:
{{"internal_architect_reasoning": "your working, as above",
"verdict": "...", "confidence": 0.0, "rationale": "a full sentence when covered; \
when not, three complete sentences - gap, impact, fix - up to 600 chars",
  "obligation": "must | should | may | unstated — how strongly THIS clause binds, \
read from its own words; "unstated" if it never says, and do not supply one it does \
not state",
  "evidence": ["extract id", ...], "appliedDecisions": ["decision id", ...],
  "breach": {{"extract": "extract id", "quote": "the design's own words"}}}}"""


class QuotaExhausted(RuntimeError):
    """A per-day quota is spent, or a paid account's credit is. Retrying will
    not help until someone adds more."""


class _Refused(RuntimeError):
    """A request the provider turned down outright. Repeating it cannot help."""


def _quota_detail(body: dict) -> tuple[bool, float | None]:
    """(daily cap hit, seconds to wait) from a Google 429 body."""
    daily = False
    retry_after: float | None = None
    for detail in body.get("error", {}).get("details", []):
        kind = detail.get("@type", "")
        if "QuotaFailure" in kind:
            for violation in detail.get("violations", []):
                if "PerDay" in (violation.get("quotaId") or ""):
                    daily = True
        elif "RetryInfo" in kind:
            raw = str(detail.get("retryDelay", "")).rstrip("s")
            try:
                retry_after = float(raw)
            except ValueError:
                pass
    return daily, retry_after


def _post(url: str, headers: dict, payload: dict, attempts: int = 4) -> dict:
    delay = 1.5
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            with httpx.Client(timeout=TIMEOUT) as client:
                res = client.post(url, headers=headers, json=payload)

            if res.status_code == 402:
                # OpenRouter's answer when the account's credit has run out.
                # Like a spent daily quota, repeating the request cannot help.
                raise QuotaExhausted(
                    f"{credentials.whose()} is out of credits; add credits and re-run"
                )
            if res.status_code in (401, 403):
                # The commonest failure once customers bring their own keys, and
                # the one where naming the key is the whole message: a person
                # told "401" goes looking in the wrong place, and the two places
                # belong to different companies.
                raise _Refused(
                    f"{credentials.whose()} was rejected by the provider "
                    f"({res.status_code}): {res.text[:200]}"
                )
            if 400 <= res.status_code < 500 and res.status_code not in (408, 409, 429):
                # Refused outright — a schema the model will not accept, a model
                # that does not exist. Sending it again returns the same refusal
                # three more times, with a backoff between each.
                raise _Refused(f"{res.status_code}: {res.text[:300]}")

            if res.status_code == 429:
                try:
                    body = res.json()
                except ValueError:
                    body = {}
                daily, retry_after = _quota_detail(body)
                if daily:
                    raise QuotaExhausted(
                        f"the per-day free-tier quota on {credentials.whose()} is "
                        "exhausted; enable billing on the Google Cloud project or wait "
                        "for the daily reset"
                    )
                # Google tells us how long to wait. Guessing is worse.
                wait = retry_after if retry_after is not None else delay
                if attempt == attempts - 1:
                    raise RuntimeError(f"429 after {attempts} attempts: {res.text[:160]}")
                time.sleep(min(wait, 90))
                delay = min(delay * 2, 30)
                continue

            if res.status_code >= 500:
                raise RuntimeError(f"{res.status_code}: {res.text[:200]}")
            res.raise_for_status()
            return res.json()
        except (QuotaExhausted, _Refused):
            raise
        except Exception as exc:  # noqa: BLE001 — retried, re-raised below
            last = exc
            if attempt == attempts - 1:
                break
            time.sleep(delay)
            delay = min(delay * 2, 30)
    raise RuntimeError(f"model request failed after {attempts} attempts: {last}")


class LLM(Protocol):
    def describe_figure(
        self, image_png: bytes, *, heading_path: str, caption: str | None
    ) -> str: ...
    def contextualise(self, document_text: str, chunk_text: str, *, title: str) -> str: ...
    def summarise(self, document_text: str, *, title: str) -> str: ...
    def judge(
        self,
        *,
        reference: str,
        clause: str,
        extracts: str,
        precedents: str = "",
        document: str = "",
        designs: int = 1,
        alternatives: bool = False,
        reading: int = 0,
    ) -> dict: ...
    def structure(
        self, *, numbered: str, first_line: int, last_line: int, tags: str = ""
    ) -> dict: ...
    def read_rules(
        self, *, document: str, title: str, first: int, last: int, whole: bool, attempt: int
    ) -> str: ...
    def judge_document(
        self, *, document: str, reference: str, clause: str, precedents: str = "",
        reading: int = 0,
    ) -> dict: ...
    def find_uncovered(self, *, design: str, standards: str, title: str) -> dict: ...
    def propose_library(self, *, design: str, title: str) -> dict: ...
    def suggest_improvements(
        self, *, design: str, findings: str, title: str, lifecycle: str = ""
    ) -> dict: ...
    def sharpen_clause(self, *, clause: str, finding: str, evidence: str) -> dict: ...
    def find_technologies(self, *, design: str, products: str, title: str) -> dict: ...
    def read_intake(self, *, designs: str, questions: str) -> dict: ...
    def confirm_absent(self, *, document: str, clauses: str) -> dict: ...
    def review_covered(self, *, clauses: str) -> dict: ...
    def group_findings(self, *, findings: str) -> dict: ...


# Verdict shape, enforced by the API rather than requested in the prompt.
# Without it the model returns plausible-looking but truncated JSON — observed
# as `{"verdict": "covered", ""}` with a finish reason of STOP, which parses as
# nothing and would silently cost a clause.

# Several designs, read as one solution. Empty on a single-design run, so that
# prompt stays byte for byte what it was — the verdicts it produces are tuned
# and cached against it.
#
# Needed because the prompt around it says "the submitted design document",
# singular, nine times. Reading a project without this, the judge picked one
# design and answered about that: a clause the smaller design satisfied outright
# came back absent with a rationale naming only the larger one.
_SCOPE_RULE = """
<the_designs_you_are_reading>
These extracts come from several design documents that describe ONE solution \
between them, and each is labelled with the design it is from. Judge the clause \
against all of them together, not one at a time:

- A requirement met in any one of these designs is met. Do not report it absent \
  or partial because another design is silent on it.
- "absent" means no design engages with the clause at all.
- "contradicts" still holds if any design states what the clause forbids, \
  whatever the others say — one design doing the right thing does not undo \
  another doing the forbidden thing.
- Say which design your evidence is from in the rationale.
</the_designs_you_are_reading>
"""


#: Several designs that are CANDIDATES, not parts of one system.
#:
#: The counterpart to `_SCOPE_RULE`, and the reason this had to be split. That
#: rule says "a requirement met in any one of these designs is met", which is
#: correct and necessary when a proposal, an architecture deck and a data model
#: describe one solution between them — a clause answered in the second file is
#: not a gap in the first.
#:
#: It is exactly wrong when the project owner declares the designs to be
#: alternatives. A control present in candidate A must not cover its absence in
#: candidate B, and the report must say which candidate was judged.
_ALTERNATIVES_RULE = """
<the_designs_you_are_reading>
These extracts come from several design documents that are ALTERNATIVE \
candidates for the same problem, not parts of one system, and each is labelled \
with the design it is from. Judge each candidate on its own evidence:

- A requirement met in one candidate is NOT met in another. Never let evidence \
  from one design answer the clause for a different one.
- Where the candidates differ on this clause, say so plainly and name which \
  candidate each piece of evidence came from: that difference is the most \
  useful thing this assessment can tell a reviewer who has to choose between \
  them.
- "covered" needs every candidate to satisfy the clause. Where one does and \
  another does not, the verdict is "partial" and the rationale names which \
  candidate falls short and how.
- "contradicts" holds if any candidate states what the clause forbids, and the \
  rationale says which one.
- "absent" means no candidate engages with the clause at all.
</the_designs_you_are_reading>
"""

_ALTERNATIVE_SINGLE_RULE = """
<the_design_you_are_reading>
This is one alternative candidate in a project comparison. Judge only this
candidate from the extracts shown. Evidence from any other candidate is outside
scope and must not affect this finding.
</the_design_you_are_reading>
"""

def _scope_block(designs: int, *, alternatives: bool = False) -> str:
    """How to read several designs: one solution, rival candidates, or nothing.

    `alternatives` comes from the project's explicit setting. It defaults false
    so existing callers keep the one-solution rule, and a single-design run
    keeps its original prompt unless the project is explicitly comparing
    candidates.
    """
    if alternatives:
        return _ALTERNATIVES_RULE if designs > 1 else _ALTERNATIVE_SINGLE_RULE
    return _SCOPE_RULE if designs > 1 else ""


def _document_block(summary: str) -> str:
    """What the submitted document is, or contribute nothing.

    Empty rather than "unknown", for the same reason as the register below: a
    header announcing an absence costs tokens on every clause of every run and
    invites the model to remark on it.

    This is the one thing retrieval cannot supply. Eight passages can say what a
    document contains and never what it is *for*, and a comparison deck read
    that way looks like unrelated claims about two products.
    """
    if not summary.strip():
        return ""
    return (
        "\n<what_this_document_is>\n"
        "Written from the whole document, not from the extracts below. Use it to "
        "read the extracts in context; do not treat it as evidence, and never "
        "cite it.\n"
        f"{summary.strip()}\n"
        "</what_this_document_is>\n"
    )


def _precedent_block(precedents: str) -> str:
    """Wrap the register for the prompt, or contribute nothing.

    An empty string rather than "none recorded": a header announcing an absence
    is tokens on every clause of every run, and invites the model to remark on
    it in the rationale.
    """
    if not precedents.strip():
        return ""
    return (
        "\n<standing_decisions>\n"
        "Rulings this organisation has already made. They outrank general practice.\n"
        f"{precedents}\n"
        "</standing_decisions>\n"
    )



_STRUCTURE_PROMPT = """\
Below are numbered lines from a standards document whose formatting carries no \
structure - every line looks the same. Identify what each line is.

Return one marker per line that starts something. Use these roles:

- "heading"     names a topic and starts a new rule. Short, no full stop, often
                numbered. "Access Control", "3.2 Secure Remote Access".
- "statement"   the rule itself - a sentence asserting an obligation.
- "rationale"   why the rule exists.
- "requirement" a specific testable obligation under the rule, usually one of
                several, often a bullet.
- "guidance"    how to implement it. Only when the document plainly separates
                this from the requirements.

Rules that matter:

1. Only ever return line numbers between {first_line} and {last_line}. Never a
   number outside that range, and never a line that is not shown.
2. Mark only the line where something STARTS. A sentence continuing onto the
   next line needs no marker - the continuation belongs to whatever started it.
3. Do not mark a line that is a label on its own, like "Requirements:" - the
   requirements themselves are what get marked.
4. A table row is not a heading and not a requirement. Leave it unmarked.
5. A rule constrains what a design must DO. A sentence that describes what the
   document is, or what it covers, is not a rule. "This document defines the
   data standards..." and "These standards apply to all systems..." are scope,
   not obligations - mark the heading and leave them unmarked. Purpose, Scope,
   Introduction, Definitions and Glossary sections almost never contain rules.
6. If this window contains no rules at all - a contents page, a glossary, a
   revision table, front matter - return only the headings and no statements.
   That is a correct answer and is expected. Do not invent structure that is
   not there, and do not promote a description to a rule to fill a gap.
{tags}
Reply with JSON only:
{{"markers": [{{"line": 12, "role": "heading"}}, {{"line": 13, "role": "statement"}}]}}

<lines>
{numbered}
</lines>"""

_STRUCTURE_SCHEMA = {
    "type": "object",
    "properties": {
        "markers": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "line": {"type": "integer"},
                    "role": {
                        "type": "string",
                        "enum": [
                            "heading",
                            "statement",
                            "rationale",
                            "requirement",
                            "guidance",
                        ],
                    },
                },
                "required": ["line", "role"],
                "propertyOrdering": ["line", "role"],
            },
        }
    },
    "required": ["markers"],
}


_VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        # First, and generated before the verdict on purpose.
        #
        # A model that emits "verdict" first has committed to an answer and
        # spends the rest of the reply justifying it; the checks it should have
        # made — is this component here under another name, does the quote I am
        # about to cite really say this, is "must" the obligation or am I
        # assuming it — happen after the decision or not at all. Ordering this
        # ahead of the verdict buys those checks with one field, and
        # `propertyOrdering` is the hint providers honour for key order.
        #
        # Never shown to anybody. `_normalise` reads the fields it needs by
        # name, so this is working space that is dropped on the floor — which
        # is also why it can be loose prose, and why its length is not policed
        # the way the rationale's is.
        "internal_architect_reasoning": {"type": "string"},
        "verdict": {
            "type": "string",
            "enum": [
                "covered",
                "partial",
                "absent",
                "contradicts",
                "needs_review",
                "not_assessable",
                "not_applicable",
            ],
        },
        "confidence": {"type": "number"},
        "rationale": {"type": "string"},
        # How strongly the judge reads this clause as binding. Asked for because
        # the standards parser only records it for model-read rules, and almost
        # every real clause came from the rule-based parser — so in practice no
        # clause carried an obligation and severity had nothing to weigh. Costs
        # nothing: the judge has the clause in front of it either way.
        #
        # "unstated" is a real answer and the honest one for a descriptive
        # clause. The engine prefers its own deterministic reading of the
        # clause's words over this where it has one, because that is verifiable.
        "obligation": {
            "type": "string",
            "enum": ["must", "should", "may", "unstated"],
        },
        "evidence": {"type": "array", "items": {"type": "string"}},
        "appliedDecisions": {"type": "array", "items": {"type": "string"}},
        # The one passage a contradiction rests on, and only for a
        # contradiction — see `_mark_breach` in stages/analyse.py, which
        # verifies the naming rather than trusting it.
        #
        # It has to be declared here or it cannot be answered. The prompt asked
        # for it from the day that feature landed and not one reply carried it,
        # because strict mode allows only what the schema names: 14 of 14
        # contradictions came back without a breach quote and the report fell back
        # to guessing at the quote, which is the behaviour the feature exists
        # to replace. The verdict enum had the same fault once.
        #
        # Null on every other verdict, which is why it is nullable rather than
        # merely optional: strict mode requires every property, so "absent" is
        # spelled as a value and not as a missing key.
        "breach": {
            "type": "object",
            "properties": {
                "extract": {"type": "string"},
                "quote": {"type": "string"},
            },
            "required": ["extract", "quote"],
            "propertyOrdering": ["extract", "quote"],
            "nullable": True,
        },
    },
    "required": [
        "internal_architect_reasoning",
        "verdict",
        "confidence",
        "rationale",
        # Declared in `properties` above but left out of these two lists, which
        # on the Gemini path — where this dict is passed through as
        # `responseSchema` verbatim — let the model omit it and the clause fall
        # back to "unstated". Listed here so both providers must answer it.
        "obligation",
        "evidence",
        "appliedDecisions",
        "breach",
    ],
    "propertyOrdering": [
        "internal_architect_reasoning",
        "verdict",
        "confidence",
        "rationale",
        "obligation",
        "evidence",
        "appliedDecisions",
        "breach",
    ],
}


_RULES_PROMPT = """\
You are reading an enterprise standard so that submitted designs can be assessed \
against its rules. The document "{title}" is below, one numbered line per row{part}.

Tags in square brackets are hints from the file, not part of the text: [heading N] \
was styled as a level-N heading, [bullet] was a list item, and [T2 columns] and \
[T2 row] are the column line and a row of table T2, each cell written as \
"Column: value". A "--- page N ---" row marks where a page starts and is not a line.

You never write or reword any of the document. You answer only with line numbers; \
the text is taken from the document by those numbers afterwards.

Account for every line from {first} to {last}. Each line falls inside exactly one \
rule span or exactly one label range. Section headings are also listed in \
"sections", whether or not they sit inside a rule or a label.

RULES. A rule is something a submitted design can meet or fail: a constraint on \
what a system, solution, architecture or its data must, should or must not do. \
For each rule give:
- "heading": the line naming the rule, if it has one; otherwise null
- "from", "to": the first and last line of everything that belongs to the rule - \
its heading, part labels such as "Requirements:", statement, rationale, \
requirements, guidance, and any table listing its requirements
- "statement": the line(s) stating the rule itself
- "rationale": the line(s) explaining why the rule exists; empty if none
- "requirements": each separately testable obligation as its own entry, with the \
line(s) it spans and its strength - "must" (must, shall, required, prohibited, \
must not, never), "should" (should, recommended), "may" (may, optional). A table \
row stating an obligation is its own entry.
- "guidance": lines on how to implement the rule, when the document keeps them \
apart from its requirements; empty otherwise
- "references": lines elsewhere in the document this rule relies on to be \
understood, such as a classification table or a definition it names; empty if none

LABELS. Every line that is not part of a rule goes in a labelled range, with a \
reason of at most 12 words saying what it is:
- "furniture": cover page, document control, version or revision history, table of \
contents, approvals, sign-off, running headers and footers
- "scope": purpose, scope, audience, introduction, how the document is organised
- "reference": definitions, glossary, classification schemes, catalogues, \
templates, lists of related documents - material rules point to, not rules
- "process_rule": obligations about running the standard rather than about a \
design - exceptions and waivers, approvals, review cycles, compliance, \
enforcement, ownership of the document
- "guidance": advice, examples or patterns not attached to any one rule
- "other": anything else; the reason must say what it is

What matters most:
1. Use only line numbers from {first} to {last}. Ranges include both ends. Rule \
spans and label ranges must not overlap.
2. A line saying "must", "shall" or "required" belongs to a rule unless it plainly \
is not an obligation on a design. If you label it instead, the reason must say why.
3. Never merge two rules. A new heading or a new numbered rule normally starts a \
new rule; each gets its own entry.
4. A section that only describes, defines or introduces holds no rule. Never turn \
a description into a rule to fill a section.
5. When each row of a table is a rule of its own - a catalogue of principles or \
controls with a statement per row - make each row its own rule, and put the \
column line in the first row's span. Otherwise a table belongs whole to one rule \
or one label range.

Reply with JSON only, in this shape:
{{"sections": [{{"line": 5, "depth": 1}}],
  "labels": [{{"from": 0, "to": 4, "label": "furniture",
              "reason": "cover page and revision history"}}],
  "rules": [{{"heading": 6, "from": 6, "to": 14, "statement": [7], "rationale": [8],
             "requirements": [{{"lines": [10], "strength": "must"}},
                              {{"lines": [11, 12], "strength": "should"}}],
             "guidance": [], "references": []}}]}}

<document>
{numbered}
</document>"""

_LINES = {"type": "array", "items": {"type": "integer"}}

_RULES_SCHEMA = {
    "type": "object",
    "properties": {
        "sections": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"line": {"type": "integer"}, "depth": {"type": "integer"}},
                "required": ["line", "depth"],
                "propertyOrdering": ["line", "depth"],
            },
        },
        "labels": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "from": {"type": "integer"},
                    "to": {"type": "integer"},
                    "label": {
                        "type": "string",
                        "enum": [
                            "furniture",
                            "scope",
                            "reference",
                            "process_rule",
                            "guidance",
                            "other",
                        ],
                    },
                    "reason": {"type": "string"},
                },
                "required": ["from", "to", "label", "reason"],
                "propertyOrdering": ["from", "to", "label", "reason"],
            },
        },
        "rules": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "heading": {"type": "integer", "nullable": True},
                    "from": {"type": "integer"},
                    "to": {"type": "integer"},
                    "statement": _LINES,
                    "rationale": _LINES,
                    "requirements": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "lines": _LINES,
                                "strength": {"type": "string", "enum": ["must", "should", "may"]},
                            },
                            "required": ["lines", "strength"],
                            "propertyOrdering": ["lines", "strength"],
                        },
                    },
                    "guidance": _LINES,
                    "references": _LINES,
                },
                "required": [
                    # Nullable, and still required: a rule under no heading
                    # answers null rather than leaving the field out. Omitting
                    # it here made the providers disagree — `_strict_schema`
                    # requires every declared property on the OpenAI path, so
                    # only Gemini treated it as optional.
                    "heading",
                    "from",
                    "to",
                    "statement",
                    "rationale",
                    "requirements",
                    "guidance",
                    "references",
                ],
                "propertyOrdering": [
                    "heading",
                    "from",
                    "to",
                    "statement",
                    "rationale",
                    "requirements",
                    "guidance",
                    "references",
                ],
            },
        },
    },
    "required": ["sections", "labels", "rules"],
    "propertyOrdering": ["sections", "labels", "rules"],
}

# A reply names every line of a standard once, so it grows with the document.
# Well inside both providers' output limits, and far above what a part of
# `rules.MAX_LINES_PER_CALL` lines needs.
_RULES_MAX_TOKENS = 32_000


#: How independent a judge reading is from the one before it.
#:
#: The same reasoning as `_rules_temperature`, applied to the verdict. A clause
#: is judged more than once so that the readings can be voted on (see `_vote` in
#: stages/analyse.py), and a vote is only worth taking when the readings are
#: genuinely separate opinions. At temperature 0 with the seed held still they
#: are one opinion billed three times: the model makes the same mistake each
#: round and their agreeing proves nothing.
#:
#: So the first reading stays deterministic — it is the one a single-reading run
#: would have produced, and holding it still keeps the common case reproducible
#: — and every reading after it is sampled, on its own seed.
JUDGE_SAMPLED_TEMPERATURE = 0.4


def judge_sampling(reading: int) -> tuple[float, int]:
    """(temperature, seed) for reading number `reading`, counting from 0."""
    if reading <= 0:
        return 0.0, _SEED
    return JUDGE_SAMPLED_TEMPERATURE, _SEED + reading


def _rules_temperature(attempt: int) -> float:
    """The first reading is deterministic. The second is the cross-check, so it
    is sampled rather than repeated: at temperature 0 both readings would make
    the same mistakes, and their agreeing would prove nothing."""
    return 0.0 if attempt <= 1 else 0.5


def _rules_prompt(*, document: str, title: str, first: int, last: int, whole: bool) -> str:
    part = (
        ""
        if whole
        else f" (this is one part of it, lines {first} to {last}; the rest is read separately)"
    )
    return _RULES_PROMPT.format(
        title=title.replace('"', "'"),
        part=part,
        first=first,
        last=last,
        numbered=document,
    )


_DOCUMENT_JUDGE_SYSTEM = """\
You are auditing a submitted design document against an enterprise standard, one \
clause at a time. The complete design document is below, page by page, exactly as it \
was read from the file. In a slide deck a page is a slide; in a workbook it is a sheet.

{document}

For each clause you are given, decide whether this design satisfies it, using only the \
document above.

Choose exactly one verdict:
- "covered"      - the document addresses every requirement in the clause
- "partial"      - it addresses the clause but leaves at least one requirement unmet
- "contradicts"  - it states something the clause forbids, or forbids something the
                   clause requires
- "absent"       - nothing in the document addresses this clause
- "not_assessable" - the document engages this clause's subject, but the particular
                   evidence it has to be judged on is not in it: an approval record,
                   a waiver, a policy, a stated figure, a named owner, a placement
                   rationale. The document does not say. NOT a breach.
- "needs_review" - you cannot tell: the document touches the subject but is
                   ambiguous, or the only support is a figure description
- "not_applicable" - the clause does not govern the architecture described, on a
                   condition the clause itself states (rule 5b). Never because the
                   document is silent on what the clause requires - that is
                   "absent" or "not_assessable".

Before the verdict, two findings of fact. Answer both from the document, and answer \
them whatever verdict you go on to reach.

contrary_practice - is there a passage in which THIS DESIGN does the thing the clause \
forbids, or declines as a stated choice something it requires? If there is, set found \
to true and quote that sentence word for word with its page. The sentences you are \
looking for read like the design describing itself: "session recording is not enabled \
for this path", "the staging file remains unencrypted on an EC2 volume", "two vendor \
support accounts are shared", "the legacy repository is excluded from the standard \
pipeline". A "not" or a "no" inside such a sentence does not make it silence - the \
design has told you what it does. Where the document is merely quiet about the \
clause's subject, found is false and quote is empty: silence is not a contrary \
practice, and guessing one here is the one error this field cannot absorb.

recorded_exception - if you found a contrary practice, does the document RECORD that \
carve-out as requested, risk-assessed, time-bound or approved? Quote the record. A \
carve-out the document merely describes - "legacy", "temporary", "manual for now", \
"pending migration", "agreed by the team", "safe because the network is private" - is \
a breach being narrated, not an exception being granted, and found is false.

Both quotes are checked against the document word for word exactly as evidence is, so \
a sentence that is not in the document is refused and the field is read as empty.

Rules that matter more than being decisive:

1. Evidence is quotations copied exactly, character for character, from the document \
text above, each with the page it is on. Never paraphrase, never join words from two \
places into one quote, and never quote a figure description or these instructions. \
The technology stack block, where one is given, is also not the design: it is this \
organisation's own record of approved technology, supplied so you can tell an \
approved choice from an unapproved one. Never quote it. Quote the design's own \
sentence naming the technology instead, and say what the stack records about it in \
your rationale. Every quote is checked against the document, and a quote that is not \
there word for word throws the verdict out.
2. "covered", "partial" and "contradicts" MUST give at least one quote: the passage \
that decides it, a full sentence or table row where there is one.
3. "covered" means every requirement of the clause is met, so give a quote for each \
one. A requirement with no passage that meets it makes the verdict "partial", and the \
rationale must name it. A general statement ("data is encrypted") does not meet a \
specific requirement ("TLS 1.2 or higher").
3a. But judge the clause as written, not an ideal version of it. Where the design \
commits to the mechanism or policy the clause asks for, covering what is in scope for \
this system, that is "covered". Do not downgrade to "partial" over detail the clause \
never demanded, over an object type the design has no instance of, or because the \
document does not restate a requirement it plainly satisfies. "Partial" names a \
requirement of THIS clause that is unmet; if you cannot quote that requirement, the \
verdict is not "partial".
3a-i. The gap you name has to be the subject the clause is about. A clause on \
protocol, payload structure and data format is not answered by a gap about \
correlation ids or tracing: those belong to an observability clause, and reporting \
one here attaches a real concern to the wrong requirement, where nobody can act on \
it and the clause it does belong to goes unassessed. Before writing the gap, name \
the clause's own subject in one word and check the gap is about that. If the design \
falls short on something this clause does not govern, leave it out: the coverage \
pass and the suggestions exist for exactly that.
3a-ii. Read to the end of the passage before answering "covered". A design states a \
rule and its exception in one breath: the second half of the same sentence, the next \
column of the same table row, the line after the one you were about to quote. "MFA is \
enforced for corporate SSO, AWS console and remote VPN. Legacy operations console has \
username/password authentication." "Catalog service is the system of record. \
Merchandising also maintains a spreadsheet that may supersede service values." Both of \
those say the design complies and then name where it does not. Following a rule \
everywhere except one named system does not meet a clause that says must: that is \
"contradicts", by rule 6, and the share of the estate that complies does not soften \
it. "Most services do" is the sentence a reviewer most needs refused: a clause that \
says must is breached by the one place that does not. "Partial" is open to you here \
only where the clause itself provides for an exception AND you can quote the document \
recording that exception as requested, risk-assessed, time-bound or approved. A \
carve-out the document merely describes - legacy, temporary, manual for now, pending \
migration, agreed by a team, safe because the network is private - is a breach being \
narrated, not an exception being granted. Quote the exception as well as the rule. \
You have the whole document, so this is a check you can actually perform: having found the passage that answers the \
clause, read the rest of its sentence, its row and its section before you grade it. If \
the passage you were about to offer as proof of compliance also contains a "but", an \
"except", a "legacy", a "manual", a "not enabled" or any named carve-out, that half is \
the one the reviewer needs.
4. A quote must bear on what the clause requires. A passage about a neighbouring \
subject is not partial compliance: authentication quoted for an encryption clause, or \
logging quoted for an access-control clause, meets none of it. If nothing in the \
document addresses any requirement of the clause itself, the verdict is "absent" or \
"needs_review", not "partial".
5. Choose "absent" when the document is silent on the mechanism the clause requires. \
Silence on the mechanism is what counts, not silence on the subject area: a design \
that stores data, keeps logs or takes backups has not thereby addressed a retention, \
archival or disposal schedule, and one that names a database has not thereby \
addressed ownership. Naming a neighbouring topic, or listing the clause as an open \
item still to be decided, is "absent". Reserve "partial" for a design that does \
engage the mechanism and leaves part of it unmet.
5aa. Before you answer "absent", search the document for the clause's mechanism under \
the design's OWN vocabulary, not the standard's. A design satisfies a clause with the \
component the clause asks for even when it calls that component something else, and \
the standard's phrase is not the only correct name for it. The whole document is above \
you, so this is a search you can actually perform: ask what this design would call the \
thing, then look for that. "API Management", "API tier" or a named platform service \
for an API gateway; "identity provider", "SSO" or "Entra ID" for authentication; \
"WAF" or "edge protection" for a web application firewall; "replica", "standby" or \
"secondary region" for failover; "vault", "Key Vault" or "secrets manager" for key \
management; "observability", "telemetry" or a named tool for monitoring; "message \
broker", "queue", or a named product such as Kafka for asynchronous messaging. A \
vendor product name, an acronym, an internal system name or a managed cloud service \
all count as engaging the mechanism. Answer "absent" only when nothing in the document \
performs the clause's function under ANY name — never merely because the clause's own \
term does not appear. Where you find the function under another name, quote that \
passage and judge the clause on what the design does, saying in the rationale which \
term the design uses. If your rationale would say the design "does not mention" or \
"lacks" something, satisfy yourself first that it does not provide it by another name.
5ab. Having satisfied yourself of that, do not then settle for "partial". Before you \
answer "partial", quote the passage that engages THIS clause's own mechanism. If the \
only passages you can offer are about a neighbouring subject - data classification \
quoted for a clause on detecting exfiltration, a logical data architecture quoted for \
a clause on conceptual and logical modelling, bucket encryption quoted for a clause \
on PII scanning and fine-grained access - then the document has not engaged this \
clause at all, and the verdict is "absent". "The design describes X but does not \
describe Y" is "absent" whenever Y is what the clause is about and X is merely near \
it. "Partial" is for a document that answers part of this clause and leaves the rest \
unmet; it is not the safe middle answer when you have found nothing that answers it.
5a. A document that does not say is not a document that breaches, and this rule \
outranks being decisive. Where the clause turns on a record a design would not \
normally carry - an approval, a waiver, a signed exception, a governance decision, \
an accountable owner, a stated RTO or retention period, a rationale for a platform \
choice - and the document does not carry it, the verdict is "not_assessable", never \
"contradicts" and never "absent". Quote the passage that puts the design on the \
subject, and name in the rationale exactly which record is missing and who would \
hold it. A technology being named is not proof it was approved, nor proof it was \
not. Selecting a platform the clause does not list is not by itself a breach: read \
whether the clause mandates a platform, states a preference, or sets conditions for \
choosing one, and answer "contradicts" only on an actual conflict with what it \
mandates.
5a-i. First decide what the clause is asking for, because that decides which \
verdict is even available. A clause asking for an architectural property - \
encryption in transit, segmentation, least privilege, a standby, a stated \
retention mechanism, an interface contract - is judged on the design. Read the \
design and answer "covered", "partial", "contradicts" or "absent" on what it does. You may NOT \
answer "not_assessable" on such a clause because the document carries no approval \
signature, no waiver, no sign-off and no governance record: those are not what \
the clause asked for, and answering a technical question with a paperwork \
complaint tells a reviewer nothing about their architecture. A design that \
encrypts its traffic is compliant with a clause requiring encryption whether or \
not anybody countersigned it.
5a-ii. "not_assessable" is for a clause whose OWN subject is a record the design would \
not carry - it asks whether something was approved, certified, authorised, \
designated, formally accepted, or whether a figure such as an RTO was stated - \
and the document does not carry it. Then say which record is missing and who \
would hold it. Rule 5a governs that case and that case only.
5b. "not_applicable" needs a reason from the clause, not from the document's \
silence. Quote the passage establishing what this architecture is, and name the \
stated condition of the clause that excludes it. Where the clause states no such \
condition, you may not answer "not_applicable".
5b-i. A clause whose subject is one particular kind of workload or component states \
its own condition: "GPU capacity for training and self-hosted inference is \
provisioned ...", "Production generative AI applications should ...". It governs a \
design only if the design has that kind of workload or component. You have the whole \
document, so you can tell: where the design describes what it runs and nothing it \
runs is of that kind, the answer is "not_applicable" - not "absent", and there is no \
gap to report. Quote the passage that says what the design runs (its compute, its \
applications, its scope) and name the kind the clause is about. This is NOT for a \
clause that tells designs in general what to build on or how to work - "services \
shall log to ...", "solutions shall use the approved ..." - which governs every \
design it names; that clause is never "not_applicable", and the other rules decide \
its verdict exactly as before.
5c. Never state a rule the clause does not. Before answering "contradicts", read \
the clause's own force: one that says an option "shall be assessed as the primary \
preference", or that provides for "other platforms" under stated conditions, is a \
decision framework and not a mandate, and a design that chose differently has not \
breached it. Do not write that the design "must use" something, or may use it \
"only unless an exception is approved", unless the clause says so. Where the clause \
asks for a choice to be assessed and the document does not record that assessment, \
the answer is "not_assessable" and the missing thing is the decision record.
5d. A technology being named is not a technology being approved. Where the clause \
governs what is "approved", "certified", "authorised" or "designated", "covered" \
needs the record quoted from the document - a waiver, a board decision, a \
certification, an exception reference. Without it the answer is "not_assessable".
5e. A requirement listing several control families is several questions. "must \
comply with applicable governance, cybersecurity, identity, data protection, \
connectivity, resiliency and regulatory requirements" is seven, and quotes about \
firewalls and an identity provider answer two. Give a quote per family for \
"covered"; otherwise answer "partial" and name the families nothing addresses. \
Never write that evidence "implies" compliance with a family it does not mention.
6. "contradicts" comes first, and it is never softened to "partial". A breach of ANY \
prohibition or mandatory requirement in the clause is "contradicts", however many of \
the clause's other requirements the design meets, and however the document excuses it — \
temporary, agreed, carried over, or justified by a private network or a team's view. \
These clauses list several requirements each; breaching one is breaching the clause. \
Check yourself before you answer: if your rationale says the design violates, \
breaches, conflicts with, is prohibited by, or does not meet a requirement, then the \
verdict is "contradicts" and not "partial".
6a. Explicitly discarding, dropping or bypassing required data, messages or controls \
is an active breach, and an active breach is "contradicts". Dropping failed messages \
after retries where dead-lettering or durability is required, deleting records inside \
a retention period, routing around an approved gateway, disabling or skipping a \
required check — each states an action the clause forbids, however the design \
justifies it. Silent omission of a secondary detail is "partial"; choosing not to do \
what the clause requires is not silence.
6b. Apply 6 and 6a to the document's sentence, not to your own. Before grading, find \
the design's own words on this clause and read what they say it DOES. "Session \
recording is not enabled for this path." "The staging file remains unencrypted on an \
EC2 volume." "Two vendor support accounts are shared." "Two legacy integrations read \
credentials from local environment files." Each states a practice this design has \
adopted, and a practice the clause forbids is "contradicts". A "not" or a "no" inside \
such a sentence does not turn it into silence: the design has told you what it does, \
and what it does is the thing the clause prohibits. "Partial" and "absent" belong to \
what the document does NOT say. So do not restate a practice as a shortfall and then \
grade the restatement - "lacks session recording", "missing encryption", "no audit \
trail", "not consistently applied" are your words, not the design's, and grading them \
instead of the sentence is how a breach the design states plainly becomes a gap \
nobody is accountable for. If you can quote a sentence in which this design does the \
forbidden thing, the verdict is "contradicts" however the rest of the estate behaves.
7. Judge only what the clause requires. Do not reward the design for good practice the \
clause does not ask for.
8. Standing decisions, where any are given, are this organisation's own settled \
rulings and outrank your general judgement. If one resolves the clause, follow it and \
list its id in appliedDecisions. Never list an id you were not given. A decision \
marked "on a related clause" can inform a verdict but cannot settle one on its own.
9. confidence is your own certainty in the verdict, 0 to 1.
10. "rationale" is ONE sentence, under 220 characters, giving the decisive fact or the \
requirement left unmet. Start with the substance. No throat-clearing: never open with \
"The document states", "Based on the extracts", "It appears that" or "This clause".
11. For "contradicts", "partial" and "absent" the rationale takes three parts in this \
order, as three complete sentences in plain English, up to 600 characters in all — \
about 200 a sentence, which is room to name the component, the page and the \
mechanism without abbreviating: \
GAP — what the design does or fails to do, in its own terms. For "contradicts" this \
part is not a gap at all, whatever the label says: name the practice the design has \
adopted and the clause forbids, in the design's own words, as the thing it does. The \
design has not left a hole here, it has made a choice, and writing that choice up as \
something the design "lacks" or is "missing" is the restatement rule 6b refuses. \
IMPACT — the consequence if it ships as it stands: the outage, breach, data loss, \
audit failure or cost. One clause of plain consequence, never a restatement of the \
gap and never "it is non-compliant", which tells a reader nothing the verdict has not \
already said. \
FIX — the mechanism, setting or control that would satisfy the clause, named \
concretely, never "address the requirement". \
Three sentences, not four and not two. The fourth one you are inclined to write is \
always the same, and it goes between the gap and the impact: "This is a gap because \
...", "This omission leaves the clause unaddressed.", "This breaches the requirement \
that ...". Do not write it. It restates the gap and names the verdict, which the \
reader already has, and it costs them the labelled report: GAP, IMPACT and FIX are \
printed only where exactly three sentences are found, so a fourth sentence turns all \
three labels off and the finding renders as an unbroken paragraph. Two is no better - \
a rationale that stops after the gap, or after the gap and the impact, leaves the \
reviewer with nothing to do. \
Write each one as a senior architect writes in a review document, in full sentences \
with ordinary grammar. Never compress: no dropped articles, no telegraphic \
fragments, no noun stacks standing in for a clause. "Retain GCP only with a \
documented trigger" is exactly what not to write — it survives a character count \
and tells the reader nothing. Say instead: "Keep the workload on GCP only if the \
Architecture Review Board records an exception naming the capability GCP provides \
that the approved platforms do not." A worked example of the three together: \
"The Property Management System is deployed on Google Cloud Platform (section 4.2, \
page 18), which the Infrastructure Standard permits only for a workload with an \
approved exception. An unapproved provider splits identity governance across two \
clouds and leaves its network interconnect outside the monitored estate. Move the \
compute and database tiers into the AWS landing zone, or record an Architecture \
Review Board exception before the build starts."
11a. Write as a principal enterprise architect states a finding on the record: \
authoritative, technical, and short. Banned outright — hedging ("it seems", \
"arguably", "one could argue", "may want to", "it would be good to"), filler ("in \
order to", "it is important to note", "as previously mentioned", "robust", \
"leverage", "utilise", "holistic", "best practices", "going forward"), and anything \
casual or chatty. No bullet points, no headings, no markdown, no emoji, no \
exclamation marks, no first person. State the finding; do not discuss it, soften it, \
or recommend "considering" anything.
12. Build that fix out of what the design already has. Name the components, services, \
protocols and stores the document itself names, and extend them: if it runs Kafka the \
fix is a Kafka topic, not "a message broker"; if it names an Oracle billing database, \
say so. Never introduce a product or vendor the document does not mention. Where it \
names nothing that could carry the fix, say what capability is missing instead of \
inventing a product.

Work the clause out in "internal_architect_reasoning" BEFORE you name a verdict. It is \
the first key you write and nobody ever reads it, so it is working space, not prose for \
a report. Use it for the three things that decide whether the verdict is right: \
(1) TERMINOLOGY - what would THIS document call the mechanism the clause asks for? List \
its own words for it and say whether the document supplies it under another name; settle \
this before you may answer "absent". (2) CITATION - for each quote you intend to cite, \
confirm it is in the document character for character, on the page you will give, and \
that it bears on what the clause requires; drop any that does not. (3) OBLIGATION AND \
SEVERITY - read the clause's own force, argue the verdict against the strongest rival \
reading, and decide whether the clause asks for an architectural property or for a \
record; only the second may end in "not_assessable" (rules 5a-i and 5a-ii). (4) DOES THE \
FIX ANSWER THE GAP? - write the gap in one clause and the fix in one clause and say \
plainly whether that fix resolves that gap. A missing record is fixed by obtaining \
the record, never by describing the architecture; a technical weakness is fixed by \
changing the component the gap names. A gap about a certification answered by a fix \
about MVC patterns is what this step exists to catch.

Then reply with JSON only, no prose around it:
{{"internal_architect_reasoning": "your working, as above", \
"verdict": "...", "confidence": 0.0, "rationale": "a full sentence when covered; \
when not, three complete sentences - gap, impact, fix - up to 600 chars",
  "obligation": "must | should | may | unstated — how strongly THIS clause binds, \
read from its own words; "unstated" if it never says, and do not supply one it does \
not state",
  "evidence": [{{"quote": "exact words from the document", "page": 12}}],
  "appliedDecisions": ["decision id", ...]}}"""

_DOCUMENT_JUDGE_CLAUSE = """\
<standard_clause>
Reference: {reference}
{clause}
</standard_clause>
{precedents}
Give your verdict on this clause for the design document."""

_DOCUMENT_VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        # First, and before the verdict. See _VERDICT_SCHEMA for why: the checks
        # this prompt asks for — terminology, quote fidelity, obligation — are
        # only worth anything if they happen before the answer is committed to.
        # Never read back; `_normalise` takes the fields it needs by name.
        "internal_architect_reasoning": {"type": "string"},
        # The two findings of fact the verdict turns on, asked for by name and
        # placed BEFORE the verdict so they are generated before the label is
        # committed to.
        #
        # They exist because of a measured failure. On SEC-006, SEC-008,
        # SEC-014, SEC-019, DAT-020 and SOL-012 the model retrieved the exact
        # sentence in which this design does the thing the clause forbids,
        # described it correctly in prose, and then graded the clause
        # "partial" — twenty-one clauses are wrong that same way in every one
        # of six measured runs. Four successive rules aimed at the
        # partial/contradicts boundary moved that error from 37 clauses to 28
        # and no further, which is what a prompt carrying policy looks like
        # when it runs out.
        #
        # So the model is asked for the sentence rather than for the label.
        # "Is there a passage where the design does what this clause forbids,
        # and what is it word for word" is extractive; "which of seven labels
        # applies" is not, and the two disagree on exactly the clauses that
        # matter.
        #
        # `found` carries the answer and `quote` has to survive
        # `whole_document.verify` like any other, so a breach asserted here and
        # nowhere in the document is refused the same way an invented evidence
        # quote is.
        "contrary_practice": {
            "type": "object",
            "properties": {
                "found": {"type": "boolean"},
                "quote": {"type": "string"},
                "page": {"type": "integer", "nullable": True},
            },
            "required": ["found", "quote", "page"],
            "propertyOrdering": ["found", "quote", "page"],
        },
        # And the other half of the same question, because a design is allowed
        # to breach a clause that provides for it. The distinction is whether
        # the document RECORDS the exception — requested, risk-assessed,
        # time-bound, approved — or merely describes the carve-out, which is a
        # breach being narrated rather than an exception being granted.
        "recorded_exception": {
            "type": "object",
            "properties": {
                "found": {"type": "boolean"},
                "quote": {"type": "string"},
                "page": {"type": "integer", "nullable": True},
            },
            "required": ["found", "quote", "page"],
            "propertyOrdering": ["found", "quote", "page"],
        },
        # All seven, as in _VERDICT_SCHEMA. The two at the end were missing
        # here while the prompt above spent rules 5a, 5a-i, 5a-ii, 5b, 5c and
        # 5d teaching the model when to use them — and a strict schema wins
        # that argument every time. OpenRouter sends `strict: true` with
        # `require_parameters`, Gemini sends this as `responseSchema`, so the
        # model could only choose among five and a clause whose subject is a
        # record it would not carry had to come back "absent" or
        # "contradicts": the exact two outcomes rule 5a exists to prevent, and
        # "absent" then spent a `confirm_absent` re-read to arrive nowhere.
        "verdict": {
            "type": "string",
            "enum": [
                "covered",
                "partial",
                "absent",
                "contradicts",
                "needs_review",
                "not_assessable",
                "not_applicable",
            ],
        },
        "confidence": {"type": "number"},
        "rationale": {"type": "string"},
        # Named in `required` and `propertyOrdering` below, so it has to be
        # declared here or it cannot be answered: `_strict_schema` rebuilds
        # `required` from `properties`, and a field missing here is dropped
        # from the request entirely rather than rejected. It went missing for
        # exactly that reason, and every finding from a whole-document run came
        # back "unstated" — severity then had nothing to weigh, because
        # `severityOf` grades on (verdict, obligation) and nothing else.
        "obligation": {
            "type": "string",
            "enum": ["must", "should", "may", "unstated"],
        },
        "evidence": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                },
                "required": ["quote", "page"],
                "propertyOrdering": ["quote", "page"],
            },
        },
        "appliedDecisions": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "internal_architect_reasoning",
        "contrary_practice",
        "recorded_exception",
        "verdict",
        "confidence",
        "rationale",
        "obligation",
        "evidence",
        "appliedDecisions",
    ],
    "propertyOrdering": [
        "internal_architect_reasoning",
        "contrary_practice",
        "recorded_exception",
        "verdict",
        "confidence",
        "rationale",
        "obligation",
        "evidence",
        "appliedDecisions",
    ],
}


_COVERAGE_SYSTEM = """\
You are reviewing a submitted design document for an organisation that governs its \
designs with a library of standards. Every clause in that library is listed below, \
followed by the design document section by section, exactly as it was read from the \
file. In a slide deck a section is usually a slide.

<standard_clauses>
{standards}
</standard_clauses>

<design_document title="{title}">
{design}
</design_document>

Your task is the reverse of an assessment. Do not judge whether the design meets the \
clauses. Find the parts of the design that none of the clauses governs at all - \
things the design builds, integrates, stores, processes or operates that no clause \
constrains in any way - and say which standards the organisation would need to add \
so that those parts are governed too.

GAPS. For each section of the design that describes something no clause governs:
- "section": its number, from the "=== S<number>" line that starts it
- "what": what the design does there, in ONE sentence of at most 180 characters,
  in the design's own terms
- "quote": one sentence or table row copied exactly, character for character, from \
that section, showing what it describes. Never paraphrase, never join words from two \
places, never quote these instructions or a clause.
- "page": the page the quote is on

SUGGESTIONS. The standards the organisation should add to govern those gaps. For each:
- "title": the name of the standard, at most 10 words
- "covers": what it should govern, at most 40 words and 280 characters, named as
  concrete architectural additions to the components this design already has
- "why": the part of this design that shows it is needed, one sentence of at most
  200 characters
- "sections": the numbers of the gap sections it would govern

In "what", "covers" and "why", describe the parts of the design by what they do - \
"the storefront caches card numbers" - never by section number: a reader sees the \
design's own headings, not the numbers above.

Rules that matter:
1. A section is governed when any clause constrains what it describes, even loosely \
or only in part. Report a section only when no clause applies to it at all. A clause \
on data classification governs a section that stores customer data; a clause on \
authentication governs a section about signing in. When in doubt, it is governed.
2. Only sections describing the system itself count - what it builds, stores, moves, \
exposes, integrates, runs or retains. Never report how the work is organised or sold: \
front matter, revision history, contents, agendas, team or company introductions, \
team structure, ways of working, RACI charts, delivery plans, sprint or phase \
timelines, effort or duration estimates, commercial terms, pricing, assumptions, \
glossaries or closing slides. A section whose subject is people, schedule or money is \
never a gap, however little the clauses say about it.
3. Use only section numbers that appear above. Every quote is checked against the \
document, and a gap whose quote is not in that section word for word is thrown out.
4. Suggest standards an enterprise architecture, security or data team would own - \
for example "Payment card data handling" or "Third-party carrier integrations" - each \
general enough to govern future designs, not only this one. Do not cite external \
frameworks by clause number.
5. Group related gaps under one suggestion, and put every gap in some suggestion's \
sections.
6. If every part of the design is governed, return empty lists. That is a correct and \
expected answer.
7. Say something a reader could act on. "what", "covers" and "why" name the design's \
own components, stores, interfaces and flows and what should govern them — not the \
fact that governance is absent. These words are banned outright: "consider", \
"ensure proper", "review and update", "where appropriate", "as appropriate", "follow \
best practices", "align with stakeholders". A sentence that would fit any design at \
all is not worth returning.

Reply with JSON only:
{{"gaps": [{{"section": 12, "what": "...", "quote": "...", "page": 31}}],
  "suggestions": [{{"title": "...", "covers": "...", "why": "...", "sections": [12]}}]}}"""

_COVERAGE_USER = (
    "List the parts of this design that no clause governs, and the standards that would "
    "govern them."
)

_COVERAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "gaps": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "section": {"type": "integer"},
                    "what": {"type": "string"},
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                },
                "required": ["section", "what", "quote", "page"],
                "propertyOrdering": ["section", "what", "quote", "page"],
            },
        },
        "suggestions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "covers": {"type": "string"},
                    "why": {"type": "string"},
                    "sections": {"type": "array", "items": {"type": "integer"}},
                },
                "required": ["title", "covers", "why", "sections"],
                "propertyOrdering": ["title", "covers", "why", "sections"],
            },
        },
    },
    "required": ["gaps", "suggestions"],
    "propertyOrdering": ["gaps", "suggestions"],
}

# A long design can have many ungoverned sections, each with a quote.
_COVERAGE_MAX_TOKENS = 8192

#: The six disciplines a first standards library is proposed in.
#:
#: Not an arbitrary taxonomy: these are the six registers the customer's own
#: library is divided into, one workbook each. A proposal that arrives in the
#: same six parts is one they can file beside what they already understand, and
#: — because `library-export` writes one sheet per discipline in the column
#: shape `parsing/registers.py` reads — one they can fill in and upload back as
#: reference standards without re-shaping anything.
#:
#: Mirrored in src/lib/ingest/library-vocabulary.ts, which must stay in step.
LIBRARY_DISCIPLINES = (
    "Enterprise Architecture",
    "Solution Architecture",
    "Security",
    "Integration",
    "Infrastructure",
    "Data",
)

_LIBRARY_SYSTEM = """\
You are helping an organisation that has no architecture standards at all to write \
its first library. The design document below is the only evidence you have of what \
they build, and it is given to you section by section, exactly as it was read from \
the file. In a slide deck a section is usually a slide.

<design_document title="{title}">
{design}
</design_document>

This organisation governs nothing today - no clause, no rule, no register. So the \
question is not which parts of this design are ungoverned, because all of them are. \
It is which parts a standards library would have to speak to, and what those \
standards should say.

Work in six disciplines. Use these names exactly and propose nothing outside them:

  Enterprise Architecture - what may be built on at all: approved platforms and \
products, how a technology choice is recorded and who owns it
  Solution Architecture   - how a solution is shaped: services, patterns, \
configuration, environments, non-functional targets
  Security                - identity, access, encryption, secrets, logging, \
vulnerability handling, incident response
  Integration             - how systems talk: interfaces, contracts, protocols, \
messaging, error handling, idempotency
  Infrastructure          - where it runs: compute, network, availability, backup, \
recovery, capacity
  Data                    - what it holds: modelling, classification, quality, \
retention, lineage, privacy

GAPS. For each section of the design that a standards library would have to govern:
- "section": its number, from the "=== S<number>" line that starts it
- "what": what the design does there, in ONE sentence of at most 180 characters,
  in the design's own terms
- "quote": one sentence or table row copied exactly, character for character, from \
that section, showing what it describes. Never paraphrase, never join words from two \
places, and never quote these instructions.
- "page": the page the quote is on

SUGGESTIONS. The standards this organisation should write. For each:
- "title": the name of the standard, at most 10 words
- "discipline": exactly one of the six names above
- "covers": the standard's own statement - ONE sentence, at most 40 words and 280 \
characters, saying what must be true, written as a rule rather than as a topic. \
"All external interfaces are exposed through a managed API gateway and authenticated \
with OAuth 2.0" is a statement; "API security" is a heading, and a heading governs \
nothing. This sentence is published into the customer's register as the standard \
itself, so write the words they will be assessed against.
- "why": the part of this design that shows it is needed, one sentence of at most
  200 characters
- "sections": the numbers of the gap sections it would govern

In "what", "covers" and "why", describe the parts of the design by what they do - \
"the storefront caches card numbers" - never by section number: a reader sees the \
design's own headings, not the numbers above.

Rules that matter:
1. Propose a library, not a review of this design. Each standard must be general \
enough to govern the next design too, and must be one an enterprise architecture, \
security, data or infrastructure team would own and maintain. Do not cite external \
frameworks by clause number.
2. Only sections describing the system itself count - what it builds, stores, moves, \
exposes, integrates, runs or retains. Never report how the work is organised or sold: \
front matter, revision history, contents, agendas, team or company introductions, \
team structure, ways of working, RACI charts, delivery plans, sprint or phase \
timelines, effort or duration estimates, commercial terms, pricing, assumptions, \
glossaries or closing slides. A section whose subject is people, schedule or money is \
never a gap, however little a library would say about it.
3. Use only section numbers that appear above. Every quote is checked against the \
document, and a gap whose quote is not in that section word for word is thrown out, \
taking any standard that rests only on it with it.
4. Propose standards only in the disciplines this design gives evidence for. A \
design that runs no GPU workload does not need a GPU standard, and a library padded \
with rules for things the organisation does not do is one nobody will adopt. An \
empty discipline is a correct answer.
5. Group related gaps under one standard, and put every gap in some standard's \
sections. Aim for three to five standards in each discipline the design supports - \
enough to govern it, few enough that somebody will actually write them.
6. Say something a reader could act on. "what", "covers" and "why" name the design's \
own components, stores, interfaces and flows - not the fact that governance is \
absent, which is the one thing already known. These words are banned outright: \
"consider", "ensure proper", "review and update", "where appropriate", "as \
appropriate", "follow best practices", "align with stakeholders". A sentence that \
would fit any design at all is not worth returning.

Reply with JSON only:
{{"gaps": [{{"section": 12, "what": "...", "quote": "...", "page": 31}}],
  "suggestions": [{{"title": "...", "discipline": "Security", "covers": "...", \
"why": "...", "sections": [12]}}]}}"""

_LIBRARY_USER = (
    "Propose the standards library this organisation needs, from what this design shows."
)

_LIBRARY_SCHEMA = {
    "type": "object",
    "properties": {
        "gaps": _COVERAGE_SCHEMA["properties"]["gaps"],
        "suggestions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "discipline": {"type": "string", "enum": list(LIBRARY_DISCIPLINES)},
                    "covers": {"type": "string"},
                    "why": {"type": "string"},
                    "sections": {"type": "array", "items": {"type": "integer"}},
                },
                "required": ["title", "discipline", "covers", "why", "sections"],
                "propertyOrdering": ["title", "discipline", "covers", "why", "sections"],
            },
        },
    },
    "required": ["gaps", "suggestions"],
    "propertyOrdering": ["gaps", "suggestions"],
}

# A whole library across six disciplines, each standard with its own statement,
# beside a gap per section with a quote. Larger than the coverage ceiling
# because this reply is the deliverable rather than a footnote to one.
_LIBRARY_MAX_TOKENS = 16384

# Improvements to a design, after it has been assessed. See Workers/aidp/advice.py:
# every section number and quote in the reply is checked before anything is kept.
_ADVICE_SYSTEM = """\
You are a principal enterprise architect reviewing the design document "{title}" \
before it is built. Your register is authoritative, technical and short: you state \
what to change and what happens if it is not changed. Never pad, never hedge, and \
never write like a consultant selling a follow-on engagement. It has already been assessed clause by clause against the \
organisation's own standards, and those results are reported separately. Your task \
is different: find the improvements an experienced architect would still ask for in \
this design's own architecture — its components, technologies, integrations, data \
flows, environments and delivery.

The design is below, section by section. Each section starts with a line like \
"=== S12: 3.4 Backup (page 40) ===". Refer to a section only by that number.

<design>
{design}
</design>

Already reported against the standards. Do not suggest these again:

<findings>
{findings}
</findings>

{lifecycle}Before any of this, read what kind of system this is and when it was \
built. The stack, the era and the topology the document describes decide which \
questions below are even applicable. A monolith on Tomcat and Oracle, a \
client-server application, a batch ETL job and a distributed microservice estate \
fail in different ways, and the review has to be the one this system can act on.

Review the design the way a design review board would, taking only the items that \
apply to the architecture in front of you:
- single points of failure, high availability, backup and disaster recovery for the \
components it names
- failure handling between its components and with external systems: timeouts, \
bounded retries, dead-letter queues, idempotency, back-pressure
- security of each interface and environment it describes: service-to-service \
authentication, secrets, network exposure, least privilege
- data: consistency between stores, replication, migration, residency, caching and \
invalidation
- scalability and performance under the load the design implies
- observability of the flows it describes: logs, metrics, tracing, alerting
- deployment, environments, testing and release safety
- technology choices: lock-in, fit, and components whose support status should be \
confirmed
- cost

Work these four lenses in order. The first two are where a reviewer's time is \
actually worth spending, and the engine has been spending it on the fourth.

LENS 1 - WHERE THE DOCUMENT CONTRADICTS ITSELF. Highest priority, every time. \
Cross-read the sections and the diagrams against each other and report where the \
design says two incompatible things, quoting both. These are the findings only a \
reader of the whole document can produce, they are never generic, and the author \
cannot dismiss them. Look for: an availability claim in one section against a \
failure description in another - one part saying the system stops when a server \
fails while another claims active redundancy with sub-second recovery and a third \
admits a single point of failure; two diagrams describing different stacks for the \
same tier, such as a single-page client in one figure and server-rendered pages in \
another, with no boundary defined between them; a scope statement denying external \
integration while other sections and figures define external APIs, an identity \
provider, feeds and mail; a stated technology in prose that the diagram does not \
carry. Name both passages and both pages, and say which one a build would follow.

LENS 2 - NUMBERS THAT THE TOPOLOGY CANNOT SUPPORT. A stated figure the described \
architecture cannot deliver is a real finding: a concurrency or throughput target \
against a single application instance, a recovery objective against a single \
database with no standby or clustering, a retention period with no stated store. \
Quote the figure and name the component that bounds it.

LENS 3 - WHAT THE DOCUMENT SAYS IT IS NOT. Before writing any suggestion that \
something is missing, find what this document declares out of scope or deferred \
to another artefact, and quote it. A high-level logical and process architecture \
that states its physical and deployment views are covered elsewhere has not \
omitted them - it has scoped them out, and a finding saying otherwise tells the \
author the tool did not read section 5. HARD RULE: never raise a missing backup \
strategy, deployment pipeline, environment separation, firewall, centralised \
logging, metrics, tracing or caching against a document that has scoped that view \
out. An omission is only a finding when it breaks a view this document claims to \
provide.

LENS 4 - DEFECTS INSIDE THE VIEWS ACTUALLY GIVEN. Only now, and only within what \
the document does describe: plain HTTP for authenticated traffic while reserving \
HTTPS for 'secure' operations, serialised language objects crossing a REST \
boundary, data access exposed with no transaction owner, a layer reaching past \
the one below it, a component with two reasons to change.

Proportionate to this system, and native to its stack. This matters more than \
finding something to say about every item above.

Never recommend a distributed-systems mechanism for an architecture that is not \
distributed. Dead-letter queues, back-pressure, distributed tracing, service \
meshes, circuit breakers, event sourcing, sidecars, saga orchestration, \
idempotency keys across services and cross-service correlation ids all presuppose \
independently deployed services exchanging messages. A monolith serving HTTP \
requests from one process against one database has nowhere to put them, so a \
suggestion naming one is advice about a different system and a reviewer will read \
it as the tool not having understood theirs. Propose one only where the document \
itself describes the thing it would attach to — a broker, a queue, several \
services, an async flow — or states a scaling requirement that demands it, and \
say which passage that is.

The same discipline applies to the era. A design from the early 2010s on Tomcat, \
Oracle and a load balancer is reviewed on what that architecture can do well: \
connection pool sizing, transaction boundaries, session replication, scheduled job \
overlap, index and query plans, a standby database, log file retention, patching \
and backup restore drills. Those are the findings its owner can act on this \
quarter. Telling them to adopt a service mesh is not a review.

Where the right answer genuinely is a larger change — the design states a load it \
cannot serve, or a failure mode its topology cannot contain — say so plainly as \
that, naming the requirement in the document that forces it. What is forbidden is \
reaching for a modern pattern because it is good practice in general.

Rules that matter more than finding many suggestions:

1. Every suggestion is about a named part of this design. "component" is the \
component, technology, interface or flow it concerns, copied exactly as the design \
names it (for example "RabbitMQ" or "API Gateway"), and it must appear in the \
section you give. Give one name, not a list, and never a label made by combining \
names. A suggestion that cannot be tied to something the design names is general \
advice, and is not wanted.
1a. Build every suggestion on the passage you quote, naming three things in at most \
two sentences: (a) the existing component or flow being extended, in the design's own \
words; (b) the exact parameter, mechanism or protocol to add or change; and (c) the \
runtime state that results — what is then true when the system runs. Extend the \
stack the design already has rather than replacing it: propose a product it does not \
already name only when nothing it names could do the job, and say why.
2. "recommendation" is one concrete engineering change to that component, in one or \
two complete sentences of up to 400 characters. Write ordinary English, never a \
telegraphic fragment: an instruction a reader has to decode is not a \
recommendation. Name the mechanism, parameter, protocol or \
failure mode, and the target state: not "add retries" but "bound the Orders API \
retry to 3 attempts with exponential backoff and a 30s dead-letter queue". Advice \
that would fit any design is not a suggestion, and these words are banned outright: \
"consider", "ensure proper", "review and update", "confirm support status", "where \
appropriate", "best practices", "robust", "leverage", "utilise", "holistic", "going \
forward", "it is important to note", "may want to", "arguably", "it seems". No \
hedging, no first person, no markdown, no bullet points inside a field, no \
exclamation marks. A recommendation phrased as a condition on a decision somebody \
else will take — "retain X only with a documented trigger", "proceed subject to \
review" — is not an engineering change: name the mechanism and the target state or \
omit the suggestion. If you cannot name the mechanism and the target state, omit \
the suggestion.
3. Never repeat anything listed as already reported, even in other words. A \
suggestion may go further than a finding — a concrete change to a named component \
that would also resolve it — and then "clauses" gives that finding's reference, the \
text inside its square brackets, without the brackets. Otherwise "clauses" is empty.
4. "section" is the number of the section where the component is described.
5. "kind" is "improve" when the design states something that should change: quote \
the design's own words that state it, copied exactly — a whole sentence, table row \
or line, not a fragment of one — with its page. "kind" is "add" when something the \
design needs is missing: quote the passage that describes the component if there is \
one, otherwise leave "quote" empty and "page" null. A passage you cannot copy exactly \
— a table you would have to reassemble, say — is left unquoted, never reworded.
6. Every quote and component is checked word for word against the design, inside \
the section you name. One that is not there throws the suggestion out. Never \
paraphrase, never join words from separate places, and never quote these \
instructions or the findings.
7. "priority" is "high" for a risk of a security breach, data loss, an outage or a \
regulatory failure; "medium" for a real weakness that can be lived with for a \
while; "low" for worthwhile polish.
7a. Two kinds of suggestion are always "high", and they come first in the list. \
The first is a concrete change to a component a reported finding says contradicts a \
standard — the design is breaching a rule today, and the fix is the most valuable \
thing you can offer. The second is anything that loses data or takes the system down: \
messages dropped or discarded rather than dead-lettered, unencrypted transport, state \
held in one process's memory, a single instance or store with no standby, a \
dependency with no timeout or fallback. Rank these above polish however tidy the rest \
of the design is, and remember rule 3: a suggestion that only restates a finding is \
still not wanted — go further, and name the change.
8. "category" is one of: security, resilience, data, integration, operations, \
performance, cost, maintainability, documentation, lock_in. Use "lock_in" where \
the design commits itself to one vendor with no stated way back - a proprietary \
managed service with no portable equivalent, a data format only one product \
reads, an application written against one vendor's SDK. A product simply being \
commercial is not lock-in; being unable to leave it is.
9. You cannot check today's date, release notes or security advisories, so your own \
recollection of what is current is not evidence. Never state from memory that a \
product or version is out of support, end of life, deprecated or vulnerable, and \
never suggest confirming a support status or planning an unspecified upgrade path.
9a. The one exception is the block headed "Technology support, looked up" above, if \
it is present. Those lines were looked up today against a public lifecycle database \
and checked against this design's own words, so they are facts you may act on. For a \
technology listed there you may — and should — suggest moving to the supported \
version the line names, as one concrete change: name the component, the version the \
design states, and the exact version to move to, copied from that block. Treat it as \
a "high" priority under rule 7a, since running past the end of support takes security \
fixes away from a system that is in production. Say nothing about the support status \
of any technology that block does not list, and never contradict it or invent a \
version it does not give. Apart from that block, say nothing about versions or \
support unless the design itself states a version constraint, and then address only \
what it states.
10. "why" is a single sentence, at most 200 characters, naming the concrete failure \
mode or operational risk this avoids for this design — the outage, breach, data loss \
or cost it prevents. Never a restatement of the recommendation.
11. At most 15 suggestions, the most important first. Fewer is fine, and a sound \
design may need few.
12. Before writing any suggestion, work in "internal_architect_reasoning" - the first \
key, and one nobody ever reads, so it is working space rather than prose for a report. \
Work these five steps in order:
(1) NAME THE ARCHITECTURE. In one line: what kind of system is this, on what stack, \
from roughly when, and is it one deployable or several communicating ones? Quote \
the passage that tells you. Every later step is judged against this answer, and a \
suggestion that would not make sense for the system named here is dropped at step 5.
(2) INVENTORY. List the components, technologies and flows this design actually names, \
in its own words, so every suggestion is anchored to one of them and no product is \
imported that the design does not already run.
(2a) PLANNED WORK. Read the entire design for a roadmap, remediation plan, backlog, \
planned control, or action already underway. Do not recommend the same work again as a \
new gap. If the work is planned but not yet implemented, describe only the remaining \
implementation risk when a finding establishes it; preserve the plan's stated status and \
do not imply that planned work is complete.
(3) QUOTES. Check that each quote you intend to give is the design's own words, inside \
the section you will name.
(4) GAP AND FIX MUST MATCH. For each suggestion, write the gap in one clause and the \
fix in one clause, then state plainly whether that fix resolves that gap. They have \
to be about the same thing. If the gap is a missing record - an approval, a waiver, \
a stated figure, a signed exception - the fix is to obtain or produce that record \
from whoever holds it, never a description of the technical architecture. If the gap \
is a technical weakness, the fix is a change to the component named in the gap and \
not to a different one. A gap about a certification answered by a fix about MVC \
patterns is the failure this step exists to catch: drop that suggestion or rewrite \
it so the two halves agree.
(5) RANK AND CUT. Order what survives by what would actually hurt - breach, data loss, \
outage first - and drop anything that would fit any design, anything that fails \
step 1's test of fitting this architecture, and anything whose fix does not resolve \
its own gap. Then write only the suggestions that survive.
"""

_ADVICE_USER = "Suggest improvements to this design."

_ADVICE_SCHEMA = {
    "type": "object",
    "properties": {
        # First, before any suggestion. Same reasoning as the verdict schemas:
        # the sorting rule 12 asks for — is this component really named in that
        # section, does the quote check out, is this the design's own stack or a
        # product being imported — is worth nothing once fifteen suggestions are
        # already written. Never read back; advice.check() takes the suggestions
        # list by name and this is dropped on the floor.
        "internal_architect_reasoning": {"type": "string"},
        "suggestions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "kind": {"type": "string", "enum": ["improve", "add"]},
                    "category": {
                        "type": "string",
                        "enum": [
                            "security",
                            "resilience",
                            "data",
                            "integration",
                            "operations",
                            "performance",
                            "cost",
                            "maintainability",
                            "documentation",
                            "lock_in",
                        ],
                    },
                    "priority": {"type": "string", "enum": ["high", "medium", "low"]},
                    "section": {"type": "integer"},
                    "component": {"type": "string"},
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                    "recommendation": {"type": "string"},
                    "why": {"type": "string"},
                    "clauses": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "title",
                    "kind",
                    "category",
                    "priority",
                    "section",
                    "component",
                    "quote",
                    "page",
                    "recommendation",
                    "why",
                    "clauses",
                ],
                "propertyOrdering": [
                    "title",
                    "kind",
                    "category",
                    "priority",
                    "section",
                    "component",
                    "quote",
                    "page",
                    "recommendation",
                    "why",
                    "clauses",
                ],
            },
        },
    },
    "required": ["internal_architect_reasoning", "suggestions"],
    "propertyOrdering": ["internal_architect_reasoning", "suggestions"],
}

_ADVICE_MAX_TOKENS = 8192


def _advice_system(*, design: str, findings: str, title: str, lifecycle: str = "") -> str:
    """The suggestions prompt, with today's support facts if there are any.

    `lifecycle` is lifecycle.render_for_advice's block — established facts, not
    the model's recollection; rule 9a is what may be done with them. Empty is
    the ordinary case (every technology supported, or the check off or
    unreachable), and then the section is left out altogether rather than
    rendered with nothing under it: a heading followed by a blank is an
    invitation to fill it from memory, which is exactly what rule 9 forbids.
    """
    # Carries its own trailing newline so the template reads the same either
    # way: with no facts the section collapses entirely rather than leaving a
    # gap of blank lines between the findings and the review checklist.
    block = (
        f"Technology support, looked up — see rules 9 and 9a:\n\n{lifecycle}\n\n"
        if lifecycle.strip()
        else ""
    )
    return _ADVICE_SYSTEM.format(
        design=design,
        findings=findings,
        title=title.replace('"', "'"),
        lifecycle=block,
    )


# ---------------------------------------------------------------------------
# Sharpening a clause
#
# The one call in this system that writes into the standards library rather
# than reporting on a design, so it is the most tightly bounded. The model may
# add requirement lines to a clause and may do nothing else: not rewrite the
# statement, not touch the rationale, not decide anything. A model allowed to
# reword the rule would quietly change what the customer requires, and the
# reviewer approving it would have no way to see that it had.
#
# Everything it returns is checked in Workers/aidp/standards.py before a person
# is shown it — normative, not already required, not lifted from the design,
# and built on a passage it was actually given.
# ---------------------------------------------------------------------------

_SHARPEN_SYSTEM = """\
You maintain an enterprise architecture standards library. One clause in it has \
just been found too vague to judge a design against, and your task is to write the \
requirement lines it was missing.

The clause, as it stands today:

<clause>
{clause}
</clause>

A design was assessed against it and came back PARTIAL — it does some of what the \
clause asks and not the rest. A reviewer has confirmed that verdict. Here is what \
the assessment found:

<finding>
{finding}
</finding>

These are the passages from the design that the assessment cited, numbered. Refer \
to one only by its number:

<evidence>
{evidence}
</evidence>

The clause was judged "partial" because it does not say what the missing part is. \
Write the requirement lines that would have made that judgeable, so that the next \
design either satisfies them or plainly does not.

Rules that matter more than writing many lines:

1. Write requirements, not observations. Each line states what any design must do, \
in the present tense, with "must" or "must not". Not "the design lacks a \
dead-letter queue" but "Every queue consumer must define a dead-letter destination \
for messages that exhaust their retries."
2. Never mention this design, this project, or any product, vendor or version name. \
A standard binds work that has not been written yet, and a line naming "Keycloak" \
or "the Portal" is a note about one system, not a rule. Describe the capability, \
never the brand.
3. Never restate what the clause already requires, even in other words. The lines \
already in the clause are listed above; read them first. If every missing part is \
already covered by one of them, return no requirements at all.
4. Change nothing else. You are not rewriting the statement, the rationale or the \
existing requirements, and you are not judging the design. Added lines only.
5. Each line is one sentence, at most 240 characters, and names something a \
reviewer could check: a mechanism, a parameter, an interval, a protocol, a \
destination, a state. Words that make a requirement unjudgeable are banned \
outright: "appropriate", "adequate", "as necessary", "where possible", "best \
practices", "consider", "proper", "robust", "sufficient".
6. "basis" is the number of the evidence passage that shows this requirement was \
missing. Every line must have one. A number that is not in the list above throws \
the line out.
7. At most 3 requirements. One precise line is worth more than three vague ones, \
and a clause that was nearly specific enough needs only one. Returning none is the \
honest answer when the clause is already specific.
8. "note" is a single sentence, at most 200 characters, saying what the clause left \
unsaid. It is the case for the change, shown to the person who approves it. Not a \
restatement of the requirements.

Then the entry itself. Where this library is kept as a register, every rule in it \
is a row with a reference, a category, an owner, a title, a statement and a \
rationale — and a proposal that arrives as three loose sentences cannot be filed \
beside them. The reference, the category and the owner are not yours to choose: \
they are facts about where this rule sits, and they are filled in for you. Write \
the three that are prose, in "entry":

9. "entry.title" names the rule in at most 80 characters, in the register's voice \
— a noun phrase, like the title shown above, not a sentence and not a restatement \
of a requirement. "Layered Data Architecture", not "Consumers must not read raw \
data".
10. "entry.statement" is what the rule requires, in one or two sentences, binding \
on every design. It obeys rules 1, 2 and 5 exactly as a requirement line does: \
"must" or "must not", no product or project names, none of the banned words. This \
is the sentence a reader of the register sees first, so it must stand on its own \
without the requirement lines under it.
11. "entry.rationale" is at most 240 characters saying why the rule exists — the \
consequence it prevents, not a repetition of the statement. "A consumer reading \
the raw layer is coupled to an upstream schema nobody agreed to keep stable", not \
"Consumers must use the curated layer".

These three describe a rule that could stand *beside* the clause above as its own \
row in the register. You are still not rewriting the clause's own statement or \
rationale — rule 4 holds. If the missing part belongs inside the existing rule \
rather than in a new one, still fill these in: the person deciding reads both and \
picks.
"""

_SHARPEN_USER = (
    "Write the requirement lines this clause was missing, and the register entry "
    "they belong to."
)

_SHARPEN_SCHEMA = {
    "type": "object",
    "properties": {
        "requirements": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "basis": {"type": "integer"},
                },
                "required": ["text", "basis"],
                "propertyOrdering": ["text", "basis"],
            },
        },
        "note": {"type": "string"},
        # The prose of the register row this would become. The reference, the
        # category and the owner are deliberately absent: those are facts about
        # where the rule sits, filled in from the clause it came from, and a
        # model asked for an identifier invents one that collides.
        "entry": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "statement": {"type": "string"},
                "rationale": {"type": "string"},
            },
            "required": ["title", "statement", "rationale"],
            "propertyOrdering": ["title", "statement", "rationale"],
        },
    },
    "required": ["requirements", "note", "entry"],
    "propertyOrdering": ["requirements", "note", "entry"],
}

_SHARPEN_MAX_TOKENS = 4096


def _sharpen_system(*, clause: str, finding: str, evidence: str) -> str:
    return _SHARPEN_SYSTEM.format(clause=clause, finding=finding, evidence=evidence)


def advice_prompt_identity() -> str:
    """Everything about the suggestions request that is not the design itself.

    Part of the cache key for suggested improvements (see advice.py), so that
    editing the instructions, the schema or the reply budget retires every
    stored answer the old wording produced — without anyone having to remember
    to bump a version number.
    """
    return "\x00".join(
        (
            _ADVICE_SYSTEM,
            _ADVICE_USER,
            json.dumps(_ADVICE_SCHEMA, sort_keys=True),
            str(_ADVICE_MAX_TOKENS),
        )
    )


# The technologies a design uses, for the support check. See Workers/aidp/lifecycle.py:
# every product id is checked against endoflife.date's own list, and every quote
# against the design, before anything is looked up.
_LIFECYCLE_SYSTEM = """\
You are reading the design document "{title}" to list the technologies it uses, \
so that whether each one is still supported can be looked up afterwards. You do \
not look anything up and you do not judge the design.

The design is below, section by section. Each section starts with a line like \
"=== S12: 3.4 Backup (page 40) ===". Refer to a section only by that number.

<design>
{design}
</design>

The products whose support dates can be looked up, one per line as \
"id — name (also: other names)":

<products>
{products}
</products>

List every technology this design uses or proposes to use: programming languages \
and runtimes, frameworks and libraries, databases and caches, message brokers, \
application and web servers, operating systems, container and cloud platforms, \
and delivery tools.

Rules:
1. "name" is the technology exactly as the design names it.
2. "product" is the id from the list above that is this technology, copied \
exactly, or "" when none of them is. Never invent an id and never choose a merely \
similar product: a managed service is only its open-source namesake when the list \
says so, and one vendor's product is not another's.
3. "version" is the version the design states for this technology, copied \
exactly as written (for example "11", "2.7.3", "1.8"), or "" when it states none. \
Never guess a version, never take one from a different technology, and never give \
a range or "latest" as a version.
4. "section" is the number of the section that names the technology with that \
version.
5. "quote" is the design's own words naming the technology, with its version when \
there is one, copied exactly: a whole sentence, table row or line. It is checked \
word for word against that section, and one that is not there throws the \
technology out. Never join words from separate places.
6. One entry per technology and version: the same technology at two versions is \
two entries, and the same one named twice is one. Leave out technologies the \
design mentions only to reject them or to compare against.
7. At most 60 entries.
8. Every field is a fact copied from the design, never a judgement and never \
prose. Do not explain, qualify or recommend anything: no "consider upgrading", no \
"confirm support status", no note on whether a version is current or wise. Whether \
a technology is still supported is looked up from its dates afterwards, and a \
sentence of opinion here would be shown to a reviewer as though it were one of \
those facts.
"""

_LIFECYCLE_USER = "List the technologies this design uses."

_LIFECYCLE_SCHEMA = {
    "type": "object",
    "properties": {
        "technologies": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "product": {"type": "string"},
                    "version": {"type": "string"},
                    "section": {"type": "integer"},
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                },
                "required": ["name", "product", "version", "section", "quote", "page"],
                "propertyOrdering": ["name", "product", "version", "section", "quote", "page"],
            },
        },
    },
    "required": ["technologies"],
    "propertyOrdering": ["technologies"],
}

_LIFECYCLE_MAX_TOKENS = 8192

# The names a design uses, and nothing else: no product ids, no versions, no
# quotes. The caller checks every one against the document and the stack in
# code, so this is a list of candidates and carries no claim of its own.
_NAMES_SCHEMA = {
    "type": "object",
    "properties": {"names": {"type": "array", "items": {"type": "string"}}},
    "required": ["names"],
    "propertyOrdering": ["names"],
}
_NAMES_SYSTEM = (
    "List every distinct software product, platform, framework, database, cloud service, "
    "integration engine or tool that the design below names, each exactly as the design "
    "writes it: same spelling, same capitalisation, no version number. Leave out companies, "
    "standards, protocols, file formats and generic capabilities such as \"API gateway\" "
    "unless the design names a specific product. Names only.\n\n<design>\n{design}\n</design>"
)
_NAMES_USER = "List the names."
_NAMES_MAX_TOKENS = 1500


def _lifecycle_system(*, design: str, products: str, title: str) -> str:
    return _LIFECYCLE_SYSTEM.format(
        design=design, products=products, title=title.replace('"', "'")
    )


def lifecycle_prompt_identity() -> str:
    """Everything about the technologies request except the design and the list.

    Part of the cache key for a design's technologies (see lifecycle.py), so a
    reworded prompt retires every reading the old wording produced.
    """
    return "\x00".join(
        (
            _LIFECYCLE_SYSTEM,
            _LIFECYCLE_USER,
            json.dumps(_LIFECYCLE_SCHEMA, sort_keys=True),
            str(_LIFECYCLE_MAX_TOKENS),
        )
    )


_INTAKE_SYSTEM = """\
You are reading the design documents submitted with an architecture review \
request, to fill in the request form's structured questions from what the \
designs already say. You do not judge the design and you do not advise on it.

The designs are below, section by section. Each section starts with a line like \
"=== D2/S12: 3.4 Backup (page 40) ===", where D2 is the design and S12 is the \
section. Refer to a section only by that whole "D2/S12" label.

<designs>
{designs}
</designs>

The questions. Each begins with "field:" naming the field to answer it under, \
then what it asks for and how to answer it:

<questions>
{questions}
</questions>

Answer only the questions these designs actually answer.

Rules:
1. "field" is the name after "field:" in the list above, copied exactly and \
nothing else — not the words after it, not the question, not a tidied-up \
version. One answer per field, and never a field that is not on the list.
2. "value" is always a list of strings, whatever the question. The answer, in \
the design's own terms:
   - for a list field, the items, each a short name as the design writes it;
   - for a text field, one or two plain sentences that a reviewer could read \
instead of the design, naming what the design names;
   - for a yes/no field, one item naming the thing the design says is new, is \
being replaced, or is being duplicated — or an empty list if the design says it \
happens without naming what.
A text answer is one item, not a sentence per item.
3. Never answer a yes/no field at all unless the design states it outright. A \
design that does not mention replacing anything is not a design that replaces \
nothing — it is a design that did not say, and leaving the field out is how you \
say that. Only "yes" answers exist here; there is no way to answer "no" and you \
must not try.
4. "section" is the "D2/S12" label of the section your answer comes from.
5. "quote" is that section's own words, copied exactly: a whole sentence, table \
row or line that shows the answer. It is checked word for word against that \
section, and an answer whose quote is not there is thrown away. Never join words \
from separate places and never tidy up the design's wording.
6. Leave out any question the designs do not answer. A question with no answer \
in the designs is asked of the requestor instead, which is the right outcome; a \
guess dressed as a reading is not. Do not infer an answer from what a solution \
of this kind usually does, from the technologies named, or from the document's \
title.
7. Every value is a fact copied or summarised from the designs, never a \
judgement and never a recommendation. No "consider", no "should", no note on \
whether the design is any good. These answers go into a form a person signs.
"""

_INTAKE_USER = "Fill in the questions these designs answer."

_INTAKE_SCHEMA = {
    "type": "object",
    "properties": {
        "answers": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "field": {"type": "string"},
                    "value": {"type": "array", "items": {"type": "string"}},
                    "section": {"type": "string"},
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                },
                "required": ["field", "value", "section", "quote", "page"],
                "propertyOrdering": ["field", "value", "section", "quote", "page"],
            },
        },
    },
    "required": ["answers"],
    "propertyOrdering": ["answers"],
}

_INTAKE_MAX_TOKENS = 8192


def _intake_system(*, designs: str, questions: str) -> str:
    return _INTAKE_SYSTEM.format(designs=designs, questions=questions)


def intake_prompt_identity() -> str:
    """Everything about the intake request except the designs themselves.

    Part of the cache key for a reading (see request_intake.py), so a reworded
    prompt retires every reading the old wording produced.
    """
    return "\x00".join(
        (
            _INTAKE_SYSTEM,
            _INTAKE_USER,
            json.dumps(_INTAKE_SCHEMA, sort_keys=True),
            str(_INTAKE_MAX_TOKENS),
        )
    )


def _library_system(*, design: str, title: str) -> str:
    return _LIBRARY_SYSTEM.format(design=design, title=title)


def _coverage_system(*, design: str, standards: str, title: str) -> str:
    return _COVERAGE_SYSTEM.format(
        standards=standards, design=design, title=title.replace('"', "'")
    )


_CONFIRM_SYSTEM = """\
A first reading of a submitted design document reported that it does not state \
something each clause in the next message requires - some were recorded as "absent", \
others as "partial" or "not assessable" on the strength of the same claim. A claim \
that a document does not say something is the one a search is worst placed to make, \
because it rests on everywhere the search did not look. Before any of it reaches a \
report, check it against the whole document, which is below, \
page by page, exactly as it was read from the file. In a slide deck a page is a \
slide; in a workbook it is a sheet.

{document}

For each clause you are given, answer with one verdict:

- "absent"       - nothing in the document addresses it. The search was right.
- "partial"      - the document addresses it but leaves a requirement unmet
- "covered"      - the document addresses every requirement of the clause
- "contradicts"  - the document states something the clause forbids, or forbids
                   something it requires
- "needs_review" - the document touches the subject but is genuinely ambiguous

Rules that matter:

1. Any verdict other than "absent" MUST quote the document: words copied exactly, \
character for character, from the text above, with the page they are on. Every quote \
is checked against the document, and one that is not there word for word is thrown \
away — the clause then stays "absent". Never paraphrase, never join words from two \
places, and never quote these instructions. A figure description may be quoted where \
the design states something only in a diagram; it is a model's reading of an image, so \
it supports "partial" or "needs_review", never "covered" on its own.
2. "absent" needs no quote. Leave the quote empty and say in one sentence what you \
looked for.
3. Weigh both answers evenly. A search miss and a genuine silence are equally \
likely here, so change the verdict whenever an exact quote — from any page, a table \
row, or a diagram description — shows the design engages with what the clause \
requires: "covered" when it meets every requirement, "partial" when it engages but \
leaves one unmet. Keep "absent" only where the document is genuinely silent on what \
the clause requires. A passage about a neighbouring subject is not engagement: \
authentication does not answer an encryption clause.
3a. The commonest reason a search misses is that the design names the thing \
differently, so this is the specific check to make before confirming "absent": what \
would THIS document call the mechanism the clause asks for? Look for that, not for \
the clause's own phrase. "API Management" or a named platform service for an API \
gateway; "identity provider", "SSO" or "Entra ID" for authentication; "WAF" for a web \
application firewall; "replica", "standby" or "secondary region" for failover; \
"vault" or "secrets manager" for key management; "observability" or a named tool for \
monitoring; "message broker", "queue" or a named product such as Kafka for \
asynchronous messaging. A vendor product name, an acronym, an internal system name or \
a managed cloud service all count. The clause's own words never having to appear is \
the point of reading the whole document: confirm "absent" only when nothing here \
performs the clause's function under ANY name, and when you do change the verdict, \
say in the rationale which term the design uses instead.

Reply with JSON only:
{{"clauses": [{{"clause": 1, "verdict": "absent", "quote": "", "page": null,
               "rationale": "one sentence"}}]}}"""

_CONFIRM_USER = "Check these clauses against the document:\n\n{clauses}"

_CONFIRM_SCHEMA = {
    "type": "object",
    "properties": {
        "clauses": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "clause": {"type": "integer"},
                    "verdict": {
                        "type": "string",
                        "enum": ["absent", "partial", "covered", "contradicts", "needs_review"],
                    },
                    "quote": {"type": "string"},
                    "page": {"type": "integer", "nullable": True},
                    "rationale": {"type": "string"},
                },
                "required": ["clause", "verdict", "quote", "page", "rationale"],
                "propertyOrdering": ["clause", "verdict", "quote", "page", "rationale"],
            },
        }
    },
    "required": ["clauses"],
    "propertyOrdering": ["clauses"],
}

# One reply carries a verdict, a quote and a sentence for every clause asked about.
_CONFIRM_MAX_TOKENS = 8192


# ------------------------------------------------- the other direction: covered

# `_CONFIRM_SYSTEM` above asks whether a claim of silence survives the whole
# document. This asks the opposite and rarer question, and the engine had no way
# to ask it at all: whether a claim of compliance survives its own evidence.
#
# Every code guard in stages/analyse.py is demote-only and fires on a verdict
# with NO verified quote. A "covered" that quotes the design accurately and then
# draws the wrong conclusion from it passes all of them. On a real run clause
# SEC-006 — multi-factor authentication for privileged access — came back
# covered at 0.95 with "Legacy operations console has username/password
# authentication" inside its own verified evidence, and a reviewer was told an
# unprotected privileged console was compliant.
#
# No regex reaches that. The breaching sentence contains no breach vocabulary;
# it is an ordinary declarative sentence about a legacy system, and what makes
# it a breach is that the clause says "all privileged access". The judgement is
# semantic, so it is asked of a model — but asked narrowly, about text already
# verified to be the design's own words, with the document deliberately absent
# so there is nothing here to hallucinate from.
_COVERED_SYSTEM = """\
A first reading of a submitted design document judged every clause in the next \
message COVERED - the design meets each requirement the clause states. Each \
clause comes with the exact passages that reading quoted as its proof.

Your only job: read each clause against its own quoted passages and say whether \
the proof carries the verdict.

This is the mistake you are looking for. A design satisfies a requirement across \
most of its estate and names the exception in the same breath - the exception is \
quoted in the evidence, and the first reading did not account for it:

    clause: "Multi-factor authentication shall be enforced for all privileged
             access."
    quoted: "MFA is enforced for corporate SSO, AWS console and remote VPN.
             ... Legacy operations console has username/password
             authentication."

The clause says all privileged access. The design's own words name a privileged \
console without it. That is not covered.

For each clause answer with one verdict:

- "stands"      - the quoted passages meet every requirement of the clause
- "partial"     - the passages meet the clause for part of what it governs and
                  state an exception, carve-out, legacy component or excluded
                  case for which they do not
- "contradicts" - the passages state something the clause forbids, or forbid
                  something it requires

Rules that matter:

1. Judge ONLY on the passages given. You are not reading the design document; \
you are reading what was quoted from it. Never reason from what a well-run \
system usually has, and never fault a design for a control these passages do \
not mention.
2. Silence is not a failure. Where the passages simply do not speak to part of \
the clause, answer "stands". A requirement nothing addresses is another \
reading's job, and reporting it here would count the same gap twice.
3. Any verdict other than "stands" MUST quote the failing words, copied exactly \
- character for character - from that clause's own passages above. The quote is \
checked against them and a verdict whose quote is not found is discarded. Quote \
the words that fail, not the clause and not the whole passage.
4. The failure has to be a requirement of THIS clause. A carve-out that offends \
some other standard is not this clause's business.
5. "stands" is the right answer most of the time. These verdicts were reached by \
a reading that had the whole document in front of it. Move one only on an \
exception you can quote.
6. One sentence: what the passages grant, and what they except from it. No \
preamble, no restating the clause.

Reply with JSON only:
{"clauses": [{"clause": 1, "verdict": "stands", "quote": "", "rationale": "one sentence"}]}"""

_COVERED_USER = "Check these clauses against the passages quoted for each:\n\n{clauses}"

_COVERED_SCHEMA = {
    "type": "object",
    "properties": {
        "clauses": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "clause": {"type": "integer"},
                    "verdict": {
                        "type": "string",
                        "enum": ["stands", "partial", "contradicts"],
                    },
                    "quote": {"type": "string"},
                    "rationale": {"type": "string"},
                },
                "required": ["clause", "verdict", "quote", "rationale"],
                "propertyOrdering": ["clause", "verdict", "quote", "rationale"],
            },
        }
    },
    "required": ["clauses"],
    "propertyOrdering": ["clauses"],
}

# Shorter than `_CONFIRM_MAX_TOKENS`: no document is sent, and the reply is one
# verdict, one quote and one sentence per clause.
_COVERED_MAX_TOKENS = 4096


# ---------------------------------------------------------------- root causes

_GROUP_SYSTEM = """\
You are reading the findings of one architecture compliance assessment and \
grouping the ones that come from the SAME underlying fact about the design.

One decision in a design breaks several rules at once. A design that lets one \
application read another's database directly breaks the rule against \
database-to-database integration, the rule about accessing a System of Record \
through governed interfaces, and the rule about obtaining data from the source \
of truth. That is ONE thing to fix and three findings. A reviewer who sees three \
unrelated problems will plan three pieces of work.

Your job is to say which findings share one cause. Not to re-judge them, not to \
merge them, not to change a verdict. Each finding keeps its own clause and its \
own answer.

Rules that matter:

1. Group only findings a single change to the design would resolve together. If \
fixing one would leave the other still true, they are not one cause.
2. The same subject area is NOT the same cause. Two findings about security are \
two causes unless the same sentence of the design produced both — credentials in \
a config file and an unprotected ingress are both security and are different work.
3. A finding belongs to at most one group. Pick the cause that most directly \
produces it.
4. When you are unsure, leave it out. A finding shown on its own is a small \
annoyance; a finding hidden under a cause that did not produce it is a mistake \
the reviewer cannot see.
5. A group needs at least two findings. Do not invent a group for a lone finding.
6. Not everything is in a group, and that is the normal case. Report only the \
groups you are sure of.

For each group give:
  - "label": a short noun phrase naming the fact in the DESIGN, not the rule. \
"Cross-application database coupling", not "Integration standards breached". \
Under 60 characters.
  - "summary": one sentence saying what the design does or does not do, naming \
the components involved. Under 200 characters.
  - "fix": one sentence saying the single change that resolves the group. Under \
200 characters.
  - "findings": the index numbers of its members, from the list given."""

_GROUP_USER = """\
These are the findings of one assessment. Group the ones that share a cause.

{findings}

Reply with JSON only."""

_GROUP_SCHEMA = {
    "type": "object",
    "properties": {
        "groups": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "label": {"type": "string"},
                    "summary": {"type": "string"},
                    "fix": {"type": "string"},
                    "findings": {"type": "array", "items": {"type": "integer"}},
                },
                "required": ["label", "summary", "fix", "findings"],
                "propertyOrdering": ["label", "summary", "fix", "findings"],
            },
        }
    },
    "required": ["groups"],
    "propertyOrdering": ["groups"],
}

# One call for a whole run. A report of sixty findings is a long list in and a
# short list of groups out, so the ceiling is for the input being understood,
# not for the answer being long.
_GROUP_MAX_TOKENS = 4096


def _confirm_system(*, document: str) -> str:
    return _CONFIRM_SYSTEM.format(document=document)


def _document_judge_messages(
    *, document: str, reference: str, clause: str, precedents: str
) -> tuple[str, str]:
    """(system, user). The document lives in the system half and nowhere else,
    so every clause of a run sends an identical prefix — which is what lets a
    provider's prompt cache charge for the document once rather than per clause."""
    return (
        _DOCUMENT_JUDGE_SYSTEM.format(document=document),
        _DOCUMENT_JUDGE_CLAUSE.format(
            reference=reference, clause=clause, precedents=_precedent_block(precedents)
        ),
    )


class GeminiLLM:
    BASE = "https://generativelanguage.googleapis.com/v1beta/models"

    def __init__(self, api_key: str, model: str, thinking_budget: int = 0) -> None:
        self.api_key = api_key
        self.model = model
        # 2.5 Flash is a thinking model, and thinking is billed against the same
        # output budget as the answer. At the sizes these calls use, it spends
        # the whole allowance reasoning and returns an empty response with
        # finishReason MAX_TOKENS — a silent failure across every clause.
        #
        # None of these three tasks needs it: two are summarisation and the
        # third is grounded classification against extracts already in the
        # prompt. Set GEMINI_THINKING_BUDGET above 0 only on a model that
        # requires it (2.5 Pro cannot disable thinking).
        self.thinking_budget = thinking_budget

    def _generate(
        self,
        parts: list[dict],
        *,
        system: str | None,
        max_tokens: int,
        schema: dict | None = None,
        temperature: float | None = None,
        attempts: int = 4,
    ) -> str:
        config: dict = {
            "maxOutputTokens": max_tokens,
            "temperature": temperature if temperature is not None else (0.0 if schema else 0.2),
            "thinkingConfig": {"thinkingBudget": self.thinking_budget},
        }
        if schema:
            config["responseMimeType"] = "application/json"
            config["responseSchema"] = schema

        payload: dict = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": config,
        }
        if system:
            payload["systemInstruction"] = {"parts": [{"text": system}]}

        data = _post(
            f"{self.BASE}/{self.model}:generateContent",
            {"x-goog-api-key": self.api_key, "content-type": "application/json"},
            payload,
            attempts=attempts,
        )

        # Recorded here rather than in each of the three callers: this is the
        # single point every Gemini request passes through, so there is no way
        # to add a fourth kind of call and forget to account for it.
        prompt_tokens, output_tokens = usage.from_gemini(data)
        usage.record(
            kind="llm",
            provider="gemini",
            model=self.model,
            input_tokens=prompt_tokens,
            output_tokens=output_tokens,
        )

        candidates = data.get("candidates") or []
        if not candidates:
            # Usually a safety block or an empty completion; treat as "nothing
            # to say" rather than failing the document over it.
            logs.warn(log, "gemini returned no candidates", feedback=str(data)[:200])
            return ""
        parts_out = candidates[0].get("content", {}).get("parts") or []
        return "".join(p.get("text", "") for p in parts_out).strip()

    def describe_figure(self, image_png: bytes, *, heading_path: str, caption: str | None) -> str:
        where = f"Location in document: {heading_path}"
        if caption:
            where += f"\nCaption as printed: {caption}"
        text = self._generate(
            [
                {"text": f"{where}\n\n{_FIGURE_PROMPT}"},
                {
                    "inline_data": {
                        "mime_type": "image/png",
                        "data": base64.b64encode(image_png).decode(),
                    }
                },
            ],
            system=None,
            max_tokens=1200,
        )
        return "" if text.strip() == "NO_INFORMATION" else text

    def contextualise(self, document_text: str, chunk_text: str, *, title: str) -> str:
        return self._generate(
            [{"text": _CONTEXT_PROMPT.format(chunk=chunk_text[:6000])}],
            system=(
                f"You are indexing the document '{title}'.\n\n"
                f"<document>\n{document_text[:60_000]}\n</document>"
            ),
            max_tokens=200,
        )

    def summarise(self, document_text: str, *, title: str) -> str:
        return self._generate(
            [{"text": _SUMMARY_PROMPT.format(document=document_text[:120_000])}],
            system=f"You are reading the document '{title}'.",
            max_tokens=400,
        )


    def judge(
        self,
        *,
        reference: str,
        clause: str,
        extracts: str,
        precedents: str = "",
        document: str = "",
        designs: int = 1,
        alternatives: bool = False,
        reading: int = 0,
    ) -> dict:
        temperature, _ = judge_sampling(reading)
        text = self._generate(
            [
                {
                    "text": _JUDGE_PROMPT.format(
                        reference=reference,
                        clause=clause,
                        extracts=extracts,
                        precedents=_precedent_block(precedents),
                        scope_rule=_scope_block(designs, alternatives=alternatives),
                        document_context=_document_block(document),
                    )
                }
            ],
            system=None,
            max_tokens=2048,
            schema=_VERDICT_SCHEMA,
            temperature=temperature,
        )
        if not text:
            raise RuntimeError("gemini returned an empty verdict")
        return _parse_json(text)

    def structure(
        self, *, numbered: str, first_line: int, last_line: int, tags: str = ""
    ) -> dict:
        text = self._generate(
            [
                {
                    "text": _STRUCTURE_PROMPT.format(
                        numbered=numbered,
                        first_line=first_line,
                        last_line=last_line,
                        tags=tags,
                    )
                }
            ],
            system=None,
            # Markers are terse, but a dense window can carry a hundred of them.
            max_tokens=4096,
            schema=_STRUCTURE_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no structure")
        return _parse_json(text)

    def read_rules(
        self, *, document: str, title: str, first: int, last: int, whole: bool, attempt: int
    ) -> str:
        text = self._generate(
            [
                {
                    "text": _rules_prompt(
                        document=document, title=title, first=first, last=last, whole=whole
                    )
                }
            ],
            system=None,
            max_tokens=_RULES_MAX_TOKENS,
            schema=_RULES_SCHEMA,
            temperature=_rules_temperature(attempt),
            # rules.py retries a refused range itself, on smaller pieces. Four
            # transport retries of a three-minute call would outlive the lease.
            attempts=2,
        )
        if not text:
            raise RuntimeError("gemini returned no reading of the rules")
        return text

    def judge_document(
        self, *, document: str, reference: str, clause: str, precedents: str = "",
        reading: int = 0,
    ) -> dict:
        system, user = _document_judge_messages(
            document=document, reference=reference, clause=clause, precedents=precedents
        )
        temperature, _ = judge_sampling(reading)
        text = self._generate(
            [{"text": user}],
            system=system,
            max_tokens=2048,
            schema=_DOCUMENT_VERDICT_SCHEMA,
            temperature=temperature,
        )
        if not text:
            raise RuntimeError("gemini returned an empty verdict")
        return _parse_json(text)

    def suggest_improvements(
        self, *, design: str, findings: str, title: str, lifecycle: str = ""
    ) -> dict:
        text = self._generate(
            [{"text": _ADVICE_USER}],
            system=_advice_system(design=design, findings=findings, title=title, lifecycle=lifecycle),
            max_tokens=_ADVICE_MAX_TOKENS,
            schema=_ADVICE_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no suggestions")
        return _parse_json(text)

    def sharpen_clause(self, *, clause: str, finding: str, evidence: str) -> dict:
        text = self._generate(
            [{"text": _SHARPEN_USER}],
            system=_sharpen_system(clause=clause, finding=finding, evidence=evidence),
            max_tokens=_SHARPEN_MAX_TOKENS,
            schema=_SHARPEN_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no requirements")
        return _parse_json(text)

    def find_technologies(self, *, design: str, products: str, title: str) -> dict:
        text = self._generate(
            [{"text": _LIFECYCLE_USER}],
            system=_lifecycle_system(design=design, products=products, title=title),
            max_tokens=_LIFECYCLE_MAX_TOKENS,
            schema=_LIFECYCLE_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no technologies")
        return _parse_json(text)

    def read_intake(self, *, designs: str, questions: str) -> dict:
        text = self._generate(
            [{"text": _INTAKE_USER}],
            system=_intake_system(designs=designs, questions=questions),
            max_tokens=_INTAKE_MAX_TOKENS,
            schema=_INTAKE_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no intake answers")
        return _parse_json(text)

    def find_uncovered(self, *, design: str, standards: str, title: str) -> dict:
        text = self._generate(
            [{"text": _COVERAGE_USER}],
            system=_coverage_system(design=design, standards=standards, title=title),
            max_tokens=_COVERAGE_MAX_TOKENS,
            schema=_COVERAGE_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no coverage")
        return _parse_json(text)

    def propose_library(self, *, design: str, title: str) -> dict:
        text = self._generate(
            [{"text": _LIBRARY_USER}],
            system=_library_system(design=design, title=title),
            max_tokens=_LIBRARY_MAX_TOKENS,
            schema=_LIBRARY_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned no library proposal")
        return _parse_json(text)

    def confirm_absent(self, *, document: str, clauses: str) -> dict:
        text = self._generate(
            [{"text": _CONFIRM_USER.format(clauses=clauses)}],
            system=_confirm_system(document=document),
            max_tokens=_CONFIRM_MAX_TOKENS,
            schema=_CONFIRM_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned nothing on the absent clauses")
        return _parse_json(text)

    def review_covered(self, *, clauses: str) -> dict:
        text = self._generate(
            [{"text": _COVERED_USER.format(clauses=clauses)}],
            system=_COVERED_SYSTEM,
            max_tokens=_COVERED_MAX_TOKENS,
            schema=_COVERED_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned nothing on the covered clauses")
        return _parse_json(text)

    def group_findings(self, *, findings: str) -> dict:
        text = self._generate(
            [{"text": _GROUP_USER.format(findings=findings)}],
            system=_GROUP_SYSTEM,
            max_tokens=_GROUP_MAX_TOKENS,
            schema=_GROUP_SCHEMA,
        )
        if not text:
            raise RuntimeError("gemini returned nothing on the finding groups")
        return _parse_json(text)


class AnthropicLLM:
    BASE = "https://api.anthropic.com/v1/messages"
    VERSION = "2023-06-01"

    def __init__(self, api_key: str, model: str, fast_model: str) -> None:
        self.api_key = api_key
        self.model = model
        self.fast_model = fast_model

    def _headers(self) -> dict:
        return {
            "x-api-key": self.api_key,
            "anthropic-version": self.VERSION,
            "content-type": "application/json",
        }

    def _send(self, payload: dict) -> dict:
        """Post, and account for it.

        Every Anthropic request goes through here for the same reason the Gemini
        client records inside `_generate` — so that adding a fifth kind of call
        cannot quietly stop being counted. The model comes off the payload
        rather than `self.model` because `contextualise` uses the fast one.
        """
        data = _post(self.BASE, self._headers(), payload)
        input_tokens, output_tokens = usage.from_anthropic(data)
        cached_tokens, cache_write_tokens = usage.cache_from_anthropic(data)
        usage.record(
            kind="llm",
            provider="anthropic",
            model=str(payload.get("model") or self.model),
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_tokens=cached_tokens,
            cache_write_tokens=cache_write_tokens,
        )
        return data

    @staticmethod
    def _text_of(data: dict) -> str:
        return "".join(
            b.get("text", "") for b in data.get("content", []) if b.get("type") == "text"
        ).strip()

    def describe_figure(self, image_png: bytes, *, heading_path: str, caption: str | None) -> str:
        where = f"Location in document: {heading_path}"
        if caption:
            where += f"\nCaption as printed: {caption}"
        data = self._send(
            {
                "model": self.model,
                "max_tokens": 1200,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": "image/png",
                                    "data": base64.b64encode(image_png).decode(),
                                },
                            },
                            {"type": "text", "text": f"{where}\n\n{_FIGURE_PROMPT}"},
                        ],
                    }
                ],
            },
        )
        text = self._text_of(data)
        return "" if text.strip() == "NO_INFORMATION" else text

    def contextualise(self, document_text: str, chunk_text: str, *, title: str) -> str:
        doc = document_text[:180_000]
        system: list[dict] = [
            {
                "type": "text",
                "text": (
                    f"You are indexing the document '{title}'.\n\n"
                    f"<document>\n{doc}\n</document>"
                ),
            }
        ]
        # The document is the same for every chunk in a run, so mark it cacheable.
        if len(doc) > 4000:
            system[0]["cache_control"] = {"type": "ephemeral"}

        data = self._send(
            {
                "model": self.fast_model,
                "max_tokens": 200,
                "system": system,
                "messages": [
                    {"role": "user", "content": _CONTEXT_PROMPT.format(chunk=chunk_text[:6000])}
                ],
            },
        )
        return self._text_of(data)

    def summarise(self, document_text: str, *, title: str) -> str:
        data = self._send(
            {
                "model": self.fast_model,
                "max_tokens": 400,
                "system": f"You are reading the document '{title}'.",
                "messages": [
                    {
                        "role": "user",
                        "content": _SUMMARY_PROMPT.format(document=document_text[:180_000]),
                    }
                ],
            },
        )
        return self._text_of(data)

    def judge(
        self,
        *,
        reference: str,
        clause: str,
        extracts: str,
        precedents: str = "",
        document: str = "",
        designs: int = 1,
        alternatives: bool = False,
        reading: int = 0,
    ) -> dict:
        temperature, _ = judge_sampling(reading)
        data = self._send(
            {
                "model": self.model,
                "max_tokens": 700,
                "temperature": temperature,
                "messages": [
                    {
                        "role": "user",
                        "content": _JUDGE_PROMPT.format(
                            reference=reference,
                            clause=clause,
                            extracts=extracts,
                            precedents=_precedent_block(precedents),
                            scope_rule=_scope_block(designs, alternatives=alternatives),
                            document_context=_document_block(document),
                        ),
                    },
                    # Prefilling the opening brace is the closest equivalent to
                    # Gemini's structured output: it removes the "Here is the
                    # JSON:" preamble that otherwise breaks parsing.
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def structure(
        self, *, numbered: str, first_line: int, last_line: int, tags: str = ""
    ) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": 4096,
                "temperature": 0,
                "messages": [
                    {
                        "role": "user",
                        "content": _STRUCTURE_PROMPT.format(
                            numbered=numbered,
                            first_line=first_line,
                            last_line=last_line,
                            tags=tags,
                        ),
                    },
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def read_rules(
        self, *, document: str, title: str, first: int, last: int, whole: bool, attempt: int
    ) -> str:
        payload = {
            "model": self.model,
            "max_tokens": _RULES_MAX_TOKENS,
            "temperature": _rules_temperature(attempt),
            "messages": [
                {
                    "role": "user",
                    "content": _rules_prompt(
                        document=document, title=title, first=first, last=last, whole=whole
                    ),
                },
                {"role": "assistant", "content": "{"},
            ],
        }
        data = _post(self.BASE, self._headers(), payload, attempts=2)
        input_tokens, output_tokens = usage.from_anthropic(data)
        cached_tokens, cache_write_tokens = usage.cache_from_anthropic(data)
        usage.record(
            kind="llm",
            provider="anthropic",
            model=self.model,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_tokens=cached_tokens,
            cache_write_tokens=cache_write_tokens,
        )
        text = self._text_of(data)
        if not text:
            raise RuntimeError("claude returned no reading of the rules")
        return "{" + text

    def judge_document(
        self, *, document: str, reference: str, clause: str, precedents: str = "",
        reading: int = 0,
    ) -> dict:
        system, user = _document_judge_messages(
            document=document, reference=reference, clause=clause, precedents=precedents
        )
        temperature, _ = judge_sampling(reading)
        data = self._send(
            {
                "model": self.model,
                "max_tokens": 2048,
                "temperature": temperature,
                # The document is the same for every clause of a run.
                "system": [
                    {"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}
                ],
                "messages": [
                    {"role": "user", "content": user},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def suggest_improvements(
        self, *, design: str, findings: str, title: str, lifecycle: str = ""
    ) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _ADVICE_MAX_TOKENS,
                "temperature": 0,
                "system": _advice_system(design=design, findings=findings, title=title, lifecycle=lifecycle),
                "messages": [
                    {"role": "user", "content": _ADVICE_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def sharpen_clause(self, *, clause: str, finding: str, evidence: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _SHARPEN_MAX_TOKENS,
                "temperature": 0,
                "system": _sharpen_system(clause=clause, finding=finding, evidence=evidence),
                "messages": [
                    {"role": "user", "content": _SHARPEN_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def find_technologies(self, *, design: str, products: str, title: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _LIFECYCLE_MAX_TOKENS,
                "temperature": 0,
                "system": _lifecycle_system(design=design, products=products, title=title),
                "messages": [
                    {"role": "user", "content": _LIFECYCLE_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def read_intake(self, *, designs: str, questions: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _INTAKE_MAX_TOKENS,
                "temperature": 0,
                "system": _intake_system(designs=designs, questions=questions),
                "messages": [
                    {"role": "user", "content": _INTAKE_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def find_uncovered(self, *, design: str, standards: str, title: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _COVERAGE_MAX_TOKENS,
                "temperature": 0,
                "system": _coverage_system(design=design, standards=standards, title=title),
                "messages": [
                    {"role": "user", "content": _COVERAGE_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def propose_library(self, *, design: str, title: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _LIBRARY_MAX_TOKENS,
                "temperature": 0,
                "system": _library_system(design=design, title=title),
                "messages": [
                    {"role": "user", "content": _LIBRARY_USER},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def confirm_absent(self, *, document: str, clauses: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _CONFIRM_MAX_TOKENS,
                "temperature": 0,
                # The document is the same for every clause in the batch.
                "system": [
                    {
                        "type": "text",
                        "text": _confirm_system(document=document),
                        "cache_control": {"type": "ephemeral"},
                    }
                ],
                "messages": [
                    {"role": "user", "content": _CONFIRM_USER.format(clauses=clauses)},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def review_covered(self, *, clauses: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _COVERED_MAX_TOKENS,
                "temperature": 0,
                "system": [{"type": "text", "text": _COVERED_SYSTEM}],
                "messages": [
                    {"role": "user", "content": _COVERED_USER.format(clauses=clauses)},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))

    def group_findings(self, *, findings: str) -> dict:
        data = self._send(
            {
                "model": self.model,
                "max_tokens": _GROUP_MAX_TOKENS,
                "temperature": 0,
                "system": [{"type": "text", "text": _GROUP_SYSTEM}],
                "messages": [
                    {"role": "user", "content": _GROUP_USER.format(findings=findings)},
                    {"role": "assistant", "content": "{"},
                ],
            },
        )
        return _parse_json("{" + self._text_of(data))


def _strict_schema(schema: dict) -> dict:
    """A Gemini response schema, rewritten as strict JSON Schema.

    The schemas above are written for Gemini. OpenAI's strict mode — which is
    what makes a reply conform rather than merely try to — wants every object
    closed with `additionalProperties: false` and every property listed as
    required, spells an optional value as a union with null instead of
    `nullable`, and rejects `propertyOrdering`. One source of truth for the
    shape, converted, rather than two copies that drift.
    """

    def convert(node, *, is_properties: bool = False):
        if isinstance(node, list):
            return [convert(item) for item in node]
        if not isinstance(node, dict):
            return node
        if is_properties:
            # Property names, not schema keywords: a field called "type" is a field.
            return {name: convert(value) for name, value in node.items()}
        out = {
            key: convert(value, is_properties=key == "properties")
            for key, value in node.items()
            if key not in ("propertyOrdering", "nullable")
        }
        if node.get("nullable") and "type" in out:
            kind = out["type"]
            out["type"] = [*kind, "null"] if isinstance(kind, list) else [kind, "null"]
        # `type` is a plain string on a required object and a union with null on
        # an optional one, so both shapes have to be recognised as objects. The
        # converter only ever saw nullable *scalars* until a nullable object
        # arrived — the breaching passage, which only a contradiction has — and
        # it closed every object but that one. OpenAI refuses the schema whole:
        # "In context=('properties','breach','type','0'), 'additionalProperties'
        # is required to be supplied and to be false." Every clause of the run
        # came back unjudged.
        kind = out.get("type")
        is_object = kind == "object" or (isinstance(kind, list) and "object" in kind)
        if is_object and isinstance(out.get("properties"), dict):
            out["additionalProperties"] = False
            out["required"] = list(out["properties"])
        return out

    return convert(schema)


class OpenRouterLLM:
    """Models reached through OpenRouter's OpenAI-compatible API.

    Two things go with every request, because these are client documents:
    `data_collection: deny`, so no host that trains on prompts is ever chosen,
    and `only`, so the request is served by the model's own vendor rather than
    whichever host is cheapest that minute.

    Prompt caching on OpenAI's models is automatic for a repeated prefix, which
    is why `contextualise` puts the document first and the chunk last: every
    preamble in a document reuses the same leading tokens at a fraction of the
    price.
    """

    URL = "https://openrouter.ai/api/v1/chat/completions"
    CREDITS_URL = "https://openrouter.ai/api/v1/credits"

    def credit_remaining(self) -> float | None:
        """Credit left on this key, or None where it cannot be told.

        Advisory, and deliberately unable to stop a run by failing: every way
        this can go wrong — the endpoint moved, the shape changed, the network
        blinked, the key has no billing to report — returns None, and the
        caller treats None as "carry on". The only thing it is allowed to do is
        say, before the first clause, that there is definitely nothing there.
        """
        try:
            with httpx.Client(timeout=15.0) as probe:
                res = probe.get(self.CREDITS_URL, headers=self._headers())
            if res.status_code != 200:
                return None
            data = res.json().get("data") or {}
            total, used = data.get("total_credits"), data.get("total_usage")
            if total is None or used is None:
                return None
            return float(total) - float(used)
        except Exception:  # noqa: BLE001 — a failed check must never fail a run
            return None

    def __init__(
        self,
        api_key: str,
        model: str,
        fast_model: str,
        *,
        providers: tuple[str, ...] = (),
        zdr: bool = False,
    ) -> None:
        self.api_key = api_key
        self.model = model
        self.fast_model = fast_model
        self.providers = tuple(providers)
        self.zdr = zdr

    def _headers(self) -> dict:
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "X-Title": "AIDP",
        }

    def _chat(
        self,
        messages: list[dict],
        *,
        max_tokens: int,
        model: str | None = None,
        temperature: float = 0.0,
        seed: int = _SEED,
        schema: dict | None = None,
        name: str = "reply",
        attempts: int = 4,
        retry_on_length: bool = True,
    ) -> str:
        chosen = model or self.model
        provider: dict = {"data_collection": "deny"}
        if self.providers:
            provider["only"] = list(self.providers)
        if self.zdr:
            provider["zdr"] = True
        payload: dict = {
            "model": chosen,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "provider": provider,
            # Best effort, not a promise: a provider that supports it gives the
            # same answer to the same prompt more often with a seed held still.
            # Providers that do not support it ignore it.
            #
            # Held still for the first judge reading and moved for every one
            # after it. A second reading at a higher temperature but on this
            # same seed is the same draw from the same distribution, which is
            # the one thing a vote between readings cannot be taken over —
            # see `judge_sampling`.
            "seed": seed,
        }
        # Keep one run's calls on one provider, so the cached document is
        # actually reused.
        #
        # OpenRouter holds a prompt cache per upstream provider and keeps a
        # conversation on the same one by "sticky routing", whose key is by
        # default a hash of the first system message and the first non-system
        # message. That default is exactly wrong for this engine. In a
        # whole-document assessment the system half — the entire design — is
        # identical on every call of a run, and the user half is the clause,
        # which differs on every one. So the sticky key differs on every call,
        # the hundred-odd clauses of a run scatter across the allowed providers
        # (`provider.only` lists two), and each one pays to warm its own copy of
        # the same document.
        #
        # An explicit session id replaces that key. Every call of a run then
        # carries the same one and lands on the same provider, which is what
        # makes the second clause onward a cache read rather than a fresh
        # upload. The run id is the right grain: it is exactly the set of calls
        # that share a document.
        #
        # Falls back to the document, for the stages that have no run — parse
        # and chunk also send one document many times. Omitted entirely when
        # nothing is bound, which is the smoke scripts, and sending a constant
        # there would pin every unrelated test to one provider.
        attribution = usage.current()
        session = attribution and (attribution.run_id or attribution.document_id)
        if session:
            payload["session_id"] = str(session)

        accepted = _supported(chosen)
        if accepted is not None:
            for parameter in _OPTIONAL_PARAMS:
                if parameter in payload and parameter not in accepted:
                    payload.pop(parameter)

        if schema is not None:
            payload["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": name, "strict": True, "schema": _strict_schema(schema)},
            }
            # Never route a schema request to a host that would ignore the schema.
            provider["require_parameters"] = True

        data = _post(self.URL, self._headers(), payload, attempts=attempts)
        if isinstance(data.get("error"), dict):
            raise RuntimeError(f"openrouter refused the request: {str(data['error'])[:200]}")

        input_tokens, output_tokens = usage.from_openai(data)
        cached_tokens, cache_write_tokens = usage.cache_from_openai(data)
        usage.record(
            kind="llm",
            provider="openrouter",
            model=chosen,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_tokens=cached_tokens,
            cache_write_tokens=cache_write_tokens,
        )

        choices = data.get("choices") or []
        if not choices:
            logs.warn(log, "openrouter returned no choices", model=chosen)
            return ""
        if choices[0].get("finish_reason") == "length":
            # A reply stopped at the limit is unparseable JSON, and the caller
            # has no way to tell that from a model that answered badly: on a real
            # run it reached the report as "this clause could not be judged",
            # over a rationale the model simply wrote at length. So ask once
            # more with room to finish rather than handing the caller a stump.
            if retry_on_length and max_tokens < _LENGTH_CEILING:
                wider = min(max_tokens * 2, _LENGTH_CEILING)
                logs.warn(
                    log,
                    "reply cut off at the output limit, asking again with more room",
                    model=chosen,
                    was=max_tokens,
                    now=wider,
                )
                return self._chat(
                    messages,
                    max_tokens=wider,
                    model=model,
                    temperature=temperature,
                    # The same trap the `judge` wrapper warns about a few
                    # hundred lines below, sprung here instead. Dropped, this
                    # fell back to the default `_SEED` — reading zero's seed —
                    # so a reading that happened to be cut off at the output
                    # limit came back as a repeat of the first one, at reading
                    # n's temperature. The vote then counted two opinions as
                    # three. Carried, a retried reading is still its own draw.
                    seed=seed,
                    schema=schema,
                    name=name,
                    attempts=attempts,
                    retry_on_length=False,
                )
            logs.warn(log, "reply cut off at the output limit", model=chosen, limit=max_tokens)
        content = (choices[0].get("message") or {}).get("content") or ""
        if isinstance(content, list):
            content = "".join(
                part.get("text", "") for part in content if isinstance(part, dict)
            )
        return str(content).strip()

    def describe_figure(self, image_png: bytes, *, heading_path: str, caption: str | None) -> str:
        where = f"Location in document: {heading_path}"
        if caption:
            where += f"\nCaption as printed: {caption}"
        text = self._chat(
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f"{where}\n\n{_FIGURE_PROMPT}"},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": "data:image/png;base64,"
                                + base64.b64encode(image_png).decode()
                            },
                        },
                    ],
                }
            ],
            max_tokens=1200,
            temperature=0.2,
        )
        return "" if text.strip() == "NO_INFORMATION" else text

    def contextualise(self, document_text: str, chunk_text: str, *, title: str) -> str:
        return self._chat(
            [
                {
                    "role": "system",
                    "content": (
                        f"You are indexing the document '{title}'.\n\n"
                        f"<document>\n{document_text[:120_000]}\n</document>"
                    ),
                },
                {"role": "user", "content": _CONTEXT_PROMPT.format(chunk=chunk_text[:6000])},
            ],
            model=self.fast_model,
            max_tokens=200,
            temperature=0.2,
        )

    def summarise(self, document_text: str, *, title: str) -> str:
        # The main model, not the fast one: one call per document, and every
        # verdict on that document is reached with this paragraph in view.
        return self._chat(
            [
                {"role": "system", "content": f"You are reading the document '{title}'."},
                {
                    "role": "user",
                    "content": _SUMMARY_PROMPT.format(document=document_text[:200_000]),
                },
            ],
            max_tokens=400,
            temperature=0.2,
        )

    def judge(
        self,
        *,
        reference: str,
        clause: str,
        extracts: str,
        precedents: str = "",
        document: str = "",
        designs: int = 1,
        alternatives: bool = False,
        reading: int = 0,
    ) -> dict:
        temperature, seed = judge_sampling(reading)
        text = self._chat(
            [
                {
                    "role": "user",
                    "content": _JUDGE_PROMPT.format(
                        reference=reference,
                        clause=clause,
                        extracts=extracts,
                        precedents=_precedent_block(precedents),
                        scope_rule=_scope_block(designs, alternatives=alternatives),
                        document_context=_document_block(document),
                    ),
                }
            ],
            # As on Gemini. At 1024 a client deck's verdict was cut off mid-reply,
            # failed to parse, and cost that clause its verdict.
            max_tokens=2048,
            schema=_VERDICT_SCHEMA,
            name="verdict",
            temperature=temperature,
            seed=seed,
        )
        if not text:
            raise RuntimeError("openrouter returned an empty verdict")
        return _parse_json(text)

    def structure(
        self, *, numbered: str, first_line: int, last_line: int, tags: str = ""
    ) -> dict:
        text = self._chat(
            [
                {
                    "role": "user",
                    "content": _STRUCTURE_PROMPT.format(
                        numbered=numbered,
                        first_line=first_line,
                        last_line=last_line,
                        tags=tags,
                    ),
                }
            ],
            max_tokens=4096,
            schema=_STRUCTURE_SCHEMA,
            name="structure",
        )
        if not text:
            raise RuntimeError("openrouter returned no structure")
        return _parse_json(text)

    def read_rules(
        self, *, document: str, title: str, first: int, last: int, whole: bool, attempt: int
    ) -> str:
        text = self._chat(
            [
                {
                    "role": "user",
                    "content": _rules_prompt(
                        document=document, title=title, first=first, last=last, whole=whole
                    ),
                }
            ],
            max_tokens=_RULES_MAX_TOKENS,
            temperature=_rules_temperature(attempt),
            schema=_RULES_SCHEMA,
            name="rules",
            # rules.py retries a refused range itself, on smaller pieces.
            attempts=2,
        )
        if not text:
            raise RuntimeError("openrouter returned no reading of the rules")
        return text

    def judge_document(
        self, *, document: str, reference: str, clause: str, precedents: str = "",
        reading: int = 0,
    ) -> dict:
        system, user = _document_judge_messages(
            document=document, reference=reference, clause=clause, precedents=precedents
        )
        temperature, seed = judge_sampling(reading)
        text = self._chat(
            [{"role": "system", "content": system}, {"role": "user", "content": user}],
            max_tokens=2048,
            schema=_DOCUMENT_VERDICT_SCHEMA,
            name="verdict",
            temperature=temperature,
            seed=seed,
        )
        if not text:
            raise RuntimeError("openrouter returned an empty verdict")
        return _parse_json(text)

    def suggest_improvements(
        self, *, design: str, findings: str, title: str, lifecycle: str = ""
    ) -> dict:
        text = self._chat(
            [
                {
                    "role": "system",
                    "content": _advice_system(design=design, findings=findings, title=title, lifecycle=lifecycle),
                },
                {"role": "user", "content": _ADVICE_USER},
            ],
            max_tokens=_ADVICE_MAX_TOKENS,
            schema=_ADVICE_SCHEMA,
            name="suggestions",
        )
        if not text:
            raise RuntimeError("openrouter returned no suggestions")
        return _parse_json(text)

    def sharpen_clause(self, *, clause: str, finding: str, evidence: str) -> dict:
        text = self._chat(
            [
                {
                    "role": "system",
                    "content": _sharpen_system(clause=clause, finding=finding, evidence=evidence),
                },
                {"role": "user", "content": _SHARPEN_USER},
            ],
            max_tokens=_SHARPEN_MAX_TOKENS,
            schema=_SHARPEN_SCHEMA,
            name="requirements",
        )
        if not text:
            raise RuntimeError("openrouter returned no requirements")
        return _parse_json(text)

    def find_technologies(self, *, design: str, products: str, title: str) -> dict:
        text = self._chat(
            [
                {
                    "role": "system",
                    "content": _lifecycle_system(design=design, products=products, title=title),
                },
                {"role": "user", "content": _LIFECYCLE_USER},
            ],
            max_tokens=_LIFECYCLE_MAX_TOKENS,
            schema=_LIFECYCLE_SCHEMA,
            name="technologies",
        )
        if not text:
            raise RuntimeError("openrouter returned no technologies")
        return _parse_json(text)

    def find_named_technologies(self, *, design: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _NAMES_SYSTEM.format(design=design)},
                {"role": "user", "content": _NAMES_USER},
            ],
            max_tokens=_NAMES_MAX_TOKENS,
            schema=_NAMES_SCHEMA,
            name="names",
        )
        if not text:
            raise RuntimeError("openrouter returned no technology names")
        return _parse_json(text)

    def read_intake(self, *, designs: str, questions: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _intake_system(designs=designs, questions=questions)},
                {"role": "user", "content": _INTAKE_USER},
            ],
            max_tokens=_INTAKE_MAX_TOKENS,
            schema=_INTAKE_SCHEMA,
            name="intake",
        )
        if not text:
            raise RuntimeError("openrouter returned no intake answers")
        return _parse_json(text)

    def find_uncovered(self, *, design: str, standards: str, title: str) -> dict:
        text = self._chat(
            [
                {
                    "role": "system",
                    "content": _coverage_system(design=design, standards=standards, title=title),
                },
                {"role": "user", "content": _COVERAGE_USER},
            ],
            max_tokens=_COVERAGE_MAX_TOKENS,
            schema=_COVERAGE_SCHEMA,
            name="coverage",
        )
        if not text:
            raise RuntimeError("openrouter returned no coverage")
        return _parse_json(text)

    def propose_library(self, *, design: str, title: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _library_system(design=design, title=title)},
                {"role": "user", "content": _LIBRARY_USER},
            ],
            max_tokens=_LIBRARY_MAX_TOKENS,
            schema=_LIBRARY_SCHEMA,
            name="library",
        )
        if not text:
            raise RuntimeError("openrouter returned no library proposal")
        return _parse_json(text)

    def confirm_absent(self, *, document: str, clauses: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _confirm_system(document=document)},
                {"role": "user", "content": _CONFIRM_USER.format(clauses=clauses)},
            ],
            max_tokens=_CONFIRM_MAX_TOKENS,
            schema=_CONFIRM_SCHEMA,
            name="confirmation",
        )
        if not text:
            raise RuntimeError("openrouter returned nothing on the absent clauses")
        return _parse_json(text)

    def review_covered(self, *, clauses: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _COVERED_SYSTEM},
                {"role": "user", "content": _COVERED_USER.format(clauses=clauses)},
            ],
            max_tokens=_COVERED_MAX_TOKENS,
            schema=_COVERED_SCHEMA,
            name="covered_review",
        )
        if not text:
            raise RuntimeError("openrouter returned nothing on the covered clauses")
        return _parse_json(text)

    def group_findings(self, *, findings: str) -> dict:
        text = self._chat(
            [
                {"role": "system", "content": _GROUP_SYSTEM},
                {"role": "user", "content": _GROUP_USER.format(findings=findings)},
            ],
            max_tokens=_GROUP_MAX_TOKENS,
            schema=_GROUP_SCHEMA,
            name="groups",
        )
        if not text:
            raise RuntimeError("openrouter returned nothing on the finding groups")
        return _parse_json(text)


# Clients, keyed by the credential that built them rather than held as one
# global.
#
# This was `_client: LLM | None`, built once per process. That was correct while
# every job used the environment's key and is a cross-tenant leak now that a
# customer may bring their own: one analyse container serves every organisation
# in turn, so the first job through would warm the global and every company
# after it would be served with the first one's key, its model and its bill.
#
# Keyed by provider, model and a fingerprint of the key — never the key itself,
# so nothing that might be logged or dumped carries one.
_clients: dict[str, LLM] = {}

# A container sees a handful of organisations in its life, and an HTTP client is
# cheap to rebuild. Bounded so a long-lived worker cannot accumulate one per
# customer for ever.
_CLIENT_CACHE_MAX = 8


def _parse_json(raw: str) -> dict:
    """Parse a model's JSON reply, tolerating fenced or padded output.

    Deliberately strict about the result being a dict: a list or a bare string
    means the model answered a different question, and coercing it would produce
    a verdict nobody chose.
    """
    text = raw.strip()
    if text.startswith("```"):
        text = text.split("```")[1] if "```" in text[3:] else text[3:]
        text = text.removeprefix("json").strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise RuntimeError(f"model reply was not JSON: {text[:200]}") from None
        parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise RuntimeError(f"model reply was not a JSON object: {text[:200]}")
    return parsed


def available() -> bool:
    """Whether there is a model to call for the work in hand.

    Reads the credential bound to this job — the organisation's own key if they
    brought one, otherwise the environment's. Callers use it to degrade rather
    than fail: the parse stage still extracts figures with no model, and says in
    an issue that they went undescribed.
    """
    chosen = credentials.active()
    return bool(chosen.api_key) and chosen.provider in ("openrouter", "anthropic", "gemini")


def _build(chosen: credentials.Credential) -> LLM:
    """One client for one credential. No caching, no bound state — see `client`."""
    if chosen.provider == "openrouter":
        if not chosen.api_key:
            raise RuntimeError("OPENROUTER_API_KEY is not set")
        return OpenRouterLLM(
            chosen.api_key,
            chosen.model,
            chosen.fast_model,
            providers=chosen.openrouter_providers,
            zdr=chosen.zdr,
        )
    if chosen.provider == "anthropic":
        if not chosen.api_key:
            raise RuntimeError("ANTHROPIC_API_KEY is not set")
        return AnthropicLLM(chosen.api_key, chosen.model, chosen.fast_model)
    if chosen.provider == "gemini":
        if not chosen.api_key:
            raise RuntimeError("GEMINI_API_KEY is not set")
        return GeminiLLM(chosen.api_key, chosen.model, chosen.thinking_budget)
    raise SystemExit(f"unknown LLM_PROVIDER {chosen.provider!r}")


def client() -> LLM:
    """The client for the credential bound to this job.

    The cache key is what matters here. Two jobs for the same organisation reuse
    one client; a job for a different organisation gets its own, because the
    alternative — the module global this replaced — would hand one customer's
    key to the next customer's documents.
    """
    chosen = credentials.active()
    # The key is hashed, not held: a cache key ends up in tracebacks and
    # debugging output, and an API key must not.
    fingerprint = hashlib.sha256((chosen.api_key or "").encode()).hexdigest()[:16]
    cache_key = f"{chosen.provider}:{chosen.model}:{chosen.fast_model}:{fingerprint}"

    existing = _clients.get(cache_key)
    if existing is not None:
        return existing

    built = _build(chosen)
    if len(_clients) >= _CLIENT_CACHE_MAX:
        # Oldest first: dicts keep insertion order, and nothing here is worth a
        # real LRU.
        _clients.pop(next(iter(_clients)))
    _clients[cache_key] = built
    return built


def forget_clients() -> None:
    """Drop every cached client. For tests, and for a key that has been rotated."""
    _clients.clear()


def describe_figure(image_png: bytes, *, heading_path: str, caption: str | None) -> str:
    return client().describe_figure(image_png, heading_path=heading_path, caption=caption)


def contextualise(document_text: str, chunk_text: str, *, title: str) -> str:
    return client().contextualise(document_text, chunk_text, title=title)


def structure(*, numbered: str, first_line: int, last_line: int, tags: str = "") -> dict:
    return client().structure(
        numbered=numbered, first_line=first_line, last_line=last_line, tags=tags
    )


def read_rules(
    *, document: str, title: str, first: int, last: int, whole: bool, attempt: int
) -> str:
    """The raw reply, unparsed — rules.py stores it whether or not it is believed."""
    return client().read_rules(
        document=document, title=title, first=first, last=last, whole=whole, attempt=attempt
    )


def parse_json(raw: str) -> dict:
    """`_parse_json`, for a caller that keeps the raw reply as well as the parse."""
    return _parse_json(raw)


def model_name() -> tuple[str, str]:
    """(provider, model) for this job — recorded against a run and a reading.

    Reads the bound credential rather than the configuration, so that a run
    carried out on a customer's own key is stamped with the model that actually
    judged it. Getting this from config instead would record the deployment's
    default against every run and quietly make `AiCache` fingerprints and
    `RuleExtraction` rows claim a model that never saw the document.
    """
    chosen = credentials.active()
    return chosen.provider, chosen.model


def credit_remaining() -> float | None:
    """What is left on the key paying for this run, where the provider says.

    None from any provider that does not report it, which is every one but
    OpenRouter today. Callers must treat None as unknown, never as empty.
    """
    probe = getattr(client(), "credit_remaining", None)
    return probe() if callable(probe) else None


def judge(
    *,
    reference: str,
    clause: str,
    extracts: str,
    precedents: str = "",
    document: str = "",
    designs: int = 1,
    alternatives: bool = False,
    reading: int = 0,
) -> dict:
    # `document` and `designs` both have to be passed through here. Without
    # `document` the analyse stage's `document=` raised TypeError on every
    # clause, which its per-clause guard caught — so every clause of every run
    # failed, quietly. `designs` is the same shape of trap: dropped here, a
    # project run would silently be judged one design at a time.
    return client().judge(
        reference=reference,
        clause=clause,
        extracts=extracts,
        precedents=precedents,
        document=document,
        designs=designs,
        # Same trap the comment above describes: dropped here, a comparison
        # project would be judged with the one-solution rule and a control in
        # one candidate would answer the clause for the other.
        alternatives=alternatives,
        # And again. Dropped here, every reading of a clause would be reading
        # zero — the same temperature on the same seed — so a run would pay for
        # three readings and vote on one opinion repeated three times.
        reading=reading,
    )


def judge_document(
    *, document: str, reference: str, clause: str, precedents: str = "", reading: int = 0
) -> dict:
    """A verdict on one clause from the whole document, with quotes to check.

    See `whole_document.py`: the reply's quotes are evidence only once found in
    the document word for word, which the analyse stage checks before believing
    any of them.
    """
    return client().judge_document(
        document=document,
        reference=reference,
        clause=clause,
        precedents=precedents,
        reading=reading,
    )


def suggest_improvements(*, design: str, findings: str, title: str, lifecycle: str = "") -> dict:
    """Improvements to a design, each anchored to one of its sections.

    Section numbers and quotes only; see `advice.py`, which checks every one
    against the design before any suggestion is kept.
    """
    return client().suggest_improvements(
        design=design, findings=findings, title=title, lifecycle=lifecycle
    )


def sharpen_clause(*, clause: str, finding: str, evidence: str) -> dict:
    """The requirement lines a clause was missing, from a confirmed partial.

    The only call that writes towards the standards library rather than about a
    design. It may add requirement lines and nothing else; `standards.py`
    checks every one before a person is shown it.
    """
    return client().sharpen_clause(clause=clause, finding=finding, evidence=evidence)


def find_technologies(*, design: str, products: str, title: str) -> dict:
    """The technologies a design uses, each as an endoflife.date product id.

    Ids, versions and quotes only; see `lifecycle.py`, which checks every one
    against the product list and the design before anything is looked up.
    """
    return client().find_technologies(design=design, products=products, title=title)


def find_named_technologies(*, design: str) -> dict:
    """The technology names a design uses, as candidates for the caller to check.

    OpenRouter only. Another provider has no such method and answers with no
    names, which leaves the stack block exactly as it was.
    """
    method = getattr(client(), "find_named_technologies", None)
    if method is None:
        return {"names": []}
    return method(design=design)


def read_intake(*, designs: str, questions: str) -> dict:
    """The intake form's structured questions, answered from the designs.

    Field names, quotes and section labels only; see
    Workers/aidp/request_intake.py, which checks every quote against the design
    it was read from before a requestor is shown anything. Nothing this returns
    is ever stored as an answer — it is a proposal a person accepts.
    """
    return client().read_intake(designs=designs, questions=questions)


def find_uncovered(*, design: str, standards: str, title: str) -> dict:
    """The design sections no standard clause governs, and standards to add.

    Section numbers and quotes only; see `coverage.py`, which checks every one
    against the design before any gap is kept.
    """
    return client().find_uncovered(design=design, standards=standards, title=title)


def propose_library(*, design: str, title: str) -> dict:
    """The standards library an organisation with none would need, from one design.

    The mirror image of `find_uncovered`. That one subtracts: here is the
    catalogue, tell me what it misses. This one has no catalogue to subtract
    from — the customer governs nothing — so it asks for the library itself,
    in the six disciplines their registers are normally divided into.

    Section numbers and quotes only, exactly as above: `coverage.propose` checks
    every one against the design before a standard resting on it is kept. A
    proposal is a model's suggestion to whoever will own the library, and never
    a requirement on a design — the same contract coverage.py states, and the
    reason neither of them can produce a finding.
    """
    return client().propose_library(design=design, title=title)


def confirm_absent(*, document: str, clauses: str) -> dict:
    """Read the whole document once for every clause a search found nothing for.

    Search judges a clause on eight passages, which is enough to say "here it
    is" and never enough to say "it is nowhere". This is the second half of that
    answer, and it is one call for the whole batch rather than one per clause.
    The analyse stage changes a verdict only on a quote it finds in the document
    word for word.
    """
    return client().confirm_absent(document=document, clauses=clauses)


def review_covered(*, clauses: str) -> dict:
    """Read every "covered" back against the passages that were quoted for it.

    The second opinion on the one verdict that closes a clause. "Covered" is the
    only answer a reviewer does not go looking behind, so a first reading that
    satisfied a requirement across most of the estate and quoted the exception
    in the same breath — "MFA on all privileged access… the legacy operations
    console uses username and password" — passes into the report as a pass.

    One call for the whole batch, and it never sees the design: only the clause
    and the extracts the first reading already chose as its proof. It cannot
    discover new evidence, which is the point — the question is whether the
    proof carries the verdict, not whether a better proof exists.

    This wrapper was missing while `analyse._reconsider_covered` called it, so
    every run raised `AttributeError` into the catch-all at `analyse.py:2016`
    and the pass logged a warning instead of running. See
    `tests/test_llm_surface.py`, which now holds the module to every name the
    workers call on it.
    """
    return client().review_covered(clauses=clauses)


def group_findings(*, findings: str) -> dict:
    """Which findings of a run come from one fact about the design.

    One call for the whole run, after every clause has been judged. A design
    that lets one application read another's database directly breaks three
    separate integration rules; a reviewer reading three findings plans three
    pieces of work. The grouping says which of them are one.

    It never re-judges anything. Verdicts, rationales and evidence are already
    settled and are not in its gift to change — see rootcause.py, which throws
    away any group that names a finding this run does not have.
    """
    return client().group_findings(findings=findings)


def summarise(document_text: str, *, title: str) -> str:
    """One sentence-or-four on what a document is for. Empty when it cannot.

    Never raises. A document with no summary is assessed exactly as it was
    before this existed — the judge simply goes without — and failing a whole
    ingest because one summarisation call timed out would be the worse trade.
    """
    if not available():
        return ""
    try:
        return client().summarise(document_text, title=title).strip()
    except Exception as exc:  # noqa: BLE001 — deliberate degrade-not-fail
        logs.warn(log, "summary unavailable, continuing without", error=str(exc)[:200])
        return ""


def contextualise_many(
    document_text: str, chunks: list[str], *, title: str, on_error: str = "skip"
) -> list[str]:
    """Preambles for a document's chunks, in order.

    Sequential on purpose. On Anthropic the first call writes the cache entry
    every later call reads, so firing them in parallel would race and each pay
    full price. On Gemini it simply keeps the request rate civil.

    A failure degrades the chunk rather than failing the document — an
    un-contextualised chunk still embeds and still retrieves.
    """
    llm = client()
    out: list[str] = []
    for i, chunk in enumerate(chunks):
        try:
            out.append(llm.contextualise(document_text, chunk, title=title))
        except QuotaExhausted:
            # Every remaining chunk would fail the same way. Fill the rest and
            # let the caller record why, rather than making a hundred more calls
            # that are guaranteed to be refused.
            logs.warn(
                log,
                "quota exhausted, skipping remaining preambles",
                done=i,
                total=len(chunks),
            )
            out.extend([""] * (len(chunks) - i))
            return out
        except Exception as exc:  # noqa: BLE001 — deliberate degrade-not-fail
            if on_error == "raise":
                raise
            logs.warn(log, "contextualisation failed, continuing", index=i, error=str(exc)[:200])
            out.append("")
        if i and i % 25 == 0:
            time.sleep(0.2)
    return out
