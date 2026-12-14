"""The document study (app.leveling.document_study) reading its windows several at a time, in the background of the job.

A `StudyHandle` runs the whole study in ONE coordinator thread, so the job's own thread is free to carry on. The document is rendered once,
on the job's own thread, as a snapshot before any stage runs (`render_text` just returns that string). The coordinator reads the windows the store has not got with up to `concurrency` worker threads, but takes their outcomes in
WINDOW ORDER, never in completion order: it stores, counts, trips the circuit breaker and merges exactly as the sequential
`study_document` does, so the study is the same whatever the order the model answered in. A 429 means the job's own scoring and authoring
calls share the proxy's rate limit, so the study then lowers its workers by one (never below one). Pressure that has passed is forgiven: after `_RECOVERY_CLEAN_WINDOWS`
consumed windows in a row without a 429 it raises them by one, never above the configured concurrency.

Stopping: the coordinator makes its own child `CancelToken` (app.job_cancel) and runs everything under it, so workers stop at their next
model call. It polls the job's token and the handle's stop flag about once a second and cancels the child when either fires; the child never
cancels the job's token. A stopped run discards the results of windows still in flight (they were never stored) and does not wait for a
model call that is under way: that call ends by itself and gives its lease back.
The coordinator is a daemon thread: a process that is exiting never waits for a study (its keys expire by their TTL).

Thread use, which is what keeps this free of locks:
- only the coordinator calls the StudyRun (`get`, `put`, `cleanup`): a run is single-thread by contract. The caller's thread never cleans up
  either, since a `put` still in flight could re-create a key after it. The one exception: `close(discard=True)` on a coordinator that has
  already ended (joined, so no `put` can be in flight) cleans up from the calling thread;
- workers only call the model, through `LeasedStudyClient` and `read_window`, and each returns an immutable `WindowRead`; they share no
  mutable state (the lease limiter is thread-safe, `merge_findings` is pure);
- the coordinator's own data (results, counts, futures) is touched by no other thread;
- the outcome is handed over through one `Event`. The caller turns its plain `warnings` into the job's IntegrityWarnings; the coordinator
  never touches the job's warning list;
- no log line carries the raw user id or a key.

The user sees the study through the live notice channel (kind `document_study`), sent from the coordinator thread only, a handful per job
(a start, at most three milestones, one finish), each with a `once_key`. Facts are integers and short enums: never document text, a user,
a scope, a key or a model.

Fail open, like the sequential study: a worker that fails unexpectedly is one failed window and the run carries on; only `JobCancelled`
ends the run, and `result` raises only that. Anything else the coordinator hits comes back as an outcome with no study."""

from __future__ import annotations

import contextvars
import logging
import random
import re
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from typing import TYPE_CHECKING

from app.config import settings
from app.survey.orchestrator_llm_client import last_queue_wait_seconds, llm_call_id
from app.job_cancel import (
    CancelToken,
    JobCancelled,
    cancellation_scope,
    current_token,
    raise_if_cancelled,
    submit_in_context,
)
from app.kb.profile import windows_of
from app.leveling.document_study import (
    STUDY_WINDOW_CHARS,
    STUDY_WINDOW_OVERLAP,
    DocumentStudy,
    DocumentStudyClient,
    StudyReadStats,
    WindowFindings,
    WindowRead,
    _cancellable_sleep,
    merge_findings,
    read_window,
)
from app.leveling.live_context import notice

if TYPE_CHECKING:
    from app.leveling.llm_lease_limiter import LeaseLimiter
    from app.leveling.study_store import StudyRun, StudyStore

logger = logging.getLogger(__name__)

