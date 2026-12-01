import { ServiceError } from '../core/errors.ts';
import type { ServiceHttp } from '../core/http.ts';
import { SETTLED_COMMAND_STATUSES } from './arrCommands.ts';

/**
 * Tracks *arr commands that arr-mcp has posted and released the instance's
 * write lane to wait on (`RenameFiles` on Sonarr, `RetagFiles` on Lidarr).
 *
 * The *arr orders its own command queue, not direct REST writes such as
 * `delete_episode_files` or `delete_media`, and a second `fix_metadata` retag
 * planned before the first `RetagFiles` runs would read stale differences and
 * queue it again (#30). Conflicting plans check this table before touching the
 * same series or artist.
 *
 * Scoped per adapter instance in a WeakMap: every tool in a Runtime snapshot
 * shares the same adapter object, while a config reload discards old adapters
 * (and their `ServiceHttp`) cleanly and unit tests stay isolated.
 */

type GuardedArrKind = 'series' | 'artist';
type GuardedArrCommandName = 'RenameFiles' | 'RetagFiles';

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
    body?: { seriesId?: unknown; artistId?: unknown };
};

type LiveState = 'active' | 'settled' | 'unknown';

type PendingEntry = {
    service: string;
    kind: GuardedArrKind;
    itemId: string;
    commandName: GuardedArrCommandName;
    commandId: number | undefined;
    state: 'active' | 'unsettled';
    checkLive: () => Promise<LiveState>;
};

const pendingByAdapter = new WeakMap<object, Map<string, Set<PendingEntry>>>();

/** Normalizes positive integer ids so "05" and "5" share one guard slot. */
function normalizeItemId(raw: string): string {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    return Number.isInteger(numeric) && numeric > 0 ? String(numeric) : trimmed;
}

const guardKey = (kind: GuardedArrKind, itemId: string): string => `${kind}\0${normalizeItemId(itemId)}`;

function deleteEntry(owner: object, key: string, entry: PendingEntry): void {
    const table = pendingByAdapter.get(owner);
    const entries = table?.get(key);
    if (entries === undefined) return;
    entries.delete(entry);
    if (entries.size === 0) table?.delete(key);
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
            const status = (row.status ?? '').toLowerCase();
            return SETTLED_COMMAND_STATUSES.has(status) ? 'settled' : 'active';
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
            const status = (row.status ?? '').toLowerCase();
            if (SETTLED_COMMAND_STATUSES.has(status)) return false;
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

/**
 * Registers a posted *arr command before the instance's write lane is released.
 * Any conflicting plan on the same adapter for `(kind, itemId)` is refused until
 * `markSettled()` runs, or (after `markUnsettled()`) until the service reports
 * the command is no longer queued or started.
 */
export function registerPendingArrCommand(
    owner: object,
    http: ServiceHttp,
    opts: GuardedArrTarget & { commandName: GuardedArrCommandName; commandId: number | undefined }
): PendingArrCommandHandle {
    const itemId = normalizeItemId(opts.itemId);
    const key = guardKey(opts.kind, itemId);
    let table = pendingByAdapter.get(owner);
    if (table === undefined) {
        table = new Map();
        pendingByAdapter.set(owner, table);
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
        state: 'active',
        checkLive: () => probeLiveCommand(http, opts.kind, itemId, opts.commandName, opts.commandId)
    };
    entries.add(entry);

    return {
        markSettled: () => deleteEntry(owner, key, entry),
        markUnsettled: () => {
            if (pendingByAdapter.get(owner)?.get(key)?.has(entry) === true) entry.state = 'unsettled';
        }
    };
}

/**
 * Refuses a conflicting write plan while an arr-mcp command for the same
 * series or artist is still queued or started on this adapter.
 */
export async function assertNoPendingArrCommand(owner: object, target: GuardedArrTarget): Promise<void> {
    const entries = pendingByAdapter.get(owner)?.get(guardKey(target.kind, target.itemId));
    if (entries === undefined || entries.size === 0) return;

    const key = guardKey(target.kind, target.itemId);
    for (const entry of [...entries]) {
        const idPart = entry.commandId === undefined ? '' : ` (command ${entry.commandId})`;
        const activeError = () =>
            new ServiceError(
                'UpstreamError',
                entry.service,
                `${entry.service} still has a ${entry.commandName} command${idPart} queued or running for ${entry.kind} ${entry.itemId}`,
                {
                    remedy: `Wait for ${entry.commandName}${idPart} to finish (get_stack_health's \`commands\` shows when it ends), then try again.`
                }
            );

        if (entry.state === 'active') throw activeError();

        const live = await entry.checkLive();
        if (live === 'settled') {
            deleteEntry(owner, key, entry);
            continue;
        }
        if (live === 'active') throw activeError();

        throw new ServiceError(
            'UpstreamError',
            entry.service,
            `${entry.service} queued a ${entry.commandName} command${idPart} for ${entry.kind} ${entry.itemId}, and arr-mcp could not confirm whether it has finished`,
            {
                remedy: `Check get_stack_health's \`commands\` on ${entry.service} to make sure ${entry.commandName}${idPart} has finished, then try again.`
            }
        );
    }
}
