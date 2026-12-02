import { compareStrings, invalid, sortedUnique, type Decision } from '../types.js';
import { compare } from './comparison.js';
import { scoreSamples, type Sample } from './sample-metrics.js';
import { interpret } from './interpret.js';
import type { Policy } from '../language/policy.js';
import { slotKey } from './scopes.js';

export interface Cohort {
    id: string;
    samples: Sample[];
}

export interface Boundaries {
    maxContradictedRequests: number;
    maxLostLabels: number;
    maxLostCitations: number;
    maxNewReviews: number;
    requiredCohorts: string[];
}

type Change = 'contradicted' | 'lost_label' | 'lost_citation' | 'new_review' | 'recovered_label';
const changeTypes: Change[] = ['contradicted','lost_label','lost_citation','new_review','recovered_label'];

interface Event {
    kind: Change;
    sample: string;
    key: string;
    before?: string;
    after?: string;
}

function polarity(item?: Decision) {
    return item?.status === 'review' ? 'unknown' : item?.primary?.polarity;
}

function supported(item: Decision | undefined, word: string): boolean {
    const bases = item?.primary ? [item.primary] : item?.alternatives ?? [];
    return bases.some(candidate => candidate.findings.some(finding => finding.evidence.text === word));
}

function auditSample(baseline: Policy, proposal: Policy, sample: Sample) {
    const oldAnalysis = interpret(sample.text,baseline,sample.context);
    const newAnalysis = interpret(sample.text,proposal,sample.context);
    const oldDecisions = new Map(oldAnalysis.decisions.map(value => [value.key,value]));
    const newDecisions = new Map(newAnalysis.decisions.map(value => [value.key,value]));
    const truth = new Map(sample.expected.map(value => [slotKey(value.topic,value.traveler,value.leg),value]));
    const events: Event[] = [];
    const keys = sortedUnique([...oldDecisions.keys(),...newDecisions.keys(),...truth.keys()]);
    for (const key of keys) {
        const previous = oldDecisions.get(key);
        const current = newDecisions.get(key);
        const before = polarity(previous);
        const after = polarity(current);
        const expected = truth.get(key);
        const change = (kind: Change) => events.push({kind,sample:sample.id,key,before,after});
        if (after === 'unknown' && before !== 'unknown') {
            change('new_review');
        }
        if (expected) {
            if (before === expected.polarity && after !== expected.polarity) {
                change('lost_label');
            }
            if (before !== expected.polarity && after === expected.polarity) {
                change('recovered_label');
            }
            if (after === expected.polarity && before === after && expected.evidenceText
                && supported(previous,expected.evidenceText) && !supported(current,expected.evidenceText)) {
                change('lost_citation');
            }
        }
        if (before !== after && ((before === 'avoid' && after === 'favor') || (before === 'favor' && after === 'avoid'))
            && (previous?.primary?.strength === 'strong' || current?.primary?.strength === 'strong')) {
            change('contradicted');
        }
    }
    return {id:sample.id,events,difference:compare(oldAnalysis,newAnalysis)};
}

function summarize(events: Event[]) {
    const counters: Record<Change,number> = {
        contradicted:0,lost_label:0,lost_citation:0,new_review:0,recovered_label:0,
    };
    for (const event of events) {
        counters[event.kind] += 1;
    }
    return counters;
}

function thresholds(boundaries: Boundaries): [Change,number][] {
    const values: [Change,number][] = [
        ['contradicted',boundaries.maxContradictedRequests],
        ['lost_label',boundaries.maxLostLabels],
        ['lost_citation',boundaries.maxLostCitations],
        ['new_review',boundaries.maxNewReviews],
    ];
    if (values.some(([,limit]) => !Number.isSafeInteger(limit) || limit < 0)) {
        invalid('qualification_limit','允许的退化数量应是非负整数');
    }
    return values;
}

function qualifyCohort(cohort: Cohort, baseline: Policy, proposal: Policy) {
    const oldScore = scoreSamples(baseline,cohort.samples);
    const newScore = scoreSamples(proposal,cohort.samples);
    const samples = cohort.samples.map(sample => auditSample(baseline,proposal,sample));
    const events = samples.flatMap(sample => sample.events);
    return { id:cohort.id, baseline:oldScore.summary, proposal:newScore.summary, samples, events, totals:summarize(events) };
}

export function qualify(baseline: Policy, proposal: Policy, cohorts: Cohort[], boundaries: Boundaries) {
    const limits = thresholds(boundaries);
    const existing = new Set<string>();
    const samples = new Set<string>();
    for (const cohort of cohorts) {
        if (existing.has(cohort.id) || !cohort.samples.length) {
            invalid('qualification_cohort','语料分组必须唯一且含有样本');
        }
        existing.add(cohort.id);
        for (const sample of cohort.samples) {
            if (samples.has(sample.id)) {
                invalid('qualification_sample','同一个样本不能重复计入不同分组：' + sample.id);
            }
            samples.add(sample.id);
        }
    }
    const omitted = sortedUnique(boundaries.requiredCohorts.filter(id => !existing.has(id)));
    const rows = cohorts.map(cohort => qualifyCohort(cohort,baseline,proposal))
        .sort((a,b) => compareStrings(a.id,b.id));
    const events = rows.flatMap(row => row.events);
    const totals = summarize(events);
    const exceeded = limits.flatMap(([kind,maximum]) => totals[kind] > maximum
        ? [{kind,maximum,actual:totals[kind],affected:events.filter(event => event.kind === kind).map(event => event.sample)}]
        : []);
    return {
        from:baseline.version,
        to:proposal.version,
        ok:!omitted.length && !exceeded.length,
        omitted,
        exceeded,
        totals,
        cohorts:rows.map(({events,...row}) => row),
        distinctAffected:Object.fromEntries(changeTypes.map(kind => [
            kind, new Set(events.filter(event => event.kind === kind).map(event => event.sample)).size,
        ])),
    };
}