_POLL_SECONDS = 1.0  # how often the coordinator looks at the stop flag, the job's token and the deadline while waiting for a window
_RESULT_GRACE_SECONDS = (
    5.0  # how long `result` waits for the coordinator to wind down after a timeout
)
# What a run that ended early removes: the keys it wrote, unless something asked to keep them.
_DISCARDING = ("stopped", "cancelled", "error")
_MILESTONES = (
    (1, "p25"),
    (2, "p50"),
    (3, "p75"),
)  # quarters of the windows consumed; reported only for a document of this many windows
_MILESTONE_MIN_WINDOWS = 8
_RECOVERY_CLEAN_WINDOWS = 8  # consecutive consumed windows without a 429 that win back one worker


class StudyDeadlineExceeded(Exception):
    """Raised at a model attempt of a study whose time budget is spent."""


@dataclass(frozen=True)
class StudyOutcome:
    """`warnings` are plain messages for the caller to turn into the job's warnings; `stopped_by` is one of completed, breaker, deadline,
    stopped (asked to stop), cancelled (the job's run was cancelled) or error."""

    study: DocumentStudy | None
    warnings: tuple[str, ...]
    stopped_by: str


@dataclass(frozen=True)
class _Read:
    read: WindowRead
    deadline_exceeded: bool  # the read ended on the time budget, not on the model: it counts as neither a failure nor a read


_HEADING_LINE = re.compile(r"^#{1,6} (.+)$", re.MULTILINE)
_SECTION_NAME_CHARS = 40


def _headings_of(window: str) -> list[str]:
    labels = []
    for match in _HEADING_LINE.finditer(window):
        name = match.group(1).strip()
        # A source file may write whole requirement sentences as headings: a short label, cut at a word, with an ellipsis.
        if len(name) > _SECTION_NAME_CHARS:
            cut = name[:_SECTION_NAME_CHARS]
            name = (cut[: cut.rfind(" ")] if " " in cut else cut).rstrip() + "…"
        labels.append(name)
    return labels


def _unread_report(all_windows: list[str], read_ok: set[int]) -> str:
    """Names what was not studied: each run of unread parts, with the sections the first and the last of them open on, so the owner knows
    what the study did not see (a partial study is never to look like a finished one)."""
    unread = [i for i in range(len(all_windows)) if i not in read_ok]
    if not unread:
        return ""
    runs: list[list[int]] = [[unread[0]]]
    for i in unread[1:]:
        if i == runs[-1][-1] + 1:
            runs[-1].append(i)
        else:
            runs.append([i])
    described = []
    for run in runs:
        parts = f"part {run[0] + 1}" if len(run) == 1 else f"parts {run[0] + 1}-{run[-1] + 1}"
        first = next(iter(_headings_of(all_windows[run[0]])), None)
        last = next(iter(reversed(_headings_of(all_windows[run[-1]]))), None)
        where = (
            ""
            if first is None
            else f" ({first})"
            if last in (None, first)
            else f" ({first} ... {last})"
        )
        described.append(f"{parts}{where}")
    return "Not read: " + "; ".join(described) + "."


class LeasedStudyClient:
    """A study client that holds a lease (app.leveling.llm_lease_limiter) for each model ATTEMPT, so a window's 429 back-off sleep holds no slot.
    Waiting for a lease is back-pressure, not a failure: it goes on until a lease is had, the run is cancelled (JobCancelled) or the study
    deadline passes (StudyDeadlineExceeded). One instance serves one window read, so `deadline_exceeded` is never shared between threads."""

    def __init__(
        self,
        inner: DocumentStudyClient,
        limiter: LeaseLimiter | None,
        model: str | None,
        scope: str,
        deadline_clock: Callable[[], float],
        deadline: float | Callable[[], float],
        max_wait: float,
    ) -> None:
        self._inner = inner
        self._limiter = limiter
        self._model = model
        self._scope = scope
        self._clock = deadline_clock
        self._deadline = deadline
        self._max_wait = max_wait
        self.deadline_exceeded = False

    def _time_left(self) -> float:
        deadline = self._deadline() if callable(self._deadline) else self._deadline
        left = deadline - self._clock()
        if left <= 0:
            self.deadline_exceeded = True
            raise StudyDeadlineExceeded("the study's time budget is spent")
        return left

    def study_document_window(self, window_text: str, user_id: str | None = None) -> dict:
        raise_if_cancelled()
        left = self._time_left()
        if self._limiter is None:
            return self._inner.study_document_window(window_text, user_id=user_id)
        while True:
            lease = self._limiter.acquire(
                self._model, self._scope, max_wait_seconds=min(self._max_wait, left)
            )
            if lease is not None:
                break
            raise_if_cancelled()  # no lease within the wait: keep waiting, unless the run is cancelled or out of time
            left = self._time_left()
        try:
            return self._inner.study_document_window(window_text, user_id=user_id)
        finally:
            lease.release()


