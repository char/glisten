use std::{borrow::Cow, iter::Peekable, ops::Range, vec::IntoIter};

use anyhow::{Context, ensure};

use crate::{Error, Group, Highlight, Highlighter, Result, Span};

#[derive(Default)]
struct Injection {
    language: String,
    pieces: Vec<Range<usize>>,
}

struct ChildDocument<'a> {
    index: Option<usize>,
    text: Cow<'a, str>,
    spans: Peekable<IntoIter<Span>>,
    groups: Vec<Group>,
    position: usize,
}

enum Part {
    Span(Span),
    Group(Group),
    Segment {
        injection: usize,
        range: Range<usize>,
    },
}

impl Highlighter {
    pub(crate) fn compose(
        &mut self,
        language: &str,
        index: Option<usize>,
        source: &str,
        depth: usize,
    ) -> Result<Highlight> {
        if source.is_empty() {
            return Ok(Highlight::default());
        }
        let Some(index) = index else {
            return Ok(Highlight {
                spans: vec![Span {
                    range: 0..source.len(),
                    style: 0,
                }],
                missing: if language.is_empty() {
                    vec![]
                } else {
                    vec![language.into()]
                },
                ..Highlight::default()
            });
        };
        if depth >= 128 {
            return Err(Error::Resource.into());
        }
        let call = self.runtime.call(index, source)?;
        let records = call.records;
        if call.injections == 0 && call.groups == 0 {
            let mut start = 0;
            let spans = records
                .into_iter()
                .map(|[end, style]| {
                    let range = start..end as usize;
                    start = range.end;
                    Span {
                        range,
                        style: style as u16,
                    }
                })
                .collect();
            return Ok(Highlight {
                spans,
                ..Highlight::default()
            });
        }
        let manifest = self.runtime.manifest(index);
        let mut injections = Vec::<Injection>::new();
        let mut parts = Vec::with_capacity(records.len());
        let mut position = 0;
        let mut at = 0;
        while at < records.len() {
            let [value, word] = records[at];
            let kind = word >> 29;
            let payload = (word & 0x1fff_ffff) as usize;
            let value = value as usize;
            match kind {
                0 | 4 | 5 => {
                    ensure!(
                        position < value && value <= source.len(),
                        "invalid record range"
                    );
                    let range = position..value;
                    if kind == 0 {
                        ensure!(payload < self.styles.len(), "invalid style ID");
                        parts.push(Part::Span(Span {
                            range,
                            style: payload as u16,
                        }));
                    } else {
                        let pieces = &mut injections
                            .get_mut(payload)
                            .context("unknown injection")?
                            .pieces;
                        if let Some(Part::Segment {
                            injection: previous,
                            range: last,
                        }) = parts.last_mut()
                            && *previous == payload
                            && last.end == range.start
                        {
                            last.end = range.end;
                            pieces.last_mut().unwrap().end = range.end;
                        } else {
                            pieces.push(range.clone());
                            parts.push(Part::Segment {
                                injection: payload,
                                range,
                            });
                        }
                    }
                    position = value;
                }
                2 => {
                    ensure!(
                        value < position && payload < self.styles.len(),
                        "invalid group"
                    );
                    parts.push(Part::Group(Group {
                        range: value..position,
                        style: payload as u16,
                        value: None,
                    }));
                }
                6 | 7 => {
                    ensure!(payload == injections.len(), "nonsequential injection ID");
                    let language = if kind == 6 {
                        manifest
                            .embeds
                            .get(value)
                            .context("invalid embed index")?
                            .clone()
                    } else {
                        at += 1;
                        let [start, end] = *records.get(at).context("missing injection name")?;
                        source
                            .get(start as usize..end as usize)
                            .context("invalid injection name")?
                            .to_owned()
                    };
                    injections.push(Injection {
                        language,
                        pieces: vec![],
                    });
                }
                _ => return Err(Error::Abi(format!("unknown record kind {kind}")).into()),
            }
            at += 1;
        }
        ensure!(position == source.len(), "records do not tile source");
        let mut result = Highlight::default();
        let mut children = Vec::with_capacity(injections.len());
        for injection in injections {
            let index = self.lookup(&injection.language);
            let text = match injection.pieces.as_slice() {
                [piece] => Cow::Borrowed(&source[piece.clone()]),
                pieces => Cow::Owned(pieces.iter().map(|r| &source[r.clone()]).collect()),
            };
            let child = self.compose(&injection.language, index, &text, depth + 1)?;
            for name in child.missing {
                if !result.missing.contains(&name) {
                    result.missing.push(name);
                }
            }
            children.push(ChildDocument {
                index,
                text,
                spans: child.spans.into_iter().peekable(),
                groups: child.groups,
                position: 0,
            });
        }
        for part in parts {
            match part {
                Part::Span(span) => push_span(&mut result.spans, span),
                Part::Group(group) => result.groups.push(group),
                Part::Segment { injection, range } => {
                    let child = &mut children[injection];
                    let label = child
                        .index
                        .map(|index| self.runtime.manifest(index).language.as_str())
                        .unwrap_or("plain");
                    child.append_piece(&mut result, range, label)
                }
            }
        }
        Ok(result)
    }
}

impl ChildDocument<'_> {
    fn append_piece(&mut self, result: &mut Highlight, range: Range<usize>, label: &str) {
        let start = self.position;
        let end = start + range.len();
        let project = |at: usize| range.start + (at.clamp(start, end) - start);
        // Spans tile the logical document. A span crossing a gap resumes in the next piece.
        while let Some(span) = self.spans.peek().filter(|s| s.range.start < end) {
            push_span(
                &mut result.spans,
                Span {
                    range: project(span.range.start)..project(span.range.end),
                    style: span.style,
                },
            );
            if span.range.end > end {
                break;
            }
            self.spans.next();
        }
        for group in &self.groups {
            if group.range.start < end && group.range.end > start {
                let crosses_gap = group.range.start < start || end < group.range.end;
                result.groups.push(Group {
                    range: project(group.range.start)..project(group.range.end),
                    style: group.style,
                    value: group
                        .value
                        .clone()
                        .or_else(|| crosses_gap.then(|| self.text[group.range.clone()].to_owned())),
                });
            }
        }
        self.position = end;
        result.groups.push(Group {
            range,
            style: crate::LANGUAGE_STYLE,
            value: Some(label.to_owned()),
        });
    }
}

fn push_span(spans: &mut Vec<Span>, span: Span) {
    if let Some(last) = spans
        .last_mut()
        .filter(|last| last.style == span.style && last.range.end == span.range.start)
    {
        last.range.end = span.range.end;
    } else {
        spans.push(span);
    }
}
