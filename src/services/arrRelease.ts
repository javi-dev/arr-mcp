import { AsyncLocalStorage } from 'node:async_hooks';
import { sanitizeGuid, fencer } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { ServiceError } from '../core/errors.ts';
import { arrItemId } from './arrCommands.ts';
import { protocolName } from './arrRecord.ts';
import type { ReleaseCandidate, ReleaseScope } from './types.ts';

/**
 * `/release` (`/api/v3` on Radarr and Sonarr, `/api/v1` on Lidarr) polls every
 * configured indexer synchronously. A live capture measured a Radarr movie
 * search at 0.5s but a Sonarr season search at 14.3s, and a cold search across
 * more indexers, or a longer season, runs longer still. The adapter-wide
 * HTTP timeout (10s default) would cut that off, so this call gets its own,
 * generous one: bounded so a dead indexer does not hang forever, but not so
 * tight that a real search gets mistaken for one.
 */
export const RELEASE_SEARCH_TIMEOUT_MS = 120_000;

type ReleaseCacheState = {
    seq: number;
    activeSearches: number;
    exclusive: boolean;
    exclusiveWaiters: Set<() => void>;
    searchWaiters: Set<() => void>;
    /** Active `grab_release` confirms on this instance, mapped to the seq taken before their search started. */
    pendingGrabs: Map<symbol, number>;
    /** `${indexerId}\0${guid}` -> (scope query -> latest completed seq that returned that release). */
    writes: Map<string, Map<string, number>>;
    /** Scope query -> latest seq of a search that failed after starting and may still have populated the *arr cache. */
    unknownWrites: Map<string, number>;
};

/**
 * Per-instance coordination for *arr release searches and grabs (#32).
 *
 * Radarr, Sonarr, Whisparr and Lidarr cache the release decision from their
 * latest `/release` search keyed by `(indexerId, guid)` and grab from that
 * cache on `POST /release`. Running slow searches outside the instance's write
 * lane lets unrelated writes and concurrent grabs proceed, while this guard
 * ensures a grab never posts against a cache entry overwritten by a concurrent
 * search for a different item.
 */
const releaseCaches = new Map<string, ReleaseCacheState>();
const exclusiveHolder = new AsyncLocalStorage<string>();

const releaseKey = (indexerId: number, guid: string): string => `${indexerId}\0${guid}`;

function getReleaseCache(service: string): ReleaseCacheState {
    let state = releaseCaches.get(service);
    if (state === undefined) {
        state = {
            seq: 0,
            activeSearches: 0,
            exclusive: false,
            exclusiveWaiters: new Set(),
            searchWaiters: new Set(),
            pendingGrabs: new Map(),
            writes: new Map(),
            unknownWrites: new Map()
        };
        releaseCaches.set(service, state);
    }
    return state;
}

function cleanupReleaseCache(service: string, state: ReleaseCacheState): void {
    if (state.pendingGrabs.size === 0) {
        state.writes.clear();
        state.unknownWrites.clear();
    }
    if (
        state.activeSearches === 0 &&
        !state.exclusive &&
        state.exclusiveWaiters.size === 0 &&
        state.searchWaiters.size === 0 &&
        state.pendingGrabs.size === 0
    ) {
        releaseCaches.delete(service);
    }
}

function pruneStaleWrites(state: ReleaseCacheState): void {
    if (state.pendingGrabs.size === 0) {
        state.writes.clear();
        state.unknownWrites.clear();
        return;
    }
    let minStart = Infinity;
    for (const startSeq of state.pendingGrabs.values()) {
        if (startSeq < minStart) minStart = startSeq;
    }
    for (const [key, byScope] of state.writes) {
        for (const [scope, seq] of byScope) {
            if (seq <= minStart) byScope.delete(scope);
        }
        if (byScope.size === 0) state.writes.delete(key);
    }
    for (const [scope, seq] of state.unknownWrites) {
        if (seq <= minStart) state.unknownWrites.delete(scope);
    }
}

function wakeReleaseCache(service: string, state: ReleaseCacheState): void {
    if (state.exclusive) return;
    if (state.exclusiveWaiters.size > 0) {
        if (state.activeSearches === 0) {
            const next = state.exclusiveWaiters.values().next().value;
            if (next !== undefined) {
                state.exclusiveWaiters.delete(next);
                // Mark exclusive before resolving the waiter so no shared search can slip in ahead of it.
                state.exclusive = true;
                next();
            }
        }
        return;
    }
    if (state.searchWaiters.size > 0) {
        const waiters = [...state.searchWaiters];
        state.searchWaiters.clear();
        for (const wake of waiters) wake();
    }
    cleanupReleaseCache(service, state);
}

