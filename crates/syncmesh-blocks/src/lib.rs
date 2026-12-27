//! Block editing for a page kept in a syncmesh Loro document column.
//!
//! Layout (the one `syncmesh-loro`'s editor test proved):
//! - the tree `blocks`; its roots are the page's top-level blocks in order, a node's children are
//!   the blocks indented under it;
//! - each node's meta map holds `md` (a `LoroText`, the block's inline Markdown source), `kind`
//!   (a [`Kind`] name) and, when they apply, `checked` (todo) and `ref` (an embedded record id).
//!
//! The kind lives beside the text, not in it: `# ` typed at the start of a paragraph turns the
//! block into a heading and the two characters are removed, as in Notion. The text only holds
//! inline Markdown (bold, links, record ids), which Exact's Markdown textarea draws.
//!
//! Offsets are UTF-16 code units, as Exact's textarea reports them. Every operation returns the
//! [`Caret`] the view should place next, so the view never guesses where the caret went.
//!
//! Nothing here commits: the caller wraps each user step in one syncmesh action (one undo step)
//! and commits the document.

use syncmesh_loro::loro::{
    self, Container, LoroDoc, LoroMap, LoroResult, LoroText, LoroTree, TreeID, TreeParentId,
    ValueOrContainer,
};

pub mod markdown;

/// The tree that holds the page's blocks.
pub const TREE: &str = "blocks";

/// What a block is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Paragraph,
    H1,
    H2,
    H3,
    Bullet,
    Number,
    Todo,
    Quote,
    Callout,
    Toggle,
    Code,
    Divider,
    /// A live record (`DOC-7`, `TCK-201`) drawn as its card; `ref` holds the id.
    Embed,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Paragraph => "p",
            Kind::H1 => "h1",
            Kind::H2 => "h2",
            Kind::H3 => "h3",
            Kind::Bullet => "bullet",
            Kind::Number => "number",
            Kind::Todo => "todo",
            Kind::Quote => "quote",
            Kind::Callout => "callout",
            Kind::Toggle => "toggle",
            Kind::Code => "code",
            Kind::Divider => "divider",
            Kind::Embed => "embed",
        }
    }

    pub fn parse(name: &str) -> Option<Kind> {
        Some(match name {
            "p" => Kind::Paragraph,
            "h1" => Kind::H1,
            "h2" => Kind::H2,
            "h3" => Kind::H3,
            "bullet" => Kind::Bullet,
            "number" => Kind::Number,
            "todo" => Kind::Todo,
            "quote" => Kind::Quote,
            "callout" => Kind::Callout,
            "toggle" => Kind::Toggle,
            "code" => Kind::Code,
            "divider" => Kind::Divider,
            "embed" => Kind::Embed,
            _ => return None,
        })
    }

    /// A list kind: Enter continues it, Enter on an empty one ends it.
    pub fn is_list(self) -> bool {
        matches!(self, Kind::Bullet | Kind::Number | Kind::Todo)
    }

    /// A block with no text of its own (a rule, an embedded card).
    pub fn is_atomic(self) -> bool {
        matches!(self, Kind::Divider | Kind::Embed)
    }

    /// What the block made by Enter at the end of this one is.
    fn continued(self) -> Kind {
        match self {
            Kind::Bullet | Kind::Number | Kind::Todo | Kind::Quote => self,
            _ => Kind::Paragraph,
        }
    }
}

/// One row of the kind registry: what a `/` menu, "Turn into" and a shortcut list show. One
/// table, so a kind is added in one place.
#[derive(Clone, Copy, Debug)]
pub struct KindInfo {
    pub kind: Kind,
    pub label: &'static str,
    /// The Markdown shortcut that makes it (typed at the start of a line, then a space), or "".
    pub hint: &'static str,
    /// Lower-case words a menu's filter matches; the label's are among them.
    pub words: &'static str,
}

/// Every kind a person can pick, in menu order. An embed is not here: it is made from a record.
pub const KINDS: &[KindInfo] = &[
    KindInfo {
        kind: Kind::Paragraph,
        label: "Text",
        hint: "",
        words: "text paragraph plain",
    },
    KindInfo {
        kind: Kind::H1,
        label: "Heading 1",
        hint: "#",
        words: "heading 1 h1 title big",
    },
    KindInfo {
        kind: Kind::H2,
        label: "Heading 2",
        hint: "##",
        words: "heading 2 h2 section",
    },
    KindInfo {
        kind: Kind::H3,
        label: "Heading 3",
        hint: "###",
        words: "heading 3 h3 subsection",
    },
    KindInfo {
        kind: Kind::Bullet,
        label: "Bulleted list",
        hint: "-",
        words: "bulleted list bullet unordered",
    },
    KindInfo {
        kind: Kind::Number,
        label: "Numbered list",
        hint: "1.",
        words: "numbered list number ordered",
    },
    KindInfo {
        kind: Kind::Todo,
        label: "To-do list",
        hint: "[]",
        words: "to-do todo list task checkbox check",
    },
    KindInfo {
        kind: Kind::Toggle,
        label: "Toggle",
        hint: "",
        words: "toggle collapse fold details",
    },
    KindInfo {
        kind: Kind::Quote,
        label: "Quote",
        hint: ">",
        words: "quote blockquote citation",
    },
    KindInfo {
        kind: Kind::Callout,
        label: "Callout",
        hint: "",
        words: "callout note info tip",
    },
    KindInfo {
        kind: Kind::Code,
        label: "Code",
        hint: "```",
        words: "code snippet monospace",
    },
    KindInfo {
        kind: Kind::Divider,
        label: "Divider",
        hint: "---",
        words: "divider rule line separator",
    },
];

