# ingestion/app/kb/ingest_service.py
from __future__ import annotations

import hashlib
import logging
import tempfile
import threading
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path

from pydantic import BaseModel

from app.dispatch import dispatch_by_extension, reads_with_ocr
from app.kb.chunker import chunk_canonical_doc
from app.kb.kb_vector_store import KbVectorStore
from app.kb.url_security import MAX_FILE_SIZE_BYTES, validate_share_url, verify_supported_content

logger = logging.getLogger(__name__)


class IngestResult(BaseModel):
    document_name: str
    driveitem_id: str
    mime_type: str | None
    size_bytes: int
    chunks_stored: int
    skipped_unchanged: bool
    # Chunks the store really holds for this file after the call: equals
    # chunks_stored on a fresh ingest, but is the existing count (not 0) on the
    # skip-unchanged branch, so callers can record a truthful number. None =
    # unknown (count unavailable); never 0 by default.
    chunks_in_store: int | None = None
    # The SharePoint library the file is in, when known (the orchestrator records it to keep one library per knowledge base).
    drive_id: str | None = None


# Recursive folder-crawl depth cap: bounds worst-case Graph API calls
# against a huge/misconfigured folder tree. A folder found at this depth is
# listed but not descended into (silently — the user can re-run against
# that subfolder's own share link if they need it).
MAX_FOLDER_DEPTH = 5


class FolderIngestFileResult(BaseModel):
    file: str
    status: str  # "ingested" | "skipped_unchanged" | "failed"
    chunks_stored: int
    chunks_in_store: int | None = None
    driveitem_id: str | None = None
    mime_type: str | None = None
    size_bytes: int | None = None
    reason: str | None = None
    # Path relative to the ingested root, e.g. "sub/child.pdf". Equal to
    # `file` for top-level entries. Distinguishes same-named files across
    # different subfolders in a recursive ingest.
    relative_path: str | None = None
    drive_id: str | None = None


class FolderIngestResult(BaseModel):
    files: list[FolderIngestFileResult]


# One ingest of a given (user, file) at a time. The batch runner is the only caller that can ask for the same file twice at
# once (a retry racing an orphaned call from before a restart), and two concurrent ingests would both delete and rewrite its
# chunks. The second waits, then finds the first one's work stored and skips it as unchanged. An entry exists only while
# someone holds or awaits it.
_item_locks: dict[tuple[str, str], list] = {}
_item_locks_guard = threading.Lock()


@contextmanager
def _item_lock(user_id: str, item_id: str):
    key = (user_id, item_id)
    with _item_locks_guard:
        entry = _item_locks.get(key)
        if entry is None:
            entry = _item_locks[key] = [threading.Lock(), 0]
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _item_locks_guard:
            entry[1] -= 1
            if entry[1] == 0:
                _item_locks.pop(key, None)


# Bump a file type's version when the KB starts reading more of it (a loader, the chunker or figure captions). An
# already-ingested file whose bytes are unchanged is otherwise skipped by the hash check and would never get the fix.
# pptx 3, docx/doc 1: diagrams with their structure, text boxes (for_kb). docx/doc, xlsx and the OCR-read types 1: a
# figure's description is marked as model-written, so a condition can never quote it.
_KB_PARSE_VERSIONS = {".pptx": 3, ".docx": 1, ".doc": 1, ".xlsx": 1}
# PDFs and images (dispatch.reads_with_ocr) share one version.
_OCR_READ_PARSE_VERSION = 1


def parse_version_for(name: str) -> int | None:
    """The current parser revision for this file type, None for types with no versioned parser."""
    if reads_with_ocr(name):
        return _OCR_READ_PARSE_VERSION
    return _KB_PARSE_VERSIONS.get(Path(name).suffix.lower())


# What a KB document is read with when the caller names no OCR languages: dispatch_by_extension's own default.
DEFAULT_OCR_LANGUAGES = "eng"


def ocr_languages_for(name: str, languages: str | None) -> str | None:
    """The OCR languages this file is read with, None for a file type read without OCR. Stored on its chunks, so a
    document read with other languages (e.g. before Hebrew was added) is read again instead of skipped as unchanged."""
    return (languages or DEFAULT_OCR_LANGUAGES) if reads_with_ocr(name) else None


