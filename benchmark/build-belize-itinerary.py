#!/usr/bin/env python3
"""Build the Google-Docs-targeted Belize itinerary from verified research."""

from pathlib import Path
import sys

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


OUT = Path(sys.argv[1])
OUT.parent.mkdir(parents=True, exist_ok=True)

INK = "000000"
MUTED = "555555"
BORDER = "DADCE0"
FONT = "Arial"
USABLE_DXA = 9360


def set_run_font(run, size=11, bold=False, color=INK, italic=False):
    run.font.name = FONT
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:ascii"), FONT)
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:hAnsi"), FONT)
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    run.font.color.rgb = RGBColor.from_string(color)


def set_spacing(paragraph, before=0, after=8, line=1.15):
    paragraph.paragraph_format.space_before = Pt(before)
    paragraph.paragraph_format.space_after = Pt(after)
    paragraph.paragraph_format.line_spacing = line


def add_text(paragraph, text, **kwargs):
    run = paragraph.add_run(text)
    set_run_font(run, **kwargs)
    return run


def add_hyperlink(paragraph, text, url):
    part = paragraph.part
    rel_id = part.relate_to(url, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), rel_id)
    run = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    rfonts = OxmlElement("w:rFonts")
    rfonts.set(qn("w:ascii"), FONT)
    rfonts.set(qn("w:hAnsi"), FONT)
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "1155CC")
    underline = OxmlElement("w:u")
    underline.set(qn("w:val"), "single")
    size = OxmlElement("w:sz")
    size.set(qn("w:val"), "22")
    rpr.extend([rfonts, color, underline, size])
    run.append(rpr)
    node = OxmlElement("w:t")
    node.text = text
    run.append(node)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


def set_cell_margins(cell, top=80, start=120, bottom=80, end=120):
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_mar = tc_pr.first_child_found_in("w:tcMar")
    if tc_mar is None:
        tc_mar = OxmlElement("w:tcMar")
        tc_pr.append(tc_mar)
    for edge, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        tag = tc_mar.find(qn(f"w:{edge}"))
        if tag is None:
            tag = OxmlElement(f"w:{edge}")
            tc_mar.append(tag)
        tag.set(qn("w:w"), str(value))
        tag.set(qn("w:type"), "dxa")


def set_cell_width(cell, width_dxa):
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_w = tc_pr.find(qn("w:tcW"))
    if tc_w is None:
        tc_w = OxmlElement("w:tcW")
        tc_pr.append(tc_w)
    tc_w.set(qn("w:w"), str(width_dxa))
    tc_w.set(qn("w:type"), "dxa")


def set_table_geometry(table, widths):
    assert sum(widths) == USABLE_DXA
    table.autofit = False
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    tbl_pr = table._tbl.tblPr
    for tag_name in ("tblW", "tblInd", "tblLayout"):
        old = tbl_pr.find(qn(f"w:{tag_name}"))
        if old is not None:
            tbl_pr.remove(old)
    tbl_w = OxmlElement("w:tblW")
    tbl_w.set(qn("w:w"), str(USABLE_DXA))
    tbl_w.set(qn("w:type"), "dxa")
    tbl_ind = OxmlElement("w:tblInd")
    tbl_ind.set(qn("w:w"), "0")
    tbl_ind.set(qn("w:type"), "dxa")
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tbl_pr.append(tbl_w)
    tbl_pr.append(tbl_ind)
    tbl_pr.append(layout)

    grid = table._tbl.tblGrid
    for child in list(grid):
        grid.remove(child)
    for width in widths:
        col = OxmlElement("w:gridCol")
        col.set(qn("w:w"), str(width))
        grid.append(col)

    borders = tbl_pr.find(qn("w:tblBorders"))
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        tbl_pr.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        elem = OxmlElement(f"w:{edge}")
        elem.set(qn("w:val"), "single")
        elem.set(qn("w:sz"), "4")
        elem.set(qn("w:space"), "0")
        elem.set(qn("w:color"), BORDER)
        borders.append(elem)

    for row in table.rows:
        tr_pr = row._tr.get_or_add_trPr()
        cant_split = OxmlElement("w:cantSplit")
        tr_pr.append(cant_split)
        for idx, cell in enumerate(row.cells):
            set_cell_width(cell, widths[idx])
            set_cell_margins(cell)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER

    header_pr = table.rows[0]._tr.get_or_add_trPr()
    repeat = OxmlElement("w:tblHeader")
    repeat.set(qn("w:val"), "true")
    header_pr.append(repeat)


