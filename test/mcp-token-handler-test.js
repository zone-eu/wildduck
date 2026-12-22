'use strict';

const chai = require('chai');
const { ObjectId } = require('mongodb');
const McpTokenHandler = require('../lib/mcp-token-handler');
const consts = require('../lib/consts');
const roles = require('../lib/roles');
const mcpRoutes = require('../lib/mcp-access');
const config = require('@zone-eu/wild-config');

const expect = chai.expect;
const roleDefinitions = config.api.roles;

function matchesId(left, right) {
    return left && right && left.toString() === right.toString();
}

class TokenCollection {
    constructor() {
        this.entries = [];
        this.updates = [];
    }

    async insertOne(entry) {
        let _id = new ObjectId();
        this.entries.push({ ...entry, _id });
        return { insertedId: _id };
    }

    async findOne(query) {
        const entry = this.entries.find(candidate => {
            const matchesHash = !query.hash || candidate.hash === query.hash;
            const matchesIdFilter = !query._id || matchesId(candidate._id, query._id);
            return matchesHash && matchesIdFilter;
        });
        return entry || null;
    }

    async countDocuments(query) {
        const matchingEntries = this.entries.filter(entry => matchesId(entry.user, query.user));
        return matchingEntries.length;
    }

    find(query, options) {
        const values = this.entries.filter(entry => matchesId(entry.user, query.user));
        return {
            sort() {
                return this;
            },
            async toArray() {
                return values.map(entry => {
                    const value = { ...entry };
                    if (options?.projection?.hash === false) {
                        delete value.hash;
                    }
                    return value;
                });
            }
        };
    }

    async findOneAndDelete(query) {
        const index = this.entries.findIndex(entry => matchesId(entry._id, query._id) && matchesId(entry.user, query.user));
        if (index < 0) {
            return { value: null };
        }
        const [value] = this.entries.splice(index, 1);
        return { value };
    }

    async updateOne(query, update) {
        this.updates.push({ query, update });
        const entry = this.entries.find(candidate => matchesId(candidate._id, query._id));
        if (!entry) {
            return { modifiedCount: 0 };
        }
        const threshold = query.$or?.[1]?.used?.$lte;
        if (!entry.used || (threshold && entry.used <= threshold)) {
            Object.assign(entry, update.$set);
            return { modifiedCount: 1 };
        }
        return { modifiedCount: 0 };
    }
}

function createFixture(options = {}) {
    const user = {
        _id: new ObjectId(),
        username: 'alice',
        unameview: 'alice',
        address: 'alice@example.com',
        authVersion: 4,
        ...options.user
    };
    const tokens = new TokenCollection();
    const address = { addrview: 'alice@example.com', user: user._id };
    const usersCollection = {
        async findOne(query, { projection } = {}) {
            const matchesUserId = query._id && matchesId(query._id, user._id);
            if (!matchesUserId && query.unameview !== user.unameview) {
                return null;
            }
            if (projection) {
                return Object.fromEntries(Object.entries(user).filter(([key]) => key === '_id' || projection[key]));
            }
            return user;
        }
    };
    const addressesCollection = {
        async findOne(query) {
            if (query.addrview === address.addrview) {
                return address;
            }
            return null;
        }
    };
    const roleCollection = {
        async findOne(query) {
            if (query._id === options.missingRole) {
                return null;
            }
            for (const [name, permissions] of Object.entries({ ...roleDefinitions, ...options.roles })) {
                if (query._id === name) {
                    return {
                        _id: name,
                        name,
                        description: '',
                        permissions,
                        isSystem: true,
                        deleted: false,
                        systemSource: name
                    };
                }
            }
            return null;
        }
    };
    const database = {
        collection(name) {
            if (name === 'mcptokens') {
                return tokens;
            }
            if (name === 'users') {
                return usersCollection;
            }
            if (name === 'addresses') {
                return addressesCollection;
            }
            if (name === 'roles') {
                return roleCollection;
            }
            throw new Error(`Unexpected collection ${name}`);
        }
    };
    const authlog = [];
    // Stands in for UserHandler.checkAddress: a username maps to unameview, an address goes
    // through address resolution. The handler must work through this seam, not around it.
    const userHandler = {
        async checkAddress(value) {
            if (!value.includes('@')) {
                return { unameview: value.toLowerCase() };
            }
            if (address.addrview === value) {
                return { _id: address.user };
            }
            return false;
        }
    };
    const handler = new McpTokenHandler({
        users: database,
        userHandler,
        counters: options.counters,
        logSuccessfulAuth: options.logSuccessfulAuth,
        logAuthEvent: async (user, entry) => {
            authlog.push({ user: user && user.toString(), ...entry });
            return true;
        }
    });

    return { user, tokens, database, authlog, handler };
}