def _store_document(
    name: str,
    item_id: str,
    content: bytes,
    user_id: str,
    doc_type: str | None,
    embed_client,
    vector_store: KbVectorStore,
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    retrieval_mode: str | None = None,
    languages: str | None = None,
) -> IngestResult:
    """Shared core once a document's bytes are in hand, regardless of
    whether they came from a single-document share link or a folder
    child's pre-signed download URL: verify content-type -> hash ->
    skip-if-unchanged -> parse -> chunk -> embed -> store.

    `describe_figure`, when supplied, is forwarded into dispatch_by_extension
    so an embedded docx/pptx/pdf image gets a real vision caption instead of
    the bare '[FIGURE: none]' placeholder -- mirrors app.main's /ingest route
    (see _describe_figure there), which this KB path previously never
    received. None (the pre-existing default, and every existing caller
    before this change) preserves the placeholder-only behavior exactly.

    `checklist_client`, when supplied, runs quality-checklist extraction
    (see app.survey.orchestrator_llm_client.OrchestratorLlmClient.
    extract_quality_checklist) ONCE for this document -- the real fix for a
    confirmed determinism gap (see that method's own docstring): asking the
    scoring LLM to derive categoryScores names live, per job run, is not a
    cross-run guarantee. Extracting once here and storing the result on
    every chunk makes the checklist a property of the ingested document
    itself. None (the default) skips extraction entirely -- e.g. for a
    caller with no LLM client wired up, or a re-ingest that intentionally
    doesn't need to re-run it. A failure here is an enhancement failing,
    never a reason to fail the whole ingest -- caught and logged, falling
    back to `None` (extraction never happened), same tolerant philosophy as
    every other best-effort KB enhancement in this codebase.

    `retrieval_mode`: "retrieve" (default, None also means this) similarity-
    gates this file exactly as before; "always_include" tags it for
    app.kb.retrieval.fetch_always_include_context's unconditional-injection
    path instead -- see KbVectorStore.upsert_chunk's own docstring.

    `languages`: the Tesseract languages a scanned page or image is read with (the orchestrator's OCR_LANGUAGES, e.g.
    "heb+eng", the same ones a job parses with); None reads with DEFAULT_OCR_LANGUAGES."""
    verify_supported_content(name, content)

    file_hash = hashlib.sha256(content).hexdigest()
    parse_version = parse_version_for(name)
    ocr_languages = ocr_languages_for(name, languages)
    if (
        vector_store.existing_file_hash(user_id, name, item_id) == file_hash
        and vector_store.existing_parse_version(user_id, item_id) == parse_version
        and vector_store.existing_ocr_languages(user_id, item_id) == ocr_languages
    ):
        # Content unchanged, so no re-parse/re-embed needed -- but the file
        # may have been renamed/moved on SharePoint since it was last
        # ingested (source_id, the stable Graph drive-item identity,
        # matched; the name may not have). Bring the stored source_file
        # metadata current so list_documents/get_document reflect the new
        # name going forward, without paying for a full re-ingest.
        #
        # Best-effort: this used to be a guaranteed-success, read-only
        # branch (skip-unchanged never failed). A Chroma write failure here
        # must not turn the safest branch into a 500/failed status -- the
        # skip-unchanged result is still correct even if the rename metadata
        # update doesn't land; it just means the name update is deferred to
        # a future re-ingest.
        try:
            vector_store.rename_file(user_id, item_id, name)
        except Exception as exc:  # noqa: BLE001 - rename metadata update must never fail an ingest
            logger.warning("rename_file failed for %s (source_id=%s): %s", name, item_id, exc)
        # An unchanged file still takes the mode it is asked for now: skipping the ingest must not leave it in the mode it
        # had (the caller records the requested mode, so the stored chunks would otherwise disagree with it). "retrieve" and
        # no mode are the same thing. Best-effort like the rename: a hiccup must not fail the skip branch.
        try:
            requested_mode = "always_include" if retrieval_mode == "always_include" else None
            stored_mode = vector_store.existing_retrieval_mode(user_id, item_id)
            if (stored_mode if stored_mode == "always_include" else None) != requested_mode:
                vector_store.set_retrieval_mode(user_id, item_id, requested_mode or "retrieve")
        except Exception as exc:  # noqa: BLE001 - mode retag must never fail an ingest
            logger.warning(
                "retrieval-mode retag failed for %s (source_id=%s): %s", name, item_id, exc
            )
        # Best-effort like the rename above: a store hiccup here must not fail
        # the (otherwise infallible) skip branch; the count is then unknown.
        try:
            chunks_in_store: int | None = vector_store.count_file_chunks(user_id, item_id)
        except Exception as exc:  # noqa: BLE001 - count is informational only
            logger.warning("count_file_chunks failed for %s (source_id=%s): %s", name, item_id, exc)
            chunks_in_store = None
        return IngestResult(
            document_name=name,
            driveitem_id=item_id,
            mime_type=None,
            size_bytes=len(content),
            chunks_stored=0,
            skipped_unchanged=True,
            chunks_in_store=chunks_in_store,
        )

    suffix = Path(name).suffix
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(content)
        tmp_path = tmp.name
    try:
        # for_kb: diagrams with their structure and text boxes' text, which requirement-file parsing leaves out.
        doc = dispatch_by_extension(
            name, tmp_path, languages=ocr_languages or DEFAULT_OCR_LANGUAGES, describe_figure=describe_figure, for_kb=True
        )
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    chunks = chunk_canonical_doc(doc)

    # Extracted ONCE per document, here at ingestion time -- not per
    # scoring call (see this function's own docstring + extract_quality_
    # checklist's docstring for the determinism problem this fixes). Reuses
    # the already-chunked text rather than re-rendering the document a
    # second time. `None` (extraction skipped or failed) is stored
    # as-is -- distinguishable from `[]` (extraction ran, found nothing),
    # see KbVectorStore.get_quality_checklist's own docstring.
    quality_checklist: list[str] | None = None
    # Companion to quality_checklist above -- name -> the document's OWN
    # stated definition/pass-condition text for whichever category names it
    # actually explains (see OrchestratorLlmClient.
    # extract_quality_checklist_definitions's own docstring for why this is
    # a deliberately SEPARATE second pass, keyed off quality_checklist's
    # own already-decided names, rather than a second independent
    # extraction). `getattr` duck-typing (not a required Protocol method)
    # since checklist_client is untyped `object` here and existing test
    # doubles implementing only extract_quality_checklist must keep working
    # unchanged -- same optional-capability convention llm_leveling.py uses
    # for the late-added methods of its clients.
    quality_checklist_definitions: dict[str, str] | None = None
    if checklist_client is not None:
        try:
            full_text = "\n\n".join(chunk.text for chunk in chunks)
            quality_checklist = checklist_client.extract_quality_checklist(
                full_text, user_id=user_id
            )
        except Exception as exc:  # noqa: BLE001 - checklist extraction must never fail an ingest
            logger.warning("Quality-checklist extraction failed for %s: %s", name, exc)
            quality_checklist = None
        definitions_fn = getattr(checklist_client, "extract_quality_checklist_definitions", None)
        if quality_checklist and definitions_fn is not None:
            try:
                quality_checklist_definitions = definitions_fn(
                    full_text, quality_checklist, user_id=user_id
                )
            except Exception as exc:  # noqa: BLE001 - same "enhancement, never a hard dependency" tolerance
                logger.warning(
                    "Quality-checklist definition extraction failed for %s: %s", name, exc
                )
                quality_checklist_definitions = None

    # Embed every chunk BEFORE deleting the file's old chunks or upserting
    # any new one: if embedding fails partway through, the old chunks stay
    # intact and the stored file_hash still reflects the last successfully
    # embedded version, so a retry re-ingests cleanly rather than leaving a
    # partially-overwritten document.
    embedded = [(chunk, embed_client.embed([chunk.text], user_id=user_id)[0]) for chunk in chunks]

    vector_store.delete_file_chunks(user_id, name, item_id)
    for chunk, embedding in embedded:
        vector_store.upsert_chunk(
            chunk_id=f"{item_id}:{name}:{chunk.chunk_index}",
            embedding=embedding,
            text=chunk.text,
            user_id=user_id,
            source_file=name,
            source_id=item_id,
            chunk_index=chunk.chunk_index,
            file_hash=file_hash,
            doc_type=doc_type,
            quality_checklist=quality_checklist,
            quality_checklist_definitions=quality_checklist_definitions,
            retrieval_mode=retrieval_mode,
            parse_version=parse_version,
            ocr_languages=ocr_languages,
        )

    return IngestResult(
        document_name=name,
        driveitem_id=item_id,
        mime_type=None,
        size_bytes=len(content),
        chunks_stored=len(embedded),
        skipped_unchanged=False,
        chunks_in_store=len(embedded),
    )