class _Dispatch:
    """The coordinator's sliding window of reads: windows are submitted in index order, at most `workers` unfinished at once and at most
    `lookahead` submitted but not yet consumed."""

    def __init__(self, submit: Callable[[int], Future], pending: list[int], lookahead: int) -> None:
        self._submit = submit
        self._pending = pending
        self._lookahead = lookahead
        self._next = 0
        self._futures: dict[int, Future] = {}

    def fill(self, workers: int) -> None:
        while self._next < len(self._pending):
            running = sum(1 for future in self._futures.values() if not future.done())
            if running >= workers or len(self._futures) >= self._lookahead:
                return
            index = self._pending[self._next]
            self._futures[index] = self._submit(index)
            self._next += 1

    def done(self, index: int) -> bool:
        future = self._futures.get(index)
        return future is not None and future.done()

    def take(self, index: int) -> Future:
        return self._futures.pop(index)

    def wait_for_progress(self, timeout: float) -> None:
        running = [future for future in self._futures.values() if not future.done()]
        if running:
            wait(running, timeout=timeout, return_when=FIRST_COMPLETED)

    def cancel_waiting(self) -> int:
        """Cancels what has not started; returns how many calls were already under way (they end by themselves, unread)."""
        running = sum(1 for future in self._futures.values() if not future.done())
        for future in self._futures.values():
            future.cancel()
        under_way = running - sum(1 for future in self._futures.values() if future.cancelled())
        self._futures.clear()
        return under_way


