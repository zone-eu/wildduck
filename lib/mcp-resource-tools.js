'use strict';

const { z } = require('zod');
const consts = require('./consts');

const idRef = z
    .string()
    .regex(/^[0-9a-fA-F]{24}$/)
    .transform(value => value.toLowerCase());
const filterText = description => z.string().trim().min(1).max(255).optional().describe(description);

// Shared by create_filter and update_filter. Forwarding targets are left out on purpose: MCP may not set them.
const filterQuery = z.strictObject({
    from: filterText('Case insensitive partial match for the From header.'),
    to: filterText('Case insensitive partial match for the To and Cc headers.'),
    subject: filterText('Case insensitive partial match for the Subject header.'),
    listId: filterText('Case insensitive partial match for the List-ID header.'),
    text: filterText('Full text query. Spaces and commas mean AND. OR and AND are boolean operators. Quoted text matches exactly.'),
    ha: z.boolean().optional().describe('True requires an attachment, false requires no attachments. Omit to allow either.'),
    size: z.number().optional().describe('Message size threshold in bytes. Positive means larger. Negative means smaller than its absolute value.')
});
const filterAction = z.strictObject({
    seen: z.boolean().nullable().optional().describe('Mark matching messages as Seen. Null clears this action.'),
    flag: z.boolean().nullable().optional().describe('Mark matching messages as Flagged. Null clears this action.'),
    delete: z.boolean().nullable().optional().describe('Discard matching messages instead of storing them. Null clears this action.'),
    spam: z.boolean().nullable().optional().describe('Store matching messages in Junk. Null clears this action.'),
    mailbox: idRef.optional().describe('Store matching messages in this existing mailbox ID.'),
    labels: z.array(idRef).max(100).optional().describe('Apply these existing label IDs to matching messages.')
});

