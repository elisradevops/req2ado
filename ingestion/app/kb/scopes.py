"""The organisation's knowledge base beside each user's own (owner decision 2026-12-15).

A knowledge base is addressed by a scope key: a user's own is their user id (as it always was); the organisation's is `org:<hash of the ADO
organisation URL>`, made by the orchestrator and sent in the X-Req2Ado-Kb-Org-Scope header. Both are read at scoring.

When they disagree the organisation wins, and the user is told: every personal entry the organisation's overrides is a conflict, reported on
the knowledge-base page and as a warning on the job. Personal pins and removals apply to the user's own categories only; one that touches an
organisation category is ignored and reported the same way."""

from __future__ import annotations

import hashlib
from typing import Literal

from pydantic import BaseModel

from app.kb.profile import Category, KbProfile, _key
from app.kb.rubric import RubricOverrides, apply_overrides

ORG_SCOPE_PREFIX = "org:"

ConflictKind = Literal["category", "pinned", "removed", "type_definition", "glossary", "obligation_form", "document"]


class KbConflict(BaseModel):
    """One personal entry the organisation's overrides: what it is, its name, and both values (None where one side has no value)."""

    kind: ConflictKind
    name: str
    personal: str | None = None
    organisation: str | None = None


def is_org_scope(scope: str | None) -> bool:
    return bool(scope) and scope.startswith(ORG_SCOPE_PREFIX)


def _wordings(category: Category) -> set[str]:
    return {_key(category.name), *(_key(m) for m in category.merged_from)}


def _same(a: str | None, b: str | None) -> bool:
    return " ".join((a or "").split()).casefold() == " ".join((b or "").split()).casefold()


def merged_version(org_version: str, personal_version: str) -> str:
    return hashlib.sha256(f"org.{org_version}|user.{personal_version}".encode()).hexdigest()[:24]


def _empty_personal(org: KbProfile) -> KbProfile:
    return KbProfile(version="none", built_with=org.built_with)


