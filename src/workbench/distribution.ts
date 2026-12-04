import { absent, conflict, invalid, Problem, sortedUnique, type Evidence, type Polarity, type Topic } from '../types.js';
import { validateEvidence } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';
import { emitExcerpt, exposure, selfSupporting, type PlannedLine } from '../semantics/excerpt.js';
import {
    current, dedupEvidence, resolveLines,
    type BasisItem, type DeskCase, type Distribution, type ExcerptReview, type Grant, type Revision,
} from './cases.js';
import { hash, stable } from './state.js';

export interface HeldItem {
    key: string;
    kind: 'primary' | 'conditional';
    reason: 'shared_statement' | 'possible_contact';
    topic: Topic;
    polarity: Polarity;
    tier: 'primary' | 'fallback';
}

export interface Plan {
    lines: PlannedLine[];
    held: HeldItem[];
    dismissed: string[];
}

const primaryKinds = new Set(['topic','cue','quote']);
const conditionalKinds = new Set(['topic','cue','condition']);

// Split the resolved lines of a revision into what a recipient may receive as-is,
// what depends on masked statements and therefore waits for a confirmed excerpt,
// and what was dismissed. Purely derived from the revision, the grant and the
// excerpt reviews, so the same inputs always yield the same plan.
export function planDistribution(record: DeskCase, revision: Revision, policy: Policy, recipient: string): Plan {
    const grant = record.grants[recipient] ?? invalid('grant_missing','该交接对象还没有授权范围');
    const resolved = resolveLines(revision);
    const reviews = new Map(revision.excerptReviews
        .filter(item => item.recipient === recipient)
        .map(item => [item.key,item]));
    const plan: Plan = { lines: [], held: [], dismissed: [] };
    const inScope = (traveler: string, leg: string) =>
        grant.travelers.includes(traveler) && grant.legs.includes(leg);
    for (const item of resolved.dismissed) {
        if (inScope(item.traveler,item.leg)) {
            plan.dismissed.push(item.key);
        }
    }
    const expose = (basis: BasisItem[], kinds: Set<string>) => basis
        .filter(item => kinds.has(item.kind))
        .map(item => exposure(policy,revision.context,grant,revision.text,item.evidence,
            item.kind === 'quote' ? 'quote' : 'clause'))
        .find(reason => reason !== undefined);
    for (const line of resolved.lines) {
        if (!inScope(line.traveler,line.leg)) {
            continue;
        }
        const primaryReview = reviews.get(line.key);
        if (primaryReview?.action === 'dismiss') {
            plan.dismissed.push(line.key);
            continue;
        }
        let spans: Evidence[];
        if (primaryReview?.evidence) {
            spans = [primaryReview.evidence];
        } else {
            const exposed = expose(line.basis,primaryKinds);
            if (exposed) {
                plan.held.push({ key: line.key, kind: 'primary', reason: exposed,
                    topic: line.topic, polarity: line.polarity, tier: 'primary' });
                continue;
            }
            spans = dedupEvidence(line.basis.filter(item => primaryKinds.has(item.kind)).map(item => item.evidence));
        }
        const conditional: PlannedLine['conditional'] = [];
        for (const item of line.conditional) {
            const key = line.key + '#conditional';
            const review = reviews.get(key);
            if (review?.action === 'dismiss') {
                plan.dismissed.push(key);
                continue;
            }
            if (review?.evidence) {
                conditional.push({ polarity: item.polarity, spans: [review.evidence] });
                continue;
            }
            const exposed = expose(item.basis,conditionalKinds);
            if (exposed) {
                plan.held.push({ key, kind: 'conditional', reason: exposed,
                    topic: line.topic, polarity: item.polarity, tier: 'fallback' });
                continue;
            }
            conditional.push({ polarity: item.polarity,
                spans: dedupEvidence(item.basis.filter(entry => conditionalKinds.has(entry.kind)).map(entry => entry.evidence)) });
        }
        plan.lines.push({
            key: line.key,
            topic: line.topic,
            traveler: line.traveler,
            leg: line.leg,
            polarity: line.polarity,
            strength: line.strength,
            reviewed: line.reviewed,
            spans,
            conditional,
        });
    }
    return plan;
}

export function upsertGrant(record: DeskCase, input: { recipient: string; travelers: string[]; legs: string[] }, actor: string): Grant {
    const revision = current(record);
    for (const [kind,ids] of [['travelers',input.travelers],['legs',input.legs]] as const) {
        const registered = new Set(revision.context[kind].map(item => item.id));
        if (ids.some(id => !registered.has(id))) {
            invalid('grant_scope','授权范围包含未登记的旅客或行程');
        }
    }
    const travelers = sortedUnique(input.travelers);
    const legs = sortedUnique(input.legs);
    const existing = record.grants[input.recipient];
    if (existing && stable(existing.travelers) === stable(travelers) && stable(existing.legs) === stable(legs)) {
        return existing;
    }
    const grant: Grant = {
        recipient: input.recipient,
        travelers,
        legs,
        version: (existing?.version ?? 0) + 1,
        updatedBy: actor,
    };
    record.grants[input.recipient] = grant;
    return grant;
}

