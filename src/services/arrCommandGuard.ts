import { AsyncLocalStorage } from 'node:async_hooks';
import { ServiceError } from '../core/errors.ts';
import type { ServiceHttp } from '../core/http.ts';

/**
 * Tracks *arr commands that arr-mcp has posted (`ManualImport` and
 * `RenameFiles` on Sonarr, `RetagFiles` on Lidarr), including commands whose
 * wait runs outside the instance's write lane (#30) and commands whose POST or
 * poll ended without a definitive terminal status.
 *
 * The *arr orders its own command queue, not direct REST writes such as
 * `delete_episode_files`, `delete_media`, `update_media`, or `set_monitoring`,
 * and a second `fix_metadata` retag planned before the first `RetagFiles` runs
 * would read stale differences and queue it again (#30). Conflicting plans
 * check this table before touching the same series or artist.
 *
 * Scoped to the active write-guard scope (`ConfirmTokens`, which survives
 * `Runtime.reload()`) and keyed by normalized backend endpoint so config
 * reloads and duplicate instances pointing at the same server share one guard
 * table while separate unit tests stay isolated.
 */

type GuardedArrKind = 'series' | 'artist';
type GuardedArrCommandName = 'ManualImport' | 'RenameFiles' | 'RetagFiles';

type GuardedArrTarget = {
    service: string;
    kind: GuardedArrKind;
    itemId: string;
};

type PendingArrCommandHandle = {
    /** Call once the command reached a terminal status on the service. */
    markSettled: () => void;
    /** Call if polling stopped without seeing a terminal status (timeout, error, or missing id). */
    markUnsettled: () => void;
};

type RawCommandRow = {
    id?: number;
    name?: string;
    commandName?: string;
    status?: string;
    body?: { seriesId?: unknown; artistId?: unknown; files?: unknown };
};

type LiveState = 'active' | 'settled' | 'unknown';

type PendingEntry = {
    service: string;
    kind: GuardedArrKind;
    itemId: string;
    commandName: GuardedArrCommandName;
    commandId: number | undefined;
    state: 'active' | 'unsettled';
    http: ServiceHttp;
};

const guardScopeStorage = new AsyncLocalStorage<object>();
const httpByOwner = new WeakMap<object, ServiceHttp>();
const pendingByScope = new WeakMap<object, Map<string, Map<string, Set<PendingEntry>>>>();

/**
 * Runs a write-tool invocation under a shared guard scope (the Runtime's
 * `ConfirmTokens`, which survives `Runtime.reload()`).
 */
export function runWithWriteGuardScope<T>(scope: object, fn: () => Promise<T>): Promise<T> {
    return guardScopeStorage.run(scope, fn);
}

/** Returns the active write-guard scope, or undefined outside `registerWriteTool`. */
export function getWriteGuardScope(): object | undefined {
    return guardScopeStorage.getStore();
}

/**
 * Records an adapter's current `ServiceHttp` so post-reload live command
 * probes use the fresh adapter's credentials and timeout instead of a stale
 * pre-reload client.
 */
export function registerArrGuardHttp(owner: object, http: ServiceHttp): void {
    httpByOwner.set(owner, http);
}

/**
 * True when an error gave no HTTP status from the service (timeout, socket
 * drop, or transport abort), so a request that already left the process may
 * still be running on the server.
 */
export const isAmbiguousTransportError = (err: unknown): boolean =>
    !(err instanceof ServiceError && err.status !== undefined);

/** Normalizes positive integer ids so "05" and "5" share one guard slot. */
function normalizeItemId(raw: string): string {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    return Number.isInteger(numeric) && numeric > 0 ? String(numeric) : trimmed;
}

const guardKey = (kind: GuardedArrKind, itemId: string): string => `${kind}\0${normalizeItemId(itemId)}`;