def merge_profiles(
    org: KbProfile,
    org_overrides: RubricOverrides | None,
    personal: KbProfile | None,
    personal_overrides: RubricOverrides | None,
) -> tuple[KbProfile, list[KbConflict]]:
    """The rubric a user of an organisation with a knowledge base is scored with, and what of theirs it overrode.

    `org` is the organisation's stored profile (with categories); `personal` the user's own, or None when they have no knowledge base of
    their own (the built-in rubric is then not added: the organisation's replaces it). The organisation's administrators' pins and removals
    apply to the organisation's categories first."""
    org_effective = apply_overrides(org, org_overrides)
    org_by_wording: dict[str, Category] = {}
    for category in org_effective.categories:
        for wording in _wordings(category):
            org_by_wording.setdefault(wording, category)
    conflicts: list[KbConflict] = []

    # The user's pins and removals: only those on their own categories hold.
    personal_overrides = personal_overrides or RubricOverrides()
    kept_pins = []
    for pin in personal_overrides.pinned:
        org_category = org_by_wording.get(_key(pin.name))
        if org_category is None:
            kept_pins.append(pin)
        elif not _same(pin.pass_condition, org_category.pass_condition):
            conflicts.append(
                KbConflict(
                    kind="pinned",
                    name=pin.name,
                    personal=pin.pass_condition,
                    organisation=org_category.pass_condition,
                )
            )
    kept_removed = []
    for name in personal_overrides.removed:
        org_category = org_by_wording.get(_key(name))
        if org_category is None:
            kept_removed.append(name)
        else:
            conflicts.append(
                KbConflict(kind="removed", name=name, personal=None, organisation=org_category.pass_condition)
            )
    personal_base = personal if personal is not None else _empty_personal(org)
    personal_effective = apply_overrides(
        personal_base, RubricOverrides(pinned=kept_pins, removed=kept_removed)
    )

    categories = list(org_effective.categories)
    for category in personal_effective.categories:
        overlap = next((org_by_wording[w] for w in sorted(_wordings(category)) if w in org_by_wording), None)
        if overlap is None:
            categories.append(category)
        elif not _same(category.pass_condition, overlap.pass_condition):
            conflicts.append(
                KbConflict(
                    kind="category",
                    name=category.name,
                    personal=category.pass_condition,
                    organisation=overlap.pass_condition,
                )
            )

    type_definitions = list(org_effective.type_definitions)
    org_types = {d.item_type: d for d in type_definitions}
    for definition in personal_effective.type_definitions:
        org_definition = org_types.get(definition.item_type)
        if org_definition is None:
            type_definitions.append(definition)
            org_types[definition.item_type] = definition
        elif not _same(definition.text, org_definition.text):
            conflicts.append(
                KbConflict(
                    kind="type_definition",
                    name=definition.item_type,
                    personal=definition.text,
                    organisation=org_definition.text,
                )
            )

    glossary = list(org_effective.glossary)
    org_terms = {_key(t.term): t for t in glossary}
    for term in personal_effective.glossary:
        org_term = org_terms.get(_key(term.term))
        if org_term is None:
            glossary.append(term)
            org_terms[_key(term.term)] = term
        elif not _same(term.definition, org_term.definition):
            conflicts.append(
                KbConflict(
                    kind="glossary", name=term.term, personal=term.definition, organisation=org_term.definition
                )
            )

    # How an obligation is stated is one decision for the whole text: the organisation's, when it states one.
    obligation_forms = list(org_effective.obligation_forms)
    if obligation_forms:
        org_texts = {_key(r.text) for r in obligation_forms}
        for form in personal_effective.obligation_forms:
            if _key(form.text) not in org_texts:
                conflicts.append(
                    KbConflict(
                        kind="obligation_form",
                        name=form.text,
                        personal=form.text,
                        organisation="; ".join(r.text for r in obligation_forms),
                    )
                )
    else:
        obligation_forms = list(personal_effective.obligation_forms)

    rules = list(org_effective.rules)
    seen_rules = {_key(r.text) for r in rules}
    for rule in personal_effective.rules:
        if _key(rule.text) not in seen_rules:
            rules.append(rule)
            seen_rules.add(_key(rule.text))

    standard_requires = list(org_effective.standard_requires)
    seen_required = {r.name for r in standard_requires}
    standard_requires += [r for r in personal_effective.standard_requires if r.name not in seen_required]

    merged = org_effective.model_copy(
        update={
            "version": merged_version(org_effective.version, personal_effective.version),
            "source": "kb",
            "docs": [*org_effective.docs, *personal_effective.docs],
            "categories": categories,
            "type_definitions": type_definitions,
            "rules": rules,
            "glossary": glossary,
            "obligation_forms": obligation_forms,
            "standard_requires": standard_requires,
            "conflicts": [*org_effective.conflicts, *personal_effective.conflicts],
            "truncated": org_effective.truncated or personal_effective.truncated,
            "degraded": org.degraded or (personal.degraded if personal is not None else False),
        }
    )
    return merged, conflicts


def organisation_wordings(org: KbProfile, org_overrides: RubricOverrides | None) -> set[str]:
    """Every wording of the organisation's categories (after its administrators' pins and removals): the rubric view marks them."""
    words: set[str] = set()
    for category in apply_overrides(org, org_overrides).categories:
        words |= _wordings(category)
    return words


Scope = Literal["personal", "organisation"]


