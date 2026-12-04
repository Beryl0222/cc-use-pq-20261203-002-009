import type { Context, Evidence, Polarity, Span, Strength, Topic } from '../types.js';
import { split } from '../language/clauses.js';
import { compile } from '../language/lexicon.js';
import { normalize, source } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';
import { interpret } from './interpret.js';

export interface GrantScope {
    travelers: string[];
    legs: string[];
}

export interface PlannedLine {
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: Strength;
    reviewed: boolean;
    spans: Evidence[];
    conditional: { polarity: Polarity; spans: Evidence[] }[];
}

export interface ExcerptLine {
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: Strength;
    reviewed: boolean;
    evidence: Evidence[];
    conditional: { polarity: Polarity; evidence: Evidence[] }[];
}

export interface Origin {
    excerpt: Span;
    original: Span;
}

export type Exposure = 'shared_statement' | 'possible_contact';

// Fixed-width separator: recipients can tell fragments are disjoint, but neither
// the size nor the content of the masked gap is recoverable from the excerpt.
const separator = ' …… ';

function clauseSegment(original: string, span: Span): string {
    const document = normalize(original);
    for (const clause of split(document.text,[])) {
        const range = source(document,clause);
        if (range.start <= span.start && span.end <= range.end) {
            return original.slice(range.start,range.end);
        }
    }
    return original.slice(span.start,span.end);
}

// A fragment is exposed when its surroundings mention travelers or legs outside the
// grant, or carry long digit runs such as phone numbers. 'clause' mode judges the
// whole sentence the fragment comes from; 'quote' mode judges a manually chosen span.
export function exposure(policy: Policy, context: Context, grant: GrantScope, original: string,
    span: Evidence, mode: 'clause' | 'quote'): Exposure | undefined {
    const segment = mode === 'quote' ? span.text : clauseSegment(original,span);
    const normalized = normalize(segment);
    if (/\d{6,}/u.test(normalized.text)) {
        return 'possible_contact';
    }
    const leaked = compile(policy,context).scan(normalized.text).some(token =>
        (token.kind === 'traveler' && !grant.travelers.includes(token.id))
        || (token.kind === 'leg' && !grant.legs.includes(token.id)));
    return leaked ? 'shared_statement' : undefined;
}

// A confirmed excerpt must stand on its own: re-interpreted without any surrounding
// text it has to yield the same topic, polarity and tier. Dropping a negation or a
// condition changes that reading, so such excerpts are rejected instead of being
// delivered as the opposite of what the traveler asked.
export function selfSupporting(policy: Policy,
    expect: { topic: Topic; polarity: Polarity; tier: 'primary' | 'fallback' }, evidence: Evidence): boolean {
    const analysis = interpret(evidence.text,policy,{ travelers: [], legs: [] });
    return analysis.candidates.some(candidate => candidate.topic === expect.topic
        && candidate.tier === expect.tier && candidate.polarity === expect.polarity);
}

// Build the recipient-facing document. Fragments are merged when they touch, joined
// by the fixed separator otherwise, and every line's evidence is re-anchored to
// coordinates inside the excerpt itself. The origin mapping is returned separately
// and must stay internal.
export function emitExcerpt(original: string, planned: PlannedLine[]): { text: string; lines: ExcerptLine[]; origins: Origin[] } {
    const unique = new Map<string,Span>();
    for (const line of planned) {
        for (const span of [...line.spans,...line.conditional.flatMap(item => item.spans)]) {
            unique.set(span.start + ':' + span.end,span);
        }
    }
    const merged: Span[] = [];
    for (const span of [...unique.values()].sort((a,b) => a.start - b.start || a.end - b.end)) {
        const last = merged.at(-1);
        if (last && span.start <= last.end) {
            last.end = Math.max(last.end,span.end);
        } else {
            merged.push({ ...span });
        }
    }
    let text = '';
    const origins: Origin[] = [];
    for (const span of merged) {
        if (text) {
            text += separator;
        }
        const start = text.length;
        text += original.slice(span.start,span.end);
        origins.push({ excerpt: { start, end: text.length }, original: span });
    }
    const locate = (span: Span): Evidence => {
        const origin = origins.find(item => item.original.start <= span.start && span.end <= item.original.end)!;
        const start = origin.excerpt.start + (span.start - origin.original.start);
        const end = start + (span.end - span.start);
        return { start, end, text: text.slice(start,end) };
    };
    const lines: ExcerptLine[] = planned.map(line => ({
        key: line.key,
        topic: line.topic,
        traveler: line.traveler,
        leg: line.leg,
        polarity: line.polarity,
        strength: line.strength,
        reviewed: line.reviewed,
        evidence: line.spans.map(locate),
        conditional: line.conditional.map(item => ({ polarity: item.polarity, evidence: item.spans.map(locate) })),
    }));
    return { text, lines, origins };
}
