import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { basePolicy } from '../src/language/policy.js';
import { interpret } from '../src/semantics/interpret.js';
import { listenDesk } from '../src/workbench/server.js';

type Role = 'agent' | 'auditor' | 'editor' | 'desk';

async function open(file: string) {
    const server = listenDesk(file);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return { server, url:'http://127.0.0.1:' + address.port };
}

async function close(server: Server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function desk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(),'rail-excerpt-'));
    const file = join(dir,'desk.json');
    let live = await open(file);
    let index = 0;
    t.after(async () => {
        await close(live.server);
        await rm(dir,{ force:true, recursive:true });
    });
    const call = async (path: string, body?: unknown, options: { role?: Role; actor?: string } = {}) => {
        const response = await fetch(live.url + path,{
            method:body === undefined ? 'GET' : 'POST',
            headers:{
                'content-type':'application/json',
                'idempotency-key':'excerpt-' + ++index,
                'x-desk-user':options.actor ?? 'tester',
                'x-desk-role':options.role ?? 'agent',
            },
            body:body === undefined ? undefined : JSON.stringify(body),
        });
        return { status:response.status, ...(await response.json()) };
    };
    call.restart = async () => {
        await close(live.server);
        live = await open(file);
    };
    return call;
}

const context = {
    travelers:[{ id:'liang', aliases:['阿梁'] },{ id:'tao', aliases:['小桃'] }],
    legs:[{ id:'out', aliases:['去程'] },{ id:'back', aliases:['返程'] }],
};

const joint = '阿梁说不要静音席，小桃返程也一样。';

function evidenceOf(text: string, words: string) {
    const start = text.indexOf(words);
    assert.notEqual(start,-1,words);
    return { start, end:start + words.length, text:words };
}

test('联合意向承接为可定位候选，悬空承接提示补写',() => {
    const analysis = interpret(joint,basePolicy,context);
    const carried = analysis.candidates.find(item => item.reason === 'echo');
    assert.ok(carried);
    assert.equal(carried.topic,'quiet');
    assert.equal(carried.polarity,'avoid');
    assert.deepEqual(carried.travelers,['tao']);
    assert.deepEqual(carried.legs,['back']);
    assert.ok(carried.findings.some(item => item.kind === 'echo' && item.evidence.text === '也一样'));
    assert.ok(carried.findings.some(item => item.kind === 'topic' && item.evidence.text === '静音席'));
    assert.ok(carried.findings.some(item => item.kind === 'cue' && item.evidence.text === '不要'));
    assert.deepEqual(analysis.decisions.map(item => item.key),
        ['quiet/liang/back','quiet/liang/out','quiet/tao/back']);
    assert.ok(analysis.decisions.every(item => item.status === 'usable'));
    const unbound = interpret('小桃也一样。',basePolicy,context);
    assert.deepEqual(unbound.decisions,[]);
    assert.equal(unbound.notices[0].code,'echo_unbound');
});

