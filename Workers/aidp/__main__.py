"""Worker entrypoint. One image, `STAGE` picks the loop.

    STAGE=parse aidp-worker
    STAGE=chunk aidp-worker
    STAGE=embed aidp-worker
    STAGE=analyse aidp-worker
    STAGE=mail aidp-worker

Five containers from one build, scaled independently: embed and analyse workers
are I/O-bound on provider calls and want concurrency, parse workers want memory.

`mail` is the odd one and takes its own path out of `main` below. It drains the
`notification` outbox rather than the `job` queue — a different table, with no
document, no organisation credentials and no next stage — so none of the
bookkeeping the job loop does applies to it. See aidp/stages/mail.py.

The loop is deliberately dull. Claim, run, commit, repeat, with adaptive backoff
so an idle stage costs a handful of indexed lookups a minute. Every handler
receives a `heartbeat` callable and is expected to use it — a long parse with
vision calls will outrun the lease otherwise and get reaped mid-work.
"""

from __future__ import annotations

import signal
import sys
import threading
import time

from . import cache, credentials, db, logs, progress, queue, usage
from .ai import llm
from .config import get_config
from .stages import analyse as analyse_stage
from .stages import chunk as chunk_stage
from .stages import embed as embed_stage
from .stages import mail as mail_stage
from .stages import parse as parse_stage

log = logs.get("aidp.worker")

HANDLERS = {
    "parse": parse_stage.handle,
    "chunk": chunk_stage.handle,
    "embed": embed_stage.handle,
    "analyse": analyse_stage.handle,
}

_shutdown = threading.Event()


def _on_signal(signum, _frame) -> None:
    # Finish the job in hand, then stop. A hard kill is safe too — the lease
    # expires and the reaper requeues — but this avoids the wait.
    logs.info(log, "shutdown requested, finishing current job", signal=signum)
    _shutdown.set()


class _Backoff:
    def __init__(self, low: float, high: float) -> None:
        self.low = low
        self.high = high
        self.current = low

    def reset(self) -> None:
        self.current = self.low

    def wait(self) -> None:
        _shutdown.wait(self.current)
        self.current = min(self.current * 1.6, self.high)


def _reaper(interval: float = 60.0) -> None:
    """Requeues work abandoned by workers that died holding a lease."""
    while not _shutdown.wait(interval):
        try:
            queue.reap()
        except Exception as exc:  # noqa: BLE001 — a failed sweep must not kill the worker
            logs.error(log, "reaper sweep failed", error=str(exc)[:300])


# How often expired suggestions are deleted. The limit is counted in days, so an
# hour late costs nothing; doing it every minute beside the reaper would be a
# table scan in every worker for no one's benefit.
EXPIRE_EVERY = 3600.0


def _expire_suggestions(max_age_days: int, interval: float = EXPIRE_EVERY) -> None:
    """Deletes stored suggestions — and stored readings of a design's
    technologies — once they are past reuse. See `cache.sweep`.

    Once at start, then every `interval`: a worker that restarts more often than
    hourly would otherwise never get round to it.
    """
    while True:
        try:
            deleted = sum(
                cache.sweep(kind, max_age_days=max_age_days)
                for kind in (cache.ADVICE, cache.LIFECYCLE, cache.INTAKE)
            )
            if deleted:
                logs.info(
                    log, "expired suggestions deleted", count=deleted, maxAgeDays=max_age_days
                )
        except Exception as exc:  # noqa: BLE001 — a failed sweep must not kill the worker
            logs.error(log, "suggestion expiry failed", error=str(exc)[:300])
        if _shutdown.wait(interval):
            return


