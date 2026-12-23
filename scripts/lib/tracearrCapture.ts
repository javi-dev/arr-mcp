import { isRow, type Row } from './redact.ts';

function mapper<T extends string | number>(label: (n: number) => T, normalize = (s: string) => s) {
    const labels = new Map<string, T>();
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

    // Transcode totals group films by title and year, and episodes by show title.
    const historyTitle = mapper(n => `Title ${n}`);
    const historyYear = mapper(n => 2021 - n);
    const history = (body: unknown) => {
        const all = rows(body);
        const kept = [...all.filter(r => r.is_transcode === true).slice(0, 5), ...all.filter(r => r.is_transcode !== true).slice(0, 5)];
        const keep = ['is_transcode', 'video_decision', 'audio_decision', 'source_video_codec', 'source_audio_codec', 'resolution', 'product', 'transcode_info', 'subtitle_info'];
        return {
            data: kept.map((r, i) => ({
                server_id: server(r.server_id),
                media_type: r.media_type,
                media_title: historyTitle(r.media_title),
                show_title: historyTitle(r.show_title),
                year: historyYear(r.year),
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
    // Map each original id separately. Two servers can have different media ids
    // for the same show while agreeing on its external ids.
    const media = uuid(3);
    const imdb = mapper(n => `tt${String(n).padStart(7, '0')}`);
    const tmdb = mapper(n => n);
    const tvdb = mapper(n => n);
    const title = mapper(n => `Title ${n}`);
    const titleOf = (r: Row, prefix: '' | 'show_') => {
        const name = r[prefix + 'title'];
        if (name == null) return name;
        for (const field of ['media_id', 'tmdb_id', 'tvdb_id', 'imdb_id', 'title']) {
            const key = prefix + field;
            const value = r[key];
            if (typeof value === 'number' || (typeof value === 'string' && value !== '')) return title(`${key}:${value}`);
        }
        return undefined;
    };
    const count = (value: unknown) => typeof value === 'number' || value === null ? value : undefined;
    const day = mapper(n => new Date(Date.UTC(2026, 0, 29 - n)).toISOString().slice(0, 10));
    const played = (body: unknown) => ({
        data: rows(body).map((r): Row => ({
            media_id: media(r.media_id),
            media_type: r.media_type,
            title: titleOf(r, ''),
            year: r.year == null ? r.year : 2020,
            imdb_id: imdb(r.imdb_id),
            tmdb_id: tmdb(r.tmdb_id),
            tvdb_id: tvdb(r.tvdb_id),
            show_media_id: media(r.show_media_id),
            show_title: titleOf(r, 'show_'),
            show_imdb_id: imdb(r.show_imdb_id),
            show_tmdb_id: tmdb(r.show_tmdb_id),
            show_tvdb_id: tvdb(r.show_tvdb_id),
            season_number: count(r.season_number),
            episode_number: count(r.episode_number),
            watched_state: r.watched_state,
            plays: count(r.plays),
            last_watched_day: day(r.last_watched_day),
            episodes_watched: count(r.episodes_watched),
            episode_count: count(r.episode_count)
        })),
        meta: { nextCursor: null }
    });
    return { servers, users, history, played };
}