export function distribute(record: DeskCase, revision: Revision, policy: Policy,
    id: string, recipient: string, actor: string): Distribution {
    if (record.distributions.some(item => item.id === id)) {
        conflict('distribution_exists','此分发编号已经使用');
    }
    const handoff = record.deliveries.at(-1);
    if (!handoff || handoff.revision !== revision.number) {
        conflict('handoff_missing','当前版本还没有交接记录，请先完成交接');
    }
    const grant = record.grants[recipient] ?? invalid('grant_missing','该交接对象还没有授权范围');
    const plan = planDistribution(record,revision,policy,recipient);
    if (!plan.lines.length) {
        if (plan.held.length) {
            conflict('excerpt_held','范围内的安排都有待节选复核：' + plan.held.map(item => item.key).join(', '));
        }
        conflict('nothing_in_scope','授权范围内没有可交接的安排');
    }
    const emitted = emitExcerpt(revision.text,plan.lines);
    const result: Distribution = {
        id,
        handoff: handoff.id,
        revision: revision.number,
        recipient,
        grantVersion: grant.version,
        grant: { travelers: [...grant.travelers], legs: [...grant.legs] },
        text: emitted.text,
        lines: emitted.lines,
        origins: emitted.origins,
        held: plan.held.map(({ key, kind, reason }) => ({ key, kind, reason })),
        dismissed: plan.dismissed,
        createdBy: actor,
        nonBinding: true,
    };
    record.distributions.push(result);
    return result;
}

export function reviewExcerpt(record: DeskCase, revision: Revision, policy: Policy,
    input: { recipient: string; key: string; action: 'confirm' | 'dismiss'; evidence?: Evidence; reason: string },
    actor: string): ExcerptReview {
    const grant = record.grants[input.recipient] ?? invalid('grant_missing','该交接对象还没有授权范围');
    const plan = planDistribution(record,revision,policy,input.recipient);
    const item = plan.held.find(held => held.key === input.key)
        ?? invalid('excerpt_not_held','该交接项当前没有待处理的节选复核');
    if (input.action === 'confirm') {
        if (!input.evidence || !validateEvidence(revision.text,input.evidence)) {
            invalid('review_basis','确认节选须定位准确原文');
        }
        if (exposure(policy,revision.context,grant,revision.text,input.evidence,'quote')) {
            invalid('excerpt_exposed','节选仍包含范围外的旅客、行程或联系方式');
        }
        if (!selfSupporting(policy,item,input.evidence)) {
            invalid('excerpt_unsupported','节选脱离原文后不能独立支持该安排，不能删去否定词或条件');
        }
    } else if (input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved: ExcerptReview = { ...input, actor, revision: revision.number };
    revision.excerptReviews.push(saved);
    return saved;
}

export function excerptWaiting(record: DeskCase, revision: Revision, policy: Policy) {
    const waiting: (HeldItem & { recipient: string })[] = [];
    for (const recipient of Object.keys(record.grants)) {
        try {
            const plan = planDistribution(record,revision,policy,recipient);
            waiting.push(...plan.held.map(item => ({ recipient, ...item })));
        } catch (error) {
            if (!(error instanceof Problem && error.code === 'unexpected_review')) {
                throw error;
            }
        }
    }
    return { waiting, completed: revision.excerptReviews };
}

export function visibleDistribution(record: DeskCase, id: string, recipient: string): Distribution {
    const distribution = record.distributions.find(item => item.id === id && item.recipient === recipient);
    const grant = record.grants[recipient];
    if (!distribution || !grant || grant.version !== distribution.grantVersion) {
        absent('excerpt_missing','找不到该交接节选');
    }
    return distribution;
}

export function listExcerpts(record: DeskCase, recipient: string) {
    const grant = record.grants[recipient];
    return record.distributions
        .filter(item => item.recipient === recipient && grant?.version === item.grantVersion)
        .map(item => ({ id: item.id, revision: item.revision, acknowledged: Boolean(item.ack) }));
}

export function recipientView(record: DeskCase, distribution: Distribution) {
    const view = {
        id: distribution.id,
        case: record.id,
        recipient: distribution.recipient,
        revision: distribution.revision,
        text: distribution.text,
        lines: distribution.lines,
        nonBinding: distribution.nonBinding,
    };
    return { ...view, digest: hash(stable(view)) };
}

export function acknowledge(record: DeskCase, id: string, recipient: string, digest: string) {
    const distribution = visibleDistribution(record,id,recipient);
    if (recipientView(record,distribution).digest !== digest) {
        conflict('ack_mismatch','回执与当前交付内容不符，请重新读取节选');
    }
    distribution.ack = { by: recipient, digest };
    return { id: distribution.id, acknowledged: true };
}
