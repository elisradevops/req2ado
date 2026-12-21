"""The study step for the customer code: which column to propose, what the wizard is shown, and what an edit may say."""

from __future__ import annotations

from app.canonical.model import SourceRef, Table, TableCell
from app.leveling.customer_code_pattern import Segment
from app.study.customer_code import check_customer_code, customer_code_details, propose_customer_code, with_proposed_customer_code
from app.study.rulebook import CustomerCodeRule, FileRulebook
from tests.test_customer_code_apply import _doc


def test_the_column_with_codes_inside_other_text_is_proposed_not_the_row_s_own_id() -> None:
    rule = propose_customer_code(_doc())
    assert rule is not None and rule.enabled
    assert rule.column == "Status/owner"
    assert rule.example == "X-ABC-123"


def test_no_column_is_proposed_when_codes_are_rare() -> None:
    doc = _doc()
    doc.tables[0].cells[2][2].text = "Approved"
    doc.tables[0].cells[3][2].text = "Open"
    assert propose_customer_code(doc) is None  # 1 of 3 rows is under half


def test_a_proposal_is_added_once_and_never_to_a_users_own_rulebook() -> None:
    doc = _doc()
    proposed = with_proposed_customer_code(doc, FileRulebook(), source="model")
    assert proposed.customer_code is not None
    assert with_proposed_customer_code(doc, FileRulebook(), source="user").customer_code is None
    off = FileRulebook(customer_code=(CustomerCodeRule("Status/owner", proposed.customer_code.segments, enabled=False)))
    assert with_proposed_customer_code(doc, off, source="model").customer_code.enabled is False  # an off switch stays off


def test_the_wizard_is_shown_every_candidate_with_its_coverage_and_the_rows_without_a_code() -> None:
    rule = propose_customer_code(_doc())
    details = customer_code_details(_doc(), rule)
    assert details["selected"] == {"column": "Status/owner", "enabled": True}
    by_label = {c["label"]: c for c in details["columns"]}
    owner, ids = by_label["Status/owner"], by_label["Requirement ID"]
    assert (owner["rows"], owner["with_code"], owner["identity_like"]) == (3, 2, False)
    assert ids["identity_like"] is True
    assert owner["shape"]["example"] == "X-ABC-123"
    assert owner["shape"]["words"] == "1 letter, dash, 3 letters, dash, 3 digits"
    assert owner["no_code"] == [{"row": 2, "text": "Mechanical\\Open"}] and owner["no_code_more"] == 0
    sample = owner["samples"][0]
    assert sample["text"][sample["start"] : sample["end"]] == "X-ABC-123"


def test_details_without_a_rule_still_list_the_candidates() -> None:
    details = customer_code_details(_doc(), None)
    assert details["selected"] is None and details["columns"]


def test_an_edit_naming_a_column_the_file_does_not_have_is_refused() -> None:
    segments = (Segment("letters", min=1, max=3, case="upper"), Segment("separator", text="-"), Segment("digits", min=1, max=3))
    assert check_customer_code(_doc(), CustomerCodeRule("Status/owner", segments)) is None
    reason = check_customer_code(_doc(), CustomerCodeRule("Owner", segments))
    assert reason is not None and "Owner" in reason
    assert check_customer_code(_doc(), CustomerCodeRule("Owner", segments, enabled=False)) is None  # switched off: nothing to apply


def test_a_table_with_no_heading_row_is_checked_by_its_column_number() -> None:
    from app.canonical.model import SourceRef, Table, TableCell

    segments = (Segment("letters", min=3, max=3, case="upper"), Segment("separator", text="-"), Segment("digits", min=3, max=3))
    source = SourceRef(document_path="x.docx", start_offset=0, end_offset=1)
    doc = _doc()
    doc.tables = [Table(id="T", cells=[[TableCell(text="REQ-001"), TableCell(text="shall a")], [TableCell(text="REQ-002"), TableCell(text="shall b")]], source_ref=source)]
    assert check_customer_code(doc, CustomerCodeRule("Column 1", segments)) is None
    assert check_customer_code(doc, CustomerCodeRule("REQ-001", segments)) is not None  # a data cell is not a heading


# --- the /prestudy route ------------------------------------------------------------------------------------------------------------------------

from types import SimpleNamespace  # noqa: E402
from unittest.mock import patch  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.study.rulebook import rulebook_from_json, rulebook_to_json  # noqa: E402

_client = TestClient(app)


async def _no_client(model, user_id):  # noqa: ANN001, ANN201
    return SimpleNamespace()  # the route sets attributes on it


def _study_route():  # noqa: ANN202
    """The model's own step answers nothing, so what the response holds is the code pass."""
    with patch("app.main._survey_client", _no_client), patch("app.main.prestudy", lambda *a, **k: (FileRulebook(), [])):
        return _client.post("/prestudy", json={"doc": _doc().model_dump(mode="json")})


