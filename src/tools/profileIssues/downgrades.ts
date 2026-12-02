import { unfence } from '../../core/fence.ts';
import { instantOf } from '../../core/instant.ts';
import type {
    ArrCustomFormat,
    ArrQualityProfile,
    ArrQualityProfileItem,
    ArrQualityRef,
    HistoryEntry
} from '../../services/types.ts';
import { positiveTotal, type Confidence, type Finding } from './rules.ts';

type DowngradeRelease = {
    title: string;
    quality?: string;
    source?: string;
    customFormatScore: number;
    customFormats?: string[];
    at: string;
};

export type DowngradeEvidence = {
    mediaId: string;
    episodeId?: string;
    previous: DowngradeRelease;
    replacement: DowngradeRelease;
};

type HistoryDowngradeFinding = Finding & {
    kind: 'cf_score_downgrade';
    profile?: string;
    downgrade: DowngradeEvidence;
};

export type MediaProfileInfo = {
    profileId?: number;
    profileName?: string;
};

type NormalizedSource =
    | 'remux'
    | 'brdisk'
    | 'bluray'
    | 'webdl'
    | 'webrip'
    | 'tv'
    | 'dvd'
    | 'screener'
    | 'cam'
    | 'unknown';

type ClassifiedQuality = {
    name?: string;
    source: NormalizedSource;
    sourceLabel: string;
    resolution?: number;
};

const SOURCE_RANK: Partial<Record<NormalizedSource, number>> = {
    remux: 70,
    brdisk: 65,
    bluray: 60,
    webdl: 50,
    webrip: 40,
    tv: 30,
    dvd: 20,
    screener: 10,
    cam: 5
};

const SOURCE_LABEL: Record<NormalizedSource, string> = {
    remux: 'Remux',
    brdisk: 'BR-DISK',
    bluray: 'Bluray',
    webdl: 'WEB-DL',
    webrip: 'WEBRip',
    tv: 'TV',
    dvd: 'DVD',
    screener: 'Screener',
    cam: 'CAM',
    unknown: 'unknown'
};

/**
 * Radarr and Sonarr numeric values for `SourceSpecification` in custom formats.
 * Values differ between the two apps (for example 6 is TV on Radarr and Bluray
 * on Sonarr), so decoding is always scoped to the service type.
 */
const RADARR_SOURCE_SPEC: Readonly<Record<number, NormalizedSource>> = {
    1: 'cam',
    2: 'cam',
    3: 'cam',
    4: 'cam',
    5: 'dvd',
    6: 'tv',
    7: 'webdl',
    8: 'webrip',
    9: 'bluray'
};

const SONARR_SOURCE_SPEC: Readonly<Record<number, NormalizedSource>> = {
    1: 'tv',
    2: 'tv',
    3: 'webdl',
    4: 'webrip',
    5: 'dvd',
    6: 'bluray',
    7: 'remux'
};

const RADARR_MODIFIER_SPEC: Readonly<Record<number, NormalizedSource>> = {
    2: 'screener',
    3: 'screener',
    4: 'brdisk',
    5: 'remux'
};

function parseResolutionFromName(name: string | undefined): number | undefined {
    if (name === undefined) return undefined;
    const match = /\b(2160|1080|720|576|480)[pi]\b/i.exec(name);
    return match?.[1] === undefined ? undefined : Number(match[1]);
}