function ownerBackendKey(owner: object, fallbackService: string): string {
    if ('backendKey' in owner && typeof (owner as { backendKey?: unknown }).backendKey === 'string') {
        return (owner as { backendKey: string }).backendKey;
    }
    if ('endpointKey' in owner && typeof (owner as { endpointKey?: unknown }).endpointKey === 'string') {
        return (owner as { endpointKey: string }).endpointKey;
    }
    if ('id' in owner && typeof (owner as { id?: unknown }).id === 'string') {
        return (owner as { id: string }).id;
    }
    return fallbackService;
}

function deleteEntry(scope: object, backend: string, key: string, entry: PendingEntry): void {
    const byBackend = pendingByScope.get(scope);
    const table = byBackend?.get(backend);
    const entries = table?.get(key);
    if (entries === undefined) return;
    entries.delete(entry);
    if (entries.size === 0) table?.delete(key);
    if (table?.size === 0) byBackend?.delete(backend);
}

async function probeLiveCommand(
    http: ServiceHttp,
    kind: GuardedArrKind,
    itemId: string,
    commandName: GuardedArrCommandName,
    commandId: number | undefined
): Promise<LiveState> {
    if (commandId !== undefined) {
        try {
            const row = await http.get<RawCommandRow>(`${http.apiRoot}/command/${commandId}`);
            const status = (row.status ?? '').trim().toLowerCase();
            if (status === '') return 'unknown';
            if (status === 'queued' || status === 'started') return 'active';
            return 'settled';
        } catch (err) {
            // A 404 means the *arr already pruned the finished command row.
            if (err instanceof ServiceError && err.kind === 'NotFound') return 'settled';
            return 'unknown';
        }
    }

    try {
        const rows = await http.get<RawCommandRow[]>(`${http.apiRoot}/command`);
        if (!Array.isArray(rows)) return 'unknown';
        const wantedId = Number(itemId);
        const idField = kind === 'series' ? 'seriesId' : 'artistId';
        const matchingActive = rows.some(row => {
            if (row.name !== commandName && row.commandName !== commandName) return false;
            const status = (row.status ?? '').trim().toLowerCase();
            if (status !== '' && status !== 'queued' && status !== 'started') return false;
            if (commandName === 'ManualImport' && Array.isArray(row.body?.files)) {
                const fileIds = row.body.files
                    .map(f => (f as { seriesId?: unknown } | null)?.seriesId)
                    .filter((v): v is number => typeof v === 'number');
                if (fileIds.length > 0 && Number.isInteger(wantedId) && wantedId > 0) {
                    return fileIds.includes(wantedId);
                }
                return true;
            }
            const bodyId = row.body?.[idField];
            if (typeof bodyId === 'number' && Number.isInteger(wantedId) && wantedId > 0) {
                return bodyId === wantedId;
            }
            // No target id on the command row: stay conservative while a matching command is active.
            return true;
        });
        return matchingActive ? 'active' : 'settled';
    } catch {
        return 'unknown';
    }
}

function addEntry(
    owner: object,
    http: ServiceHttp,
    opts: GuardedArrTarget & { commandName: GuardedArrCommandName; commandId: number | undefined },
    initialState: 'active' | 'unsettled'
): PendingArrCommandHandle {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, opts.service);
    const itemId = normalizeItemId(opts.itemId);
    const key = guardKey(opts.kind, itemId);

    let byBackend = pendingByScope.get(scope);
    if (byBackend === undefined) {
        byBackend = new Map();
        pendingByScope.set(scope, byBackend);
    }
    let table = byBackend.get(backend);
    if (table === undefined) {
        table = new Map();
        byBackend.set(backend, table);
    }
    let entries = table.get(key);
    if (entries === undefined) {
        entries = new Set();
        table.set(key, entries);
    }

    const entry: PendingEntry = {
        service: opts.service,
        kind: opts.kind,
        itemId,
        commandName: opts.commandName,
        commandId: opts.commandId,
        state: initialState,
        http
    };
    entries.add(entry);

    return {
        markSettled: () => deleteEntry(scope, backend, key, entry),
        markUnsettled: () => {
            if (pendingByScope.get(scope)?.get(backend)?.get(key)?.has(entry) === true) {
                entry.state = 'unsettled';
            }
        }
    };
}

