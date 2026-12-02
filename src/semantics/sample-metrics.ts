import { invalid, sortedUnique, type Context, type Polarity, type Topic } from '../types.js';
import { interpret } from './interpret.js';
import type { Policy } from '../language/policy.js';
import { slotKey } from './scopes.js';

export interface Expected {
    topic: Topic;
    traveler: string;
    leg: string;
    polarity: Polarity;
    evidenceText?: string;
}

export interface Sample {
    id: string;
    text: string;
    context: Context;
    expected: Expected[];
}

interface Measure {
    truePositive: number;
    falsePositive: number;
    falseNegative: number;
    review: number;
    evidenceMatches: number;
    evidenceChecks: number;
}

function empty(): Measure {
    return { truePositive:0,falsePositive:0,falseNegative:0,review:0,evidenceMatches:0,evidenceChecks:0 };
}

function add(totals: Measure, index: keyof Measure) {
    totals[index] += 1;
}

function rates(counts: Measure) {
    const positive = counts.truePositive + counts.falsePositive;
    const expected = counts.truePositive + counts.falseNegative;
    const precision = positive ? counts.truePositive / positive : null;
    const recall = expected ? counts.truePositive / expected : null;
    const f1 = precision === null || recall === null ? null
        : precision + recall === 0 ? 0 : 2 * precision * recall / (precision + recall);
    return { ...counts,precision,recall,f1 };
}

function labels(sample: Sample) {
    const result = new Map<string,Expected>();
    for (const item of sample.expected) {
        if ((sample.context.travelers.length ? !sample.context.travelers.some(p => p.id === item.traveler) : item.traveler !== '*')
            || (sample.context.legs.length ? !sample.context.legs.some(p => p.id === item.leg) : item.leg !== '*')) {
            invalid('expected_scope','样本标注引用了没有登记的旅客或行程：' + sample.id);
        }
        const key = slotKey(item.topic,item.traveler,item.leg);
        if (result.has(key)) {
            invalid('expected_duplicate','测试样本出现重复的目标标注：' + sample.id);
        }
        if (item.evidenceText && !sample.text.includes(item.evidenceText)) {
            invalid('expected_evidence','标注原文不在对应留言中：' + sample.id);
        }
        result.set(key,item);
    }
    return result;
}

export function scoreSamples(policy: Policy, samples: Sample[]) {
    const totals = empty();
    const byTopic = new Map<Topic,Measure>();
    const seen = new Set<string>();
    const rows = [];
    for (const sample of samples) {
        if (seen.has(sample.id)) {
            invalid('sample_id','每条语料的样本编号必须唯一');
        }
        seen.add(sample.id);
        const expected = labels(sample);
        const observed = new Map(interpret(sample.text,policy,sample.context).decisions.map(item => [item.key,item]));
        const findings = [];
        for (const key of sortedUnique([...expected.keys(),...observed.keys()])) {
            const target = expected.get(key);
            const decision = observed.get(key);
            const actual = decision?.primary?.polarity ?? (decision?.status === 'review' ? 'unknown' : undefined);
            const topic = (target?.topic ?? decision!.topic);
            const category = byTopic.get(topic) ?? empty();
            byTopic.set(topic,category);
            const count = (name: keyof Measure) => {
                add(totals,name);
                add(category,name);
            };
            if (decision?.status === 'review') {
                count('review');
            }
            if (target && actual === target.polarity) {
                count('truePositive');
                if (target.evidenceText) {
                    count('evidenceChecks');
                    const candidates = decision?.primary ? [decision.primary] : decision?.alternatives ?? [];
                    const found = candidates.some(candidate => candidate.findings.some(finding => finding.evidence.text === target.evidenceText));
                    if (found) {
                        count('evidenceMatches');
                    } else {
                        findings.push({ key,issue:'wrong_evidence',expected:target.evidenceText });
                    }
                }
            } else {
                if (target) {
                    count('falseNegative');
                }
                if (actual !== undefined) {
                    count('falsePositive');
                }
                findings.push({ key,issue:'decision',expected:target?.polarity ?? null,actual:actual ?? null });
            }
        }
        rows.push({ id: sample.id,findings });
    }
    return {
        policyVersion: policy.version,
        summary: rates(totals),
        topics: [...byTopic.keys()].sort().map(topic => ({ topic,...rates(byTopic.get(topic)!) })),
        samples: rows,
    };
}
