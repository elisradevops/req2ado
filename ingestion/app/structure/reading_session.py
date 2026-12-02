"""The canonical reading between the wizard's preview and the job's submit: one short-lived session per reading (owner decision,
2026-12-01, option C). No new database, table or session framework: one Redis key per reading on the ingestion's existing user-scoped
Redis, with a time-to-live (settings.structure_reading_ttl_seconds, 60 minutes by default).

    create   the reading the preview shows, bound to the user, the file's content hash, the resolved model, the engine version and the
             contract's schema version
    claim    the job takes exactly that reading: the same user, file and model only; a second job cannot take it (the first one's id is
             returned), and the same job asking again gets it again (a retried submit)
    release  the job could not be created: the claim is dropped, so the reviewer can submit again
    complete the job owns the reading: the session and its claim are deleted
    cancel   the reviewer left the wizard: deleted

An expired, unknown or another user's session all read as "expired": the reviewer reads the file again, never a silently different
structure, and nobody can learn whether another user's session exists. Nothing here logs document text.

Production storage stays off until the organisation authorises it (settings.structure_reading_storage_authorized).
"""

from __future__ import annotations

import hashlib
import json
import secrets
import time
from dataclasses import asdict, dataclass

from app.prompts import load_prompt
from app.request_identity import user_scope

# 2: stated fields of a table that states its own structure (type, title, description, tags), the rule's notices, explicit_tables. A
# session made under 1 is refused at claim ("read the file again"); a job that already claimed a version-1 reading builds from it unchanged
# (every new field is optional in app.structure.adapter).
SCHEMA_VERSION = "structure-contract-2"
_KEY = "structure-reading:"
_CLAIM = "structure-reading-claim:"


def engine_version() -> str:
    """Changes with the engine's prompt and window rules: a reading made by another engine version is not taken by a job."""
    from app.structure import engine

    rules = [getattr(engine, name, None) for name in ("DEFAULT_WINDOW_CHARS", "MAX_SPLIT_DEPTH", "OUTPUT_TOKENS_PER_CHAR")]
    parts = [load_prompt("read_structure"), *(str(rule) for rule in rules)]
    return hashlib.sha256("\x00".join(parts).encode()).hexdigest()[:16]


class ReadingSessionError(Exception):
    """`code`: "expired" (unknown, timed out or not this user's), "mismatch" (another file, model, engine or schema version: `field`
    says which), or "claimed" (another job took it: `job_id`)."""

    def __init__(self, code: str, message: str, field: str | None = None, job_id: str | None = None) -> None:
        super().__init__(message)
        self.code, self.field, self.job_id = code, field, job_id


@dataclass(frozen=True)
class ClaimedReading:
    """What a job takes into its /level body (CanonicalDoc.structure_reading)."""

    session_id: str
    file_sha256: str
    model: str
    engine_version: str
    schema_version: str
    contract: dict

    def as_doc_field(self) -> dict:
        return asdict(self)


class ReadingSessionStore:
    def __init__(self, redis_client, ttl_seconds: int) -> None:  # noqa: ANN001 -- a redis.Redis (or a fake with get/set/delete/ttl)
        self._redis = redis_client
        self._ttl = ttl_seconds

    @staticmethod
    def _text(raw) -> str | None:  # noqa: ANN001
        if raw is None:
            return None
        return raw.decode() if isinstance(raw, bytes) else str(raw)

    def create(self, user_id: str, file_sha256: str, model: str, contract: dict) -> tuple[str, float]:
        session_id = secrets.token_urlsafe(24)
        payload = {
            "owner": user_scope(user_id),
            "file_sha256": file_sha256,
            "model": model,
            "engine_version": engine_version(),
            "schema_version": SCHEMA_VERSION,
            "contract": contract,
            "created_at": time.time(),
        }
        self._redis.set(_KEY + session_id, json.dumps(payload, ensure_ascii=False), ex=self._ttl)
        return session_id, payload["created_at"] + self._ttl

    def _load(self, session_id: str, user_id: str) -> dict:
        raw = self._text(self._redis.get(_KEY + session_id)) if session_id else None
        payload = json.loads(raw) if raw else None
        if not payload or payload.get("owner") != user_scope(user_id):
            raise ReadingSessionError("expired", "The reading has expired. Read the file again.")
        return payload

    @staticmethod
    def _check(payload: dict, file_sha256: str, model: str) -> None:
        expected = {"file_sha256": file_sha256, "model": model, "engine_version": engine_version(), "schema_version": SCHEMA_VERSION}
        for field, value in expected.items():
            if payload.get(field) != value:
                raise ReadingSessionError("mismatch", f"The reading was made for another {field.replace('_', ' ')}. Read the file again.", field=field)

    def claim(self, session_id: str, user_id: str, file_sha256: str, model: str, job_id: str) -> ClaimedReading:
        payload = self._load(session_id, user_id)
        self._check(payload, file_sha256, model)
        if not self._redis.set(_CLAIM + session_id, job_id, ex=self._ttl, nx=True):
            holder = self._text(self._redis.get(_CLAIM + session_id))
            if holder != job_id:
                raise ReadingSessionError("claimed", "This reading was already submitted as another job.", job_id=holder)
        return ClaimedReading(
            session_id=session_id,
            file_sha256=payload["file_sha256"],
            model=payload["model"],
            engine_version=payload["engine_version"],
            schema_version=payload["schema_version"],
            contract=payload["contract"],
        )

    def release(self, session_id: str, user_id: str, job_id: str) -> None:
        self._load(session_id, user_id)
        if self._text(self._redis.get(_CLAIM + session_id)) == job_id:
            self._redis.delete(_CLAIM + session_id)

    def complete(self, session_id: str, user_id: str, job_id: str) -> None:
        """The job owns the reading now: the temporary copy goes. Only the job that claimed it can do this."""
        self._load(session_id, user_id)
        if self._text(self._redis.get(_CLAIM + session_id)) != job_id:
            raise ReadingSessionError("claimed", "Only the job that took this reading can complete it.")
        self._redis.delete(_KEY + session_id, _CLAIM + session_id)

    def cancel(self, session_id: str, user_id: str) -> None:
        try:
            self._load(session_id, user_id)
        except ReadingSessionError:
            return  # already gone, or not this user's: nothing to delete, nothing to say
        self._redis.delete(_KEY + session_id, _CLAIM + session_id)
