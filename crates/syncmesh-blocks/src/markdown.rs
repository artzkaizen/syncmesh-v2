//! Markdown in and out of blocks.
//!
//! [`parse`] reads a Markdown document into the blocks a page holds; [`write`] is the way back.
//! A block's own text stays inline Markdown (bold, links, code spans), which the editor draws,
//! so only the block structure is parsed here: headings, lists and their nesting, to-dos,
//! quotes, fenced code, rules, tables and paragraphs.
//!
//! What has no block kind yet is kept whole instead of being flattened: a table becomes a code
//! block whose language is `table` (its source, readable and unchanged) and is written back as
//! the table it was. Headings 4 to 6 become heading 3. HTML, footnotes and reference links stay
//! in their paragraph's text.
//!
//! `parse(write(parse(x))) == parse(x)` for any `x`: a page written out and read back is the
//! same page (tests/markdown_files.rs runs that over real files).

use crate::{Block, Kind};

/// One block read from Markdown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Piece {
    pub kind: Kind,
    /// Nesting under the piece before it: at most one deeper than that piece.
    pub depth: u32,
    pub md: String,
    pub checked: bool,
    /// A code block's language; `table` for a table kept as its source.
    pub lang: String,
}

impl Piece {
    fn new(kind: Kind, depth: u32, md: impl Into<String>) -> Piece {
        Piece {
            kind,
            depth,
            md: md.into(),
            checked: false,
            lang: String::new(),
        }
    }
}

/// The language of a code block that holds a table's source.
pub const TABLE: &str = "table";

/// What a line is, before the blocks around it are known.
enum Line<'a> {
    Blank,
    Fence { marker: &'a str, info: &'a str },
    Heading { level: usize, text: &'a str },
    Rule,
    Quote(&'a str),
    Item { ordered: bool, text: &'a str },
    Table,
    Text,
}

/// Columns of leading white space (a tab is four) and the rest.
fn indent_of(line: &str) -> (usize, &str) {
    let mut columns = 0;
    for (i, c) in line.char_indices() {
        match c {
            ' ' => columns += 1,
            '\t' => columns += 4 - columns % 4,
            _ => return (columns, &line[i..]),
        }
    }
    (columns, "")
}

fn fence_marker(rest: &str) -> Option<&str> {
    let c = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let n = rest.chars().take_while(|x| *x == c).count();
    (n >= 3).then(|| &rest[..n])
}

fn is_rule(rest: &str) -> bool {
    let mut marks = rest.chars().filter(|c| !c.is_whitespace());
    let Some(first) = marks.next().filter(|c| matches!(c, '-' | '*' | '_')) else {
        return false;
    };
    let mut n = 1;
    for c in marks {
        if c != first {
            return false;
        }
        n += 1;
    }
    n >= 3
}

/// `- `, `* `, `+ ` or `12. ` / `12) `: whether it is ordered and the item's text.
fn item(rest: &str) -> Option<(bool, &str)> {
    let mut chars = rest.chars();
    match chars.next()? {
        '-' | '*' | '+' => {
            let after = chars.as_str();
            if after.is_empty() {
                return Some((false, ""));
            }
            after
                .strip_prefix([' ', '\t'])
                .map(|text| (false, text.trim_start()))
        }
        c if c.is_ascii_digit() => {
            let digits = rest.chars().take_while(char::is_ascii_digit).count();
            if digits > 9 {
                return None;
            }
            let after = rest[digits..].strip_prefix(['.', ')'])?;
            if after.is_empty() {
                return Some((true, ""));
            }
            after
                .strip_prefix([' ', '\t'])
                .map(|text| (true, text.trim_start()))
        }
        _ => None,
    }
}

fn classify(rest: &str) -> Line<'_> {
    if rest.is_empty() {
        return Line::Blank;
    }
    if let Some(marker) = fence_marker(rest) {
        let info = rest[marker.len()..].trim();
        // a backtick fence's info has no backtick (that would be a code span)
        if !(marker.starts_with('`') && info.contains('`')) {
            return Line::Fence { marker, info };
        }
    }
    let hashes = rest.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&hashes) {
        let after = &rest[hashes..];
        if after.is_empty() || after.starts_with([' ', '\t']) {
            let text = after.trim();
            // a closing run of #s is not part of the heading
            let closed = text.trim_end_matches('#');
            let text = if closed.len() < text.len() && (closed.is_empty() || closed.ends_with(' '))
            {
                closed.trim_end()
            } else {
                text
            };
            return Line::Heading {
                level: hashes,
                text,
            };
        }
    }
    if is_rule(rest) {
        return Line::Rule;
    }
    if let Some(after) = rest.strip_prefix('>') {
        return Line::Quote(after.strip_prefix(' ').unwrap_or(after));
    }
    if let Some((ordered, text)) = item(rest) {
        return Line::Item { ordered, text };
    }
    if rest.starts_with('|') {
        return Line::Table;
    }
    Line::Text
}

