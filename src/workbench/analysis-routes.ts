import { invalid, own, absent, Problem, topics, type Context } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { summarizeTriage, triage } from '../semantics/triage.js';
import { coverageReport } from '../semantics/coverage.js';
import { qualify, type Boundaries, type Cohort } from '../semantics/regression.js';
import { adjudicate, type Annotation } from '../semantics/annotations.js';
import type { Actor, State } from './state.js';
import { caseById, current } from './cases.js';
import * as field from './fields.js';

function version(state: State,value: unknown) {
    const id = field.optional(value,v => field.id(v,'词表版本')) ?? state.livePolicy;
    return own(state.policies,id) ?? absent('policy_missing','找不到该词表版本');
}

function operator(actor: Actor) {
    if (actor.role === 'agent') {
        throw new Problem(403,'analysis_role','该分析入口仅供词表维护和审阅');
    }
}

interface Message {
    id: string;
    text: string;
    context: Context;
}

function messages(raw: unknown) {
    const parsed = field.list<Message>(raw,'留言集',24,value => {
        const item = field.record(value);
        return {
            id:field.id(item.id,'留言编号'),
            text:field.text(item.text,'留言原文',3000,true),
            context:field.context(item.context),
        };
    },1);
    if (new Set(parsed.map(item => item.id)).size !== parsed.length) {
        invalid('message_duplicate','留言编号必须唯一');
    }
    return parsed;
}

function cohorts(raw: unknown) {
    return field.list<Cohort>(raw,'语料分组',8,value => {
        const item = field.record(value);
        return {
            id:field.id(item.id,'语料分组'),
            samples:field.list(item.samples,'语料',12,field.sample,1),
        };
    },1);
}

function bounds(raw: unknown): Boundaries {
    const data = field.record(raw);
    const parse = (value: unknown) => value === undefined ? 0 : field.int(value,'退化上限',0,20736);
    return {
        maxContradictedRequests:parse(data.maxContradictedRequests),
        maxLostLabels:parse(data.maxLostLabels),
        maxLostCitations:parse(data.maxLostCitations),
        maxNewReviews:parse(data.maxNewReviews),
        requiredCohorts:field.list(data.requiredCohorts ?? [],'必须包含的分组',8,v => field.id(v,'语料分组')),
    };
}

export function previewBatch(state: State,data: field.Input) {
    const policy = version(state,data.version);
    const items = messages(data.messages).map(item => {
        const analysis = interpret(item.text,policy,item.context);
        return {id:item.id,analysis,disposition:triage(analysis,item.context)};
    });
    return {policy:policy.version,items,summary:summarizeTriage(items)};
}

export function inspectCoverage(state: State,actor: Actor,data: field.Input) {
    operator(actor);
    return coverageReport(version(state,data.version),messages(data.messages));
}

export function checkPolicy(state: State,actor: Actor,data: field.Input) {
    operator(actor);
    const baseline = version(state,data.from);
    const proposal = version(state,data.to);
    const groups = cohorts(data.cohorts);
    if (baseline.version === proposal.version) {
        invalid('same_policy','请分别选择原词表和候选词表');
    }
    return qualify(baseline,proposal,groups,bounds(data.boundaries ?? {}));
}

export function caseTriage(state: State,id: string) {
    const revision = current(caseById(state.cases,id));
    return {
        revision:revision.number,
        policy:revision.analysis.policyVersion,
        ...triage(revision.analysis,revision.context,revision.reviews.map(item => item.key)),
    };
}


function annotation(value: unknown): Annotation {
    const data = field.record(value);
    const scope = (value: unknown) => value === '*' ? '*' : field.id(value,'标注范围');
    return {
        topic:field.select(data.topic,'席位类别',topics),
        traveler:scope(data.traveler),
        leg:scope(data.leg),
        polarity:field.select(data.polarity,'标注意向',['favor','avoid','neutral','unknown']),
        evidence:field.list(data.evidence,'标注出处',8,field.evidence,1),
    };
}

export function reconcileAnnotations(actor: Actor,data: field.Input) {
    operator(actor);
    const documents = field.list(data.documents,'待核对的语料',16,value => {
        const row = field.record(value);
        return {
            id:field.id(row.id,'样本编号'),
            text:field.text(row.text,'留言原文',3000,true),
            context:field.context(row.context),
            ballots:field.list(row.ballots,'独立标注单',6,value => {
                const ballot = field.record(value);
                return {
                    author:field.id(ballot.author,'标注者'),
                    labels:field.list(ballot.labels,'席位标注',216,annotation),
                };
            },2),
        };
    },1);
    if (new Set(documents.map(item => item.id)).size !== documents.length) {
        invalid('sample_id','样本编号必须唯一');
    }
    const results = documents.map(adjudicate);
    return {
        results,
        ready:results.filter(item => item.complete).map(item => item.id),
        disputed:results.filter(item => !item.complete).map(item => item.id),
    };
}
