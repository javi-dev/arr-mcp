import { describe, expect, it } from 'vitest';
import type * as z from 'zod/v4';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import { NzbgetAdapter } from '../src/services/nzbget.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SabnzbdAdapter } from '../src/services/sabnzbd.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { buildGetHistory, historyLine, registerGetHistory } from '../src/tools/getHistory.ts';
import { repeat } from './helpers/bigFixture.ts';
import { expectWithinBudget } from './helpers/budget.ts';
import { jsonResponse, serving } from './helpers/serve.ts';

const keyed = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
});

const RADARR_HISTORY = {
    records: [
        { id: 1, eventType: 'grabbed', date: '2026-08-01T10:00:00Z', sourceTitle: 'Alien.1979', movieId: 1689 },
        { id: 2, eventType: 'downloadFolderImported', date: '2026-08-01T11:00:00Z', sourceTitle: 'Alien.1979', movieId: 1689 }
    ]
};

const SONARR_HISTORY = {
    records: [
        {
            id: 3,
            eventType: 'downloadFailed',
            date: '2026-08-02T09:00:00Z',
            sourceTitle: 'Some.Show.S01E01',
            seriesId: 42,
            episodeId: 908,
            data: { message: 'Afgebroken, kan niet voltooid worden' }
        }
    ]
};

const radarr = (body: unknown = RADARR_HISTORY) => new RadarrAdapter(keyed(7878), serving({ '/api/v3/history': body }));
const sonarr = (body: unknown = SONARR_HISTORY) => new SonarrAdapter(keyed(8989), serving({ '/api/v3/history': body }));

const opts = { detail: 'full' as const, limit: 50 };

describe('get_history', () => {
    it('merges Radarr and Sonarr into one list', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], opts);
        expect(result.items.map(i => i.service).sort()).toEqual(['radarr', 'radarr', 'sonarr']);
        expect(result.total).toBe(3);
    });

    it('sorts newest first', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], opts);
        expect(result.items.map(i => i.id)).toEqual(['3', '2', '1']);
    });

    it('sorts by instant when the services write times differently', async () => {
        // As strings `11:00:00Z` sorts after `11:00:00.500Z`; in time it is half a second earlier.
        const later = { records: [{ ...SONARR_HISTORY.records[0], date: '2026-08-01T11:00:00.500Z' }] };
        const result = await buildGetHistory([radarr(), sonarr(later)], opts);
        expect(result.items.map(i => i.id)).toEqual(['3', '2', '1']);
    });

    it('reports each service under its own count', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], opts);
        expect(result.counts).toEqual({ radarr: 2, sonarr: 1 });
    });

    it('normalises the event vocabulary across both services', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], opts);
        const byId = Object.fromEntries(result.items.map(i => [i.id, i.event]));
        expect(byId).toEqual({ '1': 'grabbed', '2': 'imported', '3': 'failed' });
    });

    it('fences a failure message even though it is not English', async () => {
        const result = await buildGetHistory([sonarr()], opts);
        expect(result.items[0]?.reason).toContain('<<untrusted:sonarr.reason>>');
        expect(result.items[0]?.reason).toMatch(/Afgebroken/);
    });

    it('filters by event_type', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], { ...opts, eventType: 'failed' });
        expect(result.items.map(i => i.id)).toEqual(['3']);
        expect(result.total).toBe(1);
    });

    it('counts reflect the event_type filter, not the raw per-service total', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], { ...opts, eventType: 'grabbed' });
        expect(result.counts).toEqual({ radarr: 1, sonarr: 0 });
    });

    it('filters by since', async () => {
        const result = await buildGetHistory([radarr(), sonarr()], { ...opts, since: '2026-08-02T00:00:00Z' });
        expect(result.items.map(i => i.id)).toEqual(['3']);
    });

    it('scopes to one item via service and id, through the paged endpoint filtered with movieIds', async () => {
        // Regression case: the scoped per-item endpoint (/api/v3/history/movie)
        // answers a bare array, which broke pageArr's envelope guard and made
        // every scoped get_history call answer empty. Scoping now goes through
        // /api/v3/history?movieIds=<id>, which answers the real envelope.
        const seen: string[] = [];
        const scopedRadarr = new RadarrAdapter(
            keyed(7878),
            (async (input: string) => {
                seen.push(String(input));
                return new Response(
                    JSON.stringify({
                        records: [
                            { id: 1, eventType: 'grabbed', date: '2026-08-01T10:00:00Z', sourceTitle: 'Alien.1979', movieId: 1689 },
                            { id: 2, eventType: 'downloadFolderImported', date: '2026-08-01T11:00:00Z', sourceTitle: 'Alien.1979', movieId: 1689 }
                        ],
                        totalRecords: 2
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            }) as unknown as typeof fetch
        );
        const result = await buildGetHistory([scopedRadarr, sonarr()], { ...opts, service: 'radarr', id: '1689' });
        expect(result.items).toHaveLength(2);
        const history = seen.filter(u => u.includes('/history'));
        expect(history[0]).toContain('/api/v3/history?');
        expect(history[0]).not.toContain('/api/v3/history/movie');
        expect(history[0]).toContain('movieIds=1689');
    });

    it('filters one film locally on a Radarr older than 5.2, which drops movieIds, so the total is right', async () => {
        const read = async (version: string) => {
            const seen: URL[] = [];
            const adapter = new RadarrAdapter(keyed(7878), (async (input: string) => {
                const url = new URL(String(input));
                seen.push(url);
                if (url.pathname.endsWith('/system/status')) return Response.json({ version });
                // The newest rows are the asked film's, so a dropped filter does not show in them.
                const records = [1689, 1689, 7, 8].map((movieId, i) => ({ id: i + 1, eventType: 'grabbed', date: `2026-08-0${9 - i}T00:00:00Z`, sourceTitle: 'x', movieId }));
                return Response.json({ page: 1, pageSize: 200, totalRecords: 4, records });
            }) as unknown as typeof fetch);
            const result = await adapter.readHistory({ id: '1689', want: 2 });
            return { result, scoped: seen.some(u => u.searchParams.has('movieIds')) };
        };
        const old = await read('4.7.5.7809');
        expect(old.scoped).toBe(false);
        expect(old.result.total).toBe(2);
        expect((await read('5.2.6.8376')).scoped).toBe(true);
    });

    it('refuses an id with no service, rather than matching a coincidental id in the wrong service', async () => {
        await expect(buildGetHistory([radarr(), sonarr()], { ...opts, id: '1689' })).rejects.toThrow(/service/);
    });

    it('refuses a valid, configured service with no history capability rather than answering empty', async () => {
        // Jellyfin is a real, configurable ServiceId — it just cannot answer
        // get_history. An empty result here would read as "this item has no
        // history" rather than "this service cannot answer that".
        const jellyfin: ServiceAdapter = {
            id: 'jellyfin',
            type: 'jellyfin',
            getVersion: async () => '10.11.0',
            testConnection: async () => ({ ok: true, service: 'jellyfin', latency_ms: 1 })
        };
        await expect(buildGetHistory([radarr(), jellyfin], { ...opts, service: 'jellyfin' })).rejects.toThrow(/history/);
        await expect(buildGetHistory([radarr(), jellyfin], { ...opts, service: 'jellyfin' })).rejects.toThrow(/bazarr, cleanuparr, reclaimerr, maintainerr, shelfmark, grimmory and suggestarr only/);
    });

    it('exposes episodeId separately from mediaId for Sonarr', async () => {
        const result = await buildGetHistory([sonarr()], opts);
        expect(result.items[0]).toMatchObject({ mediaId: '42', episodeId: '908' });
    });

    it('returns the other service worth of history when one is down', async () => {
        const broken = new SonarrAdapter(
            keyed(8989),
            (async () => {
                throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
            }) as unknown as typeof fetch
        );
        const result = await buildGetHistory([radarr(), broken], opts);

        expect(result.items).toHaveLength(2);
        expect(result.degraded).toEqual(['sonarr']);
    });

    it('ignores adapters that have no history at all', async () => {
        const bare: ServiceAdapter = {
            id: 'prowlarr',
            type: 'prowlarr',
            getVersion: async () => '2.0.0',
            testConnection: async () => ({ ok: true, service: 'prowlarr', latency_ms: 1 })
        };
        const result = await buildGetHistory([radarr(), bare], opts);

        expect(result.total).toBe(2);
        expect(result.degraded).toEqual([]);
    });

    it('reads the whole history rather than the server default first page', async () => {
        const total = 25;
        const pagingHistory = (async (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname !== '/api/v3/history') return new Response('{}', { status: 404 });
            const pageSize = Number(url.searchParams.get('pageSize') ?? 10);
            const page = Number(url.searchParams.get('page') ?? 1);
            const start = (page - 1) * pageSize;
            const records = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, i) => ({
                id: start + i + 1,
                eventType: 'grabbed',
                date: `2026-08-01T${String(10 + i).padStart(2, '0')}:00:00Z`,
                sourceTitle: `Film.${start + i + 1}`
            }));
            return new Response(JSON.stringify({ page, pageSize, totalRecords: total, records }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        }) as unknown as typeof fetch;

        const result = await buildGetHistory([new RadarrAdapter(keyed(7878), pagingHistory)], { detail: 'full', limit: 100 });
        expect(result.total).toBe(25);
        expect(result.items.map(i => i.id)).toContain('25');
    });

    it('reports truncation honestly across merged services', async () => {
        const many = { records: repeat(RADARR_HISTORY.records[0]!, 300) };
        const result = await buildGetHistory([radarr(many)], { detail: 'standard', limit: 50 });
        expect(result).toMatchObject({ total: 300, returned: 50, truncated: true });
    });

    // What trigger_scan's postprocess takes, so it has to survive the default
    // detail level, not only `full`.
    it('carries NZBGet\'s downloadId at the default detail, and drops it at minimal', async () => {
        const nzbget = new NzbgetAdapter(
            { url: 'http://192.0.2.10:6789', username: 'u', password: 'p', timeout_ms: 10_000, permissions: { safe_write: false, destructive: false } },
            (async (_input: unknown, init?: RequestInit) => {
                const { id } = JSON.parse(String(init?.body)) as { id: number };
                return jsonResponse({
                    jsonrpc: '2.0',
                    result: [
                        { ID: 4, NZBID: 4, NZBName: 'Some.Release', Status: 'FAILURE/UNPACK', HistoryTime: 1_786_000_000, Parameters: [{ Name: 'drone', Value: 'drone-abc' }] }
                    ],
                    id
                });
            }) as unknown as typeof fetch
        );

        const standard = await buildGetHistory([nzbget], { detail: 'standard', limit: 50 });
        const minimal = await buildGetHistory([nzbget], { detail: 'minimal', limit: 50 });

        expect(standard.items[0]).toMatchObject({ service: 'nzbget', downloadId: 'drone-abc' });
        expect(minimal.items[0]).not.toHaveProperty('downloadId');
    });

    it('returns id, at, event, title and mediaId only at detail: minimal', async () => {
        const result = await buildGetHistory([radarr()], { detail: 'minimal', limit: 50 });
        expect(Object.keys(result.items[0] ?? {}).sort()).toEqual(['at', 'event', 'id', 'mediaId', 'service', 'title']);
    });

    it('trims rawEvent, guid and indexerId below detail: full', async () => {
        const withGuid = {
            records: [
                {
                    id: 1,
                    eventType: 'grabbed',
                    date: '2026-08-01T10:00:00Z',
                    sourceTitle: 'Alien.1979',
                    data: { guid: 'abc-123', indexerId: 7 }
                }
            ]
        };
        const result = await buildGetHistory([radarr(withGuid)], { detail: 'standard', limit: 50 });
        expect(result.items[0]).not.toHaveProperty('guid');
        expect(result.items[0]).not.toHaveProperty('indexerId');
        expect(result.items[0]).not.toHaveProperty('rawEvent');
    });

    it('keeps rawEvent, guid and indexerId at detail: full', async () => {
        const withGuid = {
            records: [
                {
                    id: 1,
                    eventType: 'grabbed',
                    date: '2026-08-01T10:00:00Z',
                    sourceTitle: 'Alien.1979',
                    data: { guid: 'abc-123', indexerId: 7 }
                }
            ]
        };
        const result = await buildGetHistory([radarr(withGuid)], { detail: 'full', limit: 50 });
        expect(result.items[0]).toMatchObject({ rawEvent: 'grabbed', guid: 'abc-123', indexerId: 7 });
    });

    it('returns an empty result with no adapters configured', async () => {
        expect(await buildGetHistory([], opts)).toMatchObject({ items: [], total: 0, degraded: [], counts: {} });
    });

    it('stays within its token budget at the absolute maximum', async () => {
        const many = { records: repeat(RADARR_HISTORY.records[0]!, 500) };
        const result = await buildGetHistory([radarr(many)], { detail: 'full', limit: 500 });
        expectWithinBudget(result, 40_000);
    });

    describe('summary line', () => {
        const summary = async (adapter: ServiceAdapter, args: Record<string, unknown>): Promise<string> => {
            let handler: ((a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) | undefined;
            const server = {
                registerTool(_name: string, _config: unknown, h: typeof handler) {
                    handler = h;
                }
            };
            registerGetHistory(server as never, [adapter]);
            return (await handler!({ source: 'services', detail: 'full', limit: 5, ...args })).content[0]!.text;
        };

        it('says "at most" when the total is an upper bound', async () => {
            const rows = Array.from({ length: 600 }, (_, i) => ({
                id: i + 1,
                eventType: i % 4 === 0 ? 'downloadFailed' : 'grabbed',
                date: new Date(Date.UTC(2026, 7, 1) - i * 60_000).toISOString(),
                sourceTitle: `Rel.${i}`
            }));
            const paging = (async (input: string | URL | Request) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                const page = Number(url.searchParams.get('page'));
                const size = Number(url.searchParams.get('pageSize'));
                return jsonResponse({ page, pageSize: size, totalRecords: rows.length, records: rows.slice((page - 1) * size, page * size) });
            }) as unknown as typeof fetch;
            const text = await summary(new SonarrAdapter(keyed(8989), paging), { event_type: 'failed' });
            expect(text).toMatch(/^5 of at most \d+ history entries/);
        });

        it('states an exact total otherwise', async () => {
            expect(await summary(sonarr(), {})).toMatch(/^1 of 1 history entry/);
        });
    });

    describe('since validation', () => {
        const schema = (): z.ZodObject => {
            let inputSchema: z.ZodObject | undefined;
            const server = {
                registerTool(_name: string, config: { inputSchema: z.ZodObject }) {
                    inputSchema = config.inputSchema;
                }
            };
            registerGetHistory(server as never, []);
            return inputSchema!;
        };

        it('refuses a since value that is not ISO 8601, naming the expected format', () => {
            // A plausible model output that would otherwise read as the epoch
            // and keep everything.
            const result = schema().safeParse({ since: 'last week' });
            expect(result.success).toBe(false);
            expect(JSON.stringify(result.error?.issues)).toMatch(/ISO 8601/);
        });

        it('refuses a value that starts like a date but is not one', () => {
            expect(schema().safeParse({ since: '2026-13-45' }).success).toBe(false);
        });

        it('accepts a bare ISO date and a full ISO datetime', () => {
            expect(schema().safeParse({ since: '2026-08-01' }).success).toBe(true);
            expect(schema().safeParse({ since: '2026-08-01T00:00:00Z' }).success).toBe(true);
        });
    });
});

