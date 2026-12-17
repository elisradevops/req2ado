from __future__ import annotations

import hashlib
import json
import logging

import chromadb

from app.config import settings

# Read once at import, same convention as dedup/vector_store.py's own
# _DEFAULT_EMBED_MODEL and app/survey/orchestrator_llm_client.py's
# _LLM_REQUEST_TIMEOUT_SECONDS -- main.py does not thread it through.
_DEFAULT_EMBED_MODEL = settings.embed_model


# Bounds for get_document/list_documents -- both previously called
# collection.get() with no limit at all. Confirmed real risk, not just a
# perf nit: both results are returned to an LLM agentic tool call
# (orchestrator_llm_client._execute_agentic_tool_call's list_kb_documents/
# read_kb_document branches) -- a KB with many ingested files, or one large
# document, could produce a single tool result exceeding the model's
# context window, silently truncating (or erroring) mid-sentence during a
# SURVEY analysis loop.
_GET_PAGE_SIZE = 500
_MAX_DOCUMENT_CHUNKS = 2000
_MAX_LISTED_DOCUMENTS = 5000


logger = logging.getLogger(__name__)


def _is_missing_collection_error(exc: Exception) -> bool:
    """True only for chromadb's "this COLLECTION does not exist" error across
    versions (InvalidCollectionException; NotFoundError/ValueError on other
    builds and transports). A missing tenant/database, a 404 from a wrong server, or a
    connection failure must still propagate: treating those as "KB never
    created" would recreate the silent-empty-KB problem this guards against."""
    if type(exc).__name__ == "InvalidCollectionException":
        return True
    # chromadb 0.6.x over HTTP signals a missing collection with
    # InvalidArgumentError (see purge_user); 1.x with NotFoundError.
    if type(exc).__name__ in {"NotFoundError", "InvalidArgumentError"} or isinstance(
        exc, ValueError
    ):
        message = str(exc).lower()
        return "collection" in message and "does not exist" in message
    return False


def _kb_collection_name_for_user(user_id: str, embed_model: str) -> str:
    # Separate namespace from dedup's `req2ado_<hash>` collections (see
    # dedup/vector_store.py) — KB chunks store real source text and are a
    # different concern from dedup's embeddings-only vectors. Keeping them
    # in different collections means neither can leak into the other's
    # queries.
    #
    # `embed_model` is folded into the digest for the same reasons
    # dedup/vector_store.py's twin does (read that comment for the full
    # rationale): it is the model-version pin, real model names carry
    # Chroma-illegal characters so it cannot be a readable suffix, and
    # collections written before the pin existed are deliberately orphaned
    # rather than migrated. For KB the miss is even more benign than for
    # dedup: existing_file_hash simply reports "never ingested", so the next
    # ingest re-chunks and re-embeds under the current model.
    digest = hashlib.sha256(f"{embed_model}\x00{user_id}".encode()).hexdigest()[:32]
    return f"req2ado_kb_{digest}"


def _profile_collection_name_for_user(user_id: str, embed_model: str) -> str:
    # The user's KB profile (app.kb.profile) lives beside, never inside, the chunk collection: one stored JSON document.
    digest = hashlib.sha256(f"{embed_model}\x00{user_id}".encode()).hexdigest()[:32]
    return f"req2ado_kbprofile_{digest}"