class StudyHandle:
    def __init__(
        self,
        *,
        render_text: Callable[[], str],
        client: DocumentStudyClient,
        user_id: str | None,
        scope: str,
        model: str | None,
        store: StudyStore | None,
        limiter: LeaseLimiter | None,
        concurrency: int,
        lookahead: int,
        deadline_seconds: float,
        soft_budget_seconds: float,
        breaker_failures: int,
        max_windows: int,
        lease_max_wait_seconds: float,
        sleep: Callable[[float], None] = _cancellable_sleep,
        rng: random.Random | None = None,
        clock: Callable[[], float] = time.monotonic,
        poll_seconds: float = _POLL_SECONDS,
        on_progress: Callable[[int, int], None] | None = None,
        dispatch_probe: Callable[[str], dict | None] | None = None,
        queue_wait_max_seconds: float | None = None,
        budget_for: Callable[[int], float] | None = None,
        on_waiting: Callable[[bool], None] | None = None,
    ) -> None:
        # The time budget is for reading, not for waiting in the model server's queue (owner finding 2026-12-14: behind a structure part on a
        # one-at-a-time server the study spent 85 of its 151 s waiting, and read nothing). With `dispatch_probe` (where a call stands, by its id:
        # the orchestrator's GET /llm/calls/{id}) the budget clock starts when the first call is sent; until then the wait alone is bounded by
        # `queue_wait_max_seconds`. `budget_for(concurrency)` then resizes the budget for the calls the server takes at once. Without a probe
        # the clock starts at start(), as before.
        self._dispatch_probe = dispatch_probe
        self._queue_wait_max_seconds = queue_wait_max_seconds if queue_wait_max_seconds is not None else settings.study_queue_wait_max_seconds
        self._budget_for = budget_for
        self._on_waiting = on_waiting
        self._dispatched_at: float | None = None  # when the first model call was sent (clock time)
        self._asked: dict[str, float] = {}  # call id -> when it was asked, until the first one is sent
        self._dispatch_lock = threading.Lock()
        self._last_probe = float("-inf")
        self._on_progress = on_progress  # (windows accounted for, windows to read): what a caller shows while the study runs (the coordinator's alone)
        self._render_text = render_text
        self._client = client
        self._user_id = user_id
        self._scope = scope
        self._model = model
        self._store = store
        self._limiter = limiter
        self._concurrency = concurrency
        self._lookahead = lookahead
        self._deadline_seconds = deadline_seconds
        self._soft_budget_seconds = soft_budget_seconds
        self._breaker_failures = breaker_failures
        self._max_windows = max_windows
        self._lease_max_wait_seconds = lease_max_wait_seconds
        self._sleep = sleep
        self._rng = (
            rng or random.Random()
        )  # shared by the workers: its methods are atomic under the GIL
        self._clock = clock
        self._poll_seconds = poll_seconds
        self._workers = concurrency
        self._thread: threading.Thread | None = None
        self._parent: CancelToken | None = None
        self._started_at = 0.0
        self._stop = threading.Event()
        self._keep_results = False  # set before the stop flag; True is final, since a study already handed out was built from those keys
        self._discard = False  # set by close(discard=True) before the stop flag: the job failed or was cancelled, so the keys go whatever was kept
        self._done = threading.Event()
        self._outcome = StudyOutcome(None, (), "error")
        self._run: StudyRun | None = None  # the coordinator's alone
        self._calls_cut = 0  # model calls under way when the run stopped: sent, never read (counted as failed in the log line)
        self._announced = False  # a start or milestone notice was sent: the finish notice must then replace that row (the coordinator's alone)
        self._windows_total = 0  # the coordinator's alone

    @classmethod
    def from_settings(
        cls,
        *,
        render_text: Callable[[], str],
        client: DocumentStudyClient,
        user_id: str | None,
        scope: str,
        model: str | None,
        store: StudyStore | None,
        limiter: LeaseLimiter | None,
        **overrides,
    ) -> StudyHandle:
        return cls(
            render_text=render_text,
            client=client,
            user_id=user_id,
            scope=scope,
            model=model,
            store=store,
            limiter=limiter,
            concurrency=settings.survey_study_concurrency,
            lookahead=settings.survey_study_lookahead,
            deadline_seconds=settings.survey_study_hard_budget_seconds,
            soft_budget_seconds=settings.survey_study_soft_budget_seconds,
            breaker_failures=settings.survey_study_breaker_failures,
            max_windows=settings.survey_study_max_windows,
            lease_max_wait_seconds=float(settings.survey_study_lease_max_wait_seconds),
            **overrides,
        )

    def _report_progress(self, done: int, total: int) -> None:
        """Never raises: a caller that stopped listening must not break the study."""
        if self._on_progress is None:
            return
        try:
            self._on_progress(done, total)
        except Exception:  # noqa: BLE001 -- progress is for a viewer; the study goes on without one
            logger.debug("study progress callback failed", exc_info=True)

    @property
    def current_workers(self) -> int:
        return self._workers

    def start(self) -> None:
        """Starts the coordinator under a copy of the caller's context (the job's emitters and log correlation) and its cancel token. The
        deadline counts from here."""
        if self._thread is not None:
            raise RuntimeError("the study has already been started")
        self._parent = current_token()
        self._started_at = self._clock()
        self._thread = threading.Thread(
            target=contextvars.copy_context().run,
            args=(self._coordinate,),
            name="study-coordinator",
            daemon=True,
        )
        self._thread.start()

    def stop(self, keep_results: bool) -> None:
        """Asks the study to stop. keep_results=True ("not needed any more"): what was stored stays as the cache. False ("cancelled or
        failed"): the coordinator deletes the keys it wrote, in its own thread."""
        if keep_results:
            self._keep_results = True
        self._stop.set()

    def finished(self) -> bool:
        """Whether the study has ended (read, stopped or failed), without waiting."""
        return self._done.is_set()

    def result(self, timeout: float | None = None) -> StudyOutcome:
        """Blocks until the study is done. On timeout it stops the study (keeping what was stored) and returns what was read so far. Raises
        only JobCancelled, when the job's run was cancelled; any other failure is an outcome with no study."""
        if self._thread is None:
            raise RuntimeError("the study has not been started")
        if not self._done.wait(timeout):
            self.stop(keep_results=True)
            if not self._done.wait(_RESULT_GRACE_SECONDS):
                return StudyOutcome(
                    None,
                    ("The document study did not finish in time and was left unread.",),
                    "stopped",
                )
        if self._outcome.stopped_by == "cancelled":
            raise JobCancelled("the run was cancelled: its caller is gone")
        return self._outcome

    def close(self, join_timeout: float = 30.0, discard: bool = False) -> None:
        """For the owner's `finally`: stops a study that is still running (and has its keys removed), then waits for the coordinator.
        discard=True (the job was cancelled or failed): the keys this run wrote are removed even if the study had finished or was told to keep
        them; a finished study's keys are otherwise the re-run cache."""
        if self._thread is None:
            return
        if discard:
            self._discard = (
                True  # before the stop flag, so a coordinator that ends because of it sees it
            )
        if not self._done.is_set():
            self.stop(keep_results=False)
        self._thread.join(join_timeout)
        if self._thread.is_alive():
            logger.warning("Document study: the coordinator did not stop within %ss.", join_timeout)
        elif discard and self._run is not None:
            self._run.cleanup()  # the coordinator has ended, so no put is in flight; idempotent

    # -- everything below runs in the coordinator thread --

    def _coordinate(self) -> None:
        outcome = StudyOutcome(None, ("The document study stopped unexpectedly.",), "error")
        try:
            with cancellation_scope(CancelToken()) as child:
                outcome = self._study(child)
        except JobCancelled:
            outcome = StudyOutcome(None, (), "cancelled")
        except Exception as error:  # noqa: BLE001 -- the study is context only: the caller carries on without it
            logger.warning(
                "Document study failed (%s); carrying on without it.", type(error).__name__
            )
            outcome = StudyOutcome(None, ("The document study stopped unexpectedly.",), "error")
        finally:
            try:
                if self._run is not None and (
                    (outcome.stopped_by in _DISCARDING and not self._keep_results) or self._discard
                ):
                    self._run.cleanup()
            finally:
                self._log_statistics(outcome)
                self._announce_finish(outcome)
                self._outcome = outcome
                self._done.set()

    def _log_statistics(self, outcome: StudyOutcome) -> None:
        """One line per run, only numbers, booleans and the stop reason: no user, scope, key, model or text. `failed` includes the calls
        under way when the run stopped (sent, never read); `windows_total` is the document's, also when nothing was read."""
        study = outcome.study
        stats = study.read_stats if study else StudyReadStats()
        logger.info(
            "Document study finished: stopped_by=%s windows_total=%d studied=%d cached=%d retried=%d split=%d failed=%d breaker_opened=%s "
            "budget_stopped=%s seconds=%.1f queued_seconds=%.1f workers_final=%d",
            outcome.stopped_by,
            study.windows_total if study else self._windows_total,
            study.windows_studied if study else 0,
            stats.windows_cached,
            stats.windows_retried,
            stats.windows_split,
            stats.windows_failed + self._calls_cut,
            stats.breaker_opened,
            stats.budget_stopped,
            self._clock() - self._started_at,
            (self._dispatched_at if self._dispatched_at is not None else self._clock()) - self._started_at,
            self._workers,
        )

    def _announce_finish(self, outcome: StudyOutcome) -> None:
        """The one finish notice, so the one row of the run never stays on "reading". Sent for every outcome except a cancelled one (the job
        is ending) and a run that announced nothing and has no study."""
        study = outcome.study
        if outcome.stopped_by == "cancelled" or (study is None and not self._announced):
            return
        if outcome.stopped_by == "error" or (
            study is None and outcome.stopped_by != "stopped"
        ):  # failed, or announced reading and read nothing
            notice(
                "document_study",
                "warning",
                once_key="end",
                state="partial",
                studied=0,
                windows=study.windows_total if study else self._windows_total,
                cached=0,
                split=0,
                failed=0,
            )
            return
        stats = study.read_stats if study else StudyReadStats()
        studied, total = (
            (study.windows_studied, study.windows_total) if study else (0, self._windows_total)
        )
        if (
            outcome.stopped_by == "stopped"
        ):  # asked to stop (nothing needed proposals): what was read stays as the cache
            notice(
                "document_study",
                once_key="end",
                state="stopped",
                studied=studied,
                windows=total,
                cached=stats.windows_cached,
            )
            return
        complete = studied >= total
        notice(
            "document_study",
            "info" if complete else "warning",
            once_key="end",
            state="done" if complete else "partial",
            studied=studied,
            windows=total,
            cached=stats.windows_cached,
            split=stats.windows_split,
            failed=stats.windows_failed,
        )

    @property
    def waiting_for_model(self) -> bool:
        """Calls are out and none has been sent by the model server's queue yet."""
        return self._dispatch_probe is not None and self._dispatched_at is None and bool(self._asked)

    def _budget_start(self) -> float:
        """When the reading time started: the first call's dispatch, or start() when that is not known."""
        if self._dispatch_probe is None:
            return self._started_at
        return self._dispatched_at if self._dispatched_at is not None else float("inf")

    def _deadline_at(self) -> float:
        start = self._budget_start()
        if start == float("inf"):  # nothing sent yet: the queue wait alone is bounded, and the whole budget is still ahead
            return self._started_at + self._queue_wait_max_seconds + self._deadline_seconds
        return start + self._deadline_seconds

    def _sent(self, asked_at: float, waited_seconds: float, server_limit: object = None) -> None:
        with self._dispatch_lock:
            if self._dispatched_at is not None:
                return
            self._dispatched_at = min(self._clock(), asked_at + max(0.0, waited_seconds))
            self._asked.clear()
        queued = self._dispatched_at - self._started_at
        if self._budget_for is not None and isinstance(server_limit, int) and server_limit > 0:
            self._deadline_seconds = self._budget_for(min(self._concurrency, server_limit))
        logger.info(
            "Document study: first call sent after %.1fs in the model server's queue; reading budget %.0fs (server takes %s at once)",
            queued,
            self._deadline_seconds,
            server_limit if server_limit is not None else "an unknown number",
        )
        self._report_waiting(False)

    def _report_waiting(self, waiting: bool) -> None:
        if self._on_waiting is None:
            return
        try:
            self._on_waiting(waiting)
        except Exception:  # noqa: BLE001 -- for a viewer only
            logger.debug("study waiting callback failed", exc_info=True)

    def _check_dispatch(self) -> None:
        """Asks (at most once per poll) whether a call that is out has been sent by the model server's queue."""
        if self._dispatch_probe is None or self._dispatched_at is not None or self._clock() - self._last_probe < self._poll_seconds:
            return
        self._last_probe = self._clock()
        with self._dispatch_lock:
            asked = list(self._asked.items())
        for call_id, asked_at in asked:
            state = self._dispatch_probe(call_id)
            if state is None:
                continue
            if state.get("state") in ("sent", "done"):
                self._sent(asked_at, float(state.get("waitedMs") or 0) / 1000, state.get("serverLimit"))
                return
        self._report_waiting(bool(asked))

    def _stop_reason(self) -> str | None:
        if self._parent is not None and self._parent.cancelled:
            return "cancelled"
        if self._stop.is_set():
            return "stopped"
        self._check_dispatch()
        if self._dispatch_probe is not None and self._dispatched_at is None:
            if self._clock() - self._started_at >= self._queue_wait_max_seconds:
                return "queue"  # the model server never took a call: bounded, never a hang
            return None
        if self._clock() - self._budget_start() >= self._deadline_seconds:
            return "deadline"
        return None

    def _read_one(self, window: str) -> _Read:
        """Runs in a worker thread."""
        leased = LeasedStudyClient(
            self._client,
            self._limiter,
            self._model,
            self._scope,
            self._clock,
            self._deadline_at,
            self._lease_max_wait_seconds,
        )
        call_id = uuid.uuid4().hex
        asked_at = self._clock()
        if self._dispatched_at is None:
            with self._dispatch_lock:
                self._asked[call_id] = asked_at
        try:
            with llm_call_id(call_id):
                read = read_window(leased, window, self._user_id, self._sleep, self._rng)
                if self._dispatched_at is None:  # answered: it was sent, whatever the probe saw (or without one)
                    self._sent(asked_at, last_queue_wait_seconds())
        except JobCancelled:
            raise
        except Exception as error:  # noqa: BLE001 -- one window's unexpected failure is data: that window is failed, the run goes on
            logger.warning(
                "Document study: a window could not be read (%s); skipping it.",
                type(error).__name__,
            )
            read = WindowRead(None, failed=True)
        return _Read(read, leased.deadline_exceeded)

    def _study(self, child: CancelToken) -> StudyOutcome:
        text = self._render_text()
        if not text.strip():
            return StudyOutcome(None, (), "completed")
        all_windows = windows_of(text, STUDY_WINDOW_CHARS, STUDY_WINDOW_OVERLAP)
        self._windows_total = len(all_windows)
        windows = all_windows[: self._max_windows]
        self._report_progress(0, len(windows))
        run = self._run = (
            self._store.run(self._scope, self._model, text) if self._store is not None else None
        )
        cached: dict[int, WindowFindings] = {}
        if run is not None:
            for index in range(len(windows)):
                if (
                    self._stop_reason() is not None
                ):  # a slow store must not keep the thread alive: the windows left are simply uncached
                    break
                stored = run.get(index)
                if stored is not None:
                    cached[index] = stored
        results: list[tuple[int, WindowFindings]] = []
        studied = retried = split = failed = consecutive = clean = 0
        read_ok: set[int] = set()  # the windows read in full: what is not here was not studied
        reason: str | None = None
        soft_warned = False
        announced: set[str] = set()  # the milestones already sent
        if len(cached) < len(windows):  # a fully cached run says nothing until it is done
            self._announced = True
            notice(
                "document_study",
                once_key="start",
                state="reading",
                windows=len(all_windows),
                cached=len(cached),
            )
        executor = ThreadPoolExecutor(
            max_workers=self._concurrency, thread_name_prefix="study-worker"
        )
        dispatch = _Dispatch(
            lambda index: submit_in_context(executor, self._read_one, windows[index]),
            [index for index in range(len(windows)) if index not in cached],
            self._lookahead,
        )
        try:
            for index in range(len(windows)):
                if (
                    index in cached
                ):  # no model call, no budget, no wait; a cached window resets the breaker
                    results.append((index, cached[index]))
                    studied += 1
                    read_ok.add(index)
                    consecutive = 0
                    self._report_progress(index + 1, len(windows))
                    continue
                while reason is None:
                    reason = self._stop_reason()
                    if reason == "deadline" and dispatch.done(index):
                        reason = None  # finished work is not discarded because the deadline passed in the same pass
                        break
                    if reason is not None:
                        break
                    if (
                        not soft_warned
                        and self._clock() - self._started_at >= self._soft_budget_seconds
                    ):
                        soft_warned = True
                        logger.warning(
                            "Document study: past %ss and still reading (window %d of %d).",
                            self._soft_budget_seconds,
                            index + 1,
                            len(all_windows),
                        )
                    dispatch.fill(self._workers)
                    if dispatch.done(index):
                        break
                    dispatch.wait_for_progress(self._poll_seconds)
                if reason == "cancelled":
                    raise JobCancelled("the run was cancelled: its caller is gone")
                if reason is not None:  # stopped: only the store is consulted for the rest
                    child.cancel()
                    self._calls_cut += dispatch.cancel_waiting()
                    continue
                outcome = dispatch.take(index).result()  # JobCancelled from a worker ends the run
                if outcome.deadline_exceeded:
                    reason = "deadline"
                    child.cancel()
                    self._calls_cut += dispatch.cancel_waiting()
                    continue
                read = outcome.read
                retried += read.retries > 0
                split += read.split
                failed += read.failed
                if (
                    read.retries > 0 or read.overloaded
                ):  # a 429 (the job's own calls share the proxy's rate limit) or a timeout/504 (a slow backend): ease off
                    self._workers = max(1, self._workers - 1)
                    clean = 0
                else:  # a streak of calm windows (cached ones are not counted) wins a worker back, one at a time
                    clean += 1
                    if clean >= _RECOVERY_CLEAN_WINDOWS:
                        clean = 0
                        self._workers = min(self._concurrency, self._workers + 1)
                findings = read.findings
                if findings is not None and run is not None and not read.failed:
                    findings = run.put(
                        index, findings
                    )  # the first writer's findings win, so concurrent jobs agree
                if findings is not None:
                    results.append((index, findings))
                if read.failed:
                    consecutive += 1
                    if consecutive >= self._breaker_failures:
                        logger.warning(
                            "Document study: %d windows in a row could not be read; stopping the study.",
                            consecutive,
                        )
                        reason = "breaker"
                        child.cancel()
                        self._calls_cut += dispatch.cancel_waiting()
                else:
                    studied += 1
                    read_ok.add(index)
                    consecutive = 0
                self._report_progress(index + 1, len(windows))
                if len(all_windows) >= _MILESTONE_MIN_WINDOWS:
                    for quarter, key in _MILESTONES:
                        if key not in announced and (index + 1) * 4 >= len(all_windows) * quarter:
                            announced.add(key)
                            self._announced = True
                            notice(
                                "document_study",
                                once_key=key,
                                state="reading",
                                done=index + 1,
                                windows=len(all_windows),
                            )
            if reason is None:
                executor.shutdown(wait=True)  # every window was consumed: nothing is running
        except BaseException:
            child.cancel()
            self._calls_cut += dispatch.cancel_waiting()
            raise
        finally:
            executor.shutdown(
                wait=False, cancel_futures=True
            )  # never waits for a model call that is under way: it ends by itself
        return self._outcome_of(
            results, all_windows, studied, (retried, split, failed, len(cached)), reason, read_ok
        )

    def _outcome_of(
        self,
        results: list[tuple[int, WindowFindings]],
        all_windows: list[str],
        studied: int,
        counts: tuple[int, int, int, int],
        reason: str | None,
        read_ok: set[int],
    ) -> StudyOutcome:
        retried, split, failed, cached = counts
        warnings: list[str] = []
        if not results:
            study = None
            warnings.append(
                f"The document study read none of the document, so proposals used the hierarchy alone. {_unread_report(all_windows, read_ok)}"
            )
        else:
            study = merge_findings(results)
            study.windows_studied = studied  # a window with only one half read keeps its findings but does not count as studied
            study.windows_total = len(all_windows)
            study.read_stats = StudyReadStats(
                retried, split, failed, reason == "breaker", reason == "deadline", cached
            )
            if studied < len(all_windows):
                warnings.append(
                    f"The document study read {studied} of {len(all_windows)} parts of the document. {_unread_report(all_windows, read_ok)}"
                )
        if reason == "breaker":
            warnings.append(
                f"The document study stopped after {self._breaker_failures} parts in a row could not be read."
            )
        elif reason == "deadline":
            warnings.append("The document study stopped because its time budget was spent.")
        return StudyOutcome(study, tuple(warnings), reason or "completed")