class TwoScopeKbReader:
    """The user's knowledge base and the organisation's, read as one: what scoring, chat and the rewrite check read (query, the document
    lists, a document's text, its quality checklist). Hits and documents carry their `scope`, so a citation can say where it came from.

    Built per request, only when the organisation knowledge base is on and the orchestrator sent the organisation's scope; every other run
    reads the store itself, exactly as before. Callers keep passing the user's id: it names the personal side, the organisation's is fixed
    here. Anything not listed here (writes) is not available, on purpose: nothing written during scoring may land in the organisation's."""

    def __init__(self, store, org_scope: str) -> None:
        self._store = store
        self._org_scope = org_scope
        # Each side's document names, read once: the reader lives for one request, and every lookup by name needs them.
        self._names: dict[str, list[str]] = {}

    def _documents(self, key: str) -> list[str]:
        if key not in self._names:
            self._names[key] = list(self._store.list_documents(key))
        return self._names[key]

    def _shadowed(self, user_id: str) -> set[str]:
        """The user's own documents the organisation's hold too: the organisation's copy is the one read (it wins, as every conflict does)."""
        return set(self._documents(user_id)) & set(self._documents(self._org_scope))

    def _sides(self, user_id: str) -> list[tuple[str, Scope]]:
        return [(self._org_scope, "organisation"), (user_id, "personal")]

    def query(self, user_id: str, embedding: list[float], top_k: int) -> list[dict]:
        shadowed = self._shadowed(user_id)
        hits: list[dict] = []
        for key, scope in self._sides(user_id):
            hits += [
                {**hit, "scope": scope}
                for hit in self._store.query(key, embedding, top_k)
                if scope == "organisation" or hit.get("source_file") not in shadowed
            ]
        # Nearest first across both, as KbVectorStore.query orders one collection; the caller's round-robin then spreads the slots.
        return sorted(hits, key=lambda hit: hit["distance"])[:top_k]

    def list_documents(self, user_id: str) -> list[str]:
        return sorted({*self._documents(user_id), *self._documents(self._org_scope)})

    def list_always_include_documents(self, user_id: str) -> list[str]:
        shadowed = self._shadowed(user_id)
        names: list[str] = list(self._store.list_always_include_documents(self._org_scope))
        names += [n for n in self._store.list_always_include_documents(user_id) if n not in names and n not in shadowed]
        return names

    def scope_of(self, user_id: str, source_file: str) -> Scope | None:
        """Where a document named so is read from: the organisation's when it holds it (also when the user holds a copy too: the
        organisation's wins, and document_conflicts reports it), else the user's own."""
        for key, scope in self._sides(user_id):
            if source_file in self._documents(key):
                return scope
        return None

    def document_conflicts(self, user_id: str) -> list[KbConflict]:
        """Each of the user's own documents the organisation's knowledge base holds too: only the organisation's copy is read."""
        return [
            KbConflict(kind="document", name=name, personal="your copy", organisation="the organisation's copy")
            for name in sorted(self._shadowed(user_id))
        ]

    def _key_for(self, user_id: str, source_file: str) -> str:
        return self._org_scope if self.scope_of(user_id, source_file) == "organisation" else user_id

    def get_document(self, user_id: str, source_file: str) -> tuple[str | None, bool]:
        return self._store.get_document(self._key_for(user_id, source_file), source_file)

    def get_quality_checklist(self, user_id: str, source_file: str) -> list[str] | None:
        return self._store.get_quality_checklist(self._key_for(user_id, source_file), source_file)

    def get_quality_checklist_definitions(self, user_id: str, source_file: str) -> dict[str, str] | None:
        return self._store.get_quality_checklist_definitions(self._key_for(user_id, source_file), source_file)


class ActingAs:
    """A model client whose calls run as `actor` whatever user they name: the organisation's knowledge base is stored under its scope,
    but embedding it, reading its checklists and building its profile go through the model connection of the administrator who changed
    it (the orchestrator has none for the organisation). Only a call that names a user (`user_id=`) is changed."""

    def __init__(self, client, actor: str) -> None:
        self._client = client
        self._actor = actor

    def __getattr__(self, name: str):
        attribute = getattr(self._client, name)  # a missing optional method stays missing (callers probe with getattr)
        if not callable(attribute):
            return attribute

        def call(*args, **kwargs):
            if "user_id" in kwargs:
                kwargs["user_id"] = self._actor
            return attribute(*args, **kwargs)

        return call
