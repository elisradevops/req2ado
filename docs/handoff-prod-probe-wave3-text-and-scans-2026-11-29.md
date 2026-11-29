# Production probe: wave 3, text files, decks and scans (2026-11-29)

For the production operator (or the Copilot agent working with them). Run it after the release that contains branch
`feat/study-every-file-wave3`. Report numbers only. The rules of the earlier probes apply: the operator runs every `kubectl` and `helm`
command; production is read-only apart from the test jobs; no secrets, user ids, hostnames, IPs, namespaces, file names or document text in
the report; no requests to internal hosts; evals use synthetic fixtures only.

## What changed

**The file's own work-item tree is the output hierarchy, exactly.** Files that carry only text now state their tree through their numbering:

- **TXT and RTF:** a numbered title on a line of its own ("2.3.1 Terrestrial tuner") is a heading at its number's depth. RTF is read one
  paragraph per paragraph mark (it used to be one block for the whole file).
- **PPTX:** numbered slide titles nest by their numbers (they were all one level).
- **Scanned PDFs:** each page is read row by row across the page, its running header, footer and margin notice left out, its contents page
  left out. A code OCR misread so it no longer fits the document's own code shape ("bIt_3", "inp_8&") is read back as the document's code,
  so no requirement is lost. Each scanned page used to be one run-on paragraph.
- **Images (TIFF, PNG, JPEG):** an image with text is read by OCR, every frame of a multi-page TIFF. An image without text stays a
  described figure.

## Part 1: the OCR engine is present

In a production ingestion container: `tesseract --version` and `tesseract --list-langs`. Report the version and whether `eng` and `heb` are
listed.

## Part 2: six Standard jobs with the fictional TV twin

The files are made by `ingestion/tests/fixtures/tv_twin/build_tv_twin_wave3.py` (fictional; never a real document): `tv_twin_spec.md`,
`tv_twin_spec.txt`, `tv_twin_spec.rtf`, `tv_twin_spec.pptx`, `tv_twin_scanned.pdf`, `tv_twin_scan.tiff`.

For each file:

1. New job, upload the file, **Standard**, a test area path. Do not write to Azure DevOps.
2. At **Diff ready**, record items per type. Expected for every file: **9 Epics, 25 Features, 121 Requirements**, the top Epic
   "Vireo Television Set (VTS)", and `men_3.a` under `men_3`.
3. For the two scans also record how many requirements carry no Customer ID. Expected: 0 for the scanned PDF, at most 1 for the TIFF.
   Some Customer IDs of the "Bluetooth pairing" Feature read `bit_…` instead of `blt_…`: the OCR engine's misread of this font, known and
   expected; report the count only.
4. Reject the job (nothing is written).

## If something fails

Do not change prompts or settings in production. Report the file type, the step and the message.
