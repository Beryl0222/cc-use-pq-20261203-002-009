export type Polarity = 'favor' | 'avoid' | 'neutral' | 'unknown';
export type Topic = 'quiet' | 'window' | 'aisle' | 'adjacent' | 'accessible' | 'forward';
export type Strength = 'request' | 'strong' | 'flexible';
export type Tier = 'primary' | 'fallback' | 'context';
export const topics: Topic[] = ['quiet', 'window', 'aisle', 'adjacent', 'accessible', 'forward'];

export interface Span {
    start: number;
    end: number;
}

export interface Evidence extends Span {
    text: string;
}

export interface Traveler {
    id: string;
    aliases: string[];
}

export interface Leg {
    id: string;
    aliases: string[];
}

export interface Context {
    travelers: Traveler[];
    legs: Leg[];
}

export interface Finding {
    kind: 'topic' | 'cue' | 'condition' | 'traveler' | 'leg' | 'countermand' | 'echo';
    evidence: Evidence;
}

export interface Candidate {
    id: string;
    topic: Topic;
    polarity: Polarity;
    strength: Strength;
    tier: Tier;
    travelers: string[];
    legs: string[];
    clause: Evidence;
    findings: Finding[];
    source: 'direct' | 'context';
    reason?: string;
}

export interface Decision {
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    primary?: Candidate;
    fallback: Candidate[];
    alternatives: Candidate[];
    status: 'usable' | 'review';
    reason?: string;
}

export interface Analysis {
    policyVersion: string;
    candidates: Candidate[];
    decisions: Decision[];
    notices: Notice[];
}

export interface Notice {
    code: string;
    detail: string;
    evidence?: Evidence;
}

export class Problem extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export function invalid(code: string, message: string): never {
    throw new Problem(422, code, message);
}

export function conflict(code: string, message: string): never {
    throw new Problem(409, code, message);
}

export function absent(code: string, message: string): never {
    throw new Problem(404, code, message);
}

export function compareStrings(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function own<T>(record: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function sortedUnique(values: string[]): string[] {
    return [...new Set(values)].sort(compareStrings);
}