async function acquireSharedSearch(service: string): Promise<ReleaseCacheState> {
    const state = getReleaseCache(service);
    if (!state.exclusive && state.exclusiveWaiters.size === 0) {
        state.activeSearches += 1;
        return state;
    }
    await new Promise<void>(resolve => {
        const wake = (): void => {
            state.activeSearches += 1;
            resolve();
        };
        state.searchWaiters.add(wake);
    });
    return state;
}

function releaseSharedSearch(service: string, state: ReleaseCacheState): void {
    state.activeSearches -= 1;
    wakeReleaseCache(service, state);
    cleanupReleaseCache(service, state);
}

function releaseExclusiveGrab(service: string, state: ReleaseCacheState): void {
    state.exclusive = false;
    wakeReleaseCache(service, state);
    cleanupReleaseCache(service, state);
}

type ArrGrabExclusiveOutcome<T> =
    | { acquired: true; value: T }
    | { acquired: false; why: 'cancelled' | 'timeout' };

type ArrGrabGuard = {
    /** Waits for active searches on this instance to drain and runs `fn` while no other search can start. */
    withExclusive: <T>(signal: AbortSignal | undefined, fn: () => Promise<T>) => Promise<ArrGrabExclusiveOutcome<T>>;
    /** True if any search for a different scope may have written `(indexerId, guid)` after this grab's search started. */
    wasOverwritten: (scope: string, indexerId: number, guid: string) => boolean;
    /** Releases tracking state for this grab; always call in `finally`. */
    finish: () => void;
};

/** Exact query scope key that `readReleases` records for a Radarr, Sonarr, Whisparr or Lidarr search. */
export function arrReleaseScopeKey(type: 'radarr' | 'sonarr' | 'whisparr' | 'lidarr', opts: ReleaseScope): string {
    if (type === 'radarr') return `movieId=${Number(opts.id)}`;
    if (type === 'lidarr') return opts.album !== undefined ? `albumId=${Number(opts.album)}` : `artistId=${Number(opts.id)}`;
    return opts.episode !== undefined ? `episodeId=${Number(opts.episode)}` : `seriesId=${Number(opts.id)}&seasonNumber=${opts.season}`;
}

/**
 * Starts release-cache overwrite tracking for one confirmed *arr `grab_release`.
 * Call before the pre-lane `findReleases` search and always call `finish()` in `finally`.
 */
export function beginArrGrab(service: string): ArrGrabGuard {
    const state = getReleaseCache(service);
    const token = Symbol(`grab:${service}`);
    const startSeq = ++state.seq;
    state.pendingGrabs.set(token, startSeq);

    const wasOverwritten = (scope: string, indexerId: number, guid: string): boolean => {
        for (const [otherScope, failedSeq] of state.unknownWrites) {
            if (otherScope !== scope && failedSeq > startSeq) return true;
        }
        const byScope = state.writes.get(releaseKey(indexerId, guid));
        if (byScope !== undefined) {
            for (const [otherScope, writtenSeq] of byScope) {
                if (otherScope !== scope && writtenSeq > startSeq) return true;
            }
        }
        return false;
    };

    const withExclusive = async <T>(
        signal: AbortSignal | undefined,
        fn: () => Promise<T>
    ): Promise<ArrGrabExclusiveOutcome<T>> => {
        const aborted = (): boolean => signal?.aborted === true;
        if (aborted()) return { acquired: false, why: 'cancelled' };
        if (!state.exclusive && state.activeSearches === 0) {
            state.exclusive = true;
        } else {
            const deadline = performance.now() + RELEASE_SEARCH_TIMEOUT_MS;
            const waitOutcome = await new Promise<'acquired' | 'cancelled' | 'timeout'>(resolve => {
                const settle = (outcome: 'acquired' | 'cancelled' | 'timeout'): void => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    state.exclusiveWaiters.delete(go);
                    resolve(outcome);
                };
                const go = (): void => settle('acquired');
                const onAbort = (): void => settle('cancelled');
                const timer = setTimeout(() => settle('timeout'), RELEASE_SEARCH_TIMEOUT_MS);
                signal?.addEventListener('abort', onAbort, { once: true });
                state.exclusiveWaiters.add(go);
            });
            if (waitOutcome !== 'acquired') {
                wakeReleaseCache(service, state);
                return { acquired: false, why: waitOutcome };
            }
            if (aborted()) {
                releaseExclusiveGrab(service, state);
                return { acquired: false, why: 'cancelled' };
            }
            if (performance.now() >= deadline) {
                releaseExclusiveGrab(service, state);
                return { acquired: false, why: 'timeout' };
            }
        }

        try {
            const value = await exclusiveHolder.run(service, fn);
            return { acquired: true, value };
        } finally {
            releaseExclusiveGrab(service, state);
        }
    };

    let finished = false;
    const finish = (): void => {
        if (finished) return;
        finished = true;
        state.pendingGrabs.delete(token);
        pruneStaleWrites(state);
        cleanupReleaseCache(service, state);
    };

    return { withExclusive, wasOverwritten, finish };
}