def ingest_document_from_url(
    url: str,
    user_id: str,
    doc_type: str | None,
    graph_client,
    embed_client,
    vector_store: KbVectorStore,
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    retrieval_mode: str | None = None,
    languages: str | None = None,
) -> IngestResult:
    """Ingests a single document from a SharePoint/OneDrive sharing URL via
    the Microsoft Graph client: validate -> fetch metadata + bytes -> verify
    size/content-type -> skip if unchanged -> parse -> chunk -> embed ->
    store. This handles exactly one document, so any failure (ValueError,
    GraphApiError) propagates to the caller instead of being collected into
    a failures list. `describe_figure`/`checklist_client`/`retrieval_mode`
    -- see _store_document's docstring."""
    validate_share_url(url)

    item = graph_client.get_drive_item(url)
    if item.size > MAX_FILE_SIZE_BYTES:
        raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {item.size}")

    content = graph_client.fetch_content(url)
    if len(content) > MAX_FILE_SIZE_BYTES:
        raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {len(content)}")

    result = _store_document(
        item.name,
        item.id,
        content,
        user_id,
        doc_type,
        embed_client,
        vector_store,
        describe_figure=describe_figure,
        checklist_client=checklist_client,
        retrieval_mode=retrieval_mode,
        languages=languages,
    )
    return result.model_copy(update={"mime_type": item.mime_type, "drive_id": item.drive_id})


