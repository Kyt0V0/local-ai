use std::io::{Cursor, Read};

use calamine::Reader as _;
use quick_xml::events::Event;
use serde::Serialize;
use zip::ZipArchive;

pub const MAX_DOC_BYTES: u64 = 50 * 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ATTACH_CHARS: usize = 400_000;
const MAX_SHEET_ROWS: usize = 5000;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Pdf,
    Docx,
    Pptx,
    Sheet,
    OpenDoc,
    Legacy,
}

fn kind(name: &str) -> Option<Kind> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => Kind::Pdf,
        "docx" | "docm" | "dotx" => Kind::Docx,
        "pptx" | "pptm" | "ppsx" => Kind::Pptx,
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => Kind::Sheet,
        "odt" | "odp" => Kind::OpenDoc,
        "doc" | "ppt" => Kind::Legacy,
        _ => return None,
    })
}

pub fn is_document(name: &str) -> bool {
    kind(name).is_some()
}

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

fn open_zip(bytes: &[u8]) -> Result<Archive<'_>, String> {
    ZipArchive::new(Cursor::new(bytes)).map_err(|_| "the file is damaged or not in the expected format".to_string())
}

fn zip_entry(zip: &mut Archive<'_>, name: &str) -> Result<String, String> {
    let file = zip
        .by_name(name)
        .map_err(|_| "the file is damaged or not in the expected format".to_string())?;
    let mut raw = Vec::new();
    file.take(MAX_ENTRY_BYTES)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

fn push_ref(out: &mut String, name: &str) {
    if let Some(num) = name.strip_prefix('#') {
        let code = match num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
            Some(hex) => u32::from_str_radix(hex, 16).ok(),
            None => num.parse().ok(),
        };
        if let Some(c) = code.and_then(char::from_u32) {
            out.push(c);
        }
    } else if let Some(s) = quick_xml::escape::resolve_predefined_entity(name) {
        out.push_str(s);
    }
}

fn ooxml_text(xml: &str) -> String {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = String::new();
    let mut in_text = false;
    let mut in_run = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match e.local_name().as_ref() {
                "t" => in_text = true,
                "r" => in_run = true,
                _ => {}
            },
            Ok(Event::Empty(e)) => match e.local_name().as_ref() {
                "tab" if in_run => out.push('\t'),
                "br" | "cr" => out.push('\n'),
                _ => {}
            },
            Ok(Event::End(e)) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "r" => in_run = false,
                "p" => out.push('\n'),
                "tc" => out.push('\t'),
                _ => {}
            },
            Ok(Event::Text(t)) if in_text => out.push_str(&t.xml10_content()),
            Ok(Event::GeneralRef(r)) if in_text => push_ref(&mut out, &r.xml10_content()),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

fn odf_text(xml: &str) -> String {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = String::new();
    let mut in_body = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if e.local_name().as_ref() == "body" {
                    in_body = true;
                }
            }
            Ok(Event::Empty(e)) if in_body => match e.local_name().as_ref() {
                "tab" => out.push('\t'),
                "line-break" => out.push('\n'),
                "s" => out.push(' '),
                _ => {}
            },
            Ok(Event::End(e)) => match e.local_name().as_ref() {
                "p" | "h" => out.push('\n'),
                "table-cell" => out.push('\t'),
                "page" => out.push('\n'),
                "body" => in_body = false,
                _ => {}
            },
            Ok(Event::Text(t)) if in_body => out.push_str(&t.xml10_content()),
            Ok(Event::GeneralRef(r)) if in_body => push_ref(&mut out, &r.xml10_content()),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

fn docx(bytes: &[u8]) -> Result<String, String> {
    let mut zip = open_zip(bytes)?;
    Ok(ooxml_text(&zip_entry(&mut zip, "word/document.xml")?))
}

