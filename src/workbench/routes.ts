import { absent, conflict, own, Problem } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { scoreSamples } from '../semantics/sample-metrics.js';
import { compare } from '../semantics/comparison.js';
import { addRevision, caseById, current, handoff, openReview, review } from './cases.js';
import {
    acknowledge, distribute, excerptWaiting, listExcerpts,
    recipientView, reviewExcerpt, upsertGrant, visibleDistribution,
} from './distribution.js';
import type { Actor, Repository, State } from './state.js';
import * as field from './fields.js';
import { caseTriage, checkPolicy, inspectCoverage, previewBatch, reconcileAnnotations } from './analysis-routes.js';

interface Request {
    state: State;
    actor: Actor;
    ids: string[];
    params: URLSearchParams;
    data: field.Input;
    repository: Repository;
}

interface Route {
    method: 'GET' | 'POST';
    pattern: RegExp;
    name: string;
    execute: (request: Request) => unknown;
    readOnly?: boolean;
    recipient?: boolean;
}

function requireRole(actor: Actor,...roles: Actor['role'][]) {
    if (!roles.includes(actor.role)) {
        throw new Problem(403,'role','当前角色无此操作权限');
    }
}

function policy(state: State, version = state.livePolicy) {
    return own(state.policies,version) ?? absent('policy_missing','找不到该词表版本');
}

function chosen(state: State, raw: unknown) {
    return policy(state,field.optional(raw,v => field.id(v,'词表版本')));
}

function bodyText(data: field.Input) {
    return field.text(data.text,'留言原文',3000,true);
}

