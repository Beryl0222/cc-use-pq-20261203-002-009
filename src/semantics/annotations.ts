import { compareStrings, type Context, type Evidence, type Polarity, type Topic } from '../types.js';
import { validateEvidence } from '../language/normalization.js';
import { slotKey } from './scopes.js';
import type { Sample } from './sample-metrics.js';

export interface Annotation {
    topic: Topic;
    traveler: string;
    leg: string;
    polarity: Polarity;
    evidence: Evidence[];
}

interface Ballot {
    author: string;
    labels: Annotation[];
}

export interface AnnotatedMessage {
    id: string;
    text: string;
    context: Context;
    ballots: Ballot[];
}

interface Disagreement {
    key: string;
    kind: 'attitude' | 'missing_label' | 'disjoint_evidence';
    votes: { author: string; polarity?: Polarity; evidence: Evidence[] }[];
}

function overlap(first: Evidence[], second: Evidence[]) {
    return first.some(a => second.some(b => a.start < b.end && b.start < a.end));
}

function narrowestCommon(lists: Evidence[][]): Evidence | undefined {
    const candidates = lists.flat();
    return candidates.filter(target => lists.every(list => list.some(value =>
        value.start <= target.start && value.end >= target.end)))
        .sort((a,b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start)[0];
}

function admissible(value: string, items: {id: string}[]) {
    return items.length ? items.some(item => item.id === value) : value === '*';
}

export function adjudicate(message: AnnotatedMessage) {
    const ballots = new Map<string,Map<string,Annotation>>();
    const keys = new Set<string>();
    const issues: {author: string; key?: string; code: string}[] = [];
    const invalidSlots = new Set<string>();
    for (const ballot of message.ballots) {
        if (ballots.has(ballot.author)) {
            issues.push({author:ballot.author,code:'duplicate_ballot'});
            continue;
        }
        const entries = new Map<string,Annotation>();
        ballots.set(ballot.author,entries);
        for (const entry of ballot.labels) {
            const key = slotKey(entry.topic,entry.traveler,entry.leg);
            keys.add(key);
            if (!admissible(entry.traveler,message.context.travelers) || !admissible(entry.leg,message.context.legs)) {
                issues.push({author:ballot.author,key,code:'unknown_scope'});
                invalidSlots.add(key);
            } else if (!entry.evidence.length || entry.evidence.some(item => !validateEvidence(message.text,item))) {
                issues.push({author:ballot.author,key,code:'invalid_evidence'});
                invalidSlots.add(key);
            } else if (entries.has(key)) {
                issues.push({author:ballot.author,key,code:'duplicate_label'});
                invalidSlots.add(key);
            } else {
                entries.set(key,entry);
            }
        }
    }
    if (ballots.size < 2) {
        issues.push({author:'',code:'too_few_annotators'});
    }
    const disagreements: Disagreement[] = [];
    const agreed: {key:string; label:Sample['expected'][number]; evidence:Evidence}[] = [];
    for (const key of [...keys].sort(compareStrings)) {
        if (invalidSlots.has(key)) {
            continue;
        }
        const votes = [...ballots].map(([author,entries]) => {
            const value = entries.get(key);
            return {author,polarity:value?.polarity,evidence:value?.evidence ?? []};
        });
        const reference = [...ballots.values()].find(value => value.has(key))!.get(key)!;
        const basis = narrowestCommon(votes.map(vote => vote.evidence));
        if (votes.some(vote => vote.polarity === undefined)) {
            disagreements.push({key,kind:'missing_label',votes});
        } else if (votes.some(vote => vote.polarity !== reference.polarity)) {
            disagreements.push({key,kind:'attitude',votes});
        } else if (!basis) {
            disagreements.push({key,kind:'disjoint_evidence',votes});
        } else {
            agreed.push({
                key,
                label:{
                    topic:reference.topic,
                    traveler:reference.traveler,
                    leg:reference.leg,
                    polarity:reference.polarity,
                    evidenceText:basis.text,
                },
                evidence:basis,
            });
        }
    }
    const complete = !issues.length && !disagreements.length;
    const sample: Sample | undefined = complete
        ? {id:message.id,text:message.text,context:message.context,expected:agreed.map(item => item.label)}
        : undefined;
    return {
        id:message.id,
        complete,
        issues,
        disagreements:disagreements.map(item => ({
            ...item,
            sharedCharacters:item.votes.some((a,i) => item.votes.slice(i + 1).some(b => overlap(a.evidence,b.evidence))),
        })),
        agreed,
        sample,
    };
}
