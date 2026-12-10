"""Whether a request needs a compliance assessment at all.

Four questions decide it, with the cost:

    Is a new application or technology introduced?
    Is an application decommissioned or replaced?
    Is a new standard introduced?
    Is a new software licence required?

All four "no" and a cost below the organisation's governance threshold, and the
architecture assessment is passed without running. Anything else runs the full
check. The arithmetic is in src/lib/significance/gate.ts; this is where the
four answers come from.

Until now they could only be typed by the requestor, which is the data-entry
problem the product exists to remove — and worse, it asks the person whose
change it is whether their change needs reviewing.

What this is careful about
--------------------------
**"No" is earned, never assumed.** Only "no" closes the gate, so "no" is the
answer that has to be defended at a review board. Two things can earn one:

  * **A register lookup.** The organisation's technology stack names every
    product the design uses and records each as Adopt. That is a fact about
    the estate, reproducible, and it cites rows a reviewer can open.
  * **Documented silence.** The designs described themselves fully — every
    descriptive field answered with a quote — and said nothing about the thing
    asked. Weaker than a lookup, and never used alone for a question a lookup
    could have answered.

**A model may say "yes" and may say "unknown". It may never say "no".** The
rule `request_intake.py` already keeps, for the reason it gives: a design that
does not mention retiring anything is not a design that retires nothing; it is
a design that did not say. Here the stakes are higher, because the answer that
stops a category triggering is now the answer that stops the assessment.

**Every "yes" costs about a dollar and every wrong "no" costs a review.** So
where the evidence runs out the answer is "unknown", and "unknown" runs the
assessment. There is no state — no stack uploaded, no reading, a crash — in
which a missing screening lets a submission through.

**It reads; it does not answer for anybody.** Nothing here writes to
`architecture_request`. The requestor's own answers live there and win over
this wherever they are given; this fills the silence, in its own table, saying
where each answer came from.

The expensive half is free
--------------------------
Three of the four questions rest on the technology stack, and that is a
deterministic lookup over rows already in the database — no model, no network,
no tokens. The fourth rests on the intake reading, which has already been paid
for by the time this runs. A screening costs nothing to add to a job that was
happening anyway.
"""

from __future__ import annotations

from dataclasses import dataclass, field as dataclass_field

from psycopg.types.json import Jsonb

from . import db, logs, stack

log = logs.get(__name__)

VERSION = 1

#: The four questions, spelled as src/lib/significance/gate.ts spells them.
#: That file is the catalogue; this list is checked against it by
#: AIDP/scripts/verify-screening.mts so the two cannot drift.
QUESTIONS = ("newTechnology", "decommission", "newStandard", "newLicence")

YES = "yes"
NO = "no"
UNKNOWN = "unknown"

#: What a design is expected to state about itself, as `reading-vocabulary.ts`
#: names the fields.
#:
#: Four, not the reading's nine. The other five are either yes/no questions
#: about the change — which are what this module is answering, so requiring
#: them would be circular — or, in the case of the data stores, a field the
#: customer has asked to be removed from the form.
#:
#: This is the test that lets silence mean something. A design that says what
#: it is built on, what it talks to, how it authenticates and where it runs is
#: a design thorough enough that *not* mentioning a decommission is evidence
#: it decommissions nothing. One that leaves those blank has not described
#: itself, and its silence proves nothing at all.
DESCRIPTIVE = ("technologies", "integrationPoints", "authMechanism", "hostingEnvironment")

#: The reading field whose "yes" answers the decommission question. Its
#: `looksFor` already asks for "replaces, retires, decommissions or migrates
#: off", so the prompt needs nothing added.
REPLACES = "replacesTechnologyComponent"

#: And the one whose "yes" answers the new-standard question.
NEW_STANDARD = "newApplicationStandard"

#: Names listed in the evidence for one question. A reviewer checking an answer
#: wants the technologies it turned on, not a copy of the stack.
MAX_NAMED = 12


@dataclass
class Screening:
    """The four answers, and why each is what it is."""

    answers: dict[str, str] = dataclass_field(default_factory=dict)
    evidence: list[dict] = dataclass_field(default_factory=list)
    described: bool = False
    undescribed: list[str] = dataclass_field(default_factory=list)
    stack_rows: int = 0
    stack_document_id: str | None = None

    @property
    def verdict(self) -> str:
        """"clear" when all four are no — what the gate would make of them on
        their own, before the cost is weighed. For the log line."""
        return "clear" if all(self.answers.get(q) == NO for q in QUESTIONS) else "flagged"


