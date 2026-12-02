import assert from 'node:assert/strict';
import test from 'node:test';
import { basePolicy, type Policy } from '../src/language/policy.js';
import { compare } from '../src/semantics/comparison.js';
import { interpret } from '../src/semantics/interpret.js';
import { adjudicate, type AnnotatedMessage } from '../src/semantics/annotations.js';
import { scoreSamples, type Sample } from '../src/semantics/sample-metrics.js';
import { qualify } from '../src/semantics/regression.js';
import { coverageReport } from '../src/semantics/coverage.js';
import { summarizeTriage, triage } from '../src/semantics/triage.js';

const context = {travelers:[],legs:[]};
const emptyLimits = {
    maxContradictedRequests:0,
    maxLostLabels:0,
    maxLostCitations:0,
    maxNewReviews:0,
    requiredCohorts:[],
};
const label = {topic:'quiet',traveler:'*',leg:'*',polarity:'avoid',evidenceText:'静音席'} as const;
const fixture: Sample = {id:'strict',text:'请不要静音席',context,expected:[label]};
const reverse: Policy = {
    ...basePolicy,
    version:'reverse',
    cues:basePolicy.cues.map(item => item.word === '请不要' ? {...item,polarity:'favor'} : item),
};

test('标注计算把意向反转分别计入漏检和错检', () => {
    const result = scoreSamples(reverse,[fixture]);
    assert.equal(result.summary.truePositive,0);
    assert.equal(result.summary.falsePositive,1);
    assert.equal(result.summary.falseNegative,1);
    assert.equal(result.summary.precision,0);
    assert.equal(result.summary.recall,0);
    assert.equal(result.summary.f1,0);
    assert.equal(result.topics[0].topic,'quiet');
    assert.deepEqual(result.samples[0].findings[0],{
        key:'quiet/*/*',issue:'decision',expected:'avoid',actual:'favor',
    });
    const before = scoreSamples(basePolicy,[fixture]);
    assert.equal(before.summary.truePositive,1);
    assert.equal(before.summary.evidenceMatches,1);
    assert.equal(before.summary.f1,1);
});

test('标准语料拒绝重复编号、重复标注、陌生 ID 以及不存在的出处', () => {
    assert.throws(() => scoreSamples(basePolicy,[fixture,fixture]),/样本编号/);
    assert.throws(() => scoreSamples(basePolicy,[{...fixture,expected:[label,label]}]),/重复的目标标注/);
    assert.throws(() => scoreSamples(basePolicy,[{...fixture,expected:[{...label,traveler:'a'}]}]),/没有登记/);
    assert.throws(() => scoreSamples(basePolicy,[{...fixture,expected:[{...label,evidenceText:'窗口'}]}]),/原文不在/);
    const empty = scoreSamples(basePolicy,[{id:'unlabeled',text:'您好',context,expected:[]}]);
    assert.equal(empty.summary.precision,null);
    assert.equal(empty.summary.recall,null);
    assert.equal(empty.summary.f1,null);
    assert.deepEqual(empty.samples,[{id:'unlabeled',findings:[]}]);
});

test('版本对比单独标记只改变出处以及实际态度改变', () => {
    const text = '请不要静音席';
    const baseline = interpret(text,basePolicy,context);
    const shortened = {...basePolicy,version:'short',topics:basePolicy.topics.filter(item => item.word !== '静音席')};
    const evidence = compare(baseline,interpret(text,shortened,context));
    assert.equal(evidence.decisionDifferences,0);
    assert.equal(evidence.changed[0].kind,'evidence');
    assert.equal(evidence.changed[0].beforeEvidence.at(-1)?.text,'静音席');
    assert.equal(evidence.changed[0].afterEvidence.at(-1)?.text,'静音');
    const changed = compare(baseline,interpret(text,reverse,context));
    assert.equal(changed.decisionDifferences,1);
    assert.equal(changed.changed[0].kind,'decision');
    assert.equal(changed.changed[0].key,'quiet/*/*');
    const gone = compare(baseline,interpret('天气不错',basePolicy,context));
    assert.equal(gone.changed[0].kind,'removed');
    assert.deepEqual(gone.addedNotices,['no_direct_preference']);
});

test('词表候选不会用别组的改善掩盖强偏好反转', () => {
    const raw: Sample = {id:'alias',text:'想要靠玻璃',context,expected:[{
        topic:'window',traveler:'*',leg:'*',polarity:'favor',evidenceText:'靠玻璃',
    }]};
    const candidate: Policy = {...reverse,topics:[...reverse.topics,{word:'靠玻璃',topic:'window'}]};
    const groups = [{id:'strict',samples:[fixture]},{id:'new-alias',samples:[raw]}];
    const result = qualify(basePolicy,candidate,groups,{...emptyLimits,requiredCohorts:['strict','new-alias','group']});
    assert.equal(result.ok,false);
    assert.deepEqual(result.omitted,['group']);
    assert.equal(result.totals.contradicted,1);
    assert.equal(result.totals.lost_label,1);
    assert.equal(result.totals.recovered_label,1);
    assert.deepEqual(result.exceeded.map(item => [item.kind,item.affected]),[
        ['contradicted',['strict']],['lost_label',['strict']],
    ]);
    const allowed = qualify(basePolicy,candidate,groups,{
        ...emptyLimits,maxContradictedRequests:1,maxLostLabels:1,requiredCohorts:['strict'],
    });
    assert.equal(allowed.ok,true);
});