test('依赖被遮盖旅客的交接先复核，确认可用节选后按本地坐标交付',async t => {
    const call = await desk(t);
    await call('/cases',{ id:'joint-a', text:joint, context });
    const handoff = await call('/cases/joint-a/handoffs',{ id:'full', expected:1 });
    assert.equal(handoff.status,200);
    assert.equal(handoff.result.lines.length,3);
    await call('/cases/joint-a/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const blocked = await call('/cases/joint-a/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(blocked.code,'excerpt_held');
    const waiting = await call('/cases/joint-a/reviews');
    assert.deepEqual(waiting.result.excerpts.waiting.map((item: { key: string }) => item.key),['quiet/tao/back']);
    assert.equal(waiting.result.excerpts.waiting[0].reason,'shared_statement');

    // 只显示"也一样"不够，删掉否定词的剩余文字也不能当成依据
    for (const words of ['也一样','静音席','要静音席']) {
        const stripped = await call('/cases/joint-a/excerpt-reviews',{
            recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
            evidence:evidenceOf(joint,words), reason:'试图只用片段',
        });
        assert.equal(stripped.code,'excerpt_unsupported',words);
    }
    const named = await call('/cases/joint-a/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:evidenceOf(joint,'阿梁说不要静音席'), reason:'仍带第一位旅客',
    });
    assert.equal(named.code,'excerpt_exposed');
    const foreign = await call('/cases/joint-a/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:{ start:0, end:5, text:'希望靠窗坐' }, reason:'原文没有这句',
    });
    assert.equal(foreign.code,'review_basis');

    const confirmed = await call('/cases/joint-a/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:evidenceOf(joint,'不要静音席'), reason:'不带第一位姓名的原话可独立支持',
    });
    assert.equal(confirmed.status,200);
    const delivered = await call('/cases/joint-a/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(delivered.status,200);
    assert.equal(delivered.result.text,'不要静音席');
    assert.deepEqual(delivered.result.lines.map((item: { key: string }) => item.key),['quiet/tao/back']);
    assert.deepEqual(delivered.result.lines[0].evidence,[{ start:0, end:5, text:'不要静音席' }]);
    assert.equal(delivered.result.origins[0].original.start,joint.indexOf('不要静音席'));

    const view = await call('/cases/joint-a/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' });
    assert.equal(view.status,200);
    assert.equal(view.result.text,'不要静音席');
    for (const line of view.result.lines) {
        for (const span of line.evidence) {
            assert.equal(view.result.text.slice(span.start,span.end),span.text);
        }
    }
    assert.ok(!JSON.stringify(view.result).includes('阿梁'));
    assert.ok(!('origins' in view.result));

    const mismatch = await call('/cases/joint-a/excerpts/d1/ack',
        { digest:'0'.repeat(64) },{ role:'desk', actor:'desk-back' });
    assert.equal(mismatch.code,'ack_mismatch');
    assert.ok(!JSON.stringify(mismatch).includes('静音'));
    const ack = await call('/cases/joint-a/excerpts/d1/ack',
        { digest:view.result.digest },{ role:'desk', actor:'desk-back' });
    assert.equal(ack.status,200);
    assert.equal(ack.result.acknowledged,true);
    const listed = await call('/cases/joint-a/excerpts',undefined,{ role:'desk', actor:'desk-back' });
    assert.deepEqual(listed.result,[{ id:'d1', revision:1, acknowledged:true }]);

    await call.restart();
    const restored = await call('/cases/joint-a/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' });
    assert.equal(restored.result.text,'不要静音席');
    assert.equal(restored.result.digest,view.result.digest);
    const traceAfterRestart = await call('/cases/joint-a/distributions/d1',undefined,{ role:'auditor' });
    assert.equal(traceAfterRestart.result.ack.by,'desk-back');
});

test('能独立证明的安排照常交接，被遮盖的留复核',async t => {
    const call = await desk(t);
    const text = '小桃返程希望靠窗。阿梁说不要静音席，小桃返程也一样。';
    await call('/cases',{ id:'joint-b', text, context });
    await call('/cases/joint-b/handoffs',{ id:'full', expected:1 });
    await call('/cases/joint-b/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const delivered = await call('/cases/joint-b/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(delivered.status,200);
    assert.deepEqual(delivered.result.lines.map((item: { key: string }) => item.key),['window/tao/back']);
    assert.equal(delivered.result.text,'希望靠窗');
    assert.deepEqual(delivered.result.held,[{ key:'quiet/tao/back', kind:'primary', reason:'shared_statement' }]);
    const view = await call('/cases/joint-b/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' });
    assert.ok(!JSON.stringify(view.result).includes('阿梁'));
    assert.ok(!JSON.stringify(view.result).includes('quiet'));
});

test('备选条件被遮盖时挂起，删掉条件的节选不予确认',async t => {
    const call = await desk(t);
    const text = '小桃返程希望静音席。阿梁说如果没有，小桃返程希望静音席。';
    await call('/cases',{ id:'joint-c', text, context });
    const handoff = await call('/cases/joint-c/handoffs',{ id:'full', expected:1 });
    assert.equal(handoff.result.lines[0].conditional.length,1);
    await call('/cases/joint-c/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const delivered = await call('/cases/joint-c/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(delivered.status,200);
    assert.deepEqual(delivered.result.lines[0].conditional,[]);
    assert.deepEqual(delivered.result.held,
        [{ key:'quiet/tao/back#conditional', kind:'conditional', reason:'shared_statement' }]);

    const stripped = await call('/cases/joint-c/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back#conditional', action:'confirm', expected:1,
        evidence:evidenceOf(text,'小桃返程希望静音席'), reason:'漏掉了条件',
    });
    assert.equal(stripped.code,'excerpt_unsupported');
    const confirmed = await call('/cases/joint-c/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back#conditional', action:'confirm', expected:1,
        evidence:evidenceOf(text,'如果没有，小桃返程希望静音席'), reason:'条件与要求一起保留',
    });
    assert.equal(confirmed.status,200);
    const updated = await call('/cases/joint-c/distributions',{ id:'d2', recipient:'desk-back', expected:1 });
    assert.equal(updated.result.lines[0].conditional.length,1);
    const view = await call('/cases/joint-c/excerpts/d2',undefined,{ role:'desk', actor:'desk-back' });
    const conditional = view.result.lines[0].conditional[0].evidence
        .map((span: { start: number; end: number; text: string }) => view.result.text.slice(span.start,span.end));
    assert.deepEqual(conditional,['如果没有，小桃返程希望静音席']);
});

