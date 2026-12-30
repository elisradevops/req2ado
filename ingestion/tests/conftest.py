# ingestion/tests/conftest.py
import os

# Must be set before app.main (and anything that imports app.otel) is ever
# imported by a test module -- pytest loads conftest.py first, which is
# exactly what makes that guarantee hold. Without this, every test run
# spends real wall-clock time retrying span export against a real OTLP
# collector that doesn't exist in a test/CI environment (OTEL_SDK_DISABLED
# is OpenTelemetry's own standard env var for this -- the SDK no-ops
# entirely, no code-level branching needed in app.otel itself).
os.environ.setdefault("OTEL_SDK_DISABLED", "true")

# The app opens its Redis clients when it is imported. Pointed at the default (localhost:6379) they reach the Redis of a dev stack
# that happens to be running, and the tests' fake jobs end up in it. A closed port refuses at once; anything that publishes to it
# is best-effort, and the tests that look at published frames use their own fakes. Forced, not defaulted: a REDIS_URL exported in a
# developer's shell must not win.
os.environ["REDIS_URL"] = "redis://127.0.0.1:1/0"

# onnxruntime (loaded by the vector store's embedding function) sends Microsoft telemetry from a background thread. When its HTTP reply
# arrives while the test process is shutting down, the thread locks a mutex already destroyed and the process aborts after every test
# has passed ("libc++abi: ... recursive_mutex lock failed"), at random. The tests send nothing anywhere: its telemetry is turned off, by its own environment switch and its call.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"  # read when onnxruntime starts its telemetry (the library's own switch)
try:
    import onnxruntime  # noqa: E402

    onnxruntime.disable_telemetry_events()
except Exception:  # noqa: BLE001 -- not installed, or no such switch: nothing to turn off
    pass


# The app demands this from its caller, so every TestClient sends it unless a test passes its own header.
os.environ["LLM_PROXY_BEARER"] = "dev-local-only"

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


class _ServiceBearer(httpx.Auth):
    """Read when the request is sent: some tests replace the setting."""

    def auth_flow(self, request):
        if "authorization" not in request.headers:
            from app.main import settings

            request.headers["Authorization"] = f"Bearer {settings.llm_proxy_bearer}"
        yield request


_init = TestClient.__init__


def _with_service_bearer(self, *args, **kwargs):
    _init(self, *args, **kwargs)
    self.auth = _ServiceBearer()


TestClient.__init__ = _with_service_bearer


@pytest.fixture(autouse=True)
def _one_extraction_run_by_default(monkeypatch):
    """The KB profile reads each document EXTRACTION_RUNS times in production. Most tests assert on single calls and single answers, so
    they run with one; tests/test_kb_profile_extraction_runs.py sets it to 3 and tests that behaviour."""
    from app.kb import profile as profile_module

    monkeypatch.setattr(profile_module, "EXTRACTION_RUNS", 1)
