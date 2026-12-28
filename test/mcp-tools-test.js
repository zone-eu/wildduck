'use strict';

const chai = require('chai');
const { z } = require('zod');
const consts = require('../lib/consts');
const { ACTION, TOOL_LEVELS, TOOL_NAMES, annotationsFor, messageBody, registerMcpTools, sliceBody } = require('../lib/mcp-tools');

const expect = chai.expect;

const MAILBOX_ID = '507f1f77bcf86cd799439012';

function createReader(overrides = {}) {
    return {
        role: 'mcp:read',
        async getAccount() {
            return { id: '1', username: 'alice', name: 'Alice', primaryAddress: 'alice@example.com', aliases: [], quota: { allowed: 1, used: 0 } };
        },
        async listMailboxes() {
            return [{ id: MAILBOX_ID, path: 'INBOX', name: 'INBOX', subscribed: true, hidden: false }];
        },
        async listLabels() {
            return [];
        },
        async resolveMailbox() {
            return { id: MAILBOX_ID, path: 'INBOX' };
        },
        async mailboxId() {
            return MAILBOX_ID;
        },
        async listMessages() {
            return { total: 0, nextCursor: null, messages: [] };
        },
        async searchMessages() {
            return { total: 0, nextCursor: null, messages: [] };
        },
        async getMessage() {
            return { id: 1, mailbox: MAILBOX_ID, thread: 'th', from: null, to: [], cc: [], bcc: [], subject: 's', attachments: [], text: 'body text' };
        },
        async listFilters() {
            return {
                success: true,
                limits: { allowed: 10, used: 1 },
                results: [
                    {
                        id: 'f1',
                        query: [['from', 'alice']],
                        action: [['seen', 'true']],
                        originalQuery: { from: 'alice' },
                        originalAction: { seen: true },
                        disabled: false
                    }
                ]
            };
        },
        async getAutoreply() {
            return { success: true, status: false, name: '', subject: '', text: '', html: '', created: '2026-01-01T00:00:00.000Z' };
        },
        ...overrides
    };
}

function register(reader, options = {}) {
    let tools = new Map();
    let server = {
        registerTool(name, config, handler) {
            tools.set(name, { config, handler });
        }
    };
    let registered = registerMcpTools(server, reader, options);
    return { tools, registered };
}

