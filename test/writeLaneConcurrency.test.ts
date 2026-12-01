import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import type { AnyServiceConfig, KeyedServiceConfig, ServiceId } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import type { IdentityResolver } from '../src/core/identity.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { COMMAND_WAIT_MS } from '../src/services/arrCommands.ts';
import { RENAME_MARKER } from '../src/services/arrRename.ts';
import { DelugeAdapter } from '../src/services/deluge.ts';
import { EmbyAdapter } from '../src/services/emby.ts';
import { JellyfinAdapter } from '../src/services/jellyfin.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { PlexAdapter } from '../src/services/plex.ts';
import { QbittorrentAdapter } from '../src/services/qbittorrent.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { registerDeleteEpisodeFiles } from '../src/tools/deleteEpisodeFiles.ts';
import { registerDeleteMedia } from '../src/tools/deleteMedia.ts';
import { registerFixMetadata, type RepairTiming } from '../src/tools/fixMetadata.ts';
import { registerGetReleases } from '../src/tools/getReleases.ts';
import { registerGrabRelease } from '../src/tools/grabRelease.ts';
import { registerImportDownload } from '../src/tools/importDownload.ts';
import type { LibraryLoader } from '../src/tools/library.ts';
import { registerTriggerScan } from '../src/tools/triggerScan.ts';
import { registerUpdateMedia } from '../src/tools/updateMedia.ts';
import type { WriteContext, WriteToolResult } from '../src/tools/write.ts';
import { instancesOf } from './helpers/instances.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * End-to-end concurrency and race tests for #30 and #32:
 * - #30: releasing the instance write lane during *arr command waits
 *   (`RenameFiles` including the second pass of a rotated rename, and Lidarr
 *   `RetagFiles`) while blocking conflicting writes to the same series/artist.
 * - #32: releasing the instance write lane during `grab_release` indexer
 *   searches (guarding *arr release cache overwrites and keeping magnet adds
 *   serialised) and during `fix_metadata` read-back waits on Jellyfin, Emby
 *   and Plex (blocking overlapping repairs on the same item).
 */

type Handler = (args: Record<string, unknown>, ctx?: unknown) => Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent: WriteToolResult;
}>;

function fakeServer() {
    const tools = new Map<string, { schema: z.ZodObject; handler: Handler }>();
    const server = {
        registerTool(name: string, config: { inputSchema: z.ZodObject }, handler: Handler) {
            tools.set(name, { schema: config.inputSchema, handler });
        }
    };
    const call = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
        const tool = tools.get(name);
        if (tool === undefined) throw new Error(`no such tool: ${name}`);
        return tool.handler(
            tool.schema.parse(args) as Record<string, unknown>,
            signal === undefined ? undefined : { mcpReq: { signal } }
        );
    };
    return { server: server as never, call };
}

function gate() {
    let open = () => {};
    const opened = new Promise<void>(resolve => {
        open = resolve;
    });
    return { opened, open };
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
};

const fullPerms = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: true, destructive: true }
});

const writeContext = (perms: Partial<Record<ServiceId, AnyServiceConfig>>): WriteContext => ({
    permissions: permissionSourceFrom(instancesOf(perms)),
    confirm: new ConfirmTokens(),
    audit: WriteAudit.ephemeral(),
    library: { invalidate: vi.fn(), load: async () => ({ index: { search: () => [], all: () => [] }, degraded: [] }) } as unknown as LibraryLoader
});

const RETAG_FIXTURE = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures/lidarr/retag.json'), 'utf8')
) as Record<string, unknown>[];
const LIDARR_SETTINGS = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures/lidarr/config-metadataprovider.json'), 'utf8')
) as Record<string, unknown>;