/// What the paragraph being gathered is.
enum Open {
    None,
    /// Lines of a paragraph, joined by a space.
    Paragraph(Vec<String>),
    /// Lines of a quote, joined by a space; a callout when it began `[!NOTE]`.
    Quote {
        callout: bool,
        lines: Vec<String>,
    },
    /// A table's lines, as written.
    Table(Vec<String>),
    /// The last piece is a list item that the next unmarked line continues.
    Item,
}

struct Parser {
    out: Vec<Piece>,
    open: Open,
    /// The indents of the list items the current line can nest under, outermost first.
    list: Vec<usize>,
}

impl Parser {
    fn flush(&mut self) {
        match std::mem::replace(&mut self.open, Open::None) {
            Open::Paragraph(lines) => {
                self.out
                    .push(Piece::new(Kind::Paragraph, 0, lines.join(" ")))
            }
            Open::Quote { callout, lines } => {
                let kind = if callout { Kind::Callout } else { Kind::Quote };
                self.out.push(Piece::new(kind, 0, lines.join(" ")));
            }
            Open::Table(lines) => {
                let mut piece = Piece::new(Kind::Code, 0, lines.join("\n"));
                piece.lang = TABLE.into();
                self.out.push(piece);
            }
            Open::None | Open::Item => {}
        }
    }

    /// The depth a block indented by `indent` has under the open list items.
    fn depth_at(&self, indent: usize) -> u32 {
        self.list.iter().filter(|i| **i < indent).count() as u32
    }
}