/// One block as the view lists it: the tree flattened depth-first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
    pub id: String,
    pub kind: Kind,
    pub depth: u32,
    pub md: String,
    pub checked: bool,
    pub reference: Option<String>,
    /// 1-based position within a run of numbered siblings; 0 for other kinds.
    pub number: u32,
    /// A code block's language (`markdown::TABLE` for a table kept as its source), else "".
    pub lang: String,
}

/// Where the caret goes after an operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caret {
    pub block: String,
    /// UTF-16 offset in the block's text.
    pub at: u32,
}

/// A paste in progress ([`Page::paste_begin`]): what is still to be made, and where.
pub struct PasteRun {
    pieces: std::collections::VecDeque<markdown::Piece>,
    /// Where pieces of depth 0 go: the parent and the next free slot under it.
    parent: TreeParentId,
    index: usize,
    /// The last block made at each depth, which a deeper piece nests under.
    parents: Vec<TreeID>,
    last: TreeID,
    /// The text that stood after the caret.
    tail: String,
    /// Set when the paste was done at once (one line, or into code).
    caret: Option<Caret>,
}

impl PasteRun {
    /// How many blocks are still to be made.
    pub fn remaining(&self) -> usize {
        self.pieces.len()
    }
}

/// Model errors: an unknown block id, or Loro refusing an edit.
#[derive(Debug)]
pub enum Error {
    UnknownBlock(String),
    Loro(loro::LoroError),
}

impl From<loro::LoroError> for Error {
    fn from(e: loro::LoroError) -> Self {
        Error::Loro(e)
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::UnknownBlock(id) => write!(f, "no block {id}"),
            Error::Loro(e) => write!(f, "loro: {e}"),
        }
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

/// The page's blocks over one Loro document.
pub struct Page<'a> {
    doc: &'a LoroDoc,
    tree: LoroTree,
}

impl<'a> Page<'a> {
    pub fn new(doc: &'a LoroDoc) -> Self {
        let tree = doc.get_tree(TREE);
        tree.enable_fractional_index(0);
        Page { doc, tree }
    }

    pub fn doc(&self) -> &LoroDoc {
        self.doc
    }

    // ---- reading ----

    /// Every block, depth-first, as the view draws them.
    pub fn blocks(&self) -> Vec<Block> {
        let mut out = Vec::new();
        self.walk(TreeParentId::Root, 0, &mut out);
        out
    }

    fn walk(&self, parent: TreeParentId, depth: u32, out: &mut Vec<Block>) {
        let mut number = 0;
        for id in self.tree.children(parent).unwrap_or_default() {
            let meta = match self.tree.get_meta(id) {
                Ok(m) => m,
                Err(_) => continue,
            };
            let kind = kind_of(&meta);
            number = if kind == Kind::Number { number + 1 } else { 0 };
            out.push(Block {
                id: id.to_string(),
                kind,
                depth,
                md: text_of(&meta).map(|t| t.to_string()).unwrap_or_default(),
                checked: matches!(meta.get("checked"), Some(ValueOrContainer::Value(v)) if v.as_bool() == Some(&true)),
                reference: match meta.get("ref") {
                    Some(ValueOrContainer::Value(v)) => v.as_string().map(|s| s.to_string()),
                    _ => None,
                },
                number: if kind == Kind::Number { number } else { 0 },
                lang: match meta.get("lang") {
                    Some(ValueOrContainer::Value(v)) => v.as_string().map(|s| s.to_string()).unwrap_or_default(),
                    _ => String::new(),
                },
            });
            self.walk(TreeParentId::Node(id), depth + 1, out);
        }
    }

    /// The block's text, for reading or for an edit the caller makes itself.
    pub fn text(&self, block: &str) -> Result<LoroText> {
        let id = self.id(block)?;
        self.text_of_id(id)
    }

    pub fn kind(&self, block: &str) -> Result<Kind> {
        Ok(kind_of(&self.meta(self.id(block)?)?))
    }

    // ---- building ----

