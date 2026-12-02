import { invalid, type Evidence, type Span } from '../types.js';

interface Unit {
    start: number;
    end: number;
}

export interface Normalized {
    original: string;
    text: string;
    offsets: Unit[];
}

const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const punct = new Map([
    ['，', ','], ['；', ';'], ['！', '!'], ['？', '?'],
    ['：', ':'], ['【', '['], ['】', ']'], ['（', '('], ['）', ')'],
]);
const hidden = /[\u200B\u2060\uFEFF]/gu;
const horizontal = /[\t\p{Zs}]/u;

export function normalize(original: string): Normalized {
    const offsets: Unit[] = [];
    const fragments: string[] = [];
    let previousSpace = false;
    for (const item of graphemes.segment(original)) {
        const source = { start: item.index, end: item.index + item.segment.length };
        const clean = item.segment.normalize('NFKC').replace(hidden, '').toLowerCase();
        if (!clean) {
            continue;
        }
        if (clean === '\r\n' || clean === '\r' || clean === '\n') {
            offsets.push(source);
            fragments.push('\n');
            previousSpace = false;
            continue;
        }
        for (const rune of clean) {
            if (horizontal.test(rune)) {
                if (previousSpace) {
                    offsets[offsets.length - 1] = { start: offsets[offsets.length - 1].start, end: source.end };
                    continue;
                }
                fragments.push(' ');
                offsets.push(source);
                previousSpace = true;
                continue;
            }
            const value = punct.get(rune) ?? rune;
            fragments.push(value);
            for (let index = 0; index < value.length; index += 1) {
                offsets.push(source);
            }
            previousSpace = false;
        }
    }
    return { original, text: fragments.join(''), offsets };
}

export function literal(value: string): string {
    return normalize(value).text.trim();
}

export function source(value: Normalized, range: Span): Evidence {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
        || range.start < 0 || range.end > value.offsets.length || range.start >= range.end) {
        invalid('evidence_span', '所选文字没有可定位的原文区间');
    }
    const start = value.offsets[range.start].start;
    const end = value.offsets[range.end - 1].end;
    return { start, end, text: value.original.slice(start, end) };
}

export function trimSpan(text: string, span: Span): Span {
    let { start, end } = span;
    while (start < end && /\s/u.test(text[start])) {
        start += 1;
    }
    while (end > start && /\s/u.test(text[end - 1])) {
        end -= 1;
    }
    return { start, end };
}

export function segmentsBetween(text: string, from: number, to: number): string {
    if (to <= from) {
        return '';
    }
    return text.slice(from, to);
}

export function validateEvidence(original: string, evidence: Evidence): boolean {
    return Number.isSafeInteger(evidence.start) && Number.isSafeInteger(evidence.end)
        && evidence.start >= 0 && evidence.end <= original.length && evidence.start < evidence.end
        && original.slice(evidence.start, evidence.end) === evidence.text;
}