def main() -> int:
    cfg = get_config()
    logs.setup()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    # The outbox has its own loop. No reaper thread either: an expired lease on
    # a notification is reclaimed by the claim query itself, so there is
    # nothing for a sweep to do.
    if cfg.stage == "mail":
        mail_stage.run(cfg, _shutdown)
        return 0

    handler = HANDLERS.get(cfg.stage)
    if handler is None:
        logs.error(log, "no handler for stage", stage=cfg.stage)
        return 2

    threading.Thread(target=_reaper, daemon=True).start()
    # Only the stage that writes suggestions deletes them, so four workers do not
    # run the same delete.
    if cfg.stage == "analyse" and cfg.advice_cache_days > 0:
        threading.Thread(
            target=_expire_suggestions, args=(cfg.advice_cache_days,), daemon=True
        ).start()
    backoff = _Backoff(cfg.poll_min_seconds, cfg.poll_max_seconds)

    logs.info(
        log,
        "worker started",
        stage=cfg.stage,
        workerId=cfg.worker_id,
        leaseSeconds=cfg.lease_seconds,
    )

    while not _shutdown.is_set():
        try:
            job = queue.claim(cfg.stage, cfg.worker_id, cfg.lease_seconds)
        except Exception as exc:  # noqa: BLE001 — Neon naps; back off and retry
            logs.error(log, "claim failed", error=str(exc)[:300])
            backoff.wait()
            continue

        if job is None:
            backoff.wait()
            continue

        backoff.reset()
        logs.bind(correlation_id=job.correlation_id, document_id=job.document_id)

        # Bound once per job so the provider clients can account for what they
        # spend without every AI function taking a bookkeeping argument. See
        # the module docstring in usage.py. Resolving the uploader costs one
        # indexed lookup per job, not one per model call.
        usage.bind(
            usage.for_job(
                job.organisation_id,
                job.stage,
                job.document_id,
                job.payload.get("runId"),
            )
        )
        # What the job is doing, for the page a person is watching. See progress.py.
        progress.bind(job.id, cfg.worker_id, job.attempts)
        started = time.monotonic()

        def heartbeat(job_id: str = job.id) -> None:
            queue.heartbeat(job_id, cfg.worker_id, cfg.lease_seconds)

        try:
            logs.info(log, "job started", jobId=job.id, stage=job.stage, attempt=job.attempts)
            # Which key this job's model calls are made with: the
            # organisation's own if they have brought one, otherwise the
            # environment's. See credentials.py — a container serves every
            # organisation in turn, so this cannot be decided once at startup.
            #
            # Inside the try, deliberately. A lookup that cannot be completed
            # raises, and that must fail *this job* — which the queue then
            # retries with backoff — rather than escape the loop and stop the
            # stage. Cleared first so a failed lookup cannot leave the previous
            # job's organisation bound.
            credentials.bind(None)
            credentials.bind(credentials.for_job(job.organisation_id))
            handler(job, heartbeat)
            logs.info(log, "job done", jobId=job.id, seconds=round(time.monotonic() - started, 2))
        except Exception as exc:  # noqa: BLE001 — one bad document must not stop the stage
            logs.error(log, "job failed", exc=True, jobId=job.id, error=str(exc)[:500])
            reason = f"{type(exc).__name__}: {exc}"
            # An exhausted key is not a bad minute: retrying it four more times
            # with backoff cannot buy credits, and every attempt pushes the real
            # reason further down the log. Fail it where it stands so the run is
            # reported, and whatever it had already judged is kept — the analyse
            # stage skips clauses that have a finding, so adding credits and
            # re-queueing resumes rather than starting again.
            state = queue.fail(job, reason, fatal=isinstance(exc, llm.QuotaExhausted))
            if state == "dead":
                # Surface the dead letter where someone will see it. Without
                # this the queue knows the work is stuck and the UI shows a
                # spinner forever.
                if job.stage == "analyse":
                    run_id = job.payload.get("runId")
                    if run_id and job.payload.get("adviceOnly"):
                        # Fresh suggestions for a finished run. The run and its
                        # findings stand; only the request is reported failed.
                        analyse_stage.mark_advice_failed(run_id)
                    elif run_id:
                        analyse_stage.mark_failed(run_id, reason)
                elif job.document_id is not None:
                    _mark_document_failed(job.document_id, reason)
        finally:
            logs.bind()
            usage.bind(None)
            progress.bind(None)

    db.close()
    logs.info(log, "worker stopped", stage=cfg.stage)
    return 0


def _mark_document_failed(document_id: str, reason: str) -> None:
    """Surface a dead-lettered job on the document itself.

    Without this the queue knows the document is stuck and the UI does not,
    which is exactly the silent failure the ingest_issue table exists to avoid.
    """
    try:
        with db.connection() as conn:
            db.execute(
                conn,
                """
                UPDATE "document"
                   SET "status" = 'failed', "failureReason" = %s, "updatedAt" = now()
                 WHERE "id" = %s
                """,
                (reason[:1000], document_id),
            )
    except Exception as exc:  # noqa: BLE001
        logs.error(log, "could not mark document failed", error=str(exc)[:300])


if __name__ == "__main__":
    sys.exit(main())
