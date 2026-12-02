import type { Span } from '../types.js';
import { trimSpan } from './normalization.js';
import type { Token } from './lexicon.js';

export interface Clause extends Span {
    ordinal: number;
    block: number;
    quoted: Span[];
    questioned: boolean;
    unfinishedQuote: boolean;
    tokens: Token[];
}

const openings = new Map([
    ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"],
]);
const soft = new Set([',']);
const hard = new Set(['。', '.', ';', '?', '!', '\n']);

interface ActiveQuote {
    closing: string;
    start: number;
}

function isAsciiInfix(text: string, index: number): boolean {
    return /[a-z0-9]/u.test(text[index - 1] ?? '') && /[a-z0-9]/u.test(text[index + 1] ?? '');
}

export function split(text: string, tokens: Token[]): Clause[] {
    const clauses: Clause[] = [];
    let start = 0;
    let block = 0;
    let quoteSpans: Span[] = [];
    let tokenIndex = 0;
    const stack: ActiveQuote[] = [];
    const append = (end: number, separator: string, unfinishedQuote = false) => {
        const span = trimSpan(text, { start, end });
        const selected: Token[] = [];
        while (tokens[tokenIndex] && tokens[tokenIndex].start < span.end) {
            if (tokens[tokenIndex].start >= span.start && tokens[tokenIndex].end <= span.end) {
                selected.push(tokens[tokenIndex]);
            }
            tokenIndex += 1;
        }
        if (span.start < span.end) {
            clauses.push({
                ...span,
                ordinal: clauses.length,
                block,
                quoted: quoteSpans,
                questioned: separator === '?' || /(?:吗|么|是否)$/u.test(text.slice(span.start, span.end)),
                unfinishedQuote,
                tokens: selected,
            });
        }
        quoteSpans = [];
        start = end + 1;
        if (hard.has(separator)) {
            block += 1;
        }
    };

    for (let index = 0; index < text.length; index += 1) {
        const current = text[index];
        if ((current === "'" || current === '.') && isAsciiInfix(text, index)) {
            continue;
        }
        const active = stack.at(-1);
        if (active?.closing === current) {
            stack.pop();
            if (!stack.length) {
                quoteSpans.push({ start: active.start, end: index + 1 });
            }
            continue;
        }
        const next = openings.get(current);
        if (next) {
            stack.push({ closing: next, start: index });
            continue;
        }
        if ((soft.has(current) || hard.has(current)) && !stack.length) {
            append(index, current);
        }
    }
    if (stack.length) {
        quoteSpans.push({ start: stack[0].start, end: text.length });
    }
    append(text.length, '', Boolean(stack.length));
    return clauses;
}

export function quoted(clause: Clause, span: Span): boolean {
    return clause.quoted.some(quote => quote.start < span.end && span.start < quote.end);
}

export function effectiveTokens(clause: Clause): Token[] {
    return clause.tokens.filter(token => !quoted(clause, token));
}

export function prefix(clause: Clause, token: Token): Token[] {
    return effectiveTokens(clause).filter(item => item.end <= token.start);
}
