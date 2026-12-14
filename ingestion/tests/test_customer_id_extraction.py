from app.leveling.customer_id import extract_customer_requirement_code


def test_extracts_a_hyphenated_multi_segment_code() -> None:
    assert (
        extract_customer_requirement_code("REQ-AV-014 The receiver shall tune across 2-18 GHz.")
        == "REQ-AV-014"
    )


def test_extracts_a_simple_hyphenated_code() -> None:
    assert extract_customer_requirement_code("REQ-014: The system shall do X.") == "REQ-014"


def test_extracts_an_underscore_separated_code() -> None:
    assert extract_customer_requirement_code("ABC_1234 The system shall do Y.") == "ABC_1234"


def test_extracts_a_prefix_with_no_separator() -> None:
    assert extract_customer_requirement_code("SR12345 The system shall do Z.") == "SR12345"


def test_finds_the_code_anywhere_in_the_text_not_just_at_the_start() -> None:
    assert (
        extract_customer_requirement_code("The system shall satisfy REQ-AV-014 at all times.")
        == "REQ-AV-014"
    )


def test_returns_none_when_no_code_is_present() -> None:
    assert (
        extract_customer_requirement_code("The system shall mute audio output within 50ms.") is None
    )


def test_never_matches_ordinary_technical_units_and_measurements() -> None:
    # Confirmed real risk this pattern must avoid: real ingestion test
    # fixtures and the live AirPro ICD reference document are full of
    # exactly this kind of numeric/unit prose -- none of it is a customer
    # requirement code and must never be reported as one.
    for text in [
        "The receiver shall provide 3.3V regulated power to the backplane.",
        "The system shall mute audio output within 50ms of receiving the mute command.",
        "The receiver shall tune across 2-18 GHz in 1 MHz steps.",
        "The system shall detect an over-current condition within 10ms.",
        "3.3V Rail Requirements",
        "V_AUX shall stay within tolerance.",
    ]:
        assert extract_customer_requirement_code(text) is None, text


def test_extracts_a_single_letter_prefix_plus_trailing_hash() -> None:
    # Real mock-e2e finding: a customer convention with a single-letter
    # prefix segment ("P-") and a literal trailing "#" as part of the id
    # itself (this document's own "#" table column header).
    assert extract_customer_requirement_code("P-SENSOR-001# Time sync source") == "P-SENSOR-001#"


def test_single_letter_prefix_extension_does_not_widen_the_core_letter_requirement() -> None:
    # The optional single-letter+separator prefix is a narrow EXTENSION of
    # an already-qualifying 2-8 letter core, not a lowered floor -- a bare
    # single-letter+digit part/model number embedded in ordinary prose must
    # still never match on its own.
    for text in [
        "M3 screws shall be used to secure the enclosure.",
        "The connector shall accept A4 paper size printouts.",
        "T500 connector type shall be used.",
    ]:
        assert extract_customer_requirement_code(text) is None, text


def test_trailing_hash_included_even_when_followed_by_more_text() -> None:
    assert (
        extract_customer_requirement_code(
            "P-SENSOR-002# Sync accuracy: Timing accuracy shall be better than X µs."
        )
        == "P-SENSOR-002#"
    )


def test_returns_none_for_empty_text() -> None:
    assert extract_customer_requirement_code("") is None


# --- IDs with internal dots and slashes (customer IDs are exact string keys) ---------------------------------------------------
# Real gap: "SYS-04.2/A-01" was stored as "SYS-04", so two distinct requirements ("SYS-04.2/A-01", "SYS-04.2/A-02") collapsed to
# one ID, and the written Customer ID was wrong.

from app.leveling.customer_id import leading_requirement_code, opens_a_requirement  # noqa: E402


def test_keeps_an_id_with_internal_dots_and_slashes_whole() -> None:
    assert extract_customer_requirement_code("SYS-04.2/A-01 The subsystem module shall reset.") == "SYS-04.2/A-01"


def test_keeps_dot_only_and_slash_only_ids_whole() -> None:
    assert extract_customer_requirement_code("SRS-12.3 The unit shall log faults.") == "SRS-12.3"
    assert extract_customer_requirement_code("SRS-12.3.4 The unit shall log faults.") == "SRS-12.3.4"
    assert extract_customer_requirement_code("PWR-01/B The unit shall limit current.") == "PWR-01/B"
    assert extract_customer_requirement_code("PWR-01/02 The unit shall limit current.") == "PWR-01/02"


def test_shared_prefix_ids_stay_distinct() -> None:
    first = extract_customer_requirement_code("SYS-04.2/A-01 The module shall start.")
    second = extract_customer_requirement_code("SYS-04.2/A-02 The module shall stop.")
    assert (first, second) == ("SYS-04.2/A-01", "SYS-04.2/A-02")


def test_preserves_case_leading_zeros_and_punctuation_exactly() -> None:
    assert extract_customer_requirement_code("REQ-007.010/X-0001 The unit shall hold.") == "REQ-007.010/X-0001"
    assert extract_customer_requirement_code("SYS-0007 The unit shall hold.") == "SYS-0007"
    assert extract_customer_requirement_code("SYS-43-07 The unit shall hold.") == "SYS-43-07"


def test_sentence_punctuation_after_an_id_is_not_part_of_it() -> None:
    assert extract_customer_requirement_code("The unit shall satisfy SYS-04.2/A-01.") == "SYS-04.2/A-01"
    assert extract_customer_requirement_code("See SYS-04.2/A-01, then SYS-04.2/A-02.") == "SYS-04.2/A-01"
    assert extract_customer_requirement_code("(SYS-04.2/A-01) applies.") == "SYS-04.2/A-01"
    assert extract_customer_requirement_code("Per SRS-12. The unit shall log.") == "SRS-12"


def test_two_ids_joined_by_a_slash_are_not_merged_into_one() -> None:
    # "REQ-014/REQ-015" lists two codes; reading it as one ID would invent a key that exists in neither place.
    assert extract_customer_requirement_code("REQ-014/REQ-015 The unit shall hold.") == "REQ-014"
    assert extract_customer_requirement_code("REQ-014.SRS-02 text") == "REQ-014"


def test_dotted_headings_units_and_prose_are_still_not_ids() -> None:
    for text in [
        "4.1.2 Structural Loads",
        "004.1-01 The bracket shall carry 12.5 g.",  # starts with a digit: the fixed pattern never read these (a table column does)
        "The receiver shall provide 3.3V/5V regulated power.",
        "The link shall run at 2.5 Gb/s over 10/100 Ethernet.",
        "Response within 50 ms/100 ms windows.",
    ]:
        assert extract_customer_requirement_code(text) is None, text


def test_leading_code_with_internal_dots_and_slashes_and_its_separator() -> None:
    assert leading_requirement_code("SYS-04.2/A-01: The module shall reset.") == ("SYS-04.2/A-01", "The module shall reset.")
    assert leading_requirement_code("SYS-04.2/A-01. The module shall reset.") == ("SYS-04.2/A-01", "The module shall reset.")
    assert leading_requirement_code("SYS-04.2/A-01 - The module shall reset.") == ("SYS-04.2/A-01", "The module shall reset.")
    assert leading_requirement_code("REQ-001: The PDU shall trip.") == ("REQ-001", "The PDU shall trip.")
    assert opens_a_requirement("SYS-04.2/A-02: The module shall stop.")
    # No separator after the code: still not a leading code, as before.
    assert leading_requirement_code("SYS-04.2/A-01 The module shall reset.") == (None, "SYS-04.2/A-01 The module shall reset.")
