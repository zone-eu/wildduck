/* eslint-env mocha */
/* eslint no-unused-expressions: 0 */
/* eslint no-invalid-this: 0 */

'use strict';

// End to end coverage of the MCP service against a live WildDuck instance.
//
// The unit suites stub the API, so this is what proves the real thing: that a token minted
// over REST authenticates, that tools reach the API and come back shaped as declared, that the
// role's field allowlist actually strips what it claims to, and that reading over MCP leaves
// message state alone.

const chai = require('chai');
const config = require('@zone-eu/wild-config');
const { ObjectId } = require('mongodb');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
const db = require('../lib/db');
const mcp = require('../mcp');
const userDeleteTask = require('../lib/tasks/user-delete');
const { TOOL_NAMES, TOOL_LEVELS } = require('../lib/mcp-tools');
const { createRoleToken, deleteRoleToken } = require('./api/_helpers');

const expect = chai.expect;

const API = `http://127.0.0.1:${config.api.port}`;
const MCP_PORT = 8099;
const MCP_URL = `http://127.0.0.1:${MCP_PORT}/mcp`;

async function api(method, path, body, accessToken) {
    let res = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    let json = await res.json();
    if (!json.success) {
        throw new Error(`${method} ${path} -> ${JSON.stringify(json)}`);
    }
    return json;
}

function rpc(token, payload) {
    return fetch(MCP_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(Object.assign({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, payload))
    });
}