describe('#30: Sonarr RenameFiles releases write lane while blocking same-series conflicts', () => {
    afterEach(() => vi.useRealTimers());

    function sonarrHarness(opts: { rotated?: boolean } = {}) {
        const renameGate = gate();
        const pass1Gate = gate();
        const pass2Gate = gate();
        let renamePosts = 0;
        let namingFormat = '{Series Title} - S{season:00}E{episode:00}';
        const formatHistory: string[] = [];
        const deletedFiles: number[][] = [];
        const deletedSeries: string[] = [];
        const updatedSeries: string[] = [];
        const scannedCommands: Record<string, unknown>[] = [];
        let renameStatus = 'queued';

        const series5Episodes = [
            { id: 101, seasonNumber: 1, episodeNumber: 1, episodeFileId: 11, monitored: false },
            { id: 102, seasonNumber: 1, episodeNumber: 2, episodeFileId: 12, monitored: false },
            { id: 103, seasonNumber: 1, episodeNumber: 3, episodeFileId: 0, monitored: false }
        ];
        const series5Files = [
            {
                path: '/tv/Show 1/Season 01/Show 1 - S01E01.mkv',
                relativePath: 'Season 01/Show 1 - S01E01.mkv',
                episodeFileId: 11,
                series: { id: 5, title: 'Show 1' },
                seasonNumber: 1,
                episodes: [{ id: 101 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            },
            {
                path: '/tv/Show 1/Season 01/Show 1 - S01E02.mkv',
                relativePath: 'Season 01/Show 1 - S01E02.mkv',
                episodeFileId: 12,
                series: { id: 5, title: 'Show 1' },
                seasonNumber: 1,
                episodes: [{ id: 102 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/series/5' && method === 'GET') {
                return jsonResponse({
                    id: 5,
                    title: 'Show 1',
                    year: 2020,
                    seriesType: 'standard',
                    monitored: true,
                    qualityProfileId: 1,
                    path: '/tv/Show 1',
                    tags: [],
                    seasons: [{ seasonNumber: 1, monitored: false }]
                });
            }
            if (url.pathname === '/api/v3/series/5' && method === 'PUT') {
                updatedSeries.push('5');
                return jsonResponse(body);
            }
            if (url.pathname === '/api/v3/series/5' && method === 'DELETE') {
                deletedSeries.push('5');
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v3/series/6' && method === 'GET') {
                return jsonResponse({
                    id: 6,
                    title: 'Show 2',
                    year: 2021,
                    seriesType: 'standard',
                    monitored: false,
                    qualityProfileId: 1,
                    path: '/tv/Show 2',
                    tags: [],
                    seasons: [{ seasonNumber: 1, monitored: false }]
                });
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse(series5Episodes);
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 201, seasonNumber: 1, episodeNumber: 1, episodeFileId: 21, monitored: false }]);
            }
            if (url.pathname === '/api/v3/episodefile' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse([
                    { id: 11, seasonNumber: 1, size: 1_000_000 },
                    { id: 12, seasonNumber: 1, size: 1_000_000 }
                ]);
            }
            if (url.pathname === '/api/v3/episodefile' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 21, seasonNumber: 1, size: 1_000_000 }]);
            }
            if (url.pathname === '/api/v3/episodefile/bulk' && method === 'DELETE') {
                deletedFiles.push((body?.episodeFileIds as number[]) ?? []);
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse(series5Files);
            }
            if (url.pathname === '/api/v3/rename' && url.searchParams.get('seriesId') === '5') {
                if (opts.rotated === true) {
                    if (renamePosts >= 2) return jsonResponse([]);
                    return jsonResponse([
                        { episodeFileId: 11, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E02.mkv' },
                        { episodeFileId: 12, existingPath: 'Season 01/Show 1 - S01E02.mkv', newPath: 'Season 01/Show 1 - S01E01.mkv' }
                    ]);
                }
                return jsonResponse([
                    { episodeFileId: 11, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E03.mkv' }
                ]);
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'GET') {
                return jsonResponse({ id: 1, standardEpisodeFormat: namingFormat });
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'PUT') {
                namingFormat = String(body?.standardEpisodeFormat ?? namingFormat);
                formatHistory.push(namingFormat);
                return jsonResponse(body);
            }
            if (url.pathname === '/api/v3/history') {
                return jsonResponse({ records: [] });
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') {
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST') {
                const name = String(body?.name ?? '');
                if (name === 'ManualImport') {
                    const files = (body?.files as { path?: string; episodeIds?: number[] }[]) ?? [];
                    for (const f of files) {
                        const file = series5Files.find(x => x.path === f.path);
                        for (const epId of f.episodeIds ?? []) {
                            const ep = series5Episodes.find(e => e.id === epId);
                            if (ep !== undefined && file !== undefined) ep.episodeFileId = file.episodeFileId;
                        }
                    }
                    return jsonResponse({ id: 10, name: 'ManualImport', status: 'queued' });
                }
                if (name === 'RenameFiles') {
                    renamePosts += 1;
                    return jsonResponse({ id: 40 + renamePosts, name: 'RenameFiles', status: 'queued' });
                }
                scannedCommands.push(body ?? {});
                return jsonResponse({ id: 90, name, status: 'queued' });
            }
            if (url.pathname === '/api/v3/command/10') {
                return jsonResponse({ id: 10, name: 'ManualImport', status: 'completed' });
            }
            if (url.pathname === '/api/v3/command/41') {
                if (opts.rotated === true) {
                    await pass1Gate.opened;
                    return jsonResponse({ id: 41, name: 'RenameFiles', status: 'completed', message: '2 selected episode files renamed for Show 1' });
                }
                await renameGate.opened;
                return jsonResponse({ id: 41, name: 'RenameFiles', status: renameStatus, message: '1 selected episode files renamed for Show 1' });
            }
            if (url.pathname === '/api/v3/command/42') {
                await pass2Gate.opened;
                return jsonResponse({ id: 42, name: 'RenameFiles', status: 'completed', message: '2 selected episode files renamed for Show 1' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const sonarr = new SonarrAdapter(fullPerms(8989), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ sonarr: fullPerms(8989) });
        const adapters: ServiceAdapter[] = [sonarr];
        registerImportDownload(server, ctx, adapters);
        registerDeleteEpisodeFiles(server, ctx, adapters);
        registerDeleteMedia(server, ctx, adapters);
        registerUpdateMedia(server, ctx, adapters);
        registerTriggerScan(server, ctx, adapters);

        return {
            call,
            renameGate,
            pass1Gate,
            pass2Gate,
            formatHistory,
            deletedFiles,
            deletedSeries,
            updatedSeries,
            scannedCommands,
            setRenameStatus: (s: string) => {
                renameStatus = s;
            },
            getRenamePosts: () => renamePosts,
            getNamingFormat: () => namingFormat
        };
    }

    it('releases the Sonarr lane while RenameFiles waits past 30s, allows writes to another series, and blocks same-series direct REST writes', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = sonarrHarness();

        // Preview both the remap on series 5 and a delete_episode_files on series 5 BEFORE remap starts.
        const remapArgs = {
            service: 'sonarr',
            action: 'remap',
            id: '5',
            reassignments: [{ path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 3 }]
        };
        const remapPreview = await h.call('import_download', remapArgs);
        const deleteSamePreview = await h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 });
        const deleteOtherPreview = await h.call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 });

        // Start remap confirm: ManualImport completes immediately and RenameFiles (id 41) blocks on renameGate.
        const remapRun = h.call('import_download', { ...remapArgs, confirm: remapPreview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(1));

        // Even past 30s, the Sonarr lane is free: deleting files on a DIFFERENT series (6) applies immediately.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await h.call('delete_episode_files', {
            service: 'sonarr',
            id: '6',
            season: 1,
            confirm: deleteOtherPreview.structuredContent.confirm_token
        });
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21]]);

        // Confirming the earlier delete_episode_files token for the SAME series (5) is refused without spending its token.
        await expect(
            h.call('delete_episode_files', {
                service: 'sonarr',
                id: '5',
                season: 1,
                confirm: deleteSamePreview.structuredContent.confirm_token
            })
        ).rejects.toThrow(/RenameFiles command \(command 41\) queued or running for series 5/);
        expect(h.deletedFiles).toEqual([[21]]);

        // Fresh previews on series 5 for delete_episode_files, delete_media, update_media, remap, and trigger_scan are also refused.
        await expect(h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('delete_media', { service: 'sonarr', id: '5', delete_files: true })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('update_media', { service: 'sonarr', id: '5', monitored: false })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('import_download', remapArgs)).rejects.toThrow(/RenameFiles/);
        await expect(h.call('trigger_scan', { service: 'sonarr', id: '5', action: 'rename' })).rejects.toThrow(/RenameFiles/);

        // Once RenameFiles settles, remap finishes and the unspent delete_episode_files token on series 5 applies cleanly.
        h.setRenameStatus('completed');
        h.renameGate.open();
        const remapDone = await remapRun;
        expect(remapDone.structuredContent.applied).toBe(true);

        const sameAfter = await h.call('delete_episode_files', {
            service: 'sonarr',
            id: '5',
            season: 1,
            confirm: deleteSamePreview.structuredContent.confirm_token
        });
        expect(sameAfter.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21], [11, 12]]);
    });

    it('holds the lane during pass 1 of a rotated rename while the marker format is live, then releases the lane for pass 2 while guarding series 5', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = sonarrHarness({ rotated: true });

        const remapArgs = {
            service: 'sonarr',
            action: 'remap',
            id: '5',
            reassignments: [
                { path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 },
                { path: 'Season 01/Show 1 - S01E02.mkv', season: 1, episode: 1 }
            ]
        };
        const remapPreview = await h.call('import_download', remapArgs);
        const deleteOtherPreview = await h.call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 });

        // Start rotated remap: pauses inside pass 1 (marker format is active!).
        const remapRun = h.call('import_download', { ...remapArgs, confirm: remapPreview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(1));
        expect(h.getNamingFormat().endsWith(RENAME_MARKER)).toBe(true);

        // Start a write on series 6 while pass 1 is still active: it MUST wait in the lane while the temporary format is live.
        let otherSettled = false;
        const otherRun = h
            .call('delete_episode_files', {
                service: 'sonarr',
                id: '6',
                season: 1,
                confirm: deleteOtherPreview.structuredContent.confirm_token
            })
            .then(res => {
                otherSettled = true;
                return res;
            });
        await flush();
        expect(otherSettled).toBe(false);

        // Let pass 1 finish: format is restored, pass 2 (id 42) is posted, and the lane is released while pass 2 waits!
        h.pass1Gate.open();
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(2));
        expect(h.getNamingFormat().endsWith(RENAME_MARKER)).toBe(false);

        // Even past 30s with pass 2 still waiting, series 6's write completes immediately.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await otherRun;
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21]]);

        // Same-series delete_episode_files is still refused while pass 2 is waiting.
        await expect(h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 })).rejects.toThrow(
            /RenameFiles command \(command 42\) queued or running for series 5/
        );

        // Let pass 2 finish: remap completes and same-series preview succeeds again.
        h.pass2Gate.open();
        const remapDone = await remapRun;
        expect(remapDone.structuredContent.applied).toBe(true);
        const samePreview = await h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 });
        expect(samePreview.structuredContent.confirm_token).toBeDefined();
    });
});