function normalizeSource(
    source: string | undefined,
    modifier: string | undefined,
    name: string | undefined
): NormalizedSource {
    const src = source?.toLowerCase();
    const mod = modifier?.toLowerCase();
    const text = name ?? '';

    if (mod === 'remux' || src === 'blurayraw' || /\bremux\b/i.test(text)) return 'remux';
    if (mod === 'brdisk' || /\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (mod === 'screener' || mod === 'regional' || /\b(?:dvdscr|screener|regional)\b/i.test(text)) return 'screener';
    if (src === 'bluray' || /\bblu-?ray\b/i.test(text)) return 'bluray';
    if (src === 'webdl' || src === 'web' || /\bweb-?dl\b/i.test(text)) return 'webdl';
    if (src === 'webrip' || /\bweb-?rip\b/i.test(text)) return 'webrip';
    if (src === 'tv' || src === 'television' || src === 'televisionraw' || /\b(?:hdtv|sdtv|pdtv|raw-?hd)\b/i.test(text)) {
        return 'tv';
    }
    if (src === 'dvd' || /\bdvd\b/i.test(text)) return 'dvd';
    if (
        src === 'cam' ||
        src === 'telesync' ||
        src === 'telecine' ||
        src === 'workprint' ||
        /\b(?:cam|telesync|telecine|workprint)\b/i.test(text)
    ) {
        return 'cam';
    }
    return 'unknown';
}

export function classifyQuality(input: {
    name?: string | undefined;
    source?: string | undefined;
    resolution?: number | undefined;
    modifier?: string | undefined;
}): ClassifiedQuality {
    const source = normalizeSource(input.source, input.modifier, input.name);
    const resolution =
        typeof input.resolution === 'number' && input.resolution > 0
            ? input.resolution
            : parseResolutionFromName(input.name);
    return {
        ...(input.name === undefined ? {} : { name: input.name }),
        source,
        sourceLabel: SOURCE_LABEL[source],
        ...(resolution === undefined ? {} : { resolution })
    };
}

/**
 * True when `previous` has strictly better inherent video quality than
 * `replacement`: either a higher resolution, or the same resolution (or
 * unknown resolution) with a higher-fidelity source (e.g. Remux > Bluray >
 * WEB-DL > WEBRip > TV > DVD). A resolution upgrade (such as 1080p Bluray to
 * 2160p WEB-DL) is never treated as a downgrade.
 */
export function isQualityDowngrade(
    previous: ClassifiedQuality,
    replacement: ClassifiedQuality
): { downgraded: boolean; dimension?: 'resolution' | 'source' } {
    if (previous.resolution !== undefined && replacement.resolution !== undefined) {
        if (previous.resolution > replacement.resolution) return { downgraded: true, dimension: 'resolution' };
        if (previous.resolution < replacement.resolution) return { downgraded: false };
    }
    const prevRank = SOURCE_RANK[previous.source];
    const nextRank = SOURCE_RANK[replacement.source];
    if (prevRank !== undefined && nextRank !== undefined && prevRank > nextRank) {
        return { downgraded: true, dimension: 'source' };
    }
    return { downgraded: false };
}

type FormatTarget = {
    /** True when every specification in the custom format is a non-negated quality/source/resolution rule. */
    pure: boolean;
    sources: Set<NormalizedSource>;
    resolutions: Set<number>;
    heuristicSources: Set<NormalizedSource>;
};

function decodeSourceSpec(value: unknown, service: string): NormalizedSource | undefined {
    if (typeof value === 'number') {
        const table = service === 'radarr' ? RADARR_SOURCE_SPEC : SONARR_SOURCE_SPEC;
        return table[value];
    }
    if (typeof value === 'string') {
        const src = normalizeSource(value, undefined, undefined);
        return src === 'unknown' ? undefined : src;
    }
    return undefined;
}

function decodeModifierSpec(value: unknown): NormalizedSource | undefined {
    if (typeof value === 'number') return RADARR_MODIFIER_SPEC[value];
    if (typeof value === 'string') {
        const src = normalizeSource(undefined, value, undefined);
        return src === 'unknown' ? undefined : src;
    }
    return undefined;
}

function heuristicSourceFromName(name: string): NormalizedSource | undefined {
    const trimmed = name.trim().toLowerCase();
    // Only match clean source/modifier labels (e.g. "Remux", "1080p Remux",
    // "Bluray", "2160p Bluray", "BR-DISK", "WEB-DL"), not codec/ban-list CFs
    // like "Banned UHD Bluray" or "x265 (Bluray)".
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?remux(?:\s+(?:2160p|1080p|720p|4k|uhd|hd))?$/.test(trimmed)) {
        return 'remux';
    }
    if (/^(?:(?:2160p|1080p|720p|4k|uhd|hd)\s+)?br-?disk$/.test(trimmed)) return 'brdisk';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?blu-?ray$/.test(trimmed)) return 'bluray';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?web-?dl$/.test(trimmed)) return 'webdl';
    return undefined;
}

