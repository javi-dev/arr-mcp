import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTitleScrubber } from '../scripts/lib/titleCapture.ts';
import { createTracearrCapture } from '../scripts/lib/tracearrCapture.ts';

it('keeps the recorded Tracearr links stable across a capture', () => {
    const capture = createTracearrCapture();
    for (const endpoint of ['servers', 'users'] as const) {
        const recorded: unknown = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'tracearr', endpoint + '.json'), 'utf8'));
        expect(capture[endpoint](recorded)).toEqual(recorded);
    }
});

it('links plays to the right account when one identity has accounts on two servers', () => {
    const capture = createTracearrCapture();
    const servers = capture.servers({ data: [{ server_id: 'a' }, { server_id: 'b' }] }).data;
    const accounts = ['b', 'a', 'b'].map((server_id, i) => ({
        server_id, server_user_id: 'account' + i, external_user_id: 'external' + i, username: 'user' + (i + 1)
    }));
    const identity = capture.users({ data: [{ id: 'identity', accounts }] }).data[0]!;
    expect(identity.accounts.map(a => a.server_id)).toEqual([servers[1]!.server_id, servers[0]!.server_id, servers[1]!.server_id]);
    expect(new Set(identity.accounts.map(a => a.server_user_id)).size).toBe(3);
    expect(new Set(identity.accounts.map(a => a.external_user_id)).size).toBe(3);
    const plays = capture.history({ data: accounts.toReversed().map(a => ({ server_id: a.server_id, user: { ...a, id: 'identity' } })) });
    expect(plays.data.map(p => [p.server_id, p.user?.id, p.user?.server_user_id, p.user?.username])).toEqual(
        identity.accounts.toReversed().map(a => [a.server_id, identity.id, a.server_user_id, a.username])
    );
    expect(JSON.stringify([identity, plays])).not.toMatch(/"(account\d|external\d|identity|a|b)"/);
});

it('keeps series distinct and preserves repeated episodes and specials in watched media', () => {
    const capture = createTracearrCapture();
    const episode = (id: number, season: number, number: number) => ({
        show_media_id: 'series-' + id, show_title: 'CanarySeries' + id, show_imdb_id: 'tt' + id,
        show_tmdb_id: id, show_tvdb_id: id + 10, season_number: season, episode_number: number,
        media_id: [id, season, number].join('-'), title: 'CanaryEpisode', media_type: 'episode'
    });
    const data = [episode(41, 0, 7), episode(42, 0, 7), episode(41, 2, 1)];
    const [first, other, next] = capture.played({ data }).data;
    for (const key of ['show_media_id', 'show_title', 'show_imdb_id', 'show_tmdb_id', 'show_tvdb_id']) {
        expect(first![key]).toBeDefined();
        expect(first![key]).toBe(next![key]);
        expect(first![key]).not.toBe(other![key]);
    }
    expect(first).toMatchObject({ season_number: 0, episode_number: 7 });
    expect(next).toMatchObject({ season_number: 2, episode_number: 1 });
    const repeated = capture.played({ data: data.toReversed() }).data[2];
    expect(repeated).toEqual(first);
    expect(JSON.stringify([first, other, next])).not.toMatch(/Canary|series-|tt41|tt42/);
});

it('separates show id sources and keeps absent fields empty', () => {
    const capture = createTracearrCapture();
    const base = { show_media_id: null, show_title: 'CanarySeries', season_number: null, episode_number: null };
    const [tmdb, tvdb, repeat] = capture.played({ data: [
        { ...base, show_tmdb_id: 50 }, { ...base, show_tvdb_id: 50 }, { ...base, show_tmdb_id: 50 }
    ] }).data;
    expect(tmdb!.show_title).not.toBe(tvdb!.show_title);
    expect(tmdb).toEqual(repeat);
    expect(tmdb).toMatchObject({ show_media_id: null, season_number: null, episode_number: null });
});

it('keeps history stable through the full title scrub and recapture', () => {
    const recorded: unknown = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'tracearr', 'history.json'), 'utf8'));
    const body = createTracearrCapture().history(recorded);
    const scrubber = createTitleScrubber();
    const [written] = scrubber.scrubBatch([{ service: 'tracearr', endpoint: 'history', body }]);
    expect(written).toEqual(body);
    expect(scrubber.buildObservedTitleDenylist()).toEqual([]);
    expect(createTracearrCapture().history(written)).toEqual(written);
});

it('preserves the history groups used by transcode totals without leaking titles', () => {
    const film = { media_type: 'movie', media_title: 'CanaryMovie', year: 1990 };
    const episode = { media_type: 'episode', media_title: 'CanaryEpisode', show_title: 'CanarySeries' };
    const { data } = createTracearrCapture().history({ data: [
        film, film, { ...film, year: 2020 }, episode, { ...episode, show_title: 'CanarySeriesTwo' }, { ...episode, is_transcode: true }
    ] });
    const films = data.filter(r => r.media_type === 'movie');
    const shows = data.filter(r => r.media_type === 'episode');
    expect(films).toHaveLength(3);
    expect(new Set(films.map(r => r.media_title)).size).toBe(1);
    expect(films[0]!.year).toEqual(films[1]!.year);
    expect(films[0]!.year).not.toEqual(films[2]!.year);
    expect(shows[0]!.show_title).toEqual(shows[1]!.show_title);
    expect(shows[0]!.show_title).not.toEqual(shows[2]!.show_title);
    expect(JSON.stringify(data)).not.toContain('Canary');
});

it('keeps same-title remakes distinct in watched media and consistent with history', () => {
    const capture = createTracearrCapture();
    const years = [1990, 2020, null, 1990];
    const watched = capture.played({ data: years.map(year => ({ media_type: 'movie', title: 'CanaryMovie', year })) }).data;
    const history = capture.history({ data: years.toReversed().map(year => ({ media_type: 'movie', media_title: 'CanaryMovie', year })) }).data;
    expect(new Set(watched.map(row => row.title)).size).toBe(1);
    expect(watched[0]!.year).not.toEqual(watched[1]!.year);
    expect(watched[2]!.year).toBeNull();
    expect(watched[3]!.year).toEqual(watched[0]!.year);
    expect(watched.map(row => row.year)).toEqual(history.map(row => row.year).reverse());
});