test('授权范围变化后旧交付仅供内部追查，新访问据新授权处理',async t => {
    const call = await desk(t);
    await call('/cases',{ id:'joint-d', text:joint, context });
    await call('/cases/joint-d/handoffs',{ id:'full', expected:1 });
    await call('/cases/joint-d/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    await call('/cases/joint-d/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:evidenceOf(joint,'不要静音席'), reason:'确认可用节选',
    });
    await call('/cases/joint-d/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal((await call('/cases/joint-d/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' })).status,200);

    const widened = await call('/cases/joint-d/grants',{ recipient:'desk-back', travelers:['tao','liang'], legs:['back'] });
    assert.equal(widened.result.version,2);
    const unchanged = await call('/cases/joint-d/grants',{ recipient:'desk-back', travelers:['liang','tao'], legs:['back'] });
    assert.equal(unchanged.result.version,2);
    for (const path of ['/cases/joint-d/excerpts/d1','/cases/joint-d/excerpts']) {
        const stale = await call(path,undefined,{ role:'desk', actor:'desk-back' });
        assert.ok(stale.code === 'excerpt_missing' || stale.result?.length === 0,path);
    }
    const staleAck = await call('/cases/joint-d/excerpts/d1/ack',
        { digest:'0'.repeat(64) },{ role:'desk', actor:'desk-back' });
    assert.equal(staleAck.code,'excerpt_missing');
    const trace = await call('/cases/joint-d/distributions/d1',undefined,{ role:'auditor' });
    assert.equal(trace.status,200);
    assert.equal(trace.result.grantVersion,1);
    assert.ok(trace.result.origins.length > 0);

    const redelivered = await call('/cases/joint-d/distributions',{ id:'d2', recipient:'desk-back', expected:1 });
    assert.equal(redelivered.result.grantVersion,2);
    const view = await call('/cases/joint-d/excerpts/d2',undefined,{ role:'desk', actor:'desk-back' });
    assert.equal(view.status,200);
    assert.equal(view.result.text,'不要静音席');
    const narrowed = await call('/cases/joint-d/grants',{ recipient:'desk-back', travelers:['liang'], legs:['back'] });
    assert.equal(narrowed.result.version,3);
    assert.equal((await call('/cases/joint-d/excerpts/d2',undefined,{ role:'desk', actor:'desk-back' })).code,'excerpt_missing');
});

