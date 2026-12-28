'use strict';

const assert = require('node:assert/strict');
const { expect } = require('chai');
const config = require('@zone-eu/wild-config');
const roles = require('../lib/roles');
const mcpRoutes = require('../lib/mcp-access');
const { isMcpToolAllowed } = require('../lib/mcp-tools');
const registerMessages = require('../lib/api/messages');

describe('MCP message access', () => {
    it('requires complete message fields and attachment access for both the source route and tool', () => {
        const check = (fields, attachments, allowed) => {
            const snapshot = roles.fromGrants('source', { messages: { 'read:own': fields }, ...(attachments && { attachments: { 'read:own': ['*'] } }) });
            expect(mcpRoutes.getPermission(snapshot, mcpRoutes.get('getmessage')).granted).to.equal(true);
            expect(!!mcpRoutes.getPermission(snapshot, mcpRoutes.get('getmessagesource'))).to.equal(allowed);
            expect(isMcpToolAllowed('get_message_source', 'mcp:read', snapshot)).to.equal(allowed);
        };
        check(['id', 'subject'], false, false);
        check(['id', 'subject'], true, false);
        check(['*'], false, false);
        for (const excluded of ['text', 'html', 'bcc', 'from.address', 'references']) {
            check(['*', `!${excluded}`], true, false);
        }
        check(config.api.roles['mcp:read'].messages['read:own'], true, true);
        check(['*'], true, true);
    });

    it('checks deletion before accessing storage for a replacement upload', async () => {
        const routes = [];
        const database = { collection: () => ({}) };
        registerMessages({ database, senderDb: database }, { route: route => routes.push(route) });
        const upload = routes.find(route => route.config.name === 'uploadMessage');
        const checks = [];
        const request = {
            user: 'owner',
            role: roles.fromGrants('create-only', { messages: { 'create:own': ['*'] } }),
            params: { user: 'owner', replacePrevious: { id: 1 } },
            validate(permission) {
                checks.push(permission.granted);
                if (!permission.granted) {
                    throw new Error('MissingPrivileges');
                }
            }
        };
        await assert.rejects(upload.handler(request), /MissingPrivileges/);
        expect(checks).to.deep.equal([true, false]);
    });
});
