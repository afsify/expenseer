"""Independent read-only checker for fictional CI workbook bytes on stdin."""
import io
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

N = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
P = "{http://schemas.openxmlformats.org/package/2006/relationships}"
C = "{http://schemas.openxmlformats.org/package/2006/content-types}"
names = ["Accounts", "Categories", "Transactions"]
paths = ["xl/worksheets/sheet%d.xml" % n for n in range(1, 4)]
expected = ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels", *paths]
data = sys.stdin.buffer.read(32 * 1024 * 1024 + 1)
assert len(data) <= 32 * 1024 * 1024
with zipfile.ZipFile(io.BytesIO(data)) as book:
    assert book.namelist() == expected and book.testzip() is None
    assert all(info.compress_type == zipfile.ZIP_STORED and not info.flag_bits
               for info in book.infolist())
    parsed = {name: ET.fromstring(book.read(name)) for name in expected}
types = parsed[expected[0]]
assert types.tag == C + "Types"
assert {item.get("PartName") for item in types.findall(C + "Override")} == {
    "/xl/workbook.xml", *["/" + path for path in paths]}
root = parsed[expected[1]]
assert [(item.get("Id"), item.get("Target"), item.get("TargetMode")) for item in root] == [
    ("rId1", "xl/workbook.xml", None)]
workbook = parsed[expected[2]]
assert workbook.tag == N + "workbook"
assert [(item.get("name"), item.get("sheetId"), item.get(R + "id"))
        for item in workbook.findall(N + "sheets/" + N + "sheet")] == [
    (name, str(i), "rId%d" % i) for i, name in enumerate(names, 1)]
rels = parsed[expected[3]]
assert rels.tag == P + "Relationships"
assert [(item.get("Id"), item.get("Target"), item.get("TargetMode")) for item in rels] == [
    ("rId%d" % i, "worksheets/sheet%d.xml" % i, None) for i in range(1, 4)]

def decode(value):
    return re.sub(r"_x([0-9A-Fa-f]{4})_", lambda m: chr(int(m[1], 16)), value)

output = {}
for name, path, maxrows, width in zip(names, paths, [1001, 1001, 5001], [7, 4, 10]):
    sheet = parsed[path]
    assert sheet.tag == N + "worksheet"
    assert [child.tag for child in sheet] == [N + "sheetData"]
    rows = sheet.findall(N + "sheetData/" + N + "row")
    assert 1 <= len(rows) <= maxrows
    values = []
    for i, row in enumerate(rows, 1):
        assert row.get("r") == str(i) and len(row) == width
        result = []
        for j, cell in enumerate(row):
            assert cell.tag == N + "c" and cell.get("r") == chr(65+j) + str(i)
            assert cell.get("t") == "inlineStr" and [child.tag for child in cell] == [N + "is"]
            assert [child.tag for child in cell[0]] == [N + "t"]
            assert cell[0][0].get("{http://www.w3.org/XML/1998/namespace}space") == "preserve"
            result.append(decode(cell[0][0].text or ""))
        values.append(result)
    output[name] = values
print(json.dumps(output, ensure_ascii=True))