/// Reads a Markdown document into blocks, in order.
pub fn parse(source: &str) -> Vec<Piece> {
    let source = source.replace("\r\n", "\n").replace('\r', "\n");
    let mut p = Parser {
        out: Vec::new(),
        open: Open::None,
        list: Vec::new(),
    };
    // an open fence: its marker, its indent, its piece's depth and language, its lines so far
    let mut fence: Option<(String, usize, u32, String, Vec<String>)> = None;

    for raw in source.split('\n') {
        if let Some((marker, indent, depth, lang, mut lines)) = fence.take() {
            let (_, rest) = indent_of(raw);
            let closes = rest.starts_with(marker.as_str())
                && rest.trim_end().chars().all(|c| marker.starts_with(c));
            if closes {
                let mut piece = Piece::new(Kind::Code, depth, lines.join("\n"));
                piece.lang = lang;
                p.out.push(piece);
            } else {
                // the fence's own indent is not part of the code
                let mut cut = 0;
                let mut columns = 0;
                for (i, c) in raw.char_indices() {
                    if columns >= indent || !(c == ' ' || c == '\t') {
                        break;
                    }
                    columns += if c == '\t' { 4 - columns % 4 } else { 1 };
                    cut = i + c.len_utf8();
                }
                lines.push(raw[cut..].to_owned());
                fence = Some((marker, indent, depth, lang, lines));
            }
            continue;
        }

        let (indent, rest) = indent_of(raw);
        let rest = rest.trim_end();
        match classify(rest) {
            Line::Blank => {
                p.flush();
            }
            Line::Fence { marker, info } => {
                p.flush();
                let depth = p.depth_at(indent);
                if depth == 0 {
                    p.list.clear();
                }
                // `table` is this module's own word for a kept table
                let lang = info.split_whitespace().next().unwrap_or("");
                let lang = if lang == TABLE { "" } else { lang };
                fence = Some((
                    marker.to_owned(),
                    indent,
                    depth,
                    lang.to_owned(),
                    Vec::new(),
                ));
            }
            Line::Heading { level, text } => {
                p.flush();
                p.list.clear();
                let kind = match level {
                    1 => Kind::H1,
                    2 => Kind::H2,
                    _ => Kind::H3,
                };
                p.out.push(Piece::new(kind, 0, text));
            }
            Line::Rule => {
                p.flush();
                p.list.clear();
                p.out.push(Piece::new(Kind::Divider, 0, ""));
            }
            Line::Quote(text) => {
                let text = text.trim();
                match &mut p.open {
                    Open::Quote { lines, .. } if !text.is_empty() => lines.push(text.to_owned()),
                    Open::Quote { .. } => p.flush(),
                    _ => {
                        p.flush();
                        p.list.clear();
                        let upper = text.to_ascii_uppercase();
                        let callout = upper.starts_with("[!") && upper.ends_with(']');
                        let lines = if callout || text.is_empty() {
                            Vec::new()
                        } else {
                            vec![text.to_owned()]
                        };
                        p.open = Open::Quote { callout, lines };
                    }
                }
            }
            Line::Item { ordered, text } => {
                p.flush();
                while p.list.last().is_some_and(|top| *top >= indent) {
                    p.list.pop();
                }
                let depth = p.list.len() as u32;
                p.list.push(indent);
                let (kind, checked, text) = match (
                    text.strip_prefix("[ ]"),
                    text.strip_prefix("[x]")
                        .or_else(|| text.strip_prefix("[X]")),
                ) {
                    (Some(t), _) if t.is_empty() || t.starts_with(' ') => {
                        (Kind::Todo, false, t.trim())
                    }
                    (_, Some(t)) if t.is_empty() || t.starts_with(' ') => {
                        (Kind::Todo, true, t.trim())
                    }
                    _ if ordered => (Kind::Number, false, text),
                    _ => (Kind::Bullet, false, text),
                };
                let mut piece = Piece::new(kind, depth, text);
                piece.checked = checked;
                p.out.push(piece);
                p.open = Open::Item;
            }
            Line::Table => match &mut p.open {
                Open::Table(lines) => lines.push(rest.to_owned()),
                _ => {
                    p.flush();
                    p.list.clear();
                    p.open = Open::Table(vec![rest.to_owned()]);
                }
            },
            Line::Text => match &mut p.open {
                Open::Paragraph(lines) => lines.push(rest.to_owned()),
                Open::Quote { lines, .. } => lines.push(rest.to_owned()),
                // an unmarked line right under a list item continues it
                Open::Item => {
                    if let Some(last) = p.out.last_mut() {
                        if !last.md.is_empty() {
                            last.md.push(' ');
                        }
                        last.md.push_str(rest);
                    }
                }
                _ => {
                    p.flush();
                    p.list.clear();
                    p.open = Open::Paragraph(vec![rest.to_owned()]);
                }
            },
        }
    }
    // a fence left open runs to the end of the document
    if let Some((_, _, depth, lang, lines)) = fence {
        let mut piece = Piece::new(Kind::Code, depth, lines.join("\n"));
        piece.lang = lang;
        p.out.push(piece);
    }
    p.flush();
    // a piece is at most one deeper than the one before it
    let mut previous = 0;
    for (n, piece) in p.out.iter_mut().enumerate() {
        let most = if n == 0 { 0 } else { previous + 1 };
        piece.depth = piece.depth.min(most);
        previous = piece.depth;
    }
    p.out
}