/** Register bounded account resource tools backed by the authenticated REST reader. */
function registerResourceTools({ tool, run, reader, ACTION, mailboxRef, maxResults, defaultResults }) {
    const id = idRef;
    const text = (limit = 255) => z.string().trim().min(1).max(limit);
    const labelName = z.string().min(1).max(consts.MAX_LABEL_LENGTH);

    const metadata = z.record(z.string(), z.union([z.string().max(4096), z.number(), z.boolean(), z.null()])).refine(value => Object.keys(value).length <= 50);

    const result = z.object({ success: z.boolean().optional() }).passthrough();
    const path = value => encodeURIComponent(value);

    // McpReader prefixes every path with the authenticated user's ID.
    const own = suffix => `/${suffix}`;
    const invoke = (name, fn) => async args => run(name, () => fn(args));

    const register = (name, action, description, input, handler, annotations) =>
        tool(
            name,
            action,
            {
                description,
                inputSchema: z.strictObject(input),
                outputSchema: result,
                ...(annotations ? { annotations } : {})
            },
            handler
        );

    // updates and deletions alike: repeating one leaves the same state
    const idempotent = {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
    };

    const mailboxInput = { mailbox: mailboxRef };

    register(
        'get_mailbox',
        ACTION.READ,
        'Get one mailbox by exact path or mailbox ID.',
        mailboxInput,
        invoke('get_mailbox', ({ mailbox }) => reader.resolveMailbox(mailbox))
    );
    register(
        'update_mailbox',
        ACTION.WRITE,
        'Update mailbox settings. Only supplied fields are changed.',
        {
            mailbox: mailboxRef,
            path: text(1024).optional(),
            retention: z.number().int().nonnegative().optional(),
            subscribed: z.boolean().optional(),
            encryptMessages: z.boolean().optional(),
            hidden: z.boolean().optional()
        },
        invoke('update_mailbox', async ({ mailbox, ...body }) => {
            const mailboxId = await reader.mailboxId(mailbox);
            return reader.put(own(`mailboxes/${path(mailboxId)}`), body);
        }),
        idempotent
    );
    register(
        'delete_mailbox',
        ACTION.DESTRUCTIVE,
        'Delete a mailbox by exact path or mailbox ID.',
        mailboxInput,
        invoke('delete_mailbox', async ({ mailbox }) => {
            const mailboxId = await reader.mailboxId(mailbox);
            return reader.delete(own(`mailboxes/${path(mailboxId)}`), {});
        }),
        idempotent
    );

    const filterId = { filter: id };

    register(
        'get_filter',
        ACTION.READ,
        'Get one incoming mail filter.',
        filterId,
        invoke('get_filter', ({ filter }) => reader.get(own(`filters/${filter}`), {}))
    );

    register(
        'update_filter',
        ACTION.WRITE,
        'Update supplied fields on an incoming mail filter.',
        {
            filter: id,
            name: text().optional(),
            query: filterQuery.optional(),
            action: filterAction.optional(),
            disabled: z.boolean().optional()
        },
        invoke('update_filter', ({ filter, ...body }) => reader.put(own(`filters/${filter}`), body)),
        idempotent
    );
    register(
        'delete_filter',
        ACTION.DESTRUCTIVE,
        'Delete an incoming mail filter.',
        filterId,
        invoke('delete_filter', ({ filter }) => reader.delete(own(`filters/${filter}`), {})),
        idempotent
    );

    const labelId = { label: id };

    register(
        'get_label',
        ACTION.READ,
        'Get one persistent label.',
        labelId,
        invoke('get_label', ({ label }) => reader.get(own(`labels/${label}`), {}))
    );

    register(
        'create_label',
        ACTION.WRITE,
        'Create or retrieve a persistent label.',
        { name: labelName, metaData: metadata.optional() },
        invoke('create_label', ({ name, metaData }) =>
            reader.post(own('labels'), {
                name,
                ...(metaData === undefined ? {} : { metaData })
            })
        )
    );

    register(
        'rename_label',
        ACTION.WRITE,
        'Update a persistent label while preserving its ID.',
        { label: id, name: labelName.optional(), metaData: metadata.optional() },
        invoke('rename_label', ({ label, ...body }) => reader.put(own(`labels/${label}`), body)),
        idempotent
    );

    register(
        'delete_label',
        ACTION.DESTRUCTIVE,
        'Schedule deletion of a persistent label and its assignments.',
        labelId,
        invoke('delete_label', ({ label }) => reader.delete(own(`labels/${label}`), {})),
        idempotent
    );

    register(
        'get_label_counters',
        ACTION.READ,
        'Get message counters for one label name.',
        { label: labelName.refine(value => value !== '.' && value !== '..'), searchable: z.boolean().default(true) },
        invoke('get_label_counters', ({ label, searchable }) => reader.get(own(`label-counters/${path(label)}`), { searchable }))
    );

    const flagInput = {
        flag: z.enum(['seen', 'answered', 'flagged', 'deleted', 'draft', 'unread']),
        searchable: z.boolean().default(true)
    };
    register(
        'get_flag_counters',
        ACTION.READ,
        'Get message counters for one supported system flag.',
        flagInput,
        invoke('get_flag_counters', ({ flag, searchable }) => reader.get(own(`flag-counters/${flag}`), { searchable }))
    );

    register(
        'get_flagged_counter',
        ACTION.READ,
        'Get the compatibility flagged message counter.',
        { searchable: z.boolean().default(true) },
        invoke('get_flagged_counter', ({ searchable }) => reader.get(own('flagged-counter'), { searchable }))
    );

    register(
        'delete_autoreply',
        ACTION.DESTRUCTIVE,
        'Delete the authenticated account vacation autoreply.',
        {},
        invoke('delete_autoreply', () => reader.delete(own('autoreply'), {})),
        idempotent
    );

    const addressRegisterLimit = Math.min(maxResults, 100);

    register(
        'list_addresses',
        ACTION.READ,
        'List addresses registered for the authenticated account.',
        {},
        invoke('list_addresses', () => reader.get(own('addresses'), {}))
    );
    const address = z.string().trim().min(3).max(320);

    register(
        'get_address',
        ACTION.READ,
        'Get one address by ID.',
        { address: id },
        invoke('get_address', ({ address: value }) => reader.get(own(`addresses/${value}`), {}))
    );

    register(
        'create_address',
        ACTION.WRITE,
        'Create an address for the authenticated account.',
        {
            address,
            name: text(255).optional(),
            main: z.boolean().optional(),
            allowWildcard: z.boolean().optional(),
            tags: z.array(text(128)).max(50).optional(),
            metaData: metadata.optional()
        },
        invoke('create_address', body => reader.post(own('addresses'), body))
    );

    register(
        'update_address',
        ACTION.WRITE,
        'Update supplied fields on an address by ID.',
        {
            id,
            address: address.optional(),
            name: text(255).optional(),
            main: z.boolean().optional(),
            tags: z.array(text(128)).max(50).optional(),
            metaData: metadata.optional()
        },
        invoke('update_address', ({ id: addressId, ...body }) => reader.put(own(`addresses/${addressId}`), body)),
        idempotent
    );

    register(
        'delete_address',
        ACTION.DESTRUCTIVE,
        'Delete an address by ID.',
        { address: id },
        invoke('delete_address', ({ address: value }) => reader.delete(own(`addresses/${value}`), {})),
        idempotent
    );

    register(
        'list_address_register',
        ACTION.READ,
        'Search address register entries for the authenticated account.',
        {
            query: z.string().trim().max(255),
            limit: z.number().int().min(1).max(addressRegisterLimit).default(Math.min(defaultResults, addressRegisterLimit))
        },
        invoke('list_address_register', args => reader.get(own('addressregister'), args))
    );

    register(
        'update_address_register_entry',
        ACTION.WRITE,
        'Update an address register entry by ID.',
        { id, name: text(255).optional(), disabled: z.boolean() },
        invoke('update_address_register_entry', ({ id: entryId, ...body }) => reader.put(own(`addressregister/${entryId}`), body)),
        idempotent
    );
}

module.exports = { registerResourceTools, filterQuery, filterAction };