function analyzeCustomFormatTarget(cf: ArrCustomFormat | undefined, name: string, service: string): FormatTarget {
    const sources = new Set<NormalizedSource>();
    const resolutions = new Set<number>();
    const heuristicSources = new Set<NormalizedSource>();

    const specs = cf?.specifications ?? [];
    let pure = specs.length > 0;

    for (const spec of specs) {
        if (spec.negate) {
            pure = false;
            continue;
        }
        const raw = spec.fields.find(f => f.name === 'value')?.value;
        if (spec.implementation === 'QualityModifierSpecification') {
            const mod = decodeModifierSpec(raw);
            if (mod !== undefined) sources.add(mod);
            else pure = false;
        } else if (spec.implementation === 'SourceSpecification') {
            const src = decodeSourceSpec(raw, service);
            if (src !== undefined) sources.add(src);
            else pure = false;
        } else if (spec.implementation === 'ResolutionSpecification') {
            if (typeof raw === 'number' && raw > 0) resolutions.add(raw);
            else pure = false;
        } else {
            pure = false;
        }
    }

    if (sources.size === 0 && resolutions.size === 0) {
        const guessed = heuristicSourceFromName(name);
        if (guessed !== undefined) heuristicSources.add(guessed);
    }

    return { pure, sources, resolutions, heuristicSources };
}

function targetMatchesQuality(
    target: FormatTarget,
    quality: ClassifiedQuality,
    mode: 'exact' | 'heuristic'
): boolean {
    if (mode === 'exact') {
        if (target.sources.size === 0 && target.resolutions.size === 0) return false;
        const sourceOk = target.sources.size === 0 || target.sources.has(quality.source);
        const resOk =
            target.resolutions.size === 0 ||
            (quality.resolution !== undefined && target.resolutions.has(quality.resolution));
        return sourceOk && resOk;
    }
    return target.heuristicSources.has(quality.source);
}

/**
 * Built-in Sonarr/Radarr profiles ship with `WEB 1080p = [WEBRip-1080p, WEBDL-1080p]`
 * and `DVD = [DVD, Bluray-480p]`. Flagging `[WEBRip, WEBDL]` without an explicit
 * penalty on WEB-DL would warn on nearly every standard stack.
 */
function isSubstantialGroupMix(high: ClassifiedQuality, low: ClassifiedQuality): boolean {
    if (high.resolution !== undefined && low.resolution !== undefined && high.resolution > low.resolution) {
        return true;
    }
    if (high.source === 'remux' || high.source === 'brdisk') return true;
    if (high.source === 'bluray') {
        const hd = (high.resolution ?? 0) >= 720 || (low.resolution ?? 0) >= 720;
        return hd || low.source !== 'dvd';
    }
    if (high.source === 'webdl' && (low.source === 'tv' || low.source === 'dvd')) return true;
    return false;
}

type Penalizer = { name: string; score: number; exact: boolean; pure: boolean };

/**
 * Static profile analysis for Issue #15: detects quality profiles where quality
 * grouping or negative custom format scores let a lower quality or source
 * outrank a higher one purely on custom format score.
 */