fn pptx(bytes: &[u8]) -> Result<String, String> {
    let mut zip = open_zip(bytes)?;
    let mut slides: Vec<(u32, String)> = zip
        .file_names()
        .filter_map(|n| {
            let n = n.ok()?;
            let num = n.strip_prefix("ppt/slides/slide")?.strip_suffix(".xml")?;
            Some((num.parse().ok()?, n.to_string()))
        })
        .collect();
    slides.sort();
    if slides.is_empty() {
        return Err("the file is damaged or not in the expected format".into());
    }
    let mut out = String::new();
    for (i, (_, name)) in slides.iter().enumerate() {
        out.push_str(&format!("--- Slide {} ---\n", i + 1));
        out.push_str(&ooxml_text(&zip_entry(&mut zip, name)?));
        out.push('\n');
    }
    Ok(out)
}

fn open_doc(bytes: &[u8]) -> Result<String, String> {
    let mut zip = open_zip(bytes)?;
    Ok(odf_text(&zip_entry(&mut zip, "content.xml")?))
}

fn sheet(bytes: &[u8]) -> Result<String, String> {
    let mut book = calamine::open_workbook_auto_from_rs(Cursor::new(bytes))
        .map_err(|_| "the file is damaged or not in the expected format".to_string())?;
    let mut out = String::new();
    for name in book.sheet_names() {
        let Ok(range) = book.worksheet_range(&name) else {
            continue;
        };
        out.push_str(&format!("--- Sheet: {name} ---\n"));
        for (i, row) in range.rows().enumerate() {
            if i >= MAX_SHEET_ROWS {
                out.push_str(&format!(
                    "… [{} more rows not shown]\n",
                    range.height() - MAX_SHEET_ROWS
                ));
                break;
            }
            let cells: Vec<String> = row.iter().map(|c| c.to_string().replace(['\t', '\n', '\r'], " ")).collect();
            let used = cells.iter().rposition(|c| !c.is_empty()).map_or(0, |p| p + 1);
            out.push_str(&cells[..used].join("\t"));
            out.push('\n');
        }
        out.push('\n');
    }
    Ok(out)
}

fn pdf(bytes: &[u8]) -> Result<String, String> {
    let result = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(bytes));
    match result {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(e)) => {
            let msg = e.to_string();
            if msg.to_lowercase().contains("encrypt") || msg.to_lowercase().contains("password") {
                Err("the PDF is password-protected".into())
            } else {
                Err(format!("the PDF could not be parsed ({msg})"))
            }
        }
        Err(_) => Err("the PDF could not be parsed".into()),
    }
}

fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = 0;
    for line in text.lines() {
        let line = line.trim_end().replace('\u{0}', "");
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(&line);
        out.push('\n');
    }
    out.trim().to_string()
}

