# ingestion/Dockerfile
FROM python:3.12-slim
# Security updates released since the base image was built
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# libreoffice-draw: headless EMF/WMF->PNG conversion (see app/vision/emf_converter.py) --
# Word embeds these vector metafiles for pasted Visio/PowerPoint diagrams, and they
# aren't real raster images the vision endpoint can ever describe as-is regardless of
# mimeType label. LibreOffice is the same suite that authors these formats, so its
# import filters are the most reliable available in a Linux container.
# libreoffice-writer: docx->PDF conversion (see app/loaders/docx_pagination.py) -- a
# docx file carries no page numbers anywhere in its own file format (pagination is a
# rendering-time computation, not document structure), so real page numbers for a
# docx's own blocks/tables/figures are derived by converting it to PDF and aligning
# against the PDF's own real per-page text. libreoffice-draw alone does NOT include
# the Writer application layer needed for this -- confirmed via a real conversion,
# `soffice --headless --convert-to pdf` fails on a .docx without it.
# libreoffice-impress: .pptx->PDF, so a knowledge-base slide whose diagram is only drawn (free arrows, shapes without text)
# is rendered and described (see app/loaders/slide_render.py). Neither Draw nor Writer opens a .pptx ("source file could not
# be loaded" without it, verified in this image).
# fonts-liberation/fonts-crosextra-carlito/fonts-crosextra-caladea: metric-compatible
# substitutes for Arial/Times/Courier, Calibri, and Cambria respectively -- without
# them LibreOffice re-flows a document using its own fallback fonts, and page breaks
# (and therefore the page numbers derived from them) can shift significantly on a
# long document using any of these common Office defaults.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       tesseract-ocr tesseract-ocr-heb poppler-utils libreoffice-draw libreoffice-writer libreoffice-impress \
       fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea \
    && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml ./
COPY app ./app
RUN pip install --no-cache-dir .
# The prompt evals (synthetic fixtures only), so they can run against the production model route from inside this container:
# `python -m tests.prompt_evals.run --user-id <user> --model <model> --out /tmp/report.json`. Their baselines and offline tests stay out.
COPY tests/__init__.py ./tests/__init__.py
COPY tests/prompt_evals/__init__.py tests/prompt_evals/cases.py tests/prompt_evals/compare.py tests/prompt_evals/harness.py \
     tests/prompt_evals/labels.py tests/prompt_evals/properties.py tests/prompt_evals/run.py ./tests/prompt_evals/
# The fixture modules the shipped cases build their synthetic samples from (the study_spreadsheet case's plain TV twin sheet), and the
# files they read. Fictional; guarded by tests/prompt_evals/test_offline.py.
COPY tests/fixtures/tv_twin/build_tv_twin_sheets.py tests/fixtures/tv_twin/tv_gold_tree.json ./tests/fixtures/tv_twin/
# The structure counts for a real document (numbers only, never its text, no model call), so a production probe can run
# `python scripts/pdf_structure_counts.py --json --no-name <file.pdf>` here without supplying the script from outside.
COPY scripts/pdf_structure_counts.py ./scripts/pdf_structure_counts.py
# The dedup title-weight, scoring-status and judge/conflict probes (synthetic pairs and items only), runnable here against the production route.
# Commands: docs/handoff-dedup-scoring-integrity-2026-11-30.md, docs/handoff-candidate-c-integration-2026-12-01.md.
COPY scripts/dedup_score_pairs.py scripts/dedup_judge_eval.py scripts/scoring_status_probe.py scripts/judge_probe.py ./scripts/
COPY scripts/samples/dedup_pairs_synthetic_titled.jsonl scripts/samples/judge_cases_synthetic.jsonl ./scripts/samples/
# The structure experiment (synthetic documents only, metrics-only output, no endpoint; nothing in app/ imports it), so the production
# probe can run `python -m experiments.structure_eval.run ...` here. Commands: experiments/structure_eval/PROBE.md.
COPY experiments ./experiments
# Optional, empty by default -- a developer on a network with TLS-intercepting
# middleware (e.g. a corporate proxy) can supply an extra trusted CA
# certificate via docker-compose.override.yml (gitignored, never committed).
# Without it, KB ingestion cannot download SharePoint/OneDrive files: the
# pre-signed download host is re-signed by the proxy and fails verification.
# The cert is ADDED to the system store (never replaces it), and SSL_CERT_FILE
# points httpx at that bundle. SSL_CERT_FILE is process-wide: every outbound
# client in this service that uses default verification (Graph, LLM, vision,
# embeddings) trusts the system bundle instead of certifi's; with no cert
# supplied that bundle is the stock Debian one (the same public roots).
# A supplied value that is not a valid PEM certificate fails the build --
# update-ca-certificates alone would exit 0 having added nothing.
ARG EXTRA_CA_CERT=""
RUN if [ -n "$EXTRA_CA_CERT" ]; then \
      printf '%s\n' "$EXTRA_CA_CERT" > /usr/local/share/ca-certificates/extra-ca.crt \
      && python -c "import ssl; ssl.PEM_cert_to_DER_cert(open('/usr/local/share/ca-certificates/extra-ca.crt').read())" \
      && update-ca-certificates; \
    fi
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
