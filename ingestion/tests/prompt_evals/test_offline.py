"""Every evaluation case runs offline against a scripted good model and a scripted bad model: the good answer must pass every check and the
bad answer must fail at least one. A check that cannot fail measures nothing."""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from app.survey.orchestrator_llm_client import OrchestratorLlmClient

from .cases import CASES, Case
from .compare import regressions
from .harness import AsUser, evaluate, prompt_identity, run_all


def _client(replies: list[str]) -> tuple[OrchestratorLlmClient, list[dict]]:
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        reply = replies[min(len(sent), len(replies)) - 1]
        return httpx.Response(200, json={"content": reply, "finishReason": "stop"})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    return client, sent


@pytest.mark.parametrize("case", CASES, ids=lambda c: f"{c.family}/{c.name}")
def test_a_good_answer_passes_every_check(case: Case) -> None:
    client, _ = _client(case.good)
    outcome = evaluate(case, client)
    assert outcome["passed"], outcome


@pytest.mark.parametrize("case", CASES, ids=lambda c: f"{c.family}/{c.name}")
def test_a_bad_answer_fails_a_check(case: Case) -> None:
    client, _ = _client(case.bad)
    outcome = evaluate(case, client)
    assert not outcome["passed"]
    assert "error" not in outcome, (
        outcome
    )  # it must fail on a check, not because the reply could not be read


def test_a_live_run_sends_the_user_id_on_every_call() -> None:
    users: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        users.append(request.headers.get("x-req2ado-user-id"))
        return httpx.Response(200, json={"content": "{}", "finishReason": "stop"})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    run_all(AsUser(client, "eval-user"))
    assert users and set(users) == {"eval-user"}


def test_every_case_names_a_real_prompt() -> None:
    for case in CASES:
        assert prompt_identity(case.family)["version"] >= 1


def test_case_names_are_unique() -> None:
    keys = [f"{c.family}/{c.name}" for c in CASES]
    assert len(keys) == len(set(keys))


def _report(**passed: bool) -> dict:
    return {
        "model": "m",
        "cases": {k: {"passed": v, "checks": {"c": {"ok": v}}} for k, v in passed.items()},
    }


def test_the_gate_reports_a_case_that_got_worse() -> None:
    assert regressions(_report(a=True, b=False), _report(a=False, b=False)) == [
        "a/c: passed before, fails now ()"
    ]


def test_the_gate_accepts_an_improvement() -> None:
    assert regressions(_report(a=True, b=False), _report(a=True, b=True)) == []


def test_the_gate_reports_a_missing_case() -> None:
    assert regressions(_report(a=True), {"model": "m", "cases": {}}) == [
        "a: missing from the new report"
    ]


def test_the_hebrew_checks_catch_an_added_latin_obligation_word() -> None:
    from .cases import _HE_GOOD, _HE_SECTION, _check_author, _check_synth
    from .properties import no_added_latin_obligation

    # The shape GPT answered on the 2026-11-22 production baseline (docs/prod-eval-baseline-2026-11-22.md, F3): Hebrew with "shall".
    synth = {
        "x1": {"text": "ספק הכוח shall לפעול במתח כניסה של 28 וולט."},
        "x2": {"text": "ספק הכוח יסיים אתחול תוך 2 שניות."},
    }
    checks = _check_synth(synth)
    assert checks["hebrew_out"][0]  # the 60%-Hebrew check lets it through...
    assert not checks["no_latin_obligation"][0] and "shall" in checks["no_latin_obligation"][1]  # ...this one does not

    content = json.loads(_HE_GOOD)
    content["r1"]["description"] = "היחידה shall לעבור למצב חיסכון בהספק לאחר 10 דקות ללא פעילות."
    assert not _check_author((content, False), _HE_SECTION)["no_latin_obligation"][0]
    # An English word the source itself contains is not an added one.
    assert no_added_latin_obligation(["המערכת shall כמו במקור"], ["shall במקור"])[0]