pub fn extract(name: &str, bytes: &[u8]) -> Result<String, String> {
    let short = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let Some(kind) = kind(name) else {
        return Err(format!("{short} is not a supported document type."));
    };
    if bytes.len() as u64 > MAX_DOC_BYTES {
        return Err(format!("{short} is too large to read (max 50 MB)."));
    }
    let text = match kind {
        Kind::Pdf => pdf(bytes),
        Kind::Docx => docx(bytes),
        Kind::Pptx => pptx(bytes),
        Kind::Sheet => sheet(bytes),
        Kind::OpenDoc => open_doc(bytes),
        Kind::Legacy => Err(
            "this older Office format is not supported; save it as .docx or .pptx and try again"
                .into(),
        ),
    }
    .map_err(|e| format!("Could not read {short}: {e}."))?;
    let text = tidy(&text);
    if text.is_empty() {
        return Err(match kind {
            Kind::Pdf => format!(
                "{short} has no readable text. It may be a scanned document made of images."
            ),
            _ => format!("{short} has no readable text."),
        });
    }
    Ok(text)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extracted {
    text: String,
    truncated: bool,
}

#[tauri::command(async)]
pub fn extract_document(request: tauri::ipc::Request<'_>) -> Result<Extracted, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the file contents.".into());
    };
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let text = extract(name, bytes)?;
    match text.char_indices().nth(MAX_ATTACH_CHARS) {
        Some((cut, _)) => Ok(Extracted {
            text: format!("{}\n… [document truncated]", &text[..cut]),
            truncated: true,
        }),
        None => Ok(Extracted {
            text,
            truncated: false,
        }),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn zipped(files: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, body) in files {
            w.start_file(*name, SimpleFileOptions::default()).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    pub fn sample_docx() -> Vec<u8> {
        zipped(&[(
            "word/document.xml",
            r#"<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Profit &amp; loss: </w:t></w:r><w:r><w:tab/><w:t>caf&#233; up 12%</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>"#,
        )])
    }

    pub fn sample_pdf(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_string(),
        ];
        let mut out = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.push_str(&format!("{} 0 obj\n{body}\nendobj\n", i + 1));
        }
        let xref = out.len();
        out.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1));
        for off in offsets {
            out.push_str(&format!("{off:010} 00000 n \n"));
        }
        out.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        ));
        out.into_bytes()
    }

    #[test]
    fn reads_word_documents() {
        let text = extract("report.docx", &sample_docx()).unwrap();
        assert_eq!(text, "Quarterly report\nProfit & loss: \tcafé up 12%\nNorth\n\t42");
    }

    #[test]
    fn reads_presentations_in_slide_order() {
        let slide = |t: &str| {
            format!(
                r#"<p:sld xmlns:p="p" xmlns:a="a"><p:txBody><a:p><a:r><a:t>{t}</a:t></a:r><a:br/><a:r><a:t>more</a:t></a:r></a:p></p:txBody></p:sld>"#
            )
        };
        let (s1, s2, s10) = (slide("First"), slide("Second"), slide("Tenth"));
        let bytes = zipped(&[
            ("ppt/slides/slide10.xml", &s10),
            ("ppt/slides/slide2.xml", &s2),
            ("ppt/slides/slide1.xml", &s1),
            ("ppt/slides/_rels/slide1.xml.rels", "<x/>"),
        ]);
        let text = extract("deck.pptx", &bytes).unwrap();
        let (a, b, c) = (
            text.find("First").unwrap(),
            text.find("Second").unwrap(),
            text.find("Tenth").unwrap(),
        );
        assert!(a < b && b < c, "{text}");
        assert!(text.starts_with("--- Slide 1 ---\nFirst\nmore"), "{text}");
        assert!(text.contains("--- Slide 3 ---"), "{text}");
    }

    #[test]
    fn reads_spreadsheets() {
        let bytes = zipped(&[
            (
                "[Content_Types].xml",
                r#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1" t="inlineStr"><is><t>Total</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>North</t></is></c><c r="B2"><v>42.5</v></c></row></sheetData></worksheet>"#,
            ),
        ]);
        let text = extract("sales.xlsx", &bytes).unwrap();
        assert_eq!(text, "--- Sheet: Sales ---\nRegion\tTotal\nNorth\t42.5");
    }

    #[test]
    fn reads_open_documents() {
        let bytes = zipped(&[(
            "content.xml",
            r#"<office:document-content xmlns:office="o" xmlns:text="t"><office:automatic-styles>ignored</office:automatic-styles><office:body><office:text><text:h>Title</text:h><text:p>One<text:s/>two<text:line-break/>three</text:p></office:text></office:body></office:document-content>"#,
        )]);
        assert_eq!(extract("notes.odt", &bytes).unwrap(), "Title\nOne two\nthree");
    }

    #[test]
    fn reads_pdfs() {
        let text = extract("paper.pdf", &sample_pdf("Hello PDF world")).unwrap();
        assert!(text.contains("Hello PDF world"), "{text}");
    }

    #[test]
    fn explains_unreadable_documents() {
        assert!(extract("broken.docx", b"not a zip").unwrap_err().contains("Could not read broken.docx"));
        assert!(extract("broken.pdf", b"not a pdf").unwrap_err().contains("broken.pdf"));
        assert!(extract("old.doc", b"x").unwrap_err().contains("save it as .docx"));
        assert!(extract("photo.bin", b"x").is_err());
        assert!(is_document("A.PDF") && is_document("x.xlsx") && !is_document("notes.txt") && !is_document("pdf"));
    }
}