/**
 * The layer below the *arrs. "Radarr grabbed it and nothing arrived" is a
 * question only the download client can answer.
 */
describe('SABnzbd history', () => {
    const sabConfig = {
        url: 'http://192.0.2.10:8080',
        api_key: 'k',
        timeout_ms: 10_000,
        permissions: { safe_write: false, destructive: false }
    } as const;

    const answering = (body: unknown) => (async () => jsonResponse(body)) as unknown as typeof fetch;

    const SLOTS = {
        history: {
            slots: [
                { nzo_id: 'SABnzbd_nzo_a', name: 'Heat.1995.mkv', status: 'Completed', completed: 1_788_000_000 },
                {
                    nzo_id: 'SABnzbd_nzo_b',
                    name: 'Broken.mkv',
                    status: 'Failed',
                    fail_message: 'Unpacking failed',
                    completed: 1_788_000_100
                }
            ]
        }
    };

    it('maps completed and failed onto the shared vocabulary', async () => {
        const rows = await new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({});
        expect(rows.map(r => r.event)).toEqual(['imported', 'failed']);
        expect(rows[1]?.reason).toContain('Unpacking failed');
        expect(rows[0]?.rawEvent).toBe('Completed');
    });

    it('converts the unix timestamp to ISO, which is what get_history sorts on', async () => {
        const rows = await new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({});
        expect(rows[0]?.at).toBe(new Date(1_788_000_000 * 1000).toISOString());
    });

    it('drops a row it cannot date rather than stamping it 1970', async () => {
        const rows = await new SabnzbdAdapter(
            sabConfig,
            answering({ history: { slots: [{ nzo_id: 'x', name: 'No date', status: 'Completed' }] } })
        ).readHistory({});
        expect(rows).toEqual([]);
    });

    it('honours since', async () => {
        const rows = await new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({
            since: new Date(1_788_000_050 * 1000).toISOString()
        });
        expect(rows.map(r => r.id)).toEqual(['SABnzbd_nzo_b']);
    });

    it('honours since written with an offset, as an instant', async () => {
        // The same instant as above, written two hours ahead of UTC.
        const utc = new Date(1_788_000_050 * 1000);
        const local = new Date(utc.getTime() + 2 * 3_600_000).toISOString().replace('.000Z', '+02:00');
        const rows = await new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({ since: local });
        expect(rows.map(r => r.id)).toEqual(['SABnzbd_nzo_b']);
    });

    /** An empty list would read as "nothing ever happened to that film". */
    it('refuses a per-item id rather than answering empty', async () => {
        await expect(new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({ id: '15' })).rejects.toThrow(
            /per-movie or per-series/i
        );
    });

    it('fences the release name, which came from an indexer', async () => {
        const rows = await new SabnzbdAdapter(sabConfig, answering(SLOTS)).readHistory({});
        expect(rows[0]?.title).toMatch(/untrusted/);
    });

    it('extracts Download and Servers stage_log lines only on failed jobs at detail: full and omits Source and post-processing', async () => {
        const slotsWithStages = {
            history: {
                slots: [
                    {
                        nzo_id: 'SABnzbd_nzo_ok',
                        name: 'Good.Release',
                        status: 'Completed',
                        completed: 1_788_000_150,
                        stage_log: [
                            { name: 'Download', actions: ['Downloaded in 4 seconds at an average of 90.0 MB/s<br/>Age: 12d'] },
                            { name: 'Servers', actions: ['news1.example.test=1.2 GB'] }
                        ]
                    },
                    {
                        nzo_id: 'SABnzbd_nzo_fail',
                        name: 'Missing.Articles.Release',
                        status: 'Failed',
                        fail_message: 'Aborted, cannot be completed',
                        completed: 1_788_000_200,
                        stage_log: [
                            {
                                name: 'Source',
                                actions: ['https://indexer.example.test/api?t=get&id=42&apikey=source-secret-9999']
                            },
                            {
                                name: 'Download',
                                actions: [
                                    'Downloaded in 8 seconds at an average of 45.2 MB/s<br/>Age: 142d<br/>400 articles were malformed'
                                ]
                            },
                            {
                                name: 'Servers',
                                actions: ['news1.example.test=250 MB, news2.example.test=120 MB']
                            },
                            {
                                name: 'Unpack',
                                actions: ['Skipped unpacking to /media/downloads/Missing.Articles.Release']
                            }
                        ]
                    }
                ]
            }
        };

        const adapter = new SabnzbdAdapter(sabConfig, answering(slotsWithStages));
        const full = await buildGetHistory([adapter], { detail: 'full', limit: 10 });
        const standard = await buildGetHistory([adapter], { detail: 'standard', limit: 10 });
        const minimal = await buildGetHistory([adapter], { detail: 'minimal', limit: 10 });

        const failedFull = full.items.find(i => i.id === 'SABnzbd_nzo_fail')!;
        const okFull = full.items.find(i => i.id === 'SABnzbd_nzo_ok')!;
        expect(okFull.downloadLog).toBeUndefined();

        expect(failedFull.reason).toBe('<<untrusted:sabnzbd.fail_message>>Aborted, cannot be completed<</>>');
        expect(failedFull.downloadLog).toEqual([
            '<<untrusted:sabnzbd.stage_log>>Downloaded in 8 seconds at an average of 45.2 MB/s<</>>',
            '<<untrusted:sabnzbd.stage_log>>Age: 142d<</>>',
            '<<untrusted:sabnzbd.stage_log>>400 articles were malformed<</>>',
            '<<untrusted:sabnzbd.stage_log>>news1.example.test=250 MB, news2.example.test=120 MB<</>>'
        ]);

        const serializedFull = JSON.stringify(full);
        expect(serializedFull).not.toContain('source-secret-9999');
        expect(serializedFull).not.toContain('/media/downloads');

        const failedStandard = standard.items.find(i => i.id === 'SABnzbd_nzo_fail')!;
        const failedMinimal = minimal.items.find(i => i.id === 'SABnzbd_nzo_fail')!;
        expect(failedStandard.downloadLog).toBeUndefined();
        expect(failedMinimal.downloadLog).toBeUndefined();

        const fullLine = historyLine(failedFull);
        expect(fullLine).toContain('Aborted, cannot be completed');
        expect(fullLine).toContain('download:');
        expect(fullLine).toContain('news1.example.test=250 MB');

        const standardLine = historyLine(failedStandard);
        expect(standardLine).toContain('Aborted, cannot be completed');
        expect(standardLine).not.toContain('download:');
    });

    it('scrubs URLs in fail_message and stage_log across newlines, <br/> breaks, and semicolon-split actions while preserving multi-line stages', async () => {
        const failSecret = 'fail-secret-key-1111';
        const nlSecret = 'nl-secret-key-2222';
        const brSecret = 'br-secret-key-3333';
        const semiSecret = 'semi-secret-key-4444';
        const serverUrlSecret = 'server-url-pw-5555';
        const slots = {
            history: {
                slots: [
                    {
                        nzo_id: 'SABnzbd_nzo_scrub',
                        name: 'Url.Leak.Test',
                        status: 'Failed',
                        fail_message: `Fetch failed at https://indexer.example.test/api?t=get&apikey=${failSecret}`,
                        completed: 1_788_000_250,
                        stage_log: [
                            {
                                name: 'Download',
                                actions: [
                                    `Age: 142d<br/>Failed at 12:30 from Backup@news.example.test<br/>https://indexer.example.test/dl?id=1&\napikey=${nlSecret}<br/>https://indexer.example.test/get?id=2<br/>&apikey=${brSecret}`,
                                    // SABnzbd splits persisted stage_log actions at `;`, which can split a query string.
                                    'https://indexer.example.test/get?id=3',
                                    `apikey=${semiSecret}`
                                ]
                            },
                            {
                                name: 'Servers',
                                actions: [
                                    `nntps://user:${serverUrlSecret}@news1.example.test=250 MB, news2.example.test=120 MB, News@EU=50 MB`
                                ]
                            }
                        ]
                    }
                ]
            }
        };

        const adapter = new SabnzbdAdapter(sabConfig, answering(slots));
        const full = await buildGetHistory([adapter], { detail: 'full', limit: 10 });
        const serialized = JSON.stringify(full);
        for (const secret of [failSecret, nlSecret, brSecret, semiSecret, serverUrlSecret]) {
            expect(serialized).not.toContain(secret);
        }
        // Multi-line Download stage preserves earlier lines and ordinary `@` labels.
        expect(full.items[0]?.downloadLog?.[0]).toBe('<<untrusted:sabnzbd.stage_log>>Age: 142d<</>>');
        expect(full.items[0]?.downloadLog?.[1]).toBe('<<untrusted:sabnzbd.stage_log>>Failed at 12:30 from Backup@news.example.test<</>>');
        expect(full.items[0]?.downloadLog?.some(l => l.includes('news2.example.test=120 MB'))).toBe(true);
        expect(full.items[0]?.downloadLog?.some(l => l.includes('News@EU=50 MB'))).toBe(true);
        const line = historyLine(full.items[0]!);
        expect(line).not.toContain(failSecret);
        expect(line).not.toContain(serverUrlSecret);
    });

    it('budgets downloadLog and failure reasons across the full registered tool response and avoids broken escapes', async () => {
        const callTool = async (adapter: ServiceAdapter, args: Record<string, unknown>) => {
            let handler:
                | ((a: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; structuredContent: unknown }>)
                | undefined;
            const server = {
                registerTool(_name: string, _config: unknown, h: typeof handler) {
                    handler = h;
                }
            };
            registerGetHistory(server as never, [adapter]);
            return await handler!({ source: 'services', detail: 'full', limit: 100, ...args });
        };

        // Exact 50-line limit has no truncation marker; 51 lines caps at 50 and ends with `…[truncated]`.
        const exactFifty = Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join('<br/>');
        const fiftyOne = Array.from({ length: 51 }, (_, i) => `l${i + 1}`).join('<br/>');
        const lineCapRows = await new SabnzbdAdapter(
            sabConfig,
            answering({
                history: {
                    slots: [
                        {
                            nzo_id: 'SABnzbd_nzo_50',
                            name: 'Exact.Fifty',
                            status: 'Failed',
                            completed: 1_788_000_301,
                            stage_log: [{ name: 'Download', actions: [exactFifty] }]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_51',
                            name: 'Over.Fifty',
                            status: 'Failed',
                            completed: 1_788_000_300,
                            stage_log: [{ name: 'Download', actions: [fiftyOne] }]
                        }
                    ]
                }
            })
        ).readHistory({});
        expect(lineCapRows[0]?.downloadLog).toHaveLength(50);
        expect(lineCapRows[0]?.downloadLog?.[49]).toBe('<<untrusted:sabnzbd.stage_log>>l50<</>>');
        expect(lineCapRows[1]?.downloadLog).toHaveLength(50);
        expect(lineCapRows[1]?.downloadLog?.[49]).toBe('<<untrusted:sabnzbd.stage_log>>…[truncated]<</>>');

        const bigServersLine = Array.from({ length: 60 }, (_, i) => `news${i + 1}.example.test=250 MB`).join(', ');
        const fiftyShortLines = Array.from({ length: 50 }, (_, i) => `l${i}`).join('<br/>');
        const angleBracketStorm = `${'<'.repeat(800)}😀`;
        const longReason = 'Missing archive data. '.repeat(45);

        // Single-row page with 800 `<` characters must never emit a partial `\u…[truncated]<</>>` escape.
        const singleAngleResponse = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: [
                            {
                                nzo_id: 'SABnzbd_nzo_angle_single',
                                name: 'Angle.Single',
                                status: 'Failed',
                                fail_message: angleBracketStorm,
                                completed: 1_788_000_400,
                                stage_log: [{ name: 'Download', actions: [angleBracketStorm] }]
                            }
                        ]
                    }
                })
            ),
            { detail: 'full', limit: 10 }
        );
        const singleItem = (
            singleAngleResponse.structuredContent as { items: Array<{ reason?: string; downloadLog?: string[] }> }
        ).items[0]!;
        expect(singleItem.reason).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
        expect(singleItem.downloadLog?.[0]).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
        expect(singleAngleResponse.content[0]?.text).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>/);

        // Both ASCII and multibyte `Download` lines exceeding `FENCE_MAX_LENGTH` must leave room for `Servers`
        // while keeping the serialized `downloadLog` array strictly within the 4,096-byte slot cap.
        const longDownloadWithServers = await new SabnzbdAdapter(
            sabConfig,
            answering({
                history: {
                    slots: [
                        {
                            nzo_id: 'SABnzbd_nzo_long_dl_ascii',
                            name: 'Long.Download.Stage.Ascii',
                            status: 'Failed',
                            completed: 1_788_000_461,
                            stage_log: [
                                { name: 'Download', actions: ['x'.repeat(2_500)] },
                                { name: 'Servers', actions: ['news1.example.test=250 MB'] }
                            ]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_long_dl_cjk',
                            name: 'Long.Download.Stage.Cjk',
                            status: 'Failed',
                            completed: 1_788_000_460,
                            stage_log: [
                                { name: 'Download', actions: ['映'.repeat(2_500)] },
                                { name: 'Servers', actions: ['news.example.test=250 MB'] }
                            ]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_49dl_2srv',
                            name: 'Many.Download.And.Servers',
                            status: 'Failed',
                            completed: 1_788_000_459,
                            stage_log: [
                                { name: 'Download', actions: Array.from({ length: 49 }, (_, i) => `d${i + 1}`) },
                                { name: 'Servers', actions: ['news1.example.test=250 MB', 'news2.example.test=120 MB', 'news3.example.test=60 MB'] }
                            ]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_long_first_srv',
                            name: 'Long.Download.And.Long.First.Server',
                            status: 'Failed',
                            completed: 1_788_000_458,
                            stage_log: [
                                { name: 'Download', actions: ['映'.repeat(2500), ...Array.from({ length: 48 }, (_, i) => `d${i + 1}`)] },
                                {
                                    name: 'Servers',
                                    actions: [`${'N'.repeat(974)}=1 MB`, 'news.example.test=1 MB', 'backup.example.test=1 MB']
                                }
                            ]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_two_tight_srv',
                            name: 'Long.Download.And.Two.Tight.Servers',
                            status: 'Failed',
                            completed: 1_788_000_457,
                            stage_log: [
                                { name: 'Download', actions: ['映'.repeat(2500)] },
                                {
                                    name: 'Servers',
                                    actions: [`${'M'.repeat(932)}=1 MB`, 's2.example.test=1 MB', 's3.example.test=1 MB']
                                }
                            ]
                        },
                        {
                            nzo_id: 'SABnzbd_nzo_dup_srv_stage',
                            name: 'Long.Download.And.Duplicate.Servers.Stages',
                            status: 'Failed',
                            completed: 1_788_000_456,
                            stage_log: [
                                { name: 'Download', actions: ['映'.repeat(2500)] },
                                { name: 'Servers', actions: [`${'P'.repeat(974)}=1 MB`] },
                                { name: 'Servers', actions: ['second.example.test=1 MB'] }
                            ]
                        }
                    ]
                }
            })
        ).readHistory({});
        expect(longDownloadWithServers[0]?.downloadLog).toHaveLength(2);
        expect(longDownloadWithServers[0]?.downloadLog?.[1]).toBe('<<untrusted:sabnzbd.stage_log>>news1.example.test=250 MB<</>>');
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[0]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);
        expect(longDownloadWithServers[1]?.downloadLog).toHaveLength(2);
        expect(longDownloadWithServers[1]?.downloadLog?.[1]).toBe('<<untrusted:sabnzbd.stage_log>>news.example.test=250 MB<</>>');
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[1]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);
        // 49+ Download lines followed by multiple Servers lines still retain at least one provider line plus marker.
        expect(longDownloadWithServers[2]?.downloadLog).toHaveLength(50);
        expect(longDownloadWithServers[2]?.downloadLog?.some(l => l.includes('news1.example.test=250 MB'))).toBe(true);
        expect(longDownloadWithServers[2]?.downloadLog?.[49]).toBe('<<untrusted:sabnzbd.stage_log>>…[truncated]<</>>');
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[2]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);
        // A long first Servers line that fills the reserved block is shortened in place instead of wiped.
        expect(longDownloadWithServers[3]?.downloadLog).toHaveLength(2);
        expect(longDownloadWithServers[3]?.downloadLog?.[1]).toContain('NNNN');
        expect(longDownloadWithServers[3]?.downloadLog?.[1]).toMatch(/…\[truncated\]<<\/>>$/);
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[3]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);
        // Two Servers lines whose combined length leaves no room for a standalone marker still keep the first provider.
        expect(longDownloadWithServers[4]?.downloadLog).toHaveLength(2);
        expect(longDownloadWithServers[4]?.downloadLog?.[1]).toContain('MMMM');
        expect(longDownloadWithServers[4]?.downloadLog?.[1]).toMatch(/…\[truncated\]<<\/>>$/);
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[4]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);
        // Duplicate Servers stages still protect the first Servers provider line from being popped.
        expect(longDownloadWithServers[5]?.downloadLog).toHaveLength(2);
        expect(longDownloadWithServers[5]?.downloadLog?.[1]).toContain('PPPP');
        expect(longDownloadWithServers[5]?.downloadLog?.[1]).toMatch(/…\[truncated\]<<\/>>$/);
        expect(Buffer.byteLength(JSON.stringify(longDownloadWithServers[5]?.downloadLog), 'utf8')).toBeLessThanOrEqual(4_096);

        // Page-level budgeting through the registered tool must keep at least one `Servers` provider
        // line on every row even when each row starts with a 640-character `Download` line.
        const hundredLongDlWithServer = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_page_srv_${i}`,
                            name: `Release.${i}`,
                            status: 'Failed',
                            fail_message: 'Aborted, cannot be completed',
                            completed: 1_788_000_500 + i,
                            stage_log: [
                                { name: 'Download', actions: [`Downloaded: ${'D'.repeat(628)}`] },
                                { name: 'Servers', actions: [`news${i}.example.test=250 MB`] }
                            ]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(hundredLongDlWithServer, 40_000);
        const pageServerItems = (
            hundredLongDlWithServer.structuredContent as {
                items: Array<Record<string, unknown> & { downloadLog?: string[] }>;
            }
        ).items;
        expect(pageServerItems).toHaveLength(100);
        for (const item of pageServerItems) {
            expect(Object.hasOwn(item, 'downloadLogServersStart')).toBe(false);
            expect(item.downloadLog?.some(l => /news\d+\.example\.test=250 MB/.test(l))).toBe(true);
            expect(item.downloadLog?.[0]).toMatch(/…\[truncated\]<<\/>>$/);
        }
        expect(hundredLongDlWithServer.content[0]?.text).toContain('news99.example.test=250 MB');
        expect(hundredLongDlWithServer.content[0]?.text).toContain('news0.example.test=250 MB');

        // Tight page budget where `news=1 MB` fits intact (~98 bytes) but a second provider and
        // inline `…[truncated]` marker (~126 bytes) do not: keep the first provider intact on all
        // 100 rows (never cut or dropped) and report the omitted lines via the top-level page `note`.
        const tightTwoProviders = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_tight_srv_${i}`,
                            name: `${'T'.repeat(603)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_000_700 + i,
                            stage_log: [{ name: 'Servers', actions: ['news=1 MB', 'backup=1 MB'] }]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightTwoProviders, 40_000);
        const tightTwoStructured = tightTwoProviders.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightTwoStructured.items).toHaveLength(100);
        // First row sits squarely inside the [98, 125]-byte window where the inline marker cannot fit.
        expect(tightTwoStructured.items[0]?.downloadLog).toEqual(['<<untrusted:sabnzbd.stage_log>>news=1 MB<</>>']);
        for (const item of tightTwoStructured.items) {
            expect(item.downloadLog?.some(l => l.includes('news=1 MB'))).toBe(true);
        }
        expect(tightTwoStructured.note).toContain('omitted');
        expect(tightTwoProviders.content[0]?.text).toContain('omitted');

        // Same tight budget with SABnzbd's real comma-joined `Servers` action shape
        // (`news=1.0 MB, backup=1.0 MB` in one action): preserve the complete first provider
        // entry on all 100 rows and signal omission via the page `note` or inline marker.
        const tightCommaProviders = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_tight_csv_${i}`,
                            name: `${'T'.repeat(601)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_000_750 + i,
                            stage_log: [{ name: 'Servers', actions: ['news=1.0 MB, backup=1.0 MB'] }]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightCommaProviders, 40_000);
        const tightCommaStructured = tightCommaProviders.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightCommaStructured.items).toHaveLength(100);
        expect(tightCommaStructured.items[0]?.downloadLog).toEqual(['<<untrusted:sabnzbd.stage_log>>news=1.0 MB<</>>']);
        for (const item of tightCommaStructured.items) {
            expect(item.downloadLog?.some(l => l.includes('news=1.0 MB'))).toBe(true);
        }
        expect(tightCommaStructured.note).toContain('omitted');
        expect(tightCommaProviders.content[0]?.text).toContain('omitted');

        // Tight page budget where `Servers` reservation leaves no room for `Download`: keep
        // `Servers` on every row and report the dropped `Download` stage via the page `note`.
        const tightDropDownload = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_drop_dl_${i}`,
                            name: `${'T'.repeat(585)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_000_850 + i,
                            stage_log: [
                                { name: 'Download', actions: [`Downloaded: ${'D'.repeat(628)}`] },
                                { name: 'Servers', actions: [`s${i}.example.test=1 MB`] }
                            ]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightDropDownload, 40_000);
        const tightDropStructured = tightDropDownload.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightDropStructured.items).toHaveLength(100);
        expect(tightDropStructured.items[0]?.downloadLog).toEqual([
            '<<untrusted:sabnzbd.stage_log>>s99.example.test=1 MB<</>>'
        ]);
        expect(tightDropStructured.items.every(item => item.downloadLog?.some(l => /s\d+\.example\.test=1 MB/.test(l)))).toBe(true);
        expect(tightDropStructured.note).toContain('omitted');
        expect(tightDropDownload.content[0]?.text).toContain('omitted');

        // Split `Download` + comma-joined `Servers` under a tight budget exercises the
        // split-branch `preserveCommaSegment` path and keeps the complete first provider.
        const tightSplitComma = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_split_csv_${i}`,
                            name: `${'T'.repeat(600)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_000_900 + i,
                            stage_log: [
                                { name: 'Download', actions: [`Downloaded: ${'D'.repeat(628)}`] },
                                { name: 'Servers', actions: ['news=1.0 MB, backup=1.0 MB'] }
                            ]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightSplitComma, 40_000);
        const tightSplitCommaStructured = tightSplitComma.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightSplitCommaStructured.items).toHaveLength(100);
        expect(tightSplitCommaStructured.items[0]?.downloadLog?.at(-1)).toBe(
            '<<untrusted:sabnzbd.stage_log>>news=1.0 MB<</>>'
        );
        expect(
            tightSplitCommaStructured.items.every(item => item.downloadLog?.some(l => l.includes('news=1.0 MB')))
        ).toBe(true);
        expect(tightSplitCommaStructured.note).toContain('omitted');

        // A comma inside a server display name (`Main, west=1.0 MB, Backup=1.0 MB`) must not be
        // treated as a provider boundary; the complete entry `Main, west=1.0 MB` stays intact.
        const tightDisplayComma = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_disp_csv_${i}`,
                            name: `${'T'.repeat(595)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_000_950 + i,
                            stage_log: [{ name: 'Servers', actions: ['Main, west=1.0 MB, Backup=1.0 MB'] }]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightDisplayComma, 40_000);
        const tightDisplayStructured = tightDisplayComma.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightDisplayStructured.items[0]?.downloadLog).toEqual([
            '<<untrusted:sabnzbd.stage_log>>Main, west=1.0 MB<</>>'
        ]);
        expect(tightDisplayStructured.note).toContain('omitted');

        // Display names containing `=<digits>` or `=<digits>TB` before a comma (`Plan=2, West`
        // or `Plan=2TB, West`) must not split mid-name, while SABnzbd's unspaced integer byte
        // count (`42B`) and spaced prefixed units (`1.0 MB`) both close a provider entry.
        for (const { actions, expectedFirst } of [
            {
                actions: ['Main=1.0 MB, Plan=2, West=1.0 MB, Backup=1.0 MB'],
                expectedFirst: '<<untrusted:sabnzbd.stage_log>>Main=1.0 MB<</>>'
            },
            {
                actions: ['Main=1.0 MB, Plan=2TB, West=1.0 MB, Backup=1.0 MB'],
                expectedFirst: '<<untrusted:sabnzbd.stage_log>>Main=1.0 MB<</>>'
            },
            {
                actions: ['Main=42B, Backup=1.0 MB'],
                expectedFirst: '<<untrusted:sabnzbd.stage_log>>Main=42B<</>>'
            }
        ]) {
            const tightDisplayEqComma = await callTool(
                new SabnzbdAdapter(
                    sabConfig,
                    answering({
                        history: {
                            slots: Array.from({ length: 100 }, (_, i) => ({
                                nzo_id: `SABnzbd_nzo_eq_csv_${i}`,
                                name: `${'T'.repeat(594)}_${i}`,
                                status: 'Failed',
                                completed: 1_788_000_975 + i,
                                stage_log: [{ name: 'Servers', actions }]
                            }))
                        }
                    })
                ),
                { detail: 'full', limit: 100 }
            );
            expectWithinBudget(tightDisplayEqComma, 40_000);
            const tightDisplayEqStructured = tightDisplayEqComma.structuredContent as {
                items: Array<{ downloadLog?: string[] }>;
                note?: string;
            };
            expect(tightDisplayEqStructured.items[0]?.downloadLog).toEqual([expectedFirst]);
            expect(tightDisplayEqStructured.note).toContain('omitted');
        }

        // Inline `…[truncated]` must never displace a complete provider entry: when both
        // `news=1.0 MB` and `a=1 KB` fit intact (`118` bytes) within a ~126-byte budget while
        // `news=1.0 MB, a=1 KB…[truncated]` (`146` bytes) does not, keep both providers + note.
        const tightTwoBeforeMarker = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_two_csv_${i}`,
                            name: `${'T'.repeat(592)}_${i}`,
                            status: 'Failed',
                            completed: 1_788_001_000 + i,
                            stage_log: [
                                { name: 'Servers', actions: ['news=1.0 MB, a=1 KB, backup.example.test=1.0 MB'] }
                            ]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(tightTwoBeforeMarker, 40_000);
        const tightTwoMarkerStructured = tightTwoBeforeMarker.structuredContent as {
            items: Array<{ downloadLog?: string[] }>;
            note?: string;
        };
        expect(tightTwoMarkerStructured.items[0]?.downloadLog).toEqual([
            '<<untrusted:sabnzbd.stage_log>>news=1.0 MB, a=1 KB<</>>'
        ]);
        expect(tightTwoMarkerStructured.note).toContain('omitted');

        // Maximum page size (500 rows across 5 named SABnzbd instances) stays within 40,000 tokens
        // for both short-title diagnostic rows and near-ceiling rows that emit the omission `note`.
        const callToolMulti = async (adapters: ServiceAdapter[], args: Record<string, unknown>) => {
            let handler:
                | ((a: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; structuredContent: unknown }>)
                | undefined;
            const server = {
                registerTool(_name: string, _config: unknown, h: typeof handler) {
                    handler = h;
                }
            };
            registerGetHistory(server as never, adapters);
            return await handler!({ source: 'services', detail: 'full', limit: 500, ...args });
        };

        const fiveAdaptersShort = Array.from({ length: 5 }, (_, inst) =>
            new SabnzbdAdapter(
                { ...sabConfig, name: `sab${inst + 1}` },
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: String(inst * 100 + i),
                            name: '',
                            status: 'Failed',
                            fail_message: 'R',
                            completed: 1_788_000_000 + inst * 100 + i,
                            stage_log: [{ name: 'Servers', actions: ['AAAAA'] }]
                        }))
                    }
                })
            )
        );
        const fiveHundredShort = await callToolMulti(fiveAdaptersShort, { detail: 'full', limit: 500 });
        expectWithinBudget(fiveHundredShort, 40_000);

        const fiveAdaptersNearCeiling = Array.from({ length: 5 }, (_, inst) =>
            new SabnzbdAdapter(
                { ...sabConfig, name: `sab${inst + 1}` },
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_${inst}_${i}`,
                            name: `${'T'.repeat(28)}_${i}`,
                            status: 'Failed',
                            fail_message: 'Aborted, cannot be completed',
                            completed: 1_788_000_000 + inst * 100 + i,
                            stage_log: [{ name: 'Servers', actions: ['news.example.test=250 MB'] }]
                        }))
                    }
                })
            )
        );
        const fiveHundredNearCeiling = await callToolMulti(fiveAdaptersNearCeiling, { detail: 'full', limit: 500 });
        expectWithinBudget(fiveHundredNearCeiling, 40_000);
        expect((fiveHundredNearCeiling.structuredContent as { note?: string }).note).toContain('omitted');

        // Tight baselines near the 160,000-byte ceiling exercise both fallback branches of the
        // omission `note`: first shortening to `"Details omitted."`, then dropping `note` entirely
        // when even the short note would cross 160,000 bytes.
        const makeTightCeilingAdapters = (paddedRows: number, includeDiagnostics: boolean) =>
            Array.from({ length: 5 }, (_, inst) =>
                new SabnzbdAdapter(
                    { ...sabConfig, name: `sab${inst + 1}` },
                    answering({
                        history: {
                            slots: Array.from({ length: 100 }, (_, i) => {
                                const rowIndex = inst * 100 + i;
                                const titleLen = rowIndex < paddedRows ? 31 : 30;
                                return {
                                    nzo_id: `SABnzbd_nzo_${inst}_${i}`,
                                    name: `${'T'.repeat(titleLen)}_${i}`,
                                    status: 'Failed',
                                    ...(includeDiagnostics
                                        ? {
                                              fail_message: 'Aborted, cannot be completed',
                                              stage_log: [{ name: 'Servers', actions: ['news.example.test=250 MB'] }]
                                          }
                                        : {}),
                                    completed: 1_788_000_000 + rowIndex
                                };
                            })
                        }
                    })
                )
            );
        const payloadBytes = (res: { content: { type: string; text: string }[]; structuredContent: unknown }) =>
            Buffer.byteLength(JSON.stringify(res), 'utf8');

        // 138 rows padded by 1 ASCII char (+276 bytes across text + structuredContent): baseline
        // sits at 159,900 bytes, where the full note would exceed 160,000 but the short note fits.
        const shortNoteBaseline = await callToolMulti(makeTightCeilingAdapters(138, false), { detail: 'full', limit: 500 });
        expect(payloadBytes(shortNoteBaseline)).toBe(159_900);
        const shortNoteResult = await callToolMulti(makeTightCeilingAdapters(138, true), { detail: 'full', limit: 500 });
        expect(payloadBytes(shortNoteResult)).toBeLessThanOrEqual(160_000);
        expectWithinBudget(shortNoteResult, 40_000);
        expect((shortNoteResult.structuredContent as { note?: string }).note).toBe('Details omitted.');
        expect(shortNoteResult.content[0]?.text).toContain('Details omitted.');

        // 178 rows padded by 1 ASCII char (+356 bytes): baseline sits at 159,980 bytes, where even
        // the short note would exceed 160,000 bytes, so `note` is omitted to stay within cap.
        const noNoteBaseline = await callToolMulti(makeTightCeilingAdapters(178, false), { detail: 'full', limit: 500 });
        expect(payloadBytes(noNoteBaseline)).toBe(159_980);
        const noNoteResult = await callToolMulti(makeTightCeilingAdapters(178, true), { detail: 'full', limit: 500 });
        expect(payloadBytes(noNoteResult)).toBeLessThanOrEqual(160_000);
        expectWithinBudget(noNoteResult, 40_000);
        expect((noNoteResult.structuredContent as { note?: string }).note).toBeUndefined();
        expect(noNoteResult.content[0]?.text).not.toContain('omitted');

        // When baseline titles exhaust the page budget, trailing rows are omitted with accurate
        // truncation metadata so the full response stays within 40,000 tokens (160,000 bytes).
        const cjkHeavyPage = await callTool(
            new SabnzbdAdapter(
                sabConfig,
                answering({
                    history: {
                        slots: Array.from({ length: 100 }, (_, i) => ({
                            nzo_id: `SABnzbd_nzo_cjk_${i}`,
                            name: `${'映'.repeat(240)}_${i}`,
                            status: 'Failed',
                            fail_message: 'Aborted, cannot be completed',
                            completed: 1_788_000_000 + i,
                            stage_log: [{ name: 'Download', actions: ['Downloaded in 10 seconds'] }]
                        }))
                    }
                })
            ),
            { detail: 'full', limit: 100 }
        );
        expectWithinBudget(cjkHeavyPage, 40_000);
        const cjkStructured = cjkHeavyPage.structuredContent as {
            items: Array<{ id: string; title: string }>;
            total: number;
            returned: number;
            offset: number;
            truncated: boolean;
            note?: string;
        };
        expect(cjkStructured.returned).toBe(cjkStructured.items.length);
        expect(cjkStructured.returned).toBeGreaterThan(0);
        expect(cjkStructured.returned).toBeLessThan(100);
        expect(cjkStructured.total).toBe(100);
        expect(cjkStructured.offset).toBe(0);
        expect(cjkStructured.truncated).toBe(true);
        expect(cjkStructured.note).toContain('omitted');
        expect(cjkStructured.note).toMatch(/details/i);
        expect(cjkStructured.note).toContain('smaller limit');
        expect(cjkStructured.note).toContain(`offset ${cjkStructured.returned}`);
        expect(cjkHeavyPage.content[0]?.text).toContain(`${cjkStructured.returned} of 100 history entries`);
        expect(cjkHeavyPage.content[0]?.text).toContain('omitted');

        for (const scenario of [
            {
                titlePrefix: 'Release.Number',
                fail_message: 'Aborted, cannot be completed',
                stage_log: [
                    { name: 'Download', actions: ['Downloaded in 10 seconds<br/>400 articles were malformed'] },
                    { name: 'Servers', actions: [bigServersLine] }
                ]
            },
            {
                titlePrefix: 'Release.Number',
                fail_message: 'Aborted, cannot be completed',
                stage_log: [{ name: 'Download', actions: [fiftyShortLines] }],
                expectTruncatedMarker: true
            },
            {
                titlePrefix: 'Release.Number',
                fail_message: 'Aborted, cannot be completed',
                stage_log: [{ name: 'Download', actions: [angleBracketStorm] }]
            },
            {
                titlePrefix: 'Release.Number',
                fail_message: longReason,
                stage_log: [{ name: 'Download', actions: ['Downloaded in 10 seconds'] }]
            },
            {
                // Combined worst case: 120-char ASCII title + 45x long reason + 60-server Servers stage.
                titlePrefix: 'A'.repeat(100),
                fail_message: longReason,
                stage_log: [
                    { name: 'Download', actions: ['Downloaded in 10 seconds'] },
                    { name: 'Servers', actions: [bigServersLine] }
                ]
            }
        ]) {
            const hundredFailed = {
                history: {
                    slots: Array.from({ length: 100 }, (_, i) => ({
                        nzo_id: `SABnzbd_nzo_${i}`,
                        name: `${scenario.titlePrefix}.${i}.1080p.WEB-DL`,
                        status: 'Failed',
                        fail_message: scenario.fail_message,
                        completed: 1_788_000_000 + i,
                        stage_log: scenario.stage_log
                    }))
                }
            };
            const response = await callTool(new SabnzbdAdapter(sabConfig, answering(hundredFailed)), {
                detail: 'full',
                limit: 100
            });
            const structured = response.structuredContent as { items: Array<{ reason?: string; downloadLog?: string[] }> };
            expect(structured.items).toHaveLength(100);
            expectWithinBudget(response, 40_000);
            // Every kept reason and downloadLog line must stay a well-formed closed fence with no half-escape.
            for (const item of structured.items) {
                if (item.reason !== undefined) {
                    expect(item.reason.startsWith('<<untrusted:sabnzbd.fail_message>>')).toBe(true);
                    expect(item.reason.endsWith('<</>>')).toBe(true);
                    expect(item.reason).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
                }
                const log = item.downloadLog ?? [];
                if (scenario.expectTruncatedMarker && log.length > 0) {
                    expect(log[log.length - 1]).toContain('…[truncated]');
                }
                for (const line of log) {
                    expect(line.startsWith('<<untrusted:sabnzbd.stage_log>>')).toBe(true);
                    expect(line.endsWith('<</>>')).toBe(true);
                    expect(line).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
                }
            }
        }
    });
});

describe('historyLine for failed download-client rows', () => {
    it('includes reason for failed sabnzbd (including named instances), nzbget, and shelfmark rows, and omits it when not failed', () => {
        const sabFailed = historyLine({
            service: 'sabnzbd/usenet',
            id: 'nzo_1',
            at: '2026-10-09T10:00:00Z',
            event: 'failed',
            title: 'Broken.Release',
            reason: '<<untrusted:sabnzbd/usenet.fail_message>>Aborted, cannot be completed<</>>'
        });
        expect(sabFailed).toContain('Aborted, cannot be completed');

        const nzbgetFailed = historyLine({
            service: 'nzbget',
            id: '4',
            at: '2026-10-09T10:00:00Z',
            event: 'failed',
            title: 'Broken.Release',
            reason: '<<untrusted:nzbget.Status>>FAILURE/UNPACK<</>>'
        });
        expect(nzbgetFailed).toContain('FAILURE/UNPACK');

        const shelfmarkFailed = historyLine({
            service: 'shelfmark',
            id: 'abc',
            at: '2026-10-09T10:00:00Z',
            event: 'failed',
            title: 'Broken.Book',
            reason: '<<untrusted:shelfmark.reason>>Download timed out<</>>'
        });
        expect(shelfmarkFailed).toContain('Download timed out');

        const sabImported = historyLine({
            service: 'sabnzbd',
            id: 'nzo_2',
            at: '2026-10-09T10:00:00Z',
            event: 'imported',
            title: 'Good.Release',
            reason: 'should not print on imported'
        });
        expect(sabImported).not.toContain('should not print on imported');
    });
});

describe('historyLine for Cleanuparr rows', () => {
    it('says the strike count and that nothing was done under dry run', () => {
        const line = historyLine({ service: 'cleanuparr', id: 'e', at: '2026-10-09T10:00:00Z', event: 'strike', title: 't', strikeCount: 2, dryRun: true, reason: 'Stalled' });
        expect(line).toContain('2 strikes');
        expect(line).toContain('dry run');
        expect(line).toContain('Stalled');
        expect(historyLine({ service: 'cleanuparr', id: 'e', at: 'x', event: 'strike', title: 't', strikeCount: 1 })).toMatch(/1 strike$/);
    });
});

describe('registerGetHistory webhook text omits history #<id>', () => {
    it('omits history #<id> for source: "webhooks" at minimal detail and when externalIds is absent', async () => {
        let handler: ((args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>) | undefined;
        const server = {
            registerTool(_name: string, _config: unknown, fn: typeof handler) {
                handler = fn;
            }
        };
        const items = [
            { service: 'radarr', id: '121', at: '2026-11-10T10:00:00Z', event: 'grabbed' as const, title: 'Film A', mediaId: '42', externalIds: { tmdb: 100 } },
            { service: 'lidarr', id: '122', at: '2026-11-10T09:00:00Z', event: 'failed' as const, title: 'Album B', mediaId: '9' }
        ];
        const store = {
            read: () => ({ items, total: items.length }),
            counts: () => ({ radarr: 1, lidarr: 1 })
        };
        registerGetHistory(server as never, [], { store: store as never, enabled: true });

        const minimal = await handler!({ source: 'webhooks', detail: 'minimal', limit: 50, offset: 0 });
        expect(minimal.content[0]?.text).not.toContain('history #');

        const full = await handler!({ source: 'webhooks', detail: 'full', limit: 50, offset: 0 });
        expect(full.content[0]?.text).not.toContain('history #');
    });
});

describe('get_history response budget when baseline rows exceed 160 KB (#55)', () => {
    const sabConfig = {
        url: 'http://192.0.2.10:8080',
        api_key: 'k',
        timeout_ms: 10_000,
        permissions: { safe_write: false, destructive: false }
    } as const;
    const answering = (body: unknown) => (async () => jsonResponse(body)) as unknown as typeof fetch;

    const callRegistered = async (adapters: ServiceAdapter[], args: Record<string, unknown>) => {
        let handler:
            | ((a: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; structuredContent: unknown }>)
            | undefined;
        const server = {
            registerTool(_name: string, _config: unknown, h: typeof handler) {
                handler = h;
            }
        };
        registerGetHistory(server as never, adapters);
        return await handler!({ source: 'services', detail: 'full', limit: 100, offset: 0, ...args });
    };

    const payloadBytes = (res: { content: { type: string; text: string }[]; structuredContent: unknown }) =>
        Buffer.byteLength(JSON.stringify(res), 'utf8');

    it('truncates 100-row CJK and 520-char ASCII pages to 40,000 tokens and continues cleanly by offset', async () => {
        const radarrRecords = Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            eventType: 'grabbed',
            date: new Date(Date.UTC(2026, 7, 1, 0, 0, 0) + i * 60_000).toISOString(),
            sourceTitle: `${'映'.repeat(240)}_${i}`,
            movieId: 1000 + i,
            quality: { quality: { name: 'Bluray-1080p' } },
            customFormats: [{ name: 'HDR10Plus' }, { name: 'TrueHD-Atmos' }],
            customFormatScore: 1500,
            data: {
                indexer: 'Indexer 1',
                guid: `https://indexer.example.test/details/${i}`,
                indexerId: 7,
                downloadId: `dl-${String(i).padStart(8, '0')}`
            }
        }));
        const adapter = new RadarrAdapter(keyed(7878), serving({ '/api/v3/history': { records: radarrRecords, totalRecords: 100 } }));

        const page1 = await callRegistered([adapter], { detail: 'full', limit: 100, offset: 0 });
        expectWithinBudget(page1, 40_000);
        const s1 = page1.structuredContent as {
            items: Array<{ id: string; title: string }>;
            total: number;
            returned: number;
            offset: number;
            truncated: boolean;
            note?: string;
        };
        expect(s1.returned).toBe(s1.items.length);
        expect(s1.returned).toBeGreaterThan(0);
        expect(s1.returned).toBeLessThan(100);
        expect(s1.total).toBe(100);
        expect(s1.offset).toBe(0);
        expect(s1.truncated).toBe(true);
        expect(s1.note).toContain(`offset ${s1.returned}`);
        expect(s1.note).not.toContain('failure details');
        expect(s1.items[0]?.title).toContain('映'.repeat(240));

        // Paginating from the reported continuation offset yields the exact remaining rows with no gap or overlap.
        const page2 = await callRegistered([adapter], { detail: 'full', limit: 100, offset: s1.returned });
        expectWithinBudget(page2, 40_000);
        const s2 = page2.structuredContent as typeof s1;
        expect(s2.offset).toBe(s1.returned);
        expect(s1.returned + s2.returned).toBe(100);
        expect(s2.truncated).toBe(true);
        expect(s2.note).toBeUndefined();
        const allIds = [...s1.items.map(r => r.id), ...s2.items.map(r => r.id)];
        expect(new Set(allIds).size).toBe(100);

        // 100 rows with 520-char ASCII titles and full metadata also stay within 40,000 tokens.
        const ascii520Records = radarrRecords.map((r, i) => ({
            ...r,
            sourceTitle: `${'A'.repeat(520)}_${i}`
        }));
        const asciiAdapter = new RadarrAdapter(
            keyed(7878),
            serving({ '/api/v3/history': { records: ascii520Records, totalRecords: 100 } })
        );
        const asciiPage = await callRegistered([asciiAdapter], { detail: 'full', limit: 100, offset: 0 });
        expectWithinBudget(asciiPage, 40_000);
        const asciiStructured = asciiPage.structuredContent as typeof s1;
        expect(asciiStructured.returned).toBe(asciiStructured.items.length);
        expect(asciiStructured.returned).toBeLessThan(100);
        expect(asciiStructured.truncated).toBe(true);
        expect(asciiStructured.note).toContain(`offset ${asciiStructured.returned}`);
    });

    it('enforces the 40,000-token ceiling on worst-case 500-row pages across detail levels and stays monotonic in limit', async () => {
        const makeSabAdapters = (titleFor: (idx: number) => string) =>
            Array.from({ length: 5 }, (_, inst) =>
                new SabnzbdAdapter(
                    { ...sabConfig, name: `sab${inst + 1}` },
                    answering({
                        history: {
                            slots: Array.from({ length: 100 }, (_, i) => {
                                const idx = inst * 100 + i;
                                return {
                                    nzo_id: `SABnzbd_nzo_${inst}_${i}`,
                                    name: titleFor(idx),
                                    status: 'Completed',
                                    completed: 1_788_000_000 + idx
                                };
                            })
                        }
                    })
                )
            );

        const cjkAdapters = makeSabAdapters(idx => `${'映'.repeat(240)}_${idx}`);
        const asciiAdapters = makeSabAdapters(idx => `${'R'.repeat(520)}_${idx}`);

        for (const detail of ['minimal', 'standard', 'full'] as const) {
            const cjk500 = await callRegistered(cjkAdapters, { detail, limit: 500, offset: 0 });
            expectWithinBudget(cjk500, 40_000);
            const cjkS = cjk500.structuredContent as {
                items: unknown[];
                total: number;
                returned: number;
                truncated: boolean;
                note?: string;
            };
            expect(cjkS.total).toBe(500);
            expect(cjkS.returned).toBe(cjkS.items.length);
            expect(cjkS.returned).toBeGreaterThan(0);
            expect(cjkS.returned).toBeLessThan(500);
            expect(cjkS.truncated).toBe(true);
            expect(cjkS.note).toContain(`offset ${cjkS.returned}`);

            const ascii500 = await callRegistered(asciiAdapters, { detail, limit: 500, offset: 0 });
            expectWithinBudget(ascii500, 40_000);
            const asciiS = ascii500.structuredContent as typeof cjkS;
            expect(asciiS.total).toBe(500);
            expect(asciiS.returned).toBe(asciiS.items.length);
            expect(asciiS.returned).toBeGreaterThan(0);
            expect(asciiS.returned).toBeLessThan(500);
            expect(asciiS.truncated).toBe(true);
            expect(asciiS.note).toContain(`offset ${asciiS.returned}`);
        }

        // Strict monotonicity right at the 160,000-byte boundary: if 100 rows fit just below
        // 160,000 bytes without a note, asking for 101 rows must still return 100 rows (never 99).
        const boundarySlots = Array.from({ length: 101 }, (_, i) => ({
            nzo_id: `SABnzbd_nzo_b_${String(i).padStart(3, '0')}`,
            name: `${'B'.repeat(664)}_${String(i).padStart(3, '0')}`,
            status: 'Completed',
            completed: 1_788_000_000 + i
        }));
        const boundaryAdapters = [
            new SabnzbdAdapter({ ...sabConfig, name: 'sab1' }, answering({ history: { slots: boundarySlots.slice(0, 51) } })),
            new SabnzbdAdapter({ ...sabConfig, name: 'sab2' }, answering({ history: { slots: boundarySlots.slice(51) } }))
        ];
        const at100 = await callRegistered(boundaryAdapters, { detail: 'full', limit: 100, offset: 0 });
        const at101 = await callRegistered(boundaryAdapters, { detail: 'full', limit: 101, offset: 0 });
        expectWithinBudget(at100, 40_000);
        expectWithinBudget(at101, 40_000);
        const bytes100 = payloadBytes(at100);
        expect(bytes100).toBeGreaterThan(159_800);
        expect(bytes100).toBeLessThanOrEqual(160_000);
        const s100 = at100.structuredContent as { offset: number; returned: number; total: number; truncated: boolean; note?: string };
        const s101 = at101.structuredContent as typeof s100;
        expect(s100).toMatchObject({ offset: 0, returned: 100, total: 101, truncated: true });
        expect(s101).toMatchObject({ offset: 0, returned: 100, total: 101, truncated: true });
        expect(s101.note).toBe('Rows omitted; offset 100 continues.');

        // Pushing 100 rows to 159,974 bytes (+30 ASCII chars on the newest title) leaves no room
        // even for the short continuation note; `limit: 101` still stays monotonic at 100 rows
        // with `note: undefined` and exact pagination fields (`offset + returned < total`).
        const tighterSlots = boundarySlots.map((slot, i) =>
            i === 100 ? { ...slot, name: `${slot.name}${'X'.repeat(30)}` } : slot
        );
        const tighterAdapters = [
            new SabnzbdAdapter({ ...sabConfig, name: 'sab1' }, answering({ history: { slots: tighterSlots.slice(0, 51) } })),
            new SabnzbdAdapter({ ...sabConfig, name: 'sab2' }, answering({ history: { slots: tighterSlots.slice(51) } }))
        ];
        const tighter100 = await callRegistered(tighterAdapters, { detail: 'full', limit: 100, offset: 0 });
        const tighter101 = await callRegistered(tighterAdapters, { detail: 'full', limit: 101, offset: 0 });
        expectWithinBudget(tighter100, 40_000);
        expectWithinBudget(tighter101, 40_000);
        expect(payloadBytes(tighter100)).toBeGreaterThan(159_950);
        const st101 = tighter101.structuredContent as typeof s100;
        expect(st101).toMatchObject({ offset: 0, returned: 100, total: 101, truncated: true });
        expect(st101.note).toBeUndefined();

        // Non-zero offset computes continuation offset as `offset + returned`.
        const offsetPage = await callRegistered(cjkAdapters, { detail: 'full', limit: 100, offset: 20 });
        expectWithinBudget(offsetPage, 40_000);
        const offsetS = offsetPage.structuredContent as {
            offset: number;
            returned: number;
            truncated: boolean;
            note?: string;
        };
        expect(offsetS.offset).toBe(20);
        expect(offsetS.returned).toBeLessThan(100);
        expect(offsetS.truncated).toBe(true);
        expect(offsetS.note).toContain(`offset ${20 + offsetS.returned}`);
    });

    it('preserves totalIsUpperBound and keeps failure diagnostics when dropping rows leaves headroom', async () => {
        // 1 failed row (newest) + 99 completed 600-CJK-char rows: dropping trailing rows brings the
        // baseline below 159 KB with headroom to keep the failed row's reason and downloadLog.
        const slots = Array.from({ length: 100 }, (_, i) => {
            if (i === 99) {
                return {
                    nzo_id: 'SABnzbd_nzo_newest_fail',
                    name: 'Short.Failed.Release',
                    status: 'Failed',
                    fail_message: 'Unpacking failed',
                    completed: 1_788_001_000,
                    stage_log: [{ name: 'Servers', actions: ['news1.example.test=250 MB'] }]
                };
            }
            return {
                nzo_id: `SABnzbd_nzo_long_${i}`,
                name: `${'映'.repeat(600)}_${i}`,
                status: 'Completed',
                completed: 1_788_000_000 + i
            };
        });
        const res = await callRegistered([new SabnzbdAdapter(sabConfig, answering({ history: { slots } }))], {
            detail: 'full',
            limit: 100,
            offset: 0
        });
        expectWithinBudget(res, 40_000);
        const structured = res.structuredContent as {
            items: Array<{ id: string; reason?: string; downloadLog?: string[] }>;
            returned: number;
            truncated: boolean;
            note?: string;
        };
        expect(structured.returned).toBeLessThan(100);
        expect(structured.truncated).toBe(true);
        expect(structured.items[0]?.id).toBe('SABnzbd_nzo_newest_fail');
        expect(structured.items[0]?.reason).toContain('Unpacking failed');
        expect(structured.items[0]?.downloadLog?.[0]).toContain('news1.example.test=250 MB');
        expect(structured.note).toContain(`offset ${structured.returned}`);
        expect(structured.note).not.toContain('failure details');

        // `atMost` (`totalIsUpperBound`) stays accurate when baseline rows are omitted.
        const atMostAdapter = {
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 1 }),
            getVersion: async () => '4.7.5',
            readHistory: async () => ({
                items: Array.from({ length: 100 }, (_, i) => ({
                    service: 'radarr',
                    id: String(i + 1),
                    at: new Date(Date.UTC(2026, 7, 1) + i * 60_000).toISOString(),
                    event: 'grabbed' as const,
                    title: `<<untrusted:radarr.sourceTitle>>${'映'.repeat(240)}_${i}<</>>`
                })),
                total: 250,
                atMost: true as const
            })
        } as unknown as ServiceAdapter;
        const atMostRes = await callRegistered([atMostAdapter], { detail: 'full', limit: 100, offset: 0 });
        expectWithinBudget(atMostRes, 40_000);
        const atMostS = atMostRes.structuredContent as {
            returned: number;
            total: number;
            totalIsUpperBound?: true;
            truncated: boolean;
            note?: string;
        };
        expect(atMostS.totalIsUpperBound).toBe(true);
        expect(atMostS.returned).toBeLessThan(100);
        expect(atMostS.truncated).toBe(true);
        expect(atMostS.note).toContain(`offset ${atMostS.returned}`);
        expect(atMostRes.content[0]?.text).toMatch(new RegExp(`^${atMostS.returned} of at most 250 history entries`));
    });

    it('handles single oversized rows, unfenced titles, near-ceiling metadata, and un-fittable ids within 40,000 tokens', async () => {
        const makeStubAdapter = (items: Array<Record<string, unknown>>, id = 'radarr'): ServiceAdapter =>
            ({
                id,
                type: id.split('/')[0],
                testConnection: async () => ({ ok: true, service: id, latency_ms: 1 }),
                getVersion: async () => '5.0.0',
                readHistory: async () => ({ items, total: items.length })
            }) as unknown as ServiceAdapter;

        // Single failed download-client row with a >160 KB fenced title containing `<` escapes and
        // astral emoji: trims title safely and preserves the short failure `reason`.
        const hugeFencedTitle = `<<untrusted:sabnzbd.title>>${'\\u003c😀'.repeat(15_000)}<</>>`;
        const oneFailedOversized = makeStubAdapter(
            [
                {
                    service: 'sabnzbd',
                    id: 'nzo_1',
                    at: '2026-08-01T10:00:00Z',
                    event: 'failed',
                    title: hugeFencedTitle,
                    reason: '<<untrusted:sabnzbd.fail_message>>Aborted, cannot be completed<</>>'
                }
            ],
            'sabnzbd'
        );
        const singleRes = await callRegistered([oneFailedOversized], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(singleRes, 40_000);
        const singleS = singleRes.structuredContent as {
            items: Array<{ title: string; reason?: string }>;
            returned: number;
            total: number;
            truncated: boolean;
            note?: string;
        };
        expect(singleS.returned).toBe(1);
        expect(singleS.total).toBe(1);
        expect(singleS.truncated).toBe(false);
        expect(singleS.items[0]?.title.startsWith('<<untrusted:sabnzbd.title>>')).toBe(true);
        expect(singleS.items[0]?.title.endsWith('…[truncated]<</>>')).toBe(true);
        expect(singleS.items[0]?.title).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
        expect(singleS.items[0]?.reason).toContain('Aborted, cannot be completed');
        expect(singleS.note).toContain('trimmed');

        // Unfenced oversized title with astral emoji exercises `trimPlainLine` without splitting surrogates.
        const plainOversized = makeStubAdapter([
            {
                service: 'radarr',
                id: '1',
                at: '2026-08-01T10:00:00Z',
                event: 'grabbed',
                title: '😀'.repeat(30_000)
            }
        ]);
        const plainRes = await callRegistered([plainOversized], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(plainRes, 40_000);
        const plainTitle = (plainRes.structuredContent as { items: Array<{ title: string }> }).items[0]!.title;
        expect(plainTitle).toMatch(/^(?:😀)+…\[truncated\]$/u);

        // Non-title metadata leaving only ~40 bytes (too small for a fenced truncated title) must
        // fall back to `minimal` projection and keep the title rather than blanking `title` to "".
        const nearCeilingMeta = makeStubAdapter([
            {
                service: 'radarr',
                id: '1',
                at: '2026-08-01T10:00:00Z',
                event: 'grabbed',
                title: '<<untrusted:radarr.sourceTitle>>Keep.This.Title<</>>',
                guid: 'g'.repeat(159_650)
            },
            {
                service: 'radarr',
                id: '2',
                at: '2026-08-01T09:00:00Z',
                event: 'grabbed',
                title: '<<untrusted:radarr.sourceTitle>>Second.Row<</>>'
            }
        ]);
        const multiRes = await callRegistered([nearCeilingMeta], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(multiRes, 40_000);
        const multiS = multiRes.structuredContent as {
            items: Array<{ id: string; title: string; guid?: string }>;
            returned: number;
            total: number;
            truncated: boolean;
            note?: string;
        };
        expect(multiS.returned).toBe(1);
        expect(multiS.total).toBe(2);
        expect(multiS.truncated).toBe(true);
        expect(multiS.items[0]?.guid).toBeUndefined();
        expect(multiS.items[0]?.title).toBe('<<untrusted:radarr.sourceTitle>>Keep.This.Title<</>>');
        expect(multiS.note).toContain('offset 1');

        // Paginating onto an oversized row at offset > 0 trims that row and does not claim more rows follow.
        const secondOversized = makeStubAdapter([
            {
                service: 'radarr',
                id: '1',
                at: '2026-08-01T10:00:00Z',
                event: 'grabbed',
                title: '<<untrusted:radarr.sourceTitle>>Normal.First.Row<</>>'
            },
            {
                service: 'radarr',
                id: '2',
                at: '2026-08-01T09:00:00Z',
                event: 'grabbed',
                title: `<<untrusted:radarr.sourceTitle>>${'X'.repeat(120_000)}<</>>`
            }
        ]);
        const p1 = await callRegistered([secondOversized], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(p1, 40_000);
        const p1S = p1.structuredContent as { returned: number; truncated: boolean; note?: string };
        expect(p1S.returned).toBe(1);
        expect(p1S.truncated).toBe(true);
        expect(p1S.note).toContain('offset 1');
        const p2 = await callRegistered([secondOversized], { detail: 'full', limit: 50, offset: 1 });
        expectWithinBudget(p2, 40_000);
        const p2S = p2.structuredContent as {
            items: Array<{ id: string; title: string }>;
            returned: number;
            offset: number;
            truncated: boolean;
            note?: string;
        };
        expect(p2S.returned).toBe(1);
        expect(p2S.offset).toBe(1);
        expect(p2S.truncated).toBe(true);
        expect(p2S.items[0]?.id).toBe('2');
        expect(p2S.items[0]?.title.endsWith('…[truncated]<</>>')).toBe(true);
        expect(p2S.note).toContain('trimmed');
        expect(p2S.note).not.toContain('remaining rows');

        // Pathological 160 KB required `id` is skipped with continuation metadata instead of exceeding
        // 160 KB or returning a truncated identifier, and an oversized empty-page `counts` key is bounded.
        const hugeIdAdapter = makeStubAdapter(
            [
                {
                    service: 'sabnzbd',
                    id: 'n'.repeat(160_000),
                    at: '2026-08-01T10:00:00Z',
                    event: 'failed',
                    title: '<<untrusted:sabnzbd.title>>Bad.Id.Row<</>>'
                },
                {
                    service: 'sabnzbd',
                    id: 'nzo_good',
                    at: '2026-08-01T09:00:00Z',
                    event: 'imported',
                    title: '<<untrusted:sabnzbd.title>>Good.Row<</>>'
                }
            ],
            'sabnzbd'
        );
        const hugeIdRes = await callRegistered([hugeIdAdapter], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(hugeIdRes, 40_000);
        const hugeIdS = hugeIdRes.structuredContent as {
            items: unknown[];
            returned: number;
            offset: number;
            truncated: boolean;
            note?: string;
        };
        expect(hugeIdS.items).toEqual([]);
        expect(hugeIdS.returned).toBe(0);
        expect(hugeIdS.offset).toBe(1);
        expect(hugeIdS.truncated).toBe(true);
        expect(hugeIdS.note).toContain('offset 1');

        // Near-ceiling SABnzbd id + long title: `limit: 2` prefers a non-empty trimmed title with
        // the shorter continuation note over blanking `title` to fit the longer note, and keeps
        // both `limit: 1` and `limit: 2` returning the row with its id intact.
        const nearCeilingId = 'n'.repeat(159_450);
        const nearCeilingIdAdapter = makeStubAdapter(
            [
                {
                    service: 'sabnzbd',
                    id: nearCeilingId,
                    at: '2026-08-01T10:00:00Z',
                    event: 'failed',
                    title: `<<untrusted:sabnzbd.title>>${'T'.repeat(2_000)}<</>>`
                },
                {
                    service: 'sabnzbd',
                    id: 'nzo_next',
                    at: '2026-08-01T09:00:00Z',
                    event: 'imported',
                    title: '<<untrusted:sabnzbd.title>>Next.Row<</>>'
                }
            ],
            'sabnzbd'
        );
        const nearLimit1 = await callRegistered([nearCeilingIdAdapter], { detail: 'full', limit: 1, offset: 0 });
        const nearLimit2 = await callRegistered([nearCeilingIdAdapter], { detail: 'full', limit: 2, offset: 0 });
        expectWithinBudget(nearLimit1, 40_000);
        expectWithinBudget(nearLimit2, 40_000);
        const nearS1 = nearLimit1.structuredContent as { items: Array<{ id: string; title: string }>; returned: number; truncated: boolean };
        const nearS2 = nearLimit2.structuredContent as { items: Array<{ id: string; title: string }>; returned: number; truncated: boolean; note?: string };
        expect(nearS1.returned).toBe(1);
        expect(nearS1.items[0]?.id).toBe(nearCeilingId);
        expect(nearS1.items[0]?.title).toMatch(/^<<untrusted:sabnzbd\.title>>.+…\[truncated\]<<\/>>$/);
        expect(nearS2.returned).toBe(1);
        expect(nearS2.truncated).toBe(true);
        expect(nearS2.items[0]?.id).toBe(nearCeilingId);
        expect(nearS2.items[0]?.title).toMatch(/^<<untrusted:sabnzbd\.title>>.+…\[truncated\]<<\/>>$/);
        expect(nearS2.note).toBe('Rows omitted; offset 1 continues.');

        const hugeInstanceEmpty = makeStubAdapter([], `radarr/${'x'.repeat(160_000)}`);
        const emptyRes = await callRegistered([hugeInstanceEmpty], { detail: 'full', limit: 50, offset: 0 });
        expectWithinBudget(emptyRes, 40_000);
        expect((emptyRes.structuredContent as { counts: Record<string, number> }).counts).toEqual({});
    });
});