describe('MCP tools', () => {
    it('derives annotations per action rather than sharing one read-only constant', () => {
        expect(annotationsFor(ACTION.READ)).to.deep.equal({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect(annotationsFor(ACTION.DESTRUCTIVE)).to.include({ readOnlyHint: false, destructiveHint: true });
        expect(annotationsFor(ACTION.SEND)).to.include({ openWorldHint: true, idempotentHint: false });
        expect(annotationsFor(ACTION.WRITE)).to.include({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    });

    it('registers every read tool for the read level and marks them all read-only', () => {
        let { tools, registered } = register(createReader());

        expect(registered).to.have.members(TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes('mcp:read')));
        for (let [, tool] of tools) {
            expect(tool.config.annotations.readOnlyHint).to.equal(true);
            expect(tool.config.annotations.destructiveHint).to.equal(false);
        }
    });

    it('lists filters and reads autoreply settings without accepting arguments', async () => {
        let { tools } = register(createReader({ role: 'mcp:write_partial' }));
        let filters = tools.get('list_filters');
        let autoreply = tools.get('get_autoreply');
        expect(filters.config.annotations.readOnlyHint).to.equal(true);
        expect(filters.config.inputSchema.safeParse({}).success).to.equal(true);
        expect(filters.config.inputSchema.safeParse({ user: 'other' }).success).to.equal(false);
        expect((await filters.handler({})).structuredContent).to.deep.equal({
            limits: { allowed: 10, used: 1 },
            filters: [
                {
                    id: 'f1',
                    query: [['from', 'alice']],
                    action: [['seen', 'true']],
                    originalQuery: { from: 'alice' },
                    originalAction: { seen: true },
                    disabled: false
                }
            ]
        });
        expect(autoreply.config.inputSchema.safeParse({}).success).to.equal(true);
        expect(autoreply.config.inputSchema.safeParse({ account: 'other' }).success).to.equal(false);
        expect((await autoreply.handler({})).structuredContent).to.include({ status: false, text: '', html: '' });
    });

    it('exposes typed create and update tools only to the partial write level', async () => {
        let readTools = register(createReader());
        expect(readTools.registered).to.not.include.members(['create_filter', 'create_mailbox', 'set_autoreply']);

        let calls = [];
        let { tools, registered } = register(
            createReader({
                role: 'mcp:write_partial',
                async createFilter(value) {
                    calls.push(['filter', value]);
                    return { success: true, id: 'f1' };
                },
                async createMailbox(value) {
                    calls.push(['mailbox', value]);
                    return { success: true, id: 'm1' };
                },
                async setAutoreply(value) {
                    calls.push(['autoreply', value]);
                    return { success: true, id: 'a1' };
                }
            })
        );
        expect(registered).to.have.members(TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes('mcp:write_partial')));
        let filter = tools.get('create_filter');
        expect(filter.config.annotations).to.include({ readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false });
        let filterSchema = filter.config.inputSchema;
        expect(filterSchema.safeParse({ query: {}, action: {}, metaData: {} }).success).to.equal(false);
        expect(filterSchema.safeParse({ query: {}, action: {} }).success).to.equal(true);
        for (const targets of [[], ['a@example.com'], null]) {
            expect(filterSchema.safeParse({ query: {}, action: { targets } }).success).to.equal(false);
        }
        let filterArgs = { name: 'n', query: { from: 'example' }, action: { seen: true } };
        expect(filterSchema.safeParse(filterArgs).success).to.equal(true);
        expect(filterSchema.safeParse({ ...filterArgs, user: 'other' }).success).to.equal(false);
        expect((await filter.handler(filterSchema.parse(filterArgs))).structuredContent).to.deep.equal({ success: true, id: 'f1' });

        let mailbox = tools.get('create_mailbox');
        expect(mailbox.config.annotations.idempotentHint).to.equal(false);
        let mailboxArgs = mailbox.config.inputSchema.parse({ path: 'Projects' });
        await mailbox.handler(mailboxArgs);
        let autoreply = tools.get('set_autoreply');
        expect(autoreply.config.annotations).to.include({ destructiveHint: true, idempotentHint: true, openWorldHint: true });
        expect(autoreply.config.inputSchema.safeParse({ status: true, extra: 1 }).success).to.equal(false);
        await autoreply.handler(autoreply.config.inputSchema.parse({ status: true }));
        expect(calls).to.deep.equal([
            ['filter', { name: 'n', query: { from: 'example' }, action: { seen: true }, disabled: undefined }],
            ['mailbox', { path: 'Projects', hidden: undefined, retention: undefined, encryptMessages: undefined }],
            ['autoreply', { status: true }]
        ]);
    });

    it('shows a level only the tools it can actually call', () => {
        // an access level that unlocks nothing is advertised nothing, rather than a catalog of
        // calls that would only ever answer 403
        let { registered } = register(createReader({ role: 'mcp:nonexistent' }));
        expect(registered).to.deep.equal([]);

        for (let name of TOOL_NAMES.filter(name => TOOL_LEVELS[name].includes('mcp:read'))) {
            expect(TOOL_LEVELS[name], `${name} omits the read role`).to.include('mcp:read');
            expect(TOOL_LEVELS[name], `${name} omits the partial write role`).to.include('mcp:write_partial');
        }
    });

    it('never exposes an argument that could name another user or account', () => {
        let { tools } = register(createReader());

        for (let [name, tool] of tools) {
            let shape = tool.config.inputSchema instanceof z.ZodObject ? Object.keys(tool.config.inputSchema.shape) : [];
            for (let forbidden of ['user', 'users', 'account', 'userId', 'accountId']) {
                expect(shape, `${name} exposes ${forbidden}`).to.not.include(forbidden);
            }
        }
    });

    it('caps the advertised page size at the hard ceiling, whatever the configuration asks', () => {
        let { tools } = register(createReader(), { maxResults: 5000 });
        let limit = tools.get('list_messages').config.inputSchema.shape.limit;

        expect(limit.safeParse(consts.MCP_MAX_RESULTS).success).to.equal(true);
        expect(limit.safeParse(consts.MCP_MAX_RESULTS + 1).success).to.equal(false);
    });

    it('applies a lowered page size to the default as well as to the maximum', () => {
        let { tools } = register(createReader(), { maxResults: 5 });

        // zod does not check a default against the field's own maximum, so a default left at 20
        // would advertise a page size of 5 and then quietly ask the API for 20 on every call
        // that names no limit, which is the call an agent actually makes
        for (let name of ['list_messages', 'search_messages']) {
            let schema = tools.get(name).config.inputSchema;
            expect(schema.parse({ mailbox: 'INBOX' }).limit, name).to.equal(5);
            expect(schema.safeParse({ mailbox: 'INBOX', limit: 6 }).success, name).to.equal(false);
        }
    });

    it('lists labels with counters only when requested and returns the declared fields', async () => {
        let calls = [];
        let { tools } = register(
            createReader({
                async listLabels(options) {
                    calls.push(options);
                    return [{ id: 'label-1', name: 'Work', total: 8, unseen: 3, metadata: 'private' }];
                }
            })
        );
        let tool = tools.get('list_labels');
        let input = tool.config.inputSchema;

        expect(input.parse({})).to.deep.equal({ include_counters: false });
        expect(input.safeParse({ include_counters: 'true' }).success).to.equal(false);
        expect(input.safeParse({ unexpected: true }).success).to.equal(false);
        expect(tool.config.outputSchema.safeParse({ labels: [{ id: 'label-1', name: 'Work', total: 8, unseen: 3 }] }).success).to.equal(true);

        let withoutCounters = await tool.handler(input.parse({}));
        expect(calls[0]).to.deep.equal({ counters: false });
        expect(withoutCounters.structuredContent).to.deep.equal({ labels: [{ id: 'label-1', name: 'Work' }] });

        let withCounters = await tool.handler(input.parse({ include_counters: true }));
        expect(calls[1]).to.deep.equal({ counters: true });
        expect(withCounters.structuredContent).to.deep.equal({ labels: [{ id: 'label-1', name: 'Work', total: 8, unseen: 3 }] });

        let emptyReader = register(createReader()).tools.get('list_labels');
        expect((await emptyReader.handler(emptyReader.config.inputSchema.parse({}))).structuredContent).to.deep.equal({ labels: [] });
    });

    it('declares the search state filters as flags, since the API has no negative form', async () => {
        let queries = [];
        let { tools } = register(
            createReader({
                async searchMessages(query) {
                    queries.push(query);
                    return { total: 0, nextCursor: null, messages: [] };
                }
            })
        );
        let schema = tools.get('search_messages').config.inputSchema;
        let search = args => tools.get('search_messages').handler(schema.parse(args));

        // The REST route matches on a true value and ignores anything else, so a false value
        // here would look like a negative filter and hand back the whole mailbox instead
        for (let flag of ['has_attachments', 'flagged', 'searchable']) {
            expect(schema.safeParse({ [flag]: true }).success, flag).to.equal(true);
            expect(schema.safeParse({ [flag]: false }).success, flag).to.equal(false);
        }

        // read state is the one filter with a form for each side, so it stays a real boolean
        // and false means read rather than unfiltered
        await search({ unseen: true });
        expect(queries.pop()).to.include({ unseen: true, seen: undefined });
        await search({ unseen: false });
        expect(queries.pop()).to.include({ unseen: undefined, seen: true });
        await search({ query: 'invoice' });
        expect(queries.pop()).to.include({ unseen: undefined, seen: undefined });
    });

    it('accepts ISO dates with offsets and rejects timezone-less date inputs', () => {
        let { tools } = register(createReader({ role: 'mcp:write_partial' }));
        let searchSchema = tools.get('search_messages').config.inputSchema;
        expect(searchSchema.safeParse({ after: '2026-11-09T09:00:00Z' }).success).to.equal(true);
        expect(searchSchema.safeParse({ before: '2026-11-09T09:00:00+02:00' }).success).to.equal(true);
        expect(searchSchema.safeParse({ after: '2026-11-09T09:00:00' }).success).to.equal(false);
        let autoreplySchema = tools.get('set_autoreply').config.inputSchema;
        expect(autoreplySchema.safeParse({ start: '2026-11-09T09:00:00Z' }).success).to.equal(true);
        expect(autoreplySchema.safeParse({ end: '2026-11-09T09:00:00+02:00' }).success).to.equal(true);
        expect(autoreplySchema.safeParse({ start: 'not-a-date' }).success).to.equal(false);
    });

    it('accepts and forwards a label filter without changing its whitespace', async () => {
        let queries = [];
        let { tools } = register(
            createReader({
                async searchMessages(query) {
                    queries.push(query);
                    return { total: 0, nextCursor: null, messages: [] };
                }
            })
        );
        let schema = tools.get('search_messages').config.inputSchema;
        let search = args => tools.get('search_messages').handler(schema.parse(args));

        expect(schema.safeParse({ label: ' Work ' }).success).to.equal(true);
        expect(schema.safeParse({ label: '' }).success).to.equal(false);
        expect(schema.safeParse({ label: 'x'.repeat(257) }).success).to.equal(false);
        await search({ label: ' Work ' });
        expect(queries[0].label).to.equal(' Work ');
    });

    it('spends the rate limit budget before doing any work', async () => {
        let calls = 0;
        let { tools } = register(createReader(), {
            async checkLimit() {
                calls++;
                let err = new Error('Too many MCP tool calls, retry later');
                err.code = 'RateLimitedError';
                throw err;
            }
        });

        let result = await tools.get('get_account').handler({});

        expect(calls).to.equal(1);
        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.include('RateLimitedError');
    });

    it('reports an unexpected failure without leaking its detail', async () => {
        let { tools } = register(
            createReader({
                async getAccount() {
                    throw new Error('mongodb://user:password@primary/db timed out');
                }
            })
        );

        let result = await tools.get('get_account').handler({});

        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.equal('InternalError: Unable to complete mail operation');
        expect(result.content[0].text).to.not.include('password');
    });

    it('reports when send_draft is called for a non-draft message', async () => {
        const { tools } = register(
            createReader({
                role: 'mcp:send',
                async post() {
                    throw Object.assign(new Error('This message is not a draft'), { code: 'MessageNotDraft' });
                }
            })
        );

        const tool = tools.get('send_draft');
        const result = await tool.handler(tool.config.inputSchema.parse({ mailbox: 'INBOX', message: 1 }));

        expect(result).to.deep.equal({
            content: [{ type: 'text', text: 'MessageNotDraft: This message is not a draft' }],
            isError: true
        });
    });

    it('returns expected creation errors with a bounded message', async () => {
        let err = new Error('x'.repeat(1000));
        err.code = 'ALREADYEXISTS';
        let { tools } = register(
            createReader({
                role: 'mcp:write_partial',
                async createMailbox() {
                    throw err;
                }
            })
        );

        let tool = tools.get('create_mailbox');
        let result = await tool.handler(tool.config.inputSchema.parse({ path: 'Projects' }));
        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.have.length(512);
        expect(result.content[0].text).to.include('ALREADYEXISTS:');
    });

    it('windows a body and says when there is more to read', () => {
        expect(sliceBody('abcdef', 0, 3)).to.deep.equal({ available: true, content: 'abc', offset: 0, totalLength: 6, returnedLength: 3, hasMore: true });
        expect(sliceBody('abcdef', 3, 3)).to.include({ content: 'def', offset: 3, hasMore: false });
        // an offset past the end is clamped rather than throwing
        expect(sliceBody('abcdef', 99, 3)).to.include({ content: '', offset: 6, hasMore: false });
        expect(sliceBody(undefined, 0, 3)).to.include({ available: false, content: '', hasMore: false });
    });

    it('sanitizes html bodies and returns only the requested parts', () => {
        let message = { text: 'plain', html: ['<p>rich</p><script>steal()</script>'] };

        expect(messageBody(message, 'text', 0, 100))
            .to.have.property('text')
            .that.includes({ content: 'plain' });
        expect(messageBody(message, 'text', 0, 100)).to.not.have.property('html');

        let html = messageBody(message, 'html', 0, 100).html;
        expect(html.content).to.include('rich');
        expect(html.content).to.not.include('steal');

        expect(messageBody(message, 'both', 0, 100)).to.have.all.keys('text', 'html');
    });

    it('caps a body window at the hard ceiling', async () => {
        let long = 'x'.repeat(consts.MCP_MAX_BODY_CHARS + 500);
        let { tools } = register(
            createReader({
                async getMessage() {
                    return { id: 1, mailbox: MAILBOX_ID, thread: 'th', from: null, to: [], cc: [], bcc: [], subject: 's', attachments: [], text: long };
                }
            }),
            { maxBodyChars: 10 * consts.MCP_MAX_BODY_CHARS }
        );

        let result = await tools.get('get_message').handler({ mailbox: 'INBOX', uid: 1, body_format: 'text' });

        expect(result.structuredContent.body.text.returnedLength).to.equal(consts.MCP_MAX_BODY_CHARS);
        expect(result.structuredContent.body.text.hasMore).to.equal(true);
    });

    it('reads the rest of a long body through get_message_text', async () => {
        let long = 'abcdefghij'.repeat(10);
        let { tools } = register(
            createReader({
                async getMessage() {
                    return { id: 1, mailbox: MAILBOX_ID, thread: 'th', from: null, to: [], cc: [], bcc: [], subject: 's', attachments: [], text: long };
                }
            })
        );

        let result = await tools.get('get_message_text').handler({ mailbox: 'INBOX', uid: 1, body_format: 'text', offset: 90, length: 10 });

        expect(result.structuredContent.body.text.content).to.equal(long.slice(90, 100));
        expect(result.structuredContent.body.text.hasMore).to.equal(false);
    });
});