    /// Appends a top-level block (seeding, tests, "click below the last block").
    pub fn append(&self, kind: Kind, md: &str) -> Result<String> {
        let n = self.tree.children_num(TreeParentId::Root).unwrap_or(0);
        let id = self.create(TreeParentId::Root, n, kind, md)?;
        Ok(id.to_string())
    }

    /// Appends a block as the last child of `parent` (seeding nested lists).
    pub fn append_child(&self, parent: &str, kind: Kind, md: &str) -> Result<String> {
        let p = self.id(parent)?;
        let n = self.tree.children_num(TreeParentId::Node(p)).unwrap_or(0);
        Ok(self.create(TreeParentId::Node(p), n, kind, md)?.to_string())
    }

    /// Inserts an atomic block (a rule, a record card) after `after`; the caret goes to a new
    /// empty paragraph below it, as in Notion.
    pub fn insert_atomic_after(
        &self,
        after: &str,
        kind: Kind,
        reference: Option<&str>,
    ) -> Result<Caret> {
        let after_id = self.id(after)?;
        let (parent, index) = self.slot_after(after_id)?;
        let id = self.create(parent, index, kind, "")?;
        if let Some(r) = reference {
            self.meta(id)?.insert("ref", r)?;
        }
        let next = self.create(parent, index + 1, Kind::Paragraph, "")?;
        Ok(Caret {
            block: next.to_string(),
            at: 0,
        })
    }

    fn create(
        &self,
        parent: TreeParentId,
        index: usize,
        kind: Kind,
        md: &str,
    ) -> LoroResult<TreeID> {
        let id = self.tree.create_at(parent, index)?;
        let meta = self.tree.get_meta(id)?;
        meta.insert("kind", kind.name())?;
        let text = meta.insert_container("md", LoroText::new())?;
        if !md.is_empty() {
            text.insert_utf16(0, md)?;
        }
        Ok(id)
    }

    // ---- typing ----

    /// The textarea's whole new value: applied as the smallest splice (common prefix and suffix
    /// kept), so a concurrent edit elsewhere in the block survives. Then the Markdown shortcuts.
    /// Returns the caret only when a shortcut moved it.
    pub fn typed(&self, block: &str, value: &str) -> Result<Option<Caret>> {
        let id = self.id(block)?;
        let text = self.text_of_id(id)?;
        splice_to(&text, value)?;
        self.shortcut(id)
    }

    /// `# `, `## `, `### `, `- `, `* `, `1. `, `[] `, `[ ] `, `[x] `, `> `, ` ``` ` at the start of a
    /// paragraph turn it into that kind and the prefix goes; `---` alone becomes a rule.
    fn shortcut(&self, id: TreeID) -> Result<Option<Caret>> {
        let meta = self.meta(id)?;
        if kind_of(&meta) != Kind::Paragraph {
            return Ok(None);
        }
        let text = self.text_of_id(id)?;
        let s = text.to_string();
        if s == "---" {
            text.delete_utf16(0, text.len_utf16())?;
            meta.insert("kind", Kind::Divider.name())?;
            let (parent, index) = self.slot_after(id)?;
            let next = self.create(parent, index, Kind::Paragraph, "")?;
            return Ok(Some(Caret {
                block: next.to_string(),
                at: 0,
            }));
        }
        const PREFIXES: &[(&str, Kind, bool)] = &[
            ("# ", Kind::H1, false),
            ("## ", Kind::H2, false),
            ("### ", Kind::H3, false),
            ("- ", Kind::Bullet, false),
            ("* ", Kind::Bullet, false),
            ("1. ", Kind::Number, false),
            ("[] ", Kind::Todo, false),
            ("[ ] ", Kind::Todo, false),
            ("[x] ", Kind::Todo, true),
            ("> ", Kind::Quote, false),
            ("``` ", Kind::Code, false),
        ];
        for &(prefix, kind, checked) in PREFIXES {
            if s.starts_with(prefix) {
                let n = utf16_len(prefix);
                text.delete_utf16(0, n)?;
                meta.insert("kind", kind.name())?;
                if checked {
                    meta.insert("checked", true)?;
                }
                return Ok(Some(Caret {
                    block: id.to_string(),
                    at: 0,
                }));
            }
        }
        Ok(None)
    }

    // ---- Enter ----

