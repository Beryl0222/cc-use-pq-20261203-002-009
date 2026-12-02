import assert from 'node:assert/strict';
import test from 'node:test';
import { normalize, source, validateEvidence, literal } from '../src/language/normalization.js';
import { split, quoted } from '../src/language/clauses.js';
import { compile } from '../src/language/lexicon.js';
import { basePolicy, validatePolicy } from '../src/language/policy.js';
import { interpret } from '../src/semantics/interpret.js';

const empty = {travelers:[],legs:[]};
const context = {
    travelers:[{id:'a',aliases:['甲','Ａ同学']},{id:'b',aliases:['乙']}],
    legs:[{id:'out',aliases:['去程']},{id:'back',aliases:['返程']}],
};

test('兼容字形、不可见分隔符和 emoji 保留原文区间', () => {
    const input = '👩‍🦰　Ａ同学去程请不\u200B要静音车厢！';
    const doc = normalize(input);
    assert.equal(doc.text,'👩‍🦰 a同学去程请不要静音车厢!');
    const phrase = doc.text.indexOf('请不要');
    const basis = source(doc,{start:phrase,end:phrase + 3});
    assert.equal(basis.text,'请不\u200B要');
    assert.equal(basis.start,input.indexOf('请'));
    assert.equal(input.slice(basis.start,basis.end),basis.text);
    const decision = interpret(input,basePolicy,context).decisions[0];
    assert.equal(decision.key,'quiet/a/out');
    assert.equal(decision.primary?.polarity,'avoid');
    assert.ok(decision.primary?.findings.every(item => validateEvidence(input,item.evidence)));
});

test('合字展开和组合字符对齐到完整原文', () => {
    const text = '①ﬃ A\u0308  Ｗ\r\n下';
    const result = normalize(text);
    assert.equal(result.text,'1ffi ä w\n下');
    assert.equal(source(result,{start:2,end:4}).text,'ﬃ');
    assert.equal(source(result,{start:5,end:6}).text,'A\u0308');
    assert.equal(source(result,{start:6,end:7}).text,'  ');
    assert.equal(source(result,{start:8,end:9}).text,'\r\n');
    assert.throws(() => source(result,{start:-1,end:4}),/原文区间/);
    assert.throws(() => source(result,{start:2,end:2}),/原文区间/);
    assert.equal(validateEvidence(text,{start:1,end:4,text:'ﬁ'}),false);
    assert.equal(literal('　ＡＢ\t'),'ab');
});

test('最长匹配采用完整的静音词和对应偏好', () => {
    const input = '甲去程请不要静音车厢';
    const scanned = compile(basePolicy,context).scan(normalize(input).text);
    assert.equal(scanned.length,4);
    const last = scanned.at(-1);
    assert.equal(last?.kind,'topic');
    assert.equal(input.slice(last?.start,last?.end),'静音车厢');
    const cue = scanned.find(item => item.kind === 'cue');
    assert.equal(input.slice(cue?.start,cue?.end),'请不要');
    assert.equal(interpret(input,basePolicy,context).decisions[0].primary?.strength,'strong');
});

test('相同规范化用语不能挂到两个席位概念', () => {
    const value = structuredClone(basePolicy);
    value.topics.push({word:'靠\u200B窗',topic:'aisle'});
    assert.throws(() => validatePolicy(value),/规范化后语义用语重合/);
    assert.throws(() => validatePolicy({...basePolicy,distance:3}),/匹配距离/);
    assert.throws(() => validatePolicy({...basePolicy,topics:[]}),/数量/);
    assert.equal(validatePolicy(basePolicy).version,basePolicy.version);
});

test('引述内标点不触发分句，问句仍须复核', () => {
    const original = '页面写着「请不要静音席。『可以』」，甲去程靠窗好吗？';
    const input = normalize(original).text;
    const clauses = split(input,compile(basePolicy,context).scan(input));
    assert.equal(clauses.length,2);
    assert.equal(clauses[0].block,clauses[1].block);
    const first = clauses[0].tokens.find(value => value.kind === 'topic')!;
    assert.equal(quoted(clauses[0],first),true);
    assert.equal(clauses[1].questioned,true);
    const decisions = interpret(original,basePolicy,context);
    assert.equal(decisions.candidates[0].source,'context');
    assert.equal(decisions.decisions.length,1);
    assert.equal(decisions.decisions[0].key,'window/a/out');
    assert.equal(decisions.decisions[0].status,'review');
});