describe('#30: Lidarr RetagFiles releases write lane while blocking a second retag on the same artist', () => {
    afterEach(() => vi.useRealTimers());

    function lidarrHarness(opts: { omitCommandId?: boolean } = {}) {
        const retag101Gate = gate();
        let command41Status = 'queued';
        let command41Fail = false;
        let commandList: unknown[] = [{ id: 99, name: 'RetagFiles', status: 'queued', body: { artistId: 101 } }];
        let commandListFail = false;
        let retagPosts = 0;
        const postedArtists: number[] = [];
        let retag101Done = false;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v1/artist/101') {
                return jsonResponse({ id: 101, artistName: 'Artist 1', monitored: true, qualityProfileId: 1, metadataProfileId: 1, tags: [] });
            }
            if (url.pathname === '/api/v1/artist/202') {
                return jsonResponse({ id: 202, artistName: 'Artist 2', monitored: true, qualityProfileId: 1, metadataProfileId: 1, tags: [] });
            }
            if (url.pathname === '/api/v1/config/metadataprovider') {
                return jsonResponse({ ...LIDARR_SETTINGS, scrubAudioTags: true });
            }
            if (url.pathname === '/api/v1/retag') {
                const artistId = url.searchParams.get('artistId');
                const albumId = url.searchParams.get('albumId');
                if (artistId === '101') return jsonResponse(retag101Done ? [] : RETAG_FIXTURE);
                if (artistId === '202') return jsonResponse(albumId !== null ? [] : RETAG_FIXTURE.map(r => ({ ...r, trackFileId: Number(r.trackFileId) + 1000, albumId: 202 })));
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                retagPosts += 1;
                const artistId = Number(body?.artistId ?? 0);
                postedArtists.push(artistId);
                if (artistId === 101 && opts.omitCommandId === true) {
                    return jsonResponse({ name: 'RetagFiles', status: 'queued' });
                }
                return jsonResponse({ id: artistId === 101 ? 41 : 42, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') {
                if (commandListFail) return jsonResponse({ message: 'unavailable' }, 500);
                return jsonResponse(commandList);
            }
            if (url.pathname === '/api/v1/command/41') {
                await retag101Gate.opened;
                if (command41Fail) return jsonResponse({ message: 'boom' }, 500);
                if (command41Status === '404') return jsonResponse({ message: 'not found' }, 404);
                return jsonResponse({ id: 41, name: 'RetagFiles', status: command41Status });
            }
            if (url.pathname === '/api/v1/command/42') {
                return jsonResponse({ id: 42, name: 'RetagFiles', status: 'completed' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const adapter = new LidarrAdapter(fullPerms(8686), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ lidarr: fullPerms(8686) });
        const instant: RepairTiming = { pollMs: 0, waitMs: 0, sleep: async () => {} };
        registerFixMetadata(server, ctx, {}, ctx.library, instant, undefined, [adapter]);
        registerDeleteMedia(server, ctx, [adapter]);
        registerUpdateMedia(server, ctx, [adapter]);
        registerTriggerScan(server, ctx, [adapter]);

        return {
            call,
            retag101Gate,
            postedArtists,
            getRetagPosts: () => retagPosts,
            setCommand41Status: (s: string) => {
                command41Status = s;
            },
            setCommand41Fail: (v: boolean) => {
                command41Fail = v;
            },
            setCommandList: (rows: unknown[]) => {
                commandList = rows;
            },
            setCommandListFail: (v: boolean) => {
                commandListFail = v;
            },
            setRetag101Done: (v: boolean) => {
                retag101Done = v;
            }
        };
    }

    it('releases the Lidarr lane for other artists while refusing a second retag or destructive REST write on the same artist', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = lidarrHarness();

        // Two separate previews for artist 101 BEFORE the first confirm runs, plus one for artist 202.
        const preview101A = await h.call('fix_metadata', { id: 'lidarr:101' });
        const preview101B = await h.call('fix_metadata', { id: 'lidarr:101' });
        const preview202 = await h.call('fix_metadata', { id: 'lidarr:202' });

        // Confirm first retag on artist 101: posts RetagFiles (41) and pauses while polling.
        const firstRun = h.call('fix_metadata', { id: 'lidarr:101', confirm: preview101A.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRetagPosts()).toBe(1));

        // Past 30s, artist 202's retag applies immediately without waiting for artist 101.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await h.call('fix_metadata', { id: 'lidarr:202', confirm: preview202.structuredContent.confirm_token });
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.postedArtists).toEqual([101, 202]);

        // Confirming the second token for artist 101 is refused, leaves token B unspent, and NEVER posts a second RetagFiles for 101!
        await expect(
            h.call('fix_metadata', { id: 'lidarr:101', confirm: preview101B.structuredContent.confirm_token })
        ).rejects.toThrow(/RetagFiles command \(command 41\) queued or running for artist 101/);
        expect(h.postedArtists).toEqual([101, 202]);

        // Fresh previews on artist 101 for fix_metadata, delete_media, update_media, and trigger_scan are also refused.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('delete_media', { service: 'lidarr', id: '101', delete_files: true })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('update_media', { service: 'lidarr', id: '101', monitored: false })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('trigger_scan', { service: 'lidarr', id: '101', action: 'rename' })).rejects.toThrow(/RetagFiles/);

        // Once command 41 settles, artist 101 finishes and a subsequent preview sees nothing left to retag.
        h.setCommand41Status('completed');
        h.setRetag101Done(true);
        h.retag101Gate.open();
        const firstDone = await firstRun;
        expect(firstDone.structuredContent.applied).toBe(true);
        expect(firstDone.structuredContent.result).toMatchObject({ verified: true });

        const after = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(after.structuredContent.noop).toBe(true);
    });

    it('keeps blocking a second retag after a polling timeout while Lidarr still reports queued/started, then clears once settled', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const h = lidarrHarness();
        h.retag101Gate.open();

        const preview = await h.call('fix_metadata', { id: 'lidarr:101' });
        const run = h.call('fix_metadata', { id: 'lidarr:101', confirm: preview.structuredContent.confirm_token });

        // Advance past COMMAND_WAIT_MS while command 41 remains queued so wait() settles as unsettled.
        await vi.advanceTimersByTimeAsync(COMMAND_WAIT_MS + 2_000);
        const timedOut = await run;
        expect(timedOut.structuredContent.result).toMatchObject({ verified: false, status: 'unknown', commandId: 41 });

        // Still queued -> refused.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command \(command 41\) queued or running/);

        // Started -> still refused.
        h.setCommand41Status('started');
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command \(command 41\) queued or running/);

        // Status endpoint fails -> fail closed.
        h.setCommand41Fail(true);
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);
        h.setCommand41Fail(false);

        // Command pruned (404) or completed -> guard clears and preview proceeds!
        h.setCommand41Status('404');
        h.setRetag101Done(true);
        const cleared = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(cleared.structuredContent.noop).toBe(true);
    });

    it('guards an unsettled RetagFiles with no commandId via live /command listing until no matching command is active', async () => {
        const h = lidarrHarness({ omitCommandId: true });
        const preview = await h.call('fix_metadata', { id: 'lidarr:101' });
        const unsettled = await h.call('fix_metadata', { id: 'lidarr:101', confirm: preview.structuredContent.confirm_token });
        expect(unsettled.structuredContent.result).toMatchObject({ verified: false, status: 'unknown' });

        // Live /command still lists RetagFiles queued for artist 101 -> refused.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command queued or running for artist 101/);

        // Live /command fails -> fail closed.
        h.setCommandListFail(true);
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);
        h.setCommandListFail(false);

        // Live /command shows RetagFiles completed -> guard clears.
        h.setCommandList([{ id: 99, name: 'RetagFiles', status: 'completed', body: { artistId: 101 } }]);
        h.setRetag101Done(true);
        const cleared = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(cleared.structuredContent.noop).toBe(true);
    });
});

