import pytest

from app.canonical.model import SourceRef
from app.config import settings
from app.leveling.business_impact import (
    FRAMINGS,
    draft_business_impact,
    eligible_pairs,
    kept_impact,
    section_html,
)
from app.leveling.description_text import description_for_model
from app.workitem.model import WarningKind, WorkItemMode, WorkItemNode, WorkItemType

PURPOSE = "The unit shall report a fault to the operator within 2 seconds so the operator can isolate the failed channel."


def _node(local_id, description=PURPOSE, parent=None, node_type=WorkItemType.REQUIREMENT, title=None):
    return WorkItemNode(
        local_id=local_id,
        parent_local_id=parent,
        type=node_type,
        title=title or local_id,
        description=description,
        source_ref=SourceRef(document_path="x.docx", start_offset=0, end_offset=1),
        mode=WorkItemMode.SURVEY,
        fidelity_hash="fh",
        identity_hash="ih",
    )


GOOD = {
    "impact": "Lets the operator isolate the failed channel quickly, so a fault does not go unhandled.",
    "basis": "so the operator can isolate the failed channel",
}


class _Client:
    def __init__(self, answers=None, fail=False):
        self.answers = answers or {}
        self.fail = fail
        self.calls = []

    def draft_business_impact(self, items_by_id, framing, user_id=None, background=None):
        self.calls.append((items_by_id, framing, background))
        if self.fail:
            raise RuntimeError("model down")
        return {k: self.answers.get(k, GOOD) for k in items_by_id}


def _run(nodes, client, framing="justification", **kw):
    warnings = []
    draft_business_impact(nodes, framing, client, warnings, lambda _t: None, **kw)
    return warnings


def test_a_grounded_draft_is_appended_as_its_own_section_and_never_read_back_as_the_authors_text():
    node = _node("r1")
    warnings = _run([node], _Client())
    assert section_html(GOOD["impact"]) in node.description
    assert node.description.startswith(PURPOSE)
    assert description_for_model(node.description).strip() == PURPOSE
    assert warnings == []


def test_the_field_definition_goes_to_the_model_as_code_written_framing():
    client = _Client()
    _run([_node("r1")], client, framing="impact_assessment")
    assert client.calls[0][1] == FRAMINGS["impact_assessment"]


@pytest.mark.parametrize("framing", [None, "", "description"])
def test_no_known_field_means_nothing_is_drafted(framing):
    client = _Client()
    node = _node("r1")
    _run([node], client, framing=framing)
    assert client.calls == []
    assert node.description == PURPOSE


def test_the_switch_turns_the_step_off(monkeypatch):
    monkeypatch.setattr(settings, "survey_business_impact_enabled", False)
    client = _Client()
    _run([_node("r1")], client)
    assert client.calls == []


def test_who_is_asked_is_decided_by_code():
    lead = _node("lead", description="The unit shall support the following modes:")
    kids = [_node("k1", parent="lead"), _node("k2", parent="lead")]
    short = _node("short", description="Power on.")
    feature = _node("f", node_type=WorkItemType.FEATURE)
    asked = [n.local_id for n, _ in eligible_pairs([lead, *kids, short, feature])]
    assert asked == ["k1", "k2"]


def test_an_item_already_drafted_is_not_asked_again():
    node = _node("r1")
    _run([node], _Client())
    client = _Client()
    _run([node], client)
    assert client.calls == []
    assert node.description.count('data-r2a="impact"') == 1


@pytest.mark.parametrize(
    "answer",
    [
        {"impact": "", "basis": ""},  # the input gives no reason: an empty answer is valid
        {"impact": "Saves the program 4 million dollars.", "basis": "so the operator can isolate the failed channel"},  # invented number
        {"impact": "Keeps the customer satisfied.", "basis": "the customer demanded it in the 2025 review"},  # basis not in the input
        {"impact": GOOD["impact"], "basis": ""},  # no basis at all
        {"impact": PURPOSE, "basis": "so the operator can isolate the failed channel"},  # only restates the requirement
        "not a dict",
    ],
)
def test_an_answer_that_fails_a_check_is_dropped_without_a_warning(answer):
    node = _node("r1")
    warnings = _run([node], _Client({"r1": answer}))
    assert node.description == PURPOSE
    assert warnings == []


def test_a_value_the_requirement_states_may_be_used():
    item = {"text": PURPOSE, "children": [], "tables": [], "ancestors": []}
    answer = {"impact": "A fault reaches the operator within 2 seconds, so the failed channel is isolated in time.", "basis": PURPOSE}
    assert kept_impact(answer, item) is not None


def test_the_ancestors_ground_nothing():
    item = {"text": PURPOSE, "children": [], "tables": [], "ancestors": ["Safety of the 28 V bus"]}
    answer = {"impact": "Protects the 28 V bus.", "basis": "Safety of the 28 V bus"}
    assert kept_impact(answer, item) is None


def test_a_failed_call_is_retried_once_then_warns_and_leaves_the_items_alone():
    client = _Client(fail=True)
    nodes = [_node("r1"), _node("r2")]
    warnings = _run(nodes, client)
    assert len(client.calls) == 2  # the first try and one retry
    assert all(n.description == PURPOSE for n in nodes)
    assert [w.kind for w in warnings] == [WarningKind.ENHANCEMENT_CALL_FAILED]
    assert warnings[0].node_ids == ["r1", "r2"]
    assert warnings[0].detail == {"pass": "business_impact"}


def test_html_in_the_answer_is_escaped():
    node = _node("r1")
    evil = {"impact": "Lets the operator isolate the failed channel <script>x</script>.", "basis": GOOD["basis"]}
    _run([node], _Client({"r1": evil}))
    assert "<script>" not in node.description
    assert "&lt;script&gt;" in node.description


def test_the_background_is_passed_as_context():
    client = _Client()
    _run([_node("r1")], client, background="Program primer.")
    assert client.calls[0][2] == "Program primer."


def test_the_survey_step_drafts_only_when_the_job_names_a_field():
    from types import SimpleNamespace

    from app.leveling.llm_leveling import _draft_impact_step

    doc = SimpleNamespace(tables=[])
    phases = []
    client = _Client()
    node = _node("r1")
    _draft_impact_step([node], doc, client, None, [], progress_callback=lambda p: phases.append(p.phase))
    assert client.calls == [] and phases == []
    _draft_impact_step([node], doc, client, "justification", [], progress_callback=lambda p: phases.append(p.phase))
    assert phases == ["draft_impact"]
    assert 'data-r2a="impact"' in node.description


def test_the_section_shape_is_pinned_with_the_orchestrator():
    # orchestrator/test/description-html.spec.ts parses exactly this literal: change both together.
    text = "Lets the operator isolate a failed channel & keep the bus <up> \"safe\" 'now'."
    assert section_html(text) == (
        '<div data-r2a="impact"><p>Lets the operator isolate a failed channel &amp; keep the bus &lt;up&gt; '
        "&quot;safe&quot; &#x27;now&#x27;.</p></div>"
    )