describe('MCP service integration', function () {
    this.timeout(30000);

    let server;
    let client;
    let user;
    let inbox;
    let token;
    let writeToken;
    let fullWriteToken;
    let sendToken;
    let masterToken;
    let uid;

    // Every request that presents the MCP credential goes through here, so the account it is
    // scoped to and how the token is carried are each stated once. `init` is open because what
    // carries the credential is itself something the API has an opinion about.
    let authed = (path, init) => fetch(`${API}/users/${user.id}${path}`, { headers: { Authorization: `Bearer ${token.token}` }, ...init });
    let authedWith = (accessToken, path, init = {}) =>
        fetch(`${API}/users/${user.id}${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${accessToken}`, ...(init.headers || {}) }
        });

    let connectClient = async accessToken => {
        let writeClient = new Client({ name: 'wildduck-write-integration', version: '1.0.0' });
        await writeClient.connect(
            new StreamableHTTPClientTransport(new URL(MCP_URL), {
                requestInit: { headers: { Authorization: `Bearer ${accessToken}` } }
            })
        );
        return writeClient;
    };

    before(async () => {
        await new Promise((resolve, reject) => db.connect(err => (err ? reject(err) : resolve())));

        let username = `mcpint${Date.now()}`;
        user = await api('POST', '/users', {
            username,
            password: 'Secret123Secret',
            address: `${username}@example.com`,
            name: 'MCP Integration'
        });

        inbox = (await api('GET', `/users/${user.id}/mailboxes`)).results.find(mailbox => mailbox.path === 'INBOX');

        await api('POST', `/users/${user.id}/mailboxes/${inbox.id}/messages`, {
            from: { name: 'Sender', address: 'sender@example.com' },
            to: [{ address: `${username}@example.com` }],
            subject: 'Quarterly invoice',
            text: 'Please review the attached invoice. '.repeat(20),
            html: '<p>Please review</p><script>steal()</script><img src="https://tracker.example/pixel.gif">',
            attachments: [
                {
                    filename: 'invoice.bin',
                    contentType: 'application/octet-stream',
                    content: 'AAECAwQ=',
                    encoding: 'base64'
                }
            ],
            unseen: true
        });

        ({ token: masterToken } = await api('POST', '/authenticate', { username, password: 'Secret123Secret', token: true }));
        token = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'integration', role: 'mcp:read' });
        writeToken = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'write integration', role: 'mcp:write_partial' }, masterToken);
        fullWriteToken = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'full write integration', role: 'mcp:write' }, masterToken);
        sendToken = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'send integration', role: 'mcp:send' }, masterToken);

        server = await new Promise((resolve, reject) =>
            mcp.start(
                {
                    enabled: true,
                    host: '127.0.0.1',
                    port: MCP_PORT,
                    path: '/mcp',
                    secure: false,
                    apiUrl: API,
                    allowedHosts: ['127.0.0.1'],
                    allowedOrigins: [],
                    maxRequestSize: 1048576,
                    maxResults: 50,
                    // deliberately small, so the truncation and continuation paths are exercised
                    maxBodyChars: 200
                },
                (err, started) => (err ? reject(err) : resolve(started))
            )
        );

        client = new Client({ name: 'wildduck-integration', version: '1.0.0' });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(MCP_URL), {
                requestInit: { headers: { Authorization: `Bearer ${token.token}` } }
            })
        );
    });

    after(async () => {
        if (client) {
            await client.close().catch(() => false);
        }
        if (server) {
            await new Promise(resolve => server.close(resolve));
        }
        if (user) {
            await api('DELETE', `/users/${user.id}`).catch(() => false);
        }
    });

    it('mints a token over REST that authenticates over MCP', async () => {
        expect(token.token).to.match(/^wdmcp_\d[a-f0-9]{72}$/);
        expect(token.role).to.equal('mcp:read');

        let listed = await api('GET', `/users/${user.id}/mcp-tokens?sess=integration&ip=127.0.0.1`);
        expect(listed.results).to.have.length(4);
        expect(listed.results[0]).to.not.have.property('hash');
        expect(listed.results[0]).to.not.have.property('token');
    });

    it('blocks managers from issuing cross-account MCP grants they do not have', async () => {
        const manager = await createRoleToken('manager');
        const query = { user: new ObjectId(user.id) };
        const count = await db.users.collection('mcptokens').countDocuments(query);
        let created;

        try {
            for (const role of ['mcp:read', 'mcp:write_partial', 'mcp:write', 'mcp:send']) {
                const response = await fetch(`${API}/users/${user.id}/mcp-tokens`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${manager.accessToken}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ description: 'Forbidden cross-account token', role })
                });

                expect(response.status, role).to.equal(403);
                expect((await response.json()).code).to.equal('MissingPrivileges');
                expect(await db.users.collection('mcptokens').countDocuments(query)).to.equal(count);
            }

            created = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'Cross-account read', role: 'mcp:read' });
            expect(created.role).to.equal('mcp:read');
        } finally {
            if (created) {
                await api('DELETE', `/users/${user.id}/mcp-tokens/${created.id}`);
            }
            await deleteRoleToken(manager.tokenHash);
        }
    });

    it('records minting and revoking in the user auth log', async () => {
        let minted = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'audited', role: 'mcp:read', sess: 'integration', ip: '127.0.0.1' });
        await api('DELETE', `/users/${user.id}/mcp-tokens/${minted.id}?sess=integration&ip=127.0.0.1`);

        let authlog = await api('GET', `/users/${user.id}/authlog`);
        let actions = authlog.results.map(entry => entry.action);

        // an agent credential appearing on an account is an account event, like an application
        // password is
        expect(actions).to.include('create mcp token');
        expect(actions).to.include('delete mcp token');
    });

    it('advertises exactly the read tools the access level allows', async () => {
        let tools = await client.listTools();

        expect(tools.tools.map(tool => tool.name).sort()).to.deep.equal(TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes('mcp:read')).sort());
        for (let tool of tools.tools) {
            expect(tool.annotations.readOnlyHint, tool.name).to.equal(true);
        }
    });

    it('grants only the partial write tools to the opt-in role and preserves read annotations', async () => {
        let readTools = await client.listTools();
        expect(readTools.tools.map(tool => tool.name)).to.not.include.members(['create_filter', 'create_mailbox', 'set_autoreply']);
        expect(readTools.tools.every(tool => tool.annotations.readOnlyHint === true)).to.equal(true);

        let writeClient = await connectClient(writeToken.token);
        try {
            let tools = await writeClient.listTools();
            let byName = new Map(tools.tools.map(tool => [tool.name, tool]));
            for (let name of ['create_filter', 'create_mailbox', 'set_autoreply']) {
                expect(byName.has(name), name).to.equal(true);
            }
            for (let name of ['delete_mailbox', 'update_filter', 'delete_filter', 'send_message']) {
                expect(byName.has(name), name).to.equal(false);
            }
            expect(byName.get('list_mailboxes').annotations.readOnlyHint).to.equal(true);
        } finally {
            await writeClient.close();
        }
    });

    it('reads empty filters and an unconfigured autoreply without creating settings', async () => {
        let filters = await client.callTool({ name: 'list_filters', arguments: {} });
        expect(filters.isError).to.not.equal(true);
        expect(filters.structuredContent.filters).to.deep.equal([]);
        expect(filters.structuredContent.limits.used).to.equal(0);
        let autoreply = await client.callTool({ name: 'get_autoreply', arguments: {} });
        expect(autoreply.isError).to.not.equal(true);
        expect(autoreply.structuredContent.status).to.equal(false);
        expect(await db.database.collection('autoreplies').countDocuments({ user: new ObjectId(user.id) })).to.equal(0);
    });

    it('creates mailboxes, filters and autoreplies through MCP, with writes visible through REST', async () => {
        let writeClient = await connectClient(writeToken.token);
        try {
            let mailbox = await writeClient.callTool({ name: 'create_mailbox', arguments: { path: 'Agents/Research' } });
            expect(mailbox.isError).to.not.equal(true);
            expect(mailbox.structuredContent.success).to.equal(true);

            let duplicate = await writeClient.callTool({ name: 'create_mailbox', arguments: { path: 'Agents/Research' } });
            expect(duplicate.isError).to.equal(true);

            let malformedAction = await writeClient.callTool({
                name: 'create_filter',
                arguments: { name: 'Malformed MCP action', query: {}, action: { unexpected: true } }
            });
            expect(malformedAction.isError).to.equal(true);

            let malformedReference = await writeClient.callTool({
                name: 'create_filter',
                arguments: { name: 'Malformed MCP reference', query: {}, action: { mailbox: 'not-an-id' } }
            });
            expect(malformedReference.isError).to.equal(true);

            let mailboxes = await api('GET', `/users/${user.id}/mailboxes`);
            expect(mailboxes.results.some(entry => entry.id === mailbox.structuredContent.id && entry.path === 'Agents/Research')).to.equal(true);

            let label = await api('POST', `/users/${user.id}/labels`, { name: 'Agent rule label' });
            let filter = await writeClient.callTool({
                name: 'create_filter',
                arguments: {
                    name: 'Agent invoice rule',
                    query: { subject: 'invoice' },
                    action: {
                        seen: true,
                        flag: true,
                        delete: true,
                        spam: false,
                        mailbox: mailbox.structuredContent.id,
                        labels: [label.id]
                    }
                }
            });
            expect(filter.isError).to.not.equal(true);
            expect(filter.structuredContent.success).to.equal(true);

            let filters = await api('GET', `/users/${user.id}/filters`);
            expect(filters.results.some(entry => entry.id === filter.structuredContent.id && entry.name === 'Agent invoice rule')).to.equal(true);

            let autoreply = await writeClient.callTool({ name: 'set_autoreply', arguments: { status: true, subject: 'Away', text: 'Back soon' } });
            expect(autoreply.isError).to.not.equal(true);
            expect(autoreply.structuredContent.success).to.equal(true);
            let settings = await api('GET', `/users/${user.id}/autoreply`);
            expect(settings.status).to.equal(true);
            expect(settings.subject).to.equal('Away');
            expect(settings.text).to.equal('Back soon');
            let updated = await writeClient.callTool({ name: 'set_autoreply', arguments: { status: false, subject: 'Returned' } });
            expect(updated.structuredContent.id).to.equal(autoreply.structuredContent.id);
            settings = await api('GET', `/users/${user.id}/autoreply`);
            expect(settings.status).to.equal(false);
            expect(settings.subject).to.equal('Returned');
            expect(settings.text).to.equal('Back soon');
            for (let reader of [client, writeClient]) {
                let filterResult = await reader.callTool({ name: 'list_filters', arguments: {} });
                expect(filterResult.isError).to.not.equal(true);
                let entry = filterResult.structuredContent.filters.find(item => item.id === filter.structuredContent.id);
                expect(entry.originalQuery.subject).to.equal('invoice');
                expect(entry.originalAction.targets).to.equal(undefined);
                expect(entry.originalAction.labels).to.deep.equal([label.id]);
                expect(entry.originalAction.delete).to.equal(true);
                expect(entry).to.not.have.any.keys('user', 'metaData', 'internalData');
                let autoreplyResult = await reader.callTool({ name: 'get_autoreply', arguments: {} });
                expect(autoreplyResult.isError).to.not.equal(true);
                expect(autoreplyResult.structuredContent).to.include({ status: false, subject: 'Returned', text: 'Back soon' });
            }
            let messages = await api('GET', `/users/${user.id}/mailboxes/${inbox.id}/messages`);
            let read = await writeClient.callTool({ name: 'get_message', arguments: { mailbox: 'INBOX', uid: messages.results[0].id } });
            expect(read.isError).to.not.equal(true);
            expect(read.structuredContent.flags.seen).to.equal(false);
        } finally {
            await writeClient.close();
        }
    });

    it('filters metadata from direct filter reads for both roles', async () => {
        let created = await api('POST', `/users/${user.id}/filters`, {
            name: 'Private metadata',
            query: {},
            action: {},
            metaData: { private: 'hidden' }
        });
        for (let credential of [token.token, writeToken.token]) {
            let response = await authedWith(credential, '/filters?metaData=true');
            expect(response.status).to.equal(200);
            let body = await response.json();
            expect(body.results.find(entry => entry.id === created.id)).to.not.have.property('metaData');
            let autoreply = await authedWith(credential, '/autoreply');
            expect(autoreply.status).to.equal(200);
            expect((await autoreply.json()).subject).to.equal('Returned');
        }
    });

    it('allows the partial role through direct REST only for its own supported writes', async () => {
        let mailboxResponse = await authedWith(writeToken.token, '/mailboxes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'Direct/REST' })
        });
        expect(mailboxResponse.status).to.equal(200);
        let mailbox = await mailboxResponse.json();

        let filterResponse = await authedWith(writeToken.token, '/filters', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Direct REST rule', query: { from: 'sender@example.com' }, action: { flag: true } })
        });
        expect(filterResponse.status).to.equal(200);
        let filter = await filterResponse.json();
        expect(filter.success).to.equal(true);

        let autoreplyResponse = await authedWith(writeToken.token, '/autoreply', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: true, subject: 'REST away' })
        });
        expect(autoreplyResponse.status).to.equal(200);

        // These routes are outside the bounded role even though some are state changes.
        for (let [method, path] of [
            ['DELETE', `/mailboxes/${mailbox.id}`],
            ['PUT', `/filters/${filter.id}`],
            ['DELETE', `/filters/${filter.id}`],
            ['POST', '/mcp-tokens'],
            ['POST', '/labels']
        ]) {
            let response = await authedWith(writeToken.token, path, { method });
            expect(response.status, `${method} ${path}`).to.equal(403);
        }
    });

    it('rejects collisions, invalid filter references, and malformed filter actions without partial writes', async () => {
        let duplicateMailbox = await authedWith(writeToken.token, '/mailboxes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'INBOX' })
        });
        expect([400, 409]).to.include(duplicateMailbox.status);

        let foreignMailboxId = '507f191e810c19729de860ea';
        let invalidReference = await authedWith(writeToken.token, '/filters', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Invalid target', query: {}, action: { mailbox: foreignMailboxId } })
        });
        expect([400, 404]).to.include(invalidReference.status);

        let invalidAction = await authedWith(writeToken.token, '/filters', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Invalid action', query: {}, action: { unknown: true } })
        });
        expect(invalidAction.status).to.equal(400);
        expect((await api('GET', `/users/${user.id}/filters`)).results.some(entry => entry.name === 'Invalid action')).to.equal(false);
    });

    it('preserves filter limits and validates label references through MCP', async () => {
        let writeClient = await connectClient(writeToken.token);
        try {
            let invalidLabel = await writeClient.callTool({
                name: 'create_filter',
                arguments: {
                    query: {},
                    action: { labels: [new ObjectId().toString()] }
                }
            });
            expect(invalidLabel.isError).to.equal(true);
            expect(invalidLabel.content[0].text).to.include('LabelNotFound');
            let userId = new ObjectId(user.id);
            let original = await db.users.collection('users').findOne({ _id: userId }, { projection: { filters: true } });
            let count = await db.database.collection('filters').countDocuments({ user: userId });
            try {
                await db.users.collection('users').updateOne({ _id: userId }, { $set: { filters: count } });
                let limited = await writeClient.callTool({ name: 'create_filter', arguments: { query: {}, action: {} } });
                expect(limited.isError).to.equal(true);
                expect(limited.content[0].text).to.include('TooMany');
                expect(await db.database.collection('filters').countDocuments({ user: userId })).to.equal(count);
            } finally {
                await db.users
                    .collection('users')
                    .updateOne({ _id: userId }, original.filters === undefined ? { $unset: { filters: '' } } : { $set: { filters: original.filters } });
            }
        } finally {
            await writeClient.close();
        }
    });

    it('keeps the read role denied on writes and confines partial writes to the token owner', async () => {
        for (let [method, path, body] of [
            ['POST', '/mailboxes', { path: 'Read/Denied' }],
            ['POST', '/filters', { name: 'Read denied', query: {}, action: {} }],
            ['PUT', '/autoreply', { status: true }]
        ]) {
            let response = await authedWith(token.token, path, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            expect(response.status, `${method} ${path}`).to.equal(403);
        }

        for (let credential of [token.token, writeToken.token]) {
            for (let [method, path, body] of [
                ['GET', '/mailboxes'],
                ['GET', '/filters'],
                ['GET', '/autoreply'],
                ['POST', '/mailboxes', { path: 'Cross/User' }],
                ['POST', '/filters', { query: {}, action: {} }],
                ['PUT', '/autoreply', { status: false }]
            ]) {
                let response = await fetch(`${API}/users/507f191e810c19729de860ea${path}`, {
                    method,
                    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
                    body: body ? JSON.stringify(body) : undefined
                });
                expect(response.status, `${method} ${path}`).to.equal(403);
            }
        }
    });

    it('confines MCP reads and writes to the token owner even with persisted any grants', async () => {
        const username = `mcpother${new ObjectId()}`;
        const otherUser = await api('POST', '/users', {
            username,
            password: 'Secret123Secret',
            address: `${username}@example.com`
        });
        const roles = db.users.collection('roles');
        const role = { _id: 'mcp:write' };
        const { permissions } = await roles.findOne(role);
        const headers = { Authorization: `Bearer ${fullWriteToken.token}`, 'Content-Type': 'application/json' };
        const request = (target, method, body) => fetch(`${API}/users/${target}/mailboxes`, { method, headers, body: body && JSON.stringify(body) });

        try {
            await roles.updateOne(role, { $set: { 'permissions.mailboxes.read:any': ['*'], 'permissions.mailboxes.create:any': ['*'] } });

            const ownRead = await request('me', 'GET');
            expect(ownRead.status).to.equal(200);
            expect((await ownRead.json()).results.some(mailbox => mailbox.path === 'INBOX')).to.equal(true);
            const ownWrite = await request(user.id.toUpperCase(), 'POST', { path: `Dynamic-${new ObjectId()}` });
            expect(ownWrite.status).to.equal(200);

            for (const [method, body] of [['GET'], ['POST', { path: 'Cross/User' }]]) {
                const response = await request(otherUser.id, method, body);
                expect(response.status, method).to.equal(403);
                expect((await response.json()).code).to.equal('MissingPrivileges');
            }
        } finally {
            await roles.updateOne(role, { $set: { 'permissions.mailboxes': permissions.mailboxes } });
            await api('DELETE', `/users/${otherUser.id}`);
        }
    });

    it('keeps issued custom role grants and applies owner role changes to existing tokens', async () => {
        const suffix = new ObjectId().toString();
        const roleName = `mcp-custom-${suffix}`;
        const ownerRole = `mcp-owner-${suffix}`;
        const ordinaryRole = `ordinary-${suffix}`;
        const permissions = {
            mailboxes: { 'read:own': ['*'], 'create:own': ['*'] },
            messages: { 'create:own': ['*'] },
            custom: { mcpToken: true }
        };
        const login = { username: `mcpdynamic${suffix}`, password: 'Secret123Secret', token: true };
        const request = (method, path, body, bearer) =>
            fetch(API + path, {
                method,
                headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
                body: body && JSON.stringify(body)
            });
        const toolNames = async bearer => {
            const connected = await connectClient(bearer);
            try {
                return (await connected.listTools()).tools.map(tool => tool.name);
            } finally {
                await connected.close();
            }
        };

        let account;
        let limitedIssuer;
        try {
            await api('POST', '/roles', { name: roleName, permissions });
            await api('POST', '/roles', {
                name: ordinaryRole,
                permissions: { mailboxes: permissions.mailboxes, mcptokens: { 'create:own': ['*'] } }
            });
            await api('POST', '/roles', {
                name: ownerRole,
                permissions: {
                    ...permissions,
                    messages: { ...permissions.messages, 'delete:own': ['*'] },
                    custom: { mcpToken: true, mcpSend: true },
                    authentication: { 'create:own': ['*'] },
                    mcptokens: { 'create:own': ['*'], 'read:own': ['*'] }
                }
            });
            account = await api('POST', '/users', { username: login.username, password: login.password, role: ownerRole });
            const { token: master } = await api('POST', '/authenticate', login);
            const tokenPath = `/users/${account.id}/mcp-tokens`;
            const mailboxPath = `/users/${account.id}/mailboxes`;
            const notEligible = await request('POST', tokenPath, { description: 'Ordinary role', role: ordinaryRole }, master);
            expect(notEligible.status).to.equal(400);
            for (const [path, body, bearer] of [
                ['/authenticate', { ...login, scope: 'mcp', mcpRole: 'mcp:write' }],
                ['/authenticate/mcp', { mcpRole: 'mcp:read' }, master],
                [tokenPath, { description: 'Broad built-in', role: 'mcp:write' }, master]
            ]) {
                const denied = await request('POST', path, body, bearer);
                expect(denied.status, path).to.equal(403);
                expect((await denied.json()).code).to.equal('MissingPrivileges');
            }
            limitedIssuer = await createRoleToken(ordinaryRole, account.id);
            const cannotDelegate = await request('POST', tokenPath, { description: 'Custom role', role: roleName }, limitedIssuer.accessToken);
            expect(cannotDelegate.status).to.equal(403);
            expect((await cannotDelegate.json()).code).to.equal('MissingPrivileges');

            const direct = await api('POST', '/authenticate', { ...login, scope: 'mcp', mcpRole: roleName });
            const scoped = await api('POST', '/authenticate/mcp', { mcpRole: roleName }, master);
            const personal = await api('POST', tokenPath, { description: 'Custom role', role: roleName }, master);
            expect(personal.role).to.equal(roleName);
            expect((await api('GET', tokenPath, undefined, master)).results.some(token => token.role === roleName)).to.equal(true);

            for (const { token: bearer } of [direct, scoped, personal]) {
                expect(await toolNames(bearer)).to.have.members(['list_mailboxes', 'get_mailbox', 'create_mailbox', 'upload_message', 'create_draft']);
                expect((await request('GET', mailboxPath, undefined, bearer)).status).to.equal(200);
            }
            const sendPath = `${mailboxPath}/${new ObjectId()}/messages/2147483647/submit`;
            expect((await request('POST', sendPath, {}, personal.token)).status).to.equal(403);

            const deleteOnly = await api(
                'POST',
                tokenPath,
                { description: 'Delete matching messages', permissions: { messages: { 'delete:own': ['*'] } } },
                master
            );
            const searchPath = `/users/${account.id}/search`;
            const search = { subject: 'Unmatched MCP regression subject' };
            const result = await request('POST', searchPath, { ...search, action: { delete: true } }, deleteOnly.token);
            expect(result.status).to.equal(200);
            const update = await request('POST', searchPath, { ...search, action: { flagged: true } }, deleteOnly.token);
            expect(update.status).to.equal(403);

            const updated = {
                ...permissions,
                mailboxes: { 'read:own': ['*'] },
                custom: { mcpToken: true, mcpSend: true }
            };
            await api('PUT', `/roles/${roleName}`, { permissions: updated });
            await api('DELETE', `/roles/${roleName}`);
            for (const { token: bearer } of [direct, scoped, personal]) {
                const names = await toolNames(bearer);
                expect(names).to.include('create_mailbox');
                expect(names).to.not.include('send_draft');
            }

            await api('PUT', `/roles/${ownerRole}`, { permissions: { mailboxes: { 'read:own': ['path'] }, authentication: { 'create:own': ['*'] } } });
            for (const { token: bearer } of [direct, scoped, personal]) {
                expect(await toolNames(bearer)).to.have.members(['list_mailboxes', 'get_mailbox']);
                const listing = await request('GET', mailboxPath, undefined, bearer);
                expect(listing.status).to.equal(200);
                expect((await listing.json()).results.find(mailbox => mailbox.path === 'INBOX')).to.deep.equal({ path: 'INBOX' });
                expect((await request('POST', mailboxPath, { path: 'Denied' }, bearer)).status).to.equal(403);
            }
        } finally {
            await deleteRoleToken(limitedIssuer?.tokenHash);
            if (account) {
                await api('DELETE', `/users/${account.id}`);
            }
            await Promise.all([roleName, ownerRole, ordinaryRole].map(name => api('DELETE', `/roles/${name}`).catch(() => false)));
        }
    });

    it('creates labels with the fields granted to a personal MCP token', async () => {
        const personal = await api(
            'POST',
            `/users/${user.id}/mcp-tokens`,
            { description: 'Label name grant', permissions: { labels: { 'create:own': ['name'] } } },
            masterToken
        );
        const createLabel = body =>
            authedWith(personal.token, '/labels', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });

        const allowed = await createLabel({ name: `MCP name ${new ObjectId()}` });
        expect(allowed.status).to.equal(200);
        expect(await allowed.json()).to.include({ success: true });

        const denied = await createLabel({ name: `MCP metadata ${new ObjectId()}`, metaData: { private: true } });
        expect(denied.status).to.equal(403);
        expect((await denied.json()).code).to.equal('MissingPrivileges');
    });

    it('ignores path parameters and schema defaults when applying write allowlists', async () => {
        const personal = await api(
            'POST',
            `/users/${user.id}/mcp-tokens`,
            {
                description: 'Partial field grants',
                permissions: {
                    labels: { 'update:own': ['name'] },
                    mailboxes: { 'create:own': ['path'], 'update:own': ['subscribed'] },
                    filters: { 'create:own': ['name', 'query', 'action'] }
                }
            },
            masterToken
        );
        const label = await api('POST', `/users/${user.id}/labels`, { name: `Allowlist ${new ObjectId()}` });
        const labelName = `Renamed ${new ObjectId()}`;
        const mailboxPath = `Allowlist ${new ObjectId()}`;
        const created = [];

        const writeClient = await connectClient(personal.token);
        try {
            const call = async (name, args) => {
                const result = await writeClient.callTool({ name, arguments: args });
                expect(result.isError, `${name}: ${result.content[0].text}`).to.not.equal(true);
                return result.structuredContent;
            };
            await call('rename_label', { label: label.id, name: labelName });
            const mailbox = await call('create_mailbox', { path: mailboxPath });
            created.push(`/mailboxes/${mailbox.id}`);
            await call('update_mailbox', { mailbox: mailbox.id, subscribed: false });
            const filter = await call('create_filter', { name: 'Allowlist', query: { subject: 'allowlist' }, action: { seen: true } });
            created.push(`/filters/${filter.id}`);

            const stored = (await api('GET', `/users/${user.id}/filters`)).results.find(entry => entry.id === filter.id);
            expect(stored.disabled).to.equal(false);

            // a field the caller does send still has to be granted, wherever it is carried
            for (const [method, path, body] of [
                ['PUT', `/labels/${label.id}`, { name: labelName, metaData: { private: true } }],
                ['PUT', `/mailboxes/${mailbox.id}?hidden=true`, { subscribed: true }],
                ['POST', '/mailboxes', { path: `${mailboxPath} hidden`, hidden: false }],
                ['PUT', `/mailboxes/${mailbox.id}`, { subscribed: true, hidden: true }]
            ]) {
                const denied = await authedWith(personal.token, path, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });
                expect(denied.status, `${method} ${path}`).to.equal(403);
                expect((await denied.json()).code).to.equal('MissingPrivileges');
            }
        } finally {
            await writeClient.close();
            for (const path of created.concat(`/labels/${label.id}`, `/mcp-tokens/${personal.id}`)) {
                await api('DELETE', `/users/${user.id}${path}`);
            }
        }
    });

    it('reads the account and its mailboxes', async () => {
        let account = await client.callTool({ name: 'get_account', arguments: {} });
        expect(account.isError).to.not.equal(true);
        expect(account.structuredContent.id).to.equal(user.id);
        expect(account.structuredContent.quota.allowed).to.be.above(0);

        let mailboxes = await client.callTool({ name: 'list_mailboxes', arguments: {} });
        expect(mailboxes.structuredContent.mailboxes.map(mailbox => mailbox.path)).to.include('INBOX');
    });

    it('lists messages without leaking fields the access level excludes', async () => {
        let listed = await client.callTool({ name: 'list_messages', arguments: { mailbox: 'INBOX' } });

        expect(listed.isError).to.not.equal(true);
        expect(listed.structuredContent.total).to.equal(1);

        let message = listed.structuredContent.messages[0];
        expect(message.subject).to.equal('Quarterly invoice');
        expect(message).to.not.have.any.keys('user', 'outbound', 'metaData', 'forwardTargets');

        uid = message.uid;
    });

    it('lists persistent labels with optional counters through the API', async () => {
        let label = await api('POST', `/users/${user.id}/labels`, { name: 'Empty MCP label', metaData: { private: true } });
        let listed = await client.callTool({ name: 'list_labels', arguments: {} });
        expect(listed.isError, JSON.stringify(listed.content)).to.not.equal(true);
        expect(listed.structuredContent.labels).to.deep.include({ id: label.id, name: 'Empty MCP label' });

        let counted = await client.callTool({ name: 'list_labels', arguments: { include_counters: true } });
        expect(counted.isError, JSON.stringify(counted.content)).to.not.equal(true);
        expect(counted.structuredContent.labels).to.deep.include({ id: label.id, name: 'Empty MCP label', total: 0, unseen: 0 });

        // The API applies the same field allowlist even when the bearer is used directly.
        for (let counters of [false, true]) {
            let response = await authed(`/labels?counters=${counters}`);
            expect(response.status).to.equal(200);
            expect((await response.json()).labels.find(entry => entry.id === label.id)).to.deep.equal({
                id: label.id,
                name: 'Empty MCP label',
                ...(counters ? { total: 0, unseen: 0 } : {})
            });
        }
    });

    it('returns a bounded, sanitized body and reads on from an offset', async () => {
        let message = await client.callTool({ name: 'get_message', arguments: { mailbox: 'INBOX', uid, body_format: 'both' } });
        expect(message.isError).to.not.equal(true);

        let body = message.structuredContent.body;
        expect(body.text.returnedLength).to.equal(200);
        expect(body.text.totalLength).to.be.above(200);
        expect(body.text.hasMore).to.equal(true);

        // scripts and tracking pixels never reach the caller
        expect(body.html.content).to.include('Please review');
        expect(body.html.content).to.not.include('steal');
        expect(body.html.content).to.not.include('tracker.example');

        let rest = await client.callTool({ name: 'get_message_text', arguments: { mailbox: 'INBOX', uid, offset: 200, length: 40 } });
        expect(rest.structuredContent.body.text.offset).to.equal(200);
        expect(rest.structuredContent.body.text.content).to.have.length(40);
    });

    it('searches with typed filters and refuses undeclared arguments', async () => {
        let hit = await client.callTool({ name: 'search_messages', arguments: { query: 'invoice' } });
        expect(hit.isError).to.not.equal(true);
        expect(hit.structuredContent.total).to.equal(1);

        // an ordered search asks MongoPaging to page on idate, which drops the field from every
        // result unless the route asks for it back, and a message with no receive time is not
        // something an agent can reason about
        expect(hit.structuredContent.messages[0].receivedAt).to.be.a('string');
        expect(new Date(hit.structuredContent.messages[0].receivedAt).getTime()).to.be.above(0);

        // a filter the API has no negative form for is declared as a flag, so the value that
        // would silently match everything is refused instead
        let negative = await client.callTool({ name: 'search_messages', arguments: { query: 'invoice', has_attachments: false } });
        expect(negative.isError).to.equal(true);

        // the token is the binding, so naming another user is not something a tool accepts
        let injected = await client.callTool({ name: 'search_messages', arguments: { query: 'invoice', user: '507f191e810c19729de860ea' } });
        expect(injected.isError).to.equal(true);
    });

    it('leaves message state alone', async () => {
        let listed = await api('GET', `/users/${user.id}/mailboxes/${inbox.id}/messages`);
        expect(listed.results[0].seen).to.equal(false);
    });

    it('records the authentication in the user auth log', async () => {
        let authlog = await api('GET', `/users/${user.id}/authlog`);
        let entries = authlog.results.filter(entry => entry.protocol === 'MCP');

        expect(entries.length).to.be.above(0);
        expect(entries[0].result).to.equal('success');
    });

    it('confines the credential to the routes the tools use', async () => {
        // Resource grants alone also cover excluded account, storage and archive routes.
        // The MCP credential remains pinned to its tool routes and access level.
        for (let [method, path] of [
            ['GET', '/archived/messages'],
            ['GET', '/storage'],
            ['GET', '/updates'],
            ['GET', '/mcp-tokens'],
            ['POST', '/labels'],
            ['PUT', '/labels/507f191e810c19729de860ea'],
            ['DELETE', '/labels/507f191e810c19729de860ea'],
            ['PUT', '/logout'],
            ['DELETE', `/mailboxes/${inbox.id}/messages/${uid}`]
        ]) {
            for (let credential of [token.token, writeToken.token]) {
                let res = await authedWith(credential, path, { method });
                expect(res.status, `${method} ${path}`).to.equal(403);
            }
        }

        // and the routes the tools do use still work
        expect((await authed('/mailboxes')).status).to.equal(200);
    });

    it('accepts the credential only as a bearer token', async () => {
        // The API takes an access token from a query string and an X-Access-Token header as
        // readily as from Authorization, and strips `Bearer` as an optional prefix. An MCP
        // token is a bearer credential, because a credential in a URL is copied into proxy
        // logs, browser history and referrer headers.
        let carriers = [
            { headers: {}, path: `/mailboxes?accessToken=${encodeURIComponent(token.token)}` },
            { headers: { 'X-Access-Token': token.token } },
            { headers: { Authorization: token.token } },
            // refused even alongside a correct presentation, so that nothing learns the
            // unsafe carrier works
            { path: `/mailboxes?accessToken=${encodeURIComponent(token.token)}` }
        ];

        for (let { headers, path } of carriers) {
            let res = await authed(path || '/mailboxes', headers ? { headers } : {});
            expect(res.status, JSON.stringify(headers || path)).to.equal(403);
        }

        expect((await authed('/mailboxes')).status).to.equal(200);
    });

    it('does not record a second success for the API hop behind a tool call', async () => {
        let mcpEvents = async () =>
            (await api('GET', `/users/${user.id}/authlog`)).results
                .filter(entry => entry.protocol === 'MCP')
                .reduce((sum, entry) => sum + (entry.events || 1), 0);

        let before = await mcpEvents();

        // one tool call is one MCP authentication plus the API requests it makes on the
        // caller's behalf. Only the listener that saw the client records a success. The API
        // re-check would otherwise add an entry naming the internal address, and two awaited
        // round trips to every one of those requests.
        await client.callTool({ name: 'get_account', arguments: {} });

        expect(await mcpEvents()).to.equal(before + 1);

        let entries = (await api('GET', `/users/${user.id}/authlog`)).results.filter(entry => entry.protocol === 'MCP');
        expect(entries.every(entry => entry.ip)).to.equal(true);
    });

    it('applies the field allowlist in the API, not only in the MCP service', async () => {
        // config/roles.json is meant to be the declaration of what an agent may see, so it has
        // to bound the credential rather than the client: a token used against the API directly
        // must not read a field its level does not grant.
        let call = path => authed(path).then(res => res.json());

        let message = await call(`/mailboxes/${inbox.id}/messages/${uid}`);
        expect(message.success).to.equal(true);
        expect(message.subject).to.equal('Quarterly invoice');
        expect(message).to.not.have.any.keys('user', 'envelope', 'metaData', 'outbound', 'files', 'forwardTargets');

        let listing = await call(`/mailboxes/${inbox.id}/messages?metaData=true&includeHeaders=true`);
        expect(listing.results[0]).to.not.have.any.keys('headers', 'metaData', 'user');
        // the listing envelope is not resource data and survives the filter
        expect(listing.total).to.equal(1);
        expect(listing.results[0].subject).to.equal('Quarterly invoice');

        let mailboxes = await call('/mailboxes');
        expect(mailboxes.results.map(mailbox => mailbox.path)).to.include('INBOX');
        expect(mailboxes.results[0]).to.not.have.any.keys('modifyIndex', 'encryptMessages');

        // and the fields the tools do need are granted, including the content type a client
        // uses to tell an encrypted message from a plain one
        let read = await client.callTool({ name: 'get_message', arguments: { mailbox: 'INBOX', uid } });
        expect(read.structuredContent.contentType).to.be.a('string').and.to.include('/');
    });

    it('refuses a state change that rides on one of the tool routes', async () => {
        // markAsSeen is a write: it updates the message, the journal and the notification
        // stream. The route is one the credential may reach, and the method is GET, so nothing
        // but a write grant stands between a read-only credential and message state.
        let res = await authed(`/mailboxes/${inbox.id}/messages/${uid}?markAsSeen=true`);

        expect(res.status).to.equal(403);
        let writeRes = await authedWith(writeToken.token, `/mailboxes/${inbox.id}/messages/${uid}?markAsSeen=true`);
        expect(writeRes.status).to.equal(403);

        let listed = await api('GET', `/users/${user.id}/mailboxes/${inbox.id}/messages`);
        expect(listed.results[0].seen).to.equal(false);
    });

    it('separates full writes from sending in the advertised tools', async () => {
        for (let credential of [fullWriteToken, sendToken]) {
            let connected = await connectClient(credential.token);
            try {
                let catalog = await connected.listTools();
                let names = catalog.tools.map(entry => entry.name);
                expect(connected.getInstructions().includes('submit stored drafts')).to.equal(credential.role === 'mcp:send');
                expect(names.sort()).to.deep.equal(TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes(credential.role)).sort());
                for (let name of ['update_message', 'delete_message', 'create_label', 'update_filter', 'update_mailbox', 'create_address']) {
                    expect(names, credential.role).to.include(name);
                }
                for (let name of ['send_draft', 'forward_message', 'update_outbound_message']) {
                    expect(names.includes(name), `${credential.role} ${name}`).to.equal(credential.role === 'mcp:send');
                }
                for (let name of ['send_message', 'restore_message', 'upload_file', 'update_account_settings', 'create_mcp_token']) {
                    expect(names, credential.role).to.not.include(name);
                }
            } finally {
                await connected.close();
            }
        }
    });

    it('does not advertise sending when the token disables it', async () => {
        const path = `/users/${user.id}/mcp-tokens`;
        const credential = await api('POST', path, { description: 'Sending disabled', role: 'mcp:send', mcpSend: false }, masterToken);

        let connected;
        try {
            connected = await connectClient(credential.token);
            const { tools } = await connected.listTools();
            expect(tools.map(tool => tool.name)).to.have.members(TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes('mcp:write')));
            expect(connected.getInstructions()).to.not.include('submit stored drafts');
        } finally {
            await connected?.close();
            await api('DELETE', `${path}/${credential.id}`, undefined, masterToken);
        }
    });

    it('enforces send separation and excluded paths for MCP tokens used directly against REST', async () => {
        let sendPaths = [
            `/mailboxes/${inbox.id}/messages/2147483647/submit`,
            `/mailboxes/${inbox.id}/messages/2147483647/forward`,
            '/outbound/1234567890abcdef12'
        ];
        for (let credential of [token, writeToken, fullWriteToken]) {
            for (let path of sendPaths) {
                let response = await authedWith(credential.token, path, {
                    method: path.includes('/outbound/') ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sendTime: '2027-01-01T00:00:00Z' })
                });
                expect(response.status, `${credential.role} ${path}`).to.equal(403);
            }
        }
        for (let credential of [token, writeToken, fullWriteToken, sendToken]) {
            for (let [method, path] of [
                ['POST', '/submit'],
                ['GET', '/archived/messages'],
                ['POST', '/archived/restore'],
                ['POST', '/archived/messages/507f191e810c19729de860ea/restore'],
                ['GET', '/storage'],
                ['POST', '/storage'],
                ['PUT', ''],
                ['POST', '/mcp-tokens'],
                ['GET', '/asps'],
                ['PUT', '/logout']
            ]) {
                let response = await authedWith(credential.token, path, { method });
                expect(response.status, `${credential.role} ${method} ${path}`).to.equal(403);
            }
        }
        // Nonexistent stored messages reach the route under the send role without sending mail.
        for (let operation of ['submit', 'forward']) {
            let response = await authedWith(sendToken.token, `/mailboxes/${inbox.id}/messages/2147483647/${operation}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}'
            });
            expect([400, 404], operation).to.include(response.status);
        }
    });

    it('refuses personal-token self-revocation for every MCP role', async () => {
        for (const credential of [token, writeToken, fullWriteToken, sendToken]) {
            const response = await fetch(`${API}/authenticate`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${credential.token}` }
            });

            expect(response.status, credential.role).to.equal(403);
            expect((await response.json()).code).to.equal('InvalidToken');

            // A rejected request must leave the credential usable.
            expect((await rpc(credential.token)).status).to.equal(200);
        }
    });

    it('rejects filter forwarding targets for every MCP role through tools and direct REST', async () => {
        let filter = await api('POST', `/users/${user.id}/filters`, { name: 'No forwarding from MCP', query: {}, action: {} });
        for (let credential of [token, writeToken, fullWriteToken, sendToken]) {
            for (let targets of [['forward@example.com'], [], null]) {
                for (let [method, path] of [
                    ['POST', '/filters'],
                    ['PUT', `/filters/${filter.id}`]
                ]) {
                    let result = await authedWith(credential.token, path, {
                        method,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ query: {}, action: { targets } })
                    });
                    expect(result.status, `${credential.role} ${method} targets=${JSON.stringify(targets)}`).to.equal(403);
                }
            }
            // Preserve __proto__ as an own JSON key until REST normalization. Object
            // literals would change the test object's prototype before it is serialized.
            for (let [method, path] of [
                ['POST', '/filters'],
                ['PUT', `/filters/${filter.id}`]
            ]) {
                let result = await authedWith(credential.token, path, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body: '{"query":{},"action":{"__proto__":{"targets":["forward@example.com"]}}}'
                });
                expect(result.status, `${credential.role} ${method} inherited targets`).to.equal(403);
                expect((await result.json()).code).to.be.oneOf(['InvalidToken', 'MissingPrivileges']);
            }
        }
        for (let credential of [writeToken, fullWriteToken, sendToken]) {
            let connected = await connectClient(credential.token);
            try {
                for (let targets of [['forward@example.com'], [], null]) {
                    let result = await connected.callTool({
                        name: 'create_filter',
                        arguments: { query: {}, action: { targets } }
                    });
                    expect(result.isError, `${credential.role} targets=${JSON.stringify(targets)}`).to.equal(true);
                }
            } finally {
                await connected.close();
            }
        }
        let stored = await api('GET', `/users/${user.id}/filters/${filter.id}`);
        expect(stored.action.targets || []).to.deep.equal([]);
        expect(await db.database.collection('filters').countDocuments({ user: new ObjectId(user.id), 'action.targets.0': { $exists: true } })).to.equal(0);
        await api('DELETE', `/users/${user.id}/filters/${filter.id}`);
    });

    it('rejects excluded address write attributes from direct MCP bearers without persisting them', async () => {
        for (const credential of [fullWriteToken, sendToken]) {
            const address = `mcpboundary${Date.now()}${credential.role.replace(':', '')}@example.com`;
            const created = await api('POST', `/users/${user.id}/addresses`, { address, name: 'Original', internalData: { protected: true } });

            try {
                const original = await db.users.collection('addresses').findOne({ _id: new ObjectId(created.id) });

                for (const internalData of [{ protected: false }, JSON.stringify({ protected: false })]) {
                    for (const [method, path, body] of [
                        ['POST', '/addresses', { address: `blocked${address}`, internalData }],
                        ['PUT', `/addresses/${created.id}`, { name: 'Forbidden', internalData }]
                    ]) {
                        const result = await authedWith(credential.token, path, {
                            method,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(body)
                        });

                        expect(result.status, `${credential.role} ${method}`).to.equal(403);
                        expect((await result.json()).code).to.equal('MissingPrivileges');
                    }
                }

                expect(await db.users.collection('addresses').countDocuments({ user: new ObjectId(user.id), address: `blocked${address}` })).to.equal(0);
                const stored = await db.users.collection('addresses').findOne({ _id: original._id });
                expect(stored.name).to.equal(original.name);
                expect(stored.internalData).to.deep.equal(original.internalData);

                const allowed = await authedWith(credential.token, `/addresses/${created.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: 'Allowed', metaData: { visible: true } })
                });
                expect(allowed.status).to.equal(200);
                const updated = await db.users.collection('addresses').findOne({ _id: original._id });
                expect(updated.name).to.equal('Allowed');
                expect(updated.internalData).to.deep.equal(original.internalData);
            } finally {
                await api('DELETE', `/users/${user.id}/addresses/${created.id}`);
            }
        }
    });

    it('preserves mailbox IDs when reading by ID or path with every MCP role', async () => {
        for (const credential of [token, writeToken, fullWriteToken, sendToken]) {
            const connected = await connectClient(credential.token);

            try {
                for (const mailbox of [inbox.id, inbox.path]) {
                    const result = await connected.callTool({ name: 'get_mailbox', arguments: { mailbox } });

                    expect(result.isError, `${credential.role}: ${mailbox}`).to.not.equal(true);
                    expect(result.structuredContent.id).to.equal(inbox.id);
                    expect(result.structuredContent.path).to.equal(inbox.path);
                }
            } finally {
                await connected.close();
            }
        }
    });

    it('rejects bulk-search selectors that would be ignored without scheduling a task', async () => {
        const connected = await connectClient(fullWriteToken.token);
        const taskQuery = { task: 'search-apply', 'data.user': { $in: [user.id, new ObjectId(user.id)] } };

        try {
            expect(await db.database.collection('tasks').countDocuments(taskQuery)).to.equal(0);

            for (const search of [
                { id: '12' },
                { q: 'subject:invoice', mailbox: inbox.id },
                { q: 'subject:invoice', seen: true },
                { maxSize: 0 },
                { searchable: false },
                { seen: true, unseen: true },
                { query: 'invoice', or: { query: 'quarterly' } }
            ]) {
                const result = await connected.callTool({ name: 'apply_message_search', arguments: { search, action: { delete: true } } });
                expect(result.isError, JSON.stringify(search)).to.equal(true);
            }

            expect(await db.database.collection('tasks').countDocuments(taskQuery)).to.equal(0);
        } finally {
            await connected.close();
        }
    });

    it('performs full own-account mail and address CRUD through the real API', async () => {
        let connected = await connectClient(fullWriteToken.token);
        let call = async (name, args) => {
            let result = await connected.callTool({ name, arguments: args });
            expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).to.not.equal(true);
            return result.structuredContent;
        };
        try {
            let label = await call('create_label', { name: 'MCP CRUD label' });

            await call('rename_label', { label: label.id, name: 'MCP renamed label' });
            expect((await call('get_label', { label: label.id })).name).to.equal('MCP renamed label');

            let mailbox = await call('create_mailbox', { path: 'MCP CRUD' });

            await call('update_mailbox', { mailbox: mailbox.id, path: 'MCP renamed mailbox', subscribed: false });
            let mailboxDetails = await call('get_mailbox', { mailbox: mailbox.id });
            expect(mailboxDetails.path).to.equal('MCP renamed mailbox');

            let filter = await call('create_filter', {
                name: 'MCP CRUD filter',
                query: { subject: 'MCP only' },
                action: { labels: [label.id] }
            });

            await call('update_filter', { filter: filter.id, disabled: true, name: 'MCP renamed filter' });
            expect((await call('get_filter', { filter: filter.id })).name).to.equal('MCP renamed filter');

            let uploaded = await call('create_draft', {
                mailbox: mailbox.id,
                subject: 'MCP draft',
                text: 'Not sent',
                to: [{ address: 'recipient@example.com' }]
            });
            let message = uploaded.message.id;

            await call('update_message', { mailbox: mailbox.id, message, flagged: true, addLabels: ['MCP renamed label'] });
            let stored = await api('GET', `/users/${user.id}/mailboxes/${mailbox.id}/messages/${message}`);
            expect(stored.flagged).to.equal(true);
            expect(stored.labels).to.include('MCP renamed label');
            await call('update_messages', { mailbox: mailbox.id, message: String(message), seen: false });
            await call('delete_message', { mailbox: mailbox.id, message });
            expect((await api('GET', `/users/${user.id}/mailboxes/${mailbox.id}/messages`)).total).to.equal(0);

            let address = await call('create_address', {
                address: `mcpalias${Date.now()}@example.com`,
                name: 'MCP alias'
            });

            await call('update_address', { id: address.id, name: 'Renamed MCP alias' });
            expect((await call('get_address', { address: address.id })).name).to.equal('Renamed MCP alias');
            await call('delete_address', { address: address.id });

            await call('delete_filter', { filter: filter.id });
            await call('delete_mailbox', { mailbox: mailbox.id });
            await call('delete_label', { label: label.id });
        } finally {
            await connected.close();
        }
    });

    it('downloads exact attachment bytes and RFC822 source without marking the message as seen', async () => {
        let detail = await api('GET', `/users/${user.id}/mailboxes/${inbox.id}/messages/${uid}`);
        let attachment = detail.attachments.find(entry => entry.filename === 'invoice.bin');
        expect(attachment).to.be.an('object');
        let result = await client.callTool({
            name: 'download_attachment',
            arguments: { mailbox: 'INBOX', message: uid, attachment: attachment.id, offset: 1, maxBytes: 3 }
        });
        expect(result.isError, JSON.stringify(result.content)).to.not.equal(true);
        expect(Buffer.from(result.structuredContent.data, 'base64')).to.deep.equal(Buffer.from([1, 2, 3]));
        expect(result.structuredContent).to.include({ encoding: 'base64', offset: 1, returnedBytes: 3, hasMore: true });
        let source = await client.callTool({
            name: 'get_message_source',
            arguments: { mailbox: 'INBOX', message: uid, maxBytes: 64 }
        });
        expect(source.isError, JSON.stringify(source.content)).to.not.equal(true);
        let raw = await authed(`/mailboxes/${inbox.id}/messages/${uid}/message.eml`);
        expect(raw.status).to.equal(200);
        expect(Buffer.from(source.structuredContent.data, 'base64')).to.deep.equal(Buffer.from(await raw.arrayBuffer()).subarray(0, 64));
        expect((await api('GET', `/users/${user.id}/mailboxes/${inbox.id}/messages/${uid}`)).seen).to.equal(false);
    });

    it('confines full writes and sends to their token owner', async () => {
        for (let credential of [fullWriteToken, sendToken]) {
            for (let [method, path, body] of [
                ['GET', '/mailboxes'],
                ['POST', '/labels', { name: 'Foreign account' }],
                ['PUT', `/mailboxes/${inbox.id}`, { subscribed: false }],
                ['DELETE', `/mailboxes/${inbox.id}/messages/${uid}`],
                ['POST', `/mailboxes/${inbox.id}/messages/${uid}/submit`, {}]
            ]) {
                let response = await fetch(`${API}/users/507f191e810c19729de860ea${path}`, {
                    method,
                    headers: { Authorization: `Bearer ${credential.token}`, 'Content-Type': 'application/json' },
                    body: body ? JSON.stringify(body) : undefined
                });
                expect(response.status, `${credential.role} ${method} ${path}`).to.equal(403);
            }
        }
    });

    it('deletes MCP tokens along with the account', async () => {
        let username = `mcpdel${Date.now()}`;
        let victim = await api('POST', '/users', {
            username,
            password: 'Secret123Secret',
            address: `${username}@example.com`
        });

        let created = await api('POST', `/users/${victim.id}/mcp-tokens`, { description: 'first', role: 'mcp:read' });
        await api('POST', `/users/${victim.id}/mcp-tokens`, { description: 'second', role: 'mcp:read' });

        let victimId = new ObjectId(victim.id);
        expect(await db.users.collection('mcptokens').countDocuments({ user: victimId })).to.equal(2);

        // deleting the account retires the credential immediately, because authentication
        // reloads the user on every request and the row is gone from `users`. Deleted with a
        // recovery window, so the data cleanup is still pending and can be inspected.
        let deleteAfter = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        await api('DELETE', `/users/${victim.id}?deleteAfter=${encodeURIComponent(deleteAfter)}`);
        expect((await rpc(created.token)).status).to.equal(401);

        // the records themselves are cleared with the rest of the account data, on the same
        // schedule as application passwords, so a cancelled deletion is still recoverable
        expect(await db.users.collection('mcptokens').countDocuments({ user: victimId })).to.equal(2);

        await new Promise((resolve, reject) => userDeleteTask({ _id: new ObjectId() }, { user: victimId }, {}, err => (err ? reject(err) : resolve())));
        expect(await db.users.collection('mcptokens').countDocuments({ user: victimId })).to.equal(0);
    });

    it('refuses a malformed, unknown or revoked credential', async () => {
        expect((await rpc(`wdmcp_1${'a'.repeat(64)}deadbeef`)).status).to.equal(401);
        expect((await rpc('b'.repeat(40))).status).to.equal(401);

        await api('DELETE', `/users/${user.id}/mcp-tokens/${token.id}`);
        expect((await rpc(token.token)).status).to.equal(401);

        // re-mint so the rest of the suite and teardown still have a working credential
        token = await api('POST', `/users/${user.id}/mcp-tokens`, { description: 'integration', role: 'mcp:read' });
    });
});