    /// Enter at `at`. An empty list item or quote stops being one (outdenting first when nested);
    /// otherwise the text after the caret moves into a new block below, and the caret follows it.
    pub fn enter(&self, block: &str, at: u32) -> Result<Caret> {
        let id = self.id(block)?;
        let meta = self.meta(id)?;
        let kind = kind_of(&meta);
        let text = self.text_of_id(id)?;
        let len = text.len_utf16();
        let at = (at as usize).min(len);

        if len == 0 && (kind.is_list() || kind == Kind::Quote) {
            if self.depth(id) > 0 {
                self.outdent_id(id)?;
            } else {
                meta.insert("kind", Kind::Paragraph.name())?;
                let _ = meta.delete("checked");
            }
            return Ok(Caret {
                block: block.to_string(),
                at: 0,
            });
        }

        // Enter at the very start of a non-empty block: a new empty block above, the caret stays
        // with this text (Notion's behaviour; the text keeps its id, links and comments).
        if at == 0 && len > 0 {
            let (parent, index) = self.slot_of(id)?;
            let new_kind = if kind.is_list() {
                kind
            } else {
                Kind::Paragraph
            };
            self.create(parent, index, new_kind, "")?;
            return Ok(Caret {
                block: block.to_string(),
                at: 0,
            });
        }

        let tail = text.slice_utf16(at, len)?;
        if at < len {
            text.delete_utf16(at, len - at)?;
        }
        // A block with children: the new block becomes their first sibling inside, so Enter in a
        // toggle's title or a list item with sub-items lands where the eye expects.
        let has_children = self.tree.children_num(TreeParentId::Node(id)).unwrap_or(0) > 0;
        let new = if has_children && kind != Kind::Toggle {
            self.create(TreeParentId::Node(id), 0, kind.continued(), &tail)?
        } else {
            let (parent, index) = self.slot_after(id)?;
            self.create(parent, index, kind.continued(), &tail)?
        };
        Ok(Caret {
            block: new.to_string(),
            at: 0,
        })
    }

    // ---- Backspace at the start ----

    /// Backspace with the caret at offset 0. In order: a styled block becomes a paragraph; an
    /// indented one moves out a level; otherwise it joins the previous block's text and the
    /// caret sits at the join. Returns `None` at the very top of the page (nothing to do).
    pub fn backspace_at_start(&self, block: &str) -> Result<Option<Caret>> {
        let id = self.id(block)?;
        let meta = self.meta(id)?;
        let kind = kind_of(&meta);
        if kind != Kind::Paragraph && !kind.is_atomic() {
            meta.insert("kind", Kind::Paragraph.name())?;
            let _ = meta.delete("checked");
            return Ok(Some(Caret {
                block: block.to_string(),
                at: 0,
            }));
        }
        if self.depth(id) > 0 && self.next_sibling(id).is_none() {
            self.outdent_id(id)?;
            return Ok(Some(Caret {
                block: block.to_string(),
                at: 0,
            }));
        }
        let Some(prev) = self.previous_in_order(id) else {
            return Ok(None);
        };
        let prev_kind = kind_of(&self.meta(prev)?);
        if prev_kind.is_atomic() {
            // the rule or card above goes; the text stays where it is
            self.tree.delete(prev)?;
            return Ok(Some(Caret {
                block: block.to_string(),
                at: 0,
            }));
        }
        let prev_text = self.text_of_id(prev)?;
        let join = prev_text.len_utf16();
        let moved = self.text_of_id(id)?.to_string();
        if !moved.is_empty() {
            prev_text.insert_utf16(join, &moved)?;
        }
        // the joined block's children keep their place: they move up to where it was
        let (parent, mut index) = self.slot_of(id)?;
        for child in self
            .tree
            .children(TreeParentId::Node(id))
            .unwrap_or_default()
        {
            self.tree.mov_to(child, parent, index + 1)?;
            index += 1;
        }
        self.tree.delete(id)?;
        Ok(Some(Caret {
            block: prev.to_string(),
            at: join as u32,
        }))
    }

    /// Delete with the caret at the end: the next block's text joins this one.
    pub fn delete_at_end(&self, block: &str) -> Result<Option<Caret>> {
        let id = self.id(block)?;
        let Some(next) = self.next_in_order(id) else {
            return Ok(None);
        };
        let at = self.text_of_id(id)?.len_utf16() as u32;
        match self.backspace_at_start(&next.to_string())? {
            Some(_) => Ok(Some(Caret {
                block: block.to_string(),
                at,
            })),
            None => Ok(None),
        }
    }

    // ---- structure ----

    /// Tab: the block becomes the last child of the sibling above it. No sibling above: unchanged.
    pub fn indent(&self, block: &str) -> Result<bool> {
        let id = self.id(block)?;
        let Some(prev) = self.previous_sibling(id) else {
            return Ok(false);
        };
        let n = self
            .tree
            .children_num(TreeParentId::Node(prev))
            .unwrap_or(0);
        self.tree.mov_to(id, TreeParentId::Node(prev), n)?;
        Ok(true)
    }

    /// Shift-Tab: the block moves out to just after its parent; the siblings below it come along
    /// as its children, so the visible order never changes.
    pub fn outdent(&self, block: &str) -> Result<bool> {
        let id = self.id(block)?;
        if self.depth(id) == 0 {
            return Ok(false);
        }
        self.outdent_id(id)?;
        Ok(true)
    }

