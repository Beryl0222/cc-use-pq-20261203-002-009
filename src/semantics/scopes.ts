import { sortedUnique, type Context } from '../types.js';
import { effectiveTokens, type Clause } from '../language/clauses.js';
import type { Token } from '../language/lexicon.js';

interface Scope {
    ids: string[];
    tokens: Token[];
}

export interface ScopeState {
    travelers: Scope;
    legs: Scope;
}

function options(tokens: Token[], kind: 'traveler' | 'leg'): Scope | undefined {
    const found = tokens.filter(token => token.kind === kind);
    return found.length ? {
        ids: sortedUnique(found.map(token => 'id' in token ? token.id : '')),
        tokens: found,
    } : undefined;
}

export function defaults(context: Context): ScopeState {
    return {
        travelers: { ids: context.travelers.length === 1 ? [context.travelers[0].id] : ['*'], tokens: [] },
        legs: { ids: context.legs.length === 1 ? [context.legs[0].id] : ['*'], tokens: [] },
    };
}

export function clauseScope(clause: Clause, previous: ScopeState): ScopeState {
    const tokens = effectiveTokens(clause);
    return {
        travelers: options(tokens,'traveler') ?? previous.travelers,
        legs: options(tokens,'leg') ?? previous.legs,
    };
}

function local(
    text: string, kind: 'traveler' | 'leg', clause: Clause, topic: Token,
    inherited: Scope,
): Scope {
    const scoped = effectiveTokens(clause).filter(token => token.kind === kind);
    const before = scoped.filter(token => token.end <= topic.start);
    const latest = before.at(-1);
    if (!latest) {
        // A name after a preference can be another addressee in the same sentence.
        const trailing = scoped.find(token => token.start > topic.end);
        if (trailing && /^\s*(?:给|留给|让)\s*$/u.test(text.slice(topic.end, trailing.start)) && 'id' in trailing) {
            return { ids: [trailing.id], tokens: [trailing] };
        }
        return inherited;
    }
    const group = [latest];
    let edge = latest.start;
    for (let index = before.length - 2; index >= 0; index -= 1) {
        const prior = before[index];
        if (!/^[\s和跟与及、]{1,5}$/u.test(text.slice(prior.end, edge))) {
            break;
        }
        group.unshift(prior);
        edge = prior.start;
    }
    return {
        ids: sortedUnique(group.map(token => 'id' in token ? token.id : '')),
        tokens: group,
    };
}

export function topicScope(text: string, clause: Clause, topic: Token, inherited: ScopeState): ScopeState {
    return {
        travelers: local(text, 'traveler', clause, topic, inherited.travelers),
        legs: local(text, 'leg', clause, topic, inherited.legs),
    };
}

export function targetIds(context: Context, ids: string[], kind: 'travelers' | 'legs') {
    if (!ids.includes('*')) {
        return ids;
    }
    return context[kind].length ? sortedUnique(context[kind].map(item => item.id)) : ['*'];
}

export function slotKey(topic: string, traveler: string, leg: string): string {
    return [topic, traveler, leg].join('/');
}