/// A fence longer than any run of its character in the code.
fn fence_for(code: &str) -> String {
    let mut longest = 0;
    let mut run = 0;
    for c in code.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    "`".repeat((longest + 1).max(3))
}

/// A paragraph's text as one that reads back as a paragraph: a line that would start another
/// kind of block is escaped.
fn as_text(md: &str) -> String {
    let line = md.replace('\n', " ");
    let line = line.trim();
    match classify(line) {
        Line::Text | Line::Blank => line.to_owned(),
        _ => format!("\\{line}"),
    }
}

/// Writes blocks as a Markdown document.
pub fn write(blocks: &[Block]) -> String {
    let mut out = String::new();
    let mut previous_list = false;
    for b in blocks {
        let pad = "  ".repeat(b.depth as usize);
        let is_list = b.kind.is_list() || b.kind == Kind::Toggle;
        if !out.is_empty() {
            out.push('\n');
            // list items sit tight; everything else has a blank line before it
            if !(is_list && previous_list) {
                out.push('\n');
            }
        }
        let one_line = b.md.replace('\n', " ");
        match b.kind {
            Kind::Paragraph => {
                out.push_str(&pad);
                out.push_str(&as_text(&b.md));
            }
            Kind::H1 => out.push_str(&format!("# {}", one_line.trim())),
            Kind::H2 => out.push_str(&format!("## {}", one_line.trim())),
            Kind::H3 => out.push_str(&format!("### {}", one_line.trim())),
            Kind::Bullet | Kind::Toggle => out.push_str(&format!("{pad}- {}", one_line.trim())),
            Kind::Number => out.push_str(&format!("{pad}{}. {}", b.number.max(1), one_line.trim())),
            Kind::Todo => out.push_str(&format!(
                "{pad}- [{}] {}",
                if b.checked { "x" } else { " " },
                one_line.trim()
            )),
            Kind::Quote => out.push_str(&format!("> {}", one_line.trim())),
            Kind::Callout => out.push_str(&format!("> [!NOTE]\n> {}", one_line.trim())),
            Kind::Divider => out.push_str("---"),
            Kind::Embed => out.push_str(&format!("{pad}@{}", b.reference.as_deref().unwrap_or(""))),
            Kind::Code if b.lang == TABLE => out.push_str(&b.md),
            Kind::Code => {
                let fence = fence_for(&b.md);
                out.push_str(&format!("{pad}{fence}{}\n", b.lang));
                for line in b.md.split('\n') {
                    out.push_str(&pad);
                    out.push_str(line);
                    out.push('\n');
                }
                out.push_str(&pad);
                out.push_str(&fence);
            }
        }
        previous_list = is_list;
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out
}

/// A block's text without its inline Markdown: what an outline or a search result shows.
/// Emphasis marks, code ticks and strike marks go; a link keeps its text.
pub fn plain(md: &str) -> String {
    let chars: Vec<char> = md.chars().collect();
    let mut out = String::with_capacity(md.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' if i + 1 < chars.len() => {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            '*' | '`' => {}
            '~' if chars.get(i + 1) == Some(&'~') => i += 1,
            // an underscore is emphasis only at a word's edge (not in snake_case)
            '_' => {
                let before = i
                    .checked_sub(1)
                    .map(|j| chars[j])
                    .is_some_and(char::is_alphanumeric);
                let after = chars.get(i + 1).is_some_and(|c| c.is_alphanumeric());
                if before && after {
                    out.push('_');
                }
            }
            '!' if chars.get(i + 1) == Some(&'[') => {}
            '[' => {
                // [text](destination) keeps its text
                if let Some(close) = (i + 1..chars.len()).find(|j| chars[*j] == ']') {
                    if chars.get(close + 1) == Some(&'(') {
                        if let Some(end) = (close + 2..chars.len()).find(|j| chars[*j] == ')') {
                            out.push_str(&plain(&chars[i + 1..close].iter().collect::<String>()));
                            i = end + 1;
                            continue;
                        }
                    }
                }
                out.push('[');
            }
            _ => out.push(c),
        }
        i += 1;
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(md: &str) -> Vec<(Kind, u32, String)> {
        parse(md)
            .into_iter()
            .map(|p| (p.kind, p.depth, p.md))
            .collect()
    }

    #[test]
    fn the_block_kinds_are_read() {
        let md = "# Title\n\nSome **bold** text\nover two lines.\n\n## Steps\n- First\n  - Nested\n- [ ] Open\n- [x] Done\n\n1. One\n2. Two\n\n> A quote\n> goes on\n\n---\nLast.";
        assert_eq!(
            kinds(md),
            [
                (Kind::H1, 0, "Title".into()),
                (
                    Kind::Paragraph,
                    0,
                    "Some **bold** text over two lines.".into()
                ),
                (Kind::H2, 0, "Steps".into()),
                (Kind::Bullet, 0, "First".into()),
                (Kind::Bullet, 1, "Nested".into()),
                (Kind::Todo, 0, "Open".into()),
                (Kind::Todo, 0, "Done".into()),
                (Kind::Number, 0, "One".into()),
                (Kind::Number, 0, "Two".into()),
                (Kind::Quote, 0, "A quote goes on".into()),
                (Kind::Divider, 0, "".into()),
                (Kind::Paragraph, 0, "Last.".into()),
            ]
        );
        let done: Vec<bool> = parse(md)
            .into_iter()
            .filter(|p| p.kind == Kind::Todo)
            .map(|p| p.checked)
            .collect();
        assert_eq!(done, [false, true]);
    }

    #[test]
    fn code_keeps_its_lines_and_language_and_a_table_its_source() {
        let md = "```rust\nfn main() {\n    println!(\"# not a heading\");\n\n}\n```\n\n| Name | Role |\n|------|------|\n| Mara | Lead |\n";
        let pieces = parse(md);
        assert_eq!(pieces.len(), 2);
        assert_eq!(
            (pieces[0].kind, pieces[0].lang.as_str()),
            (Kind::Code, "rust")
        );
        assert_eq!(
            pieces[0].md,
            "fn main() {\n    println!(\"# not a heading\");\n\n}"
        );
        assert_eq!(
            (pieces[1].kind, pieces[1].lang.as_str()),
            (Kind::Code, TABLE)
        );
        assert_eq!(
            pieces[1].md,
            "| Name | Role |\n|------|------|\n| Mara | Lead |"
        );
    }

    #[test]
    fn nesting_goes_one_level_at_a_time_and_code_nests_under_its_item() {
        let md = "- a\n        - far in\n  ```\n  code\n  ```\n- b";
        assert_eq!(
            kinds(md),
            [
                (Kind::Bullet, 0, "a".into()),
                (Kind::Bullet, 1, "far in".into()),
                (Kind::Code, 1, "code".into()),
                (Kind::Bullet, 0, "b".into()),
            ]
        );
    }

    #[test]
    fn a_callout_is_read_from_a_github_alert() {
        assert_eq!(
            kinds("> [!WARNING]\n> Mind the gap"),
            [(Kind::Callout, 0, "Mind the gap".into())]
        );
    }

    #[test]
    fn plain_drops_the_marks_and_keeps_the_words() {
        assert_eq!(
            plain("Some **bold**, *it*, `code`, ~~gone~~ and a [link](https://x.y)."),
            "Some bold, it, code, gone and a link."
        );
        assert_eq!(
            plain("snake_case stays, _this_ does not"),
            "snake_case stays, this does not"
        );
    }
}
