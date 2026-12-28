//! Finds the spacing in the app's own source that isn't a lattice name.
//!
//! It works on Rust tokens, so comments and strings don't count and code
//! inside a macro call does. It has no types: anything it can't trace to a
//! name, such as a variable or a sum, is reported.
//!
//! It can't see space made another way: an empty element with a height, a
//! `top` or `left` offset, `point(…)`, a number passed to a helper that is
//! itself listed, arithmetic on a constant without a spacing word in its name,
//! or a new value for such a constant. Nor can it see inside Bezel.
#![allow(clippy::unwrap_used)]

use proc_macro2::{Delimiter, Group, Span, TokenStream, TokenTree};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub(super) const NAMES: [&str; 7] = ["NUDGE", "TIGHT", "SNUG", "GAP", "INSET", "BLOCK", "MARGIN"];

/// GPUI's methods that take a padding, margin or gap.
const METHODS: [&str; 18] = [
    "p",
    "px",
    "py",
    "pt",
    "pb",
    "pl",
    "pr",
    "m",
    "mx",
    "my",
    "mt",
    "mb",
    "ml",
    "mr",
    "gap",
    "gap_x",
    "gap_y",
    "snap_to_window_with_margin",
];

/// A constant with one of these words in its name holds spacing, even when
/// only arithmetic uses it (the pane layout).
const SPACING_WORDS: [&str; 9] = [
    "GAP", "PAD", "PADDING", "MARGIN", "INSET", "SPACE", "SPACING", "INDENT", "GUTTER",
];

/// Each file's spacing that isn't a name, by its text, with its lines.
pub(super) type Found = BTreeMap<(String, String), Vec<usize>>;

struct Constant {
    file: String,
    value: Vec<TokenTree>,
}

#[derive(Default)]
struct Scan {
    constants: BTreeMap<String, Vec<Constant>>,
    /// File, line, text, and the value to trace; none is never a name.
    uses: Vec<(String, usize, String, Option<Vec<TokenTree>>)>,
}

/// The crate's source files outside its tests, found through its `mod` lines.
pub(crate) fn app_files() -> Vec<(String, TokenStream)> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    crate_files(&src, &["lib.rs", "tmux_main.rs"])
}

/// The same for the crate whose `src` holds these roots.
pub(crate) fn crate_files(src: &Path, roots: &[&str]) -> Vec<(String, TokenStream)> {
    let mut files = BTreeMap::new();
    for root in roots {
        load(src, src.join(root), true, &mut files);
    }
    files.into_iter().collect()
}

/// `owns_dir`: the file's modules sit beside it, not in a folder of its name.
fn load(src: &Path, path: PathBuf, owns_dir: bool, files: &mut BTreeMap<String, TokenStream>) {
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let tokens: TokenStream = text
        .parse()
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let beside = path.parent().unwrap().to_owned();
    let below = if owns_dir {
        beside.clone()
    } else {
        path.with_extension("")
    };
    let name = path.strip_prefix(src).unwrap().to_str().unwrap().to_owned();
    let trees: Vec<_> = tokens.clone().into_iter().collect();
    if files.insert(name, tokens).is_some() {
        return;
    }
    let mut at = 0;
    while at < trees.len() {
        if let Some(end) = test_item_end(&trees, at) {
            at = end;
            continue;
        }
        if is_ident(trees.get(at), "mod")
            && let Some(TokenTree::Ident(module)) = trees.get(at + 1)
            && is_punct(trees.get(at + 2), ';')
        {
            match path_attribute(&trees[..at]) {
                Some(file) => load(src, beside.join(file), true, files),
                None => {
                    let folder = below.join(format!("{module}/mod.rs"));
                    match folder.exists() {
                        true => load(src, folder, true, files),
                        false => load(src, below.join(format!("{module}.rs")), false, files),
                    }
                }
            }
        }
        at += 1;
    }
}

/// The `#[path = "…"]` among the attributes right before a `mod`.
fn path_attribute(before: &[TokenTree]) -> Option<String> {
    let mut end = before.len();
    // Skip `pub` and `pub(crate)`.
    if matches!(before.get(end.wrapping_sub(1)), Some(TokenTree::Group(g)) if g.delimiter() == Delimiter::Parenthesis)
    {
        end -= 1;
    }
    if is_ident(before.get(end.wrapping_sub(1)), "pub") {
        end -= 1;
    }
    while end >= 2 && is_punct(before.get(end - 2), '#') {
        let TokenTree::Group(attribute) = &before[end - 1] else {
            break;
        };
        let inner: Vec<_> = attribute.stream().into_iter().collect();
        if is_ident(inner.first(), "path") {
            return Some(inner[2].to_string().trim_matches('"').to_owned());
        }
        end -= 2;
    }
    None
}

