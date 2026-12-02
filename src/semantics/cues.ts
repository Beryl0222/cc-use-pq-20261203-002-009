import type { Clause } from '../language/clauses.js';
import type { Token } from '../language/lexicon.js';
import type { CueTerm, Policy } from '../language/policy.js';
import { segmentsBetween } from '../language/normalization.js';
import type { Polarity, Strength } from '../types.js';

type TopicToken = Extract<Token, { kind: 'topic' }>;
type CueToken = Extract<Token, { kind: 'cue' }>;

interface Signal {
    polarity: Polarity;
    strength: Strength;
    cue?: CueToken;
    modifiers: Token[];
    reason?: string;
}

function gap(a: Token, b: Token): number {
    return a.end <= b.start ? b.start - a.end : a.start - b.end;
}

function blocks(text: string, a: Token, b: Token): boolean {
    const start = Math.min(a.end, b.end);
    const end = Math.max(a.start, b.start);
    return /[,:;!?\n]/u.test(segmentsBetween(text, start, end));
}

function eligible(text: string, cue: CueToken, subject: TopicToken, tokens: Token[], limit: number): boolean {
    if (gap(cue, subject) > limit || blocks(text, cue, subject)) {
        return false;
    }
    if (cue.term.direction === 'before' && cue.end > subject.start) {
        return false;
    }
    if (cue.term.direction === 'after' && subject.end > cue.start) {
        return false;
    }
    const left = Math.min(cue.start, subject.start);
    const right = Math.max(cue.end, subject.end);
    if (tokens.some(token => token.start > left && token.end < right
        && token.kind === 'connector' && ['contrast', 'report', 'replace', 'fallback'].includes(token.term.kind))) {
        return false;
    }
    return !tokens.some(token => token.kind === 'topic' && token.start > left && token.end < right
        && !/^[\s和及与、或或者想要都也]{0,7}$/u.test(text.slice(token.end, subject.start)));
}

function adjacentNegative(text: string, before: Token, after: Token) {
    return before.end <= after.start && after.start - before.end <= 4
        && /^[\s就真也一]*$/u.test(text.slice(before.end, after.start));
}

function inversion(polarity: CueTerm['polarity']): Polarity {
    if (polarity === 'neutral') {
        return 'neutral';
    }
    return polarity === 'favor' ? 'avoid' : 'favor';
}

export function inferSignal(text: string, clause: Clause, target: TopicToken, tokens: Token[], policy: Policy): Signal {
    const cues = tokens.filter((token): token is CueToken => token.kind === 'cue'
        && eligible(text, token, target, tokens, policy.distance));
    cues.sort((a, b) => gap(a,target) - gap(b,target) || b.end - b.start - (a.end - a.start) || a.start - b.start);
    const cue = cues[0];
    if (clause.questioned) {
        return { polarity: 'unknown', strength: 'request', cue, modifiers: [], reason: 'question' };
    }
    if (!cue) {
        if (target.term.implied) {
            return { polarity: target.term.implied, strength: 'request', modifiers: [] };
        }
        return { polarity: 'unknown', strength: 'request', modifiers: [], reason: 'missing_cue' };
    }
    const previous = tokens.filter(token => token.end <= cue.start).at(-1);
    if (previous && previous.kind === 'connector' && previous.term.kind === 'negative-prefix'
        && adjacentNegative(text, previous, cue)) {
        return { polarity: 'unknown', strength: 'request', cue, modifiers: [previous], reason: 'nested_negation' };
    }
    if (previous?.kind === 'cue' && previous.term.polarity === 'avoid' && adjacentNegative(text, previous, cue)) {
        return { polarity: 'unknown', strength: 'request', cue, modifiers: [previous], reason: 'nested_negation' };
    }
    // The operator must decide if a trailing attitude qualifies or contradicts the preceding one.
    const contrary = cues.find(other => other !== cue && other.term.polarity !== cue.term.polarity
        && other.start >= target.end && cue.end <= target.start);
    if (contrary) {
        return { polarity: 'unknown', strength: 'request', cue, modifiers: [contrary], reason: 'mixed_cues' };
    }
    const polarity = target.term.implied === 'avoid' ? inversion(cue.term.polarity) : cue.term.polarity;
    return { polarity, strength: cue.term.strength, cue, modifiers: [] };
}
