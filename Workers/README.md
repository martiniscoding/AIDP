# AIDP workers

Python workers. One image, five possible roles — `STAGE` picks the loop at
startup.

```
upload → parse → chunk → embed → (assessed documents only) → analyse
```

A `reference` document — a customer's standards — stops after embed. A document
uploaded as `assessed` continues into analyse, which fires every clause in the
framework at it and records a verdict per clause.

The fifth is `mail`, which is not part of that pipeline. It drains the app's
`notification` outbox: a different table, no document, no model calls, and its
own loop. See [Mail](#mail).

## Layout

```
aidp/
  __main__.py     the loop: claim → run → commit → repeat
  config.py       environment, read once at startup
  queue.py        Postgres queue — claim, lease, heartbeat, reap, dead-letter
  db.py           connection pool, id generation, transactions
  storage.py      object storage (local disk, or UploadThing via the app)
  logs.py         structured logs with a correlation id, PII scrubbed
  ai/
    llm.py        figure descriptions, contextual chunk preambles
    embeddings.py provider interface — Gemini, Voyage or OpenAI
  parsing/
    spans.py      lines and font signatures; finds headings by typography
    furniture.py  running headers/footers; lifts the sensitivity classification
    toc.py        table of contents, parsed as ground truth and reconciled
    sections.py   the section tree
    clauses.py    Statement / Rationale / Requirements extraction
    tables.py     header-bound cells; empty cells preserved
    figures.py    embedded rasters and clustered vector drawings
    retrieval.py  hybrid search, scoped to one document
  mailbox.py      claiming and settling rows in the app's `notification` table
  stages/
    parse.py chunk.py embed.py analyse.py
    mail.py       the outbox, not the pipeline
```

## Running

```bash
cp .env.example .env      # DATABASE_URL + GEMINI_API_KEY
docker compose up --build
```

Scale one stage when documents back up — `SKIP LOCKED` means replicas of the
same stage never collide:

```bash
docker compose up --scale embed=3
```

Or run a single worker directly:

```bash
STAGE=parse python -m aidp
```

## Mail

`STAGE=mail` empties the app's notification outbox. It is the only thing that
sends the platform's mail, so it has to be running:

```bash
docker compose up -d mail
```

It needs `RESEND_API_KEY` and `MAIL_FROM` in `.env` and refuses to start without
them — a mail container quietly unable to send looks exactly like one with
nothing to do, and the first sign of it is a customer saying they never heard
anything. For local work with no provider, `MAIL_CONSOLE=on` prints each message
instead of sending it. A container keeps the environment it was created with, so
after changing either value: `docker compose up -d --force-recreate mail`.

**It holds no templates.** A row arrives with its subject, HTML and plaintext
already composed by the app at the moment the news happened, so nothing here
knows what a `report_ready` is and nothing here escapes HTML. A change to the
wording of any message is a change in TypeScript that this stage never sees.
The alternative — six templates and an HTML escaper reimplemented in Python —
would be the same words in two languages, drifting, with the escaping duplicated.

**It refuses addresses that cannot exist.** `nobody@example.test`,
`root@localhost`, anything under the domains RFC 2606 reserves: these are
recorded `skipped` and never handed to the provider. A guaranteed bounce is
charged against the sending domain's reputation, which makes real mail to real
customers likelier to be filtered — so the send that is known in advance to fail
is not attempted.

A failed send is retried with `min(3600, 30 * 2^(attempts-1))` seconds of
backoff and dead-letters at the row's `maxAttempts`, which the app defaults to
8 — a little over an hour of outage. A 4xx other than 429 is dead on the first
attempt: an unverified sending domain does not improve with waiting.

Checks: `python tests/test_mail.py` (no database, no network) and
`python scripts/verify_mailbox.py` (the real table, scoped to a throwaway
organisation).

## Smoke test

Three, none of which need an API key.

```bash
# Parsing, against a synthetic PDF carrying the traps of the real corpus.
docker run --rm -v "$PWD":/w -w /w --entrypoint python aidp-worker:dev \
  scripts/smoke_parse.py

# The queue, against the real database — claim, lease, chain, backoff, DLQ.
docker run --rm -v "$PWD":/w -w /w -e STAGE=parse -e DATABASE_URL="$DIRECT_URL" \
  --entrypoint python aidp-worker:dev scripts/smoke_queue.py

# The analyse stage with the model stubbed — the clause loop, the guards that
# demote unsupported verdicts, and resumability after a crash.
docker run --rm -v "$PWD":/w -w /w -e STAGE=analyse -e DATABASE_URL="$DIRECT_URL" \
  -e GEMINI_API_KEY=stub --entrypoint python aidp-worker:dev scripts/smoke_analyse.py
```

What none of them prove is judgement *quality* — whether "absent" really means
absent. That needs the real documents and real model calls, and it is what the
eval set is for.

## Two things that will bite

**Use Neon's direct connection string, not the pooled one.** Workers hold
interactive transactions for the length of a stage; PgBouncer's transaction mode
breaks the lease semantics the queue depends on. The host without `-pooler` in
it. (The Next.js app is the opposite case and wants the pooled string.)

**`EMBEDDING_DIMS` must match the `vector(N)` column** in the Prisma migration,
currently 1024. A model with a different width needs a migration. The worker
asserts the match on the first batch rather than failing later with a confusing
insert error.

## Model providers

Models read a standard's rules, judge each clause, describe figures, summarise
documents and write the contextual preamble each chunk carries into its
embedding. Embeddings are a separate call.

**OpenRouter is the default and covers all of it with one key**:
`openai/gpt-4.1-mini` for anything a verdict or a rule rests on, and
`openai/text-embedding-3-large` at 1024 dims for vectors. Every request sends
`data_collection: deny` and is pinned to `OPENROUTER_PROVIDERS` (OpenAI and
Azure by default, though `.env` here narrows it to OpenAI alone), so client
documents never reach a host that trains on prompts.

`OPENROUTER_FAST_MODEL` names the model for per-chunk preambles and defaults to
`openai/gpt-4.1-nano`. **Nothing calls it as configured**: `.env` sets
`CONTEXTUAL_PREAMBLES=off`, which disables the only caller, and sets the fast
model to `gpt-4.1-mini` besides. Said here because this paragraph is what
somebody reads to answer "which models does a run actually bill", and the
honest answer today is one judge model and one embedding model.
Gemini (`LLM_PROVIDER=gemini`) and Anthropic (`LLM_PROVIDER=anthropic`, with a
separate embeddings vendor) remain available.

**Changing the embedding model** makes every stored vector invisible to search,
because vectors are only ever compared with vectors from the same model. Run
`python scripts/reembed.py` (a dry run), then `--apply` with the embed worker
running, then `--drop-old` once it has finished. Assessment embeds its own
submission first regardless, so no run judges against an empty search.

Without a key the pipeline still completes: figures are stored but not
described, and chunks embed without a preamble. Both are recorded as ingest
issues rather than passing silently.
