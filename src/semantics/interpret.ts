import { compareStrings, type Analysis, type Candidate, type Context, type Decision, type Finding, type Notice } from '../types.js';
import { normalize, source, type Normalized } from '../language/normalization.js';
import { compile, type Token } from '../language/lexicon.js';
import { effectiveTokens, quoted, split, type Clause } from '../language/clauses.js';
import type { Policy } from '../language/policy.js';
import { inferSignal } from './cues.js';
import { clauseScope, defaults, slotKey, targetIds, topicScope, type ScopeState } from './scopes.js';

interface Built {
    record: Candidate;
    replacement: boolean;
}

function find(kind: Finding['kind'], original: Normalized, token: Token): Finding {
    return { kind, evidence: source(original, token) };
}

function firstConnector(tokens: Token[], kind: string) {
    return tokens.find(token => token.kind === 'connector' && token.term.kind === kind);
}

function build(document: Normalized, clause: Clause, policy: Policy, scopes: ScopeState,
    continued?: Token, previous: Candidate[] = []): { items: Built[]; nextCondition?: Token; nextScope: ScopeState; notices: Notice[] } {
    const tokens = effectiveTokens(clause);
    const clauseText = source(document, clause);
    const topics = clause.tokens.filter((token): token is Extract<Token,{kind:'topic'}> => token.kind === 'topic');
    const echo = firstConnector(tokens, 'echo');
    if (!topics.length && echo) {
        // An echo clause like "小桃也一样" carries the preceding requirements onto its own scope.
        // The carried findings keep their original locations so downstream excerpts can tell
        // that the basis lives in another traveler's statement.
        const scope = clauseScope(clause, scopes);
        const items: Built[] = previous.map(carried => ({
            replacement: false,
            record: {
                id: ['c',clause.ordinal,'e',carried.id].join('-'),
                topic: carried.topic,
                polarity: carried.polarity,
                strength: carried.strength,
                tier: 'primary' as const,
                travelers: scope.travelers.ids,
                legs: scope.legs.ids,
                clause: clauseText,
                findings: [
                    find('echo', document, echo),
                    ...carried.findings.filter(item => item.kind === 'topic' || item.kind === 'cue'),
                    ...scope.travelers.tokens.map(token => find('traveler',document,token)),
                    ...scope.legs.tokens.map(token => find('leg',document,token)),
                ],
                source: 'direct' as const,
                reason: 'echo',
            },
        }));
        return {
            items,
            notices: previous.length ? [] : [{
                code: 'echo_unbound',
                detail: '提到承接前文的席位要求，但前面没有可承接的表达',
                evidence: clauseText,
            }],
            nextCondition: continued,
            nextScope: scope,
        };
    }
    const report = firstConnector(tokens, 'report');
    const fallback = firstConnector(tokens, 'fallback');
    const countermand = firstConnector(tokens, 'replace');
    const items: Built[] = [];
    for (const topic of topics) {
        const scope = topicScope(document.text, clause, topic, scopes);
        const context = quoted(clause, topic) || Boolean(report && report.end <= topic.start);
        const applicability = fallback && fallback.end <= topic.start ? fallback : continued;
        const replacement = !context && !applicability && Boolean(countermand && countermand.end <= topic.start);
        const signal = inferSignal(document.text, clause, topic, tokens, policy);
        const links = [
            find('topic', document, topic),
            ...scope.travelers.tokens.map(token => find('traveler',document,token)),
            ...scope.legs.tokens.map(token => find('leg',document,token)),
            ...(signal.cue ? [find('cue',document,signal.cue)] : []),
            ...signal.modifiers.map(token => find('cue',document,token)),
            ...(applicability ? [find('condition',document,applicability)] : []),
            ...(replacement && countermand ? [find('countermand',document,countermand)] : []),
        ];
        items.push({
            replacement,
            record: {
                id: ['c',clause.ordinal,topic.start].join('-'),
                topic: topic.term.topic,
                polarity: context ? 'unknown' : signal.polarity,
                strength: signal.strength,
                tier: context ? 'context' : applicability ? 'fallback' : 'primary',
                travelers: scope.travelers.ids,
                legs: scope.legs.ids,
                clause: clauseText,
                findings: links,
                source: context ? 'context' : 'direct',
                reason: context ? 'reported_or_quoted' : signal.reason,
            },
        });
    }
    const notices: Notice[] = [];
    if (clause.unfinishedQuote) {
        notices.push({ code: 'unclosed_quote', detail: '有未结束的引述，无法判定从哪里转回本人的话', evidence: clauseText });
    }
    if (countermand && !items.some(item => item.record.tier === 'primary')) {
        notices.push({ code: 'replacement_unbound', detail: '提到更改，但没有可定位的席位要求', evidence: clauseText });
    }
    return {
        items,
        notices,
        nextCondition: fallback && !topics.some(topic => topic.start >= fallback.end && !quoted(clause,topic))
            ? fallback : !topics.length ? continued : undefined,
        nextScope: report ? scopes : clauseScope(clause, scopes),
    };
}

