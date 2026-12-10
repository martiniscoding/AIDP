"""Whether a request needs a compliance assessment at all.

Four questions, and only "no" closes the gate. So nearly everything below is
about what it takes to earn a "no", and how many ways there are to lose one:

    an empty stack               — nothing to look anything up in
    a reading that found nothing — nothing to look up
    an undescribed design        — a list that cannot be trusted as complete
    a technology the reading missed — proof that it was not complete
    a name the stack grades Hold but the scan cannot see

That last one is the trap this module was written around. `stack.names_in`
searches *stack names in the design*, so a design that writes "EKS" never
matches a row called "Amazon Elastic Kubernetes Service" — and a screening
that answered from the scan alone would say "no new technology" about a design
running something the organisation holds back. `stack.resolve` goes the other
way, name by name, and the test for it is below under its own heading.

Pure: no database, no model, no key. `decide` takes a stack, some text and the
reading's proposals, and that is the whole of its input.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from aidp import screening, stack  # noqa: E402

passed = 0
failed = 0


def ok(label, condition, detail=""):
    global passed, failed
    if condition:
        passed += 1
        print(f"  ok   {label}")
    else:
        failed += 1
        print(f"  FAIL {label}" + (f"\n         {detail}" if detail else ""))


def rows(*pairs):
    return stack.Stack(rows=[stack.Row(name=name, status=status) for name, status in pairs])


def proposals(*, technologies=None, described=True, replaces=None, new_standard=None):
    """A reading, as `intake_reading.proposals` stores one.

    `described` fills the descriptive fields the screening tests for, because
    almost every case below needs them present and only two need them absent.
    """
    out = []
    if technologies is not None:
        out.append({"field": "technologies", "value": list(technologies), "quote": "q"})
    if described:
        for field in ("integrationPoints", "authMechanism", "hostingEnvironment"):
            out.append({"field": field, "value": "stated", "quote": "q"})
    if replaces is not None:
        out.append(
            {
                "field": "replacesTechnologyComponent",
                "value": replaces,
                "quote": "replaces the Kong 2.8 cluster",
                "documentId": "d1",
                "documentTitle": "Design",
                "section": "4.2",
                "page": 7,
            }
        )
    if new_standard is not None:
        out.append(
            {
                "field": "newApplicationStandard",
                "value": new_standard,
                "quote": "we propose a new event-sourcing pattern",
                "documentId": "d1",
                "documentTitle": "Design",
                "section": "5.1",
                "page": 9,
            }
        )
    return out


def answers(result):
    return {question: result.answers.get(question) for question in screening.QUESTIONS}


APPROVED = rows(("PostgreSQL", "adopt"), ("Apache Kafka", "adopt"), ("Terraform", "adopt"))


# --------------------------------------------------------------------------
print("\nThe shape of an answer")

result = screening.decide(APPROVED, "", proposals(technologies=["PostgreSQL"]))
ok(
    "every question is answered",
    set(result.answers) == set(screening.QUESTIONS),
    str(sorted(result.answers)),
)
ok(
    "with one of the three words and nothing else",
    all(value in ("yes", "no", "unknown") for value in result.answers.values()),
    str(result.answers),
)
ok(
    "and every answer carries its evidence",
    sorted(entry["question"] for entry in result.evidence) == sorted(screening.QUESTIONS),
)
ok(
    "each of which says where it came from",
    all(
        entry["source"] in ("stack", "reading", "silence", "none")
        for entry in result.evidence
    ),
)
ok(
    "and says something a person can read",
    all(len(entry["text"]) > 20 for entry in result.evidence),
)


# --------------------------------------------------------------------------
print("\nA 'no' has to be earned")

clean = screening.decide(
    APPROVED,
    "The service is built on PostgreSQL and Apache Kafka, deployed with Terraform.",
    proposals(technologies=["PostgreSQL", "Apache Kafka", "Terraform"]),
)
ok(
    "every technology Adopt, design fully described: all four no",
    answers(clean) == {
        "newTechnology": "no",
        "decommission": "no",
        "newStandard": "no",
        "newLicence": "no",
    },
    str(answers(clean)),
)
ok(
    "and the stack-backed answers cite the rows that earned them",
    all(
        entry["technologies"]
        for entry in clean.evidence
        if entry["question"] in ("newTechnology", "newLicence")
    ),
)

no_stack = screening.decide(
    stack.Stack(rows=[]),
    "Built on PostgreSQL.",
    proposals(technologies=["PostgreSQL"]),
)
ok(
    "no stack uploaded: no stack-backed question may answer no",
    all(no_stack.answers[q] != "no" for q in ("newTechnology", "newStandard", "newLicence")),
    str(answers(no_stack)),
)
ok(
    "but the design's own silence still answers the decommission question",
    no_stack.answers["decommission"] == "no",
)

nothing_read = screening.decide(APPROVED, "Built on PostgreSQL.", proposals())
ok(
    "reading found no technologies: no stack-backed no",
    all(
        nothing_read.answers[q] != "no"
        for q in ("newTechnology", "newStandard", "newLicence")
    ),
    str(answers(nothing_read)),
)

undescribed = screening.decide(
    APPROVED,
    "Built on PostgreSQL.",
    proposals(technologies=["PostgreSQL"], described=False),
)
ok(
    "design did not describe itself: nothing answers no",
    all(value != "no" for value in undescribed.answers.values()),
    str(answers(undescribed)),
)
ok(
    "and the record names the fields it was missing",
    set(undescribed.undescribed) == {"integrationPoints", "authMechanism", "hostingEnvironment"},
    str(undescribed.undescribed),
)
ok("and says the design was not described", undescribed.described is False)


# --------------------------------------------------------------------------
print("\nA technology the reading overlooked costs the 'no'")

overlooked = screening.decide(
    APPROVED,
    "The service is built on PostgreSQL, and events flow through Apache Kafka.",
    proposals(technologies=["PostgreSQL"]),
)
ok(
    "the scan sees Kafka, the reading did not list it: not a no",
    overlooked.answers["newTechnology"] == "unknown",
    str(answers(overlooked)),
)
ok(
    "and the record says which technology it was",
    any(
        "Kafka" in entry["text"]
        for entry in overlooked.evidence
        if entry["question"] == "newTechnology"
    ),
    str([e["text"] for e in overlooked.evidence if e["question"] == "newTechnology"]),
)


# --------------------------------------------------------------------------
print("\nThe trap: a held technology the scan cannot see")

HELD = rows(
    ("PostgreSQL", "adopt"),
    ("Amazon Elastic Kubernetes Service", "hold"),
)
ok(
    "the deterministic scan does not find EKS in a design that only writes 'EKS'",
    not any(
        hit.row.name == "Amazon Elastic Kubernetes Service"
        for hit in stack.names_in(HELD, "Workloads run on EKS in two regions.")
    ),
)
ok(
    "but resolve does, by its initials",
    (stack.resolve(HELD, "EKS") or stack.Row(name="", status="")).name
    == "Amazon Elastic Kubernetes Service",
    str(stack.resolve(HELD, "EKS")),
)
trap = screening.decide(
    HELD,
    "Workloads run on EKS in two regions, with PostgreSQL behind them.",
    proposals(technologies=["EKS", "PostgreSQL"]),
)
ok(
    "so the screening answers yes, not no",
    trap.answers["newTechnology"] == "yes",
    str(answers(trap)),
)
ok(
    "and says the stack holds it back",
    any(
        "Hold" in entry["text"]
        for entry in trap.evidence
        if entry["question"] == "newTechnology"
    ),
)
ok(
    "a technology in the stack is not a new licence, whatever its position",
    trap.answers["newLicence"] == "unknown",
    str(trap.answers["newLicence"]),
)
ok(
    "nor is it a new standard — the organisation has taken a position on it",
    trap.answers["newStandard"] != "yes",
    str(trap.answers["newStandard"]),
)


# --------------------------------------------------------------------------
print("\nA technology the stack has never heard of")

stranger = screening.decide(
    APPROVED,
    "Integration is handled by Mirth Connect, with PostgreSQL behind it.",
    proposals(technologies=["Mirth Connect", "PostgreSQL"]),
)
ok(
    "it is a new technology",
    stranger.answers["newTechnology"] == "yes",
    str(answers(stranger)),
)
ok("it needs a licence", stranger.answers["newLicence"] == "yes")
ok("and it is a new standard — no position has been taken", stranger.answers["newStandard"] == "yes")
ok(
    "all three name it",
    all(
        "Mirth Connect" in entry["text"]
        for entry in stranger.evidence
        if entry["question"] in ("newTechnology", "newLicence", "newStandard")
    ),
)


# --------------------------------------------------------------------------
print("\nThe two questions only the design can answer")

retires = screening.decide(
    APPROVED,
    "Built on PostgreSQL.",
    proposals(technologies=["PostgreSQL"], replaces="Kong 2.8"),
)
ok("a stated replacement is a yes", retires.answers["decommission"] == "yes")
ok(
    "quoted from the design it was read in",
    any(
        entry.get("quote") and entry.get("section") == "4.2"
        for entry in retires.evidence
        if entry["question"] == "decommission"
    ),
    str([e for e in retires.evidence if e["question"] == "decommission"]),
)

pattern = screening.decide(
    APPROVED,
    "Built on PostgreSQL and Apache Kafka.",
    proposals(
        technologies=["PostgreSQL", "Apache Kafka"],
        new_standard="event sourcing",
    ),
)
ok(
    "a new pattern on approved technology is a new standard",
    pattern.answers["newStandard"] == "yes",
    str(answers(pattern)),
)
ok(
    "which the stack could never have told us",
    pattern.answers["newTechnology"] == "no",
    "this is the case that justifies asking the question twice",
)
ok(
    "and it is quoted",
    any(
        entry.get("quote")
        for entry in pattern.evidence
        if entry["question"] == "newStandard"
    ),
)


# --------------------------------------------------------------------------
print("\nA screening that could not be made")

none = screening.unanswered("nothing to screen")
ok(
    "answers every question unknown",
    all(none.answers[question] == "unknown" for question in screening.QUESTIONS),
    str(none.answers),
)
ok("and never claims the design was described", none.described is False)
ok(
    "and still carries a reason for each",
    all(entry["text"] == "nothing to screen" for entry in none.evidence),
)


# --------------------------------------------------------------------------
print("\nThe rule that holds all of it up")

#: Every way a screening can be made, for the one property that matters: no
#: path writes "no" without either a register lookup or a described design.
for label, made in (
    ("empty stack", screening.decide(stack.Stack(rows=[]), "", proposals(technologies=["X"]))),
    ("no reading at all", screening.decide(APPROVED, "PostgreSQL", [])),
    ("undescribed", undescribed),
    ("overlooked", overlooked),
    ("stranger", stranger),
    ("held", trap),
    ("clean", clean),
):
    for entry in made.evidence:
        if entry["answer"] != "no":
            continue
        ok(
            f"{label}: the {entry['question']} 'no' names its source",
            entry["source"] in ("stack", "silence"),
            entry["source"],
        )

ok(
    "and the question list matches the one the gate reads",
    screening.QUESTIONS == ("newTechnology", "decommission", "newStandard", "newLicence"),
    "src/lib/significance/gate.ts names these; verify-screening.mts checks the pair",
)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