def unanswered(note: str) -> Screening:
    """Every question unknown, for a screening that could not be made.

    Not an error state. This is a complete, honest answer — nobody established
    anything — and it is the answer that runs the assessment.
    """
    return Screening(
        answers={question: UNKNOWN for question in QUESTIONS},
        evidence=[
            {
                "question": question,
                "answer": UNKNOWN,
                "source": "none",
                "text": note,
                "technologies": [],
            }
            for question in QUESTIONS
        ],
        described=False,
        undescribed=list(DESCRIPTIVE),
    )


def _proposal(proposals: list[dict], field: str) -> dict | None:
    """The reading's answer for one field, if it made one.

    A field it could not answer is absent rather than present-and-empty — see
    `intake_reading.proposals` — so presence is the whole test.
    """
    for proposal in proposals:
        if isinstance(proposal, dict) and proposal.get("field") == field:
            return proposal
    return None


def _named(proposals: list[dict]) -> list[str]:
    """The technologies the reading found the design naming, de-duplicated."""
    proposal = _proposal(proposals, "technologies")
    raw = proposal.get("value") if proposal else None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        name = " ".join(str(item or "").split())
        key = name.lower()
        if name and key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _cite(proposal: dict) -> dict:
    """A reading's proposal as evidence: its quote and where it came from."""
    return {
        "documentId": proposal.get("documentId"),
        "documentTitle": proposal.get("documentTitle"),
        "section": proposal.get("section"),
        "page": proposal.get("page"),
        "quote": proposal.get("quote"),
    }


