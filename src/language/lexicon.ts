import { compareStrings, invalid, type Context, type Span } from '../types.js';
import { literal } from './normalization.js';
import type { Connector, CueTerm, Policy, TopicTerm } from './policy.js';

export type TokenKind = 'topic' | 'cue' | 'connector' | 'traveler' | 'leg';

export type Entry =
    | { kind: 'topic'; word: string; term: TopicTerm }
    | { kind: 'cue'; word: string; term: CueTerm }
    | { kind: 'connector'; word: string; term: Connector }
    | { kind: 'traveler' | 'leg'; word: string; id: string };

export type Token = Entry & Span;

interface Node {
    next: Map<string, Node>;
    entry?: Entry;
}

function node(): Node {
    return { next: new Map() };
}

export class Lexicon {
    private readonly root = node();

    constructor(entries: Entry[]) {
        for (const entry of entries) {
            let current = this.root;
            for (let pos = 0; pos < entry.word.length; pos += 1) {
                const part = entry.word[pos];
                const child = current.next.get(part) ?? node();
                current.next.set(part, child);
                current = child;
            }
            if (current.entry) {
                invalid('alias_collision', '同一个用语不能指向多个语义或办理对象：' + entry.word);
            }
            current.entry = entry;
        }
    }

    scan(text: string): Token[] {
        const tokens: Token[] = [];
        let start = 0;
        while (start < text.length) {
            let current: Node | undefined = this.root;
            let candidate: Token | undefined;
            for (let pos = start; pos < text.length; pos += 1) {
                current = current.next.get(text[pos]);
                if (!current) {
                    break;
                }
                if (current.entry && wordEdges(text, start, pos + 1, current.entry.word)) {
                    candidate = { ...current.entry, start, end: pos + 1 };
                }
            }
            if (candidate) {
                tokens.push(candidate);
                start = candidate.end;
            } else {
                start += 1;
            }
        }
        return tokens;
    }
}

function wordEdges(text: string, start: number, end: number, word: string): boolean {
    const alpha = /[a-z0-9]/u;
    if (start > 0 && alpha.test(word[0]) && alpha.test(text[start - 1])) {
        return false;
    }
    if (end < text.length && alpha.test(word[word.length - 1]) && alpha.test(text[end])) {
        return false;
    }
    return true;
}

function aliasEntries(context: Context): Entry[] {
    const entries: Entry[] = [];
    for (const [kind, values] of [['traveler', context.travelers], ['leg', context.legs]] as const) {
        const ids = new Set<string>();
        for (const person of values) {
            if (ids.has(person.id)) {
                invalid('scope_id', '出现重复的旅客或行程编号');
            }
            ids.add(person.id);
            for (const alias of person.aliases) {
                const word = literal(alias);
                if (!word || word.length > 24 || /[\r\n,;:!?]/u.test(word)) {
                    invalid('alias_shape', '办理对象的别名必须是简短的行内用语');
                }
                entries.push({ kind, word, id: person.id });
            }
        }
    }
    return entries;
}

export function compile(policy: Policy, context: Context): Lexicon {
    const entries: Entry[] = [
        ...policy.topics.map(term => ({ kind: 'topic' as const, word: term.word, term })),
        ...policy.cues.map(term => ({ kind: 'cue' as const, word: term.word, term })),
        ...policy.connectors.map(term => ({ kind: 'connector' as const, word: term.word, term })),
        ...aliasEntries(context),
    ];
    return new Lexicon(entries.sort((a,b) => compareStrings(a.word,b.word)));
}
