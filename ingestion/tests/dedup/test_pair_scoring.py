import json

import httpx
import pytest

from app.dedup.pair_scoring import load_text_pairs, ollama_embedder, score_pairs


def fake_embed(texts: list[str]) -> list[list[float]]:
    # One axis per word the tests use, so similarity is easy to predict.
    vocab = ["drop", "volt", "usb"]
    return [[float(word in text) for word in vocab] or [0.0] for text in texts]


def row(a: str, b: str, label: int, **extra) -> dict:
    return {"a": a, "b": b, "label": label, **extra}


def test_identical_meaning_scores_one_and_unrelated_scores_zero() -> None:
    scored = score_pairs([row("survive a drop", "withstand a drop", 1), row("a drop", "18 volt supply", 0)], fake_embed)

    assert scored[0]["score"] == pytest.approx(1.0)
    assert scored[1]["score"] == pytest.approx(0.0)


def test_each_scored_row_keeps_its_label_language_and_source_for_the_evaluation() -> None:
    scored = score_pairs([row("a drop", "a drop", 1, lang="he", source="draft")], fake_embed)

    assert scored[0] == {"score": pytest.approx(1.0), "label": 1, "lang": "he", "source": "draft", "case": ""}


def test_a_title_is_blended_with_the_text_like_the_real_check() -> None:
    # title says "usb" for both, text says drop vs volt: the blend moves the score off the text-only value
    plain = score_pairs([row("a drop", "a volt", 0)], fake_embed)[0]["score"]
    blended = score_pairs([row("a drop", "a volt", 0, title_a="usb", title_b="usb")], fake_embed)[0]["score"]

    assert plain == pytest.approx(0.0)
    assert blended > 0.4


def test_every_text_is_embedded_in_one_call_not_one_per_pair() -> None:
    calls: list[int] = []

    def counting(texts: list[str]) -> list[list[float]]:
        calls.append(len(texts))
        return fake_embed(texts)

    score_pairs([row("a drop", "a drop", 1), row("a volt", "a usb", 0)], counting)

    assert len(calls) == 1


def test_load_text_pairs_reads_jsonl_and_skips_blank_lines(tmp_path) -> None:
    path = tmp_path / "pairs.jsonl"
    path.write_text(json.dumps(row("x", "y", 1, lang="he")) + "\n\n" + json.dumps(row("p", "q", 0)) + "\n", encoding="utf-8")

    rows = load_text_pairs(path)

    assert [r["label"] for r in rows] == [1, 0]
    assert rows[0]["lang"] == "he"


def test_load_text_pairs_names_the_line_it_cannot_use(tmp_path) -> None:
    path = tmp_path / "pairs.jsonl"
    path.write_text(json.dumps(row("x", "y", 1)) + "\n" + json.dumps({"a": "only one side", "label": 0}) + "\n", encoding="utf-8")

    with pytest.raises(ValueError, match="line 2"):
        load_text_pairs(path)


def test_the_ollama_embedder_posts_model_and_input_with_the_bearer_key_and_batches_the_texts() -> None:
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen.append({"auth": request.headers.get("authorization"), "url": str(request.url), "model": body["model"], "n": len(body["input"])})
        return httpx.Response(200, json={"embeddings": [[1.0, 0.0] for _ in body["input"]]})

    embed = ollama_embedder("http://host:3000", "/ollama/api/embed", "bge-m3:latest", "sk-key", batch_size=2, transport=httpx.MockTransport(handler))

    vectors = embed(["a", "b", "c"])

    assert len(vectors) == 3
    assert [call["n"] for call in seen] == [2, 1]
    assert seen[0] == {"auth": "Bearer sk-key", "url": "http://host:3000/ollama/api/embed", "model": "bge-m3:latest", "n": 2}


def test_the_ollama_embedder_says_what_went_wrong_instead_of_returning_a_short_list() -> None:
    embed = ollama_embedder("http://host:3000", "/ollama/api/embed", "bge-m3:latest", None, transport=httpx.MockTransport(lambda request: httpx.Response(404, text="model not found")))

    with pytest.raises(RuntimeError, match="404"):
        embed(["a"])



def test_the_title_weight_is_a_measurement_choice_and_zero_is_the_text_alone() -> None:
    # Same title, different text: the title's share is what makes them look alike.
    pair = [row("a drop", "a volt", 0, title_a="usb", title_b="usb")]
    text_only = score_pairs(pair, fake_embed, title_weight=0.0)[0]["score"]
    quarter = score_pairs(pair, fake_embed, title_weight=0.25)[0]["score"]
    half = score_pairs(pair, fake_embed, title_weight=0.5)[0]["score"]
    assert text_only == pytest.approx(score_pairs([row("a drop", "a volt", 0)], fake_embed)[0]["score"])
    assert text_only < quarter < half
    assert half == pytest.approx(score_pairs(pair, fake_embed)[0]["score"])  # 0.5 stays the default, as in the real check


@pytest.mark.parametrize("weight", [-0.1, 1.5])
def test_a_title_weight_outside_zero_to_one_is_refused(weight: float) -> None:
    with pytest.raises(ValueError):
        score_pairs([row("a drop", "a drop", 1)], fake_embed, title_weight=weight)