def test_the_study_route_proposes_the_column_and_shows_the_wizard_every_candidate() -> None:
    response = _study_route()
    body = response.json()
    # "none" is what the model learned; the customer-code pass is code and does not change it, yet its rule is in the rulebook.
    assert response.status_code == 200 and body["source"] == "none"
    rule = rulebook_from_json(body["rulebook"]).customer_code
    assert rule is not None and rule.column == "Status/owner" and rule.enabled
    assert body["details"]["customer_code"]["selected"] == {"column": "Status/owner", "enabled": True}
    assert {c["label"] for c in body["details"]["customer_code"]["columns"]} == {"Requirement ID", "Status/owner"}


def test_a_users_edit_is_never_given_a_proposal_but_still_shows_the_candidates() -> None:
    response = _client.post("/prestudy", json={"doc": _doc().model_dump(mode="json"), "rulebook": rulebook_to_json(FileRulebook())})
    body = response.json()
    assert response.status_code == 200 and body["source"] == "user"
    assert rulebook_from_json(body["rulebook"]).document is None
    assert body["details"]["customer_code"]["selected"] is None and body["details"]["customer_code"]["columns"]


def test_a_users_choice_of_another_column_is_kept_as_theirs() -> None:
    rule = CustomerCodeRule("Requirement ID", propose_customer_code(_doc()).segments, enabled=True)
    raw = rulebook_to_json(FileRulebook(customer_code=rule))
    response = _client.post("/prestudy", json={"doc": _doc().model_dump(mode="json"), "rulebook": raw})
    assert response.status_code == 200
    assert response.json()["details"]["customer_code"]["selected"] == {"column": "Requirement ID", "enabled": True}


def test_an_edit_naming_a_missing_column_is_refused_with_the_reason() -> None:
    rule = CustomerCodeRule("Owner", propose_customer_code(_doc()).segments)
    raw = rulebook_to_json(FileRulebook(customer_code=rule))
    response = _client.post("/prestudy", json={"doc": _doc().model_dump(mode="json"), "rulebook": raw})
    assert response.status_code == 422 and "Owner" in response.json()["detail"]


# --- /customer-code/study: the same pass as code only, for every engine ---------------------------------------------------------------------------


def test_the_code_only_study_needs_no_model_and_answers_the_proposal_and_every_candidate() -> None:
    response = _client.post("/customer-code/study", json={"doc": _doc().model_dump(mode="json")})
    body = response.json()
    assert response.status_code == 200
    assert body["rule"]["column"] == "Status/owner" and body["rule"]["enabled"] is True
    assert {c["label"] for c in body["details"]["columns"]} == {"Requirement ID", "Status/owner"}
    assert body["details"]["selected"] == {"column": "Status/owner", "enabled": True}


def test_each_candidate_carries_the_shape_parts_the_wizard_sends_back_as_the_rule() -> None:
    body = _client.post("/customer-code/study", json={"doc": _doc().model_dump(mode="json")}).json()
    owner = next(c for c in body["details"]["columns"] if c["label"] == "Status/owner")
    rule = {"column": owner["label"], "segments": owner["shape"]["segments"], "example": owner["shape"]["example"], "enabled": True}
    parsed = rulebook_from_json({"customer_code": rule}).customer_code
    assert parsed is not None and parsed.example == "X-ABC-123" and parsed.pattern  # what the browser sends is accepted as is
    assert rule["segments"] == body["rule"]["segments"]


def test_the_code_only_study_has_no_rule_when_no_column_fits() -> None:
    doc = _doc()
    doc.tables[0].cells[2][2].text = "Approved"
    doc.tables[0].cells[3][2].text = "Open"
    body = _client.post("/customer-code/study", json={"doc": doc.model_dump(mode="json")}).json()
    assert body["rule"] is None and body["details"]["selected"] is None


def _revision_history() -> Table:
    """A table that is not a requirements list, with code-shaped cells in an "ID" and a "Date" column."""
    rows = [["ID", "Date", "Change"], ["A-1", "2026-01-01", "First issue"], ["B-2", "2026-02-01", "Added power"], ["C-3", "2026-03-01", "Fixed typo"]]
    cells = [[TableCell(text=t, is_header=(r == 0)) for t in row] for r, row in enumerate(rows)]
    return Table(id="T2", cells=cells, source_ref=SourceRef(document_path="sub.docx", start_offset=90, end_offset=95, page=2))


def test_only_the_requirement_tables_columns_are_offered_not_the_revision_history_s() -> None:
    doc = _doc()
    doc.tables.append(_revision_history())
    labels = [c["label"] for c in customer_code_details(doc, None)["columns"]]
    assert "Status/owner" in labels and "Requirement ID" in labels
    assert "ID" not in labels and "Date" not in labels
    assert propose_customer_code(doc).column == "Status/owner"


def test_a_column_only_a_non_requirement_table_has_is_refused_as_a_customer_code() -> None:
    doc = _doc()
    doc.tables.append(_revision_history())
    segments = (Segment("letters", min=1, max=1, case="upper"), Segment("separator", text="-"), Segment("digits", min=1, max=1))
    assert check_customer_code(doc, CustomerCodeRule("ID", segments)) is not None


def test_a_file_with_no_recognised_requirement_table_still_offers_every_table() -> None:
    doc = _doc()
    doc.tables = [_revision_history()]
    labels = [c["label"] for c in customer_code_details(doc, None)["columns"]]
    assert "ID" in labels