/// Where the item after a `#[cfg(test)]` at `at` ends.
pub(crate) fn test_item_end(trees: &[TokenTree], at: usize) -> Option<usize> {
    let attribute = |at: usize| match (trees.get(at), trees.get(at + 1)) {
        (Some(TokenTree::Punct(hash)), Some(TokenTree::Group(group)))
            if hash.as_char() == '#' && group.delimiter() == Delimiter::Bracket =>
        {
            Some(group.stream().to_string().replace(' ', ""))
        }
        _ => None,
    };
    let text = attribute(at)?;
    if text != "cfg(test)" && !text.starts_with("cfg(all(test,") {
        return None;
    }
    let mut at = at + 2;
    while attribute(at).is_some() {
        at += 2;
    }
    let item = trees[at..].iter().take(3).any(|tree| {
        matches!(tree, TokenTree::Ident(word) if [
            "fn", "mod", "impl", "struct", "enum", "use", "const", "static", "type", "trait",
        ]
        .contains(&word.to_string().as_str()))
    });
    while let Some(tree) = trees.get(at) {
        at += 1;
        let ends = match tree {
            TokenTree::Group(group) => group.delimiter() == Delimiter::Brace,
            TokenTree::Punct(mark) => mark.as_char() == ';' || (!item && mark.as_char() == ','),
            _ => false,
        };
        if ends {
            break;
        }
    }
    Some(at)
}

pub(super) fn violations(files: &[(String, TokenStream)]) -> Found {
    let mut scan = Scan::default();
    for (file, tokens) in files {
        scan.read(file, &tokens.clone().into_iter().collect::<Vec<_>>());
    }
    let mut found = Found::new();
    for (file, line, text, value) in &scan.uses {
        if !value
            .as_ref()
            .is_some_and(|value| scan.is_name(file, value, 0))
        {
            found
                .entry((file.clone(), text.clone()))
                .or_default()
                .push(*line);
        }
    }
    found
}

impl Scan {
    fn read(&mut self, file: &str, trees: &[TokenTree]) {
        let mut at = 0;
        while at < trees.len() {
            if let Some(end) = test_item_end(trees, at) {
                at = end;
                continue;
            }
            match &trees[at] {
                TokenTree::Group(group) => {
                    self.read(file, &group.stream().into_iter().collect::<Vec<_>>());
                }
                TokenTree::Ident(word) if word == "const" || word == "static" => {
                    self.constant(file, trees, at);
                }
                TokenTree::Ident(word) if word == "EdgesRefinement" => {
                    self.report(file, word.span(), word.to_string(), None);
                }
                TokenTree::Ident(word) => self.word(file, trees, at, &word.to_string()),
                _ => {}
            }
            at += 1;
        }
    }

    fn report(&mut self, file: &str, span: Span, text: String, value: Option<Vec<TokenTree>>) {
        self.uses
            .push((file.to_owned(), span.start().line, text, value));
    }

    /// A method call (`.gap(…)`, `.gap_2()`), a method by path (`Styled::p`),
    /// or a write to a style's own field (`style.padding.left = …`).
    fn word(&mut self, file: &str, trees: &[TokenTree], at: usize, word: &str) {
        let before = |back: usize| at.checked_sub(back).and_then(|at| trees.get(at));
        let span = trees[at].span();
        let taking = METHODS.contains(&word);
        if is_punct(before(1), ':') && is_punct(before(2), ':') {
            let styled = matches!(before(3), Some(TokenTree::Ident(owner))
                if ["Styled", "Div", "Stateful"].contains(&owner.to_string().as_str()))
                || is_punct(before(3), '>');
            if styled && (taking || is_fixed_step(word)) {
                self.report(file, span, format!("::{word}"), None);
            }
            return;
        }
        // Not `..px(8.)`, a range.
        if !is_punct(before(1), '.') || is_punct(before(2), '.') {
            return;
        }
        match trees.get(at + 1) {
            Some(TokenTree::Group(call)) if call.delimiter() == Delimiter::Parenthesis => {
                if taking {
                    let value = call.stream().into_iter().collect();
                    self.report(file, span, format!(".{word}{}", text(call)), Some(value));
                } else if is_fixed_step(word) {
                    self.report(file, span, format!(".{word}()"), None);
                }
            }
            _ if ["padding", "margin", "gap"].contains(&word) => {
                let side = if is_punct(trees.get(at + 1), '.') {
                    2
                } else {
                    0
                };
                if is_punct(trees.get(at + side + 1), '=')
                    && !is_punct(trees.get(at + side + 2), '=')
                {
                    self.report(file, span, format!(".{word} ="), None);
                }
            }
            _ => {}
        }
    }

