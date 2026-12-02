import { compareStrings, sortedUnique, type Analysis, type Candidate, type Decision, type Evidence } from '../types.js';

export interface Difference {
    key: string;
    kind: 'added' | 'removed' | 'decision' | 'evidence';
    baseline?: string;
    candidate?: string;
    beforeEvidence: Evidence[];
    afterEvidence: Evidence[];
}

function choice(value: Candidate) {
    return [value.polarity, value.strength].join(':');
}

function label(value: Decision) {
    if (value.status === 'review') {
        return ['review',value.reason,...sortedUnique(value.alternatives.map(choice)),
            'fallback',...sortedUnique(value.fallback.map(choice))].join(':');
    }
    return [value.status, value.primary ? choice(value.primary) : '',
        ...sortedUnique(value.fallback.map(choice))].join(':');
}

function anchors(value?: Decision) {
    if (!value) {
        return [];
    }
    const all = [value.primary,...value.fallback,...value.alternatives].filter(Boolean) as Candidate[];
    const spans = all.flatMap(candidate => candidate.findings.map(finding => finding.evidence));
    const unique = new Map(spans.map(span => [span.start + ':' + span.end,span]));
    return [...unique.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

export function compare(baseline: Analysis, candidate: Analysis) {
    const from = new Map(baseline.decisions.map(item => [item.key,item]));
    const to = new Map(candidate.decisions.map(item => [item.key,item]));
    const changed: Difference[] = [];
    for (const key of sortedUnique([...from.keys(),...to.keys()])) {
        const before = from.get(key);
        const after = to.get(key);
        const beforeLabel = before && label(before);
        const afterLabel = after && label(after);
        const beforeEvidence = anchors(before);
        const afterEvidence = anchors(after);
        const kind = !before ? 'added' : !after ? 'removed' : beforeLabel !== afterLabel ? 'decision'
            : JSON.stringify(beforeEvidence) !== JSON.stringify(afterEvidence) ? 'evidence' : undefined;
        if (kind) {
            changed.push({ key,kind,baseline:beforeLabel,candidate:afterLabel,beforeEvidence,afterEvidence });
        }
    }
    const notices = (analysis: Analysis) => sortedUnique(analysis.notices.map(n => n.code));
    const oldNotices = notices(baseline);
    const newNotices = notices(candidate);
    return {
        from: baseline.policyVersion,
        to: candidate.policyVersion,
        decisionDifferences: changed.filter(item => item.kind !== 'evidence').length,
        changed,
        addedNotices: newNotices.filter(code => !oldNotices.includes(code)).sort(compareStrings),
        removedNotices: oldNotices.filter(code => !newNotices.includes(code)).sort(compareStrings),
    };
}
