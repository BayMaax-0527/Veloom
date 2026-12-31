"""Round-trip editable PowerPoint and Word fixtures in the caller's scratch directory."""
from io import BytesIO
import json
import unittest
from zipfile import ZipFile

from lxml import etree as ET
from docx import Document
from docx.enum.section import WD_ORIENT, WD_SECTION_START
from docx.enum.style import WD_STYLE_TYPE
from docx.oxml import OxmlElement
from docx.oxml.ns import qn as wq
from docx.shared import Pt as Wpt, RGBColor as WColor
from openpyxl import load_workbook
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_AUTO_SIZE
from pptx.oxml.ns import qn as pq
from pptx.util import Pt

from VeloomOffice.Presentation import (
    apply_pptx_timing_preset, inspect_pptx_reference, paginate_pptx_text, replace_pptx_chart,
)
from VeloomOffice.Word import audit_docx_content, inspect_docx_reference, update_docx_content, set_docx_pagination

MONTHS = ["10 月", "11 月", "12 月"]
AMOUNTS = [510, 430, 300]
POINTS = [
    "10 月净额为 510 万元，占全季的 41.1%。这是本季最高值，也是随后两个月的比较起点。",
    "11 月净额降至 430 万元，比 10 月少 80 万元，降幅为 15.7%。",
    "12 月净额为 300 万元，比 11 月少 130 万元。月度降幅扩大到 30.2%。",
    "10 月至 12 月净额累计下降 210 万元。相比之下，上季从 260 万元回升至 340 万元。",
    "季度合计仍在增长。上季净额为 900 万元，本季为 1,240 万元，增加 340 万元。",
    "本季账面总额为 1,500 万元，其中内部交易为 260 万元。逐笔抵销后，净额与三个月之和相符。",
    "若按上季 10% 的比例抵销，本季净额会高估 110 万元。财务复核使用本季实际内部交易金额。",
    "现有汇总数据可以确认降幅变化。要解释下降原因，还需比较各月订单数量和平均单价。",
]
INK, BLUE = "0D2845", "146383"


def label(slide, text, x, y, width, height, size, color=INK, bold=False):
    shape = slide.shapes.add_textbox(Pt(x), Pt(y), Pt(width), Pt(height))
    frame = shape.text_frame
    frame.auto_size = MSO_AUTO_SIZE.NONE
    frame.word_wrap = True
    frame.margin_bottom = frame.margin_top = frame.margin_left = frame.margin_right = 0
    p = frame.paragraphs[0]
    p.space_after = Pt(0)
    p.line_spacing = 1.05
    run = p.add_run()
    run.text = text
    run.font.name = "Arial"
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = RGBColor.from_string(color)
    return shape


def slide_base(prs, caption):
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    accent = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, Pt(12), prs.slide_height)
    accent.fill.solid()
    accent.fill.fore_color.rgb = RGBColor.from_string(BLUE)
    accent.line.fill.background()
    label(slide, caption, 52, 30, 700, 30, 14, BLUE, True)
    return slide


