import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { basePolicy } from '../src/language/policy.js';
import { listenDesk } from '../src/workbench/server.js';

type Role = 'agent' | 'auditor' | 'editor';

async function open(file: string) {
    const server = listenDesk(file);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return {server,url:'http://127.0.0.1:' + address.port};
}

async function close(server: Server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function desk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(),'rail-tests-'));
    const file = join(dir,'desk.json');
    let live = await open(file);
    let index = 0;
    t.after(async () => {
        await close(live.server);
        await rm(dir,{force:true,recursive:true});
    });
    return {
        file,
        async restart() {
            await close(live.server);
            live = await open(file);
        },
        async call(path: string, body?: unknown, options: {role?: Role; key?: string; actor?: string} = {}) {
            const response = await fetch(live.url + path,{
                method:body === undefined ? 'GET' : 'POST',
                headers:{
                    'content-type':'application/json',
                    'idempotency-key':options.key ?? ('test-' + ++index),
                    'x-desk-user':options.actor ?? 'tester',
                    'x-desk-role':options.role ?? 'agent',
                },
                body:body === undefined ? undefined : JSON.stringify(body),
            });
            return {status:response.status, ...(await response.json())};
        },
        async raw(path: string,options?: RequestInit) {
            const response = await fetch(live.url + path,options);
            return {status:response.status,...(await response.json())};
        },
    };
}

const context = {
    travelers:[{id:'adult',aliases:['大人']},{id:'child',aliases:['孩子']}],
    legs:[{id:'first',aliases:['去程']},{id:'second',aliases:['返程']}],
};

test('澄清请求、复核和交接如实传递候选与原文',async t => {
    const app = await desk(t);
    const text = '孩子去程希望靠窗。孩子去程希望靠过道。大人返程请不要静音席。';
    const opened = await app.call('/cases',{id:'desk-a',text,context});
    assert.equal(opened.status,200);
    const candidates = opened.result.revisions[0].analysis.candidates;
    const conflict = await app.call('/cases/desk-a/handoffs',{id:'first',expected:1});
    assert.equal(conflict.code,'review_pending');
    const list = await app.call('/cases/desk-a/triage');
    assert.equal(list.result.questions.length,1);
    assert.equal(list.result.questions[0].code,'seat_side');
    const selected = candidates.find((item: {topic:string}) => item.topic === 'window');
    const wrong = await app.call('/cases/desk-a/reviews',{
        key:'window/child/first',action:'confirm',expected:1,polarity:'favor',
        evidence:{text:'静音席',start:text.indexOf('静音席'),end:text.indexOf('静音席') + 3},
        candidate:selected.id,reason:'另一个旅客的要求',
    });
    assert.equal(wrong.code,'unrelated_evidence');
    const accepted = await app.call('/cases/desk-a/reviews',{
        key:'window/child/first',action:'confirm',expected:1,polarity:'favor',
        evidence:selected.clause,candidate:selected.id,reason:'旅客确认以靠窗为准',
    });
    assert.equal(accepted.status,200);
    assert.deepEqual((await app.call('/cases/desk-a/triage')).result.questions[0].decisions,['aisle/child/first']);
    const dismissed = await app.call('/cases/desk-a/reviews',{
        key:'aisle/child/first',action:'dismiss',expected:1,reason:'其他位置可不考虑',
    });
    assert.equal(dismissed.status,200);
    const handoff = await app.call('/cases/desk-a/handoffs',{id:'first',expected:1});
    assert.equal(handoff.status,200);
    assert.equal(handoff.result.nonBinding,true);
    assert.deepEqual(handoff.result.dismissed,['aisle/child/first']);
    assert.deepEqual(handoff.result.lines.map((item: {topic:string; review:boolean; reviewed:boolean; traveler:string}) =>
        [item.topic,item.traveler,item.reviewed]),[['quiet','adult',false],['window','child',true]]);
    assert.equal(handoff.result.lines[1].evidence[0].text,selected.clause.text);
    const history = await app.call('/cases/desk-a/handoffs/first');
    assert.deepEqual(history.result,handoff.result);
});

test('原子提交与重启恢复保留幂等回执及审核窗口',async t => {
    const app = await desk(t);
    const initial = {id:'restart',text:'请不要静音席',context};
    const first = await app.call('/cases',initial,{key:'opened-key'});
    assert.equal(first.revision,1);
    const delivery = await app.call('/cases/restart/handoffs',{id:'old',expected:1},{key:'original-handoff'});
    assert.equal(delivery.revision,2);
    const second = await app.call('/cases/restart/revisions',{text:'希望静音席',expected:1});
    assert.equal(second.revision,3);
    assert.equal(second.result.number,2);
    const stale = await app.call('/cases/restart/revisions',{text:'希望靠窗',expected:1});
    assert.equal(stale.code,'revision_changed');
    assert.equal((await app.raw('/health')).revision,3);
    await app.restart();
    const replay = await app.call('/cases',initial,{key:'opened-key'});
    assert.equal(replay.replayed,true);
    assert.equal(replay.revision,1);
    assert.deepEqual(replay.result,first.result);
    const conflict = await app.call('/cases',{...initial,text:'不同原文'},{key:'opened-key'});
    assert.equal(conflict.code,'request_changed');
    const old = await app.call('/cases/restart/handoffs',{id:'old',expected:1},{key:'original-handoff'});
    assert.deepEqual(old.result,delivery.result);
    assert.equal(old.replayed,true);
    const latest = await app.call('/cases/restart');
    assert.deepEqual(latest.result.revisions.map((item:{text:string}) => item.text),[initial.text,'希望静音席']);
    const audit = await app.call('/audit?limit=2&subject=restart',undefined,{role:'auditor'});
    assert.deepEqual(audit.result.entries.map((row:{operation:string}) => row.operation),['open_case','handoff_preference']);
    assert.equal(audit.result.next,2);
    assert.equal(audit.result.total,3);
    const next = await app.call('/audit?after=2&subject=restart',undefined,{role:'auditor'});
    assert.equal(next.result.entries[0].operation,'revise_case');
    assert.equal(next.result.next,null);
});