def ingest_drive_item(
    drive_id: str,
    item_id: str,
    user_id: str,
    doc_type: str | None,
    graph_client,
    embed_client,
    vector_store: KbVectorStore,
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    retrieval_mode: str | None = None,
    languages: str | None = None,
) -> IngestResult:
    """Ingests one file addressed by drive + item id, the way the batch runner does: the item is looked up and its bytes
    downloaded NOW, with a download link issued for this call (see GraphClient.get_item_by_id), so a file queued long ago
    is not at the mercy of the link it was browsed with. Size is checked from the metadata before downloading and again on
    the bytes. Any failure (ValueError, GraphApiError) propagates to the caller; `describe_figure`/`checklist_client`/
    `retrieval_mode` -- see _store_document's docstring. The file is stored under its bare name, as the single-file route
    does."""
    with _item_lock(user_id, item_id):
        item = graph_client.get_item_by_id(drive_id, item_id)
        if item.is_folder:
            raise ValueError("a folder cannot be added as a document")
        if not item.download_url:
            raise ValueError("no download URL available for this file")
        if item.size > MAX_FILE_SIZE_BYTES:
            raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {item.size}")
        content = graph_client.fetch_child_content(item.download_url)
        if len(content) > MAX_FILE_SIZE_BYTES:
            raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {len(content)}")
        result = _store_document(
            item.name,
            item.id,
            content,
            user_id,
            doc_type,
            embed_client,
            vector_store,
            describe_figure=describe_figure,
            checklist_client=checklist_client,
            retrieval_mode=retrieval_mode,
            languages=languages,
        )
    return result.model_copy(update={"mime_type": item.mime_type})


def ingest_folder_child(
    name: str,
    item_id: str,
    download_url: str,
    doc_type: str | None,
    user_id: str,
    graph_client,
    embed_client,
    vector_store: KbVectorStore,
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    retrieval_mode: str | None = None,
    languages: str | None = None,
) -> IngestResult:
    """Ingests exactly one file the caller already saw via
    browse_shared_folder/browse_subfolder, addressed by its pre-signed Graph
    download URL rather than a sharing URL -- lets a reviewer ingest a
    single file straight from the tree view without that file's own share
    link (browsing alone never produces one). Same fetch -> verify -> store
    pipeline as ingest_folder_from_url's per-child path, for one
    caller-chosen file instead of every child in a folder."""
    content = graph_client.fetch_child_content(download_url)
    if len(content) > MAX_FILE_SIZE_BYTES:
        raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {len(content)}")
    return _store_document(
        name,
        item_id,
        content,
        user_id,
        doc_type,
        embed_client,
        vector_store,
        describe_figure=describe_figure,
        checklist_client=checklist_client,
        retrieval_mode=retrieval_mode,
        languages=languages,
    )