export function downgradeRiskFindings(
    profile: ArrQualityProfile,
    formats: readonly ArrCustomFormat[],
    service: 'radarr' | 'sonarr' | 'whisparr' | 'lidarr'
): Finding[] {
    if (service === 'lidarr' || profile.items === undefined || profile.items.length === 0) return [];

    const nonZero = profile.formatItems.filter(f => f.score !== 0);
    if (nonZero.length === 0) return [];

    const formatsByName = new Map(formats.map(f => [f.name, f]));
    const negatives = nonZero
        .filter(f => f.score < 0)
        .map(f => ({
            name: f.name,
            score: f.score,
            target: analyzeCustomFormatTarget(formatsByName.get(f.name), f.name, service)
        }));

    const findings: Finding[] = [];
    const flaggedQualities = new Set<string>();

    // Check 1: Mixed quality groups where CF scores act as the tie-breaker.
    for (const item of profile.items) {
        if (!item.allowed || item.items.length < 2) continue;

        const members = item.items
            .filter((sub): sub is ArrQualityProfileItem & { quality: ArrQualityRef } => sub.allowed && sub.quality !== undefined)
            .map(sub => ({
                ref: sub.quality,
                classified: classifyQuality(sub.quality)
            }));
        if (members.length < 2) continue;

        let bestMatch:
            | {
                  high: ClassifiedQuality;
                  low: ClassifiedQuality;
                  penalizers: Penalizer[];
                  severity: number;
              }
            | undefined;

        for (const a of members) {
            for (const b of members) {
                if (a === b) continue;
                const cmp = isQualityDowngrade(a.classified, b.classified);
                if (!cmp.downgraded) continue;

                const penalizers: Penalizer[] = [];
                for (const neg of negatives) {
                    const exactHigh = targetMatchesQuality(neg.target, a.classified, 'exact');
                    const exactLow = targetMatchesQuality(neg.target, b.classified, 'exact');
                    if (exactHigh && !exactLow) {
                        penalizers.push({ name: neg.name, score: neg.score, exact: true, pure: neg.target.pure });
                        continue;
                    }
                    const heurHigh = targetMatchesQuality(neg.target, a.classified, 'heuristic');
                    const heurLow = targetMatchesQuality(neg.target, b.classified, 'heuristic');
                    if (heurHigh && !heurLow) {
                        penalizers.push({ name: neg.name, score: neg.score, exact: false, pure: false });
                    }
                }

                const substantial = isSubstantialGroupMix(a.classified, b.classified);
                const upgradesCanSwap =
                    profile.upgradeAllowed !== false &&
                    (profile.cutoffFormatScore === undefined ||
                        profile.cutoffFormatScore > profile.minFormatScore ||
                        negatives.length > 0);

                if (penalizers.length === 0 && !(substantial && upgradesCanSwap)) continue;

                const severity =
                    (penalizers.some(p => p.exact) ? 1000 : penalizers.length > 0 ? 500 : 100) +
                    ((a.classified.resolution ?? 0) - (b.classified.resolution ?? 0)) +
                    ((SOURCE_RANK[a.classified.source] ?? 0) - (SOURCE_RANK[b.classified.source] ?? 0));

                if (bestMatch === undefined || severity > bestMatch.severity) {
                    bestMatch = { high: a.classified, low: b.classified, penalizers, severity };
                }
            }
        }

        if (bestMatch === undefined) continue;

        const groupLabel = item.name ?? 'unnamed quality group';
        const highLabel = bestMatch.high.name ?? bestMatch.high.sourceLabel;
        const lowLabel = bestMatch.low.name ?? bestMatch.low.sourceLabel;
        flaggedQualities.add(highLabel.toLowerCase());

        const exactPenalty = bestMatch.penalizers.some(p => p.exact && p.pure);
        const confidence: Confidence = exactPenalty && profile.upgradeAllowed !== false ? 'certain' : 'likely';

        const penaltyText =
            bestMatch.penalizers.length > 0
                ? ` and scores ${bestMatch.penalizers.map(p => `\`${p.name}\` at ${p.score}`).join(', ')}`
                : '';
        const actionText =
            profile.upgradeAllowed === false
                ? `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank ${highLabel} (${bestMatch.high.sourceLabel}) on custom format score alone`
                : `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank and replace ${highLabel} (${bestMatch.high.sourceLabel}) purely on custom format score`;

        findings.push({
            kind: 'cf_downgrade_risk',
            confidence,
            detail: `\`${profile.name}\` groups ${highLabel} (${bestMatch.high.sourceLabel}) with ${lowLabel} (${bestMatch.low.sourceLabel}) in \`${groupLabel}\`${penaltyText}, ${actionText}.`,
            remedy: `separate ${highLabel} and ${lowLabel} into distinct priority tiers, or adjust custom format scores so lower sources cannot outscore higher ones.`
        });
    }

    // Check 2: Enabled higher quality rendered unreachable by a pure negative quality/source CF
    // while a lower enabled quality remains reachable.
    const enabledQualities: ClassifiedQuality[] = [];
    for (const item of profile.items) {
        if (!item.allowed) continue;
        if (item.quality !== undefined) {
            enabledQualities.push(classifyQuality(item.quality));
        }
        for (const sub of item.items) {
            if (sub.allowed && sub.quality !== undefined) enabledQualities.push(classifyQuality(sub.quality));
        }
    }

    const maxPositive = positiveTotal(profile);
    for (const high of enabledQualities) {
        const highLabel = high.name ?? high.sourceLabel;
        if (flaggedQualities.has(highLabel.toLowerCase())) continue;

        const matchingNegs = negatives.filter(n => n.target.pure && targetMatchesQuality(n.target, high, 'exact'));
        if (matchingNegs.length === 0) continue;

        const penaltySum = matchingNegs.reduce((sum, n) => sum + n.score, 0);
        if (maxPositive + penaltySum >= profile.minFormatScore) continue;

        const reachableLower = enabledQualities.find(
            low =>
                isQualityDowngrade(high, low).downgraded &&
                !matchingNegs.some(n => targetMatchesQuality(n.target, low, 'exact'))
        );
        if (reachableLower === undefined) continue;

        flaggedQualities.add(highLabel.toLowerCase());
        const lowLabel = reachableLower.name ?? reachableLower.sourceLabel;
        const cfText = matchingNegs.map(n => `\`${n.name}\` (${n.score})`).join(', ');
        findings.push({
            kind: 'cf_downgrade_risk',
            confidence: 'certain',
            detail: `\`${profile.name}\` enables ${highLabel} (${high.sourceLabel}) but scores ${cfText}, leaving its maximum score (${maxPositive + penaltySum}) below minFormatScore (${profile.minFormatScore}) while ${lowLabel} (${reachableLower.sourceLabel}) stays reachable.`,
            remedy: `raise the custom format score for ${highLabel}, disable ${highLabel} in this profile if it is unwanted, or lower minFormatScore.`
        });
    }

    return findings;
}

