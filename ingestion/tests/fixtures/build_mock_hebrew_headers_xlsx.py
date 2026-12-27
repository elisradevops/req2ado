"""Run once to (re)generate mock_hebrew_headers_requirements.xlsx:
`python build_mock_hebrew_headers_xlsx.py`."""

from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

HEADERS = [
    "מס׳",
    "סעיף מעודכן",
    "דרישה",
    "נושא - כותרת המקור",
    "נוסח מוצע",
]

ROWS = [
    (
        1,
        "4.1.1",
        "RR-REQ-104",
        "System Power-On Self-Test",
        "The system shall execute a Power-On Self-Test (POST) within 10 seconds of startup and report any hardware fault to the operator console.",
    ),
    (
        2,
        "4.1.2",
        "RR-REQ-118",
        "Continuous Built-In Test",
        "The system shall perform Continuous Built-In Test (CBIT) during normal operation without interrupting mission-critical processing.",
    ),
    (
        3,
        "4.1.3.1",
        "RR-REQ-205",
        "Primary DC Power Input",
        "The unit shall operate continuously from a nominal 28 VDC power bus over the steady-state voltage range of 22 VDC to 32 VDC.",
    ),
    (
        4,
        "4.1.3.2",
        "RR-REQ-219",
        "Reverse Polarity Protection",
        "The power input stage shall withstand reverse polarity connection without sustaining permanent damage or degraded performance.",
    ),
    (
        5,
        "4.1.3.3",
        "RR-REQ-231",
        "Inrush Current Limiting",
        "The unit shall limit peak inrush current at initial power application to no more than 15 A for a duration not exceeding 5 ms.",
    ),
    (
        6,
        "4.1.3.4",
        "RR-REQ-247",
        "Power Hold-Up Time",
        "The system shall maintain full operational state across power interruptions of up to 50 ms without resetting.",
    ),
    (
        7,
        "4.1.3.5",
        "RR-REQ-263",
        "Over-Voltage Shutdown",
        "The power management module shall isolate downstream electronics when input voltage exceeds 36 VDC for more than 10 ms.",
    ),
    (
        8,
        "4.1.3.6",
        "RR-REQ-278",
        "Steady-State Power Consumption",
        "Total steady-state power consumption under maximum processing load shall not exceed 120 W.",
    ),
    (
        9,
        "4.1.3.7",
        "RR-REQ-294",
        "Power Telemetry Reporting",
        "The unit shall report input voltage, input current, and internal rail health over the management interface at a minimum rate of 1 Hz.",
    ),
    (
        10,
        "4.1.4.1",
        "RR-REQ-312",
        "Ethernet Control Interface",
        "The system shall provide a 1000BASE-T Ethernet interface for command, control, and status telemetry.",
    ),
    (
        11,
        "4.1.4.2",
        "RR-REQ-329",
        "Time Synchronization Accuracy",
        "The system shall synchronize its internal clock via IEEE 1588 PTP to within 1 microsecond of the grandmaster clock.",
    ),
    (
        12,
        "4.1.4.3",
        "RR-REQ-346",
        "Command Response Latency",
        "The control interface shall acknowledge valid operator commands within 50 ms under peak network traffic.",
    ),
    (
        13,
        "4.1.4.4",
        "RR-REQ-361",
        "Link Loss Recovery",
        "Upon loss and restoration of the Ethernet link, the system shall automatically re-establish telemetry streaming within 2 seconds.",
    ),
    (
        14,
        "4.1.4.5",
        "RR-REQ-385",
        "Discrete Hardware Interlock",
        "The unit shall support a fail-safe discrete interlock input that inhibits RF transmission within 5 ms when de-asserted.",
    ),
    (
        15,
        "4.2.1.1",
        "RR-REQ-409",
        "Operating Temperature Range",
        "The equipment shall meet all performance specifications across an ambient operating temperature range of -20 C to +55 C.",
    ),
    (
        16,
        "4.2.1.2",
        "RR-REQ-422",
        "Storage Temperature Range",
        "The equipment shall withstand non-operating storage temperatures from -40 C to +70 C without mechanical or electrical degradation.",
    ),
    (
        17,
        "4.2.1.3",
        "RR-REQ-438",
        "Thermal Throttling Alert",
        "The system shall raise a high-temperature warning when any monitored internal sensor exceeds 80 C.",
    ),
    (
        18,
        "4.2.2",
        "RR-REQ-511",
        "Role-Based Access Control",
        "The management interface shall enforce role-based access control distinguishing at minimum Operator, Maintainer, and Administrator roles.",
    ),
    (
        19,
        "4.2.3",
        "RR-REQ-534",
        "Audit Log Persistence",
        "The system shall store security and configuration audit events in non-volatile memory with capacity for at least 10,000 records.",
    ),
    (
        20,
        "4.2.4",
        "RR-REQ-579",
        "Signed Firmware Updates",
        "The system shall verify the cryptographic signature of every firmware image before applying an update and reject unsigned packages.",
    ),
]


def main() -> None:
    wb = Workbook()
    ws = wb.active
    ws.title = "Requirements"
    ws.freeze_panes = "A2"

    header_font = Font(bold=True)
    header_fill = PatternFill(fill_type="solid", start_color="D9E1F2", end_color="D9E1F2")
    thin = Side(style="thin", color="BFBFBF")
    grid_border = Border(left=thin, right=thin, top=thin, bottom=thin)

    ws.append(HEADERS)
    for col_idx in range(1, len(HEADERS) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.font = header_font
        cell.fill = header_fill
        cell.border = grid_border
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for row in ROWS:
        ws.append(list(row))
        row_idx = ws.max_row
        for col_idx in range(1, len(HEADERS) + 1):
            cell = ws.cell(row=row_idx, column=col_idx)
            cell.border = grid_border
            cell.alignment = Alignment(vertical="top", wrap_text=True)

    col_widths = {"A": 8, "B": 16, "C": 16, "D": 30, "E": 75}
    for letter, width in col_widths.items():
        ws.column_dimensions[letter].width = width

    out_path = Path(__file__).parent / "mock_hebrew_headers_requirements.xlsx"
    wb.save(str(out_path))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