def deck(output, trigger="after_previous"):
    prs = Presentation()
    prs.slide_width, prs.slide_height = Pt(960), Pt(540)
    slide = slide_base(prs, "经营简报     /     2026 年第三季度")
    heading = label(slide, "月度净额连续上升", 52, 78, 850, 66, 32, bold=True)
    label(slide, "月度净额（万元）", 52, 165, 400, 35, 17, BLUE, True)
    data = CategoryChartData()
    data.categories = ["7 月", "8 月", "9 月"]
    data.add_series("净额", [260, 300, 340])
    chart = slide.shapes.add_chart(XL_CHART_TYPE.LINE_MARKERS, Pt(42), Pt(211), Pt(386), Pt(256), data)
    chart.chart.has_legend = True
    chart.chart.legend.position = XL_LEGEND_POSITION.BOTTOM
    chart.chart.legend.include_in_layout = False
    chart.chart.font.size = Pt(13)
    chart.chart.value_axis.minimum_scale = 0
    chart.chart.series[0].format.line.color.rgb = RGBColor.from_string(BLUE)
    body = label(slide, "季度净额为 900 万元。", 466, 165, 435, 310, 17)
    body.text_frame.paragraphs[0].space_after = Pt(19)
    slide.name = "月度走势"
    tail = slide_base(prs, "经营简报     /     财务复核")
    label(tail, "季度净额核对", 52, 78, 850, 66, 32, bold=True)
    conclusion = label(tail, "上季净额为 900 万元。", 52, 196, 825, 230, 22)
    prs.save("Reference.pptx")

    slide.shapes[1].text_frame.paragraphs[0].runs[0].text = "经营简报     /     2026 年第四季度"
    heading.text_frame.paragraphs[0].runs[0].text = "本季净额增长 37.8%，但月度净额连续下降"
    replace_pptx_chart(chart, MONTHS, {"净额": AMOUNTS})
    replace = ["本季账面总额为 1,500 万元，逐笔抵销内部交易 260 万元。",
               "三个月的净额为 510、430 和 300 万元，合计 1,240 万元。",
               "两种算法的差额为 0 万元。"]
    conclusion.text_frame.paragraphs[0].space_after = Pt(20)
    preset = {"animation": "paragraph_fade", "transition": "fade", "transition_ms": 650,
              "trigger": trigger, "duration_ms": 700, "delay_ms": 350}
    paginate_pptx_text(prs, tail, conclusion, replace, preset=preset)
    pages = paginate_pptx_text(prs, slide, body, POINTS, preset=preset)
    for n, current in enumerate(prs.slides, 1):
        label(current, f"{n}   /   {len(prs.slides)}", 836, 492, 95, 30, 13, BLUE, True)
    prs.save(output)
    return len(pages), body.shape_id