def test_the_script_reports_every_title_weight_from_one_embedding_pass(tmp_path, monkeypatch, capsys) -> None:
    import importlib.util
    from pathlib import Path

    spec = importlib.util.spec_from_file_location("dedup_score_pairs", Path(__file__).resolve().parents[2] / "scripts" / "dedup_score_pairs.py")
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    calls: list[list[str]] = []

    def embedder(*_args, **_kwargs):
        def embed(texts: list[str]) -> list[list[float]]:
            calls.append(texts)
            return fake_embed(texts)

        return embed

    monkeypatch.setattr(script, "ollama_embedder", embedder)
    monkeypatch.setenv("EMBED_BASE_URL", "http://embed.invalid")
    monkeypatch.setenv("EMBED_MODEL", "fake")
    pairs = tmp_path / "pairs.jsonl"
    pairs.write_text(
        "\n".join(json.dumps(r) for r in [row("a drop", "a drop", 1, title_a="usb", title_b="usb"), row("a drop", "a volt", 0, title_a="usb", title_b="usb")]),
        encoding="utf-8",
    )

    assert script.main([str(pairs), "--title-weight", "0.5", "--title-weight", "0.25", "--title-weight", "0"]) == 0
    out = capsys.readouterr().out
    assert "title weight 0.50" in out and "title weight 0.25" in out and "title weight 0.00 (text only)" in out
    assert len(calls) == 1  # every weight is scored on the same vectors


def test_the_synthetic_titled_pair_set_loads_and_has_both_labels() -> None:
    from pathlib import Path

    rows = load_text_pairs(Path(__file__).resolve().parents[2] / "scripts" / "samples" / "dedup_pairs_synthetic_titled.jsonl")
    assert {r["label"] for r in rows} == {0, 1}
    assert all("title_a" in r and "title_b" in r for r in rows)


def test_the_script_can_embed_through_the_orchestrator_route_for_one_user(tmp_path, monkeypatch, capsys) -> None:
    import importlib.util
    from pathlib import Path

    spec = importlib.util.spec_from_file_location("dedup_score_pairs_orch", Path(__file__).resolve().parents[2] / "scripts" / "dedup_score_pairs.py")
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    seen: list[tuple[list[str], str | None]] = []

    class FakeClient:
        def __init__(self, base_url: str, bearer_token: str) -> None:
            pass

        def embed(self, texts: list[str], user_id: str | None = None) -> list[list[float]]:
            seen.append((texts, user_id))
            return fake_embed(texts)

    monkeypatch.setattr(script, "OrchestratorEmbedClient", FakeClient)
    monkeypatch.delenv("EMBED_BASE_URL", raising=False)
    pairs = tmp_path / "pairs.jsonl"
    pairs.write_text("\n".join(json.dumps(r) for r in [row("a drop", "a drop", 1), row("a drop", "a volt", 0)]), encoding="utf-8")

    assert script.main([str(pairs), "--via-orchestrator", "--user-id", "u1"]) == 0
    assert seen and all(user == "u1" for _, user in seen)
    assert script.main([str(pairs), "--via-orchestrator"]) == 2  # a user is required on that route


def test_the_script_reports_an_unreachable_route_as_an_error_not_a_traceback(tmp_path, monkeypatch, capsys) -> None:
    import importlib.util
    from pathlib import Path

    spec = importlib.util.spec_from_file_location("dedup_score_pairs_down", Path(__file__).resolve().parents[2] / "scripts" / "dedup_score_pairs.py")
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)

    class Down:
        def __init__(self, *args) -> None:
            pass

        def embed(self, texts, user_id=None):
            raise httpx.ConnectError("refused")

    monkeypatch.setattr(script, "OrchestratorEmbedClient", Down)
    pairs = tmp_path / "pairs.jsonl"
    pairs.write_text(json.dumps(row("a drop", "a drop", 1)) + "\n" + json.dumps(row("a drop", "a volt", 0)), encoding="utf-8")
    assert script.main([str(pairs), "--via-orchestrator", "--user-id", "u1"]) == 2
    assert "error:" in capsys.readouterr().err


def test_the_sweep_reports_every_threshold_per_language_and_the_conflict_cases_as_retrieval_only(tmp_path, monkeypatch, capsys) -> None:
    import importlib.util
    from pathlib import Path

    spec = importlib.util.spec_from_file_location("dedup_score_pairs_sweep", Path(__file__).resolve().parents[2] / "scripts" / "dedup_score_pairs.py")
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    monkeypatch.setattr(script, "ollama_embedder", lambda *a, **k: fake_embed)
    monkeypatch.setenv("EMBED_BASE_URL", "http://embed.invalid")
    monkeypatch.setenv("EMBED_MODEL", "fake")
    pairs = tmp_path / "pairs.jsonl"
    rows = [
        row("a drop", "a drop", 1, lang="en", title_a="usb", title_b="usb"),
        row("a drop", "a volt", 0, lang="he", title_a="usb", title_b="usb", case="numeric contradiction, same title (conflict case)"),
    ]
    pairs.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")

    assert script.main([str(pairs), "--sweep", "--title-weight", "0.5", "--title-weight", "0"]) == 0
    out = capsys.readouterr().out
    assert out.count("candidate retrieval (embedding similarity only; the duplicate judge is not run)") == 2
    for threshold in ("0.70", "0.75", "0.80", "0.85", "0.90", "0.95"):
        assert f"at {threshold}:" in out
    assert "en     average precision" in out and "he     no duplicate pairs" in out
    assert "conflict case (numeric contradiction, same title (conflict case)): similarity" in out


def test_the_synthetic_set_covers_the_approved_mix() -> None:
    from collections import Counter
    from pathlib import Path

    rows = load_text_pairs(Path(__file__).resolve().parents[2] / "scripts" / "samples" / "dedup_pairs_synthetic_titled.jsonl")
    assert len(rows) == 60
    by = Counter((r["label"], r["lang"]) for r in rows)
    assert all(by[(label, lang)] >= 4 for label in (0, 1) for lang in ("en", "he", "he-en"))
    cases = " ".join(r["case"] for r in rows)
    for kind in ("paraphrase", "same title, different obligation", "negation", "numeric contradiction", "different functional context", "conflict case"):
        assert kind in cases