/**
 * Priority tier index of a quality inside `profile.items` (0 = lowest priority,
 * higher index = higher priority). All qualities inside one group share the
 * same tier index. Returns `undefined` when the quality is not in the profile.
 */
function qualityTierIndex(
    profile: ArrQualityProfile,
    info: { id?: number | undefined; name?: string | undefined }
): number | undefined {
    if (profile.items === undefined) return undefined;
    const lowerName = info.name?.toLowerCase();

    const matches = (q: ArrQualityRef | undefined): boolean => {
        if (q === undefined) return false;
        if (info.id !== undefined && q.id !== undefined && q.id === info.id) return true;
        return lowerName !== undefined && q.name.toLowerCase() === lowerName;
    };

    for (let i = 0; i < profile.items.length; i += 1) {
        const item = profile.items[i]!;
        if (matches(item.quality)) return i;
        if (item.items.some(sub => matches(sub.quality))) return i;
    }
    return undefined;
}

const UPGRADE_PAIR_FORWARD_MS = 5 * 60_000;
const UPGRADE_PAIR_SKEW_MS = 5_000;

function isUpgradeDeletion(entry: HistoryEntry): boolean {
    if (entry.event !== 'deleted' || entry.reason === undefined) return false;
    return unfence(entry.reason).trim().toLowerCase() === 'upgrade';
}

function itemKeyOf(entry: HistoryEntry, service: 'radarr' | 'sonarr'): string | undefined {
    if (entry.mediaId === undefined) return undefined;
    if (service === 'sonarr') {
        if (entry.episodeId === undefined) return undefined;
        return `${entry.mediaId}:${entry.episodeId}`;
    }
    return entry.mediaId;
}