    fn outdent_id(&self, id: TreeID) -> Result<()> {
        let TreeParentId::Node(parent) = self.parent(id) else {
            return Ok(());
        };
        let below: Vec<TreeID> = {
            let siblings = self
                .tree
                .children(TreeParentId::Node(parent))
                .unwrap_or_default();
            let at = siblings
                .iter()
                .position(|s| *s == id)
                .unwrap_or(siblings.len());
            siblings[at + 1..].to_vec()
        };
        self.tree.mov_after(id, parent)?;
        let first = self.tree.children_num(TreeParentId::Node(id)).unwrap_or(0);
        for (n, s) in (first..).zip(below) {
            self.tree.mov_to(s, TreeParentId::Node(id), n)?;
        }
        Ok(())
    }

    pub fn set_kind(&self, block: &str, kind: Kind) -> Result<()> {
        let meta = self.meta(self.id(block)?)?;
        meta.insert("kind", kind.name())?;
        if kind != Kind::Todo {
            let _ = meta.delete("checked");
        }
        Ok(())
    }

    pub fn set_checked(&self, block: &str, checked: bool) -> Result<()> {
        self.meta(self.id(block)?)?.insert("checked", checked)?;
        Ok(())
    }

    /// Replaces the UTF-16 range `from..to` of the block's text with `with`; the caret lands
    /// after it. What a menu choice does to the `/query` or `@query` that opened it.
    pub fn replace(&self, block: &str, from: u32, to: u32, with: &str) -> Result<Caret> {
        let id = self.id(block)?;
        let text = self.text_of_id(id)?;
        let len = text.len_utf16();
        let from = (from as usize).min(len);
        let to = (to as usize).clamp(from, len);
        if to > from {
            text.delete_utf16(from, to - from)?;
        }
        if !with.is_empty() {
            text.insert_utf16(from, with)?;
        }
        Ok(Caret {
            block: id.to_string(),
            at: (from + utf16_len(with)) as u32,
        })
    }

    /// A `/` menu choice. The `/query` in `from..to` goes; then a block left empty becomes
    /// `kind`, and one that still has text gets a new `kind` block below it. A rule takes no
    /// text, so the caret goes to a paragraph after it.
    pub fn slash(&self, block: &str, from: u32, to: u32, kind: Kind) -> Result<Caret> {
        let stay = self.replace(block, from, to, "")?;
        let id = self.id(block)?;
        let empty = self.text_of_id(id)?.len_utf16() == 0;
        if kind == Kind::Divider {
            if !empty {
                return self.insert_atomic_after(block, kind, None);
            }
            self.set_kind(block, kind)?;
            let (parent, index) = self.slot_after(id)?;
            let next = self.create(parent, index, Kind::Paragraph, "")?;
            return Ok(Caret {
                block: next.to_string(),
                at: 0,
            });
        }
        if kind.is_atomic() {
            // an embed is made from a record, not from the menu
            return Ok(stay);
        }
        if empty {
            self.set_kind(block, kind)?;
            return Ok(Caret {
                block: id.to_string(),
                at: 0,
            });
        }
        let (parent, index) = self.slot_after(id)?;
        let next = self.create(parent, index, kind, "")?;
        Ok(Caret {
            block: next.to_string(),
            at: 0,
        })
    }

    /// A new empty `kind` block just below `block` (and what is nested under it): the `+` in
    /// the gutter.
    pub fn insert_after(&self, block: &str, kind: Kind) -> Result<Caret> {
        if kind.is_atomic() {
            return self.insert_atomic_after(block, kind, None);
        }
        let (parent, index) = self.slot_after(self.id(block)?)?;
        let next = self.create(parent, index, kind, "")?;
        Ok(Caret {
            block: next.to_string(),
            at: 0,
        })
    }

    /// The page as a Markdown document.
    pub fn to_markdown(&self) -> String {
        markdown::write(&self.blocks())
    }

    /// Reads `md` as Markdown and adds its blocks at the end of the page. Answers how many.
    pub fn append_markdown(&self, md: &str) -> Result<usize> {
        let pieces = markdown::parse(md);
        let n = pieces.len();
        let index = self.tree.children_num(TreeParentId::Root).unwrap_or(0);
        self.insert_pieces(TreeParentId::Root, index, pieces, Vec::new())?;
        Ok(n)
    }

    /// A paste over the range `from..to` of a block's text.
    ///
    /// One line into a block that has text goes into that text. Anything else is read as
    /// Markdown and becomes blocks: an empty block turns into the first of them, the rest
    /// follow it, and text that stood after the caret moves to a paragraph below them. A code
    /// block takes what is pasted as it is. The caret lands at the end of what was pasted.
    pub fn paste(&self, block: &str, from: u32, to: u32, text: &str) -> Result<Caret> {
        let mut run = self.paste_begin(block, from, to, text)?;
        while self.paste_step(&mut run, usize::MAX)? {}
        self.paste_end(run)
    }