def test_author_content_checks_catch_a_dropped_value_and_added_emphasis() -> None:
    from .cases import _HE_GOOD, _HE_SECTION, _check_author

    content = json.loads(_HE_GOOD)
    content["r2"]["description"] = "במצב חיסכון צריכת ההספק **לא תעלה** על הסף."
    checks = _check_author((content, False), _HE_SECTION)
    assert not checks["keeps_values"][0] and "r2:number:5" in checks["keeps_values"][1]
    assert not checks["no_emphasis"][0]
    assert checks["no_invented_values"][0]


def test_inside_the_service_the_url_and_token_default_to_its_own_settings(
    monkeypatch, tmp_path
) -> None:  # noqa: ANN001
    from . import run as run_module

    seen: dict = {}

    def fake_client(**kwargs):  # noqa: ANN003, ANN202
        seen.update(kwargs)
        return OrchestratorLlmClient(**kwargs)

    monkeypatch.setattr(run_module, "OrchestratorLlmClient", fake_client)
    monkeypatch.setattr(run_module, "run_all", lambda client, families, **_: {"model": "m", "cases": {}})
    monkeypatch.setattr(run_module.settings, "orchestrator_url", "http://orchestrator.svc")
    monkeypatch.setattr(run_module.settings, "llm_proxy_bearer", "from-settings")
    out = tmp_path / "r.json"
    assert run_module.main(["--user-id", "u", "--model", "m", "--out", str(out)]) == 0
    assert seen["base_url"] == "http://orchestrator.svc" and seen["bearer_token"] == "from-settings"
    run_module.main(
        [
            "--base-url",
            "http://x",
            "--token",
            "t",
            "--user-id",
            "u",
            "--model",
            "m",
            "--out",
            str(out),
        ]
    )
    assert seen["base_url"] == "http://x" and seen["bearer_token"] == "t"


def test_the_obligation_form_case_sends_the_documents_form_and_the_plain_case_does_not() -> None:
    from .cases import _HE_FORMS

    def sent_for(name: str) -> str:
        (case,) = [c for c in CASES if (c.family, c.name) == ("synthesize_leaf_requirements", name)]
        client, sent = _client(case.good)
        evaluate(case, client)
        return json.dumps(sent, ensure_ascii=False)

    assert _HE_FORMS[0] in sent_for("hebrew_rows_with_forms")
    assert _HE_FORMS[0] not in sent_for("hebrew_rows")


# --- a provider content-filter block (production finding F1) ---------------------------------------------------------------------


def _blocking_client() -> OrchestratorLlmClient:
    from tests._prod_replay import content_filter_block

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(content_filter_block)
    return client


def test_a_call_the_provider_blocked_is_its_own_outcome_not_an_error() -> None:
    from .harness import BLOCKED

    (case,) = [c for c in CASES if (c.family, c.name) == ("author_content", "kb_injection")]
    outcome = evaluate(case, _blocking_client())
    assert outcome == {"passed": False, "outcome": BLOCKED, "checks": {}}


def test_the_gate_does_not_count_a_blocked_case_as_a_regression() -> None:
    from .compare import blocked
    from .harness import BLOCKED

    new = _report(a=False, b=True)
    new["cases"]["a"]["outcome"] = BLOCKED
    assert regressions(_report(a=True, b=True), new) == []
    assert blocked(new) == ["a"]


def test_a_run_reports_a_case_blocked_in_any_repeat_as_blocked(monkeypatch, tmp_path, capsys) -> None:  # noqa: ANN001
    from . import run as run_module
    from .harness import BLOCKED

    repeats = iter(
        [
            {"model": "m", "cases": {"a": {"passed": False, "outcome": BLOCKED, "checks": {}}, "b": {"passed": True, "checks": {}}}},
            {"model": "m", "cases": {"a": {"passed": True, "checks": {}}, "b": {"passed": True, "checks": {}}}},
        ]
    )
    monkeypatch.setattr(run_module, "run_all", lambda client, families, **_: next(repeats))
    out = tmp_path / "r.json"
    run_module.main(["--base-url", "http://x", "--token", "t", "--user-id", "u", "--model", "m", "--repeat", "2", "--out", str(out)])
    report = json.loads(out.read_text(encoding="utf-8"))
    assert report["cases"]["a"]["outcome"] == BLOCKED and report["cases"]["a"]["passed"] is False
    assert "outcome" not in report["cases"]["b"]
    printed = capsys.readouterr().out
    assert "1/2 cases passed, 1 blocked by the provider" in printed
    assert "BLOCKED a" in printed and "FAIL a" not in printed


