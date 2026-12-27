//! Real Markdown files through the importer: every `.md` under the folders named in
//! `SYNCMESH_MD_ROOTS` (separated by `:`) is read, made into a page, written back and read
//! again. Without the variable the test passes without reading anything.
//!
//! ```sh
//! SYNCMESH_MD_ROOTS=~/notes:~/code/docs cargo test -p syncmesh-blocks --test markdown_files -- --nocapture
//! ```

use std::path::{Path, PathBuf};
use std::time::Instant;

use syncmesh_blocks::markdown::{self, Piece};
use syncmesh_blocks::{Kind, Page};
use syncmesh_loro::loro::LoroDoc;

fn files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if path.is_dir() {
            if !matches!(
                name.as_ref(),
                "node_modules" | "target" | ".git" | "dist" | "build"
            ) {
                files(&path, out);
            }
        } else if name.ends_with(".md") {
            out.push(path);
        }
    }
}

/// The page's blocks as the pieces they were read from.
fn pieces_of(page: &Page) -> Vec<Piece> {
    page.blocks()
        .into_iter()
        .map(|b| Piece {
            kind: b.kind,
            depth: b.depth,
            md: b.md,
            checked: b.checked,
            lang: b.lang,
        })
        .collect()
}

fn first_difference(a: &[Piece], b: &[Piece]) -> String {
    for (n, (x, y)) in a.iter().zip(b).enumerate() {
        if x != y {
            return format!("piece {n}:\n  first  {x:?}\n  second {y:?}");
        }
    }
    format!("{} pieces, then {}", a.len(), b.len())
}

#[test]
fn real_files_survive_import_and_export() {
    let Ok(roots) = std::env::var("SYNCMESH_MD_ROOTS") else {
        return;
    };
    let mut paths = Vec::new();
    for root in roots.split(':').filter(|r| !r.is_empty()) {
        files(Path::new(root), &mut paths);
    }
    paths.sort();
    let started = Instant::now();
    let (mut bytes, mut blocks, mut failures) = (0usize, 0usize, Vec::new());
    let mut by_kind = std::collections::BTreeMap::<&'static str, usize>::new();
    let mut largest = (0usize, PathBuf::new());
    for path in &paths {
        let Ok(source) = std::fs::read_to_string(path) else {
            continue;
        };
        bytes += source.len();
        let read = markdown::parse(&source);
        blocks += read.len();
        if read.len() > largest.0 {
            largest = (read.len(), path.clone());
        }
        for p in &read {
            *by_kind
                .entry(if p.lang == markdown::TABLE {
                    "table"
                } else {
                    p.kind.name()
                })
                .or_default() += 1;
        }

        // into a page, as an import does
        let doc = LoroDoc::new();
        let page = Page::new(&doc);
        page.append_markdown(&source).unwrap();
        doc.commit();
        let imported = pieces_of(&page);
        if imported != read {
            failures.push(format!(
                "{}: the page differs from what was read\n{}",
                path.display(),
                first_difference(&read, &imported)
            ));
            continue;
        }

        // written back and read again: the same page
        let again = markdown::parse(&page.to_markdown());
        if again != read {
            failures.push(format!(
                "{}: written and read back, it differs\n{}",
                path.display(),
                first_difference(&read, &again)
            ));
            continue;
        }

        // pasted into an empty block, as a person does
        let doc = LoroDoc::new();
        let page = Page::new(&doc);
        let empty = page.append(Kind::Paragraph, "").unwrap();
        page.paste(&empty, 0, 0, &source).unwrap();
        doc.commit();
        let pasted = pieces_of(&page);
        // a paste that ends on a rule adds a paragraph for the caret
        let pasted = match (pasted.last(), read.last()) {
            (Some(l), Some(r))
                if r.kind == Kind::Divider && l.kind == Kind::Paragraph && l.md.is_empty() =>
            {
                pasted[..pasted.len() - 1].to_vec()
            }
            _ => pasted,
        };
        if !read.is_empty() && pasted != read {
            failures.push(format!(
                "{}: pasted, it differs\n{}",
                path.display(),
                first_difference(&read, &pasted)
            ));
        }
    }
    println!(
        "{} files · {:.1} MB · {} blocks · {:.1} s · largest {} blocks ({})",
        paths.len(),
        bytes as f64 / 1e6,
        blocks,
        started.elapsed().as_secs_f64(),
        largest.0,
        largest.1.display()
    );
    println!("{by_kind:?}");
    for f in failures.iter().take(12) {
        println!("\n{f}");
    }
    assert!(
        failures.is_empty(),
        "{} of {} files failed",
        failures.len(),
        paths.len()
    );
}