test('强态度覆盖同一意向的弱表述但保留来源', () => {
    const input = '甲去程希望静音席，甲去程必须要静音席';
    const analysis = interpret(input,basePolicy,context);
    assert.equal(analysis.candidates.length,2);
    const next = analysis.decisions[0];
    assert.equal(next.key,'quiet/a/out');
    assert.equal(next.status,'usable');
    assert.equal(next.primary?.strength,'strong');
    assert.equal(next.alternatives[0].strength,'request');
    assert.equal(next.primary?.findings.find(item => item.kind === 'cue')?.evidence.text,'必须要');
});

test('语义重复相反时保留两份候选，明确改口时仅当前项生效', () => {
    const first = interpret('甲返程希望静音席，甲返程不要静音席',basePolicy,context);
    const disputed = first.decisions[0];
    assert.equal(disputed.reason,'contradiction');
    assert.deepEqual(disputed.alternatives.map(item => item.polarity),['favor','avoid']);
    const update = interpret('甲返程希望静音席，改成不要静音席',basePolicy,context);
    assert.equal(update.decisions[0].status,'usable');
    assert.equal(update.decisions[0].primary?.polarity,'avoid');
    assert.ok(update.decisions[0].primary?.findings.some(item => item.kind === 'countermand'));
    assert.equal(update.candidates.length,2);
});

test('行程和同行者别名保留软句继承，句号结束后不沿用', () => {
    const first = interpret('甲和乙返程希望靠窗，希望静音席',basePolicy,context);
    assert.deepEqual(first.decisions.map(item => item.key),[
        'quiet/a/back','quiet/b/back','window/a/back','window/b/back',
    ]);
    assert.ok(first.candidates[1].findings.some(item => item.kind === 'leg' && item.evidence.text === '返程'));
    const second = interpret('甲返程希望靠窗。希望静音席',basePolicy,context);
    assert.equal(second.decisions.filter(item => item.topic === 'quiet').length,4);
    assert.deepEqual(second.decisions.filter(item => item.topic === 'window').map(item => item.key),['window/a/back']);
});

test('普通车厢的隐含意向可以翻转，双层否定保留歧义', () => {
    for (const [input,expected] of [
        ['普通车厢','avoid'],
        ['想要普通车厢','avoid'],
        ['不选普通车厢','favor'],
        ['静音席无所谓','neutral'],
    ] as const) {
        const result = interpret(input,basePolicy,empty);
        assert.equal(result.decisions[0].primary?.polarity,expected,input);
        assert.equal(result.decisions[0].key,'quiet/*/*',input);
    }
    const nested = interpret('我不是不要静音席',basePolicy,empty);
    assert.equal(nested.candidates[0].reason,'nested_negation');
    assert.equal(nested.decisions[0].status,'review');
    assert.equal(nested.candidates[0].findings.filter(item => item.kind === 'cue').length,2);
});

test('同主题备选保持原条件出处且不覆盖首选', () => {
    const input = '甲去程希望靠窗，实在没有，靠窗也行';
    const result = interpret(input,basePolicy,context);
    const decision = result.decisions[0];
    assert.equal(decision.key,'window/a/out');
    assert.equal(decision.primary?.tier,'primary');
    assert.equal(decision.fallback.length,1);
    assert.equal(decision.fallback[0].strength,'flexible');
    const original = decision.fallback[0].findings.find(f => f.kind === 'condition')?.evidence;
    assert.equal(original?.text,'实在没有');
    assert.ok(original && validateEvidence(input,original));
});

test('引用、悬空修正和备选均提供可定位的提示', () => {
    const quote = interpret('“请不要静音席',basePolicy,empty);
    assert.equal(quote.decisions.length,0);
    assert.deepEqual(quote.notices.map(item => item.code),['unclosed_quote','no_direct_preference']);
    assert.equal(quote.notices[0].evidence?.text,'“请不要静音席');
    const replacement = interpret('希望靠窗，更正一下',basePolicy,empty);
    assert.equal(replacement.notices[0].code,'replacement_unbound');
    assert.equal(replacement.notices[0].evidence?.text,'更正一下');
    const condition = interpret('希望靠窗，实在没有',basePolicy,empty);
    assert.equal(condition.notices[0].code,'condition_unbound');
    assert.equal(condition.notices[0].evidence?.text,'实在没有');
});

test('同对象的互斥座位集中复核，其他旅客仍正常', () => {
    const analysis = interpret('甲去程希望靠窗。甲去程希望靠过道。乙去程必须要靠窗',basePolicy,context);
    assert.deepEqual(analysis.decisions.map(item => [item.key,item.status]),[
        ['aisle/a/out','review'],['window/a/out','review'],['window/b/out','usable'],
    ]);
    assert.ok(analysis.decisions.slice(0,2).every(item => item.reason === 'exclusive_seat' && item.alternatives.length === 1));
    assert.equal(analysis.decisions[2].primary?.strength,'strong');
});