test('同一交接按对象分发不同节选，订座角色进不了内部入口',async t => {
    const call = await desk(t);
    await call('/cases',{ id:'joint-e', text:joint, context });
    await call('/cases/joint-e/handoffs',{ id:'full', expected:1 });
    await call('/cases/joint-e/grants',{ recipient:'desk-liang', travelers:['liang'], legs:['out','back'] });
    await call('/cases/joint-e/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const own = await call('/cases/joint-e/distributions',{ id:'dl', recipient:'desk-liang', expected:1 });
    assert.equal(own.status,200);
    assert.deepEqual(own.result.lines.map((item: { key: string }) => item.key),['quiet/liang/back','quiet/liang/out']);
    const view = await call('/cases/joint-e/excerpts/dl',undefined,{ role:'desk', actor:'desk-liang' });
    assert.equal(view.result.text,'不要静音席');
    assert.ok(!JSON.stringify(view.result).includes('小桃'));
    assert.ok(!JSON.stringify(view.result).includes('返程'));

    const other = await call('/cases/joint-e/excerpts/dl',undefined,{ role:'desk', actor:'desk-back' });
    assert.equal(other.code,'excerpt_missing');
    for (const [path,body] of [
        ['/cases/joint-e',undefined],
        ['/cases/joint-e/reviews',undefined],
        ['/cases/joint-e/distributions',undefined],
        ['/audit',undefined],
        ['/cases/joint-e/grants',{ recipient:'x', travelers:['tao'], legs:['back'] }],
    ] as const) {
        const denied = await call(path,body,{ role:'desk', actor:'desk-liang' });
        assert.equal(denied.status,403,path);
    }
    const agentDenied = await call('/cases/joint-e/excerpts/dl',undefined,{ role:'agent' });
    assert.equal(agentDenied.status,403);
    const unknown = await call('/cases/joint-e/grants',{ recipient:'desk-x', travelers:['tao','nobody'], legs:['back'] });
    assert.equal(unknown.code,'grant_scope');
});

test('联系方式触发遮盖复核，内部留痕可核对人工决定',async t => {
    const call = await desk(t);
    const text = '小桃返程不要静音席联系13800001111。';
    await call('/cases',{ id:'joint-f', text, context });
    await call('/cases/joint-f/handoffs',{ id:'full', expected:1 });
    await call('/cases/joint-f/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const blocked = await call('/cases/joint-f/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(blocked.code,'excerpt_held');
    const waiting = await call('/cases/joint-f/reviews');
    assert.equal(waiting.result.excerpts.waiting[0].reason,'possible_contact');
    await call('/cases/joint-f/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:evidenceOf(text,'不要静音席'), reason:'去掉联系方式',
    });
    const delivered = await call('/cases/joint-f/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(delivered.result.text,'不要静音席');
    const view = await call('/cases/joint-f/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' });
    assert.ok(!JSON.stringify(view.result).includes('13800001111'));
    const internal = await call('/cases/joint-f/distributions/d1',undefined,{ role:'auditor' });
    const origin = internal.result.origins[0];
    assert.equal(text.slice(origin.original.start,origin.original.end),'不要静音席');
    const completed = await call('/cases/joint-f/reviews');
    assert.equal(completed.result.excerpts.completed[0].reason,'去掉联系方式');
    assert.equal(completed.result.excerpts.waiting.length,0);
});

test('人工确认选中的长句带出他人时，分发截留并改经节选确认',async t => {
    const call = await desk(t);
    const text = '阿梁说不要静音席，小桃返程也一样。小桃返程希望静音席。';
    const opened = await call('/cases',{ id:'joint-h', text, context });
    const carried = opened.result.revisions[0].analysis.candidates
        .find((item: { reason?: string }) => item.reason === 'echo');
    const triage = await call('/cases/joint-h/triage');
    assert.equal(triage.result.questions[0].code,'conflicting_attitude');
    const confirmed = await call('/cases/joint-h/reviews',{
        key:'quiet/tao/back', action:'confirm', expected:1, polarity:'avoid',
        candidate:carried.id, evidence:evidenceOf(text,'阿梁说不要静音席'),
        reason:'整句引用确认了承接的要求',
    });
    assert.equal(confirmed.status,200);
    await call('/cases/joint-h/handoffs',{ id:'full', expected:1 });
    await call('/cases/joint-h/grants',{ recipient:'desk-back', travelers:['tao'], legs:['back'] });
    const blocked = await call('/cases/joint-h/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(blocked.code,'excerpt_held');
    await call('/cases/joint-h/excerpt-reviews',{
        recipient:'desk-back', key:'quiet/tao/back', action:'confirm', expected:1,
        evidence:evidenceOf(text,'不要静音席'), reason:'截去第一位旅客姓名',
    });
    const delivered = await call('/cases/joint-h/distributions',{ id:'d1', recipient:'desk-back', expected:1 });
    assert.equal(delivered.result.text,'不要静音席');
    const view = await call('/cases/joint-h/excerpts/d1',undefined,{ role:'desk', actor:'desk-back' });
    assert.ok(!JSON.stringify(view.result).includes('阿梁'));
    assert.equal(view.result.lines[0].reviewed,true);
});

test('悬空承接和未授权范围都不能交接或分发',async t => {
    const call = await desk(t);
    await call('/cases',{ id:'joint-g', text:'小桃也一样。', context });
    const triage = await call('/cases/joint-g/triage');
    assert.equal(triage.result.phase,'edit');
    assert.equal(triage.result.structural[0].code,'echo_unbound');
    const handoff = await call('/cases/joint-g/handoffs',{ id:'full', expected:1 });
    assert.equal(handoff.code,'unresolved_text');
    await call('/cases/joint-g/revisions',{ expected:1, text:'小桃返程不要静音席。', context });
    await call('/cases/joint-g/handoffs',{ id:'full', expected:2 });
    const noGrant = await call('/cases/joint-g/distributions',{ id:'d1', recipient:'desk-back', expected:2 });
    assert.equal(noGrant.code,'grant_missing');
    await call('/cases/joint-g/grants',{ recipient:'desk-back', travelers:['tao'], legs:['out'] });
    const empty = await call('/cases/joint-g/distributions',{ id:'d1', recipient:'desk-back', expected:2 });
    assert.equal(empty.code,'nothing_in_scope');
    const noHandoff = await call('/cases/joint-g/revisions',{ expected:2, text:'小桃返程希望靠窗。', context });
    assert.equal(noHandoff.status,200);
    const stale = await call('/cases/joint-g/distributions',{ id:'d2', recipient:'desk-back', expected:3 });
    assert.equal(stale.code,'handoff_missing');
});
