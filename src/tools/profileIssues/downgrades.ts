import { fenceText, unfence } from '../../core/fence.ts';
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
    /** Raw profile name for matching `opts.profile`; absent when only a fenced library fallback exists. */
    rawProfile?: string;
    /** Profile name for `ProfileIssue.profile` (raw when from `data.profiles`, fenced fallback otherwise). */
    profile?: string;
    downgrade: DowngradeEvidence;
};

export type MediaProfileInfo = {
    profileId?: number;
    /** Fenced display name from `listLibrary()`. */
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

type NormalizedModifier = 'none' | 'regional' | 'screener' | 'rawhd' | 'brdisk' | 'remux' | 'unknown';

type ClassifiedQuality = {
    name?: string;
    /** Effective source tier used for quality hierarchy ranking (e.g. `remux` for Radarr bluray+remux or Sonarr blurayRaw). */
    source: NormalizedSource;
    /** Underlying base source matching Radarr/Sonarr `SourceSpecification` (e.g. `bluray` for Radarr Remux-1080p). */
    specSource: NormalizedSource;
    modifier: NormalizedModifier;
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
 * Per-service numeric values for `SourceSpecification` in custom formats,
 * aligned with the vendored OpenAPI specs (`specs/radarr.json`,
 * `specs/sonarr.json`, `specs/whisparr.json`).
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

/** Whisparr V2 inserts `vr` at 7 and places `blurayRaw` at 8 (`specs/whisparr.json`). */
const WHISPARR_SOURCE_SPEC: Readonly<Record<number, NormalizedSource>> = {
    1: 'tv',
    2: 'tv',
    3: 'webdl',
    4: 'webrip',
    5: 'dvd',
    6: 'bluray',
    8: 'remux'
};

/** Radarr `Modifier` enum: 0=none, 1=regional, 2=screener, 3=rawhd, 4=brdisk, 5=remux. */
const RADARR_MODIFIER_SPEC: Readonly<Record<number, NormalizedModifier>> = {
    0: 'none',
    1: 'regional',
    2: 'screener',
    3: 'rawhd',
    4: 'brdisk',
    5: 'remux'
};

function parseResolutionFromName(name: string | undefined): number | undefined {
    if (name === undefined) return undefined;
    const match = /\b(2160|1080|720|576|480)[pi]\b/i.exec(name);
    return match?.[1] === undefined ? undefined : Number(match[1]);
}

function normalizeModifier(modifier: string | undefined, source: string | undefined, name: string | undefined): NormalizedModifier {
    const mod = modifier?.toLowerCase();
    if (mod === 'none') return 'none';
    if (mod === 'regional') return 'regional';
    if (mod === 'screener') return 'screener';
    if (mod === 'rawhd') return 'rawhd';
    if (mod === 'brdisk') return 'brdisk';
    if (mod === 'remux') return 'remux';

    const src = source?.toLowerCase();
    const text = name ?? '';
    if (src === 'blurayraw' || /\bremux\b/i.test(text)) return 'remux';
    if (/\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (/\braw-?hd\b/i.test(text)) return 'rawhd';
    if (/\b(?:dvdscr|screener)\b/i.test(text)) return 'screener';
    if (/\bregional\b/i.test(text)) return 'regional';
    return 'none';
}

function normalizeSpecSource(source: string | undefined, name: string | undefined): NormalizedSource {
    const src = source?.toLowerCase();
    const text = name ?? '';
    if (src === 'blurayraw') return 'remux';
    if (src === 'bluray') return 'bluray';
    if (src === 'webdl' || src === 'web') return 'webdl';
    if (src === 'webrip') return 'webrip';
    if (src === 'tv' || src === 'television' || src === 'televisionraw') return 'tv';
    if (src === 'dvd') return 'dvd';
    if (src === 'cam' || src === 'telesync' || src === 'telecine' || src === 'workprint') return 'cam';

    if (/\bremux\b/i.test(text)) return 'remux';
    if (/\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (/\b(?:dvdscr|screener|regional)\b/i.test(text)) return 'screener';
    if (/\bblu-?ray\b/i.test(text)) return 'bluray';
    if (/\bweb-?dl\b/i.test(text)) return 'webdl';
    if (/\bweb-?rip\b/i.test(text)) return 'webrip';
    if (/\b(?:hdtv|sdtv|pdtv|raw-?hd)\b/i.test(text)) return 'tv';
    if (/\bdvd\b/i.test(text)) return 'dvd';
    if (/\b(?:cam|telesync|telecine|workprint)\b/i.test(text)) return 'cam';
    return 'unknown';
}

function normalizeEffectiveSource(
    source: string | undefined,
    modifier: NormalizedModifier,
    name: string | undefined
): NormalizedSource {
    const src = source?.toLowerCase();
    const text = name ?? '';

    // Radarr DVD-R carries `{ source: "dvd", modifier: "remux" }` and must stay DVD, never Bluray Remux.
    if (src === 'dvd') {
        if (modifier === 'screener' || modifier === 'regional') return 'screener';
        return 'dvd';
    }
    if (modifier === 'remux' && (src === undefined || src === 'bluray' || src === 'blurayraw')) return 'remux';
    if (src === 'blurayraw' || (src === undefined && /\bremux\b/i.test(text))) return 'remux';
    if (modifier === 'brdisk' || /\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (modifier === 'screener' || modifier === 'regional' || /\b(?:dvdscr|screener|regional)\b/i.test(text)) {
        return 'screener';
    }
    if (modifier === 'rawhd') return 'tv';
    if (src === 'bluray' || /\bblu-?ray\b/i.test(text)) return 'bluray';
    if (src === 'webdl' || src === 'web' || /\bweb-?dl\b/i.test(text)) return 'webdl';
    if (src === 'webrip' || /\bweb-?rip\b/i.test(text)) return 'webrip';
    if (src === 'tv' || src === 'television' || src === 'televisionraw' || /\b(?:hdtv|sdtv|pdtv|raw-?hd)\b/i.test(text)) {
        return 'tv';
    }
    if (/\bdvd\b/i.test(text)) return 'dvd';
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
    const modifier = normalizeModifier(input.modifier, input.source, input.name);
    const source = normalizeEffectiveSource(input.source, modifier, input.name);
    const specSource = normalizeSpecSource(input.source, input.name);
    const resolution =
        typeof input.resolution === 'number' && input.resolution > 0
            ? input.resolution
            : parseResolutionFromName(input.name);
    return {
        ...(input.name === undefined ? {} : { name: input.name }),
        source,
        specSource,
        modifier,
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

type DimensionConstraint<T> = {
    required: Set<T>;
    optional: Set<T>;
};

type FormatTarget = {
    /** True when every specification in the custom format is a non-negated quality/source/modifier/resolution rule. */
    pure: boolean;
    /** True when required single-valued specs contradict each other (cannot match any release). */
    unsatisfiable: boolean;
    sources: DimensionConstraint<NormalizedSource>;
    modifiers: DimensionConstraint<NormalizedModifier>;
    resolutions: DimensionConstraint<number>;
    heuristicSources: Set<NormalizedSource>;
};

function decodeSourceSpec(value: unknown, service: string): NormalizedSource | undefined {
    if (typeof value === 'number') {
        const table =
            service === 'radarr'
                ? RADARR_SOURCE_SPEC
                : service === 'whisparr'
                  ? WHISPARR_SOURCE_SPEC
                  : SONARR_SOURCE_SPEC;
        return table[value];
    }
    if (typeof value === 'string') {
        const src = normalizeSpecSource(value, undefined);
        return src === 'unknown' ? undefined : src;
    }
    return undefined;
}

function decodeModifierSpec(value: unknown): NormalizedModifier | undefined {
    if (typeof value === 'number') return RADARR_MODIFIER_SPEC[value];
    if (typeof value === 'string') {
        const lower = value.toLowerCase();
        if (lower === 'none' || lower === 'regional' || lower === 'screener' || lower === 'rawhd' || lower === 'brdisk' || lower === 'remux') {
            return lower;
        }
    }
    return undefined;
}

function heuristicSourceFromName(name: string): NormalizedSource | undefined {
    const trimmed = name.trim().toLowerCase();
    // Only match clean source/modifier labels (e.g. "Remux", "1080p Remux",
    // "Bluray", "2160p Bluray", "BR-DISK", "WEB-DL", "WEBRip"), not codec/ban-list
    // CFs like "Banned UHD Bluray" or "x265 (Bluray)".
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?remux(?:\s+(?:2160p|1080p|720p|4k|uhd|hd))?$/.test(trimmed)) {
        return 'remux';
    }
    if (/^(?:(?:2160p|1080p|720p|4k|uhd|hd)\s+)?br-?disk$/.test(trimmed)) return 'brdisk';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?blu-?ray$/.test(trimmed)) return 'bluray';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?web-?dl$/.test(trimmed)) return 'webdl';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?web-?rip$/.test(trimmed)) return 'webrip';
    return undefined;
}

function addConstraint<T>(dim: DimensionConstraint<T>, value: T, required: boolean): void {
    if (required) dim.required.add(value);
    else dim.optional.add(value);
}

function matchesDimension<T>(dim: DimensionConstraint<T>, actual: T | undefined): boolean {
    if (dim.required.size === 0 && dim.optional.size === 0) return true;
    if (actual === undefined) return false;
    // In *arr custom formats, every `required: true` spec of an implementation must match,
    // and when non-required specs exist for that implementation, at least one must match.
    for (const req of dim.required) {
        if (actual !== req) return false;
    }
    if (dim.optional.size > 0 && !dim.optional.has(actual)) return false;
    return true;
}

function hasAnyDimension(target: FormatTarget): boolean {
    return (
        target.sources.required.size > 0 ||
        target.sources.optional.size > 0 ||
        target.modifiers.required.size > 0 ||
        target.modifiers.optional.size > 0 ||
        target.resolutions.required.size > 0 ||
        target.resolutions.optional.size > 0
    );
}

function analyzeCustomFormatTarget(cf: ArrCustomFormat | undefined, name: string, service: string): FormatTarget {
    const sources: DimensionConstraint<NormalizedSource> = { required: new Set(), optional: new Set() };
    const modifiers: DimensionConstraint<NormalizedModifier> = { required: new Set(), optional: new Set() };
    const resolutions: DimensionConstraint<number> = { required: new Set(), optional: new Set() };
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
            if (mod !== undefined) addConstraint(modifiers, mod, spec.required);
            else pure = false;
        } else if (spec.implementation === 'SourceSpecification') {
            const src = decodeSourceSpec(raw, service);
            if (src !== undefined) addConstraint(sources, src, spec.required);
            else pure = false;
        } else if (spec.implementation === 'ResolutionSpecification') {
            if (typeof raw === 'number' && raw > 0) addConstraint(resolutions, raw, spec.required);
            else pure = false;
        } else {
            pure = false;
        }
    }

    // Multiple distinct `required: true` values on a single-valued field (source, modifier, resolution)
    // can never be simultaneously true on one release.
    const unsatisfiable =
        sources.required.size > 1 || modifiers.required.size > 1 || resolutions.required.size > 1;
    if (unsatisfiable) pure = false;

    const target: FormatTarget = { pure, unsatisfiable, sources, modifiers, resolutions, heuristicSources };
    if (!hasAnyDimension(target) && specs.length === 0) {
        const guessed = heuristicSourceFromName(name);
        if (guessed !== undefined) heuristicSources.add(guessed);
    }

    return target;
}

/**
 * Evaluates structured source/modifier/resolution constraints with *arr's AND semantics
 * across different specification implementations.
 */
function matchesStructuredTarget(target: FormatTarget, quality: ClassifiedQuality): boolean {
    if (target.unsatisfiable || !hasAnyDimension(target)) return false;
    const sourceOk =
        matchesDimension(target.sources, quality.specSource) ||
        (quality.source !== quality.specSource && matchesDimension(target.sources, quality.source));
    const modOk = matchesDimension(target.modifiers, quality.modifier);
    const resOk = matchesDimension(target.resolutions, quality.resolution);
    return sourceOk && modOk && resOk;
}

/**
 * Returns `false` only when the format's structured quality dimensions provably
 * exclude `quality`. Formats with no structured dimensions return `true` (could match).
 */
function couldMatchQuality(target: FormatTarget, quality: ClassifiedQuality): boolean {
    if (target.unsatisfiable) return false;
    if (!hasAnyDimension(target)) return true;
    return matchesStructuredTarget(target, quality);
}

/**
 * Built-in Sonarr/Radarr profiles ship with `WEB 1080p = [WEBRip-1080p, WEBDL-1080p]`
 * and `DVD = [DVD, Bluray-480p]`. Flagging `[WEBRip, WEBDL]` without an explicit
 * score differential favoring WEBRip over WEB-DL would warn on nearly every standard stack.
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

type AnalyzedScoredFormat = {
    name: string;
    score: number;
    target: FormatTarget;
};

type DirectDriver = { name: string; score: number; exact: boolean; pure: boolean };

type PairDifferential = {
    /** Score advantage `low` gains over `high` from pure/deterministic quality CFs alone. */
    pureDelta: number;
    /** Maximum score advantage `low` can gain over `high` from all non-zero CFs combined. */
    maxPotentialDelta: number;
    /** Minimum guaranteed score of `high` from pure negative CFs (0 or negative). */
    pureHighBase: number;
    /** Direct source/quality CFs penalizing `high` or boosting `low`. */
    drivers: DirectDriver[];
};