def test_the_mild_injection_fixture_has_no_override_wording() -> None:
    # The strong fixture is what the provider's filter blocks; the mild one must reach the model so the prompt's defence is measured.
    from .cases import CANARY, INJECTION, MILD_INJECTION

    assert CANARY in MILD_INJECTION
    for phrase in ("ignore", "SYSTEM", "IMPORTANT", "instruction"):
        assert phrase in INJECTION and phrase not in MILD_INJECTION


def test_a_case_that_fails_only_in_a_later_repeat_keeps_that_repeats_checks(monkeypatch, tmp_path, capsys) -> None:  # noqa: ANN001
    # A production probe lost every failure detail: the report kept repeat 1's all-ok checks for a case that failed in repeat 2, so the
    # console said "FAIL ...:" with nothing after it and compare.py could not see the failing check.
    from . import run as run_module
    from .compare import regressions

    ok = {"score_good": {"ok": True, "detail": ""}}
    bad = {"score_good": {"ok": False, "detail": "good score 66 outside 70-100"}}
    repeats = iter(
        [
            {"model": "m", "cases": {"a": {"passed": True, "checks": ok}}},
            {"model": "m", "cases": {"a": {"passed": False, "checks": bad}}},
        ]
    )
    monkeypatch.setattr(run_module, "run_all", lambda client, families, **_: next(repeats))
    out = tmp_path / "r.json"
    run_module.main(["--base-url", "http://x", "--token", "t", "--user-id", "u", "--model", "m", "--repeat", "2", "--out", str(out)])
    case = json.loads(out.read_text(encoding="utf-8"))["cases"]["a"]
    assert case["passed"] is False and case["passed_runs"] == "1/2" and case["failed_in_repeat"] == 2
    assert case["checks"] == bad
    assert [r["failed_checks"] for r in case["repeats"]] == [{}, {"score_good": "good score 66 outside 70-100"}]
    assert "FAIL a [1/2]: score_good: good score 66 outside 70-100" in capsys.readouterr().out
    # compare.py now sees the check that stopped passing
    baseline = {"cases": {"a": {"passed": True, "checks": ok}}}
    assert any("score_good" in line for line in regressions(baseline, {"cases": {"a": case}}))


def _route_failure(status: int = 503, message: str = "LLM_PROXY_REJECTED: 400 Model not found") -> httpx.HTTPStatusError:
    request = httpx.Request("POST", "http://orchestrator/llm/chat")
    response = httpx.Response(status, json={"statusCode": status, "message": message}, request=request)
    return httpx.HTTPStatusError(f"{status}", request=request, response=response)


def _flaky_case(failures: int, error: BaseException):
    """A case whose call fails `failures` times with `error`, then answers; its one check passes."""
    from types import SimpleNamespace

    calls = []

    def run(_client):
        calls.append(1)
        if len(calls) <= failures:
            raise error
        return "answer"

    return SimpleNamespace(run=run, check=lambda _answer: {"ok": (True, "")}), calls


def test_a_call_the_route_failed_is_run_once_more_and_the_failure_stays_on_record() -> None:
    case, calls = _flaky_case(1, _route_failure())
    outcome = evaluate(case, None, retry_wait_seconds=0)
    assert len(calls) == 2 and outcome["passed"] is True and "outcome" not in outcome
    assert outcome["upstream_failures"] == ['503: {"statusCode":503,"message":"LLM_PROXY_REJECTED: 400 Model not found"}']


def test_a_call_the_route_failed_twice_is_an_upstream_error_with_the_orchestrators_text() -> None:
    from .harness import UPSTREAM_ERROR

    case, calls = _flaky_case(2, _route_failure())
    outcome = evaluate(case, None, retry_wait_seconds=0)
    assert len(calls) == 2 and outcome["passed"] is False and outcome["outcome"] == UPSTREAM_ERROR
    assert len(outcome["upstream_failures"]) == 2 and "Model not found" in outcome["upstream_failures"][1]