    /// Starts a paste that is made in steps, so a caller can commit and hand each step on
    /// before the next: syncmesh carries a document update of at most 768 KiB, and a pasted
    /// file can be far more. Call [`Page::paste_step`] until it answers `false`, then
    /// [`Page::paste_end`]. The steps together are one paste (the caller makes them one action).
    pub fn paste_begin(&self, block: &str, from: u32, to: u32, text: &str) -> Result<PasteRun> {
        let id = self.id(block)?;
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let done = |caret: Caret| PasteRun {
            pieces: std::collections::VecDeque::new(),
            parent: TreeParentId::Root,
            index: 0,
            parents: Vec::new(),
            last: id,
            tail: String::new(),
            caret: Some(caret),
        };
        if kind_of(&self.meta(id)?) == Kind::Code {
            return Ok(done(self.replace(block, from, to, &text)?));
        }
        let pasted = text.trim_matches('\n');
        let caret = self.replace(block, from, to, "")?;
        let own = self.text_of_id(id)?;
        let len = own.len_utf16();
        if !pasted.contains('\n') && len > 0 {
            return Ok(done(self.replace(block, caret.at, caret.at, pasted)?));
        }
        let mut pieces: std::collections::VecDeque<markdown::Piece> =
            markdown::parse(pasted).into();
        if pieces.is_empty() {
            return Ok(done(caret));
        }
        let at = (caret.at as usize).min(len);
        let tail = if at < len {
            let units: Vec<u16> = own.to_string().encode_utf16().collect();
            own.delete_utf16(at, len - at)?;
            String::from_utf16_lossy(&units[at..])
        } else {
            String::new()
        };
        let mut parents = Vec::new();
        if at == 0 {
            // the empty block becomes the first pasted block
            if let Some(first) = pieces.pop_front() {
                self.set_kind(block, first.kind)?;
                if !first.md.is_empty() {
                    own.insert_utf16(0, &first.md)?;
                }
                self.dress(id, &first)?;
                parents.push(id);
            }
        }
        let (parent, index) = self.slot_after(id)?;
        Ok(PasteRun {
            pieces,
            parent,
            index,
            parents,
            last: id,
            tail,
            caret: None,
        })
    }

    /// Makes the next blocks of a paste, stopping once their text passes `budget` bytes.
    /// Answers whether more remain.
    pub fn paste_step(&self, run: &mut PasteRun, budget: usize) -> Result<bool> {
        let mut spent = 0usize;
        while let Some(piece) = run.pieces.pop_front() {
            spent = spent.saturating_add(piece.md.len() + 64);
            let depth = (piece.depth as usize).min(run.parents.len());
            let id = if depth == 0 {
                run.index += 1;
                self.create(run.parent, run.index - 1, piece.kind, &piece.md)?
            } else {
                let under = TreeParentId::Node(run.parents[depth - 1]);
                let at = self.tree.children_num(under).unwrap_or(0);
                self.create(under, at, piece.kind, &piece.md)?
            };
            self.dress(id, &piece)?;
            run.parents.truncate(depth);
            run.parents.push(id);
            run.last = id;
            if spent >= budget {
                break;
            }
        }
        Ok(!run.pieces.is_empty())
    }

    /// Ends a paste: the text that stood after the caret goes below what was pasted, and the
    /// caret lands at the end of it.
    pub fn paste_end(&self, run: PasteRun) -> Result<Caret> {
        if let Some(caret) = run.caret {
            return Ok(caret);
        }
        let tail_block = if run.tail.is_empty() {
            None
        } else {
            Some(self.create(run.parent, run.index, Kind::Paragraph, &run.tail)?)
        };
        if kind_of(&self.meta(run.last)?).is_atomic() {
            // a rule holds no caret: it goes to what follows, made now if nothing does
            let next = match tail_block {
                Some(t) => t,
                None => {
                    let (p, i) = self.slot_after(run.last)?;
                    self.create(p, i, Kind::Paragraph, "")?
                }
            };
            return Ok(Caret {
                block: next.to_string(),
                at: 0,
            });
        }
        Ok(Caret {
            block: run.last.to_string(),
            at: self.text_of_id(run.last)?.len_utf16() as u32,
        })
    }

    /// Makes `pieces` as blocks from the slot `index` under `parent`. A piece of depth 0 is a
    /// sibling there; a deeper one goes under the piece before it.
    fn insert_pieces(
        &self,
        parent: TreeParentId,
        index: usize,
        pieces: Vec<markdown::Piece>,
        parents: Vec<TreeID>,
    ) -> Result<()> {
        let mut run = PasteRun {
            pieces: pieces.into(),
            parent,
            index,
            parents,
            last: TreeID::new(0, 0),
            tail: String::new(),
            caret: None,
        };
        while self.paste_step(&mut run, usize::MAX)? {}
        Ok(())
    }

    /// What a piece holds beside its kind and text.
    fn dress(&self, id: TreeID, piece: &markdown::Piece) -> Result<()> {
        let meta = self.meta(id)?;
        if piece.checked {
            meta.insert("checked", true)?;
        }
        if !piece.lang.is_empty() {
            meta.insert("lang", piece.lang.as_str())?;
        }
        Ok(())
    }

