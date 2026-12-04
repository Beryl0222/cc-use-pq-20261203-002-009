import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { basePolicy, validatePolicy, type Policy } from '../language/policy.js';
import type { DeskCase } from './cases.js';
import { compareStrings, conflict } from '../types.js';

export interface State {
    livePolicy: string;
    policies: Record<string, Policy>;
    cases: Record<string, DeskCase>;
}

export interface Actor {
    role: 'agent' | 'editor' | 'auditor' | 'desk';
    id: string;
}

interface Entry {
    revision: number;
    key: string;
    digest: string;
    actor: Actor;
    operation: string;
    subject: string;
    result: unknown;
}

interface Data {
    schema: number;
    state: State;
    entries: Entry[];
}

export function stable(value: unknown): string {
    return JSON.stringify(value, (_key, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return item;
        }
        return Object.fromEntries(Object.entries(item).sort(([a],[b]) => compareStrings(a,b)));
    });
}

export function hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function blank(): Data {
    const policy = validatePolicy(basePolicy);
    return { schema: 1, state: { livePolicy: policy.version, policies: { [policy.version]: policy }, cases: {} }, entries: [] };
}

function load(file: string): Data {
    let input: string;
    try {
        input = readFileSync(file,'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return blank();
        }
        throw err;
    }
    const offset = input.indexOf('\n');
    const json = input.slice(offset + 1);
    if (offset !== 64 || input.slice(0,offset) !== hash(json)) {
        throw new Error('工单文件的完整性校验失败');
    }
    const document: Data = JSON.parse(json);
    if (document.schema !== 1 || !document.state || !Array.isArray(document.entries)
        || document.entries.some((item,index) => item.revision !== index + 1)) {
        throw new Error('工单文件格式不受支持');
    }
    return document;
}

interface Command {
    actor: Actor;
    clientKey: string;
    operation: string;
    digest: string;
    subject: string;
}

export class Repository {
    private data: Data;

    constructor(private readonly file: string) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        this.data = load(file);
    }

    read<T>(select: (state: State, revision: number) => T): T {
        return select(structuredClone(this.data.state),this.data.entries.length);
    }

    write<T>(command: Command, turn: (state: State) => T) {
        const key = [command.actor.role,command.actor.id,command.clientKey].join('/');
        const existing = this.data.entries.find(e => e.key === key);
        if (existing) {
            if (existing.digest !== command.digest) {
                conflict('request_changed','原请求编号已经对应不同的办理内容');
            }
            return { result: existing.result, revision: existing.revision, replayed: true };
        }
        const next: Data = structuredClone(this.data);
        const result = turn(next.state);
        const row: Entry = {
            key,revision:next.entries.length + 1,digest:command.digest,actor:command.actor,
            operation:command.operation,subject:command.subject,result:structuredClone(result),
        };
        next.entries.push(row);
        this.save(next);
        this.data = next;
        return { result, revision: row.revision, replayed: false };
    }

    audit(after: number, limit: number, subject?: string) {
        const selected = this.data.entries.filter(e => e.revision > after && (!subject || e.subject === subject))
            .slice(0,limit + 1);
        const page = selected.slice(0,limit).map(({revision,actor,operation,subject}) => ({revision,actor,operation,subject}));
        return { entries:page,next:selected.length > limit ? page.at(-1)?.revision : null,total:this.data.entries.length };
    }

    private save(data: Data) {
        const directory = dirname(this.file);
        const temp = join(directory,randomUUID() + '.pending');
        let linked = false;
        try {
            const fd = openSync(temp,'wx',0o600);
            try {
                const value = JSON.stringify(data);
                writeFileSync(fd,hash(value) + '\n' + value,'utf8');
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(temp,this.file);
            linked = true;
            const parent = openSync(directory,'r');
            try {
                fsyncSync(parent);
            } finally {
                closeSync(parent);
            }
        } catch (error) {
            if (linked) {
                this.data = load(this.file);
            }
            throw error;
        } finally {
            if (!linked) {
                rmSync(temp,{force:true});
            }
        }
    }
}