test('策略切换保留历史判读且并发切换只成功一次',async t => {
    const app = await desk(t);
    await app.call('/cases',{id:'old',text:'想要绿皮车厢'});
    const special = {...basePolicy,version:'rail-extra',topics:[...basePolicy.topics,{
        word:'绿皮车厢',topic:'quiet',implied:'avoid',
    }]};
    const stored = await app.call('/policies',special,{role:'editor'});
    assert.equal(stored.status,200);
    const candidate = await app.call('/cases/old/policy-impact?version=rail-extra');
    assert.equal(candidate.result.changed[0].kind,'added');
    const denied = await app.call('/policies/rail-extra/activate',{expected:'rail-1'});
    assert.equal(denied.status,403);
    const results = await Promise.all([
        app.call('/policies/rail-extra/activate',{expected:'rail-1'},{role:'editor'}),
        app.call('/policies/rail-extra/activate',{expected:'rail-1'},{role:'editor'}),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(),[200,409]);
    const next = await app.call('/cases',{id:'new',text:'想要绿皮车厢'});
    assert.equal(next.result.revisions[0].analysis.policyVersion,'rail-extra');
    assert.equal(next.result.revisions[0].analysis.decisions[0].primary.polarity,'avoid');
    const saved = await app.call('/cases/old');
    assert.equal(saved.result.revisions[0].analysis.policyVersion,'rail-1');
    assert.deepEqual(saved.result.revisions[0].analysis.decisions,[]);
});

test('批量预览和质量分析是同一份原文的只读工作',async t => {
    const app = await desk(t);
    const text = '希望靠窗。希望靠过道。';
    const second = '不要静音席';
    const messages = [{id:'uncertain',text},{id:'ready',text:second},{id:'simple',text:'您好'}];
    const inbox = await app.call('/intake/preview',{messages});
    assert.equal(inbox.status,200);
    assert.deepEqual(inbox.result.summary.totals,{ready:1,clarify:1,edit:0,empty:1});
    assert.equal(inbox.result.items[0].disposition.questions[0].code,'seat_side');
    const duplicate = await app.call('/intake/preview',{messages:[messages[0],messages[0]]});
    assert.equal(duplicate.code,'message_duplicate');
    const coverage = await app.call('/quality/coverage',{messages},{role:'auditor'});
    assert.equal(coverage.result.totalGaps,1);
    assert.equal(coverage.result.messages[2].gaps[0].evidence.text,'您好');
    const basis = {start:2,end:5,text:'静音席'};
    const label = {topic:'quiet',traveler:'*',leg:'*',polarity:'avoid',evidence:[basis]};
    const reconciled = await app.call('/quality/annotations',{documents:[{
        id:'ready',text:second,ballots:[{author:'a',labels:[label]},{author:'b',labels:[label]}],
    }]},{role:'auditor'});
    assert.deepEqual(reconciled.result.ready,['ready']);
    const sample = reconciled.result.results[0].sample;
    const score = await app.call('/quality/score',{samples:[sample]},{role:'auditor'});
    assert.equal(score.result.summary.evidenceMatches,1);
    assert.equal((await app.raw('/health')).revision,0);
    assert.equal((await app.call('/cases/ready')).code,'case_missing');
});

test('结构不完整的文字拒绝交接，修订后可以恢复',async t => {
    const app = await desk(t);
    const opened = await app.call('/cases',{id:'amend',text:'希望靠窗，实在没有'});
    assert.equal(opened.status,200);
    const first = await app.call('/cases/amend/handoffs',{id:'amend-out',expected:1},{key:'amend-out'});
    assert.equal(first.code,'unresolved_text');
    const update = await app.call('/cases/amend/revisions',{expected:1,text:'希望靠窗，实在没有，靠窗也行'});
    assert.equal(update.result.number,2);
    const second = await app.call('/cases/amend/handoffs',{id:'amend-out',expected:2},{key:'amend-out'});
    assert.equal(second.status,200);
    assert.equal(second.result.lines[0].conditional[0].evidence[0].text,'实在没有');
    assert.equal(second.result.lines[0].strength,'request');
});

test('不合法请求不污染版本，文件校验失败时拒绝加载',async t => {
    const app = await desk(t);
    assert.equal((await app.raw('/cases')).status,401);
    const header = {'x-desk-user':'agent','x-desk-role':'agent'};
    assert.equal((await app.raw('/analyze',{
        method:'POST',body:'{}',headers:header,
    })).code,'json_required');
    assert.equal((await app.raw('/analyze',{
        method:'POST',body:'{...',headers:{...header,'content-type':'application/json'},
    })).code,'json_invalid');
    assert.equal((await app.raw('/analyze',{
        method:'POST',body:'{}',headers:{...header,origin:'http://example.test','content-type':'application/json'},
    })).code,'cross_origin');
    const bad = await app.call('/cases',{id:'constructor',text:'需要靠窗'});
    assert.equal(bad.code,'id');
    assert.equal((await app.raw('/health')).revision,0);
    await app.call('/cases',{id:'good',text:'需要靠窗'});
    const saved = await readFile(app.file,'utf8');
    await writeFile(app.file,saved.replace('需要靠窗','要坐过道'));
    assert.throws(() => listenDesk(app.file),/校验/);
    await writeFile(app.file,saved);
    await app.restart();
    assert.equal((await app.call('/cases/good')).result.revisions[0].text,'需要靠窗');
});
