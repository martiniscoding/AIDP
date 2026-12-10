-- What the attached designs say about the four screening questions.
--
-- Step 2 of the brief asks whether a change brings in a new technology, retires
-- an application, proposes a new standard or needs a new licence. Those four
-- answers and the cost decide whether a compliance assessment runs at all.
-- Until now they could only be typed by the requestor, which is the data-entry
-- problem the product exists to remove — and worse, it asks the person whose
-- change it is whether their change needs reviewing.
--
-- This table is the machine's answer, read from the designs and from the
-- organisation's own technology stack.
--
-- It is deliberately NOT a set of columns on "architecture_request". The
-- yes/no columns there mean what a person stated, and the significance check
-- rests on that. This means what a document was read to say. Stored together,
-- nobody could tell afterwards which kind of answer a "no" had been.
CREATE TABLE "request_screening" (
    "id"              TEXT         NOT NULL,
    "organisationId"  TEXT         NOT NULL,
    "requestId"       TEXT         NOT NULL,
    "state"           TEXT         NOT NULL DEFAULT 'screening',

    -- { "newTechnology": "yes"|"no"|"unknown", ... } — the keys are named in
    -- src/lib/significance/gate.ts and nowhere else.
    "answers"         JSONB        NOT NULL DEFAULT '{}',

    -- One entry per answer, carrying the stack row or the design's own words
    -- that produced it. Every "no" has one.
    "evidence"        JSONB        NOT NULL DEFAULT '[]',

    -- Whether the designs described themselves fully enough that their silence
    -- means anything. A "no" read from silence is honest only when they did.
    "described"       BOOLEAN      NOT NULL DEFAULT false,
    "undescribed"     TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],

    -- The register behind the screening. No stack uploaded means every
    -- stack-backed question stays unknown, and this row has to be able to say so.
    "stackDocumentId" TEXT,
    "stackRowCount"   INTEGER      NOT NULL DEFAULT 0,

    "readDocumentIds" TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
    "error"           TEXT,

    "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"       TIMESTAMP(3) NOT NULL,

    CONSTRAINT "request_screening_pkey" PRIMARY KEY ("id")
);

-- One per request, for the reason the reading has one: a second screening
-- describes different designs, so it replaces rather than accumulates.
CREATE UNIQUE INDEX "request_screening_requestId_key"
    ON "request_screening"("requestId");

CREATE INDEX "request_screening_organisationId_state_idx"
    ON "request_screening"("organisationId", "state");

ALTER TABLE "request_screening"
    ADD CONSTRAINT "request_screening_organisationId_fkey"
    FOREIGN KEY ("organisationId") REFERENCES "organisation"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Cascades, as the reading does. A screening is working-out about one request
-- and holds nothing that has to outlive it; what survives is the classification
-- it fed, which is recorded against the request itself.
ALTER TABLE "request_screening"
    ADD CONSTRAINT "request_screening_requestId_fkey"
    FOREIGN KEY ("requestId") REFERENCES "architecture_request"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