export const routes: Route[] = [
    {
        method:'GET',pattern:/^\/policies$/,name:'read_policies',
        execute: ({state}) => ({active:state.livePolicy,policies:Object.values(state.policies)}),
    },
    {
        method:'POST',pattern:/^\/policies$/,name:'create_policy',
        execute: ({state,actor,data}) => {
            requireRole(actor,'editor');
            const next = field.policy(data);
            if (own(state.policies,next.version)) {
                conflict('policy_exists','该版本号已有词表');
            }
            state.policies[next.version] = next;
            return next;
        },
    },
    {
        method:'POST',pattern:/^\/policies\/([^/]+)\/activate$/,name:'activate_policy',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'editor');
            const expected = field.id(data.expected,'当前词表');
            if (state.livePolicy !== expected) {
                conflict('policy_changed','当前词表已切换，请重新核对');
            }
            state.livePolicy = policy(state,ids[0]).version;
            return { active:state.livePolicy,previous:expected };
        },
    },
    {
        method:'POST',pattern:/^\/analyze$/,name:'preview_analysis',readOnly:true,
        execute: ({state,data}) => interpret(bodyText(data),chosen(state,data.version),field.context(data.context)),
    },
    {
        method:'POST',pattern:/^\/compare$/,name:'compare_analysis',readOnly:true,
        execute: ({state,data,actor}) => {
            requireRole(actor,'auditor','editor','agent');
            const text = bodyText(data);
            const context = field.context(data.context);
            return compare(interpret(text,chosen(state,data.from),context),interpret(text,chosen(state,data.to),context));
        },
    },
    {
        method:'POST',pattern:/^\/quality\/score$/,name:'calculate_quality',readOnly:true,
        execute: ({state,data,actor}) => {
            requireRole(actor,'auditor','editor');
            return scoreSamples(chosen(state,data.version),field.list(data.samples,'语料',24,field.sample,1));
        },
    },
    {
        method:'POST',pattern:/^\/intake\/preview$/,name:'preview_batch',readOnly:true,
        execute: ({state,data}) => previewBatch(state,data),
    },
    {
        method:'POST',pattern:/^\/quality\/coverage$/,name:'inspect_coverage',readOnly:true,
        execute: ({state,actor,data}) => inspectCoverage(state,actor,data),
    },
    {
        method:'POST',pattern:/^\/quality\/annotations$/,name:'reconcile_annotations',readOnly:true,
        execute: ({actor,data}) => reconcileAnnotations(actor,data),
    },
    {
        method:'POST',pattern:/^\/quality\/qualification$/,name:'qualify_policy',readOnly:true,
        execute: ({state,actor,data}) => checkPolicy(state,actor,data),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/triage$/,name:'triage_case',
        execute: ({state,ids}) => caseTriage(state,ids[0]),
    },
    {
        method:'POST',pattern:/^\/cases$/,name:'open_case',
        execute: ({state,actor,data}) => {
            requireRole(actor,'agent');
            const id = field.id(data.id,'工单编号');
            if (own(state.cases,id)) {
                conflict('case_exists','工单编号已使用');
            }
            const opened = { id,revisions:[],deliveries:[],grants:{},distributions:[] };
            state.cases[id] = opened;
            addRevision(opened,bodyText(data),field.context(data.context),policy(state),actor.id);
            return opened;
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/revisions$/,name:'revise_case',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const item = caseById(state.cases,ids[0]);
            const base = current(item,field.revision(data.expected));
            const context = data.context === undefined ? base.context : field.context(data.context);
            return addRevision(item,bodyText(data),context,policy(state),actor.id);
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/reviews$/,name:'review_preference',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const version = current(caseById(state.cases,ids[0]),field.revision(data.expected));
            return review(version,{
                key:field.decision(data.key),
                action:field.select(data.action,'处理',['confirm','dismiss']),
                reason:field.text(data.reason,'处理原因',500),
                candidate:field.optional(data.candidate,v => field.id(v,'候选')),
                polarity:field.optional(data.polarity,field.polarity),
                evidence:field.optional(data.evidence,field.evidence),
            },actor.id);
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/handoffs$/,name:'handoff_preference',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            return handoff(caseById(state.cases,ids[0]),field.revision(data.expected),field.id(data.id,'交接编号'),actor.id);
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/grants$/,name:'upsert_grant',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            return upsertGrant(caseById(state.cases,ids[0]),{
                recipient:field.id(data.recipient,'交接对象'),
                travelers:field.list(data.travelers,'旅客范围',6,value => field.id(value,'旅客'),1),
                legs:field.list(data.legs,'行程范围',6,value => field.id(value,'行程'),1),
            },actor.id);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/grants$/,name:'read_grants',
        execute: ({state,ids}) => Object.values(caseById(state.cases,ids[0]).grants),
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/distributions$/,name:'distribute_excerpt',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const record = caseById(state.cases,ids[0]);
            const revision = current(record,field.revision(data.expected));
            return distribute(record,revision,policy(state,revision.analysis.policyVersion),
                field.id(data.id,'分发编号'),field.id(data.recipient,'交接对象'),actor.id);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/distributions$/,name:'read_distributions',
        execute: ({state,ids}) => caseById(state.cases,ids[0]).distributions,
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/distributions\/([^/]+)$/,name:'read_distribution',
        execute: ({state,ids}) => caseById(state.cases,ids[0]).distributions.find(item => item.id === ids[1])
            ?? absent('distribution_missing','找不到该分发记录'),
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/excerpt-reviews$/,name:'review_excerpt',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const record = caseById(state.cases,ids[0]);
            const revision = current(record,field.revision(data.expected));
            return reviewExcerpt(record,revision,policy(state,revision.analysis.policyVersion),{
                recipient:field.id(data.recipient,'交接对象'),
                key:field.excerptKey(data.key),
                action:field.select(data.action,'处理',['confirm','dismiss']),
                evidence:field.optional(data.evidence,field.evidence),
                reason:field.text(data.reason,'处理原因',500),
            },actor.id);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/excerpts$/,name:'list_excerpts',recipient:true,
        execute: ({state,actor,ids}) => {
            requireRole(actor,'desk');
            return listExcerpts(caseById(state.cases,ids[0]),actor.id);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/excerpts\/([^/]+)$/,name:'read_excerpt',recipient:true,
        execute: ({state,actor,ids}) => {
            requireRole(actor,'desk');
            const record = caseById(state.cases,ids[0]);
            return recipientView(record,visibleDistribution(record,ids[1],actor.id));
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/excerpts\/([^/]+)\/ack$/,name:'ack_excerpt',recipient:true,
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'desk');
            return acknowledge(caseById(state.cases,ids[0]),ids[1],actor.id,field.digest(data.digest));
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)$/,name:'read_case',
        execute: ({state,ids}) => caseById(state.cases,ids[0]),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/reviews$/,name:'read_waiting',
        execute: ({state,ids}) => {
            const record = caseById(state.cases,ids[0]);
            const revision = current(record);
            return {
                ...openReview(revision),
                excerpts:excerptWaiting(record,revision,policy(state,revision.analysis.policyVersion)),
            };
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/handoffs\/([^/]+)$/,name:'read_handoff',
        execute: ({state,ids}) => caseById(state.cases,ids[0]).deliveries.find(item => item.id === ids[1])
            ?? absent('handoff_missing','找不到该交接版本'),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/policy-impact$/,name:'read_impact',
        execute: ({state,ids,params}) => {
            const original = current(caseById(state.cases,ids[0]));
            const version = params.get('version');
            const candidate = chosen(state,version ?? undefined);
            return compare(original.analysis,interpret(original.text,candidate,original.context));
        },
    },
    {
        method:'GET',pattern:/^\/audit$/,name:'read_audit',
        execute: ({actor,params,repository}) => {
            requireRole(actor,'auditor','editor');
            return repository.audit(field.query(params,'after',0,0,Number.MAX_SAFE_INTEGER),field.query(params,'limit',30,1,100),
                field.optional(params.get('subject') ?? undefined,v => field.id(v,'业务编号')));
        },
    },
];
