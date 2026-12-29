'use strict';

const { expect } = require('chai');
const crypto = require('crypto');
const { BSON, ObjectId } = require('mongodb');
const { before, after } = require('mocha');
const { buildApp } = require('./_inprocess');
const { buildDump, createRoleToken, deleteRoleToken } = require('./_helpers');
const db = require('../../lib/db');

describe('Roles API', function () {
    this.timeout(120000); // eslint-disable-line no-invalid-this

    let app;
    let rootToken;
    const tokens = [];
    const roleNames = [];
    const users = [];

    const request = (method, url, token = rootToken.accessToken, payload) => {
        const options = {
            method,
            url,
            headers: { 'x-access-token': token }
        };
        if (payload) {
            options.payload = payload;
        }
        return app.inject(options);
    };

    const createRole = async (name, permissions, token = rootToken.accessToken) => {
        const response = await request('POST', '/roles', token, { name, permissions });
        expect(response.statusCode).to.equal(200, response.body);
        expect(response.json().id).to.equal(name);
        roleNames.push(name);
        return response.json();
    };

    const createToken = async (role, user) => {
        const token = await createRoleToken(role, user);
        tokens.push(token.tokenHash);
        return token;
    };

    before(async () => {
        ({ app } = await buildApp());
        rootToken = await createToken('root');
    });

    after(async () => {
        if (app) {
            for (const user of users) {
                await request('DELETE', `/users/${user}`);
            }
            await app.close();
        }
        for (const tokenHash of tokens) {
            await deleteRoleToken(tokenHash);
        }
        if (roleNames.length) {
            await db.users.collection('roles').deleteMany({ _id: { $in: roleNames } });
            await db.database.collection('tasks').deleteMany({ task: 'role-delete', 'data.role': { $in: roleNames } });
        }
    });

    it('protects privileged credentials while allowing default account management', async () => {
        const created = await request('POST', '/users', rootToken.accessToken, {
            username: `credentials-${new ObjectId()}`,
            password: 'Original-password-123',
            allowUnsafe: true,
            role: 'root'
        });
        expect(created.statusCode).to.equal(200, created.body);
        const user = created.json().id;
        users.push(user);
        const path = `/users/${user}`;
        const password = { password: 'Replacement-password-123', allowUnsafe: true };
        const credentialRoutes = [
            ['PUT', '', password],
            ['PUT', '', { password: false }],
            ['PUT', '', { disable2fa: true }],
            ['PUT', '', { require2faEnabled: false }],
            ['POST', '/password/reset', {}],
            ['POST', '/asps', { description: 'test' }],
            ['POST', '/mcp-tokens', { description: 'test', role: 'mcp:read' }],
            ['DELETE', '/2fa'],
            ['PUT', '/2fa/custom', {}],
            ['DELETE', '/2fa/custom'],
            ['POST', '/2fa/totp/setup', { issuer: 'WildDuck' }],
            ['POST', '/2fa/totp/enable', { token: '123456' }],
            ['DELETE', '/2fa/totp'],
            ['POST', '/2fa/webauthn/registration-challenge', { description: 'test', origin: 'https://example.com' }],
            ['POST', '/2fa/webauthn/registration-attestation', { challenge: 'aa', rawId: 'aa', clientDataJSON: 'aa', attestationObject: 'aa' }],
            ['DELETE', `/2fa/webauthn/credentials/${new ObjectId()}`]
        ];
        for (const role of ['manager', 'webmail']) {
            const { accessToken } = await createToken(role);
            for (const [method, suffix, payload] of credentialRoutes) {
                const response = await request(method, path + suffix, accessToken, payload);
                expect(response.statusCode, `${role} ${method} ${suffix} ${response.body}`).to.equal(403);
                expect(response.json().code).to.equal('MissingPrivileges');
            }
        }

        const exporter = await createToken('export');
        const entry = BSON.serialize({ _id: new ObjectId(), user: new ObjectId(user) });
        const imported = await app.inject({
            method: 'POST',
            url: '/data/import',
            headers: { 'x-access-token': exporter.accessToken, 'content-type': 'application/octet-stream' },
            payload: await buildDump({ type: 'wildduck_data_export' }, [{ client: 'users', collection: 'asps', entry }])
        });
        expect(imported.statusCode).to.equal(403, imported.body);
        expect(imported.json().code).to.equal('MissingPrivileges');

        expect((await request('PUT', path, rootToken.accessToken, { role: null })).statusCode).to.equal(200);
        for (const role of ['manager', 'webmail']) {
            const { accessToken } = await createToken(role);
            const response = await request('PUT', path, accessToken, { ...password, password: password.password + role });
            expect(response.statusCode).to.equal(200, response.body);
            for (const [method, suffix, payload] of credentialRoutes) {
                const result = await request(method, path + suffix, accessToken, payload);
                const context = `${role} ${method} ${suffix} ${result.body}`;
                if (role === 'manager' && suffix === '/mcp-tokens') {
                    // Managers lack the read grants needed to issue cross-account MCP tokens.
                    expect(result.statusCode, context).to.equal(403);
                    expect(result.json().code).to.equal('MissingPrivileges');
                } else {
                    expect(result.statusCode, context).to.not.equal(403);
                }
            }
        }
    });

    it('drops role and permissions from imported accounts', async () => {
        const { accessToken } = await createToken('export');
        const _id = new ObjectId();
        const entry = BSON.serialize({ _id, username: `import-${_id}`, role: 'root', permissions: { users: { read: false } } });
        const payload = await buildDump({ type: 'wildduck_data_export' }, [{ client: 'users', collection: 'users', entry }]);
        try {
            const response = await app.inject({
                method: 'POST',
                url: '/data/import',
                headers: { 'x-access-token': accessToken, 'content-type': 'application/octet-stream' },
                payload
            });
            expect(response.statusCode).to.equal(200, response.body);
            expect(response.json().result.imported).to.equal(1);
            const imported = await db.users.collection('users').findOne({ _id });
            expect(imported).not.to.have.property('role');
            expect(imported).not.to.have.property('permissions');
        } finally {
            await db.users.collection('users').deleteOne({ _id });
        }
    });

    it('round trips custom capabilities and resolves own-account grants and denies', async () => {
        const permissions = {
            users: { 'read:own': ['*'] },
            messages: { 'read:any': ['*'], 'update:own': ['*'] },
            custom: { contacts: true, signatures: false, 'folders.manage': true }
        };
        const role = await createRole(`capabilities-${new ObjectId()}`, permissions);
        expect(role.permissions).to.deep.equal(permissions);
        const details = await request('GET', `/roles/${role.id}`);
        expect(details.json().permissions.custom).to.deep.equal(permissions.custom);
        const listing = await request('GET', '/roles?limit=250');
        expect(listing.json().results.find(entry => entry.id === role.id).permissions.custom).to.deep.equal(permissions.custom);

        const username = `capabilities-${crypto.randomBytes(6).toString('hex')}`;
        const password = 'Capabilities-test-password-123';
        const created = await request('POST', '/users', rootToken.accessToken, {
            username,
            password,
            allowUnsafe: true,
            role: role.id,
            permissions: { messages: { update: false }, custom: { contacts: false, signatures: true } }
        });
        expect(created.statusCode).to.equal(200, created.body);
        const user = created.json().id;
        users.push(user);
        const token = await createToken('user', user);
        let response = await request('GET', `/users/${user}`, token.accessToken);
        expect(response.statusCode).to.equal(200, response.body);
        let effective = response.json().effectivePermissions;
        expect(effective.custom).to.deep.equal({ contacts: false, signatures: false, 'folders.manage': true });
        expect(effective.resources.messages).to.include({ 'read:own': true, 'read:any': true, 'update:own': false });
        expect((await request('GET', `/users/${user}`)).json()).not.to.have.property('effectivePermissions');
        for (const path of ['/preauth', '/authenticate']) {
            response = await request('POST', path, rootToken.accessToken, { username, ...(path === '/authenticate' ? { password } : {}) });
            expect(response.statusCode).to.equal(200, response.body);
            expect(response.json().effectivePermissions).to.deep.equal(effective);
        }
        response = await request('PUT', `/roles/${role.id}`, rootToken.accessToken, {
            permissions: { ...permissions, custom: { contacts: true, signatures: true } }
        });
        expect(response.statusCode).to.equal(200, response.body);
        response = await request('PUT', `/users/${user}`, rootToken.accessToken, { permissions: { custom: { signatures: false } } });
        expect(response.statusCode).to.equal(200, response.body);
        effective = (await request('GET', `/users/${user}`, token.accessToken)).json().effectivePermissions;
        expect(effective.custom).to.deep.equal({ contacts: true, signatures: false });
        expect(effective.resources.messages['update:own']).to.equal(true);
    });

    it('lists active system roles and prevents changing or deleting them', async () => {
        const listing = await request('GET', '/roles?limit=250');
        expect(listing.statusCode).to.equal(200);
        const roles = listing.json().results;
        expect(roles.some(role => role.name === 'root')).to.equal(true);
        const root = roles.find(role => role.name === 'root');
        expect(root.id).to.equal('root');

        const update = await request('PUT', `/roles/${root.id}`, rootToken.accessToken, { description: 'changed' });
        expect(update.statusCode).to.equal(403);
        expect(update.json().code).to.equal('SystemRoleProtected');
        const deletion = await request('DELETE', `/roles/${root.id}`);
        expect(deletion.statusCode).to.equal(403);
        expect(deletion.json().code).to.equal('SystemRoleProtected');
    });

    it('allows custom role management through persisted grants and hides tombstones', async () => {
        const managerPermissions = {
            roles: {
                'create:any': ['*'],
                'read:any': ['*'],
                'update:any': ['*'],
                'delete:any': ['*']
            },
            messages: { 'read:any': ['id', 'subject'] }
        };
        const manager = await createRole(`role-manager-${new ObjectId()}`, managerPermissions);
        const managerToken = await createToken(manager.id);
        const customPermissions = { messages: { 'read:any': ['id', 'subject'] } };
        const created = await createRole(`custom-${new ObjectId()}`, customPermissions, managerToken.accessToken);
        expect(created.permissions.messages).to.deep.equal(customPermissions.messages);

        const changed = await request('PUT', `/roles/${created.id}`, managerToken.accessToken, { description: 'Updated' });
        expect(changed.statusCode).to.equal(200);
        expect(changed.json().description).to.equal('Updated');

        const deleted = await request('DELETE', `/roles/${created.id}`, managerToken.accessToken);
        expect(deleted.statusCode).to.equal(200);
        expect(deleted.json().success).to.equal(true);
        const missing = await request('GET', `/roles/${created.id}`, managerToken.accessToken);
        expect(missing.statusCode).to.equal(404);
        expect(missing.json().code).to.equal('RoleNotFound');
        const recreated = await request('POST', '/roles', rootToken.accessToken, { name: created.name, permissions: {} });
        expect(recreated.statusCode).to.equal(409);
        expect(recreated.json().code).to.equal('RoleExists');
    });

    it('prevents role writers from escalating their own role or creating broader grants', async () => {
        const permissions = {
            roles: { 'create:any': ['*'], 'read:any': ['*'], 'update:any': ['*'] },
            messages: { 'read:own': ['id', 'subject'] },
            custom: { export: true }
        };
        const delegate = await createRole(`delegated-${new ObjectId()}`, permissions);
        const token = await createToken(delegate.id);
        for (const extra of [
            { users: { 'update:any': ['*'] } },
            { messages: { 'read:any': ['id'] } },
            { messages: { 'read:own': ['*'] } },
            { rolegrants: { 'update:any': ['*'] } },
            { custom: { export: true, billing: true } }
        ]) {
            const expanded = { ...permissions, ...extra };
            let response = await request('PUT', `/roles/${delegate.id}`, token.accessToken, { permissions: expanded });
            expect(response.statusCode).to.equal(403, response.body);
            expect(response.json().code).to.equal('MissingPrivileges');
            const name = `denied-${new ObjectId()}`;
            response = await request('POST', '/roles', token.accessToken, { name, permissions: expanded });
            if (response.statusCode === 200) {
                roleNames.push(name);
            }
            expect(response.statusCode).to.equal(403, response.body);
            expect(response.json().code).to.equal('MissingPrivileges');
        }
        expect((await request('GET', `/roles/${delegate.id}`)).json().permissions).to.deep.equal(permissions);

        const subset = { messages: { 'read:own': ['subject'] }, custom: { export: true } };
        const created = await createRole(`subset-${new ObjectId()}`, subset, token.accessToken);
        expect(created.permissions).to.deep.equal(subset);
        const response = await request('PUT', `/roles/${created.id}`, token.accessToken, { permissions: {} });
        expect(response.statusCode).to.equal(200, response.body);
    });

    it('paginates roles and rejects immutable and server-managed fields', async () => {
        const first = (await request('GET', '/roles?limit=1')).json();
        expect(first.results).to.have.length(1);
        expect(first.nextCursor).to.be.a('string');
        const nextCursor = encodeURIComponent(first.nextCursor);
        const next = (await request('GET', `/roles?limit=1&next=${nextCursor}`)).json();
        expect(next.page).to.equal(2);
        expect(next.results[0].id).not.to.equal(first.results[0].id);
        const previousCursor = encodeURIComponent(next.previousCursor);
        const previous = (await request('GET', `/roles?limit=1&previous=${previousCursor}`)).json();
        expect(previous.results[0].id).to.equal(first.results[0].id);
        const created = await createRole(`immutable-${new ObjectId()}`, {});
        const invalidUpdates = [{ name: 'renamed' }, { isSystem: true }, { id: new ObjectId().toHexString() }, { created: new Date().toISOString() }];
        for (const payload of invalidUpdates) {
            const response = await request('PUT', `/roles/${created.id}`, rootToken.accessToken, payload);
            expect(response.statusCode).to.equal(400);
            expect(response.json().code).to.equal('InputValidationError');
            expect(response.json().details).to.have.property(Object.keys(payload)[0]);
        }
        const unauthorized = await createToken('manager');
        expect((await request('GET', '/roles', unauthorized.accessToken)).statusCode).to.equal(403);
    });

    it('ignores unknown-resource grants and validates scope, action, and attributes', async () => {
        const inert = await createRole(`unknown-resource-${new ObjectId()}`, { unknownResource: { 'read:any': ['*'] } });
        const inertToken = await createToken(inert.id);
        const denied = await request('GET', '/roles', inertToken.accessToken);
        expect(denied.statusCode).to.equal(403);
        expect(denied.json().code).to.equal('MissingPrivileges');

        for (const permissions of [{ roles: { 'read:team': ['*'] } }, { roles: { 'publish:any': ['*'] } }, { roles: { 'read:any': [''] } }]) {
            const response = await request('POST', '/roles', rootToken.accessToken, { name: `invalid-${new ObjectId()}`, permissions });
            expect(response.statusCode).to.equal(400);
            expect(response.json().code).to.equal('InputValidationError');
        }
    });

    it('filters role reads and applies edited grants on the next service-token request', async () => {
        const reader = await createRole(`role-reader-${new ObjectId()}`, { roles: { 'read:any': ['id', 'name'] } });
        const readerToken = await createToken(reader.id);

        let response = await request('GET', '/roles', readerToken.accessToken);
        expect(response.statusCode).to.equal(200);
        expect(response.json().results.length).to.be.greaterThan(0);
        for (const role of response.json().results) {
            expect(Object.keys(role).sort()).to.deep.equal(['id', 'name']);
        }

        response = await request('PUT', `/roles/${reader.id}`, rootToken.accessToken, { permissions: {} });
        expect(response.statusCode).to.equal(200);
        response = await request('GET', '/roles', readerToken.accessToken);
        expect(response.statusCode).to.equal(403);
        expect(response.json().code).to.equal('MissingPrivileges');
    });

    it('keeps user restrictions after assigned-role deletion and rejects deleted or unknown explicit role names', async () => {
        const assigned = await createRole(`assigned-${new ObjectId()}`, {
            users: { 'read:any': ['*'] },
            roles: { 'read:any': ['*'] }
        });
        const username = `roles-${crypto.randomBytes(6).toString('hex')}`;
        const userData = {
            username,
            password: false,
            address: `${username}@example.org`,
            name: 'Role fallback test',
            role: assigned.id,
            permissions: { users: { read: false } }
        };
        const createdUser = await request('POST', '/users', rootToken.accessToken, userData);
        expect(createdUser.statusCode).to.equal(200);
        const userId = createdUser.json().id;
        const storedUser = await db.users.collection('users').findOne({ _id: new ObjectId(userId) });
        expect(storedUser.role).to.equal(assigned.id);
        users.push(userId);
        const userToken = await createToken('user', userId);

        let response = await request('GET', '/users/me', userToken.accessToken);
        expect(response.statusCode).to.equal(403);
        expect(response.json().code).to.equal('MissingPrivileges');

        const explicitToken = await createToken(assigned.id);
        response = await request('GET', '/roles', explicitToken.accessToken);
        expect(response.statusCode).to.equal(200);

        response = await request('DELETE', `/roles/${assigned.id}`);
        expect(response.statusCode).to.equal(200);
        response = await request('GET', '/users/me', userToken.accessToken);
        expect(response.statusCode).to.equal(403);
        expect(response.json().code).to.equal('MissingPrivileges');

        response = await request('GET', '/roles', explicitToken.accessToken);
        expect(response.statusCode).to.equal(403);

        const unknownToken = await createToken(`unknown-role-${new ObjectId()}`);
        response = await request('GET', '/roles', unknownToken.accessToken);
        expect(response.statusCode).to.equal(403);
    });
});
