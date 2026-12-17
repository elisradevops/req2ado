"""The shared test vectors for reading a customer code: the Python reader must give exactly the codes the file states (the orchestrator's TypeScript reader is
held to the same file), so a code read from the document and one read from Azure DevOps are the same code."""

from __future__ import annotations

import json
from pathlib import Path

from app.leveling.customer_code_pattern import codes_in

VECTORS = json.loads((Path(__file__).parents[2] / "shared" / "test-vectors" / "customer-code-pattern.json").read_text())


def test_python_reads_every_vector_as_the_file_states() -> None:
    assert VECTORS["vectors"]
    for group in VECTORS["vectors"]:
        for case in group["cases"]:
            assert codes_in(case["text"], group["pattern"]) == case["codes"], case["note"]
