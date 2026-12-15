"""Short requirement titles (app.leveling.requirement_titles): a model writes them, code keeps only grounded ones, the description never
changes, a failure keeps the extracted titles, and the client asks the model only for requirements it has not answered before."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from app.leveling.requirement_titles import checked_title, statement_of, write_requirement_titles
from app.survey.llm_cache import LlmResponseCache
from app.survey.orchestrator_llm_client import OrchestratorLlmClient
from app.workitem.model import WorkItemType
from tests.test_orchestrator_llm_client import _CountingFakeRedis

GOLD = json.loads((Path(__file__).parent / "fixtures" / "tv_twin" / "tv_gold_tree.json").read_text(encoding="utf-8"))["nodes"]
GOLD_REQUIREMENTS = [n for n in GOLD if n["type"] == "Requirement"]


@pytest.mark.parametrize("gold", GOLD_REQUIREMENTS, ids=lambda n: n["customer_id"] or "uncoded")
def test_every_hand_written_title_of_the_tv_twin_is_grounded_in_its_requirement(gold: dict) -> None:
    assert checked_title(gold["title"], gold["description"].split("\n\n", 1)[0]) == gold["title"]


STATEMENT = "The terrestrial tuner shall receive DVB-T2 broadcasts in the 470 MHz to 694 MHz band."


@pytest.mark.parametrize(
    "title",
    [
        "Smart tuner streams DVB-T2 broadcasts",  # "smart", "streams": words the requirement does not state
        "Tuner shall receive DVB-T2 broadcasts",  # an obligation word
        "tun_1 Terrestrial tuner",  # a code
        "Terrestrial tuner receives DVB-T2 broadcasts in the 470 MHz to 694 MHz band in every case",  # not short
        "",
        None,
    ],
)
def test_a_title_that_is_not_short_clean_and_grounded_is_refused(title: object) -> None:
    assert checked_title(title, STATEMENT) is None


def test_a_full_stop_is_dropped_and_another_form_of_a_word_is_grounded() -> None:
    assert checked_title("Terrestrial tuner receives DVB-T2 broadcasts.", STATEMENT) == "Terrestrial tuner receives DVB-T2 broadcasts"


# Owner probe (2026-11-26): 7 of 121 TV twin requirements kept their whole sentence because code refused the model's title. Titles that
# say the requirement in another form of its own words must pass; a word the requirement does not state must not.
@pytest.mark.parametrize(
    ("statement", "title"),
    [
        ("The receiver shall connect to a home network over Ethernet at 100 Mbit/s.", "Ethernet connection at 100 Mbit/s"),
        ("The television set shall be stored at temperatures from -20 °C to 60 °C.", "Storage from -20 °C to 60 °C"),
        ("The remote shall suppress repeated volume steps while the button is held for longer than 500 ms.", "Volume repeat suppression while held"),
        ("The television set shall operate at altitudes up to 3 000 m.", "Operation at altitudes up to 3000 m"),
        ("The remote shall pair again when the Home and Back keys are held together for 3 s.", "Re-pairing by holding Home and Back for 3 s"),
        ("The television set shall not exceed 70 °C on any surface a user can touch.", "Touchable surfaces not to exceed 70 °C"),
    ],
)
def test_another_form_of_the_requirements_own_words_is_grounded(statement: str, title: str) -> None:
    assert checked_title(title, statement) == title


@pytest.mark.parametrize(
    ("statement", "title"),
    [
        ("The television set shall not exceed 70 °C on any surface a user can touch.", "Maximum surface temperature of 70 °C"),  # new words
        ("The television set shall operate at altitudes up to 3 000 m.", "Operation at altitudes up to 4000 m"),  # another number
        ("The receiver shall play audio description when the broadcaster sends it and the user has turned it on.", "Audio description on request"),
    ],
)
def test_a_word_or_value_the_requirement_does_not_state_is_still_refused(statement: str, title: str) -> None:
    assert checked_title(title, statement) is None


# Owner finding (2026-12-15, job 2aeb811b): 5 of 6 power-supply requirements kept their whole sentence as their title, because a title that
# names what the requirement's own values measure ("voltage" for 18 V to 32 V, "temperature" for degrees Celsius, "range" for from X to Y)
# was refused as ungrounded. Such a word is grounded by the value itself; it states no fact the requirement does not.
@pytest.mark.parametrize(
    ("statement", "title"),
    [
        ("The unit shall accept an input voltage from 18 V to 32 V DC.", "Input voltage range"),
        ("The unit shall withstand 50 V transients lasting up to 50 ms.", "Transient voltage withstand"),
        ("The unit shall withstand 50 V transients lasting up to 50 ms.", "50 V transient duration"),
        ("The unit shall operate between -40 and +71 degrees Celsius.", "Operating temperature range"),
        ("The unit shall deliver 28 V DC within 1 percent at full load.", "Voltage tolerance at full load"),
        ("The television set shall be stored at temperatures from -20 °C to 60 °C.", "Storage temperature range"),
        ("The receiver shall connect to a home network over Ethernet at 100 Mbit/s.", "Ethernet data rate"),
        ("The tuner shall receive in the 470 MHz to 694 MHz band.", "Tuner frequency range"),
        ("The heater shall draw no more than 2 A at 230 V.", "Heater current and voltage"),
        ("The unit shall dissipate at most 15 W.", "Power dissipation"),
        # The model's own titles in the live re-run (job 6d92651f): a value the unit delivers is its output, one it accepts its input; a
        # tolerance within a percentage is its regulation; "provision" is a form of "provide"; "capability" states nothing.
        ("The unit shall deliver 28 V DC within 1 percent at full load.", "Output voltage regulation at full load"),
        ("The unit shall accept an input of 18 V to 32 V DC.", "Input voltage range"),
        ("The unit shall provide one RS-422 serial port.", "RS-422 serial port provision"),
        ("The unit shall withstand 50 V transients lasting up to 50 ms.", "Transient withstand capability"),
    ],
)
def test_a_word_naming_what_the_requirements_own_value_measures_is_grounded(statement: str, title: str) -> None:
    assert checked_title(title, statement) == title


@pytest.mark.parametrize(
    ("statement", "title"),
    [
        ("The unit shall accept the mains supply.", "Input voltage range"),  # no value in volts, no range: both words would be invented
        ("The unit shall operate at altitudes up to 3 000 m.", "Operating temperature range"),  # a length, not a temperature
        ("The unit shall deliver 28 V DC within 1 percent at full load.", "Output current tolerance"),  # volts back voltage, not current
        ("The unit shall accept an input voltage from 18 V to 32 V DC.", "Input voltage range up to 40 V"),  # another number
        ("The unit shall accept an input voltage from 18 V to 32 V DC.", "Wide input voltage range"),  # "wide" is a judgement it does not state
        ("The unit shall report a power-good discrete signal.", "Power-good signal frequency"),  # no frequency stated
        ("The unit shall deliver 28 V DC within 1 percent at full load.", "Input voltage regulation"),  # it delivers 28 V: an output
        ("The unit shall accept an input voltage from 18 V to 32 V DC.", "Output voltage range"),  # it accepts 18 V to 32 V: an input
        ("The unit shall report a power-good discrete signal.", "Power-good signal regulation"),  # no percentage stated
    ],
)
def test_a_measured_word_without_its_value_is_still_refused(statement: str, title: str) -> None:
    assert checked_title(title, statement) is None


def test_a_title_that_only_repeats_its_parents_title_keeps_the_extracted_title() -> None:
    """dsp_6 (probe, 2026-11-26): a requirement under "Picture modes" titled "Picture modes" tells a reader nothing its parent does not."""
    from app.canonical.model import SourceRef
    from app.workitem.model import WorkItemMode, WorkItemNode, WorkItemType

    def node(local_id, kind, parent, title, description):  # noqa: ANN001, ANN202
        ref = SourceRef(document_path="x.pdf", start_offset=0, end_offset=1)
        return WorkItemNode(local_id=local_id, type=kind, parent_local_id=parent, title=title, description=description, source_ref=ref,
                            mode=WorkItemMode.BASELINE, verbatim=kind == WorkItemType.REQUIREMENT)  # fmt: skip

    statement = "The receiver shall offer the picture modes listed below."
    nodes = [node("f", WorkItemType.FEATURE, None, "Picture modes", ""), node("r", WorkItemType.REQUIREMENT, "f", statement, statement)]
    assert write_requirement_titles(nodes, _Titles({"r": "Picture modes"}), []) == 0
    assert nodes[1].title == statement
    assert write_requirement_titles(nodes, _Titles({"r": "Receiver offers the listed picture modes"}), []) == 1


def _requirements():
    from app.canonical.model import SourceRef
    from app.workitem.model import WorkItemMode, WorkItemNode

    def node(local_id: str, text: str):
        return WorkItemNode(
            local_id=local_id,
            type=WorkItemType.REQUIREMENT,
            parent_local_id="f1",
            title=text[:40],
            description=f"{text}\n\nSatisfies:\nSYS_1",
            source_ref=SourceRef(document_path="d.pdf", start_offset=0, end_offset=1),
            fidelity_hash="x",
            identity_hash="y",
            mode=WorkItemMode.BASELINE,
            verbatim=True,
        )

    return [
        node("r1", STATEMENT),
        node("r2", "The remote shall weigh less than 120 g including batteries."),
    ]


class _Titles:
    def __init__(self, answer: dict[str, str] | Exception) -> None:
        self.answer, self.asked = answer, []

    def requirement_titles(self, texts_by_id: dict[str, str], user_id: str | None = None) -> dict[str, dict]:
        self.asked.append(dict(texts_by_id))
        if isinstance(self.answer, Exception):
            raise self.answer
        return {k: {"title": v} for k, v in self.answer.items()}


def test_grounded_titles_are_written_and_an_ungrounded_one_keeps_the_extracted_title() -> None:
    nodes = _requirements()
    before = {n.local_id: (n.title, n.description) for n in nodes}
    client = _Titles({"r1": "Terrestrial tuner receives DVB-T2 broadcasts", "r2": "Lightweight ergonomic remote"})
    warnings: list = []
    assert write_requirement_titles(nodes, client, warnings) == 1
    assert client.asked == [{n.local_id: statement_of(n) for n in nodes}]  # the requirement's text, never its trace
    by_id = {n.local_id: n for n in nodes}
    assert by_id["r1"].title == "Terrestrial tuner receives DVB-T2 broadcasts"
    assert by_id["r2"].title == before["r2"][0]
    assert all(n.description == before[n.local_id][1] for n in nodes)  # the document's words never change
    assert not warnings


def test_a_failed_call_keeps_every_extracted_title_and_says_so() -> None:
    nodes = _requirements()
    titles = [n.title for n in nodes]
    warnings: list = []
    assert write_requirement_titles(nodes, _Titles(RuntimeError("unreachable")), warnings) == 0
    assert [n.title for n in nodes] == titles
    assert [w.kind.value for w in warnings] == ["enhancement_call_failed"]


def test_only_grammar_requirements_get_titles() -> None:
    nodes = _requirements()
    nodes[1].verbatim = False  # built by another path: its title is that path's
    client = _Titles({"r1": "Terrestrial tuner receives DVB-T2 broadcasts"})
    write_requirement_titles(nodes, client, [])
    assert list(client.asked[0]) == ["r1"]


def test_the_client_asks_only_for_requirements_it_has_not_answered() -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        prompt = "\n".join(m["content"] for m in body["messages"])
        sent.append(prompt)
        titles = {"r1": "Terrestrial tuner receives DVB-T2 broadcasts", "r2": "Remote weighs less than 120 g", "r3": "Menu opens quickly"}
        return httpx.Response(200, json={"content": json.dumps({k: {"title": v} for k, v in titles.items() if f'"{k}"' in prompt})})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t", cache=LlmResponseCache(_CountingFakeRedis()))
    client._transport = httpx.MockTransport(handler)
    first = client.requirement_titles({"r1": STATEMENT, "r2": "The remote shall weigh less than 120 g."}, user_id="u1")
    second = client.requirement_titles({"r1": STATEMENT, "r3": "The on-screen menu shall open within 300 ms."}, user_id="u1")
    assert first["r1"]["title"] == second["r1"]["title"] == "Terrestrial tuner receives DVB-T2 broadcasts"
    assert second["r3"]["title"] == "Menu opens quickly"
    sources = [json.loads(p.rsplit("<source>", 1)[1].split("</source>", 1)[0]) for p in sent]
    assert sources == [{"r1": STATEMENT, "r2": "The remote shall weigh less than 120 g."}, {"r3": "The on-screen menu shall open within 300 ms."}]
    assert "shall" in sent[0] and "never translate" in sent[0]  # the prompt's rules travel with the call


# --- /level: both modes write titles for a job; the wizard's preview (no user) does not ------------------------------------------------


@pytest.fixture(scope="module")
def tv_doc(tmp_path_factory):
    import sys

    from app.dispatch import dispatch_by_extension

    sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "tv_twin"))
    from build_tv_twin_pdf import build_twin_spec_pdf

    path, _truth = build_twin_spec_pdf(tmp_path_factory.mktemp("level_titles"))
    return dispatch_by_extension(path.name, str(path))


class _OneTitle:
    """Titles one requirement (tun_1) by its text, as a model would; records who asked."""

    def __init__(self) -> None:
        self.users: list[str | None] = []

    def requirement_titles(self, texts_by_id: dict[str, str], user_id: str | None = None) -> dict[str, dict]:
        self.users.append(user_id)
        return {k: {"title": "Terrestrial tuner receives DVB-T2 broadcasts"} for k, v in texts_by_id.items() if v.startswith(STATEMENT[:40])}


def _level(doc, user: str | None, titles: _OneTitle) -> dict:
    from unittest.mock import patch

    from fastapi.testclient import TestClient

    from app.main import app
    from app.request_identity import USER_ID_HEADER

    async def fake_client(model, user_id):  # noqa: ANN001, ANN202
        return titles

    headers = {USER_ID_HEADER: user} if user else {}
    with patch("app.main._survey_client", fake_client):
        response = TestClient(app).post("/level?mode=baseline", json=doc.model_dump(mode="json"), headers=headers)
    assert response.status_code == 200, response.text
    return {n["customer_id"]: n for n in response.json()["nodes"] if n.get("customer_id")}


def test_a_baseline_job_gets_short_titles(tv_doc) -> None:
    titles = _OneTitle()
    nodes = _level(tv_doc, "user-1", titles)
    assert nodes["tun_1"]["title"] == "Terrestrial tuner receives DVB-T2 broadcasts"
    assert titles.users and set(titles.users) == {"user-1"}


def test_the_wizards_preview_without_a_user_asks_no_model(tv_doc) -> None:
    titles = _OneTitle()
    nodes = _level(tv_doc, None, titles)
    assert not titles.users
    assert nodes["tun_1"]["title"].startswith("The terrestrial tuner shall receive")


def test_a_study_that_says_extract_still_gets_short_titles_for_requirements_that_are_only_a_sentence(tv_doc) -> None:
    """Seen in two studies of the same content (2026-11-29): one answered "write", the other "extract", and the second job's requirements
    kept their whole sentence as their title. The TV twin gives no requirement a title of its own: a title is never the sentence."""
    from app.study.rulebook import DocumentRules, FileRulebook, rulebook_to_json

    doc = tv_doc.model_copy(deep=True)
    doc.rulebook = rulebook_to_json(FileRulebook(document=DocumentRules(requirement_codes=("aud_1", "btn_2", "men_3"), title_policy="extract")))
    titles = _OneTitle()
    nodes = _level(doc, "user-1", titles)
    assert titles.users and nodes["tun_1"]["title"] == "Terrestrial tuner receives DVB-T2 broadcasts"


def test_a_title_the_file_gives_is_kept_when_the_study_says_extract() -> None:
    """Policy "extract" keeps a requirement's own title ("Tuner band"); only a title that is still the requirement's sentence (an obligation
    word in it) is written, whatever the policy."""
    nodes = _requirements()
    nodes[1].title = "Remote weight"
    client = _Titles({"r1": "Terrestrial tuner receives DVB-T2 broadcasts", "r2": "Remote weighs less than 120 g"})
    assert write_requirement_titles(nodes, client, [], grammar_requirements=False) == 1
    assert list(client.asked[0]) == ["r1"]
    assert [n.title for n in nodes] == ["Terrestrial tuner receives DVB-T2 broadcasts", "Remote weight"]


def test_an_answer_with_no_usable_title_keeps_the_extracted_titles_and_says_so() -> None:
    """Seen live (2026-11-26): a local model answered every requirement, but none of the answers could be used. The job kept the long
    titles without a word to the reviewer; it now says so, as a failed call does."""
    nodes = _requirements()
    titles = [n.title for n in nodes]
    warnings: list = []
    client = _Titles({"r1": "Fast digital tuner", "r2": "Lightweight ergonomic remote"})  # neither grounded in its requirement
    assert write_requirement_titles(nodes, client, warnings) == 0
    assert [n.title for n in nodes] == titles
    assert [w.kind.value for w in warnings] == ["enhancement_call_failed"]
    assert warnings[0].node_ids == ["r1", "r2"]


def test_why_titles_were_refused_is_logged_as_numbers_only(caplog) -> None:
    nodes = _requirements()
    client = _Titles({"r1": "Terrestrial tuner receives DVB-T2 broadcasts", "r2": "Lightweight ergonomic remote"})
    with caplog.at_level("INFO", logger="app.leveling.requirement_titles"):
        write_requirement_titles(nodes, client, [])
    lines = [r.getMessage() for r in caplog.records if "Short titles" in r.getMessage()]
    assert lines == ["Short titles: 1 written, 1 kept from the text (ungrounded 1)"]