function oldestFirst(a: HistoryEntry, b: HistoryEntry): number {
    const diff = instantOf(a.at) - instantOf(b.at);
    if (diff !== 0) return diff;
    const idA = Number(a.id);
    const idB = Number(b.id);
    if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) return idA - idB;
    return a.id.localeCompare(b.id);
}

/**
 * Pairs `deleted` (`reason: "Upgrade"`) rows with the subsequent `imported` row
 * for the same movie or episode, keeping only pairs where custom format score
 * increased while inherent quality or source went down.
 */
export function pairUpgradeDowngrades(
    entries: readonly HistoryEntry[],
    service: 'radarr' | 'sonarr'
): Array<{
    mediaId: string;
    episodeId?: string;
    previous: HistoryEntry;
    replacement: HistoryEntry;
    prevClassified: ClassifiedQuality;
    nextClassified: ClassifiedQuality;
}> {
    const deletions = entries.filter(isUpgradeDeletion).sort(oldestFirst);
    const imports = entries.filter(e => e.event === 'imported').sort(oldestFirst);
    const importsByKey = new Map<string, HistoryEntry[]>();
    for (const imp of imports) {
        const key = itemKeyOf(imp, service);
        if (key === undefined) continue;
        const bucket = importsByKey.get(key) ?? [];
        bucket.push(imp);
        importsByKey.set(key, bucket);
    }

    const usedImportIds = new Set<string>();
    const pairs: Array<{
        mediaId: string;
        episodeId?: string;
        previous: HistoryEntry;
        replacement: HistoryEntry;
        prevClassified: ClassifiedQuality;
        nextClassified: ClassifiedQuality;
    }> = [];

    for (const del of deletions) {
        const key = itemKeyOf(del, service);
        if (key === undefined || del.mediaId === undefined) continue;
        const candidates = importsByKey.get(key);
        if (candidates === undefined) continue;

        const delTime = instantOf(del.at);
        let bestImp: HistoryEntry | undefined;
        let bestScore = Number.POSITIVE_INFINITY;

        for (const imp of candidates) {
            if (usedImportIds.has(imp.id)) continue;
            const delta = instantOf(imp.at) - delTime;
            if (delta < -UPGRADE_PAIR_SKEW_MS || delta > UPGRADE_PAIR_FORWARD_MS) continue;
            // Prefer imports at or after the deletion; allow small negative skew only if nothing follows immediately.
            const penalty = delta >= 0 ? delta : UPGRADE_PAIR_FORWARD_MS + Math.abs(delta);
            if (penalty < bestScore) {
                bestScore = penalty;
                bestImp = imp;
            }
        }

        if (bestImp === undefined) continue;
        usedImportIds.add(bestImp.id);

        if (
            del.customFormatScore === undefined ||
            bestImp.customFormatScore === undefined ||
            bestImp.customFormatScore <= del.customFormatScore
        ) {
            continue;
        }

        const prevClassified = classifyQuality({
            name: del.qualityInfo?.name ?? del.quality,
            source: del.qualityInfo?.source,
            resolution: del.qualityInfo?.resolution,
            modifier: del.qualityInfo?.modifier
        });
        const nextClassified = classifyQuality({
            name: bestImp.qualityInfo?.name ?? bestImp.quality,
            source: bestImp.qualityInfo?.source,
            resolution: bestImp.qualityInfo?.resolution,
            modifier: bestImp.qualityInfo?.modifier
        });

        if (!isQualityDowngrade(prevClassified, nextClassified).downgraded) continue;

        pairs.push({
            mediaId: del.mediaId,
            ...(del.episodeId === undefined ? {} : { episodeId: del.episodeId }),
            previous: del,
            replacement: bestImp,
            prevClassified,
            nextClassified
        });
    }

    return pairs;
}

/**
 * Turns candidate history downgrade pairs into `cf_score_downgrade` findings,
 * consulting the item's quality profile when known so intentional quality-tier
 * ordering upgrades are excluded.
 */