    fn constant(&mut self, file: &str, trees: &[TokenTree], at: usize) {
        let Some(TokenTree::Ident(name)) = trees.get(at + 1) else {
            return;
        };
        if !is_punct(trees.get(at + 2), ':') {
            return;
        }
        let rest = &trees[at + 1..];
        let end = rest
            .iter()
            .position(|tree| is_punct(Some(tree), ';'))
            .unwrap_or(rest.len());
        let Some(equals) = rest[..end]
            .iter()
            .position(|tree| is_punct(Some(tree), '='))
        else {
            return;
        };
        let value = rest[equals + 1..end].to_vec();
        let name = name.to_string();
        let spacing = name.split('_').any(|word| SPACING_WORDS.contains(&word));
        // The names themselves; `check.rs` pins them.
        if spacing && file != "lattice.rs" {
            let shown = value.iter().map(source).collect::<String>();
            let shown = format!("const {name} = {shown}");
            self.report(file, trees[at + 1].span(), shown, Some(value.clone()));
        }
        self.constants.entry(name).or_default().push(Constant {
            file: file.to_owned(),
            value,
        });
    }

    /// Whether a value is a lattice name or zero, directly, in `px(…)`, in
    /// every branch of an `if`, or through a constant.
    fn is_name(&self, file: &str, value: &[TokenTree], depth: usize) -> bool {
        let inside = |group: &Group| {
            let inner: Vec<_> = group.stream().into_iter().collect();
            self.is_name(file, &inner, depth)
        };
        match value {
            [TokenTree::Literal(number)] => {
                ["0", "0.", "0.0"].contains(&number.to_string().as_str())
            }
            [TokenTree::Group(group)] => inside(group),
            [TokenTree::Ident(px), TokenTree::Group(group)] if px == "px" => inside(group),
            [TokenTree::Ident(word), rest @ ..] if word == "if" => {
                let Some(body) = rest.iter().position(
                    |tree| matches!(tree, TokenTree::Group(g) if g.delimiter() == Delimiter::Brace),
                ) else {
                    return false;
                };
                is_ident(rest.get(body + 1), "else")
                    && self.is_name(file, &rest[body..=body], depth)
                    && self.is_name(file, &rest[body + 2..], depth)
            }
            _ => path(value).is_some_and(|path| self.is_named_constant(file, &path, depth)),
        }
    }

    fn is_named_constant(&self, file: &str, path: &[String], depth: usize) -> bool {
        let [owners @ .., name] = path else {
            return false;
        };
        let owner = owners.last().map(String::as_str);
        if owner == Some("lattice") {
            return NAMES.contains(&name.as_str());
        }
        let Some(all) = self.constants.get(name).filter(|_| depth < 8) else {
            return false;
        };
        // Without types, the constant meant is the file's own, then the named
        // module's; failing both, every constant of that name must be good.
        let module = |constant: &&Constant| match owner {
            None | Some("Self" | "self") => constant.file == file,
            Some(owner) => Path::new(&constant.file)
                .file_stem()
                .is_some_and(|stem| stem == owner),
        };
        let near: Vec<_> = all.iter().filter(module).collect();
        let meant = if near.is_empty() {
            all.iter().collect()
        } else {
            near
        };
        meant
            .iter()
            .all(|constant| self.is_name(&constant.file, &constant.value, depth + 1))
    }
}

/// `gap_2`, `px_1p5` or `mt_neg_1`: a step on GPUI's own rem scale. Zero and
/// `auto` aren't spacing.
fn is_fixed_step(word: &str) -> bool {
    METHODS.iter().any(|method| {
        word.strip_prefix(method)
            .and_then(|rest| rest.strip_prefix('_'))
            .map(|step| step.strip_prefix("neg_").unwrap_or(step))
            .is_some_and(|step| {
                step == "px"
                    || step == "full"
                    || (step != "0" && step.starts_with(|first: char| first.is_ascii_digit()))
            })
    })
}

/// `a::b::C` as its words.
fn path(value: &[TokenTree]) -> Option<Vec<String>> {
    let mut words = Vec::new();
    for (at, tree) in value.iter().enumerate() {
        match tree {
            TokenTree::Ident(word) if at % 3 == 0 => words.push(word.to_string()),
            TokenTree::Punct(mark) if at % 3 != 0 && mark.as_char() == ':' => {}
            _ => return None,
        }
    }
    (value.len() % 3 == 1).then_some(words)
}

/// A group as the source has it, on one line.
fn text(group: &Group) -> String {
    let text = group.span().source_text().unwrap_or_default();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// One token of a constant's value, spaced as rustfmt does.
fn source(tree: &TokenTree) -> String {
    match tree {
        TokenTree::Group(group) => text(group),
        TokenTree::Punct(mark) if "+-*/".contains(mark.as_char()) => format!(" {mark} "),
        other => other.to_string(),
    }
}

fn is_ident(tree: Option<&TokenTree>, word: &str) -> bool {
    matches!(tree, Some(TokenTree::Ident(ident)) if ident == word)
}

fn is_punct(tree: Option<&TokenTree>, mark: char) -> bool {
    matches!(tree, Some(TokenTree::Punct(punct)) if punct.as_char() == mark)
}