type RawLanguage = { id?: number; name?: string };

type RawRelease = {
    guid?: string;
    indexerId?: number;
    indexer?: string;
    title?: string;
    size?: number;
    seeders?: number;
    age?: number;
    quality?: { quality?: { name?: string } };
    languages?: RawLanguage[];
    protocol?: string;
    rejected?: boolean;
    rejections?: string[];
};

export async function findArrReleases(
    http: ServiceHttp,
    service: string,
    kind: 'movie' | 'series' | 'site',
    opts: ReleaseScope
): Promise<ReleaseCandidate[]> {
    // Refused rather than dropped: without it the search would cover the
    // whole film or series, which is not what was asked for.
    if (opts.album !== undefined) {
        throw new ServiceError('NotFound', service, '`album` is a Lidarr option', {
            remedy: 'Only a Lidarr artist has albums. Scope a Sonarr or Whisparr search with `season` or `episode`, and a Radarr one with neither.'
        });
    }
    if (kind === 'movie' && (opts.season !== undefined || opts.episode !== undefined)) {
        throw new ServiceError('NotFound', service, `${service} has no seasons or episodes: that scope is Sonarr-only`, {
            remedy: 'Drop `season` and `episode` for a Radarr search, or point it at a configured Sonarr instance.'
        });
    }
    if (opts.season !== undefined && opts.episode !== undefined) {
        throw new ServiceError('NotFound', service, '`season` and `episode` were both given', {
            remedy: 'They are different scopes: send one. `episode` searches that episode alone; `season` searches every episode in the season.'
        });
    }

    // Ids go into a query string, so they are checked here rather than
    // encoded: `0` or `abc` would search for nothing and answer an empty list.
    const itemId = arrItemId(service, kind, opts.id);
    const episodeId =
        opts.episode === undefined ? undefined : arrItemId(service, kind === 'site' ? 'scene' : 'episode', opts.episode);

    // Sonarr 4 and Whisparr V2 answer a bare `seriesId` with their RSS feed,
    // releases for any series, and Sonarr 5 with a 400: neither has a
    // whole-series search. Fanning out per season would cost a sweep each.
    if (kind !== 'movie' && opts.season === undefined && episodeId === undefined) {
        throw new ServiceError('NotFound', service, `${service} cannot search a whole ${kind} for releases`, {
            remedy: 'Pass `season` to search one season, or `episode` to search one episode (a single indexer search).'
        });
    }

    // Sonarr runs one indexer search per episode, so a season search costs
    // that many sweeps; `episodeId` alone is a single one.
    const query =
        kind === 'movie'
            ? `movieId=${itemId}`
            : episodeId !== undefined
              ? `episodeId=${episodeId}`
              : `seriesId=${itemId}&seasonNumber=${opts.season}`;

    return readReleases(http, service, query);
}

/**
 * Lidarr's interactive search: the artist, or one album of it. Lidarr's
 * `ReleaseController` takes `albumId` or `artistId`, and answers its RSS feed
 * when it gets neither, so the adapter checks the ids before this is reached.
 */
export async function findLidarrReleases(
    http: ServiceHttp,
    service: string,
    opts: { artistId: number; albumId?: number }
): Promise<ReleaseCandidate[]> {
    return readReleases(
        http,
        service,
        opts.albumId === undefined ? `artistId=${opts.artistId}` : `albumId=${opts.albumId}`
    );
}