class NativeDeckTest(unittest.TestCase):
    def test_rebind_nonempty_paragraphs_without_overwriting_a_custom_selection(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        body = label(slide, "A", 40, 50, 350, 360, 18)
        body.text = "A\n\nC"
        apply_pptx_timing_preset(slide, "paragraph_fade")

        def indices():
            return [int(e.get("st")) for e in slide.element.findall(
                ".//" + pq("p:animEffect") + "//" + pq("p:pRg"))]

        self.assertEqual(indices(), [0, 2])
        paginate_pptx_text(prs, slide, body, ["A", "B", "C"])
        self.assertEqual(indices(), [0, 1, 2])
        paginate_pptx_text(prs, slide, body, ["A", "", "C"], preset="fade")
        self.assertEqual(indices(), [0, 2])
        # A deliberate static middle paragraph must remain static on later edits.
        body.text_frame.paragraphs[1].text = "Always visible"
        timing = slide.element.find(pq("p:timing"))
        before = ET.tostring(timing)
        paginate_pptx_text(prs, slide, body, ["A", "Always visible", "C", "D"])
        self.assertEqual(ET.tostring(slide.element.find(pq("p:timing"))), before)
        self.assertEqual(indices(), [0, 2])
        # A fade-out has the same filter name but is not a paragraph entrance.
        apply_pptx_timing_preset(slide, "paragraph_fade")
        for effect in slide.element.iter(pq("p:animEffect")):
            effect.set("transition", "out")
        before = ET.tostring(slide.element.find(pq("p:timing")))
        paginate_pptx_text(prs, slide, body, ["A", "B", "C", "D", "E"])
        self.assertEqual(ET.tostring(slide.element.find(pq("p:timing"))), before)

    def test_automatic_group_keeps_order_and_spacing_when_first_box_grows(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        body = label(slide, "A", 20, 50, 340, 220, 20)
        tail = label(slide, "B", 20, 300, 340, 120, 20)
        preset = {"animation": "paragraph_fade", "trigger": "after_previous", "duration_ms": 700, "delay_ms": 200}
        apply_pptx_timing_preset(slide, preset)
        paginate_pptx_text(prs, slide, body, ["First", "Second"])
        stream = BytesIO()
        prs.save(stream)
        stream.seek(0)
        xml = Presentation(stream).slides[0].element
        cues = []
        for effect in xml.iter(pq("p:animEffect")):
            owner = next(effect.iterancestors(pq("p:cTn")))
            step = next(owner.iterancestors(pq("p:cTn")))
            cues.append((int(next(effect.iter(pq("p:spTgt"))).get("spid")),
                         int(next(effect.iter(pq("p:pRg"))).get("st")),
                         owner.get("nodeType"), int(next(step.iter(pq("p:cond"))).get("delay"))))
        self.assertEqual(cues, [(body.shape_id, 0, "withEffect", 0), (body.shape_id, 1, "afterEffect", 900),
                                (tail.shape_id, 0, "afterEffect", 1800)])
        paginate_pptx_text(prs, slide, body, ["Shorter"], preset=preset)
        effects = slide.element.iter(pq("p:animEffect"))
        self.assertEqual([int(next(e.iter(pq("p:spTgt"))).get("spid")) for e in effects],
                         [body.shape_id, tail.shape_id])

    def test_decimal_and_closing_punctuation_stay_with_their_text(self):
        for width in (214, 160):
            prs = Presentation()
            slide = prs.slides.add_slide(prs.slide_layouts[6])
            shape = slide.shapes.add_textbox(0, 0, Pt(width), Pt(32))
            shape.text = "正文"
            shape.text_frame.paragraphs[0].runs[0].font.size = Pt(16)
            before = "本月税率为12.35%，与上个月相同且符合本期政策规定。"
            pages = paginate_pptx_text(prs, slide, shape, before)
            parts = [p.shapes[0].text for p in pages]
            self.assertGreater(len(parts), 1)
            self.assertEqual("".join(parts), before)
            self.assertTrue(any("12.35%" in part for part in parts), parts)
            self.assertFalse(any(part.startswith(("，", "。")) for part in parts), parts)

    def test_transition_and_paragraph_binding_are_independent(self):
        for preset in ("fade", {"transition": "fade"}, None, "paragraph_fade"):
            prs = Presentation()
            slide = prs.slides.add_slide(prs.slide_layouts[6])
            title = label(slide, "Title", 40, 20, 380, 64, 22)
            body = label(slide, "Body", 40, 120, 380, 340, 14)
            body.text = "A\nB\nC\nD\nE"
            apply_pptx_timing_preset(slide, {"animation": "paragraph_fade",
                                        "shape_ids": [title.shape_id, body.shape_id], "duration_ms": 700})
            paginate_pptx_text(prs, slide, body, ["New"], preset=preset)
            stream = BytesIO()
            prs.save(stream)
            stream.seek(0)
            xml = Presentation(stream).slides[0].element
            targets = list(xml.iter(pq("p:spTgt")))
            self.assertEqual([int(n.get("spid")) for n in targets], [title.shape_id] * 2 + [body.shape_id] * 2)
            self.assertTrue(all(n.get("st") == n.get("end") == "0" for n in xml.iter(pq("p:pRg"))))
            self.assertEqual(next(xml.iter(pq("p:animEffect"))).find(".//" + pq("p:cTn")).get("dur"), "700")
            ids = [item.get("id") for item in xml.iter(pq("p:cTn"))]
            self.assertEqual(len(set(ids)), len(ids))
            if preset:
                self.assertIsNotNone(xml.find(pq("p:transition") + "/" + pq("p:fade")))

    def test_group_animation_and_table_text_are_real_objects(self):
        prs = Presentation()
        s = prs.slides.add_slide(prs.slide_layouts[6])
        table = s.shapes.add_table(1, 2, 0, 0, Pt(320), Pt(90)).table
        cell = table.cell(0, 0)
        cell.text = "唯一指标"
        cell.text_frame.paragraphs[0].runs[0].font.size = Pt(44)
        item = label(s, "Group", 0, 180, 180, 80, 22)
        apply_pptx_timing_preset(s, "paragraph_fade")
        group = s.shapes.add_group_shape([item])
        for node in s.element.iter(pq("p:spTgt")):
            node.set("spid", str(group.shape_id))
            node.remove(node.find(pq("p:txEl")))
        stream = BytesIO()
        prs.save(stream)
        stream.seek(0)
        data = inspect_pptx_reference(stream)
        self.assertEqual(data["characters_by_size"][44], 4)
        info = data["slides"][0]
        self.assertEqual(info["characters"], 9)
        self.assertEqual(info["issues"], [])
        self.assertEqual(info["animations"][0]["shape_id"], group.shape_id)

    def test_reverse_and_flow(self):
        count, target_id = deck("Reversal.pptx")
        self.assertGreater(count, 1)
        old = inspect_pptx_reference("Reference.pptx")
        new = inspect_pptx_reference("Reversal.pptx")
        json.dumps(new)
        self.assertIn(32, new["font_sizes_pt"])
        self.assertTrue(new["masters"][0]["theme"]["colors"]["accent1"])
        self.assertEqual(len(new["slides"]), count + 1)
        self.assertTrue(any(o.get("paragraphs", [{}])[0].get("text") == "季度净额核对"
                            for o in new["slides"][-1]["objects"]))
        def chart_of(s):
            return next(obj["chart"] for obj in s["objects"] if obj["kind"] == "chart")
        self.assertEqual(chart_of(old["slides"][0])["series"][0]["val"]["values"], [260, 300, 340])
        paragraphs = []
        book_names = set()
        reloaded = Presentation("Reversal.pptx")
        for num, page in enumerate(new["slides"][:-1]):
            self.assertEqual(page["issues"], [])
            self.assertEqual(page["transition"]["effect"], "fade")
            self.assertGreater(page["area_fractions"]["color_block"], 0)
            self.assertGreater(page["area_fractions"]["chart"], 0)
            body = next(obj for obj in page["objects"] if obj["id"] == target_id)
            self.assertEqual(body["overflow_pt"], 0)
            paragraphs.extend(p["text"] for p in body["paragraphs"])
            self.assertEqual(chart_of(page)["series"][0]["val"]["values"], [510, 430, 300])
            self.assertEqual(chart_of(page)["series"][0]["val"]["formula"], "Sheet1!$B$2:$B$4")
            self.assertEqual(chart_of(page)["series"][0]["cat"]["values"], MONTHS)
            chart = next(s.chart for s in reloaded.slides[num].shapes if s.has_chart)
            embedded = chart.part.chart_workbook.xlsx_part
            book_names.add(embedded.partname)
            rows = list(load_workbook(BytesIO(embedded.blob)).active.values)
            self.assertEqual(rows[1:], list(zip(MONTHS, AMOUNTS)))
            effects = page["animations"]
            self.assertEqual(len(effects), len(body["paragraphs"]))
            for idx, event in enumerate(effects):
                self.assertEqual(event["shape_id"], target_id)
                self.assertEqual(event["paragraph_range"], [idx, idx])
                self.assertEqual(event["duration"], "700")
                self.assertEqual(event["trigger"], "afterEffect" if idx else "withEffect")
                self.assertIn(str(1050 * idx), event["delays"])
        self.assertEqual(paragraphs, POINTS)
        self.assertEqual(len(book_names), count)

    def test_long_paragraph_and_rebinding(self):
        prs = Presentation()
        slide = slide_base(prs, "Operations")
        frame = label(slide, "Body", 30, 90, 300, 120, 20)
        before = "A monthly report needs context. " * 24
        pages = paginate_pptx_text(prs, slide, frame, before, preset="paragraph_fade")
        self.assertGreater(len(pages), 1)
        self.assertEqual("".join(p.shapes[-1].text for p in pages), before)
        target = slide.shapes[-1]
        outgoing = apply_pptx_timing_preset(slide, {"animation": "paragraph_fade",
                                                     "shape_ids": [target.shape_id]})
        self.assertEqual(outgoing["animations"][0]["trigger"], "clickEffect")
        # Keep an unrelated shape behind the old target so the new ID must differ.
        label(slide, "Static", 30, 230, 300, 70, 16)
        slide.shapes._spTree.remove(target.element)
        fresh = label(slide, "New", 30, 90, 300, 120, 16)
        self.assertNotEqual(target.shape_id, fresh.shape_id)
        fresh.text_frame.add_paragraph().text = "Next"
        updated = apply_pptx_timing_preset(slide, {"animation": "paragraph_fade",
                                                   "shape_ids": [fresh.shape_id]})
        self.assertEqual(updated["issues"], [])
        self.assertEqual([a["paragraph_range"] for a in updated["animations"]], [[0, 0], [1, 1]])
        self.assertEqual(len(slide.element.findall(pq("p:timing"))), 1)
        self.assertEqual(len(slide.element.findall(pq("p:transition"))), 1)

    def test_inherited_size_and_multiple_targets(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[1])
        title, body = list(slide.shapes)[:2]
        title.text, body.text = "Summary", "Original"
        apply_pptx_timing_preset(slide, {"animation": "paragraph_fade",
                                         "shape_ids": [title.shape_id, body.shape_id]})
        paginate_pptx_text(prs, slide, body, ["First", "Second"])
        output = BytesIO()
        prs.save(output)
        output.seek(0)
        view = inspect_pptx_reference(output)["slides"][0]
        self.assertEqual([x["shape_id"] for x in view["animations"]], [title.shape_id, body.shape_id, body.shape_id])
        self.assertEqual(view["issues"], [])
        sizes = [o["paragraphs"][0]["runs"][0]["pt"] for o in view["objects"]]
        self.assertGreater(sizes[0], sizes[1])
        self.assertGreater(sizes[1], 18)


def mark(parent, tag, **attrs):
    node = OxmlElement("w:" + tag)
    for key, value in attrs.items():
        node.set(wq("w:" + key), str(value))
    parent.append(node)
    return node


def word_field(p, instruction, cached):
    mark(p.add_run()._r, "fldChar", fldCharType="begin")
    mark(p.add_run()._r, "instrText").text = instruction
    mark(p.add_run()._r, "fldChar", fldCharType="separate")
    p.add_run(cached)
    mark(p.add_run()._r, "fldChar", fldCharType="end")


def section_style(section, header):
    section.page_width = Wpt(595)
    section.page_height = Wpt(842)
    section.top_margin = section.bottom_margin = Wpt(64)
    section.left_margin = section.right_margin = Wpt(64)
    section.header_distance = section.footer_distance = Wpt(30)
    section.header.is_linked_to_previous = False
    p = section.header.paragraphs[0]
    p.text = header
    p.runs[0].font.color.rgb = WColor.from_string(BLUE)
    p.runs[0].font.size = Wpt(10)


def table_rows(table, values):
    for index, cells in enumerate(values):
        row = table.add_row()
        for target, text in zip(row.cells, cells):
            p = target.paragraphs[0]
            p.paragraph_format.space_after = Wpt(2)
            p.paragraph_format.space_before = Wpt(2)
            p.paragraph_format.line_spacing = Wpt(17)
            run = p.add_run(text)
            run.font.size = Wpt(11)
            if index == 0:
                run.font.bold = True
                run.font.color.rgb = WColor.from_string("FFFFFF")
                mark(target._tc.get_or_add_tcPr(), "shd", fill=BLUE)


def report():
    doc = Document()
    normal = doc.styles["Normal"]
    normal.font.name = "Arial"
    normal.element.rPr.rFonts.set(wq("w:eastAsia"), "Hiragino Sans GB")
    normal.font.size = Wpt(12)
    normal.font.color.rgb = WColor.from_string(INK)
    normal.paragraph_format.widow_control = True
    normal.paragraph_format.space_after = Wpt(12)
    normal.paragraph_format.line_spacing = 1.45
    base = doc.styles.add_style("ReviewBody", WD_STYLE_TYPE.PARAGRAPH)
    base.base_style = normal
    base.paragraph_format.first_line_indent = Wpt(24)
    base.paragraph_format.alignment = 3
    detail = doc.styles.add_style("Detail", WD_STYLE_TYPE.PARAGRAPH)
    detail.base_style = base
    detail.paragraph_format.space_before = Wpt(6)
    section_style(doc.sections[0], "经营复核     /     2026 年第三季度")
    footer = doc.sections[0].footer.paragraphs[0]
    footer.text = "第三季度财务组                                                  第 "
    word_field(footer, " PAGE ", "1")
    footer.add_run(" 页")
    doc.add_heading("季度经营报告", 0)
    intro = doc.add_paragraph(style=detail)
    intro.add_run("2026 年第")
    intro.add_run("三季度").bold = True
    intro.add_run("的净额为 ")
    intro.add_run("900").bold = True
    intro.add_run(" 万元。上季净额为 820 万元。")
    doc.add_heading("月度净额", 1)
    trend = doc.add_paragraph("从 7 月的 260 万元增至 9 月的 340 万元，连续两月增长。", style="List Number")
    doc.add_paragraph("本季按实际发生的内部交易金额逐笔抵销。", style="List Number")
    values = [["月份", "净额（万元）"], ["7 月", "260"], ["8 月", "300"], ["9 月", "340"], ["合计", "900"]]
    table = doc.add_table(rows=0, cols=2, style="Table Grid")
    table_rows(table, values)
    total = table.cell(4, 1).paragraphs[0]._p
    start = mark(total, "bookmarkStart", id="7", name="QuarterTotal")
    total.insert(1, start)
    mark(total, "bookmarkEnd", id="7")
    doc.add_paragraph("表 1    第三季度月度净额", style="Caption")
    doc.add_heading("核对结果", 1)
    cross = doc.add_paragraph("按表 1 汇总，净额为 ", style=detail)
    word_field(cross, " REF QuarterTotal \\h ", "900")
    cross.add_run(" 万元，与总账抵销后的金额一致。")
    appendix = doc.add_section(WD_SECTION_START.NEW_PAGE)
    section_style(appendix, "门店附表     /     2026 年第三季度")
    doc.add_heading("门店净额明细", 1)
    doc.add_paragraph("每月按门店汇总，十家门店小计与表 1 对应月份核对。", style="List Number")
    detail_rows = [["月份", "门店编号", "净额（万元）"]]
    for month, base in zip(["7 月", "8 月", "9 月"], [26, 30, 34]):
        detail_rows.extend([[month, f"S{i+1:02d}", str(base + (1 if i % 2 else -1))] for i in range(10)])
    detail_table = doc.add_table(rows=0, cols=3, style="Table Grid")
    table_rows(detail_table, detail_rows)
    sign = doc.add_paragraph("财务组    第三季度复核")
    sign.paragraph_format.space_before = Wpt(18)
    doc.add_paragraph("经办人 __________________        复核人 __________________")
    last = len(doc.paragraphs) - 1
    set_docx_pagination(doc, repeat_headers={0: 1, 1: 1}, keep_rows=[0, 1], keep_groups=[[last - 1, last]])
    doc.save("Reference.docx")

    updated = Document("Reference.docx")
    second = updated.sections[1]
    second.orientation = WD_ORIENT.LANDSCAPE
    second.page_width, second.page_height = Wpt(842), Wpt(595)
    for j, col in enumerate(updated.tables[1].columns):
        col.width = Wpt(238)
        for cell in col.cells:
            cell.width = Wpt(238)
    edits = {(0, 4, 1): "1,240"}
    for m, amount in enumerate(AMOUNTS):
        edits[0, m + 1, 0] = MONTHS[m]
        edits[0, m + 1, 1] = str(amount)
        for i in range(10):
            edits[1, m * 10 + i + 1, 0] = MONTHS[m]
            edits[1, m * 10 + i + 1, 2] = str(amount // 10 + (1 if i % 2 else -1))
    info = update_docx_content(updated, {
        "第三季度": "第四季度", "900 万元。上季净额为 820 万元。": "1,240 万元。上季净额为 900 万元。",
        trend.text: "从 10 月的 510 万元降至 12 月的 300 万元，连续两月下降。",
    }, tables=edits)
    updated.save("Quarterly.docx")
    return info


class NativeWordTest(unittest.TestCase):
    def test_cell_amounts_do_not_join_across_paragraphs_breaks_or_tabs(self):
        doc = Document()
        doc.add_paragraph("合计 1234")
        table = doc.add_table(rows=1, cols=4)
        table.cell(0, 0).text = "12"
        table.cell(0, 0).add_paragraph("34")
        table.cell(0, 1).text = "12\n34"
        table.cell(0, 2).text = "12\t34"
        cell = table.cell(0, 3)
        cell.text = "12"
        cell.paragraphs[0].add_run("34").bold = True
        stream = BytesIO()
        doc.save(stream)
        stream.seek(0)
        reopened = Document(stream)
        for col in range(4):
            with self.subTest(col=col):
                address = [0, 0, col]
                check = {"table": address, "paragraph": 0}
                self.assertEqual(audit_docx_content(reopened, [check])["ok"], col == 3)
                self.assertEqual(audit_docx_content(reopened, [{"table": address, "value": "12"}])["ok"], col != 3)

    def test_logical_table_grid_and_wrapped_content(self):
        d = Document()
        p = d.add_paragraph("原期金额为 900。")
        table = d.add_table(rows=2, cols=3)
        table.cell(0, 0).merge(table.cell(1, 1)).text = "合计"
        table.cell(0, 2).text = "900"
        table.cell(1, 2).text = "30"
        for item in (p._p, table._tbl):
            control = OxmlElement("w:sdt")
            item.addprevious(control)
            mark(control, "sdtContent").append(item)
        d.add_paragraph("Other")
        stream = BytesIO()
        d.save(stream)
        stream.seek(0)
        view = inspect_docx_reference(stream)
        self.assertEqual([p["text"] for p in view["paragraphs"]], ["原期金额为 900。", "Other"])
        rows = view["tables"][0]["rows"]
        self.assertEqual(rows[0]["cells"][0]["column_span"], 2)
        self.assertEqual(rows[0]["cells"][0]["row_span"], 2)
        self.assertEqual(rows[1]["cells"][1]["anchor"], [0, 0])
        index = [item["text"] for item in rows[0]["cells"]].index("900")
        self.assertEqual(index, 2)
        update_docx_content(d, {"原期金额为 900": "本期金额为 1,240"}, tables={(0, 0, index): "1,240"})
        set_docx_pagination(d, break_before=[0], repeat_headers={0: 1})
        stream = BytesIO()
        d.save(stream)
        stream.seek(0)
        reopened = Document(stream)
        self.assertEqual([node.text for node in reopened.element.body.iter(wq("w:t"))],
                         ["本期金额为 1,240。", "合计", "1,240", "30", "Other"])
        self.assertTrue(audit_docx_content(reopened, [{"table": (0, 0, 2), "paragraph": 0}])["ok"])
        self.assertTrue(audit_docx_content(reopened, [{"table": (0, 1, 1), "value": "合计"}])["ok"])
        self.assertIsNotNone(p._p.find(".//" + wq("w:pageBreakBefore")))

    def test_report(self):
        edit = report()
        self.assertEqual(edit["refreshed"], ["QuarterTotal"])
        self.assertEqual(edit["unresolved"], [])
        new = inspect_docx_reference("Quarterly.docx")
        json.dumps(new)
        self.assertEqual(len(new["sections"]), 2)
        self.assertEqual(new["sections"][1]["properties"]["pgSz"]["orient"], "landscape")
        self.assertTrue(new["sections"][1]["footer"]["default"]["linked"])
        self.assertEqual(new["styles"]["Detail"]["based_on"], "ReviewBody")
        intro = new["paragraphs"][1]
        self.assertEqual(intro["properties"]["ind"]["firstLine"], "480")
        self.assertEqual(intro["properties"]["spacing"]["before"], "120")
        self.assertEqual(intro["properties"]["spacing"]["after"], "240")
        self.assertEqual(intro["properties"]["spacing"]["line"], "348")
        self.assertEqual(intro["runs"][0]["fonts"]["ascii"], "Arial")
        self.assertEqual(intro["runs"][0]["size_pt"], 12)
        self.assertEqual(intro["runs"][0]["fonts"]["eastAsia"], "Hiragino Sans GB")
        self.assertEqual(intro["runs"][1]["text"], "四季度")
        self.assertEqual(intro["runs"][3]["text"], "1,240")
        self.assertTrue(intro["runs"][3]["bold"])
        self.assertEqual(intro["text"], "2026 年第四季度的净额为 1,240 万元。上季净额为 900 万元。")
        self.assertEqual([p["numbering"]["index"] for p in new["paragraphs"] if p["numbering"]], [1, 2, 3])
        self.assertEqual([p["section"] for p in new["tables"]], [0, 1])
        self.assertTrue(all(row["keep_together"] for row in new["tables"][1]["rows"]))
        self.assertTrue(new["tables"][1]["rows"][0]["repeat_header"])
        self.assertEqual(new["paragraphs"][-2]["properties"]["keepNext"]["val"], "1")
        self.assertEqual(new["paragraphs"][-1]["properties"]["keepLines"]["val"], "1")
        doc = Document("Quarterly.docx")
        amounts = [int(row.cells[2].text) for row in doc.tables[1].rows[1:]]
        self.assertEqual([sum(amounts[a:a+10]) for a in (0, 10, 20)], [510, 430, 300])
        facts = [{"table": [0, 4, 1], "paragraph": 1, "reference": "QuarterTotal", "value": "1,240",
                  "quote": "第四季度的净额为 1,240 万元"},
                 {"header": 0, "footer": 1, "value": "第四季度"},
                 {"header": 1, "value": "门店附表     /     2026 年第四季度"},
                 {"table": [0, 1, 1], "paragraph": 3, "quote": "10 月的 510 万元"}]
        verified = audit_docx_content(doc, facts)
        self.assertEqual(verified, {"ok": True, "verified": 4, "issues": []})
        position = doc.paragraphs[1].text.index("1,240")
        by_span = {"table": [0, 4, 1], "paragraph": 1, "span": [position, position + 5]}
        self.assertTrue(audit_docx_content(doc, [by_span])["ok"])
        mixed = Document("Quarterly.docx")
        mixed.paragraphs[1].text = "2026 年第四季度的净额为 900 万元。上季净额为 1,240 万元。"
        self.assertFalse(audit_docx_content(mixed, [by_span])["ok"])
        self.assertFalse(audit_docx_content(mixed, facts)["ok"])
        bare = {k: v for k, v in facts[0].items() if k != "quote"}
        unchecked = audit_docx_content(mixed, [bare])
        self.assertFalse(unchecked["ok"])
        self.assertEqual(unchecked["verified"], 0)
        self.assertEqual(unchecked["matches"][0]["paragraph"], mixed.paragraphs[1].text)
        self.assertFalse(audit_docx_content(mixed, [{**bare, "quote": "1,240"}])["ok"])
        mixed.paragraphs[1].text = "1,240 and 240"
        self.assertFalse(audit_docx_content(mixed, [{"paragraph": 1, "value": "240", "span": [2, 5]}])["ok"])
        doc.paragraphs[1].runs[3].text = "900"
        doc.save("Stale.docx")
        errors = audit_docx_content(Document("Stale.docx"), facts)
        self.assertFalse(errors["ok"])
        self.assertEqual(errors["verified"], 3)
        self.assertEqual(list(errors["issues"][0]["mismatches"]), ["paragraph"])
        self.assertFalse(audit_docx_content(doc, [{"paragraph": 1, "value": "90"}])["ok"])
        with ZipFile("Quarterly.docx") as pkg:
            xml = ET.fromstring(pkg.read("word/document.xml"))
            self.assertEqual(len(list(xml.iter(wq("w:sectPr")))), 2)
            self.assertTrue(any(" REF QuarterTotal" in e.text for e in xml.iter(wq("w:instrText"))))

    def test_field_cache_and_explicit_pagination(self):
        doc = Document()
        p = doc.add_paragraph()
        p.add_run("2025-")
        p.add_run("12").bold = True
        p.add_run("  -900")
        mark(p._p, "fldSimple", instr=" REF missing ")
        doc.add_paragraph("Next page")
        set_docx_pagination(doc, break_before=[1])
        edits = update_docx_content(doc, {"2025-12": "2026-01"})
        self.assertEqual(p.runs[1].text, "01")
        self.assertTrue(p.runs[1].bold)
        self.assertTrue(doc.paragraphs[1].paragraph_format.page_break_before)
        self.assertEqual(edits["unresolved"], ["missing"])
        self.assertFalse(audit_docx_content(doc, [{"paragraph": 0, "value": "900"}])["ok"])


if __name__ == "__main__":
    unittest.main()