/**
 * Registers a posted *arr command before the instance's write lane is released
 * (or while an in-lane command is awaited). Any conflicting plan on the same
 * backend for `(kind, itemId)` is refused until `markSettled()` runs, or
 * (after `markUnsettled()`) until the service reports the command is no longer
 * queued or started.
 */
export function registerPendingArrCommand(
    owner: object,
    http: ServiceHttp,
    opts: GuardedArrTarget & { commandName: GuardedArrCommandName; commandId: number | undefined }
): PendingArrCommandHandle {
    return addEntry(owner, http, opts, 'active');
}

/**
 * Registers an unsettled guard when posting a command failed with an ambiguous
 * transport error (timeout or connection drop), because the server may still
 * have queued the command. Subsequent conflicting plans probe `/command` to
 * confirm no matching command is queued or started before proceeding.
 */
export function registerUnsettledArrCommand(
    owner: object,
    http: ServiceHttp,
    opts: GuardedArrTarget & { commandName: GuardedArrCommandName }
): void {
    addEntry(owner, http, { ...opts, commandId: undefined }, 'unsettled');
}

async function verifyEntriesClear(
    scope: object,
    owner: object,
    backend: string,
    key: string,
    entries: Set<PendingEntry>,
    serviceLabel?: string
): Promise<void> {
    const liveHttp = httpByOwner.get(owner);
    for (const entry of [...entries]) {
        const svc = serviceLabel ?? entry.service;
        const idPart = entry.commandId === undefined ? '' : ` (command ${entry.commandId})`;
        const activeError = () =>
            new ServiceError(
                'UpstreamError',
                svc,
                `${svc} still has a ${entry.commandName} command${idPart} queued or running for ${entry.kind} ${entry.itemId}`,
                {
                    remedy: `Wait for ${entry.commandName}${idPart} to finish (get_stack_health's \`commands\` shows when it ends), then try again.`
                }
            );

        if (entry.state === 'active') throw activeError();

        const live = await probeLiveCommand(
            liveHttp ?? entry.http,
            entry.kind,
            entry.itemId,
            entry.commandName,
            entry.commandId
        );
        if (live === 'settled') {
            deleteEntry(scope, backend, key, entry);
            continue;
        }
        if (live === 'active') throw activeError();

        throw new ServiceError(
            'UpstreamError',
            svc,
            `${svc} queued a ${entry.commandName} command${idPart} for ${entry.kind} ${entry.itemId}, and arr-mcp could not confirm whether it has finished`,
            {
                remedy: `Check get_stack_health's \`commands\` on ${svc} to make sure ${entry.commandName}${idPart} has finished, then try again.`
            }
        );
    }
}

/**
 * Refuses a conflicting write plan while an arr-mcp command for the same
 * series or artist is still queued or started on this backend.
 */
export async function assertNoPendingArrCommand(owner: object, target: GuardedArrTarget): Promise<void> {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, target.service);
    const key = guardKey(target.kind, target.itemId);
    const entries = pendingByScope.get(scope)?.get(backend)?.get(key);
    if (entries === undefined || entries.size === 0) return;

    await verifyEntriesClear(scope, owner, backend, key, entries, target.service);
}

/**
 * Refuses a server-wide operation (such as a rotated episode remap that
 * temporarily edits Sonarr's naming format) while any arr-mcp command on the
 * same backend is still queued or started.
 */
export async function assertNoPendingArrCommandsForBackend(owner: object, service: string): Promise<void> {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, service);
    const table = pendingByScope.get(scope)?.get(backend);
    if (table === undefined || table.size === 0) return;

    for (const [key, entries] of [...table.entries()]) {
        if (entries.size === 0) continue;
        await verifyEntriesClear(scope, owner, backend, key, entries, service);
    }
}
