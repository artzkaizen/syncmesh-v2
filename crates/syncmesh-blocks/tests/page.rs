//! The keys of Q1 on the model: Enter, Backspace, Delete, Tab, the shortcuts, and that two
//! replicas editing concurrently converge with the block structure intact.

use syncmesh_blocks::{Caret, Kind, Page};
use syncmesh_loro::loro::{self, LoroDoc};

fn doc(peer: u64) -> LoroDoc {
    let d = LoroDoc::new();
    d.set_peer_id(peer).unwrap();
    d
}

fn texts(p: &Page) -> Vec<String> {
    p.blocks().into_iter().map(|b| b.md).collect()
}

fn shape(p: &Page) -> Vec<(String, &'static str, u32)> {
    p.blocks()
        .into_iter()
        .map(|b| (b.md, b.kind.name(), b.depth))
        .collect()
}

fn sync(from: &LoroDoc, to: &LoroDoc) {
    from.commit();
    to.import(
        &from
            .export(loro::ExportMode::updates(&to.oplog_vv()))
            .unwrap(),
    )
    .unwrap();
}

#[test]
fn enter_mid_text_splits_and_the_caret_follows_the_tail() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "Hello brave new world").unwrap();
    let c = p.enter(&a, 12).unwrap();
    assert_eq!(texts(&p), ["Hello brave ", "new world"]);
    assert_eq!(c.at, 0);
    assert_eq!(c.block, p.blocks()[1].id);
}

#[test]
fn enter_at_the_end_makes_an_empty_block_and_lists_continue() {
    let d = doc(1);
    let p = Page::new(&d);
    let h = p.append(Kind::H1, "Title").unwrap();
    let c = p.enter(&h, 5).unwrap();
    assert_eq!(
        p.kind(&c.block).unwrap(),
        Kind::Paragraph,
        "a heading's next line is text"
    );
    let li = p.append(Kind::Bullet, "one").unwrap();
    let c = p.enter(&li, 3).unwrap();
    assert_eq!(p.kind(&c.block).unwrap(), Kind::Bullet);
    // Enter on the empty bullet ends the list
    let c2 = p.enter(&c.block, 0).unwrap();
    assert_eq!(c2.block, c.block);
    assert_eq!(p.kind(&c.block).unwrap(), Kind::Paragraph);
}

#[test]
fn enter_at_the_start_opens_a_block_above_and_keeps_the_text_id() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "text").unwrap();
    let c = p.enter(&a, 0).unwrap();
    assert_eq!(texts(&p), ["", "text"]);
    assert_eq!(
        c,
        Caret {
            block: a.clone(),
            at: 0
        }
    );
    assert_eq!(p.blocks()[1].id, a);
}

#[test]
fn backspace_at_the_start_merges_and_the_caret_sits_at_the_join() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "Hello ").unwrap();
    let b = p.append(Kind::Paragraph, "world").unwrap();
    let c = p.backspace_at_start(&b).unwrap().unwrap();
    assert_eq!(texts(&p), ["Hello world"]);
    assert_eq!(c, Caret { block: a, at: 6 });
}

#[test]
fn backspace_unstyles_first_then_outdents_then_merges() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "above").unwrap();
    let li = p.append_child(&a, Kind::Bullet, "item").unwrap();
    p.backspace_at_start(&li).unwrap();
    assert_eq!(
        shape(&p),
        [("above".into(), "p", 0), ("item".into(), "p", 1)]
    );
    p.backspace_at_start(&li).unwrap();
    assert_eq!(
        shape(&p),
        [("above".into(), "p", 0), ("item".into(), "p", 0)]
    );
    let c = p.backspace_at_start(&li).unwrap().unwrap();
    assert_eq!(texts(&p), ["aboveitem"]);
    assert_eq!(c.at, 5);
}

#[test]
fn backspace_on_the_first_block_does_nothing() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "first").unwrap();
    assert_eq!(p.backspace_at_start(&a).unwrap(), None);
    assert_eq!(texts(&p), ["first"]);
}

#[test]
fn merging_keeps_the_merged_blocks_children_in_view_order() {
    let d = doc(1);
    let p = Page::new(&d);
    p.append(Kind::Paragraph, "a").unwrap();
    let b = p.append(Kind::Paragraph, "b").unwrap();
    p.append_child(&b, Kind::Bullet, "b1").unwrap();
    p.append(Kind::Paragraph, "c").unwrap();
    p.backspace_at_start(&b).unwrap();
    assert_eq!(texts(&p), ["ab", "b1", "c"]);
}

#[test]
fn delete_at_the_end_pulls_the_next_block_up() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "one ").unwrap();
    p.append(Kind::Paragraph, "two").unwrap();
    let c = p.delete_at_end(&a).unwrap().unwrap();
    assert_eq!(texts(&p), ["one two"]);
    assert_eq!(c, Caret { block: a, at: 4 });
}