class KbVectorStore:
    """User-scoped knowledge-base store: unlike ChromaVectorStore
    (dedup, embeddings-only), this stores chunk source text + metadata
    alongside each embedding — P2b's retrieval needs the actual text to
    inject into LLM prompts, not just a similarity score."""

    def __init__(
        self,
        persist_path: str,
        mode: str = "embedded",
        host: str = "localhost",
        port: int = 8000,
        embed_model: str = _DEFAULT_EMBED_MODEL,
    ) -> None:
        # Same embedded-vs-http choice as dedup/vector_store.py's
        # ChromaVectorStore -- "http" points at the same shared Chroma
        # server (CHROMA_MODE=http), keeping KB chunks stateless/horizontally
        # scalable alongside dedup's embeddings, not a separate local-only
        # store that would break under multiple ingestion replicas.
        if mode == "http":
            self._client = chromadb.HttpClient(host=host, port=port)
        else:
            self._client = chromadb.PersistentClient(path=persist_path)
        # Perf fix ported from dedup/vector_store.py's ChromaVectorStore
        # (2026-08-01): get_or_create_collection is a Chroma round trip:
        # the collection handle itself never goes stale (a client-side
        # reference, not a snapshot of contents), so caching it per user
        # is safe with no invalidation needed at all.
        self._collection_cache: dict[str, chromadb.Collection] = {}
        # Part of every collection name this store touches (see
        # _kb_collection_name_for_user) -- the embed model-version pin.
        self._embed_model = embed_model

    def ping(self) -> bool:
        """Cheap reachability check for /ready -- ported from dedup/
        vector_store.py's ChromaVectorStore.ping(), which existed only for
        the dedup store; an outage of THIS store (the one every SURVEY
        job's KB grounding actually depends on) previously had no
        healthcheck at all, silently indistinguishable from "no KB
        attached". heartbeat() is Chroma's own lightweight liveness call."""
        try:
            self._client.heartbeat()
            return True
        except Exception:
            return False

    def _get_collection(self, user_id: str):
        cached = self._collection_cache.get(user_id)
        if cached is not None:
            return cached
        collection = self._client.get_or_create_collection(
            name=_kb_collection_name_for_user(user_id, self._embed_model),
            metadata={"hnsw:space": "cosine"},
        )
        self._collection_cache[user_id] = collection
        return collection

    def _existing_collection(self, user_id: str):
        """The user's KB collection, or None when it has never been created.

        Every READ path uses this instead of _get_collection: a read must not
        create the collection (a job's retrieval used to leave an empty one
        behind, which then masked a KB that was never ingested). Only the
        write path (upsert_chunk) creates. A missing collection is never
        cached, so the first upsert is seen by later reads on this store."""
        cached = self._collection_cache.get(user_id)
        if cached is not None:
            return cached
        try:
            name = _kb_collection_name_for_user(user_id, self._embed_model)
            collection = self._client.get_collection(name=name)
        except Exception as exc:  # noqa: BLE001 -- the "missing" error type varies by chromadb version
            if _is_missing_collection_error(exc):
                return None
            raise
        self._collection_cache[user_id] = collection
        return collection

    def upsert_chunk(
        self,
        chunk_id: str,
        embedding: list[float],
        text: str,
        user_id: str,
        source_file: str,
        source_id: str,
        chunk_index: int,
        file_hash: str,
        doc_type: str | None = None,
        quality_checklist: list[str] | None = None,
        quality_checklist_definitions: dict[str, str] | None = None,
        retrieval_mode: str | None = None,
        parse_version: int | None = None,
        ocr_languages: str | None = None,
    ) -> None:
        collection = self._get_collection(user_id)
        metadata = {
            "source_file": source_file,
            "source_id": source_id,
            "chunk_index": chunk_index,
            "file_hash": file_hash,
        }
        # chromadb rejects None metadata values, so only include doc_type
        # when the caller actually supplied one (existing callers that don't
        # pass doc_type keep working unchanged).
        if doc_type is not None:
            metadata["doc_type"] = doc_type
        # `retrieval_mode` mirrors Open WebUI's own Knowledge feature: a file
        # is either similarity-gated ("retrieve", the default -- not stored,
        # same optional-metadata convention as doc_type above) or always
        # injected in full ("always_include", see
        # retrieval.fetch_always_include_context) -- right for small,
        # static reference material (a CMMI/requirements-writing-standards
        # doc) whose relevance is definitional, not topical, so a
        # similarity score can never legitimately gate it.
        if retrieval_mode is not None and retrieval_mode != "retrieve":
            metadata["retrieval_mode"] = retrieval_mode
        # Which revision of the file-type parser produced these chunks (see
        # ingest_service.parse_version_for). Same optional-metadata convention as doc_type:
        # absent for formats that have no versioned parser, and for chunks stored before it
        # existed -- which is how a re-ingest tells that a parser fix has not reached them yet.
        if parse_version is not None:
            metadata["parse_version"] = parse_version
        # The OCR languages a scanned page or image was read with (ingest_service.ocr_languages_for); absent for file types
        # read without OCR. Same role as parse_version: a document read with other languages is read again.
        if ocr_languages is not None:
            metadata["ocr_languages"] = ocr_languages
        # Confirmed real determinism gap (user-reported): asking the scoring
        # LLM to "derive" quality-checklist category names live, per scoring
        # call, is not a hard cross-run guarantee even at temperature=0 --
        # the SAME document run 4 times must yield the SAME categories.
        # Extracted ONCE at ingestion time (see checklist_extraction.py) and
        # stored here, on every chunk (cheap: a short JSON string, avoids any
        # "which chunk is chunk 0" edge case for lookup) -- every later
        # scoring call reads this stored value instead of ever re-deriving
        # it, making the category set a genuine property of the ingested
        # document, not of any one job run. `[]` (checked, not falsy-checked)
        # means "extraction ran and found no checklist", stored explicitly
        # so it's distinguishable from "extraction never ran" (None, older
        # chunks ingested before this existed).
        if quality_checklist is not None:
            metadata["quality_checklist_json"] = json.dumps(quality_checklist)
        # Companion to quality_checklist above, from the SAME ingestion-time
        # extraction pass (see OrchestratorLlmClient.
        # extract_quality_checklist_definitions's own docstring) -- name ->
        # stated-definition text for whichever of quality_checklist's
        # category names the document actually explains, not just names.
        # Stored (and looked up) separately rather than folded into
        # quality_checklist_json itself so every EXISTING reader of that
        # key (get_quality_checklist's plain list[str] contract, replayed
        # verbatim as categoryScores keys) stays byte-identical. `None`
        # (extraction skipped, failed, or found no checklist to attach
        # definitions to at all) omits the key entirely, same convention as
        # quality_checklist_json's own `is not None` check above.
        if quality_checklist_definitions is not None:
            metadata["quality_checklist_definitions_json"] = json.dumps(
                quality_checklist_definitions
            )
        collection.upsert(
            ids=[chunk_id],
            embeddings=[embedding],
            documents=[text],
            metadatas=[metadata],
        )

    def existing_file_hash(self, user_id: str, source_file: str, source_id: str) -> str | None:
        """Returns the stored file_hash for any existing chunk of this
        source_id, or None if the file has never been ingested by this
        source. Used for hash-based skip-unchanged: if this matches the
        freshly-computed hash, the caller skips re-parsing/re-embedding the
        file.

        Matches by source_id ALONE, not source_file -- source_id is the
        stable Graph drive-item identity (survives SharePoint renames/
        same-drive moves), so a pure rename must still be recognized as the
        same file. Confirmed real bug (fixed here): the previous compound
        (source_file, source_id) match required the filename to ALSO match,
        so a rename alone (same source_id, new name) looked like a
        brand-new file -- see rename_file below for how a rename's stored
        metadata gets brought current without a full re-embed. `source_file`
        is accepted but intentionally unused for filtering -- kept so this
        method's call sites don't need to change."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_id": source_id}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        return metadatas[0].get("file_hash")

    def existing_retrieval_mode(self, user_id: str, source_id: str) -> str | None:
        """The retrieval_mode stored on any existing chunk of this source_id, or None when the
        file was never ingested or is in the default similarity-gated mode (which is stored as
        no key, see upsert_chunk). Matches by source_id alone, like existing_file_hash."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_id": source_id}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        return metadatas[0].get("retrieval_mode")

    def existing_parse_version(self, user_id: str, source_id: str) -> int | None:
        """The parse_version stored on any existing chunk of this source_id, or None when the
        file was never ingested or its chunks carry none (see upsert_chunk). Matches by
        source_id alone, like existing_file_hash."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_id": source_id}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        return metadatas[0].get("parse_version")

    def existing_ocr_languages(self, user_id: str, source_id: str) -> str | None:
        """The ocr_languages stored on any existing chunk of this source_id, or None (never ingested, a file type read
        without OCR, or chunks stored before it existed). Matches by source_id alone, like existing_parse_version."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_id": source_id}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        return metadatas[0].get("ocr_languages")

    def delete_file_chunks(self, user_id: str, source_file: str, source_id: str) -> None:
        """Deletes all previously-stored chunks for this source_id before
        re-ingesting a changed file, so stale chunks (e.g. from a
        since-removed section) don't linger alongside the new ones.

        Matches by source_id ALONE, not source_file -- same fix as
        existing_file_hash above: a renamed file's OLD chunks are stored
        under the old source_file value, so filtering on the new name would
        miss them entirely and leave them as permanent duplicates alongside
        the freshly-ingested new-named chunks. `source_file` is accepted but
        intentionally unused for filtering -- kept so this method's call
        sites don't need to change."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        collection.delete(where={"source_id": source_id})

    def rename_file(self, user_id: str, source_id: str, source_file: str) -> None:
        """Brings a renamed/moved file's stored source_file metadata current
        on every one of its existing chunks, without re-parsing/re-embedding
        -- the counterpart fix for the skip-unchanged path (content hash
        matches, so _store_document never reaches delete_file_chunks/
        upsert_chunk at all). Cheap no-op check first: only pays for the
        full-collection rewrite when the name has actually changed. No-op
        (not an error) if source_id was never ingested."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        probe = collection.get(where={"source_id": source_id}, limit=1, include=["metadatas"])
        probe_metadatas = probe.get("metadatas") or []
        if not probe_metadatas:
            return  # never ingested -- nothing to rename
        if probe_metadatas[0].get("source_file") == source_file:
            return  # already current -- common case, avoid the full rewrite below

        ids: list[str] = []
        metadatas: list[dict] = []
        offset = 0
        while True:
            page = collection.get(
                where={"source_id": source_id},
                limit=_GET_PAGE_SIZE,
                offset=offset,
                include=["metadatas"],
            )
            page_ids = page.get("ids") or []
            if not page_ids:
                break
            ids.extend(page_ids)
            metadatas.extend(page.get("metadatas") or [])
            if len(page_ids) < _GET_PAGE_SIZE:
                break  # real last page
            offset += _GET_PAGE_SIZE
        collection.update(ids=ids, metadatas=[{**m, "source_file": source_file} for m in metadatas])

    def set_retrieval_mode(self, user_id: str, source_id: str, retrieval_mode: str) -> None:
        """Retags every existing chunk of `source_id` with `retrieval_mode`
        ("always_include" or "retrieve") without re-parsing/re-embedding, so an
        already-ingested file can switch between similarity-gated retrieval and
        full-context injection (see retrieval.fetch_always_include_context).
        The mode is stored as given, "retrieve" included, rather than removing
        the key: chromadb merges metadata on update, and
        list_always_include_documents only matches "always_include". No-op
        (not an error) if source_id was never ingested."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        ids: list[str] = []
        metadatas: list[dict] = []
        offset = 0
        while True:
            page = collection.get(
                where={"source_id": source_id},
                limit=_GET_PAGE_SIZE,
                offset=offset,
                include=["metadatas"],
            )
            page_ids = page.get("ids") or []
            if not page_ids:
                break
            ids.extend(page_ids)
            metadatas.extend(page.get("metadatas") or [])
            if len(page_ids) < _GET_PAGE_SIZE:
                break  # real last page
            offset += _GET_PAGE_SIZE
        if not ids:
            return None
        collection.update(
            ids=ids, metadatas=[{**m, "retrieval_mode": retrieval_mode} for m in metadatas]
        )

    def _profile_collection(self, user_id: str):
        return self._client.get_or_create_collection(
            name=_profile_collection_name_for_user(user_id, self._embed_model)
        )

    def get_profile_part(self, user_id: str, part_id: str) -> str | None:
        """One stored document of this user's profile collection (the profile itself, a document's cached extraction), or None
        when it is not stored. A store failure is raised, not reported as "missing": callers decide (a job scores without it; a
        build must not overwrite a good profile)."""
        found = self._profile_collection(user_id).get(ids=[part_id], include=["documents"])
        documents = found.get("documents") or []
        return documents[0] if documents else None

    def put_profile_part(self, user_id: str, part_id: str, text: str, version: str = "") -> None:
        """Stores (replaces) one document of the profile collection. Chroma needs an embedding; these are not searched, so it
        is a constant placeholder."""
        self._profile_collection(user_id).upsert(
            ids=[part_id],
            documents=[text],
            embeddings=[[0.0]],
            metadatas=[{"profile_version": version}],
        )

    def list_profile_part_ids(self, user_id: str, prefix: str) -> list[str]:
        return [
            i
            for i in self._profile_collection(user_id).get(include=[]).get("ids", [])
            if i.startswith(prefix)
        ]

    def delete_profile_parts(self, user_id: str, part_ids: list[str]) -> None:
        if part_ids:
            self._profile_collection(user_id).delete(ids=part_ids)

    def get_profile_json(self, user_id: str) -> str | None:
        """The stored KB profile document of this user, or None when none is stored."""
        return self.get_profile_part(user_id, "profile")

    def put_profile_json(self, user_id: str, profile_json: str, version: str) -> None:
        """Stores (replaces) the user's KB profile."""
        self.put_profile_part(user_id, "profile", profile_json, version)

    def chunk_count(self, user_id: str) -> int:
        """How many chunks this user's KB holds (0 when there is none); for the audit line of a destructive action."""
        try:
            collection = self._existing_collection(user_id)
            return 0 if collection is None else int(collection.count())
        except Exception:  # noqa: BLE001 -- only an audit number
            return 0

    def count_file_chunks(self, user_id: str, source_id: str) -> int:
        """How many chunks this user's KB currently holds for one file (the
        stable source_id), 0 when the file or the whole collection is absent.
        Recorded by the orchestrator as the count observed at the last
        successful ingest (a snapshot, not a live truth)."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return 0
        count = 0
        offset = 0
        while True:
            page = collection.get(
                where={"source_id": source_id}, limit=_GET_PAGE_SIZE, offset=offset, include=[]
            )
            page_ids = page.get("ids") or []
            count += len(page_ids)
            if len(page_ids) < _GET_PAGE_SIZE:
                return count
            offset += _GET_PAGE_SIZE

    def list_sources(self, user_id: str) -> list[dict]:
        """One entry per stored source of this user's KB, for finding content the KB page has no record of: `source_id` (None for chunks
        that carry none), the distinct `source_files` names and `file_hashes` seen under it, and its chunk count. Read-only; reads
        metadata only (no chunk text) a page at a time."""
        collection = self._existing_collection(user_id)
        if collection is None or collection.count() == 0:
            return []
        groups: dict[str | None, dict] = {}
        offset = 0
        while True:
            page = collection.get(limit=_GET_PAGE_SIZE, offset=offset, include=["metadatas"])
            metadatas = page.get("metadatas") or []
            if not metadatas:
                break
            for metadata in metadatas:
                source_id = metadata.get("source_id") or None
                group = groups.setdefault(
                    source_id,
                    {"source_id": source_id, "source_files": set(), "file_hashes": set(), "chunks": 0},
                )
                group["chunks"] += 1
                if metadata.get("source_file"):
                    group["source_files"].add(metadata["source_file"])
                if metadata.get("file_hash"):
                    group["file_hashes"].add(metadata["file_hash"])
            if len(metadatas) < _GET_PAGE_SIZE:
                break
            offset += _GET_PAGE_SIZE
        return [
            {
                "source_id": group["source_id"],
                "source_files": sorted(group["source_files"]),
                "file_hashes": sorted(group["file_hashes"]),
                "chunks": group["chunks"],
            }
            for group in sorted(groups.values(), key=lambda g: (g["source_id"] is None, g["source_id"] or ""))
        ]

    def delete_unattributed_chunks(self, user_id: str) -> int:
        """Deletes the chunks that carry no source_id (left by a version that stored none): delete_file_chunks matches on source_id, so
        it can never reach them. Returns how many were deleted."""
        collection = self._existing_collection(user_id)
        if collection is None or collection.count() == 0:
            return 0
        doomed: list[str] = []
        offset = 0
        while True:
            page = collection.get(limit=_GET_PAGE_SIZE, offset=offset, include=["metadatas"])
            ids = page.get("ids") or []
            metadatas = page.get("metadatas") or []
            if not ids:
                break
            doomed.extend(i for i, m in zip(ids, metadatas, strict=False) if not (m or {}).get("source_id"))
            if len(ids) < _GET_PAGE_SIZE:
                break
            offset += _GET_PAGE_SIZE
        for start in range(0, len(doomed), _GET_PAGE_SIZE):
            collection.delete(ids=doomed[start : start + _GET_PAGE_SIZE])
        return len(doomed)

    def purge_user(self, user_id: str) -> None:
        """Irreversibly drops this user_id's entire KB collection -- the
        admin/CLI remediation for a deleted-and-recreated ADO account whose
        new session resolves to the same descriptor-derived user_id as the
        old one (see docs/runbook.md). Never called from any ingest/query/
        delete flow -- deliberately not wired into anything automatic.
        Idempotent: purging a user_id with no collection yet is a no-op,
        matching every other method here that treats "no such user" as an
        empty result rather than an error."""
        try:
            self._client.delete_collection(
                name=_kb_collection_name_for_user(user_id, self._embed_model)
            )
        except chromadb.errors.NotFoundError:
            pass
        except (ValueError, chromadb.errors.InvalidArgumentError) as exc:
            # chromadb 0.6.x (the pinned client, matching the prod server)
            # signals a missing collection with a bare ValueError (embedded)
            # or InvalidArgumentError (http); 1.x raises NotFoundError
            # (handled above). Any other such error is real.
            if "does not exist" not in str(exc):
                raise
        try:
            self._client.delete_collection(
                name=_profile_collection_name_for_user(user_id, self._embed_model)
            )
        except Exception:  # noqa: BLE001 -- no profile collection is the same as nothing to purge
            pass
        # The cached handle (if any) now points at a deleted collection --
        # unlike dedup's ChromaVectorStore, this store can drop a whole
        # collection, not just individual items, so the collection-handle
        # cache needs this one invalidation dedup's own cache never does.
        self._collection_cache.pop(user_id, None)

    def get_document(self, user_id: str, source_file: str) -> tuple[str | None, bool]:
        """Reassembles ONE previously-ingested document's FULL text by
        concatenating its stored chunks in chunk_index order -- for the §15
        read_kb_document agentic tool, which needs a whole document (e.g. a
        referenced ICD only mentioned by name), not just top-k similarity
        snippets (see query() above / app.kb.retrieval.retrieve_context).
        Returns (None, False) when no chunk exists for this source_file,
        mirroring query()'s empty-result convention -- an enhancement,
        never a hard dependency.

        Paginated (page size _GET_PAGE_SIZE) rather than one unbounded
        collection.get() -- stops once either the real last page is reached
        or more than _MAX_DOCUMENT_CHUNKS chunks have been seen (proof
        enough that truncation is needed, without fetching a
        possibly-much-larger remainder just to throw it away). Returns
        (text, True) when the document was too large and had to be capped
        -- the caller (llm_leveling.py's read_document_fn) surfaces this to
        the model instead of silently handing back a partial document."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None, False
        pairs: list[tuple[dict, str]] = []
        offset = 0
        while True:
            page = collection.get(
                where={"source_file": source_file},
                limit=_GET_PAGE_SIZE,
                offset=offset,
                include=["documents", "metadatas"],
            )
            page_documents = page.get("documents") or []
            page_metadatas = page.get("metadatas") or []
            if not page_documents:
                break
            pairs.extend(zip(page_metadatas, page_documents))
            if len(page_documents) < _GET_PAGE_SIZE:
                break  # real last page
            if len(pairs) > _MAX_DOCUMENT_CHUNKS:
                break  # already proven truncated; stop paging the rest
            offset += _GET_PAGE_SIZE
        if not pairs:
            return None, False
        ordered = sorted(pairs, key=lambda pair: pair[0].get("chunk_index", 0))
        truncated = len(ordered) > _MAX_DOCUMENT_CHUNKS
        if truncated:
            ordered = ordered[:_MAX_DOCUMENT_CHUNKS]
        return "\n\n".join(text for _, text in ordered), truncated

    def get_quality_checklist(self, user_id: str, source_file: str) -> list[str] | None:
        """Returns the quality-checklist category names extracted ONCE for
        this document at ingestion time (see checklist_extraction.py),
        stored identically on every one of its chunks. `None` means
        extraction never ran for this document (ingested before this
        existed, or extraction itself failed) -- the caller's own fallback
        applies. `[]` means extraction ran and genuinely found no checklist
        in the document -- also falls back, but is a distinct, deliberate
        signal from "never ran"."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_file": source_file}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        raw = metadatas[0].get("quality_checklist_json")
        if raw is None:
            return None
        return json.loads(raw)

    def get_quality_checklist_definitions(
        self, user_id: str, source_file: str
    ) -> dict[str, str] | None:
        """Companion to get_quality_checklist above -- name -> stated-
        definition text for whichever of THAT method's category names the
        document actually explains (see OrchestratorLlmClient.
        extract_quality_checklist_definitions's own docstring). `None`
        means this extraction pass never ran (skipped -- e.g. the first
        pass found no checklist to attach definitions to -- or failed) for
        this document; `{}` means it ran and genuinely found no stated
        definition for any category. Both are a "nothing to show" signal to
        the caller (app.leveling.scoring._match_category_checklist), kept
        distinct only for the same debuggability reason get_quality_
        checklist's own None/[] distinction is."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return None
        result = collection.get(where={"source_file": source_file}, limit=1)
        metadatas = result.get("metadatas") or []
        if not metadatas:
            return None
        raw = metadatas[0].get("quality_checklist_definitions_json")
        if raw is None:
            return None
        return json.loads(raw)

    def list_documents(self, user_id: str) -> list[str]:
        """Distinct source_file names ingested into this user_id's KB
        collection -- for the §15 list_kb_documents agentic tool, so the
        model can discover what full documents are available before picking
        one for read_kb_document rather than guessing a name blind.

        Paginated with an explicit metadatas-only projection (no reason to
        ship chunk TEXT across the wire just to read one metadata key per
        chunk) -- previously one unbounded collection.get() with no
        projection at all, materializing every chunk's full source text of
        the user's ENTIRE KB just to build this list. Stops once either the
        real last page is reached or _MAX_LISTED_DOCUMENTS distinct names
        have been collected."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return []
        if collection.count() == 0:
            return []
        names: set[str] = set()
        offset = 0
        while True:
            page = collection.get(limit=_GET_PAGE_SIZE, offset=offset, include=["metadatas"])
            page_metadatas = page.get("metadatas") or []
            if not page_metadatas:
                break
            names.update(m["source_file"] for m in page_metadatas if "source_file" in m)
            if len(page_metadatas) < _GET_PAGE_SIZE:
                break  # real last page
            if len(names) >= _MAX_LISTED_DOCUMENTS:
                break
            offset += _GET_PAGE_SIZE
        return sorted(names)[:_MAX_LISTED_DOCUMENTS]

    def list_always_include_documents(self, user_id: str) -> list[str]:
        """Distinct source_file names tagged retrieval_mode="always_include"
        at upload time -- for fetch_always_include_context (app.kb.
        retrieval), the Full-Context-mode counterpart to list_documents/
        retrieve_context's similarity-gated path. Filters server-side via
        chromadb's `where` (not a client-side scan of list_documents'
        output) since most documents are the "retrieve" default and would
        otherwise be fetched and discarded for nothing. Same pagination/cap
        convention as list_documents -- see its own docstring."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return []
        if collection.count() == 0:
            return []
        names: set[str] = set()
        offset = 0
        while True:
            page = collection.get(
                where={"retrieval_mode": "always_include"},
                limit=_GET_PAGE_SIZE,
                offset=offset,
                include=["metadatas"],
            )
            page_metadatas = page.get("metadatas") or []
            if not page_metadatas:
                break
            names.update(m["source_file"] for m in page_metadatas if "source_file" in m)
            if len(page_metadatas) < _GET_PAGE_SIZE:
                break  # real last page
            if len(names) >= _MAX_LISTED_DOCUMENTS:
                break
            offset += _GET_PAGE_SIZE
        return sorted(names)[:_MAX_LISTED_DOCUMENTS]

    def query(self, user_id: str, embedding: list[float], top_k: int) -> list[dict]:
        """Returns up to top_k nearest chunks for this user_id's KB
        collection, ordered nearest-first, each as {text, distance,
        source_file}. distance is chromadb's cosine distance (lower =
        closer) — callers apply their own similarity cutoff. Empty list
        if the collection has no chunks (mirrors ChromaVectorStore.
        query_nearest's empty-collection guard)."""
        collection = self._existing_collection(user_id)
        if collection is None:
            return []
        if collection.count() == 0:
            return []
        result = collection.query(query_embeddings=[embedding], n_results=top_k)
        documents = result["documents"][0]
        distances = result["distances"][0]
        metadatas = result["metadatas"][0]
        return [
            {
                "text": documents[i],
                "distance": distances[i],
                "source_file": metadatas[i]["source_file"],
            }
            for i in range(len(documents))
        ]