def add_table(headers, rows, widths, align_right=()):
    table = doc.add_table(rows=1, cols=len(headers))
    for index, heading in enumerate(headers):
        p = table.rows[0].cells[index].paragraphs[0]
        set_spacing(p, after=0, line=1.0)
        add_text(p, heading, bold=True)
    for row_data in rows:
        cells = table.add_row().cells
        for index, value in enumerate(row_data):
            p = cells[index].paragraphs[0]
            p.alignment = WD_ALIGN_PARAGRAPH.RIGHT if index in align_right else WD_ALIGN_PARAGRAPH.LEFT
            set_spacing(p, after=0, line=1.0)
            add_text(p, str(value))
    set_table_geometry(table, widths)
    spacer = doc.add_paragraph()
    set_spacing(spacer, after=4)
    return table


def heading(text, level=1):
    p = doc.add_paragraph(style=f"Heading {level}")
    add_text(p, text, size={1: 20, 2: 16, 3: 14}[level], color=INK)
    set_spacing(p, before={1: 20, 2: 18, 3: 16}[level], after={1: 6, 2: 6, 3: 4}[level])
    return p


def source_line(label, url):
    p = doc.add_paragraph()
    set_spacing(p, before=4, after=4)
    add_text(p, "Source: ", size=10, color=MUTED, bold=True)
    add_hyperlink(p, label, url)
    return p


doc = Document()
section = doc.sections[0]
section.top_margin = Inches(1)
section.right_margin = Inches(1)
section.bottom_margin = Inches(1)
section.left_margin = Inches(1)
section.header_distance = Inches(0.492)
section.footer_distance = Inches(0.492)

normal = doc.styles["Normal"]
normal.font.name = FONT
normal._element.rPr.rFonts.set(qn("w:ascii"), FONT)
normal._element.rPr.rFonts.set(qn("w:hAnsi"), FONT)
normal.font.size = Pt(11)
normal.paragraph_format.space_before = Pt(0)
normal.paragraph_format.space_after = Pt(8)
normal.paragraph_format.line_spacing = 1.15
for level, size, before, after, color in ((1, 20, 20, 6, INK), (2, 16, 18, 6, INK), (3, 14, 16, 4, "434343")):
    style = doc.styles[f"Heading {level}"]
    style.font.name = FONT
    style._element.rPr.rFonts.set(qn("w:ascii"), FONT)
    style._element.rPr.rFonts.set(qn("w:hAnsi"), FONT)
    style.font.size = Pt(size)
    style.font.bold = False
    style.font.color.rgb = RGBColor.from_string(color)
    style.paragraph_format.space_before = Pt(before)
    style.paragraph_format.space_after = Pt(after)

title = doc.add_paragraph()
set_spacing(title, before=0, after=3, line=1.0)
add_text(title, "Belize itinerary · January 19–26, 2027", size=26, bold=False)
subtitle = doc.add_paragraph()
set_spacing(subtitle, after=12)
add_text(subtitle, "Solo traveler · MCO to BZE · $5,000 maximum · researched August 12, 2026", color=MUTED)

lead = doc.add_paragraph()
set_spacing(lead, after=10)
add_text(lead, "Recommended plan: ", bold=True)
add_text(lead, "American’s $487 round trip, Seaside Chateau Resort at $788 for seven nights, three excursions, and no full-week rental car. The working total is $2,738 before an optional car, leaving $2,262 of the budget uncommitted.")

notice = doc.add_paragraph()
set_spacing(notice, after=12)
add_text(notice, "Pricing status: ", bold=True)
add_text(notice, "Flights and hotels are live displayed quotes for the stated dates. Excursions are current “from” prices but January 2027 availability was not confirmed. Car figures are current indicative daily rates or averages, not exact-date quotes. Nothing was booked.")

