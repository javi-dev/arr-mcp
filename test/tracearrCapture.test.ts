import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTracearrCapture } from '../scripts/lib/tracearrCapture.ts';

it('keeps the recorded Tracearr links stable across a capture', () => {
    const capture = createTracearrCapture();
    for (const endpoint of ['servers', 'users', 'history'] as const) {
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
