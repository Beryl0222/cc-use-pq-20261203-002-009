import { compareStrings, invalid, topics, type Polarity, type Strength, type Topic } from '../types.js';
import { literal } from './normalization.js';

export interface TopicTerm {
    word: string;
    topic: Topic;
    implied?: Polarity;
}

export interface CueTerm {
    word: string;
    polarity: Exclude<Polarity, 'unknown'>;
    strength: Strength;
    direction: 'before' | 'after' | 'either';
}

export const connectorKinds = ['fallback', 'replace', 'contrast', 'report', 'negative-prefix', 'echo'] as const;
export type ConnectorKind = typeof connectorKinds[number];

export interface Connector {
    word: string;
    kind: ConnectorKind;
}

export interface Policy {
    version: string;
    topics: TopicTerm[];
    cues: CueTerm[];
    connectors: Connector[];
    distance: number;
}

const definitions: Record<Topic, string[]> = {
    quiet: ['静音车厢', '安静车厢', '静音席', '静音', '安静点'],
    window: ['靠窗座位', '靠窗', '窗边', '窗旁'],
    aisle: ['靠过道', '过道边', '走道座位', '走道边'],
    adjacent: ['相邻座位', '坐一起', '挨着坐', '连座'],
    accessible: ['无障碍席', '轮椅位', '无障碍座'],
    forward: ['顺行座位', '朝前坐', '顺着车头'],
};

function terms(words: string[], polarity: CueTerm['polarity'], strength: Strength,
    direction: CueTerm['direction']): CueTerm[] {
    return words.map(word => ({ word, polarity, strength, direction }));
}

export const basePolicy: Policy = {
    version: 'rail-1',
    topics: [
        ...Object.entries(definitions).flatMap(([topic, words]) => words.map(word => ({ word, topic: topic as Topic }))),
        { word: '普通车厢', topic: 'quiet', implied: 'avoid' },
    ],
    cues: [
        ...terms(['请不要', '千万别', '明确不要', '不接受', '不能安排'], 'avoid', 'strong', 'before'),
        ...terms(['不要', '别给', '尽量别', '不想要', '不选', '不用给'], 'avoid', 'request', 'before'),
        ...terms(['希望', '想要', '倾向', '比较想', '尽量安排', '优先'], 'favor', 'request', 'before'),
        ...terms(['只要', '必须要', '请务必', '一定要'], 'favor', 'strong', 'before'),
        ...terms(['也可以', '也行', '可以接受', '也能接受'], 'favor', 'flexible', 'either'),
        ...terms(['无所谓', '都行', '不挑', '随意', '不限'], 'neutral', 'flexible', 'either'),
        ...terms(['就好', '比较好', '优先考虑'], 'favor', 'request', 'after'),
        ...terms(['不合适', '不方便', '不考虑'], 'avoid', 'request', 'after'),
    ],
    connectors: [
        ...['实在没有', '要是没有', '如果没有', '没位置的话', '没有的话', '否则', '不行的话', '退一步'].map(word =>
            ({ word, kind: 'fallback' as const })),
        ...['改成', '改为', '更正一下', '还是选', '我改主意了'].map(word =>
            ({ word, kind: 'replace' as const })),
        ...['但是', '不过', '而', '只是'].map(word => ({ word, kind: 'contrast' as const })),
        ...['新闻里说', '页面写着', '客服说', '别人说', '公告写着'].map(word => ({ word, kind: 'report' as const })),
        ...['不是', '并非', '不一定'].map(word => ({ word, kind: 'negative-prefix' as const })),
        ...['也一样', '也是一样', '同上'].map(word => ({ word, kind: 'echo' as const })),
    ],
    distance: 13,
};

export function validatePolicy(policy: Policy): Policy {
    if (!Number.isSafeInteger(policy.distance) || policy.distance < 4 || policy.distance > 30) {
        invalid('cue_distance', '修饰词的匹配距离应为 4 到 30 个字符');
    }
    if (policy.topics.length < 4 || policy.topics.length > 128 || policy.cues.length < 3
        || policy.cues.length > 128 || policy.connectors.length > 96) {
        invalid('vocabulary_size', '词表项目数量超出允许范围');
    }
    const seen = new Set<string>();
    for (const item of [...policy.topics, ...policy.cues, ...policy.connectors]) {
        const word = literal(item.word);
        if (!word || word.length > 32 || /[\n,;:!?]/u.test(word)) {
            invalid('word_shape', '用语应是有意义的短语且不能包含分句标点');
        }
        if (seen.has(word)) {
            invalid('word_collision', '规范化后语义用语重合：' + word);
        }
        seen.add(word);
    }
    for (const item of policy.topics) {
        if (!topics.includes(item.topic) || (item.implied && !['favor','avoid','neutral'].includes(item.implied))) {
            invalid('topic_term', '席位词的目标或默认态度无效');
        }
    }
    for (const cue of policy.cues) {
        if (!['favor','avoid','neutral'].includes(cue.polarity) || !['request','strong','flexible'].includes(cue.strength)
            || !['before','after','either'].includes(cue.direction)) {
            invalid('cue_term', '偏好词的作用方向或态度无效');
        }
    }
    for (const item of policy.connectors) {
        if (!connectorKinds.includes(item.kind)) {
            invalid('connector_term', '衔接词类型无效');
        }
    }
    return {
        version: policy.version,
        distance: policy.distance,
        topics: policy.topics.map(item => ({ ...item, word: literal(item.word) })).sort((a,b) => compareStrings(a.word,b.word)),
        cues: policy.cues.map(item => ({ ...item, word: literal(item.word) })).sort((a,b) => compareStrings(a.word,b.word)),
        connectors: policy.connectors.map(item => ({ ...item, word: literal(item.word) })).sort((a,b) => compareStrings(a.word,b.word)),
    };
}