heading("Why January 19–26", 1)
p = doc.add_paragraph()
add_text(p, "BrowserCTRL sampled five seven-night January windows in Google Flights. January 19–26 produced the lowest displayed round-trip fare among those samples.")
add_table(
    ["Seven-night dates", "Lowest displayed fare", "Status"],
    [
        ("Jan 3–10", "$639", "Live Google Flights sample"),
        ("Jan 5–12", "$531", "Live Google Flights sample"),
        ("Jan 12–19", "$512", "Live Google Flights sample"),
        ("Jan 19–26", "$487", "Lowest sampled"),
        ("Jan 24–31", "$522", "Live Google Flights sample"),
    ],
    [3000, 2000, 4360],
    align_right=(1,),
)
source_line("Google Flights · MCO to BZE · January 19–26", "https://www.google.com/travel/flights?q=Flights%20from%20MCO%20to%20BZE%20on%202027-01-19%20through%202027-01-26")

heading("Flight comparison", 1)
add_table(
    ["Airline", "Outbound", "Connection", "Round trip"],
    [
        ("American", "5:00 AM–11:49 AM", "CLT · 1 stop", "$487"),
        ("American Eagle", "10:02 AM–1:40 PM", "MIA · 1 stop", "$571"),
        ("Delta", "7:45 AM–12:15 PM", "ATL · 1 stop", "$572"),
        ("Southwest", "6:30 AM–1:30 PM", "HOU · 1 stop", "$634"),
        ("United", "7:05 AM–12:14 PM", "IAH · 1 stop", "$865"),
    ],
    [2100, 2850, 2410, 2000],
    align_right=(3,),
)
p = doc.add_paragraph()
add_text(p, "Google Flights states that required taxes and fees are included for one adult; optional charges and bag fees may apply.", size=10, color=MUTED)

heading("Hotel comparison", 1)
add_table(
    ["Property", "Room / policy", "Guest score", "7 nights"],
    [
        ("Seaside Chateau Resort", "Queen · breakfast · free cancellation", "7.6", "$788"),
        ("Harbour View Boutique Hotel", "King · 1 room left when checked", "8.5", "$840"),
        ("Villa Boscardi", "Queen · breakfast · free cancellation", "9.3", "$903"),
        ("One South Place Hotel", "Balcony · free cancellation · pay at property", "9.0", "$788"),
    ],
    [2750, 3600, 1210, 1800],
    align_right=(2, 3),
)
source_line("Booking.com · Belize City · January 19–26", "https://www.booking.com/searchresults.html?ss=Belize+City%2C+Belize&checkin=2027-01-19&checkout=2027-01-26&group_adults=1&no_rooms=1&group_children=0")

heading("Excursion options", 1)
add_table(
    ["Excursion", "From", "Logistics", "Pricing status"],
    [
        ("Altun Ha Heritage Tour", "$85", "3.5 hours · Belize City pickup shown", "Current from price"),
        ("Cave Tubing & Zipline", "$115", "5–10 hours · pickup shown", "Current from price"),
        ("Hol Chan & Shark Ray Alley", "$79", "3 hours · departs San Pedro", "Current from price"),
    ],
    [2800, 1100, 3000, 2460],
    align_right=(1,),
)
p = doc.add_paragraph()
add_text(p, "For Hol Chan, add a Belize City–San Pedro round-trip water taxi. A currently displayed adult fare is $54; allow a full day because the crossing is about 1½ hours each way.")
source_line("GetYourGuide · Altun Ha options", "https://www.getyourguide.com/belize-city-l382/archaeology-tc31/")
source_line("GetYourGuide · Belize City cave tours", "https://www.getyourguide.com/belize-city-l382/cave-tours-tc166/")
source_line("GetYourGuide · Hol Chan and Shark Ray Alley", "https://www.getyourguide.com/en-gb/shark-ray-alley-l228118/")
source_line("Belizing.com · Belize City–San Pedro round-trip water taxi", "https://belizing.com/2/Roundtrip-Water-Taxi-Belize-City-San-Pedro-Book-Ticket/")

