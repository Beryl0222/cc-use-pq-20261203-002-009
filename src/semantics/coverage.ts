import { compareStrings, type Context, type Evidence } from '../types.js';
import { effectiveTokens, quoted, split } from '../language/clauses.js';
import { compile } from '../language/lexicon.js';
import { normalize, source } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';
import { interpret } from './interpret.js';

interface Gap {
    evidence: Evidence;
    type: 'unmatched_segment' | 'cue_without_topic';
}

interface Document {
    id: string;
    text: string;
    context: Context;
}

function meaningful(value: string) {
    return /[\p{L}\p{N}]{2}/u.test(value);
}

export function coverage(policy: Policy, document: Document) {
    const normalized = normalize(document.text);
    const tokens = compile(policy,document.context).scan(normalized.text);
    const clauses = split(normalized.text,tokens);
    const analysis = interpret(document.text,policy,document.context);
    const cited = new Set(analysis.candidates.flatMap(candidate => candidate.findings.map(finding =>
        finding.kind === 'cue' ? finding.evidence.start + ':' + finding.evidence.end : '')));
    const terms = new Map<string,{ word:string; kind:string; count:number; cited:number }>();
    const gaps: Gap[] = [];
    let referenceOnly = 0;
    for (const clause of clauses) {
        const direct = effectiveTokens(clause);
        const value = source(normalized,clause);
        if (clause.tokens.length && !direct.length) {
            referenceOnly += 1;
        } else if (!direct.length && meaningful(value.text)) {
            gaps.push({type:'unmatched_segment',evidence:value});
        }
        const reporting = direct.find(token => token.kind === 'connector' && token.term.kind === 'report');
        for (const token of clause.tokens) {
            if (token.kind === 'traveler' || token.kind === 'leg' || quoted(clause,token)
                || (reporting !== undefined && token.start >= reporting.end)) {
                continue;
            }
            const word = normalized.text.slice(token.start,token.end);
            const key = token.kind + '/' + word;
            const term = terms.get(key) ?? {word,kind:token.kind,count:0,cited:0};
            const evidence = source(normalized,token);
            term.count += 1;
            if (token.kind === 'cue' && !cited.has(evidence.start + ':' + evidence.end)) {
                gaps.push({type:'cue_without_topic',evidence});
            } else {
                term.cited += 1;
            }
            terms.set(key,term);
        }
    }
    return { id:document.id,terms:[...terms.values()],gaps,referenceOnly };
}

export function coverageReport(policy: Policy, documents: Document[]) {
    const totals = new Map<string,{ word:string; kind:string; count:number; cited:number; documents:number }>();
    const rows = documents.map(item => coverage(policy,item));
    for (const {terms} of rows) {
        for (const item of terms) {
            const index = item.kind + '/' + item.word;
            const prior = totals.get(index) ?? {word:item.word,kind:item.kind,count:0,cited:0,documents:0};
            prior.count += item.count;
            prior.cited += item.cited;
            prior.documents += 1;
            totals.set(index,prior);
        }
    }
    return {
        policyVersion:policy.version,
        terms:[...totals.values()].sort((a,b) => b.count - a.count || compareStrings(a.word,b.word) || compareStrings(a.kind,b.kind)),
        messages:rows.map(({terms,...item}) => item),
        totalGaps:rows.reduce((total,row) => total + row.gaps.length,0),
    };
}