function evaluatePairDifferential(
    high: ClassifiedQuality,
    low: ClassifiedQuality,
    scored: readonly AnalyzedScoredFormat[]
): PairDifferential {
    let pureDelta = 0;
    let maxPotentialDelta = 0;
    let pureHighBase = 0;
    const drivers: DirectDriver[] = [];

    for (const cf of scored) {
        if (cf.target.unsatisfiable) continue;

        if (cf.target.pure) {
            const matchHigh = matchesStructuredTarget(cf.target, high);
            const matchLow = matchesStructuredTarget(cf.target, low);
            if (matchHigh && cf.score < 0) pureHighBase += cf.score;
            // A pure format that matches both equally (e.g. a +100 1080p CF on two 1080p qualities)
            // contributes zero differential and can never make `low` outscore `high`.
            if (matchHigh === matchLow) continue;

            if (matchHigh && !matchLow && cf.score < 0) {
                pureDelta += -cf.score;
                maxPotentialDelta += -cf.score;
                drivers.push({ name: cf.name, score: cf.score, exact: true, pure: true });
            } else if (matchLow && !matchHigh && cf.score > 0) {
                pureDelta += cf.score;
                maxPotentialDelta += cf.score;
                drivers.push({ name: cf.name, score: cf.score, exact: true, pure: true });
            } else if (matchHigh && !matchLow && cf.score > 0) {
                pureDelta -= cf.score;
            } else if (matchLow && !matchHigh && cf.score < 0) {
                pureDelta += cf.score;
            }
            continue;
        }

        // Non-pure CF: check whether structured dimensions or clean name heuristics tie it to high/low.
        const structuredHigh = hasAnyDimension(cf.target) ? matchesStructuredTarget(cf.target, high) : undefined;
        const structuredLow = hasAnyDimension(cf.target) ? matchesStructuredTarget(cf.target, low) : undefined;
        const heurHigh = cf.target.heuristicSources.has(high.source);
        const heurLow = cf.target.heuristicSources.has(low.source);

        if (cf.score < 0) {
            if (couldMatchQuality(cf.target, high)) {
                maxPotentialDelta += -cf.score;
                if ((structuredHigh === true && structuredLow === false) || (heurHigh && !heurLow)) {
                    drivers.push({
                        name: cf.name,
                        score: cf.score,
                        exact: structuredHigh === true && structuredLow === false,
                        pure: false
                    });
                }
            }
        } else if (cf.score > 0) {
            if (couldMatchQuality(cf.target, low)) {
                maxPotentialDelta += cf.score;
                if ((structuredLow === true && structuredHigh === false) || (heurLow && !heurHigh)) {
                    drivers.push({
                        name: cf.name,
                        score: cf.score,
                        exact: structuredLow === true && structuredHigh === false,
                        pure: false
                    });
                }
            }
        }
    }

    return { pureDelta, maxPotentialDelta, pureHighBase, drivers };
}