#[test]
fn tab_and_shift_tab_keep_the_reading_order() {
    let d = doc(1);
    let p = Page::new(&d);
    p.append(Kind::Bullet, "1").unwrap();
    let two = p.append(Kind::Bullet, "2").unwrap();
    let three = p.append(Kind::Bullet, "3").unwrap();
    assert!(p.indent(&two).unwrap());
    assert!(p.indent(&three).unwrap());
    assert_eq!(shape(&p).iter().map(|s| s.2).collect::<Vec<_>>(), [0, 1, 1]);
    // outdent the middle one: "3" becomes its child, order stays 1, 2, 3
    assert!(p.outdent(&two).unwrap());
    assert_eq!(
        shape(&p)
            .iter()
            .map(|s| (s.0.clone(), s.2))
            .collect::<Vec<_>>(),
        [("1".to_string(), 0), ("2".into(), 0), ("3".into(), 1)]
    );
}

#[test]
fn markdown_shortcuts_set_the_kind_and_drop_the_prefix() {
    let d = doc(1);
    let p = Page::new(&d);
    for (typed, kind) in [
        ("# ", Kind::H1),
        ("## ", Kind::H2),
        ("- ", Kind::Bullet),
        ("1. ", Kind::Number),
        ("[] ", Kind::Todo),
        ("> ", Kind::Quote),
        ("``` ", Kind::Code),
    ] {
        let b = p.append(Kind::Paragraph, "").unwrap();
        let c = p
            .typed(&b, typed)
            .unwrap()
            .expect("a shortcut moves the caret");
        assert_eq!(
            (p.kind(&b).unwrap(), c.at, p.text(&b).unwrap().to_string()),
            (kind, 0, String::new())
        );
    }
    // inside a heading, "# " is just text
    let h = p.append(Kind::H1, "").unwrap();
    assert_eq!(p.typed(&h, "# ").unwrap(), None);
    // a rule makes a paragraph below for the caret
    let r = p.append(Kind::Paragraph, "").unwrap();
    let c = p.typed(&r, "---").unwrap().unwrap();
    assert_eq!(p.kind(&r).unwrap(), Kind::Divider);
    assert_ne!(c.block, r);
}

#[test]
fn numbered_items_count_within_their_run() {
    let d = doc(1);
    let p = Page::new(&d);
    for s in ["a", "b"] {
        p.append(Kind::Number, s).unwrap();
    }
    p.append(Kind::Paragraph, "break").unwrap();
    p.append(Kind::Number, "c").unwrap();
    assert_eq!(
        p.blocks().iter().map(|b| b.number).collect::<Vec<_>>(),
        [1, 2, 0, 1]
    );
}

#[test]
fn typing_is_a_minimal_splice_so_concurrent_edits_in_one_block_survive() {
    let a = doc(1);
    let pa = Page::new(&a);
    let id = pa.append(Kind::Paragraph, "the quick fox").unwrap();
    let b = doc(2);
    sync(&a, &b);
    let pb = Page::new(&b);
    pa.typed(&id, "the quick brown fox").unwrap();
    pb.typed(&id, "the quick fox jumps").unwrap();
    sync(&a, &b);
    sync(&b, &a);
    assert_eq!(texts(&pa), ["the quick brown fox jumps"]);
    assert_eq!(texts(&pa), texts(&pb));
}

#[test]
fn utf16_offsets_and_emoji_are_respected() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "a😀b").unwrap(); // 😀 is two UTF-16 units
    let c = p.enter(&a, 3).unwrap();
    assert_eq!(texts(&p), ["a😀", "b"]);
    assert_eq!(c.at, 0);
    p.typed(&c.block, "b😀").unwrap();
    assert_eq!(texts(&p)[1], "b😀");
}

#[test]
fn concurrent_split_and_edit_converge_with_structure_intact() {
    let a = doc(1);
    let pa = Page::new(&a);
    let id = pa.append(Kind::Paragraph, "Hello brave new world").unwrap();
    pa.append(Kind::Paragraph, "second").unwrap();
    let b = doc(2);
    sync(&a, &b);
    let pb = Page::new(&b);
    pa.enter(&id, 12).unwrap(); // A splits
    let second = pb.blocks()[1].id.clone();
    pb.typed(&second, "second!").unwrap(); // B edits the next block
    pb.typed(&id, "Oh. Hello brave new world").unwrap(); // and the start of the split one
    sync(&a, &b);
    sync(&b, &a);
    assert_eq!(texts(&pa), ["Oh. Hello brave ", "new world", "second!"]);
    assert_eq!(texts(&pa), texts(&pb));
}

#[test]
fn neighbour_skips_rules_and_cards() {
    let d = doc(1);
    let p = Page::new(&d);
    let a = p.append(Kind::Paragraph, "a").unwrap();
    let c = p
        .insert_atomic_after(&a, Kind::Embed, Some("TCK-201"))
        .unwrap();
    assert_eq!(p.neighbour(&a, true).unwrap(), Some(c.block.clone()));
    assert_eq!(p.neighbour(&c.block, false).unwrap(), Some(a));
    assert_eq!(p.blocks()[1].reference.as_deref(), Some("TCK-201"));
}