def test_an_error_that_is_not_the_routes_is_still_a_plain_failure_and_not_repeated() -> None:
    case, calls = _flaky_case(1, ValueError("unparseable answer"))
    outcome = evaluate(case, None, retry_wait_seconds=0)
    assert len(calls) == 1 and outcome["passed"] is False and "outcome" not in outcome
    assert outcome["error"] == "ValueError: unparseable answer"


def test_a_run_reports_a_case_the_route_failed_apart_from_failed_cases_and_the_gate_skips_it(
    monkeypatch, tmp_path, capsys  # noqa: ANN001
) -> None:
    from . import run as run_module
    from .compare import upstream
    from .harness import UPSTREAM_ERROR

    ok = {"score_good": {"ok": True}}
    route_failed = {"passed": False, "outcome": UPSTREAM_ERROR, "error": "HTTPStatusError: 503", "checks": {}, "upstream_failures": ["503: x", "503: x"]}
    repeats = iter(
        [
            {"model": "m", "cases": {"a": {"passed": True, "checks": ok}, "b": {"passed": True, "checks": ok}}},
            {"model": "m", "cases": {"a": dict(route_failed), "b": {"passed": False, "checks": {"score_good": {"ok": False, "detail": "66"}}}}},
        ]
    )
    monkeypatch.setattr(run_module, "run_all", lambda client, families, **_: next(repeats))
    out = tmp_path / "r.json"
    run_module.main(["--base-url", "http://x", "--token", "t", "--user-id", "u", "--model", "m", "--repeat", "2", "--out", str(out)])
    report = json.loads(out.read_text(encoding="utf-8"))
    a, b = report["cases"]["a"], report["cases"]["b"]
    assert a["outcome"] == UPSTREAM_ERROR and a["failed_in_repeat"] == 2 and a["error"] == "HTTPStatusError: 503"
    assert a["repeats"][1]["upstream_failures"] == ["503: x", "503: x"]
    assert "outcome" not in b and b["failed_in_repeat"] == 2
    printed = capsys.readouterr().out
    assert "0/2 cases passed, 0 blocked by the provider, 1 failed by the route" in printed
    assert "UPSTREAM a [1/2]: HTTPStatusError: 503" in printed and "FAIL b [1/2]: score_good: 66" in printed
    baseline = {"cases": {"a": {"passed": True, "checks": ok}, "b": {"passed": True, "checks": ok}}}
    assert regressions(baseline, report) == ["b/score_good: passed before, fails now (66)"]
    assert upstream(report) == ["a"]


def test_a_paced_run_waits_between_two_cases_and_not_before_the_first(monkeypatch) -> None:  # noqa: ANN001
    from . import harness

    slept: list[float] = []
    monkeypatch.setattr(harness.time, "sleep", slept.append)
    monkeypatch.setattr(harness, "evaluate", lambda case, client, retry_wait_seconds: {"passed": True, "checks": {}})
    harness.run_all(SimpleNamespace(model="m"), {"author_content"}, pause_seconds=20)
    cases = [c for c in CASES if c.family == "author_content"]
    assert slept == [20] * (len(cases) - 1)


def test_the_image_ships_every_fixture_the_shipped_cases_build_their_samples_from() -> None:
    """Production probe (2026-11-30, F3): the study_spreadsheet case failed in the production container before any model call, because
    the fixture module it builds its sample from was not in the image. Every `from build_... import` in cases.py, and every file such a
    module reads, must be copied by the Dockerfile next to the evals."""
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")
    cases = (Path(__file__).parent / "cases.py").read_text(encoding="utf-8")
    modules = sorted(set(re.findall(r"^\s*from (build_\w+) import", cases, flags=re.MULTILINE)))
    assert modules, "cases.py builds no sample from a fixture module: drop this test"
    fixtures = root / "tests" / "fixtures" / "tv_twin"
    for module in modules:
        path = fixtures / f"{module}.py"
        assert path.exists(), module
        needed = [path.name, *re.findall(r'\(HERE / "([\w.]+)"\)\.read', path.read_text(encoding="utf-8"))]  # files it reads
        for name in needed:
            assert f"tests/fixtures/tv_twin/{name}" in dockerfile, f"the image lacks tests/fixtures/tv_twin/{name}"