async function readReleases(http: ServiceHttp, service: string, query: string): Promise<ReleaseCandidate[]> {
    const ownsExclusive = exclusiveHolder.getStore() === service;
    const state = ownsExclusive ? getReleaseCache(service) : await acquireSharedSearch(service);

    try {
        // `retry: false`: the default timeout retry re-issues the whole request,
        // which here means a second full synchronous poll of every configured
        // indexer stacked on the first: the exact "starts a second sweep" this
        // tool's own description warns a caller against causing by retrying.
        const raw = await http.get<RawRelease[]>(`${http.apiRoot}/release?${query}`, {
            timeoutMs: RELEASE_SEARCH_TIMEOUT_MS,
            retry: false
        });

        // Every other adapter guards its top-level shape before iterating it;
        // this one did not, and a non-array body (an error page, a changed
        // response shape) would throw a bare TypeError out of `.filter` instead
        // of the ServiceError vocabulary every other failure here uses.
        if (!Array.isArray(raw)) {
            throw new ServiceError('UpstreamError', service, `${http.apiRoot}/release did not return an array`);
        }

        const fence = fencer(service);

        const candidates = raw
            .filter(
                (r): r is RawRelease & { guid: string; indexerId: number } =>
                    typeof r.guid === 'string' && typeof r.indexerId === 'number'
            )
            .map(r => ({
                service,
                // Not fenced: a future grab tool needs this verbatim (its
                // own type comment says as much), but it is still an indexer-chosen
                // string, stripped of the code points that let one render as
                // something it is not.
                guid: sanitizeGuid(r.guid),
                indexerId: r.indexerId,
                indexer: fence(r.indexer ?? '', 'indexer'),
                title: fence(r.title ?? '', 'title'),
                ...(r.size === undefined ? {} : { sizeBytes: r.size }),
                ...(r.seeders === undefined ? {} : { seeders: r.seeders }),
                ...(r.age === undefined ? {} : { age: r.age }),
                ...(r.quality?.quality?.name === undefined ? {} : { quality: r.quality.quality.name }),
                ...(r.languages?.[0]?.name === undefined ? {} : { language: r.languages[0].name }),
                ...(r.protocol === undefined ? {} : { protocol: protocolName(r.protocol) }),
                rejected: r.rejected ?? false,
                rejections: (r.rejections ?? []).map(reason => fence(reason, 'rejection'))
            }));

        if (state.pendingGrabs.size > 0) {
            const completedSeq = ++state.seq;
            for (const c of candidates) {
                const key = releaseKey(c.indexerId, c.guid);
                let byScope = state.writes.get(key);
                if (byScope === undefined) {
                    byScope = new Map();
                    state.writes.set(key, byScope);
                }
                byScope.set(query, completedSeq);
            }
        }

        return candidates;
    } catch (err) {
        if (state.pendingGrabs.size > 0) {
            state.unknownWrites.set(query, ++state.seq);
        }
        throw err;
    } finally {
        if (!ownsExclusive) releaseSharedSearch(service, state);
    }
}

/**
 * Sends one already-listed release to the download client.
 *
 * `discardBody`: every *arr answers a successful grab with the release
 * echoed back, and nothing here reads it. A guid the indexer no longer serves
 * answers 404, which is the failure this cannot distinguish from a bad path:
 * so `grab_release` re-runs the search first and refuses before reaching here.
 */
export async function grabArrRelease(
    http: ServiceHttp,
    opts: { guid: string; indexerId: number },
    timeoutMs?: number
): Promise<void> {
    await http.post(
        `${http.apiRoot}/release`,
        { guid: opts.guid, indexerId: opts.indexerId },
        true,
        timeoutMs === undefined ? undefined : { timeoutMs }
    );
}

/**
 * Lidarr's grab answers only once it has fetched the release from the indexer
 * and handed it to the download client. Live on 3.1.6, that ran past the 10s
 * default: the release was grabbed and the tool reported a timeout, which
 * invites a retry that grabs it twice. So it gets the release-search timeout,
 * and a timeout that still happens says the grab may have gone through.
 */
export async function grabLidarrRelease(
    http: ServiceHttp,
    service: string,
    opts: { guid: string; indexerId: number }
): Promise<void> {
    try {
        await grabArrRelease(http, opts, RELEASE_SEARCH_TIMEOUT_MS);
    } catch (err) {
        if (err instanceof ServiceError && err.kind === 'Timeout') {
            throw new ServiceError('Timeout', service, err.detail, {
                remedy: `The grab may still have gone through: ${service} answers only after handing the release to the download client. Check get_queue or get_history before grabbing again, or it may download twice.`,
                cause: err
            });
        }
        throw err;
    }
}
