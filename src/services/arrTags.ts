import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { shownValue } from '../core/pastedUrl.ts';
import type { components as LidarrSchemas } from './generated/lidarr.ts';
import type { components as RadarrSchemas } from './generated/radarr.ts';
import type { components as SonarrSchemas } from './generated/sonarr.ts';
import type { Tag, TagDetail, TagUsage } from './types.ts';

/**
 * Shared tag lifecycle helpers for Radarr (`/api/v3`), Sonarr (`/api/v3`) and
 * Lidarr (`/api/v1`): reading reference counts via `GET /tag/detail`, creating
 * via `POST /tag`, renaming via `PUT /tag/{id}` and deleting via `DELETE /tag/{id}`.
 */

/** Radarr, Sonarr and Lidarr tag label format: lowercase ASCII letters, digits and hyphens. */
const TAG_LABEL_PATTERN = /^[a-z0-9-]+$/;

type RawTag = {
    id?: number;
    label?: string | null;
};

type RawTagDetails = {
    id?: number;
    label?: string | null;
    delayProfileIds?: number[] | null;
    importListIds?: number[] | null;
    notificationIds?: number[] | null;
    releaseProfileIds?: number[] | null;
    restrictionIds?: number[] | null;
    excludedReleaseProfileIds?: number[] | null;
    indexerIds?: number[] | null;
    downloadClientIds?: number[] | null;
    autoTagIds?: number[] | null;
    movieIds?: number[] | null;
    seriesIds?: number[] | null;
    artistIds?: number[] | null;
};

// Compile-time checks that generated OpenAPI resources fit the raw mapper shapes without casts.
type _CheckTagResources = [
    RadarrSchemas['schemas']['TagResource'],
    SonarrSchemas['schemas']['TagResource'],
    LidarrSchemas['schemas']['TagResource']
] extends RawTag[]
    ? true
    : never;

type _CheckTagDetailsResources = [
    RadarrSchemas['schemas']['TagDetailsResource'],
    SonarrSchemas['schemas']['TagDetailsResource'],
    LidarrSchemas['schemas']['TagDetailsResource']
] extends RawTagDetails[]
    ? true
    : never;

const _checkTags: _CheckTagResources = true;
const _checkTagDetails: _CheckTagDetailsResources = true;
void _checkTags;
void _checkTagDetails;

const KNOWN_DETAIL_KEYS = new Set([
    'id',
    'label',
    'movieIds',
    'seriesIds',
    'artistIds',
    'delayProfileIds',
    'importListIds',
    'notificationIds',
    'releaseProfileIds',
    'restrictionIds',
    'excludedReleaseProfileIds',
    'indexerIds',
    'downloadClientIds',
    'autoTagIds'
]);

const countIds = (ids: readonly unknown[] | null | undefined): number => (Array.isArray(ids) ? ids.length : 0);

/** Validates a tag label against the *arr tag format (`^[a-z0-9-]+$`). */
export function assertValidTagLabel(service: string, label: string, field = 'label'): string {
    if (!TAG_LABEL_PATTERN.test(label)) {
        throw new ServiceError(
            'InvalidRequest',
            service,
            `invalid tag ${field} "${shownValue(label)}": tags must match ^[a-z0-9-]+$`,
            {
                remedy: 'Use only lowercase letters (a-z), digits (0-9) and hyphens (-), for example "keep" or "prefer-4k".'
            }
        );
    }
    return label;
}

function mapTagUsage(row: RawTagDetails): TagUsage {
    const movies = countIds(row.movieIds);
    const series = countIds(row.seriesIds);
    const artists = countIds(row.artistIds);
    const delayProfiles = countIds(row.delayProfileIds);
    const importLists = countIds(row.importListIds);
    const notifications = countIds(row.notificationIds);
    const releaseProfiles = countIds(row.releaseProfileIds);
    const restrictions = countIds(row.restrictionIds);
    const excludedReleaseProfiles = countIds(row.excludedReleaseProfileIds);
    const indexers = countIds(row.indexerIds);
    const downloadClients = countIds(row.downloadClientIds);
    const autoTags = countIds(row.autoTagIds);

    let other = 0;
    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
        if (KNOWN_DETAIL_KEYS.has(key) || !key.endsWith('Ids')) continue;
        if (Array.isArray(value)) other += value.length;
    }

    const total =
        movies +
        series +
        artists +
        delayProfiles +
        importLists +
        notifications +
        releaseProfiles +
        restrictions +
        excludedReleaseProfiles +
        indexers +
        downloadClients +
        autoTags +
        other;

    return {
        movies,
        series,
        artists,
        delayProfiles,
        importLists,
        notifications,
        releaseProfiles,
        restrictions,
        excludedReleaseProfiles,
        indexers,
        downloadClients,
        autoTags,
        other,
        total
    };
}

export async function readArrTagDetails(http: ServiceHttp, service: string): Promise<TagDetail[]> {
    const rows = await http.getArray<RawTagDetails>(`${http.apiRoot}/tag/detail`);
    return rows
        .filter((row): row is RawTagDetails & { id: number; label: string } => typeof row.id === 'number' && typeof row.label === 'string')
        .map(row => ({
            id: row.id,
            label: row.label,
            display: fenceText(row.label, { service, field: 'label' }),
            usage: mapTagUsage(row)
        }));
}

export async function createArrTag(http: ServiceHttp, service: string, label: string): Promise<Tag> {
    assertValidTagLabel(service, label);
    const created = await http.post<RawTag>(`${http.apiRoot}/tag`, { label });
    if (typeof created?.id !== 'number' || !Number.isInteger(created.id) || created.id <= 0) {
        throw new ServiceError('UpstreamError', service, `${service} returned no id for the created tag "${label}"`, {
            remedy: 'It may still have been created. Check get_instance_options before trying again.'
        });
    }
    const actualLabel = typeof created.label === 'string' && created.label !== '' ? created.label : label;
    return {
        id: created.id,
        label: actualLabel,
        display: fenceText(actualLabel, { service, field: 'label' })
    };
}

export async function renameArrTag(http: ServiceHttp, service: string, id: number, label: string): Promise<Tag> {
    assertValidTagLabel(service, label, 'new_label');
    if (!Number.isInteger(id) || id <= 0) {
        throw new ServiceError('InvalidRequest', service, `"${id}" is not a valid tag id`, {
            remedy: 'Pass a positive integer tag id.'
        });
    }
    const updated = await http.put<RawTag>(`${http.apiRoot}/tag/${id}`, { id, label });
    const actualId = typeof updated?.id === 'number' && Number.isInteger(updated.id) && updated.id > 0 ? updated.id : id;
    const actualLabel = typeof updated?.label === 'string' && updated.label !== '' ? updated.label : label;
    return {
        id: actualId,
        label: actualLabel,
        display: fenceText(actualLabel, { service, field: 'label' })
    };
}

export async function deleteArrTag(http: ServiceHttp, service: string, id: number): Promise<void> {
    if (!Number.isInteger(id) || id <= 0) {
        throw new ServiceError('InvalidRequest', service, `"${id}" is not a valid tag id`, {
            remedy: 'Pass a positive integer tag id.'
        });
    }
    await http.delete(`${http.apiRoot}/tag/${id}`);
}