def decide(
    rows: stack.Stack,
    text: str,
    proposals: list[dict],
    stack_document_id: str | None = None,
) -> Screening:
    """The four answers, from the stack and the reading. No database, no model.

    Pure, so the rules can be tested without a request, a queue or a key — and
    because this decides whether a piece of work escapes review, which is a
    thing that has to be reproducible from its inputs.
    """
    named = _named(proposals)
    undescribed = [field for field in DESCRIPTIVE if _proposal(proposals, field) is None]
    described = not undescribed

    # Every technology the reading found, resolved against the stack.
    #
    # `stack.names_in` cannot do this job. It searches *stack names in the
    # design*, so a design that writes "EKS" never matches a row called "Amazon
    # Elastic Kubernetes Service" however that row is graded — and answering
    # "no" on a scan that cannot see the technology would be the exact false
    # "no" this module exists to avoid. `stack.resolve` goes the other way,
    # name by name, generously.
    resolved: list[tuple[str, stack.Row | None]] = [
        (name, stack.resolve(rows, name)) for name in named
    ] if rows else []
    strangers = [name for name, row in resolved if row is None]
    held = [(name, row) for name, row in resolved if row is not None and not row.approved_for_new_work]

    # The deterministic scan, which catches what the reading missed — and says
    # when the reading missed something.
    hits = stack.names_in(rows, text) if rows else []
    matched = {row.name for _, row in resolved if row is not None}
    #: Stack technologies the design names and the reading did not list. Each
    #: one is proof that `named` is not the whole list, which is enough to stop
    #: a "no" resting on it.
    overlooked = [hit for hit in hits if hit.row.name not in matched]
    scanned_held = [hit for hit in hits if not hit.row.approved_for_new_work]

    #: Whether the reading's technology list can be trusted as complete. Every
    #: stack-backed "no" below needs this: the question is always some form of
    #: "is there anything here the organisation has not approved", and that can
    #: only be answered by somebody who saw everything.
    inventory = bool(rows) and bool(named) and described and not overlooked

    out = Screening(
        described=described,
        undescribed=undescribed,
        stack_rows=len(rows.rows),
        stack_document_id=stack_document_id,
    )

    def answer(
        question: str,
        value: str,
        source: str,
        text_: str,
        technologies: list[str] | None = None,
        cite: dict | None = None,
    ) -> None:
        entry = {
            "question": question,
            "answer": value,
            "source": source,
            "text": text_,
            "technologies": (technologies or [])[:MAX_NAMED],
        }
        if cite:
            entry.update(cite)
        out.answers[question] = value
        out.evidence.append(entry)

    no_stack = (
        "No technology stack has been uploaded, so there is no register to check "
        "the design's technologies against."
    )

    # --- A new application or technology is introduced ---------------------
    #
    # The strongest of the four, and the only one where a "no" cites rows
    # rather than an absence of words.
    if not rows:
        answer("newTechnology", UNKNOWN, "none", no_stack)
    elif strangers or held or scanned_held:
        names = strangers + [name for name, _ in held] + [hit.row.name for hit in scanned_held]
        parts = []
        if strangers:
            parts.append(
                "the design names "
                + ", ".join(strangers[:MAX_NAMED])
                + ", which the technology stack does not record at all"
            )
        for name, row in held[:MAX_NAMED]:
            parts.append(f"the stack records {name} as {row.status.title()}")
        for hit in scanned_held[:MAX_NAMED]:
            if hit.row.name not in {name for name, _ in held}:
                parts.append(f"the stack records {hit.row.name} as {hit.row.status.title()}")
        answer(
            "newTechnology",
            YES,
            "stack",
            "Only Adopt is approved for new work, and " + "; ".join(parts) + ".",
            names,
        )
    elif inventory:
        answer(
            "newTechnology",
            NO,
            "stack",
            "Every technology the design names — "
            + ", ".join(named[:MAX_NAMED])
            + " — is recorded Adopt in the organisation's technology stack.",
            named,
        )
    else:
        answer("newTechnology", UNKNOWN, "none", _why_not_sure(named, described, overlooked))

    # --- A new software licence is required --------------------------------
    #
    # The same lookup, read the other way: a product the organisation already
    # runs is a product it already licenses. EA-008 puts it plainly — "a
    # product not in the Technology Stack needs approval".
    #
    # The honest limit is that the stack has no licence column, so this is an
    # inference from approval rather than a lookup of the licence itself. A
    # technology in the stack but not Adopt is therefore not a "no": the
    # organisation has some relationship with it, and whether that relationship
    # is a production licence is not written down anywhere this can read.
    if not rows:
        answer("newLicence", UNKNOWN, "none", no_stack)
    elif strangers:
        answer(
            "newLicence",
            YES,
            "stack",
            "The design names "
            + ", ".join(strangers[:MAX_NAMED])
            + ", which the organisation's technology stack does not record, so it is not "
            "already a product the organisation runs.",
            strangers,
        )
    elif held:
        answer(
            "newLicence",
            UNKNOWN,
            "stack",
            "The stack records "
            + ", ".join(f"{name} as {row.status.title()}" for name, row in held[:MAX_NAMED])
            + ". The stack records a position, not a licence, so whether one is already "
            "held for a technology that is not Adopt cannot be read from it.",
            [name for name, _ in held],
        )
    elif inventory:
        answer(
            "newLicence",
            NO,
            "stack",
            "Every technology the design names is recorded Adopt, so the organisation "
            "already runs — and therefore already licenses — all of them.",
            named,
        )
    else:
        answer("newLicence", UNKNOWN, "none", _why_not_sure(named, described, overlooked))

    # --- A new standard is introduced --------------------------------------
    #
    # The customer's own wording, and the reason they gave for it: "there could
    # be an emerging pattern which developer or architect wants to introduce".
    # That has two halves, and only one of them is a lookup.
    #
    # A technology the stack has never recorded is a position the organisation
    # has not taken — deterministic, and the same fact that answers the first
    # question. The other half is a design that proposes a *pattern* using
    # technologies that are all approved: event sourcing on an Adopt broker is
    # new architecture and an old stack. No register can see that, so it is
    # read from the design, and only ever as a "yes".
    proposed = _proposal(proposals, NEW_STANDARD)
    if strangers:
        answer(
            "newStandard",
            YES,
            "stack",
            "The technology stack records no position on "
            + ", ".join(strangers[:MAX_NAMED])
            + ", so adopting it would be a position the organisation has not taken.",
            strangers,
        )
    elif proposed is not None:
        answer(
            "newStandard",
            YES,
            "reading",
            "The design states that it introduces a pattern the organisation does not "
            "already have a standard for.",
            [],
            _cite(proposed),
        )
    elif inventory:
        answer(
            "newStandard",
            NO,
            "stack",
            "Every technology the design names is already in the technology stack, and "
            "the design describes itself fully without proposing a pattern the "
            "organisation does not have.",
            named,
        )
    elif not rows:
        answer("newStandard", UNKNOWN, "none", no_stack)
    else:
        answer("newStandard", UNKNOWN, "none", _why_not_sure(named, described, overlooked))

    # --- An application is decommissioned or replaced ----------------------
    #
    # The one question no register can help with. What the organisation runs
    # today is in the stack; what this change switches off is only in the
    # design, and only if the author wrote it down.
    #
    # So a "yes" is a checked quote, and a "no" is documented silence and
    # nothing else — the weakest answer this module gives, and the one most
    # worth measuring against real submissions.
    replaces = _proposal(proposals, REPLACES)
    if replaces is not None:
        named_detail = str(replaces.get("value") or "").strip()
        answer(
            "decommission",
            YES,
            "reading",
            "The design states that it replaces, retires or migrates off "
            + (named_detail or "an existing component")
            + ".",
            [named_detail] if named_detail else [],
            _cite(replaces),
        )
    elif described:
        answer(
            "decommission",
            NO,
            "silence",
            "The designs state what they are built on, what they integrate with, how "
            "they authenticate and where they run, and none of them mentions retiring, "
            "replacing or migrating off anything.",
        )
    else:
        answer(
            "decommission",
            UNKNOWN,
            "none",
            "The designs do not describe themselves fully — "
            + ", ".join(undescribed)
            + " "
            + ("is" if len(undescribed) == 1 else "are")
            + " unstated — so their silence about a decommission is not evidence of one "
            "not happening.",
        )

    # Written in the catalogue's order rather than the order they were decided,
    # so a stored row reads the way the questions are asked.
    order = {question: index for index, question in enumerate(QUESTIONS)}
    out.evidence.sort(key=lambda entry: order.get(entry["question"], len(QUESTIONS)))
    return out


