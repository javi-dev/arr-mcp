import { isRow, type Row } from './redact.ts';

function mapper(label: (n: number) => string, normalize = (s: string) => s) {
    const labels = new Map<string, string>();
    return (value: unknown) => {
        if (typeof value !== 'string' && typeof value !== 'number') return value === null ? null : undefined;
        const key = normalize(String(value));
        if (!key) return undefined;
        if (!labels.has(key)) labels.set(key, label(labels.size + 1));
        return labels.get(key);
    };
}

const uuid = (kind: number) => mapper(n => `00000000-0000-4000-${8000 + kind}-${String(n).padStart(12, '0')}`);
const rows = (body: unknown): Row[] => isRow(body) && Array.isArray(body.data) ? body.data.filter(isRow) : [];

/** One set of aliases per capture. A Tracearr identity can own several accounts on one or more servers. */
export function createTracearrCapture() {
    const server = uuid(0);
    const identity = uuid(1);
    const account = uuid(2);
    const serverName = mapper(n => `Server ${n}`);
    const username = mapper(n => `user${n}`, s => s.toLowerCase());
    const external = mapper(n => String(n).padStart(32, '0'), s => s.replaceAll('-', '').toLowerCase());

    const servers = (body: unknown) => ({
        tracearr_version: isRow(body) ? body.tracearr_version : undefined,
        data: rows(body).map(s => ({
            server_id: server(s.server_id),
            server_name: serverName(s.server_id),
            server_type: s.server_type,
            status: s.status,
            historical: s.historical,
            active_streams: s.active_streams,
            version: s.version,
            reason: s.reason == null ? s.reason : 'Unavailable'
        }))
    });

    const users = (body: unknown) => ({
        data: rows(body).map(u => ({
            id: identity(u.id),
            username: username(u.username),
            accounts: (Array.isArray(u.accounts) ? u.accounts.filter(isRow) : []).map(a => ({
                server_id: server(a.server_id),
                server_type: a.server_type,
                server_user_id: account(a.server_user_id),
                external_user_id: external(a.external_user_id),
                username: username(a.username),
                removed_at: null
            }))
        })),
        meta: { nextCursor: null }
    });

    const history = (body: unknown) => {
        const all = rows(body);
        const kept = [...all.filter(r => r.is_transcode === true).slice(0, 5), ...all.filter(r => r.is_transcode !== true).slice(0, 5)];
        const keep = ['media_type', 'is_transcode', 'video_decision', 'audio_decision', 'source_video_codec', 'source_audio_codec', 'resolution', 'product', 'transcode_info', 'subtitle_info'];
        return {
            data: kept.map((r, i) => ({
                server_id: server(r.server_id),
                media_title: `Title ${i + 1}`,
                show_title: r.media_type === 'episode' ? 'Some Show' : null,
                year: 2020,
                started_at: new Date(Date.UTC(2026, 0, 28 - i)).toISOString(),
                ...Object.fromEntries(keep.map(k => [k, r[k]])),
                user: isRow(r.user) ? {
                    id: identity(r.user.id),
                    server_user_id: account(r.user.server_user_id),
                    username: username(r.user.username)
                } : undefined
            })),
            meta: { nextCursor: null }
        };
    };
    return { servers, users, history };
}