export function historyDowngradeFindings(
    pairs: ReturnType<typeof pairUpgradeDowngrades>,
    profiles: readonly ArrQualityProfile[],
    profileByMediaId: ReadonlyMap<string, MediaProfileInfo>
): HistoryDowngradeFinding[] {
    const profileById = new Map<number, ArrQualityProfile>();
    const profileByName = new Map<string, ArrQualityProfile>();
    for (const p of profiles) {
        if (p.id !== undefined) profileById.set(p.id, p);
        if (p.name !== '') profileByName.set(p.name.toLowerCase(), p);
    }

    const findings: HistoryDowngradeFinding[] = [];

    for (const pair of pairs) {
        const mediaProfile = profileByMediaId.get(pair.mediaId);
        const profile =
            (mediaProfile?.profileId === undefined ? undefined : profileById.get(mediaProfile.profileId)) ??
            (mediaProfile?.profileName === undefined
                ? undefined
                : profileByName.get(unfence(mediaProfile.profileName).toLowerCase()));

        let confidence: Confidence = 'likely';
        if (profile !== undefined && profile.items !== undefined && profile.items.length > 0) {
            const prevTier = qualityTierIndex(profile, {
                id: pair.previous.qualityInfo?.id,
                name: pair.previous.qualityInfo?.name ?? pair.previous.quality
            });
            const nextTier = qualityTierIndex(profile, {
                id: pair.replacement.qualityInfo?.id,
                name: pair.replacement.qualityInfo?.name ?? pair.replacement.quality
            });
            // If the replacement sits in a strictly higher profile tier, the profile's
            // quality order drove the upgrade, not custom format score alone.
            if (prevTier !== undefined && nextTier !== undefined) {
                if (nextTier > prevTier) continue;
                if (nextTier === prevTier) confidence = 'certain';
            }
        }

        const profileName =
            profile?.name ??
            (mediaProfile?.profileName === undefined ? undefined : unfence(mediaProfile.profileName));

        const prevQuality = pair.previous.quality ?? pair.prevClassified.name ?? pair.prevClassified.sourceLabel;
        const nextQuality = pair.replacement.quality ?? pair.nextClassified.name ?? pair.nextClassified.sourceLabel;
        const prevScore = pair.previous.customFormatScore!;
        const nextScore = pair.replacement.customFormatScore!;

        const profileClause = profileName === undefined ? '' : ` on profile \`${profileName}\``;
        const detail =
            `Recent upgrade replaced ${pair.previous.title} (${prevQuality}, source: ${pair.prevClassified.sourceLabel}, CF score ${prevScore}) ` +
            `with ${pair.replacement.title} (${nextQuality}, source: ${pair.nextClassified.sourceLabel}, CF score ${nextScore})${profileClause} ` +
            'purely on custom format score.';
        const remedy =
            profileName === undefined
                ? `separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores so lower sources cannot outscore higher ones.`
                : `separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores in \`${profileName}\` so lower sources cannot outscore higher ones.`;

        findings.push({
            kind: 'cf_score_downgrade',
            confidence,
            ...(profileName === undefined ? {} : { profile: profileName }),
            detail,
            remedy,
            downgrade: {
                mediaId: pair.mediaId,
                ...(pair.episodeId === undefined ? {} : { episodeId: pair.episodeId }),
                previous: {
                    title: pair.previous.title,
                    ...(pair.previous.quality === undefined ? {} : { quality: pair.previous.quality }),
                    source: pair.prevClassified.sourceLabel,
                    customFormatScore: prevScore,
                    ...(pair.previous.customFormats === undefined ? {} : { customFormats: pair.previous.customFormats }),
                    at: pair.previous.at
                },
                replacement: {
                    title: pair.replacement.title,
                    ...(pair.replacement.quality === undefined ? {} : { quality: pair.replacement.quality }),
                    source: pair.nextClassified.sourceLabel,
                    customFormatScore: nextScore,
                    ...(pair.replacement.customFormats === undefined ? {} : { customFormats: pair.replacement.customFormats }),
                    at: pair.replacement.at
                }
            }
        });
    }

    return findings.sort((a, b) => instantOf(b.downgrade.replacement.at) - instantOf(a.downgrade.replacement.at));
}