describe('#32: grab_release releases write lane during slow searches while guarding *arr cache overwrites and magnet duplicates', () => {
    afterEach(() => vi.useRealTimers());

    function radarrGrabHarness() {
        // Simulates Radarr's own ReleaseCache: key = `${indexerId}:${guid}` -> movieId of the search that populated it.
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const searchLog: string[] = [];
        const deletedMovies: string[] = [];

        type SearchBehavior = (movieId: string) => Promise<Response>;
        let onSearch: SearchBehavior = async movieId =>
            jsonResponse([
                {
                    guid: `guid-movie-${movieId}`,
                    indexerId: 3,
                    indexer: 'Indexer 1',
                    title: `Movie.${movieId}.1080p-GROUP`,
                    protocol: 'usenet',
                    rejected: false,
                    rejections: []
                }
            ]);

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                searchLog.push(movieId);
                const res = await onSearch(movieId);
                if (res.ok) {
                    const rows = (await res.clone().json()) as { guid?: string; indexerId?: number }[];
                    for (const row of rows) {
                        if (typeof row.guid === 'string' && typeof row.indexerId === 'number') {
                            arrCache.set(`${row.indexerId}:${row.guid}`, movieId);
                        }
                    }
                }
                return res;
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'GET') {
                const id = url.pathname.split('/').at(-1) ?? '1';
                return jsonResponse({ id: Number(id), title: `Movie ${id}`, year: 2020, sizeOnDisk: 1_000_000, monitored: true });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'DELETE') {
                const id = url.pathname.split('/').at(-1) ?? '1';
                deletedMovies.push(id);
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const radarr = new RadarrAdapter(fullPerms(7878), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ radarr: fullPerms(7878) });
        registerGrabRelease(server, ctx, [radarr]);
        registerDeleteMedia(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        return {
            call,
            grabbedMappings,
            searchLog,
            deletedMovies,
            arrCache,
            setOnSearch: (fn: SearchBehavior) => {
                onSearch = fn;
            }
        };
    }

    it('lets another write and a disjoint concurrent grab proceed past 30s without unnecessary re-searches', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = radarrGrabHarness();

        // Preview two disjoint grabs and an unrelated delete_media on the same Radarr.
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3 });
        const p2 = await h.call('grab_release', { service: 'radarr', id: '2', guid: 'guid-movie-2', indexer_id: 3 });
        const pDel = await h.call('delete_media', { service: 'radarr', id: '9', delete_files: false });
        h.searchLog.length = 0;

        const g1 = gate();
        const g2 = gate();
        h.setOnSearch(async movieId => {
            if (movieId === '1') await g1.opened;
            if (movieId === '2') await g2.opened;
            return jsonResponse([
                { guid: `guid-movie-${movieId}`, indexerId: 3, indexer: 'Indexer 1', title: `Movie.${movieId}.1080p`, protocol: 'usenet', rejected: false, rejections: [] }
            ]);
        });

        // Start both slow grab confirms concurrently.
        const run1 = h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        const run2 = h.call('grab_release', { service: 'radarr', id: '2', guid: 'guid-movie-2', indexer_id: 3, confirm: p2.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Past 30s, delete_media on movie 9 applies immediately because neither grab holds the write lane.
        await vi.advanceTimersByTimeAsync(31_000);
        const delDone = await h.call('delete_media', { service: 'radarr', id: '9', delete_files: false, confirm: pDel.structuredContent.confirm_token });
        expect(delDone.structuredContent.applied).toBe(true);
        expect(h.deletedMovies).toEqual(['9']);

        // Release both searches: neither returned the other's guid, so neither re-searches.
        g1.open();
        g2.open();
        const [r1, r2] = await Promise.all([run1, run2]);
        expect(r1.structuredContent.applied).toBe(true);
        expect(r2.structuredContent.applied).toBe(true);
        expect(h.searchLog).toEqual(['1', '2']);
        expect(h.grabbedMappings).toEqual([
            { guid: 'guid-movie-1', indexerId: 3, cachedForMovie: '1' },
            { guid: 'guid-movie-2', indexerId: 3, cachedForMovie: '2' }
        ]);
    });

    it('detects *arr cache overwrite when two concurrent grabs for different items share a release and re-searches exclusively before POST', async () => {
        const h = radarrGrabHarness();
        const sharedRelease = [
            { guid: 'shared-pack-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.Pack.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        h.setOnSearch(async () => jsonResponse(sharedRelease));

        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-pack-guid', indexer_id: 3 });
        const p2 = await h.call('grab_release', { service: 'radarr', id: '2', guid: 'shared-pack-guid', indexer_id: 3 });
        h.searchLog.length = 0;

        // First search for movie 1 returns first, then movie 2 overwrites Radarr's cache with movie 2!
        const g1 = gate();
        const g2 = gate();
        let m1Calls = 0;
        let m2Calls = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1Calls === 1) await g1.opened;
            if (movieId === '2' && ++m2Calls === 1) await g2.opened;
            return jsonResponse(sharedRelease);
        });

        const run1 = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-pack-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        const run2 = h.call('grab_release', { service: 'radarr', id: '2', guid: 'shared-pack-guid', indexer_id: 3, confirm: p2.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Movie 1 finishes its initial search first, then Movie 2 finishes and overwrites arrCache with '2'.
        g1.open();
        await flush();
        g2.open();

        const [r1, r2] = await Promise.all([run1, run2]);
        expect(r1.structuredContent.applied).toBe(true);
        expect(r2.structuredContent.applied).toBe(true);

        // Both grabs MUST have landed against their OWN movie's mapping in Radarr's cache!
        expect(h.grabbedMappings).toEqual([
            { guid: 'shared-pack-guid', indexerId: 3, cachedForMovie: '1' },
            { guid: 'shared-pack-guid', indexerId: 3, cachedForMovie: '2' }
        ]);
        // Each grab re-searched exclusively before its POST.
        expect(m1Calls).toBe(2);
        expect(m2Calls).toBe(2);
    });

    it('detects cache overwrite from a concurrent get_releases even when that search arrives back first, and also on a failed concurrent search', async () => {
        const h = radarrGrabHarness();
        const sharedRelease = [
            { guid: 'shared-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        h.setOnSearch(async () => jsonResponse(sharedRelease));

        // Case A: get_releases for movie 2 starts after movie 1's confirm search starts,
        // and arrives back BEFORE movie 1's response (reverse arrival order!).
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3 });
        h.searchLog.length = 0;

        const m1Gate = gate();
        const m2Gate = gate();
        let m1Calls = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1Calls === 1) {
                await m1Gate.opened;
                // Simulate server-side race: movie 2 actually wrote Radarr's cache AFTER movie 1 on the server,
                // even though movie 2's HTTP response reached arr-mcp first.
                const res = jsonResponse(sharedRelease);
                return res;
            }
            if (movieId === '2') await m2Gate.opened;
            return jsonResponse(sharedRelease);
        });

        const grabRun = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1']));

        const readRun = h.call('get_releases', { service: 'radarr', id: '2' });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Movie 2 returns BEFORE movie 1!
        m2Gate.open();
        await readRun;
        m1Gate.open();

        const doneA = await grabRun;
        expect(doneA.structuredContent.applied).toBe(true);
        // Must have re-searched movie 1 exclusively despite movie 1 returning last!
        expect(m1Calls).toBe(2);
        expect(h.grabbedMappings[0]).toEqual({ guid: 'shared-guid', indexerId: 3, cachedForMovie: '1' });

        // Case B: a concurrent different-scope search fails after starting (unknown cache impact) -> forces exclusive re-search!
        const p1b = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3 });
        h.searchLog.length = 0;
        const m1GateB = gate();
        let m1CallsB = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1CallsB === 1) await m1GateB.opened;
            if (movieId === '2') return jsonResponse({ message: 'indexer blew up' }, 500);
            return jsonResponse(sharedRelease);
        });

        const grabRunB = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3, confirm: p1b.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1']));

        await expect(h.call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow();
        m1GateB.open();

        const doneB = await grabRunB;
        expect(doneB.structuredContent.applied).toBe(true);
        expect(m1CallsB).toBe(2);
    });

    it('cancelling a grab_release confirm during its slow search leaves the token unspent and posts nothing', async () => {
        const h = radarrGrabHarness();
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3 });

        const searchGate = gate();
        let firstConfirmSearch = true;
        h.setOnSearch(async movieId => {
            if (firstConfirmSearch) {
                firstConfirmSearch = false;
                await searchGate.opened;
            }
            return jsonResponse([
                { guid: `guid-movie-${movieId}`, indexerId: 3, indexer: 'Indexer 1', title: `Movie.${movieId}.1080p`, protocol: 'usenet', rejected: false, rejections: [] }
            ]);
        });

        const abort = new AbortController();
        const cancelled = h.call(
            'grab_release',
            { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token },
            abort.signal
        );
        await flush();
        abort.abort();
        searchGate.open();

        await expect(cancelled).rejects.toThrow(/Not applied: the request was cancelled while searching for releases/);
        expect(h.grabbedMappings).toHaveLength(0);

        // Token is still unspent and succeeds on retry.
        const retry = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        expect(retry.structuredContent.applied).toBe(true);
        expect(h.grabbedMappings).toHaveLength(1);
    });

    it('keeps concurrent magnet grabs serialized in the client lane so duplicate checks do not race (qBittorrent and Deluge)', async () => {
        const hash = '0123456789abcdef0123456789abcdef01234567';
        const magnet = `magnet:?xt=urn:btih:${hash}&dn=Example`;

        // qBittorrent: first add blocks between torrents/info (duplicate check) and torrents/add!
        let qbHasTorrent = false;
        let qbAdds = 0;
        const qbAddGate = gate();
        const qbFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname === '/api/v2/auth/login') {
                return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc; Path=/' } });
            }
            if (url.pathname === '/api/v2/torrents/info') {
                return jsonResponse(qbHasTorrent ? [{ hash, name: 'Example' }] : []);
            }
            if (url.pathname === '/api/v2/torrents/add' && init?.method === 'POST') {
                qbAdds += 1;
                if (qbAdds === 1) await qbAddGate.opened;
                qbHasTorrent = true;
                return new Response('Ok.', { status: 200 });
            }
            return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch;

        const qbConfig = {
            url: 'http://192.0.2.10:8080',
            username: 'u',
            password: 'p',
            timeout_ms: 10_000,
            permissions: { safe_write: true, destructive: false }
        } as unknown as AnyServiceConfig;
        const qb = new QbittorrentAdapter(qbConfig as never, qbFetch);
        const { server: qbServer, call: qbCall } = fakeServer();
        registerGrabRelease(qbServer, writeContext({ qbittorrent: qbConfig }), [qb]);

        const qbP1 = await qbCall('grab_release', { service: 'qbittorrent', magnet });
        const qbP2 = await qbCall('grab_release', { service: 'qbittorrent', magnet });
        const qbR1 = qbCall('grab_release', { service: 'qbittorrent', magnet, confirm: qbP1.structuredContent.confirm_token });
        const qbR2 = qbCall('grab_release', { service: 'qbittorrent', magnet, confirm: qbP2.structuredContent.confirm_token });

        // Second confirm must wait in the lane while first add is in flight.
        await vi.waitFor(() => expect(qbAdds).toBe(1));
        await flush();
        expect(qbAdds).toBe(1);

        qbAddGate.open();
        const [qbDone1, qbDone2] = await Promise.all([qbR1, qbR2]);
        expect(qbDone1.structuredContent.applied).toBe(true);
        expect(qbDone2.structuredContent.applied).toBe(false);
        expect(qbDone2.structuredContent.noop).toBe(true);

        // Deluge: same serialization guarantee for duplicate check before core.add_torrent_magnet.
        let delugeHasTorrent = false;
        let delugeAdds = 0;
        const delugeGate = gate();
        const delugeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
            if (body.method === 'auth.login') {
                return new Response(JSON.stringify({ id: body.id, result: true, error: null }), {
                    headers: { 'content-type': 'application/json', 'set-cookie': '_session_id=xyz; Path=/' }
                });
            }
            if (body.method === 'web.connected') return jsonResponse({ id: body.id, result: true, error: null });
            if (body.method === 'core.get_torrent_status') {
                return jsonResponse({ id: body.id, result: delugeHasTorrent ? { name: 'Example' } : {}, error: null });
            }
            if (body.method === 'core.add_torrent_magnet') {
                delugeAdds += 1;
                if (delugeAdds === 1) await delugeGate.opened;
                delugeHasTorrent = true;
                return jsonResponse({ id: body.id, result: hash, error: null });
            }
            return jsonResponse({ id: body.id, result: null, error: null });
        }) as unknown as typeof fetch;

        const delugeConfig = {
            url: 'http://192.0.2.10:8112',
            password: 'p',
            timeout_ms: 10_000,
            permissions: { safe_write: true, destructive: false }
        } as unknown as AnyServiceConfig;
        const deluge = new DelugeAdapter(delugeConfig as never, delugeFetch);
        const { server: dServer, call: dCall } = fakeServer();
        registerGrabRelease(dServer, writeContext({ deluge: delugeConfig }), [deluge]);

        const dP1 = await dCall('grab_release', { service: 'deluge', magnet });
        const dP2 = await dCall('grab_release', { service: 'deluge', magnet });
        const dR1 = dCall('grab_release', { service: 'deluge', magnet, confirm: dP1.structuredContent.confirm_token });
        const dR2 = dCall('grab_release', { service: 'deluge', magnet, confirm: dP2.structuredContent.confirm_token });

        await vi.waitFor(() => expect(delugeAdds).toBe(1));
        await flush();
        expect(delugeAdds).toBe(1);

        delugeGate.open();
        const [dDone1, dDone2] = await Promise.all([dR1, dR2]);
        expect(dDone1.structuredContent.applied).toBe(true);
        expect(dDone2.structuredContent.applied).toBe(false);
        expect(dDone2.structuredContent.noop).toBe(true);
        // Deluge's second confirm saw the torrent in core.get_torrents_status and never called core.add_torrent_magnet a second time.
        expect(delugeAdds).toBe(1);
    });
});