async function expectCode(promise, code) {
    let thrown;
    try {
        await promise;
    } catch (err) {
        thrown = err;
    }
    expect(thrown).to.be.instanceOf(Error);
    expect(thrown.code).to.equal(code);
    return thrown;
}

describe('MCP token handler', () => {
    it('uses the application-password management policy without granting management to mcp:read', () => {
        expect(roles.can('root').createAny('mcptokens').granted).to.equal(true);
        expect(roles.can('manager').readAny('mcptokens').granted).to.equal(true);
        expect(roles.can('webmail').deleteAny('mcptokens').granted).to.equal(true);
        expect(roles.can('user').createOwn('mcptokens').granted).to.equal(true);
        expect(roles.can('mcp:read').readOwn('mcptokens').granted).to.equal(false);
        expect(roles.can('mcp:read').createOwn('messages').granted).to.equal(false);
        expect(roles.can('mcp:read').updateOwn('messages').granted).to.equal(false);
        expect(roles.can('mcp:read').deleteOwn('messages').granted).to.equal(false);
    });

    it('creates a dedicated token once and stores only its SHA-256 hash', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });

        expect(created.token).to.match(/^wdmcp_\d[a-f0-9]{72}$/);
        expect(created.expires).to.equal(undefined);
        expect(created.role).to.equal('mcp:read');
        expect(created.audience).to.equal('mcp');
        expect(fixture.tokens.entries).to.have.length(1);
        expect(fixture.tokens.entries[0]).not.to.have.property('token');
        expect(fixture.tokens.entries[0].hash).to.equal(McpTokenHandler.hashToken(created.token));
        expect(fixture.tokens.entries[0].hash).not.to.include(created.token);
        expect(fixture.tokens.entries[0].authVersion).to.equal(4);

        let listed = await fixture.handler.list(fixture.user._id);
        expect(listed).to.have.length(1);
        expect(listed[0]).to.include({ id: created.id, description: 'Codex', role: 'mcp:read', audience: 'mcp' });
        expect(listed[0]).not.to.have.any.keys('hash', 'token', 'user', 'authVersion');
    });

    it('uses explicit personal token grants and applies account denials on the next request', async () => {
        const fixture = createFixture();
        const permissions = { labels: { 'read:own': ['metaData'], 'create:own': ['name'] } };
        const personal = await fixture.handler.create(fixture.user._id, { description: 'Label client', permissions });
        const [listed] = await fixture.handler.list(fixture.user._id);
        expect(listed.permissions).to.deep.equal(permissions);

        const checkToken = async () => roles.can((await fixture.handler.authenticate(personal.token)).roleSnapshot);
        let access = await checkToken();
        expect(access.readOwn('labels').filter({ id: 'id', metaData: {}, hidden: true })).to.deep.equal({ metaData: {} });
        expect(access.createOwn('labels').attributes).to.deep.equal(['name']);
        expect(access.deleteOwn('labels').granted).to.equal(false);

        fixture.user.permissions = { labels: { create: false } };
        access = await checkToken();
        expect(access.createOwn('labels').granted).to.equal(false);
        expect(access.readOwn('labels').granted).to.equal(true);
        await expectCode(fixture.handler.create(fixture.user._id, { description: 'Denied grant', permissions }), 'MissingPrivileges');
    });

    it('keeps a personal token usable when the account denies an operation in its custom role', async () => {
        const custom = {
            labels: { 'create:own': ['*'] },
            mailboxes: { 'read:own': ['*'] },
            custom: { mcpToken: true }
        };
        const fixture = createFixture({
            user: { role: 'owner', permissions: { labels: { create: false } } },
            roles: { owner: custom, 'custom-mcp': custom }
        });
        const personal = await fixture.handler.create(fixture.user._id, { description: 'Custom role', role: 'custom-mcp' });
        const checkToken = async () => roles.can((await fixture.handler.authenticate(personal.token)).roleSnapshot);
        let access = await checkToken();
        expect(access.readOwn('mailboxes').granted).to.equal(true);
        expect(access.createOwn('labels').granted).to.equal(false);

        fixture.user.permissions = {};
        access = await checkToken();
        expect(access.createOwn('labels').granted).to.equal(false);
    });

    it('rejects personal grants beyond the issuer, outside MCP, or outside own scope', async () => {
        const fixture = createFixture();
        const issuerRole = await roles.forUser('user', { permissions: { labels: { create: false } } }, fixture.database);
        const create = (permissions, issuerRole) => fixture.handler.create(fixture.user._id, { description: 'Client', permissions, issuerRole });
        await expectCode(create({ labels: { 'create:own': ['name'] } }, issuerRole), 'MissingPrivileges');
        await expectCode(create({ labels: { 'create:any': ['name'] } }), 'InputValidationError');
        await expectCode(create({ mcptokens: { 'create:own': ['*'] } }), 'InputValidationError');
    });

    it('checks supported built-in grants against the owner and issuer, even for the default login role', async () => {
        const fixture = createFixture({
            user: { role: 'reader' },
            roles: { reader: { mailboxes: { 'read:own': ['*'] }, messages: { 'read:own': ['*'] } } }
        });
        for (const role of ['mcp:read', 'mcp:write', 'mcp:send']) {
            await expectCode(fixture.handler.create(fixture.user._id, { description: role, role }), 'MissingPrivileges');
            await expectCode(fixture.handler.createSession(fixture.user._id, { mcpRole: role }), 'MissingPrivileges');
        }
        await expectCode(fixture.handler.createSession(fixture.user._id), 'MissingPrivileges');

        const issuerRole = await roles.forUser('user', fixture.user, fixture.database);
        fixture.user.role = 'user';
        for (const role of ['mcp:read', 'mcp:write']) {
            await expectCode(fixture.handler.create(fixture.user._id, { description: role, role, issuerRole }), 'MissingPrivileges');
            await expectCode(fixture.handler.createSession(fixture.user._id, { mcpRole: role, issuerRole }), 'MissingPrivileges');
        }
    });

    it('intersects an explicit grant with the role and narrows attributes when the owner role changes', async () => {
        const fixture = createFixture({
            roles: {
                template: {
                    labels: { 'read:own': ['*', '!metaData.private'] },
                    messages: { 'read:own': ['*'] },
                    custom: { mcpToken: true }
                },
                limited: { labels: { 'read:own': ['id', 'metaData.team'] } }
            }
        });
        const personal = await fixture.handler.create(fixture.user._id, {
            description: 'Label client',
            role: 'template',
            permissions: { labels: { 'read:own': ['id', 'name', 'metaData'] }, mailboxes: { 'read:own': ['*'] } }
        });
        const access = async () => roles.can((await fixture.handler.authenticate(personal.token)).roleSnapshot);
        const label = { id: 'id', name: 'name', metaData: { private: true, team: 'ops', project: 'x' } };
        expect((await access()).readOwn('labels').filter(label)).to.deep.equal({
            id: 'id',
            name: 'name',
            metaData: { team: 'ops', project: 'x' }
        });
        expect((await access()).readOwn('messages').granted).to.equal(false);
        expect((await access()).readOwn('mailboxes').granted).to.equal(false);
        fixture.user.role = 'limited';
        expect((await access()).readOwn('labels').filter(label)).to.deep.equal({ id: 'id', metaData: { team: 'ops' } });
    });

    it('supports permission-only sending with a separate grant and a live owner ceiling', async () => {
        const permissions = { messages: { 'create:own': ['*'] } };
        const fixture = createFixture({ roles: { noSend: { ...permissions, custom: { mcpSend: false } } } });
        const draft = await fixture.handler.create(fixture.user._id, { description: 'Drafts', permissions });
        const sender = await fixture.handler.create(fixture.user._id, { description: 'Send drafts', permissions, mcpSend: true });
        const maySend = async ({ token }) =>
            mcpRoutes.getPermission((await fixture.handler.authenticate(token)).roleSnapshot, mcpRoutes.get('submitstoredmessage'));
        expect(await maySend(draft)).to.equal(null);
        expect((await maySend(sender)).granted).to.equal(true);
        fixture.user.permissions = { messages: { create: false } };
        expect(await maySend(sender)).to.equal(null);
        fixture.user.permissions = { custom: { mcpSend: false } };
        expect(await maySend(sender)).to.equal(null);
        fixture.user.permissions = {};
        fixture.user.role = 'noSend';
        expect(await maySend(sender)).to.equal(null);
        await expectCode(fixture.handler.create(fixture.user._id, { description: 'Send drafts', permissions, mcpSend: true }), 'MissingPrivileges');

        const issuerRole = await roles.forUser('user', fixture.user, fixture.database);
        delete fixture.user.role;
        await expectCode(
            fixture.handler.create(fixture.user._id, { description: 'Send drafts', permissions, mcpSend: true, issuerRole }),
            'MissingPrivileges'
        );
    });

    it('requires reissuing personal tokens created without a grant snapshot', async () => {
        const fixture = createFixture();
        const personal = await fixture.handler.create(fixture.user._id, { description: 'Reader', role: 'mcp:read' });
        delete fixture.tokens.entries[0].grantSnapshot;
        await expectCode(fixture.handler.authenticate(personal.token), 'InvalidMcpToken');
        expect(fixture.authlog.pop().result).to.equal('stale');
    });

    it('requires a description and accepts only future fixed expirations', async () => {
        let fixture = createFixture();
        await expectCode(fixture.handler.create(fixture.user._id, { description: '   ' }), 'InputValidationError');
        await expectCode(fixture.handler.create(fixture.user._id, { description: 'Expired', expires: new Date(Date.now() - 1000) }), 'InputValidationError');

        let expires = new Date(Date.now() + 60 * 1000);
        let created = await fixture.handler.create(fixture.user._id, { description: 'Temporary', expires });
        expect(created.expires.getTime()).to.equal(expires.getTime());
        expect(fixture.tokens.entries[0].expires.getTime()).to.equal(expires.getTime());
    });

    it('reloads the token and user on every authentication and rate-limits last-use writes in MongoDB', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Client' });
        let first = await fixture.handler.authenticate(created.token);
        let second = await fixture.handler.authenticate(created.token);

        expect(first.user).to.deep.include({ _id: fixture.user._id, username: fixture.user.username, address: fixture.user.address });
        expect(second.tokenId.toString()).to.equal(created.id);
        expect(fixture.tokens.entries[0].used).to.be.instanceOf(Date);

        // A token in constant use costs one write, not one per request: the interval is
        // checked against the value the lookup already returned, so the second authentication
        // sends no write command at all rather than one that matches nothing.
        expect(fixture.tokens.updates).to.have.length(1);
        // the query keeps the same condition, because two hops can reach this at once
        expect(fixture.tokens.updates[0].query.$or).to.be.an('array').with.length(2);

        // and once the stored value is old enough, the write is issued again
        fixture.tokens.entries[0].used = new Date(Date.now() - 2 * McpTokenHandler.LAST_USE_UPDATE_INTERVAL);
        await fixture.handler.authenticate(created.token);
        expect(fixture.tokens.updates).to.have.length(2);
    });

    it('reloads user restrictions for existing tokens and fails closed for invalid stored policies', async () => {
        const fixture = createFixture();
        const created = await fixture.handler.create(fixture.user._id, { description: 'Client' });
        const first = await fixture.handler.authenticate(created.token);
        const admittedRole = first.roleSnapshot;
        expect(roles.can(admittedRole).readOwn('labels').granted).to.equal(true);

        fixture.user.permissions = { labels: { read: false } };
        const second = await fixture.handler.authenticate(created.token);
        expect(roles.can(second.roleSnapshot).readOwn('labels').granted).to.equal(false);
        expect(roles.can(admittedRole).readOwn('labels').granted).to.equal(true);

        fixture.user.permissions = { labels: { read: 'false' } };
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
        fixture.user.permissions = null;
        fixture.user.role = 'missing-role';
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
    });

    it('reports a failed role lookup as a database error instead of an invalid token', async () => {
        const fixture = createFixture();
        const created = await fixture.handler.create(fixture.user._id, { description: 'Client' });
        const collection = fixture.handler.users.collection;
        fixture.handler.users.collection = name =>
            name === 'roles'
                ? {
                      async findOne() {
                          throw new Error('unavailable');
                      }
                  }
                : collection.call(fixture.handler.users, name);
        await expectCode(fixture.handler.authenticate(created.token), 'InternalDatabaseError');

        fixture.handler.users.collection = collection;
        expect((await fixture.handler.authenticate(created.token)).role).to.equal('mcp:read');
    });

    it('immediately rejects revocation, expiration, authVersion changes, and unavailable users', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Client' });
        await fixture.handler.revoke(fixture.user._id, created.id);
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');

        created = await fixture.handler.create(fixture.user._id, { description: 'Client' });
        fixture.tokens.entries[0].expires = new Date(Date.now() - 1);
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');

        fixture.tokens.entries[0].expires = undefined;
        fixture.user.authVersion++;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');

        fixture.user.authVersion--;
        fixture.user.disabled = true;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
        fixture.user.disabled = false;
        fixture.user.suspended = true;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
    });

    it('rejects every non-dedicated token shape', async () => {
        let fixture = createFixture();
        for (let value of [false, '', 'root-token', 'a'.repeat(40), `wdmcp_${'A'.repeat(64)}`, `wdmcp_${'a'.repeat(63)}`]) {
            await expectCode(fixture.handler.authenticate(value), 'InvalidMcpToken');
        }
    });

    it('resolves users by ID, username, or address for CLI use', async () => {
        let fixture = createFixture();
        const expected = { _id: fixture.user._id, username: fixture.user.username, address: fixture.user.address };
        expect(await fixture.handler.resolveUser(fixture.user._id.toString())).to.deep.include(expected);
        expect(await fixture.handler.resolveUser('alice')).to.deep.include(expected);
        expect(await fixture.handler.resolveUser('alice@example.com')).to.deep.include(expected);
        await expectCode(fixture.handler.resolveUser('missing'), 'UserNotFound');
    });

    it('carries a version marker and a checksum over the version and secret', () => {
        let token = McpTokenHandler.generateToken();

        expect(token).to.match(/^wdmcp_\d[a-f0-9]{72}$/);
        expect(token).to.have.length(79);
        expect(McpTokenHandler.parseToken(token)).to.include({ version: '1' });

        // Fixed vector, so an implementation on either side of the API can be checked against
        // this exact value
        let secret = '3f9a71c4e2b85d06a147fc39e0d2b6581aa4c7e93b05f2d81c6e4a70b93df215';
        expect(McpTokenHandler.tokenChecksum('1', secret)).to.equal('9838c218');
        expect(McpTokenHandler.isToken(`wdmcp_1${secret}9838c218`)).to.equal(true);
    });

    it('rejects a mistyped, truncated or unversioned token', () => {
        let token = McpTokenHandler.generateToken();
        let flip = character => (character === 'a' ? 'b' : 'a');

        // a single altered character anywhere in the secret invalidates the checksum
        expect(McpTokenHandler.isToken(token.slice(0, 10) + flip(token[10]) + token.slice(11))).to.equal(false);
        // a truncated paste no longer matches the shape
        expect(McpTokenHandler.isToken(token.slice(0, -1))).to.equal(false);
        // the pre-version format is not accepted
        expect(McpTokenHandler.isToken(`wdmcp_${'a'.repeat(64)}`)).to.equal(false);
        // an unknown future version is refused rather than guessed at
        expect(McpTokenHandler.isToken(`wdmcp_9${token.slice(7)}`)).to.equal(false);
    });

    it('refuses a malformed credential without touching the database', async () => {
        let fixture = createFixture();
        let lookups = 0;
        fixture.tokens.findOne = async () => {
            lookups++;
            return null;
        };

        await expectCode(fixture.handler.authenticate(`wdmcp_1${'a'.repeat(64)}deadbeef`), 'InvalidMcpToken');
        await expectCode(fixture.handler.authenticate('not-a-token'), 'InvalidMcpToken');

        // The checksum is what keeps an unauthenticated caller from spending a database round
        // trip per request
        expect(lookups).to.equal(0);
    });

    it('counts failures against the calling address and refuses once the budget is spent', async () => {
        let counted = [];
        let counters = {
            async asyncTTLCounter(key, count) {
                if (count) {
                    counted.push(key);
                }
                // budget of two failures, so the third call finds the address already over it
                return { success: counted.length < 2, value: counted.length, ttl: 60 };
            }
        };
        let fixture = createFixture({ counters });

        await expectCode(fixture.handler.authenticate('not-a-token', { ip: '198.51.100.7' }), 'InvalidMcpToken');
        await expectCode(fixture.handler.authenticate('not-a-token', { ip: '198.51.100.7' }), 'InvalidMcpToken');

        expect(counted).to.deep.equal(['mcpauth:198.51.100.7', 'mcpauth:198.51.100.7']);

        // a successful credential is refused too while the address is over budget
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });
        await expectCode(fixture.handler.authenticate(created.token, { ip: '198.51.100.7' }), 'RateLimitedError');
    });

    it('writes both successful and failed authentications to the auth log', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });

        await fixture.handler.authenticate(created.token, { ip: '198.51.100.7', sess: 'abc' });
        expect(fixture.authlog.pop()).to.include({
            user: fixture.user._id.toString(),
            result: 'success',
            protocol: 'MCP',
            ip: '198.51.100.7'
        });

        fixture.user.authVersion = 5;
        await expectCode(fixture.handler.authenticate(created.token, { ip: '198.51.100.7' }), 'InvalidMcpToken');
        expect(fixture.authlog.pop()).to.include({ result: 'stale', protocol: 'MCP' });

        // an unknown credential names no user, so there is no account to log it against
        fixture.authlog.length = 0;
        await expectCode(fixture.handler.authenticate(McpTokenHandler.generateToken()), 'InvalidMcpToken');
        expect(fixture.authlog).to.have.length(0);
    });

    it('leaves the success unlogged for a handler that does not face the client', async () => {
        // The API holds one of these to re-check a credential on every request it serves for a
        // tool. The listener that saw the client has already logged that authentication with
        // the client address, so a second entry would name the internal one and cost two
        // awaited round trips on each of those requests.
        let fixture = createFixture({ logSuccessfulAuth: false });
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });
        fixture.authlog.length = 0;

        await fixture.handler.authenticate(created.token);
        expect(fixture.authlog).to.have.length(0);

        // the last-use timestamp still moves, so a credential presented only here is not silent
        expect(fixture.tokens.entries[0].used).to.be.instanceOf(Date);

        // and a failure is still recorded, since nothing upstream has logged one
        fixture.user.suspended = true;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
        expect(fixture.authlog.pop()).to.include({ result: 'suspended', protocol: 'MCP' });
    });

    it('reads a bearer credential the same way at both listeners', () => {
        // The API accepts an access token from several carriers and strips `Bearer` as an
        // optional prefix. An MCP token is a bearer credential, so both hops resolve one
        // through here rather than each deciding what the scheme means.
        expect(McpTokenHandler.getBearerToken('Bearer wdmcp_1abc')).to.equal('wdmcp_1abc');
        expect(McpTokenHandler.getBearerToken('bearer wdmcp_1abc')).to.equal('wdmcp_1abc');

        for (let header of ['wdmcp_1abc', 'Basic wdmcp_1abc', 'Bearer ', '', undefined, ['Bearer wdmcp_1abc']]) {
            expect(McpTokenHandler.getBearerToken(header), JSON.stringify(header)).to.equal(false);
        }
    });

    it('refuses a token when the user has the mcp scope disabled', async () => {
        let fixture = createFixture({ user: { disabledScopes: ['mcp'] } });
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });

        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
        expect(fixture.authlog.pop()).to.include({ result: 'scope_disabled' });
    });

    it('stores the access level and refuses one that is not defined', async () => {
        let fixture = createFixture();

        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });
        expect(created.role).to.equal('mcp:read');
        expect(fixture.tokens.entries[0].tokenVersion).to.equal('1');

        await expectCode(fixture.handler.create(fixture.user._id, { description: 'Codex', role: 'mcp:full' }), 'InputValidationError');

        // the level on the record is what authentication resolves, not a constant
        let authenticated = await fixture.handler.authenticate(created.token);
        expect(authenticated.role).to.equal('mcp:read');
    });

    it('rejects personal tokens and signed sessions when their built-in role is missing', async () => {
        const fixture = createFixture({ missingRole: 'mcp:read' });
        let sessionWrites = 0;
        fixture.handler.redis = {
            multi() {
                sessionWrites++;
                throw new Error('Unexpected Redis write');
            }
        };

        await expectCode(fixture.handler.createSession(fixture.user._id), 'InputValidationError');
        await expectCode(fixture.handler.create(fixture.user._id, { description: 'Codex' }), 'InputValidationError');
        expect(sessionWrites).to.equal(0);
        expect(fixture.tokens.entries).to.have.lengthOf(0);
    });

    it('preserves the opt-in role and signed grants on interactive sessions', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Writes', role: 'mcp:write_partial' });
        expect((await fixture.handler.authenticate(created.token)).role).to.equal('mcp:write_partial');

        let stored;
        fixture.handler.redis = {
            multi() {
                return {
                    hmset(key, data) {
                        stored = { ...data };
                        return this;
                    },
                    expire() {
                        return this;
                    },
                    async exec() {
                        return [];
                    }
                };
            },
            async hgetall() {
                return { ...stored };
            },
            async expire() {},
            async del() {}
        };
        let defaultToken = await fixture.handler.createSession(fixture.user._id);
        expect((await fixture.handler.authenticate(defaultToken)).role).to.equal('mcp:read');

        for (const role of ['mcp:write_partial', 'mcp:write', 'mcp:send']) {
            const token = await fixture.handler.createSession(fixture.user._id, { mcpRole: role });

            expect(stored.role).to.equal(role);
            expect((await fixture.handler.authenticate(token)).role).to.equal(role);

            stored.grantSnapshot = JSON.stringify({ permissions: {}, mcpSend: true });
            await expectCode(fixture.handler.authenticate(token), 'InvalidMcpToken');
        }

        for (let mcpRole of ['mcp:full', '', false]) {
            await expectCode(fixture.handler.createSession(fixture.user._id, { mcpRole }), 'InputValidationError');
        }
    });

    it('keeps issued personal and session grants when the MCP role changes or is deleted', async () => {
        const role = 'custom-mcp';
        const templateRoles = {
            [role]: { messages: { 'read:own': ['subject'] }, custom: { mcpToken: true } }
        };
        const fixture = createFixture({ roles: templateRoles });
        const personal = await fixture.handler.create(fixture.user._id, { description: 'Subjects', role });
        let session;
        let sessionKey;
        const transaction = {
            hmset(key, data) {
                sessionKey = key;
                session = { ...data };
                return this;
            },
            expire() {
                return this;
            },
            async exec() {}
        };
        fixture.handler.redis = {
            multi: () => transaction,
            hgetall: async key => (key === sessionKey ? { ...session } : {}),
            async expire() {}
        };
        const sessionToken = await fixture.handler.createSession(fixture.user._id, { mcpRole: role });
        templateRoles[role].messages = { 'read:own': ['*'], 'delete:own': ['*'] };
        const read = async token => roles.can((await fixture.handler.authenticate(token)).roleSnapshot);
        for (const token of [personal.token, sessionToken]) {
            const access = await read(token);
            expect(access.readOwn('messages').attributes).to.deep.equal(['subject']);
            expect(access.deleteOwn('messages').granted).to.equal(false);
        }

        delete templateRoles[role];
        for (const token of [personal.token, sessionToken]) {
            expect((await read(token)).readOwn('messages').attributes).to.deep.equal(['subject']);
        }
        fixture.user.permissions = { messages: { read: false } };
        for (const token of [personal.token, sessionToken]) {
            expect((await read(token)).readOwn('messages').granted).to.equal(false);
        }
    });

    it('grants only the three supported own writes while preserving read allowlists', () => {
        for (let resource of ['users', 'addresses', 'mailboxes', 'labels', 'messages', 'filters', 'autoreplies']) {
            expect(roles.can('mcp:write_partial').readOwn(resource).attributes).to.have.members(roles.can('mcp:read').readOwn(resource).attributes);
        }
        for (let resource of ['users', 'addresses', 'mailboxes', 'labels', 'messages', 'filters', 'autoreplies', 'mcptokens']) {
            for (let action of ['create', 'update', 'delete']) {
                let allowed = (action === 'create' && ['filters', 'mailboxes'].includes(resource)) || (action === 'update' && resource === 'autoreplies');
                expect(roles.can('mcp:write_partial')[`${action}Own`](resource).granted, `${action} ${resource}`).to.equal(allowed);
                expect(roles.can('mcp:write_partial')[`${action}Any`](resource).granted).to.equal(false);
            }
        }
    });

    for (const role of ['mcp:write', 'mcp:send']) {
        it(`preserves ${role} on personal tokens and grants only mail/address resources`, async () => {
            const fixture = createFixture();
            const created = await fixture.handler.create(fixture.user._id, { description: role, role });

            expect((await fixture.handler.authenticate(created.token)).role).to.equal(role);

            for (const resource of ['messages', 'labels', 'mailboxes', 'filters', 'autoreplies', 'addresses']) {
                for (const action of ['create', 'read', 'update', 'delete']) {
                    expect(roles.can(role)[`${action}Own`](resource).granted, `${action} ${resource}`).to.equal(true);
                    expect(roles.can(role)[`${action}Any`](resource).granted).to.equal(false);
                }
            }

            for (const resource of ['users', 'asps', 'mcptokens', 'storage']) {
                for (const action of ['create', 'update', 'delete']) {
                    expect(roles.can(role)[`${action}Own`](resource).granted).to.equal(false);
                }
            }
        });
    }

    it('caps how many tokens one user may hold', async () => {
        let fixture = createFixture();

        for (let index = 0; index < consts.MAX_MCP_TOKEN_COUNT; index++) {
            await fixture.handler.create(fixture.user._id, { description: `Agent ${index}` });
        }

        // every token is a live read credential for the whole mailbox, so the set is bounded
        let err = await expectCode(fixture.handler.create(fixture.user._id, { description: 'One too many' }), 'TooMany');
        expect(err.responseCode).to.equal(403);
        expect(err.details).to.deep.equal({ count: consts.MAX_MCP_TOKEN_COUNT, allowed: consts.MAX_MCP_TOKEN_COUNT });
        expect(fixture.tokens.entries).to.have.length(consts.MAX_MCP_TOKEN_COUNT);

        // and revoking one makes room again
        await fixture.handler.revoke(fixture.user._id, fixture.tokens.entries[0]._id);
        await fixture.handler.create(fixture.user._id, { description: 'Replacement' });
        expect(fixture.tokens.entries).to.have.length(consts.MAX_MCP_TOKEN_COUNT);
    });

    it('uses a per-user token limit and inherits the deployment limit when reset to zero', async () => {
        let fixture = createFixture({ user: { maxMcpTokens: 1 } });
        let created = await fixture.handler.create(fixture.user._id, { description: 'First' });
        let err = await expectCode(fixture.handler.create(fixture.user._id, { description: 'Second' }), 'TooMany');
        expect(err.details).to.deep.equal({ count: 1, allowed: 1 });

        // Lowering a limit does not invalidate already issued credentials.
        expect((await fixture.handler.authenticate(created.token)).user._id.toString()).to.equal(fixture.user._id.toString());
        fixture.user.maxMcpTokens = 0;
        await fixture.handler.create(fixture.user._id, { description: 'Inherited allowance' });
        expect(fixture.tokens.entries).to.have.length(2);
    });

    it('records minting and revoking in the auth log', async () => {
        let fixture = createFixture();

        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex', sess: 'sess-1', ip: '198.51.100.7' });
        expect(fixture.authlog.pop()).to.include({
            user: fixture.user._id.toString(),
            action: 'create mcp token',
            aname: 'Codex',
            result: 'success',
            protocol: 'mcp',
            sess: 'sess-1',
            ip: '198.51.100.7'
        });

        await fixture.handler.revoke(fixture.user._id, created.id, { sess: 'sess-2', ip: '198.51.100.8' });
        expect(fixture.authlog.pop()).to.include({
            user: fixture.user._id.toString(),
            action: 'delete mcp token',
            aname: 'Codex',
            result: 'success',
            protocol: 'mcp',
            sess: 'sess-2',
            ip: '198.51.100.8'
        });

        // a revocation that deleted nothing is an error, and logs nothing
        fixture.authlog.length = 0;
        await expectCode(fixture.handler.revoke(fixture.user._id, created.id), 'McpTokenNotFound');
        expect(fixture.authlog).to.have.length(0);
    });

    it('does not restore tokens retired by a suspension', async () => {
        let fixture = createFixture();
        let created = await fixture.handler.create(fixture.user._id, { description: 'Codex' });

        // UserHandler bumps authVersion when an account is suspended and does not lower it on
        // release, so a suspension permanently retires the tokens that existed before it. The
        // user has to mint new ones, which is deliberate for a long-lived agent credential.
        fixture.user.suspended = true;
        fixture.user.authVersion++;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');

        fixture.user.suspended = false;
        await expectCode(fixture.handler.authenticate(created.token), 'InvalidMcpToken');
        expect(fixture.authlog.pop()).to.include({ result: 'stale' });

        let reminted = await fixture.handler.create(fixture.user._id, { description: 'Codex again' });
        const authenticated = await fixture.handler.authenticate(reminted.token);
        expect(authenticated.role).to.equal('mcp:read');
    });

    it('does not expose database failures as invalid credentials', async () => {
        let fixture = createFixture();
        fixture.tokens.findOne = async () => {
            throw new Error('database endpoint and secret detail');
        };
        let err = await expectCode(fixture.handler.authenticate(McpTokenHandler.generateToken()), 'InternalDatabaseError');
        expect(err.responseCode).to.equal(500);
        expect(err.formattedMessage).to.equal('Database Error');
    });
});