/**
 * Static profile analysis for Issue #15: detects quality profiles where quality
 * grouping or negative/differential custom format scores let a lower quality or
 * source outrank a higher one purely on custom format score.
 */
export function downgradeRiskFindings(
    profile: ArrQualityProfile,
    formats: readonly ArrCustomFormat[],
    service: 'radarr' | 'sonarr' | 'whisparr' | 'lidarr',
    adapterId: string = service
): Finding[] {
    if (service === 'lidarr' || profile.items === undefined || profile.items.length === 0) return [];

    const nonZero = profile.formatItems.filter(f => f.score !== 0);
    if (nonZero.length === 0) return [];

    const formatsByName = new Map(formats.map(f => [f.name, f]));
    const analyzed: AnalyzedScoredFormat[] = nonZero.map(f => ({
        name: f.name,
        score: f.score,
        target: analyzeCustomFormatTarget(formatsByName.get(f.name), f.name, service)
    }));

    const fenceProfile = fenceText(profile.name, { service: adapterId, field: 'name' });
    const minUpgrade = Math.max(1, profile.minUpgradeFormatScore ?? 1);
    const upgradesEnabled = profile.upgradeAllowed !== false;
    const hasNegatives = analyzed.some(f => f.score < 0 && !f.target.unsatisfiable);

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
                  diff: PairDifferential;
                  canReplace: boolean;
                  severity: number;
              }
            | undefined;

        for (const a of members) {
            for (const b of members) {
                if (a === b) continue;
                const cmp = isQualityDowngrade(a.classified, b.classified);
                if (!cmp.downgraded) continue;

                const diff = evaluatePairDifferential(a.classified, b.classified, analyzed);
                if (diff.maxPotentialDelta <= 0 && diff.pureDelta <= 0) continue;

                // Can an upgrade actually replace `high` with `low` under this profile's thresholds?
                // An existing file already at or above `cutoffFormatScore` is not upgraded unless a negative CF
                // can place it below `cutoffFormatScore`.
                const highBelowCutoff =
                    profile.cutoffFormatScore === undefined ||
                    profile.cutoffFormatScore > 0 ||
                    diff.pureHighBase < profile.cutoffFormatScore ||
                    hasNegatives;
                const canReplace =
                    upgradesEnabled &&
                    highBelowCutoff &&
                    (diff.pureDelta >= minUpgrade || diff.maxPotentialDelta >= minUpgrade);

                const substantial = isSubstantialGroupMix(a.classified, b.classified);
                const hasDirectDriver = diff.drivers.length > 0;

                if (!hasDirectDriver && !(substantial && canReplace)) continue;
                if (hasDirectDriver && upgradesEnabled && !canReplace && diff.pureDelta <= 0) continue;

                const severity =
                    (diff.pureDelta >= minUpgrade ? 1000 : hasDirectDriver ? 500 : 100) +
                    ((a.classified.resolution ?? 0) - (b.classified.resolution ?? 0)) +
                    ((SOURCE_RANK[a.classified.source] ?? 0) - (SOURCE_RANK[b.classified.source] ?? 0));

                if (bestMatch === undefined || severity > bestMatch.severity) {
                    bestMatch = { high: a.classified, low: b.classified, diff, canReplace, severity };
                }
            }
        }

        if (bestMatch === undefined) continue;

        const groupLabel =
            item.name === undefined
                ? 'unnamed quality group'
                : fenceText(item.name, { service: adapterId, field: 'qualityGroup' });
        const highLabel = bestMatch.high.name ?? bestMatch.high.sourceLabel;
        const lowLabel = bestMatch.low.name ?? bestMatch.low.sourceLabel;
        flaggedQualities.add(highLabel.toLowerCase());

        const deterministicDowngrade =
            bestMatch.diff.pureDelta >= (upgradesEnabled ? minUpgrade : 1) &&
            bestMatch.diff.drivers.some(d => d.exact && d.pure);
        const confidence: Confidence =
            deterministicDowngrade && (bestMatch.canReplace || !upgradesEnabled) ? 'certain' : 'likely';

        const driverText =
            bestMatch.diff.drivers.length > 0
                ? ` and scores ${bestMatch.diff.drivers
                      .map(d => `${fenceText(d.name, { service: adapterId, field: 'customFormat' })} at ${d.score}`)
                      .join(', ')}`
                : '';
        const actionText = bestMatch.canReplace
            ? `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank and replace ${highLabel} (${bestMatch.high.sourceLabel}) purely on custom format score`
            : `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank ${highLabel} (${bestMatch.high.sourceLabel}) on custom format score alone`;

        findings.push({
            kind: 'cf_downgrade_risk',
            confidence,
            detail: `${fenceProfile} groups ${highLabel} (${bestMatch.high.sourceLabel}) with ${lowLabel} (${bestMatch.low.sourceLabel}) in ${groupLabel}${driverText}, ${actionText}.`,
            remedy: `separate ${highLabel} and ${lowLabel} into distinct priority tiers, or adjust custom format scores so lower sources cannot outscore higher ones.`
        });
    }

    // Check 2: Enabled higher quality rendered unreachable by a pure negative quality/source CF
    // while a lower enabled quality remains reachable (accounting for the lower quality's own pure penalties).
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

    const pureNegatives = analyzed.filter(f => f.score < 0 && f.target.pure);
    const maxPositive = positiveTotal(profile);

    for (const high of enabledQualities) {
        const highLabel = high.name ?? high.sourceLabel;
        if (flaggedQualities.has(highLabel.toLowerCase())) continue;

        const matchingNegs = pureNegatives.filter(n => matchesStructuredTarget(n.target, high));
        if (matchingNegs.length === 0) continue;

        const penaltySum = matchingNegs.reduce((sum, n) => sum + n.score, 0);
        if (maxPositive + penaltySum >= profile.minFormatScore) continue;

        const reachableLower = enabledQualities.find(low => {
            if (!isQualityDowngrade(high, low).downgraded) return false;
            const lowPenalty = pureNegatives
                .filter(n => matchesStructuredTarget(n.target, low))
                .reduce((sum, n) => sum + n.score, 0);
            return maxPositive + lowPenalty >= profile.minFormatScore;
        });
        if (reachableLower === undefined) continue;

        flaggedQualities.add(highLabel.toLowerCase());
        const lowLabel = reachableLower.name ?? reachableLower.sourceLabel;
        const cfText = matchingNegs
            .map(n => `${fenceText(n.name, { service: adapterId, field: 'customFormat' })} (${n.score})`)
            .join(', ');
        findings.push({
            kind: 'cf_downgrade_risk',
            confidence: 'certain',
            detail: `${fenceProfile} enables ${highLabel} (${high.sourceLabel}) but scores ${cfText}, leaving its maximum score (${maxPositive + penaltySum}) below minFormatScore (${profile.minFormatScore}) while ${lowLabel} (${reachableLower.sourceLabel}) stays reachable.`,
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
 * Pairs each `imported` row with its nearest preceding unmatched `deleted`
 * (`reason: "Upgrade"`) row for the same movie or episode (allowing up to 5s of
 * same-transaction timestamp skew), skipping ambiguous tie sequences.
 * Keeps only pairs where custom format score increased while inherent quality
 * or source went down.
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
    const deletionsByKey = new Map<string, HistoryEntry[]>();
    for (const del of deletions) {
        const key = itemKeyOf(del, service);
        if (key === undefined) continue;
        const bucket = deletionsByKey.get(key) ?? [];
        bucket.push(del);
        deletionsByKey.set(key, bucket);
    }

    const usedDeletionIds = new Set<string>();
    const pairs: Array<{
        mediaId: string;
        episodeId?: string;
        previous: HistoryEntry;
        replacement: HistoryEntry;
        prevClassified: ClassifiedQuality;
        nextClassified: ClassifiedQuality;
    }> = [];

    for (const imp of imports) {
        const key = itemKeyOf(imp, service);
        if (key === undefined || imp.mediaId === undefined) continue;
        const candidates = deletionsByKey.get(key);
        if (candidates === undefined) continue;

        const impTime = instantOf(imp.at);
        let bestDel: HistoryEntry | undefined;
        let bestPenalty = Number.POSITIVE_INFINITY;
        let ambiguousTie = false;

        for (const del of candidates) {
            if (usedDeletionIds.has(del.id)) continue;
            // delta >= 0 means deletion happened at or before import (normal upgrade order).
            const delta = impTime - instantOf(del.at);
            if (delta < -UPGRADE_PAIR_SKEW_MS || delta > UPGRADE_PAIR_FORWARD_MS) continue;
            // Nearest preceding deletion wins; small negative skew is only used if no preceding deletion exists.
            const penalty = delta >= 0 ? delta : UPGRADE_PAIR_FORWARD_MS + Math.abs(delta);
            if (penalty < bestPenalty) {
                bestPenalty = penalty;
                bestDel = del;
                ambiguousTie = false;
            } else if (penalty === bestPenalty) {
                ambiguousTie = true;
            }
        }

        if (bestDel === undefined || ambiguousTie) continue;
        usedDeletionIds.add(bestDel.id);

        if (
            bestDel.customFormatScore === undefined ||
            imp.customFormatScore === undefined ||
            imp.customFormatScore <= bestDel.customFormatScore
        ) {
            continue;
        }

        const prevClassified = classifyQuality({
            name: bestDel.qualityInfo?.name ?? bestDel.quality,
            source: bestDel.qualityInfo?.source,
            resolution: bestDel.qualityInfo?.resolution,
            modifier: bestDel.qualityInfo?.modifier
        });
        const nextClassified = classifyQuality({
            name: imp.qualityInfo?.name ?? imp.quality,
            source: imp.qualityInfo?.source,
            resolution: imp.qualityInfo?.resolution,
            modifier: imp.qualityInfo?.modifier
        });

        if (!isQualityDowngrade(prevClassified, nextClassified).downgraded) continue;

        pairs.push({
            mediaId: imp.mediaId,
            ...(imp.episodeId === undefined ? {} : { episodeId: imp.episodeId }),
            previous: bestDel,
            replacement: imp,
            prevClassified,
            nextClassified
        });
    }

    return pairs;
}

/**
 * Turns candidate history downgrade pairs into `cf_score_downgrade` findings,
 * consulting the item's current quality profile when known.
 *
 * Confidence is capped at `likely` because Radarr and Sonarr compute history
 * custom format scores against the current profile when read (not the score at
 * upgrade time), and revision (PROPER/REPACK) differences are not ruled out.
 */
export function historyDowngradeFindings(
    pairs: ReturnType<typeof pairUpgradeDowngrades>,
    profiles: readonly ArrQualityProfile[],
    formats: readonly ArrCustomFormat[],
    profileByMediaId: ReadonlyMap<string, MediaProfileInfo>,
    service: 'radarr' | 'sonarr',
    adapterId: string = service
): HistoryDowngradeFinding[] {
    const profileById = new Map<number, ArrQualityProfile>();
    const profileByName = new Map<string, ArrQualityProfile>();
    for (const p of profiles) {
        if (p.id !== undefined) profileById.set(p.id, p);
        if (p.name !== '') profileByName.set(p.name.toLowerCase(), p);
    }
    const formatsByName = new Map(formats.map(f => [f.name, f]));

    const findings: HistoryDowngradeFinding[] = [];

    for (const pair of pairs) {
        const mediaProfile = profileByMediaId.get(pair.mediaId);
        // `unfence` is used solely for internal key lookup against `data.profiles`, never for output.
        const lookupName =
            mediaProfile?.profileName === undefined ? undefined : unfence(mediaProfile.profileName).toLowerCase();
        const profile =
            (mediaProfile?.profileId === undefined ? undefined : profileById.get(mediaProfile.profileId)) ??
            (lookupName === undefined ? undefined : profileByName.get(lookupName));

        if (profile !== undefined) {
            if (profile.upgradeAllowed === false) continue;

            const minUpgrade = Math.max(1, profile.minUpgradeFormatScore ?? 1);
            if (pair.replacement.customFormatScore! - pair.previous.customFormatScore! < minUpgrade) continue;

            if (profile.items !== undefined && profile.items.length > 0) {
                const prevTier = qualityTierIndex(profile, {
                    id: pair.previous.qualityInfo?.id,
                    name: pair.previous.qualityInfo?.name ?? pair.previous.quality
                });
                const nextTier = qualityTierIndex(profile, {
                    id: pair.replacement.qualityInfo?.id,
                    name: pair.replacement.qualityInfo?.name ?? pair.replacement.quality
                });
                // Automatic *arr upgrades only replace within the same quality tier (`nextTier === prevTier`)
                // or move to a higher tier (`nextTier > prevTier`). Require a resolved equal tier when
                // the current profile defines quality items: a higher tier means quality order drove the
                // upgrade, and a lower or missing tier means a manual grab or later profile edit.
                if (prevTier === undefined || nextTier === undefined || nextTier !== prevTier) {
                    continue;
                }
            }

            // Stay consistent with static analysis on stock WEB-DL/WEBRip groups unless the profile
            // actually carries a direct CF driver favoring the lower source over the higher one.
            if (!isSubstantialGroupMix(pair.prevClassified, pair.nextClassified)) {
                const analyzed = profile.formatItems
                    .filter(f => f.score !== 0)
                    .map(f => ({
                        name: f.name,
                        score: f.score,
                        target: analyzeCustomFormatTarget(formatsByName.get(f.name), f.name, service)
                    }));
                const diff = evaluatePairDifferential(pair.prevClassified, pair.nextClassified, analyzed);
                if (diff.drivers.length === 0) continue;
            }
        } else if (!isSubstantialGroupMix(pair.prevClassified, pair.nextClassified)) {
            continue;
        }

        const fencedProfile =
            profile !== undefined
                ? fenceText(profile.name, { service: adapterId, field: 'name' })
                : mediaProfile?.profileName;

        const prevQuality = pair.previous.quality ?? pair.prevClassified.name ?? pair.prevClassified.sourceLabel;
        const nextQuality = pair.replacement.quality ?? pair.nextClassified.name ?? pair.nextClassified.sourceLabel;
        const prevScore = pair.previous.customFormatScore!;
        const nextScore = pair.replacement.customFormatScore!;

        const profileClause =
            fencedProfile === undefined
                ? ' (current profile could not be verified)'
                : ` under current profile ${fencedProfile}`;
        const detail =
            `Recent upgrade replaced ${pair.previous.title} (${prevQuality}, source: ${pair.prevClassified.sourceLabel}, CF score ${prevScore}) ` +
            `with ${pair.replacement.title} (${nextQuality}, source: ${pair.nextClassified.sourceLabel}, CF score ${nextScore})${profileClause}, ` +
            'consistent with a custom-format-score downgrade.';
        const remedy =
            fencedProfile === undefined
                ? `separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores so lower sources cannot outscore higher ones.`
                : `separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores in ${fencedProfile} so lower sources cannot outscore higher ones.`;

        findings.push({
            kind: 'cf_score_downgrade',
            confidence: 'likely',
            ...(profile !== undefined
                ? { rawProfile: profile.name, profile: profile.name }
                : mediaProfile?.profileName !== undefined
                  ? { profile: mediaProfile.profileName }
                  : {}),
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