test('语料评估精确覆盖出处掉落和重复样本边界', () => {
    const candidate = {...basePolicy,version:'short',topics:basePolicy.topics.filter(item => item.word !== '静音席')};
    const result = qualify(basePolicy,candidate,[{id:'a',samples:[fixture]}],emptyLimits);
    assert.equal(result.totals.lost_citation,1);
    assert.equal(result.totals.lost_label,0);
    assert.equal(result.distinctAffected.lost_citation,1);
    assert.deepEqual(result.cohorts[0].samples[0].events.map(item => item.kind),['lost_citation']);
    assert.throws(() => qualify(basePolicy,candidate,[{id:'a',samples:[fixture]},{id:'b',samples:[fixture]}],emptyLimits),/重复计入/);
    assert.throws(() => qualify(basePolicy,candidate,[{id:'a',samples:[]}],emptyLimits),/且含有样本/);
    assert.throws(() => qualify(basePolicy,candidate,[{id:'a',samples:[fixture]}],{
        ...emptyLimits,maxLostCitations:-1,
    }),/非负整数/);
});

test('人工复核问题按同一对象合并互斥座位并保留两处原文', () => {
    const input = '希望靠窗。希望靠过道。';
    const analysis = interpret(input,basePolicy,context);
    const disposition = triage(analysis,context);
    assert.equal(disposition.phase,'clarify');
    assert.equal(disposition.questions.length,1);
    assert.equal(disposition.questions[0].code,'seat_side');
    assert.deepEqual(disposition.questions[0].decisions,['aisle/*/*','window/*/*']);
    assert.equal(disposition.questions[0].evidence.filter(item => item.text === '希望').length,2);
    const after = triage(analysis,context,['window/*/*']);
    assert.deepEqual(after.questions[0].decisions,['aisle/*/*']);
    assert.equal(triage(analysis,context,['window/*/*','aisle/*/*']).phase,'ready');
});

test('覆盖报告区别引述、未匹配短句和悬空修饰词', () => {
    const report = coverageReport(basePolicy,[
        {id:'a',text:'「不选静音席」。想要。谢谢。',context},
        {id:'b',text:'请不要静音席。',context},
        {id:'c',text:'想要靠窗。客服说想要静音席。',context},
    ]);
    assert.equal(report.messages[0].referenceOnly,1);
    assert.deepEqual(report.messages[0].gaps.map(item => [item.type,item.evidence.text]),[
        ['cue_without_topic','想要'],['unmatched_segment','谢谢'],
    ]);
    assert.equal(report.terms.find(item => item.word === '静音席')?.count,1);
    assert.deepEqual(report.terms.find(item => item.word === '想要'),{
        word:'想要',kind:'cue',count:2,cited:1,documents:2,
    });
    assert.equal(report.totalGaps,2);
});

test('汇总按留言去重并将文本异常与可补问分开', () => {
    const rows = [
        {id:'ready',text:'希望静音席'},
        {id:'empty',text:'谢谢您'},
        {id:'clarify',text:'希望靠窗。希望靠过道'},
        {id:'edit',text:'希望靠窗。更正一下。“需要补写'},
    ].map(item => ({id:item.id,disposition:triage(interpret(item.text,basePolicy,context),context)}));
    const result = summarizeTriage(rows);
    assert.deepEqual(result.totals,{ready:1,clarify:1,edit:1,empty:1});
    assert.deepEqual(result.reasons.map(item => [item.code,item.ids]),[
        ['replacement_unbound',['edit']],['seat_side',['clarify']],['unclosed_quote',['edit']],
    ]);
    assert.equal(rows[3].disposition.actionable,1);
});

function message(): AnnotatedMessage {
    return {
        id:'pair',text:fixture.text,context,
        ballots:[
            {author:'one',labels:[{...label,evidence:[{start:0,end:6,text:'请不要静音席'}]}]},
            {author:'two',labels:[{...label,evidence:[{start:3,end:6,text:'静音席'}]}]},
        ],
    };
}

test('两份独立标注对齐完整原文后才能形成语料', () => {
    const result = adjudicate(message());
    assert.equal(result.complete,true);
    assert.equal(result.agreed[0].evidence.start,3);
    assert.deepEqual(result.sample?.expected,[label]);
    assert.equal(scoreSamples(basePolicy,[result.sample!]).summary.evidenceMatches,1);
    const empty = message();
    empty.ballots.forEach(vote => { vote.labels = []; });
    assert.equal(adjudicate(empty).complete,true);
    assert.deepEqual(adjudicate(empty).sample?.expected,[]);
});

test('人工标注可以缺席、矛盾或用不同位置的原话支持同一意见', () => {
    const missing = message();
    missing.ballots[0].labels = [];
    assert.equal(adjudicate(missing).disagreements[0].kind,'missing_label');
    const disagree = message();
    disagree.ballots[1].labels[0].polarity = 'favor';
    assert.equal(adjudicate(disagree).disagreements[0].kind,'attitude');
    const disjoint = message();
    disjoint.ballots[0].labels[0].evidence = [{start:0,end:3,text:'请不要'}];
    const result = adjudicate(disjoint);
    assert.equal(result.sample,undefined);
    assert.equal(result.disagreements[0].kind,'disjoint_evidence');
    assert.equal(result.disagreements[0].sharedCharacters,false);
    const corrupt = message();
    corrupt.ballots[1].labels[0].evidence[0].end = 5;
    assert.deepEqual(adjudicate(corrupt).issues.map(issue => issue.code),['invalid_evidence']);
});