def _ingest_folder_children(
    children: list,
    prefix: str,
    depth: int,
    user_id: str,
    doc_type: str | None,
    graph_client,
    embed_client,
    vector_store: KbVectorStore,
    recursive: bool,
    results: list[FolderIngestFileResult],
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    languages: str | None = None,
) -> None:
    """Processes one folder level's children in place, appending to
    `results`. Files are stored via `_store_document`; folders are
    recursed into (sequential, depth-first) only when `recursive` is set
    and the depth cap hasn't been reached. One file's failure or one
    subfolder's listing failure is caught and recorded as a single failed
    entry — never aborts siblings or the rest of the batch. `describe_figure`
    -- see _store_document's docstring."""
    for child in children:
        relative_path = f"{prefix}{child.name}"
        if child.is_folder:
            if not recursive or depth >= MAX_FOLDER_DEPTH or not child.drive_id:
                continue  # not descended into; see MAX_FOLDER_DEPTH docstring
            try:
                grandchildren = graph_client.list_children_by_id(child.drive_id, child.id)
            except Exception as exc:  # noqa: BLE001 - one subtree's failure must not abort siblings
                results.append(
                    FolderIngestFileResult(
                        file=child.name,
                        status="failed",
                        chunks_stored=0,
                        reason=str(exc),
                        relative_path=relative_path,
                    )
                )
                continue
            _ingest_folder_children(
                grandchildren,
                f"{relative_path}/",
                depth + 1,
                user_id,
                doc_type,
                graph_client,
                embed_client,
                vector_store,
                recursive,
                results,
                describe_figure=describe_figure,
                checklist_client=checklist_client,
                languages=languages,
            )
            continue

        try:
            if child.size > MAX_FILE_SIZE_BYTES:
                raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {child.size}")
            if not child.download_url:
                raise ValueError("no download URL available for this file")

            content = graph_client.fetch_child_content(child.download_url)
            if len(content) > MAX_FILE_SIZE_BYTES:
                raise ValueError(f"file exceeds {MAX_FILE_SIZE_BYTES}-byte limit: {len(content)}")

            result = _store_document(
                child.name,
                child.id,
                content,
                user_id,
                doc_type,
                embed_client,
                vector_store,
                describe_figure=describe_figure,
                checklist_client=checklist_client,
                # The folder route has no per-file mode: re-parsing a file (changed, or ingested by
                # an older parser) must keep the mode it already has, not reset it to retrieval.
                retrieval_mode=vector_store.existing_retrieval_mode(user_id, child.id),
                languages=languages,
            )
            results.append(
                FolderIngestFileResult(
                    file=child.name,
                    status="skipped_unchanged" if result.skipped_unchanged else "ingested",
                    chunks_stored=result.chunks_stored,
                    chunks_in_store=result.chunks_in_store,
                    driveitem_id=child.id,
                    mime_type=child.mime_type,
                    size_bytes=len(content),
                    relative_path=relative_path,
                    drive_id=child.drive_id,
                )
            )
        except Exception as exc:  # noqa: BLE001 - one file's failure must not abort the batch
            results.append(
                FolderIngestFileResult(
                    file=child.name,
                    status="failed",
                    chunks_stored=0,
                    reason=str(exc),
                    relative_path=relative_path,
                )
            )


def ingest_folder_from_url(
    url: str,
    user_id: str,
    doc_type: str | None,
    graph_client,
    embed_client,
    vector_store: KbVectorStore,
    recursive: bool = False,
    describe_figure: Callable[[bytes], str] | None = None,
    checklist_client: object | None = None,
    languages: str | None = None,
) -> FolderIngestResult:
    """Ingests every file inside a shared SharePoint/OneDrive folder.
    Single-level by default; when `recursive` is set, descends into
    subfolders up to MAX_FOLDER_DEPTH (sequential, depth-first — matches
    the non-recursive path's simple per-file isolation, just applied
    per-subtree too). One file's or one subfolder's failure never aborts
    the rest of the batch; each outcome is collected and returned.
    `describe_figure`/`checklist_client` -- see _store_document's docstring."""
    validate_share_url(url)
    children = graph_client.list_folder_children(url)

    results: list[FolderIngestFileResult] = []
    # depth starts at 1 for the root's own children: MAX_FOLDER_DEPTH=5 means
    # a folder found 5 levels down from the root is listed but not descended
    # into (its own children, at depth 6, are never fetched).
    _ingest_folder_children(
        children,
        "",
        1,
        user_id,
        doc_type,
        graph_client,
        embed_client,
        vector_store,
        recursive,
        results,
        describe_figure=describe_figure,
        checklist_client=checklist_client,
        languages=languages,
    )
    return FolderIngestResult(files=results)