def _why_not_sure(named: list[str], described: bool, overlooked: list) -> str:
    """Why a stack-backed question could not be answered "no".

    Said in the record rather than left as a bare "unknown", because each of
    these is a different thing to fix: a reading that found nothing is a
    parsing problem, an undescribed design is a sentence for the requestor,
    and an overlooked technology is this module's own matching to look at.
    """
    if not named:
        return (
            "The designs were not read for the technologies they name, so there was "
            "nothing to check against the technology stack."
        )
    if not described:
        return (
            "The designs do not describe themselves fully, so the list of technologies "
            "read from them cannot be taken as complete."
        )
    if overlooked:
        shown = ", ".join(hit.row.name for hit in overlooked[:MAX_NAMED])
        return (
            "The designs name technologies the reading did not list — "
            + shown
            + " — so the list cannot be taken as complete."
        )
    return "The designs do not settle it."


def _stack_document(conn, organisation_id: str) -> str | None:
    """The document the current stack was read from.

    The same "newest ready document wins" rule `stack.load` applies, asked
    separately rather than returned from it: `load` exists to serve the judge
    and has no reason to carry a document id around. Recorded here so a
    screening can say afterwards which register it was made against.
    """
    row = db.one(
        conn,
        """
        SELECT d."id"
          FROM "document" d
         WHERE d."organisationId" = %s
           AND d."role" = 'technology'
           AND d."status" = 'ready'
         ORDER BY d."createdAt" DESC
         LIMIT 1
        """,
        (organisation_id,),
    )
    return row["id"] if row else None


def _designs_of(conn, request: dict) -> list[dict]:
    """`request_intake._designs_of`, named here so the import reads as a borrowing.

    The same designs the reading was made from, by the same rule — the
    request's own rendered answers excluded, because reading them would screen
    the request against itself. Borrowed through the function rather than at
    module scope because it is a private name in another module; the same
    convention `request_intake._checked_quote` follows.
    """
    from .request_intake import _designs_of as borrowed

    return borrowed(conn, request)


