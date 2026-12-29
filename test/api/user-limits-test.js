/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0 */
/* globals before: false, after: false */

'use strict';

const { expect } = require('chai');
const { ObjectId } = require('mongodb');
const { buildApp } = require('./_inprocess');
const { createRoleToken, deleteRoleToken } = require('./_helpers');
const db = require('../../lib/db');
const consts = require('../../lib/consts');
const tools = require('../../lib/tools');
const { ensureLabels } = require('../../lib/label-handler');
const { USER_LIMIT_FIELDS } = require('../../lib/user-limits');

const call = async (app, method, url, payload, token) => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}), headers: token ? { 'x-access-token': token } : {} });
    expect(response.statusCode, `${method} ${url}: ${response.body}`).to.equal(200);
    return response.json();
};

const overrides = {
    maxMailboxes: 10,
    maxLabels: 2,
    maxRecipientsPerMessage: 3,
    maxApplicationPasswords: 1,
    maxMcpTokens: 2,
    autoreplyInterval: 60000,
    maxAutoreplies: 25,
    archiveTime: 7 * 24 * 3600 * 1000
};

describe('Per-user limits API', function () {
    this.timeout(30000); // eslint-disable-line no-invalid-this

    let app, user, ownToken;

    before(async () => {
        ({ app } = await buildApp());
        const run = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        user = (
            await call(app, 'POST', '/users', {
                username: `limits-${run}`,
                address: `limits-${run}@example.com`,
                password: 'test-password',
                ...overrides
            })
        ).id;
        ownToken = await createRoleToken('user', user);
    });

    after(async () => {
        if (ownToken) {
            await deleteRoleToken(ownToken.tokenHash);
        }
        if (user) {
            await db.database.collection('archived').deleteMany({ user: new ObjectId(user) });
            await call(app, 'DELETE', `/users/${user}`);
        }
        if (app) {
            await app.close();
        }
    });

    it('persists overrides and exposes configured values and effective allowances', async () => {
        const result = await call(app, 'GET', `/users/${user}`);
        const stored = await db.users.collection('users').findOne({ _id: new ObjectId(user) });
        for (const field of USER_LIMIT_FIELDS) {
            expect(stored[field], field).to.equal(overrides[field]);
            expect(result[field], field).to.equal(overrides[field]);
            expect(result.limits[field].allowed, field).to.equal(overrides[field]);
        }
        expect(result.limits.maxMailboxes.used).to.be.greaterThan(0);
        expect(result.limits.maxLabels.used).to.equal(0);
    });

    it('keeps cached usage counts in step with created and deleted resources', async () => {
        const getUsed = async () => {
            const { limits } = await call(app, 'GET', `/users/${user}`);
            return Object.fromEntries(['maxMailboxes', 'maxLabels', 'maxApplicationPasswords', 'maxMcpTokens', 'filters'].map(name => [name, limits[name].used]));
        };
        const initial = await getUsed();
        const cachedKeys = await db.redis.exists(...tools.usageKeys(user));
        expect(cachedKeys).to.equal(5);

        const resources = {
            mailboxes: { path: 'Usage' },
            filters: { query: { from: 'usage' }, action: { seen: true } },
            asps: { description: 'Usage', scopes: ['imap'] },
            'mcp-tokens': { description: 'Usage', role: 'mcp:read' }
        };
        const created = [];
        for (const [path, payload] of Object.entries(resources)) {
            created.push(`/users/${user}/${path}/${(await call(app, 'POST', `/users/${user}/${path}`, payload)).id}`);
        }
        expect(await getUsed()).to.deep.equal({
            maxMailboxes: initial.maxMailboxes + 1,
            maxLabels: initial.maxLabels,
            maxApplicationPasswords: initial.maxApplicationPasswords + 1,
            maxMcpTokens: initial.maxMcpTokens + 1,
            filters: initial.filters + 1
        });

        for (const url of created) {
            await call(app, 'DELETE', url);
        }
        expect(await getUsed()).to.deep.equal(initial);

        const label = { user: new ObjectId(user), name: 'Usage' };
        await ensureLabels(db.database, label.user, [label.name], { users: db.users, redis: db.redis });
        expect((await getUsed()).maxLabels).to.equal(initial.maxLabels + 1);
        // an existing label is not counted twice
        await ensureLabels(db.database, label.user, [label.name], { users: db.users, redis: db.redis });
        expect((await getUsed()).maxLabels).to.equal(initial.maxLabels + 1);
        await db.database.collection('labels').deleteOne(label);
        await tools.updateUsage(db.redis, label.user);
        expect(await getUsed()).to.deep.equal(initial);
    });

    for (const [path, collection, limit, payload] of [
        ['asps', 'asps', 'maxApplicationPasswords', { description: 'Usage expiry', scopes: ['imap'] }],
        ['mcp-tokens', 'mcptokens', 'maxMcpTokens', { description: 'Usage expiry', role: 'mcp:read' }]
    ]) {
        it(`refreshes ${path} usage after expiry and replacement`, async () => {
            const url = `/users/${user}/${path}`;
            const expired = await call(app, 'POST', url, payload);
            await call(app, 'GET', `/users/${user}`);
            await db.users.collection(collection).deleteOne({ _id: new ObjectId(expired.id) });

            const replacement = await call(app, 'POST', url, payload);
            const { limits } = await call(app, 'GET', `/users/${user}`);
            await call(app, 'DELETE', `${url}/${replacement.id}`);

            expect(limits[limit].used).to.equal(1);
        });
    }

    it('does not allow an account to change its own allowances', async () => {
        await call(app, 'PUT', `/users/${user}`, Object.fromEntries(USER_LIMIT_FIELDS.map(field => [field, 999999])), ownToken.accessToken);
        const stored = await db.users.collection('users').findOne({ _id: new ObjectId(user) });
        for (const field of USER_LIMIT_FIELDS) {
            expect(stored[field], field).to.equal(overrides[field]);
        }
    });

    it('rejects negative, fractional and unsafe integer allowances', async () => {
        for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            for (const field of USER_LIMIT_FIELDS) {
                const response = await app.inject({ method: 'PUT', url: `/users/${user}`, payload: { [field]: value } });
                expect(response.statusCode, `${field}: ${value}`).to.equal(400);
                expect(response.json().code).to.equal('InputValidationError');
                expect(JSON.stringify(response.json().details)).to.include(field);
            }
        }
    });

    it('enforces mailbox and label allowances while preserving existing resources after lowering', async () => {
        const mailboxes = (await call(app, 'GET', `/users/${user}/mailboxes`)).results;
        await call(app, 'PUT', `/users/${user}`, { maxMailboxes: mailboxes.length - 1 });
        const mailboxResponse = await app.inject({ method: 'POST', url: `/users/${user}/mailboxes`, payload: { path: 'Over limit' } });
        expect(mailboxResponse.statusCode).to.equal(400);
        expect(mailboxResponse.json().code).to.equal('DisallowedMailboxMethod');
        expect((await call(app, 'GET', `/users/${user}/mailboxes`)).results).to.have.length(mailboxes.length);
        await call(app, 'PUT', `/users/${user}`, { maxMailboxes: overrides.maxMailboxes });

        await call(app, 'POST', `/users/${user}/labels`, { name: 'First' });
        await call(app, 'POST', `/users/${user}/labels`, { name: 'Second' });
        const labelResponse = await app.inject({ method: 'POST', url: `/users/${user}/labels`, payload: { name: 'Third' } });
        expect(labelResponse.statusCode).to.equal(400);
        expect(labelResponse.json().code).to.equal('LabelLimitExceeded');
        await call(app, 'PUT', `/users/${user}`, { maxLabels: 1 });
        await call(app, 'POST', `/users/${user}/labels`, { name: 'First' });
        expect((await call(app, 'GET', `/users/${user}/labels`)).labels).to.have.length(2);
        await call(app, 'PUT', `/users/${user}`, { maxLabels: overrides.maxLabels });
    });

    it('does not expose or accept removed per-user size fields', async () => {
        const userData = await call(app, 'GET', `/users/${user}`);
        for (const field of ['maxMessageSize', 'maxAttachmentSize']) {
            expect(userData).not.to.have.property(field);
            expect(userData.limits).not.to.have.property(field);
            for (const [method, url] of [
                ['PUT', `/users/${user}`],
                ['POST', '/users']
            ]) {
                const response = await app.inject({
                    method,
                    url,
                    payload: method === 'POST' ? { username: 'unused-size-field', password: 'test-password', [field]: 128 } : { [field]: 128 }
                });
                expect(response.statusCode).to.equal(400);
                expect(response.json().code).to.equal('InputValidationError');
                expect(JSON.stringify(response.json().details)).to.include(field);
            }
        }
    });

    it('enforces the per-user persistent MCP token allowance', async () => {
        const tokens = [];
        try {
            tokens.push((await call(app, 'POST', `/users/${user}/mcp-tokens`, { description: 'First', role: 'mcp:read' })).id);
            tokens.push((await call(app, 'POST', `/users/${user}/mcp-tokens`, { description: 'Second', role: 'mcp:read' })).id);
            const response = await app.inject({ method: 'POST', url: `/users/${user}/mcp-tokens`, payload: { description: 'Third', role: 'mcp:read' } });
            expect(response.statusCode).to.equal(403);
            expect(response.json().code).to.equal('TooMany');
        } finally {
            for (const token of tokens) {
                await call(app, 'DELETE', `/users/${user}/mcp-tokens/${token}`);
            }
        }
    });

    it('enforces the per-user application password allowance and permits inheritance again', async () => {
        await call(app, 'POST', `/users/${user}/asps`, { description: 'First', scopes: ['imap'] });
        const rejected = await app.inject({ method: 'POST', url: `/users/${user}/asps`, payload: { description: 'Second', scopes: ['imap'] } });
        expect(rejected.statusCode).to.equal(403);
        expect(rejected.json().code).to.equal('TooMany');
        await call(app, 'PUT', `/users/${user}`, { maxApplicationPasswords: 0 });
        await call(app, 'POST', `/users/${user}/asps`, { description: 'Second', scopes: ['imap'] });
    });

    it('updates all allowances and resets them to deployment defaults with zero', async () => {
        const updated = Object.fromEntries(USER_LIMIT_FIELDS.map(field => [field, overrides[field] * 2]));
        await call(app, 'PUT', `/users/${user}`, updated);
        const result = await call(app, 'GET', `/users/${user}`);
        for (const field of USER_LIMIT_FIELDS) {
            expect(result[field], field).to.equal(updated[field]);
            expect(result.limits[field].allowed, field).to.equal(updated[field]);
        }
        await call(app, 'PUT', `/users/${user}`, Object.fromEntries(USER_LIMIT_FIELDS.map(field => [field, 0])));
        const inherited = await call(app, 'GET', `/users/${user}`);
        const { value: defaultArchiveTime } = await call(app, 'GET', '/settings/const:archive:time');
        for (const field of USER_LIMIT_FIELDS) {
            expect(inherited[field], field).to.equal(0);
            if (field === 'archiveTime') {
                expect(inherited.limits[field].allowed, field).to.equal(defaultArchiveTime);
            } else {
                expect(inherited.limits[field].allowed, field).to.be.greaterThan(0);
            }
        }
        expect(inherited.limits.maxLabels.allowed).to.equal(consts.MAX_LABELS);
    });

    it('sets the expiry of newly archived messages from the effective archive time', async () => {
        const { id: mailbox } = await call(app, 'POST', `/users/${user}/mailboxes`, { path: 'Archive expiry' });
        const messagesUrl = `/users/${user}/mailboxes/${mailbox}/messages`;
        const { settings } = await call(app, 'GET', '/settings?filter=const:archive:time');
        const defaultArchiveTime = settings[0].value;

        const upload = () => call(app, 'POST', messagesUrl, { subject: 'Archive expiry', text: 'Archive expiry test' });
        for (const [archiveTime, expected] of [
            [overrides.archiveTime, overrides.archiveTime],
            [0, defaultArchiveTime]
        ]) {
            await call(app, 'PUT', `/users/${user}`, { archiveTime });
            const { message } = await upload();
            await call(app, 'DELETE', `${messagesUrl}/${message.id}`);

            const first = await upload();
            const second = await upload();
            const result = await call(app, 'DELETE', messagesUrl);
            expect(result).to.include({ deleted: 2, errors: 0 });

            for (const uid of [message.id, first.message.id, second.message.id]) {
                const archived = await db.database.collection('archived').findOne({ user: new ObjectId(user), mailbox: new ObjectId(mailbox), uid });
                expect(archived).to.exist;
                expect(archived.rdate - archived.archived.getTime()).to.equal(expected);
            }
        }
    });
});
