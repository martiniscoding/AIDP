"""The library proposal keeps what one read saw, and the coverage report does not.

Two runs share `coverage.agree` and want opposite things from it.

**Reporting what an existing library misses** asks "is this section really
ungoverned?" — a question with a wrong answer. A clause may govern the section
and the read may have missed it, so the vote is the guard: a gap two of three
reads found is a gap, and one that turned up once is a read reaching.

**Proposing a library outright** asks nothing of the kind. The prompt tells the
model the organisation governs nothing at all, so every section is ungoverned by
construction and the vote has no wrong answer to protect against. What it
removed there was a read's attention, and it removed most of it: four sections
of twenty-two survived a design whose solution, deployment, runtime and
non-functional sections all describe the system plainly, and Solution
Architecture — the client's second-largest register — came back with no standard
at all.

What survives the lowered bar is not unchecked. Every gap still had to name a
real section and quote it word for word inside that section before it reached
`agree`, and in the run that prompted this change those checks refused nothing:
`unverified`, `outsideSection`, `unknownSection`, `vague` and `generic` were all
zero. The vote was not the thing keeping the answer honest.

What this holds in place:

  · the coverage path's vote is untouched — the default bar is still `needed`,
    and a one-read gap still loses;
  · the proposal path keeps a one-read gap, because there is nothing to vote on;
  · a suggestion still dies with the gaps it rests on, under either bar, so a
    standard can never point at a section the design did not bear out;
  · a gap's stored `reads` is how many reads really saw it, never the bar it
    had to clear — a reader has to be able to tell a 1-of-3 from a 3-of-3.

No database, no model, no document: every read here is built by hand.

    docker run --rm -v "$PWD":/w -w /w -e STAGE=analyse \\
      -e DATABASE_URL=postgresql://nobody@127.0.0.1:1/none \\
      --entrypoint python aidp-worker-test tests/test_library_proposal.py
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from aidp import coverage  # noqa: E402

passed = 0
failed = 0


def ok(name: str, condition: bool, extra: object = "") -> None:
    global passed, failed
    if condition:
        passed += 1
        print(f"  ok   {name}")
    else:
        failed += 1
        print(f"  FAIL {name}", extra)


def gap(section: int, quote: str = "the design says this") -> dict:
    return {"section": section, "quote": quote, "what": "the design does a thing here"}


def suggestion(title: str, sections: list[int], discipline: str = "Security") -> dict:
    return {
        "title": title,
        "discipline": discipline,
        "covers": "All systems must do the thing the design does not do.",
        "why": "the design shows the thing being done inconsistently",
        "sections": sections,
    }


def read(gaps: list[dict], suggestions: list[dict]) -> coverage.Checked:
    out = coverage.Checked()
    out.gaps = gaps
    out.suggestions = suggestions
    return out


def sections_of(checked: coverage.Checked) -> set[int]:
    return {entry["section"] for entry in checked.gaps}


def titles_of(checked: coverage.Checked) -> set[str]:
    return {entry["title"] for entry in checked.suggestions}


# One section every read saw, one that two saw, one that only the first did.
THREE = [
    read([gap(12), gap(13), gap(9)], [suggestion("Everywhere", [12]), suggestion("Lonely", [9])]),
    read([gap(12), gap(13)], [suggestion("Everywhere", [12])]),
    read([gap(12)], [suggestion("Everywhere", [12])]),
]

# ---------------------------------------------------------------------------
print("\nThe coverage report still votes")

voted = coverage.agree(THREE, 2)
ok("a section every read saw is kept", 12 in sections_of(voted))
ok("a section two of three saw is kept", 13 in sections_of(voted))
ok("a section only one read saw is dropped", 9 not in sections_of(voted))
ok(
    "and the standard resting only on it goes with it",
    "Lonely" not in titles_of(voted),
    titles_of(voted),
)

# ---------------------------------------------------------------------------
print("\nThe library proposal keeps what one read saw")

union = coverage.agree(THREE, 2, titles_needed=1, gaps_needed=1)
ok("the section only one read saw is kept", 9 in sections_of(union))
ok("so is everything the vote already kept", {12, 13} <= sections_of(union))
ok(
    "and the standard resting on it survives",
    "Lonely" in titles_of(union),
    titles_of(union),
)
ok(
    "which is strictly more than the vote returned",
    sections_of(voted) < sections_of(union),
    (sections_of(voted), sections_of(union)),
)

# ---------------------------------------------------------------------------
print("\nA lowered bar is not an unchecked one")

# A standard pointing only at a section no read ever raised as a gap. Nothing
# in the design bears it out, and `gaps_needed=1` must not rescue it.
invented = [read([gap(12)], [suggestion("Invented", [77]), suggestion("Real", [12])])]
checked = coverage.agree(invented, 1, titles_needed=1, gaps_needed=1)
ok("a standard pointing at no raised gap is dropped", "Invented" not in titles_of(checked))
ok("while one pointing at a raised gap is kept", "Real" in titles_of(checked))
ok("and no gap is invented either", sections_of(checked) == {12}, sections_of(checked))

# ---------------------------------------------------------------------------
print("\nA gap says how many reads really saw it, not the bar it cleared")

by_section = {entry["section"]: entry["reads"] for entry in union.gaps}
ok("three reads saw section 12", by_section.get(12) == 3, by_section)
ok("two saw section 13", by_section.get(13) == 2, by_section)
ok("one saw section 9", by_section.get(9) == 1, by_section)
ok(
    "and a one-read gap is not dressed up as agreement",
    by_section.get(9) != by_section.get(12),
)

# ---------------------------------------------------------------------------
print("\nOne standard written twice is one standard")


def named(title: str, covers: str = "All systems must do the thing.", discipline: str = "Infrastructure") -> dict:
    return {
        "title": title,
        "discipline": discipline,
        "covers": covers,
        "why": "the design shows it",
        "sections": [17],
    }


def propose(*suggestions: dict) -> coverage.Checked:
    return coverage.agree(
        [read([gap(17)], list(suggestions))], 1, titles_needed=1, gaps_needed=1
    )


# The pair that prompted this: one trailing noun apart.
pair = propose(
    named("Infrastructure Configuration and Resilience"),
    named("Infrastructure Configuration and Resilience Standards"),
)
ok("a trailing \"Standards\" does not make a second standard", len(pair.suggestions) == 1, titles_of(pair))
ok("and the merged one counts both reads", pair.suggestions[0]["reads"] == 2)

# Containment, from two words up.
folded = propose(
    named("Identity and Access Management Controls", discipline="Security"),
    named("Security Controls for Identity, Access, and Encryption", discipline="Security"),
)
ok("a title contained by another folds into it", len(folded.suggestions) == 1, titles_of(folded))

# Half the words in common.
rewritten = propose(
    named("Service Architecture and Deployment Patterns", discipline="Solution Architecture"),
    named("Service Design and Deployment Standards", discipline="Solution Architecture"),
)
ok("so does the same standard reworded", len(rewritten.suggestions) == 1, titles_of(rewritten))

# ---------------------------------------------------------------------------
print("\nTwo standards over one section stay two")

both = propose(
    named("Infrastructure Resilience and Backup Management"),
    named("Infrastructure Provisioning and Operational Management"),
)
ok(
    "resilience and provisioning are not one rule",
    len(both.suggestions) == 2,
    titles_of(both),
)
apart = propose(
    named("Encryption and Key Management", discipline="Security"),
    named("Network Segmentation and Perimeter Controls", discipline="Security"),
)
ok("nor are encryption and network segmentation", len(apart.suggestions) == 2, titles_of(apart))

thin = propose(named("Data", discipline="Data"), named("Data Retention and Disposal", discipline="Data"))
ok(
    "and a one-word title does not swallow a real one",
    len(thin.suggestions) == 2,
    titles_of(thin),
)

crossed = propose(
    named("Access Control", discipline="Security"),
    named("Access Control", discipline="Data"),
)
ok(
    "one title in two disciplines is two standards",
    len(crossed.suggestions) == 2,
    titles_of(crossed),
)

# ---------------------------------------------------------------------------
print("\nThe merged standard keeps the fuller wording")

fuller = propose(
    named("Backup and Recovery", covers="Systems must be backed up."),
    named("Backup and Recovery Standards", covers="Systems must be backed up to a locked vault and restored on a tested schedule with stated RTO and RPO."),
)
ok(
    "the longer statement wins over arrival order",
    "locked vault" in fuller.suggestions[0]["covers"],
    fuller.suggestions[0]["covers"],
)

# ---------------------------------------------------------------------------
print("\nThe coverage report's own merging is untouched")

reported = coverage.agree([read([gap(17)], [
    named("Infrastructure Configuration and Resilience"),
    named("Infrastructure Configuration and Resilience Standards"),
])], 1)
ok(
    "it still keys on the title it always keyed on",
    len(reported.suggestions) == 2,
    titles_of(reported),
)


print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