    /// "Turn into": the block keeps its text and becomes `kind`. A rule drops the text.
    pub fn turn_into(&self, block: &str, kind: Kind, at: u32) -> Result<Caret> {
        if kind.is_atomic() {
            return self.slash(block, 0, u32::MAX, kind);
        }
        self.set_kind(block, kind)?;
        let len = self.text(block)?.len_utf16() as u32;
        Ok(Caret {
            block: self.id(block)?.to_string(),
            at: at.min(len),
        })
    }

    /// Copies a block and everything under it to just below it. Answers the copy's id.
    pub fn duplicate(&self, block: &str) -> Result<String> {
        let id = self.id(block)?;
        let (parent, index) = self.slot_after(id)?;
        Ok(self.copy_to(id, parent, index)?.to_string())
    }

    fn copy_to(&self, from: TreeID, parent: TreeParentId, index: usize) -> Result<TreeID> {
        let meta = self.meta(from)?;
        let md = self.text_of_id(from)?.to_string();
        let id = self.create(parent, index, kind_of(&meta), &md)?;
        let to = self.meta(id)?;
        for key in ["checked", "ref", "lang"] {
            if let Some(ValueOrContainer::Value(v)) = meta.get(key) {
                to.insert(key, v)?;
            }
        }
        let children = self
            .tree
            .children(TreeParentId::Node(from))
            .unwrap_or_default();
        for (n, child) in children.into_iter().enumerate() {
            self.copy_to(child, TreeParentId::Node(id), n)?;
        }
        Ok(id)
    }

    /// Moves a block (with its children) to just before `before`, or to the end when `None`.
    pub fn move_before(&self, block: &str, before: Option<&str>) -> Result<()> {
        let id = self.id(block)?;
        match before {
            Some(b) => self.tree.mov_before(id, self.id(b)?)?,
            None => {
                let n = self.tree.children_num(TreeParentId::Root).unwrap_or(0);
                self.tree.mov_to(id, TreeParentId::Root, n)?
            }
        }
        Ok(())
    }

    /// Moves a block (with what is nested under it) one place up or down among its siblings.
    /// Answers whether it moved: the first block does not go up, nor the last down.
    pub fn nudge(&self, block: &str, down: bool) -> Result<bool> {
        let id = self.id(block)?;
        if down {
            let Some(next) = self.next_sibling(id) else {
                return Ok(false);
            };
            self.tree.mov_after(id, next)?;
        } else {
            let Some(previous) = self.previous_sibling(id) else {
                return Ok(false);
            };
            self.tree.mov_before(id, previous)?;
        }
        Ok(true)
    }

    /// Deletes blocks (a block selection's Backspace). The caret goes to the block before the
    /// first one, at its end, or to a fresh paragraph when the page would be empty.
    pub fn delete_blocks(&self, blocks: &[&str]) -> Result<Caret> {
        let ids: Vec<TreeID> = blocks.iter().map(|b| self.id(b)).collect::<Result<_>>()?;
        let before = ids.first().and_then(|first| self.previous_in_order(*first));
        for id in &ids {
            if self.tree.contains(*id) && !self.tree.is_node_deleted(id).unwrap_or(true) {
                self.tree.delete(*id)?;
            }
        }
        match before {
            Some(prev) if !kind_of(&self.meta(prev)?).is_atomic() => {
                let at = self.text_of_id(prev)?.len_utf16() as u32;
                Ok(Caret {
                    block: prev.to_string(),
                    at,
                })
            }
            _ => {
                if self.tree.children_num(TreeParentId::Root).unwrap_or(0) == 0 {
                    let id = self.append(Kind::Paragraph, "")?;
                    return Ok(Caret { block: id, at: 0 });
                }
                let first = self.tree.children(TreeParentId::Root).unwrap_or_default()[0];
                Ok(Caret {
                    block: first.to_string(),
                    at: 0,
                })
            }
        }
    }

    // ---- navigation (the view asks; nothing changes) ----

    /// The text block above or below in reading order, skipping rules and cards.
    pub fn neighbour(&self, block: &str, down: bool) -> Result<Option<String>> {
        let mut id = self.id(block)?;
        loop {
            let next = if down {
                self.next_in_order(id)
            } else {
                self.previous_in_order(id)
            };
            match next {
                None => return Ok(None),
                Some(n) if kind_of(&self.meta(n)?).is_atomic() => id = n,
                Some(n) => return Ok(Some(n.to_string())),
            }
        }
    }

    // ---- tree helpers ----

    fn id(&self, block: &str) -> Result<TreeID> {
        let id = TreeID::try_from(block).map_err(|_| Error::UnknownBlock(block.into()))?;
        if !self.tree.contains(id) || self.tree.is_node_deleted(&id).unwrap_or(true) {
            return Err(Error::UnknownBlock(block.into()));
        }
        Ok(id)
    }