export function interpret(original: string, policy: Policy, context: Context): Analysis {
    const document = normalize(original);
    const tokens = compile(policy,context).scan(document.text);
    const clauses = split(document.text,tokens);
    const processed: Built[] = [];
    const notices: Notice[] = [];
    let scopes = defaults(context);
    let block = -1;
    let pending: Token | undefined;
    let previous: Candidate[] = [];
    for (const clause of clauses) {
        if (clause.block !== block) {
            scopes = defaults(context);
            pending = undefined;
            previous = [];
        }
        const result = build(document,clause,policy,scopes,pending,previous);
        scopes = result.nextScope;
        pending = result.nextCondition;
        block = clause.block;
        processed.push(...result.items);
        notices.push(...result.notices);
        previous = result.items.filter(item => item.record.tier === 'primary' && item.record.source === 'direct')
            .map(item => item.record);
    }
    if (pending) {
        notices.push({ code: 'condition_unbound', detail: '留言提到备选条件，但后面没有具体要求', evidence: source(document,pending) });
    }
    const decisions = decide(processed,context);
    if (!decisions.length) {
        notices.push({ code: 'no_direct_preference', detail: '未找到能够直接交给订座人员的席位表达' });
    }
    return { policyVersion: policy.version, candidates: processed.map(item => item.record), decisions, notices };
}

const weights = { flexible: 0, request: 1, strong: 2 };

interface Group {
    traveler: string;
    leg: string;
    items: Built[];
}

function choose(group: Group, key: string): Decision {
    const fallback = group.items.map(item => item.record).filter(c => c.tier === 'fallback');
    const primary = group.items.filter(item => item.record.tier === 'primary');
    const lastReplace = primary.reduce((last, item, index) =>
        item.replacement && item.record.polarity !== 'unknown' ? index : last, -1);
    const eligible = primary.slice(Math.max(lastReplace,0)).map(item => item.record);
    const exact = eligible.filter(candidate => candidate.polarity !== 'unknown');
    const polarity = new Set(exact.map(c => c.polarity));
    const winner = exact.sort((a,b) => weights[b.strength] - weights[a.strength] || a.clause.start - b.clause.start)[0];
    const reason = eligible.some(c => c.polarity === 'unknown') ? 'unclear_primary'
        : polarity.size > 1 ? 'contradiction' : !winner ? 'fallback_without_primary'
        : fallback.some(candidate => candidate.polarity === 'unknown') ? 'unclear_fallback' : undefined;
    const record = group.items[0].record;
    return {
        key,
        topic: record.topic,
        traveler: group.traveler,
        leg: group.leg,
        primary: reason ? undefined : winner,
        fallback,
        alternatives: eligible.filter(item => reason || item !== winner),
        status: reason ? 'review' : 'usable',
        reason,
    };
}

function decide(processed: Built[], context: Context): Decision[] {
    const groups = new Map<string,Group>();
    for (const item of processed.filter(item => item.record.tier !== 'context')) {
        const value = item.record;
        for (const traveler of targetIds(context,value.travelers,'travelers')) {
            for (const leg of targetIds(context,value.legs,'legs')) {
                const key = slotKey(value.topic,traveler,leg);
                const group = groups.get(key) ?? { traveler,leg,items: [] };
                group.items.push(item);
                groups.set(key,group);
            }
        }
    }
    const decisions = [...groups.entries()].map(([key,group]) => choose(group,key))
        .sort((a,b) => compareStrings(a.key,b.key));
    const indexed = new Map(decisions.map(value => [value.key,value]));
    for (const first of decisions.filter(d => d.topic === 'window' && d.primary?.polarity === 'favor')) {
        const other = indexed.get(slotKey('aisle',first.traveler,first.leg));
        if (other?.primary?.polarity === 'favor') {
            for (const item of [first,other]) {
                item.alternatives.push(item.primary!);
                delete item.primary;
                item.status = 'review';
                item.reason = 'exclusive_seat';
            }
        }
    }
    return decisions;
}
