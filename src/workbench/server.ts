import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { absent, Problem } from '../types.js';
import { hash, Repository, stable, type State } from './state.js';
import { routes } from './routes.js';
import * as field from './fields.js';

const maximum = 384 * 1024;

async function body(request: IncomingMessage) {
    if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) {
        request.resume();
        throw new Problem(415,'json_required','该操作要求 JSON 请求');
    }
    if (Number(request.headers['content-length']) > maximum) {
        request.resume();
        throw new Problem(413,'body_size','请求过大');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const data of request) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        total += bytes.length;
        if (total <= maximum) {
            chunks.push(bytes);
        }
    }
    if (total > maximum) {
        throw new Problem(413,'body_size','请求过大');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    } catch {
        throw new Problem(400,'json_invalid','请求必须是可读取的 UTF-8 JSON');
    }
    return field.record(parsed);
}

function routeIds(match: RegExpMatchArray): string[] {
    try {
        return match.slice(1).map(item => field.id(decodeURIComponent(item),'路径编号'));
    } catch (error) {
        if (error instanceof URIError) {
            throw new Problem(400,'path_encoding','请求路径编码无效');
        }
        throw error;
    }
}

function send(response: ServerResponse,status: number,payload: unknown) {
    const data = JSON.stringify(payload);
    response.writeHead(status,{
        'content-type':'application/json; charset=utf-8',
        'content-length':Buffer.byteLength(data),
        'cache-control':'no-store',
    });
    response.end(data);
}

export function listenDesk(file: string,onError?: (err: unknown) => void) {
    const repository = new Repository(file);
    return createServer({requestTimeout:15_000,headersTimeout:10_000},async (request,response) => {
        try {
            const url = new URL(request.url ?? '/','http://127.0.0.1');
            const method = request.method;
            if (method === 'GET' && ['/','/health','/healthz'].includes(url.pathname)) {
                send(response,200,repository.read((state,revision) => ({ ok:true,policy:state.livePolicy,revision })));
                return;
            }
            if (method !== 'GET' && method !== 'POST') {
                throw new Problem(405,'method','该工作台仅支持 GET 与 POST');
            }
            if (request.headers.origin) {
                throw new Problem(403,'cross_origin','业务请求须直接来自本机可信客户端');
            }
            if (!request.headers['x-desk-user'] || !request.headers['x-desk-role']) {
                throw new Problem(401,'actor','须提供员工编号和角色');
            }
            const actor = field.actor(request.headers);
            for (const route of routes) {
                const match = method === route.method && url.pathname.match(route.pattern);
                if (!match) {
                    continue;
                }
                if (actor.role === 'desk' && !route.recipient) {
                    throw new Problem(403,'role','当前角色无此操作权限');
                }
                const ids = routeIds(match);
                const data = method === 'POST' ? await body(request) : {};
                const execute = (state: State) =>
                    route.execute({ state,actor,ids,params:url.searchParams,data,repository });
                if (method === 'GET' || route.readOnly) {
                    send(response,200,repository.read((state,revision) => ({ result:execute(state),revision })));
                } else {
                    const clientKey = field.id(request.headers['idempotency-key'],'请求编号');
                    const digest = hash(stable({ route:route.name,ids,data }));
                    send(response,200,repository.write({
                        actor,clientKey,digest,operation:route.name,
                        subject:ids[0] ?? field.optional(data.id ?? data.version,v => field.id(v,'业务编号')) ?? 'desk',
                    },execute));
                }
                return;
            }
            absent('route','找不到该业务入口');
        } catch (error) {
            if (!response.destroyed && !response.headersSent) {
                if (error instanceof Problem) {
                    send(response,error.status,{code:error.code,message:error.message});
                } else {
                    onError?.(error);
                    send(response,500,{code:'internal',message:'办理失败，可保留原请求编号重试'});
                }
            }
        }
    });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const port = field.int(Number(process.env.PORT ?? 3000),'端口',1,65535);
    listenDesk(process.env.DESK_FILE ?? 'var/desk.json',error => console.error(error))
        .listen(port,'127.0.0.1',() => console.log('席位语义工作台已在本机启动，端口 ' + port));
}