heading("Car-rental comparison", 1)
add_table(
    ["Provider / benchmark", "Indicative rate", "7-day planning figure", "Evidence"],
    [
        ("Belize Tropical", "From $45/day", "$315", "Current advertised floor"),
        ("Avis via BelizeCar", "About $52/day", "$364", "Current advertised floor"),
        ("BZE January market", "$82/day average", "$574", "KAYAK January average"),
        ("Hertz Belize City", "$129/day average", "$903", "Hertz trailing-data average"),
    ],
    [2400, 1800, 2300, 2860],
    align_right=(1, 2),
)
p = doc.add_paragraph()
add_text(p, "Recommendation: skip a full-week rental because the selected tours show pickup and the San Pedro excursion requires a ferry. If you want independent mainland driving, budget $574 as the conservative seven-day January planning figure and obtain an exact quote before purchase.")
source_line("Belize Tropical · fleet from rates", "https://belizeautorental.com/fleet/")
source_line("BelizeCar · provider comparison", "https://www.belizecar.com/")
source_line("KAYAK · BZE rental market", "https://www.kayak.com/Belize-City-Philip-S-W-Goldson-Airport-Car-Rentals.BZE.cap.ksp")
source_line("Hertz · Belize City rate planner", "https://www.hertz.com/us/en/location/belize/belizecity/bzec61")

heading("Day-by-day itinerary", 1)
add_table(
    ["Day", "Plan", "Budgeted item"],
    [
        ("Tue · Jan 19", "Fly MCO–BZE on American; transfer to Belize City; check in.", "Flight $487"),
        ("Wed · Jan 20", "Altun Ha Heritage Tour; relaxed dinner in Belize City.", "Excursion $85"),
        ("Thu · Jan 21", "Cave tubing and zipline day trip.", "Excursion $115"),
        ("Fri · Jan 22", "Free day: waterfront, museum, or hotel wellness time.", "Flexible spending"),
        ("Sat · Jan 23", "Early water taxi to San Pedro; Hol Chan and Shark Ray Alley; return.", "$79 + $54 ferry"),
        ("Sun · Jan 24", "Weather buffer / optional independent mainland drive.", "Optional car"),
        ("Mon · Jan 25", "Unscheduled day for rest, shopping, or a reserve activity.", "Flexible spending"),
        ("Tue · Jan 26", "Check out; transfer to BZE; return to MCO.", "Transfer reserve"),
    ],
    [1600, 5660, 2100],
)

heading("Working budget", 1)
add_table(
    ["Item", "Amount", "Basis"],
    [
        ("American round trip", "$487", "Live displayed fare"),
        ("Seaside Chateau · 7 nights", "$788", "Live displayed hotel total"),
        ("Three excursions", "$279", "Current from prices"),
        ("San Pedro water taxi", "$54", "Current displayed adult round trip"),
        ("Airport / local transfers", "$60", "Planning estimate"),
        ("Meals", "$420", "$60 per day planning allowance"),
        ("Travel insurance", "$150", "Planning allowance"),
        ("Price-change / fees reserve", "$500", "Contingency"),
        ("Working total without car", "$2,738", "$2,262 below ceiling"),
        ("Optional 7-day car allowance", "$574", "KAYAK January average"),
        ("Working total with car", "$3,312", "$1,688 below ceiling"),
    ],
    [3300, 1800, 4260],
    align_right=(1,),
)

heading("Before booking", 1)
for label, text in (
    ("Recheck prices.", "Airfares, hotel inventory, excursion availability, and rental terms can change. Refresh every quote for January 19–26 before purchase."),
    ("Confirm excursion dates.", "The displayed excursion prices are current “from” prices, not confirmed January 2027 inventory."),
    ("Protect the connection.", "The lowest American itinerary connects in Charlotte. Review the full return itinerary and baggage terms before selecting it."),
    ("Decide on the car last.", "A car is unnecessary for the recommended schedule. If you add one, confirm collision coverage, airport fees, mileage, and road restrictions."),
):
    p = doc.add_paragraph()
    set_spacing(p, after=6)
    add_text(p, f"{label} ", bold=True)
    add_text(p, text)

footer = doc.add_paragraph()
set_spacing(footer, before=16, after=0)
add_text(footer, "Research timestamp: August 12, 2026, approximately 20:49–20:55 UTC. Prices are snapshots, not reservations.", size=9, color=MUTED, italic=True)

doc.save(OUT)
print(OUT)