describe('#32: fix_metadata read-back releases media-server write lane while blocking overlapping repairs of the same item', () => {
    afterEach(() => vi.useRealTimers());

    function plexHarness() {
        const readBackGate = gate();
        let repairCount10 = 0;
        let repairCount20 = 0;
        let item10Fixed = false;
        let item20Fixed = false;
        let watchedMarked = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';

            if (url.pathname === '/library/metadata/10/allLeaves') {
                if (repairCount10 > 0 && !item10Fixed) await readBackGate.opened;
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            {
                                type: 'episode',
                                ratingKey: '101',
                                parentIndex: 1,
                                index: item10Fixed ? 2 : 1,
                                title: item10Fixed ? 'Episode Two' : 'Wrong Title',
                                Media: [{ Part: [{ file: '/tv/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv' }] }]
                            }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/20/allLeaves') {
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            {
                                type: 'episode',
                                ratingKey: '201',
                                parentIndex: 1,
                                index: item20Fixed ? 3 : 1,
                                title: item20Fixed ? 'Episode Three' : 'Wrong Title',
                                Media: [{ Part: [{ file: '/tv/Show 2/Season 01/Show 2 - S01E03 - Episode Three.mkv' }] }]
                            }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') {
                repairCount10 += 1;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/library/metadata/20/refresh' && method === 'PUT') {
                repairCount20 += 1;
                item20Fixed = true;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/:/scrobble') {
                watchedMarked += 1;
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const plexConfig = {
            url: 'http://192.0.2.10:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const plex = new PlexAdapter(plexConfig as never, impl);
        const mergedItems = [
            { kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } },
            { kind: 'series', title: 'Show 2', ids: {}, media_servers: { plex: { itemId: '20' } }, playback: { service: 'plex', itemId: '20' } }
        ];
        const loader = {
            load: async () => ({
                index: {
                    all: () => mergedItems,
                    search: (q: string) => mergedItems.filter(m => m.title.toLowerCase().includes(q.toLowerCase())),
                    searchRanked: (q: string) =>
                        mergedItems
                            .filter(m => m.title.toLowerCase().includes(q.toLowerCase()))
                            .map(item => ({ item, score: 1 }))
                },
                degraded: []
            }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;

        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ plex: plexConfig })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const servers = { primary: { adapter: plex, identity } };
        const { server, call } = fakeServer();
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 30_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        registerFixMetadata(server, ctx, servers, loader, timing);

        return {
            call,
            readBackGate,
            setItem10Fixed: (v: boolean) => {
                item10Fixed = v;
            },
            getRepairCount10: () => repairCount10,
            getRepairCount20: () => repairCount20,
            getWatchedMarked: () => watchedMarked
        };
    }

    it('releases the Plex lane during read-back past 30s while refusing overlapping repairs of the same item by id or query', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = plexHarness();

        // Preview two tokens for Show 1 (item 10) and one for Show 2 (item 20) BEFORE repair starts.
        const p10A = await h.call('fix_metadata', { id: 'plex:10' });
        const p10B = await h.call('fix_metadata', { id: 'plex:10' });
        const p20 = await h.call('fix_metadata', { id: 'plex:20' });

        // Start Show 1 repair: PUT /refresh runs in the lane, then read-back blocks on readBackGate in afterWrite.
        const run10 = h.call('fix_metadata', { id: 'plex:10', confirm: p10A.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRepairCount10()).toBe(1));

        // Past 30s, a repair on a DIFFERENT item (Show 2) enters the lane and succeeds immediately!
        await vi.advanceTimersByTimeAsync(31_000);
        const run20 = h.call('fix_metadata', { id: 'plex:20', confirm: p20.structuredContent.confirm_token });
        await vi.advanceTimersByTimeAsync(6_000);
        const done20 = await run20;
        expect(done20.structuredContent.applied).toBe(true);
        expect(done20.structuredContent.result).toMatchObject({ verified: true });
        expect(h.getRepairCount20()).toBe(1);

        // A second confirm on Show 1 (by id) is REFUSED without spending token B or sending a second refresh!
        await expect(
            h.call('fix_metadata', { id: 'plex:10', confirm: p10B.structuredContent.confirm_token })
        ).rejects.toThrow(/still settling a fix_metadata repair/);
        expect(h.getRepairCount10()).toBe(1);

        // Fresh previews on Show 1 by id AND by query are also refused while read-back is settling.
        await expect(h.call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/still settling a fix_metadata repair/);
        await expect(h.call('fix_metadata', { query: 'Show 1' })).rejects.toThrow(/still settling a fix_metadata repair/);

        // Let Show 1's read-back finish: improvement holds across two reads, guard clears.
        h.setItem10Fixed(true);
        h.readBackGate.open();
        await vi.advanceTimersByTimeAsync(6_000);
        const done10 = await run10;
        expect(done10.structuredContent.applied).toBe(true);
        expect(done10.structuredContent.result).toMatchObject({ verified: true });

        // Now Show 1 is no longer guarded and a subsequent preview sees nothing left to repair (no-op).
        const after10 = await h.call('fix_metadata', { id: 'plex:10' });
        expect(after10.structuredContent.noop).toBe(true);
    });

    it('guards Emby and Jellyfin read-back the same way while allowing independent servers to repair concurrently', async () => {
        const jfId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const embyGate = gate();
        const jfGate = gate();
        let embyRefreshes = 0;
        let jfRefreshes = 0;
        let embyFixed = false;
        let jfFixed = false;

        const embyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/Shows/10/Episodes') {
                if (embyRefreshes > 0 && !embyFixed) await embyGate.opened;
                return jsonResponse({
                    Items: [
                        {
                            Id: 'e1',
                            Name: embyFixed ? 'Episode Two' : 'Wrong Title',
                            ParentIndexNumber: 1,
                            IndexNumber: embyFixed ? 2 : 1,
                            Path: '/tv/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv',
                            LockData: false,
                            LockedFields: []
                        }
                    ]
                });
            }
            if (url.pathname === '/Items/10/Refresh' && method === 'POST') {
                embyRefreshes += 1;
                return new Response(null, { status: 204 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const jfFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === `/Shows/${jfId}/Episodes`) {
                if (jfRefreshes > 0 && !jfFixed) await jfGate.opened;
                return jsonResponse({
                    Items: [
                        {
                            Id: 'e1',
                            Name: jfFixed ? 'Episode Two' : 'Wrong Title',
                            ParentIndexNumber: 1,
                            IndexNumber: jfFixed ? 2 : 1,
                            Path: '/tv/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv',
                            LockData: false,
                            LockedFields: []
                        }
                    ]
                });
            }
            if (url.pathname === `/Items/${jfId}/Refresh` && method === 'POST') {
                jfRefreshes += 1;
                return new Response(null, { status: 204 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const embyCfg = { ...fullPerms(8097), allow_other_users: false } as unknown as AnyServiceConfig;
        const jfCfg = { ...fullPerms(8096), allow_other_users: false } as unknown as AnyServiceConfig;
        const emby = new EmbyAdapter(embyCfg as never, embyFetch);
        const jf = new JellyfinAdapter(jfCfg as never, jfFetch);
        const merged = [
            {
                kind: 'series',
                title: 'Show 1',
                ids: {},
                media_servers: { emby: { itemId: '10' }, jellyfin: { itemId: jfId } },
                playback: { service: 'emby', itemId: '10' }
            }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ emby: embyCfg, jellyfin: jfCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: 'u1', name: 'user1' }) } as unknown as IdentityResolver;
        const servers = { primary: { adapter: emby, identity }, secondary: { adapter: jf, identity } };
        const { server, call } = fakeServer();
        const instant: RepairTiming = { pollMs: 0, waitMs: 0, sleep: async () => {} };
        registerFixMetadata(server, ctx, servers, loader, instant);

        const pEmby = await call('fix_metadata', { id: 'emby:10' });
        const pJf = await call('fix_metadata', { id: `jellyfin:${jfId}` });

        // Start Emby repair: pauses in read-back.
        const runEmby = call('fix_metadata', { id: 'emby:10', confirm: pEmby.structuredContent.confirm_token });
        await vi.waitFor(() => expect(embyRefreshes).toBe(1));

        // Overlapping Emby repair for item 10 is refused.
        await expect(call('fix_metadata', { id: 'emby:10' })).rejects.toThrow(/still settling a fix_metadata repair/);

        // Jellyfin repair proceeds concurrently without being blocked by Emby!
        const runJf = call('fix_metadata', { id: `jellyfin:${jfId}`, confirm: pJf.structuredContent.confirm_token });
        await vi.waitFor(() => expect(jfRefreshes).toBe(1));
        await expect(call('fix_metadata', { id: `jellyfin:${jfId.toUpperCase()}` })).rejects.toThrow(/still settling a fix_metadata repair/);

        embyFixed = true;
        jfFixed = true;
        embyGate.open();
        jfGate.open();

        const [doneEmby, doneJf] = await Promise.all([runEmby, runJf]);
        expect(doneEmby.structuredContent.applied).toBe(true);
        expect(doneJf.structuredContent.applied).toBe(true);

        // Both guards cleared cleanly.
        expect((await call('fix_metadata', { id: 'emby:10' })).structuredContent.noop).toBe(true);
        expect((await call('fix_metadata', { id: `jellyfin:${jfId}` })).structuredContent.noop).toBe(true);
    });
});