    fn meta(&self, id: TreeID) -> Result<LoroMap> {
        Ok(self.tree.get_meta(id)?)
    }

    fn text_of_id(&self, id: TreeID) -> Result<LoroText> {
        let meta = self.meta(id)?;
        match text_of(&meta) {
            Some(t) => Ok(t),
            None => Ok(meta.insert_container("md", LoroText::new())?),
        }
    }

    fn parent(&self, id: TreeID) -> TreeParentId {
        self.tree.parent(id).unwrap_or(TreeParentId::Root)
    }

    fn depth(&self, id: TreeID) -> u32 {
        let mut d = 0;
        let mut at = id;
        while let TreeParentId::Node(p) = self.parent(at) {
            d += 1;
            at = p;
        }
        d
    }

    fn siblings(&self, id: TreeID) -> Vec<TreeID> {
        self.tree.children(self.parent(id)).unwrap_or_default()
    }

    /// The parent and index the block sits at.
    fn slot_of(&self, id: TreeID) -> Result<(TreeParentId, usize)> {
        let siblings = self.siblings(id);
        let i = siblings
            .iter()
            .position(|s| *s == id)
            .ok_or_else(|| Error::UnknownBlock(id.to_string()))?;
        Ok((self.parent(id), i))
    }

    fn slot_after(&self, id: TreeID) -> Result<(TreeParentId, usize)> {
        let (p, i) = self.slot_of(id)?;
        Ok((p, i + 1))
    }

    fn previous_sibling(&self, id: TreeID) -> Option<TreeID> {
        let s = self.siblings(id);
        let i = s.iter().position(|x| *x == id)?;
        i.checked_sub(1).map(|j| s[j])
    }

    fn next_sibling(&self, id: TreeID) -> Option<TreeID> {
        let s = self.siblings(id);
        let i = s.iter().position(|x| *x == id)?;
        s.get(i + 1).copied()
    }

    fn last_descendant(&self, id: TreeID) -> TreeID {
        let mut at = id;
        while let Some(last) = self
            .tree
            .children(TreeParentId::Node(at))
            .and_then(|c| c.last().copied())
        {
            at = last;
        }
        at
    }

    /// The block drawn just above, depth-first.
    fn previous_in_order(&self, id: TreeID) -> Option<TreeID> {
        match self.previous_sibling(id) {
            Some(prev) => Some(self.last_descendant(prev)),
            None => match self.parent(id) {
                TreeParentId::Node(p) => Some(p),
                _ => None,
            },
        }
    }

    /// The block drawn just below, depth-first.
    fn next_in_order(&self, id: TreeID) -> Option<TreeID> {
        if let Some(first) = self
            .tree
            .children(TreeParentId::Node(id))
            .and_then(|c| c.first().copied())
        {
            return Some(first);
        }
        let mut at = id;
        loop {
            if let Some(next) = self.next_sibling(at) {
                return Some(next);
            }
            match self.parent(at) {
                TreeParentId::Node(p) => at = p,
                _ => return None,
            }
        }
    }
}

fn kind_of(meta: &LoroMap) -> Kind {
    match meta.get("kind") {
        Some(ValueOrContainer::Value(v)) => v
            .as_string()
            .and_then(|s| Kind::parse(s))
            .unwrap_or(Kind::Paragraph),
        _ => Kind::Paragraph,
    }
}

fn text_of(meta: &LoroMap) -> Option<LoroText> {
    match meta.get("md") {
        Some(ValueOrContainer::Container(Container::Text(t))) => Some(t),
        _ => None,
    }
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Turns `text` into `value` with one splice over the differing middle (UTF-16).
fn splice_to(text: &LoroText, value: &str) -> LoroResult<()> {
    let old: Vec<u16> = text.to_string().encode_utf16().collect();
    let new: Vec<u16> = value.encode_utf16().collect();
    if old == new {
        return Ok(());
    }
    let mut start = 0;
    while start < old.len() && start < new.len() && old[start] == new[start] {
        start += 1;
    }
    // never split a surrogate pair
    if start > 0 && is_high_surrogate(old.get(start - 1).copied()) {
        start -= 1;
    }
    let mut end_old = old.len();
    let mut end_new = new.len();
    while end_old > start && end_new > start && old[end_old - 1] == new[end_new - 1] {
        end_old -= 1;
        end_new -= 1;
    }
    if end_old < old.len() && is_low_surrogate(old.get(end_old).copied()) {
        end_old += 1;
        end_new += 1;
    }
    let inserted = String::from_utf16_lossy(&new[start..end_new]);
    text.splice_utf16(start, end_old - start, &inserted)?;
    Ok(())
}

fn is_high_surrogate(u: Option<u16>) -> bool {
    matches!(u, Some(0xD800..=0xDBFF))
}

fn is_low_surrogate(u: Option<u16>) -> bool {
    matches!(u, Some(0xDC00..=0xDFFF))
}