def record(request_id: str) -> dict:
    """Screen this request's designs and store the four answers.

    Runs after the intake reading, in the same job, and never raises for an
    ordinary shortfall. A request with no designs, no stack or no reading is
    not an error: it is a request nothing could be established about, which is
    recorded as four `unknown`s and runs the assessment.
    """
    with db.connection() as conn:
        request = db.one(
            conn,
            'SELECT "id", "organisationId", "projectId", "documentId" '
            'FROM "architecture_request" WHERE "id" = %s',
            (request_id,),
        )
        if request is None:
            # The requestor discarded it. Nothing to write and nothing wrong.
            return {"state": "gone"}

        organisation = request["organisationId"]
        designs = _designs_of(conn, request)
        document_ids = [row["id"] for row in designs]

        reading = db.one(
            conn,
            'SELECT "state", "proposals" FROM "intake_reading" WHERE "requestId" = %s',
            (request_id,),
        )
        raw = reading["proposals"] if reading else None
        proposals = [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []

        if not document_ids:
            result = unanswered(
                "No design has been attached and finished processing, so there was "
                "nothing to screen."
            )
            stack_document_id = None
        else:
            rows = stack.load(conn, organisation)
            text = stack.design_text(conn, document_ids)
            stack_document_id = _stack_document(conn, organisation) if rows else None
            result = decide(rows, text, proposals, stack_document_id)

        db.execute(
            conn,
            """
            INSERT INTO "request_screening"
                ("id", "organisationId", "requestId", "state", "answers", "evidence",
                 "described", "undescribed", "stackDocumentId", "stackRowCount",
                 "readDocumentIds", "error", "createdAt", "updatedAt")
            VALUES (%(id)s, %(org)s, %(request)s, 'ready', %(answers)s, %(evidence)s,
                    %(described)s, %(undescribed)s, %(stackDoc)s, %(stackRows)s,
                    %(documents)s, NULL, now(), now())
            ON CONFLICT ("requestId") DO UPDATE
               SET "state"           = 'ready',
                   "answers"         = EXCLUDED."answers",
                   "evidence"        = EXCLUDED."evidence",
                   "described"       = EXCLUDED."described",
                   "undescribed"     = EXCLUDED."undescribed",
                   "stackDocumentId" = EXCLUDED."stackDocumentId",
                   "stackRowCount"   = EXCLUDED."stackRowCount",
                   "readDocumentIds" = EXCLUDED."readDocumentIds",
                   "error"           = NULL,
                   "updatedAt"       = now()
            """,
            {
                "id": db.new_id(),
                "org": organisation,
                "request": request_id,
                "answers": Jsonb(result.answers),
                "evidence": Jsonb(result.evidence),
                "described": result.described,
                "undescribed": result.undescribed,
                "stackDoc": result.stack_document_id,
                "stackRows": result.stack_rows,
                "documents": document_ids,
            },
        )

    logs.info(
        log,
        "request screened against the technology stack",
        requestId=request_id,
        designs=len(document_ids),
        stackRows=result.stack_rows,
        described=result.described,
        undescribed=result.undescribed or None,
        verdict=result.verdict,
        **{f"q_{question}": result.answers.get(question) for question in QUESTIONS},
    )
    return {"state": "ready", "answers": dict(result.answers), "verdict": result.verdict}


def fail(request_id: str, organisation_id: str, reason: str) -> None:
    """Record a screening that could not be made.

    Still four `unknown`s, not an empty row: the gate reads answers, and a row
    that answered nothing has to say so in the vocabulary the gate understands
    rather than leaving it to infer anything from a missing key.
    """
    result = unanswered(reason)
    with db.connection() as conn:
        db.execute(
            conn,
            """
            INSERT INTO "request_screening"
                ("id", "organisationId", "requestId", "state", "answers", "evidence",
                 "described", "undescribed", "error", "createdAt", "updatedAt")
            VALUES (%(id)s, %(org)s, %(request)s, 'failed', %(answers)s, %(evidence)s,
                    false, %(undescribed)s, %(error)s, now(), now())
            ON CONFLICT ("requestId") DO UPDATE
               SET "state"       = 'failed',
                   "answers"     = EXCLUDED."answers",
                   "evidence"    = EXCLUDED."evidence",
                   "described"   = false,
                   "undescribed" = EXCLUDED."undescribed",
                   "error"       = EXCLUDED."error",
                   "updatedAt"   = now()
            """,
            {
                "id": db.new_id(),
                "org": organisation_id,
                "request": request_id,
                "answers": Jsonb(result.answers),
                "evidence": Jsonb(result.evidence),
                "undescribed": result.undescribed,
                "error": reason[:1000],
            },
        )