#[test]
fn a_slash_choice_turns_an_empty_block_and_opens_one_below_a_full_one() {
    let doc = LoroDoc::new();
    let p = Page::new(&doc);
    let a = p.append(Kind::Paragraph, "/head").unwrap();
    let c = p.slash(&a, 0, 5, Kind::H2).unwrap();
    assert_eq!((c.block.as_str(), c.at), (a.as_str(), 0));
    assert_eq!(p.kind(&a).unwrap(), Kind::H2);
    assert_eq!(p.text(&a).unwrap().to_string(), "");

    let b = p.append(Kind::Paragraph, "Kept /todo").unwrap();
    let c = p.slash(&b, 5, 10, Kind::Todo).unwrap();
    assert_ne!(c.block, b);
    assert_eq!(p.text(&b).unwrap().to_string(), "Kept ");
    assert_eq!(p.kind(&b).unwrap(), Kind::Paragraph);
    assert_eq!(p.kind(&c.block).unwrap(), Kind::Todo);
    let order: Vec<String> = p.blocks().into_iter().map(|x| x.id).collect();
    assert_eq!(order, [a, b, c.block]);
}

#[test]
fn a_slash_rule_leaves_a_paragraph_to_type_in() {
    let doc = LoroDoc::new();
    let p = Page::new(&doc);
    let a = p.append(Kind::Paragraph, "/div").unwrap();
    let c = p.slash(&a, 0, 4, Kind::Divider).unwrap();
    let kinds: Vec<Kind> = p.blocks().into_iter().map(|x| x.kind).collect();
    assert_eq!(kinds, [Kind::Divider, Kind::Paragraph]);
    assert_eq!(p.blocks()[1].id, c.block);
}

#[test]
fn replace_puts_text_in_a_range_and_the_caret_after_it() {
    let doc = LoroDoc::new();
    let p = Page::new(&doc);
    let a = p.append(Kind::Paragraph, "Ask @mar about it").unwrap();
    let c = p.replace(&a, 4, 8, "@DOC-12 ").unwrap();
    assert_eq!(p.text(&a).unwrap().to_string(), "Ask @DOC-12  about it");
    assert_eq!(c.at, 12);
}

#[test]
fn turn_into_keeps_the_text_and_duplicate_copies_the_subtree() {
    let doc = LoroDoc::new();
    let p = Page::new(&doc);
    let a = p.append(Kind::Todo, "Parent").unwrap();
    p.set_checked(&a, true).unwrap();
    p.append_child(&a, Kind::Bullet, "Child").unwrap();
    let z = p.append(Kind::Paragraph, "Last").unwrap();
    let copy = p.duplicate(&a).unwrap();
    let rows: Vec<(String, u32, bool)> = p
        .blocks()
        .into_iter()
        .map(|x| (x.md, x.depth, x.checked))
        .collect();
    assert_eq!(
        rows,
        [
            ("Parent".to_string(), 0, true),
            ("Child".to_string(), 1, false),
            ("Parent".to_string(), 0, true),
            ("Child".to_string(), 1, false),
            ("Last".to_string(), 0, false),
        ]
    );
    assert_ne!(copy, a);
    let c = p.turn_into(&z, Kind::Callout, 2).unwrap();
    assert_eq!((p.kind(&z).unwrap(), c.at), (Kind::Callout, 2));
    assert_eq!(p.text(&z).unwrap().to_string(), "Last");
}

#[test]
fn every_kind_in_the_registry_has_a_label_and_its_own_words() {
    use syncmesh_blocks::KINDS;
    for k in KINDS {
        assert!(!k.label.is_empty());
        assert!(Kind::parse(k.kind.name()) == Some(k.kind));
        assert_eq!(k.words, k.words.to_lowercase());
    }
    assert!(KINDS.iter().all(|k| k.kind != Kind::Embed));
}

#[test]
fn nudge_moves_a_block_with_its_children_among_its_siblings() {
    let doc = LoroDoc::new();
    let p = Page::new(&doc);
    let a = p.append(Kind::Paragraph, "A").unwrap();
    let b = p.append(Kind::Bullet, "B").unwrap();
    p.append_child(&b, Kind::Bullet, "B1").unwrap();
    let c = p.append(Kind::Paragraph, "C").unwrap();
    let order = |p: &Page| {
        p.blocks()
            .into_iter()
            .map(|x| x.md)
            .collect::<Vec<_>>()
            .join(" ")
    };
    assert!(p.nudge(&b, false).unwrap());
    assert_eq!(order(&p), "B B1 A C");
    assert!(
        !p.nudge(&b, false).unwrap(),
        "the first block does not go up"
    );
    assert!(p.nudge(&b, true).unwrap());
    assert!(p.nudge(&b, true).unwrap());
    assert_eq!(order(&p), "A C B B1");
    assert!(
        !p.nudge(&b, true).unwrap(),
        "the last block does not go down"
    );
    let _ = (a, c);
}
