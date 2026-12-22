'use strict';

module.exports = {
    // bumped to 2.0 with the versioned MIME tree (parse-mime-tree.js TREE_VERSION 2). Informational,
    // the walker keys off `mimeTree.v`
    SCHEMA_VERSION: '2.0',

    // header names that are copied into the indexed `headers` array of a message. SEARCH HEADER
    // falls back to a scan of the parsed MIME header for anything else
    INDEXED_HEADERS: ['to', 'cc', 'bcc', 'subject', 'from', 'sender', 'reply-to', 'message-id', 'thread-index', 'list-id', 'delivered-to'],

    // how many modifications to cache before writing
    BULK_BATCH_SIZE: 150,

    // how often to clear expired messages
    GC_INTERVAL: 15 * 60 * 1000,

    // artificial delay between deleting next expired message in ms
    // set to 0 to disable
    GC_DELAY_DELETE: 0,

    // default
    MAX_STORAGE: 1 * (1024 * 1024 * 1024),
    MAX_RECIPIENTS: 2000,
    MAX_FORWARDS: 2000,

    MAX_RCPT_TO: 400,

    JUNK_RETENTION: 30 * 24 * 3600 * 1000,

    // how long to keep messages of deleted users before deleting
    DELETED_USER_MESSAGE_RETENTION: 14 * 24 * 3600 * 1000,

    MAILBOX_COUNTER_TTL: 24 * 3600,
    LABEL_COUNTER_TTL: 24 * 3600,

    // how much plaintext to store in a full text indexed field
    MAX_PLAINTEXT_INDEXED: 1 * 1024,

    // how much plaintext to store before truncating
    MAX_PLAINTEXT_CONTENT: 100 * 1024,

    // how much HTML content to store before truncating. not indexed
    MAX_HTML_CONTENT: 640 * 1024,

    MAX_AUTOREPLY_INTERVAL: 4 * 3600 * 1000,

    MAX_AUTOREPLIES: 2000,

    DEFAULT_HASH_ALGO: 'pbkdf2', //either 'pbkdf2' or 'bcrypt'

    BCRYPT_ROUNDS: 11, // bcrypt.js benchmark async in a VPS: 261.192ms, do not want to take it too long
    PDKDF2_ITERATIONS: 100000,
    PDKDF2_SALT_SIZE: 16,
    PDKDF2_DIGEST: 'sha256', // 'sha512' or 'sha256'

    // how many authentication failures per user to allow before blocking until the end of the auth window
    USER_AUTH_FAILURES: 12,
    // authentication window in seconds, starts counting from first invalid authentication
    USER_AUTH_WINDOW: 120,

    // how many authentication failures per ip to allow before blocking until the end of the auth window
    //IP_AUTH_FAILURES: 10,
    IP_AUTH_FAILURES: 0, // disable IP rate limiting for now as too many false positives occurred while scanners use unique IPs
    // authentication window in seconds, starts counting from first invalid authentication
    IP_AUTH_WINDOW: 300,

    // how many TOTP failures per user to allow before blocking until the end of the auth window
    TOTP_FAILURES: 6,
    // TOTP authentication window in seconds, starts counting from first invalid authentication
    TOTP_WINDOW: 180,
    TOTP_NONCE_TTL: 10 * 60,

    // Scopes an application password can be issued for. These are the protocol scopes and
    // nothing else: an application password is never a credential for the MCP service, which
    // accepts only dedicated wdmcp_ tokens.
    SCOPES: ['imap', 'pop3', 'smtp'],

    // Everything `disabledScopes` may turn off for one user. A superset of SCOPES, because a
    // scope can be switched off for an account without an application password ever carrying
    // it. Kept apart from SCOPES so adding a service here cannot change what an application
    // password means: the ASP API reports SCOPES for a wildcard password and collapses a
    // full set to one, and both read the list length.
    AUTH_SCOPES: ['imap', 'pop3', 'smtp', 'mcp'],

    // How many failed MCP authentications per address to allow before refusing that address
    // until the window closes. Only failures count, so a working client never approaches it.
    // Malformed credentials are rejected by the token checksum before reaching the database,
    // so this bounds guessing at well-formed values rather than random spraying.
    MCP_AUTH_FAILURES: 30,
    // MCP authentication window in seconds, starts counting from the first failure
    MCP_AUTH_WINDOW: 120,

    // How many MCP tool calls a single token may make per window. An agent working through a
    // mailbox stays well under this; an agent stuck in a retry loop does not.
    MCP_TOOL_CALLS: 600,
    // MCP tool call window in seconds
    MCP_TOOL_WINDOW: 60,

    // Every tool the MCP service exposes. Read by the tool registry and by the metrics label
    // allowlist, so a tool cannot be added in one place and silently recorded as "other" in the
    // other.
    MCP_TOOLS: [
        'get_account',
        'list_mailboxes',
        'list_labels',
        'list_messages',
        'search_messages',
        'get_message',
        'get_message_text',
        'list_filters',
        'get_autoreply',
        'create_filter',
        'create_mailbox',
        'set_autoreply',
        'get_mailbox',
        'get_filter',
        'get_label',
        'get_label_counters',
        'get_flag_counters',
        'get_flagged_counter',
        'list_addresses',
        'get_address',
        'list_address_register',
        'get_message_source',
        'download_attachment',
        'update_mailbox',
        'delete_mailbox',
        'update_filter',
        'delete_filter',
        'create_label',
        'rename_label',
        'delete_label',
        'delete_autoreply',
        'create_address',
        'update_address',
        'delete_address',
        'update_address_register_entry',
        'update_message',
        'update_messages',
        'apply_message_search',
        'delete_message',
        'empty_mailbox',
        'upload_message',
        'create_draft',
        'cancel_outbound_message',
        'send_draft',
        'forward_message',
        'update_outbound_message'
    ],

    // How many persistent MCP personal tokens one user may hold. Interactive MCP login
    // sessions use Redis and the API-token idle/max lifetime instead. Every personal token is
    // a live read credential for the whole mailbox, so an unbounded set is both a growing
    // attack surface and a revocation list nobody can read.
    MAX_MCP_TOKEN_COUNT: 50,

    // Hard ceiling on MCP list and search page size, whatever the configuration asks for
    MCP_MAX_RESULTS: 50,
    // Hard ceiling on characters of message body returned by a single MCP tool call
    MCP_MAX_BODY_CHARS: 50 * 1000,
    // Maximum decoded attachment or raw-message bytes returned per MCP call.
    MCP_MAX_DOWNLOAD_BYTES: 64 * 1024,

    // Refuse to process messages larger than 64 MB. Allowing larger messages might cause jumbo chunks in MongoDB
    MAX_ALLOWED_MESSAGE_SIZE: 64 * 1024 * 1024,

    // Refuse to process attachments larger than 64 MB
    MAX_ALLOWED_ATTACHMENT_SIZE: 25 * 1024 * 1024,

    // how long to keep deleted messages around before purgeing
    ARCHIVE_TIME: 25 * 24 * 3600 * 1000,

    // merge similar authlog events into 6 hour buckets instead of storing each separately
    // this is mostly needed for IMAP clients that make crazy amount of connections and thus logins
    AUTHLOG_BUCKET: 6 * 3600 * 1000,
    AUTHLOG_TIME: 30 * 24 * 3600 * 1000,

    // start processing tasks 5 minutes after startup
    TASK_STARTUP_INTERVAL: 1 * 60 * 1000,

    // if no tasks were found, wait 2 seconds
    TASK_IDLE_INTERVAL: 2 * 1000,

    TASK_LOCK_INTERVAL: 1 * 3600 * 1000,

    // unlock pending tasks in every 5 minutes
    TASK_RELEASE_DELAYED_INTERVAL: 5 * 60 * 1000,

    // renewal interval, must be lower than TASK_LOCK_INTERVAL
    TASK_UPDATE_INTERVAL: 10 * 60 * 1000,

    TEMP_PASS_WINDOW: 24 * 3600 * 1000,

    // mongdb query TTL limits
    DB_MAX_TIME_USERS: 3 * 1000,
    DB_MAX_TIME_MAILBOXES: 3 * 1000,
    DB_MAX_TIME_MESSAGES: 2 * 60 * 1000,
    DB_MAX_TIME_MESSAGES_SEARCH: 3 * 1000, // 3 seconds for user search

    // what is the max username part after wildcard
    MAX_ALLOWED_WILDCARD_LENGTH: 32,

    // access token default ttl in seconds (token ttl time is extended every time token is used by this value)
    ACCESS_TOKEN_DEFAULT_TTL: 14 * 24 * 3600,
    // access token can be extended until max lifetime value is reached in seconds
    ACCESS_TOKEN_MAX_LIFETIME: 180 * 24 * 3600,

    TOTP_WINDOW_SIZE: 6,

    // how often to send processing updates for long running commands
    LONG_COMMAND_NOTIFY_TTL: 1 * 60 * 1000,

    // when paging through a large list, how many entries to request per page
    CURSOR_MAX_PAGE_SIZE: 2500,

    // challenge timeout in seconds
    WEBAUTHN_CHALLENGE_TTL: 1 * 60 * 60,

    // Default maximum application password limit
    // Outlook limits to 40
    // https://support.microsoft.com/en-gb/account-billing/manage-app-passwords-for-two-step-verification-d6dc8c6d-4bf7-4851-ad95-6d07799387e9
    MAX_ASP_COUNT: 50,

    // default max IMAP download size
    MAX_IMAP_DOWNLOAD: 10 * 1024 * 1024 * 1024,

    // default API attachment download allowance in bytes per 24 hours (0 disables the allowance)
    MAX_API_DOWNLOAD: 0,

    // default max POP3 download size
    MAX_POP3_DOWNLOAD: 10 * 1024 * 1024 * 1024,

    // default max IMAP upload size
    MAX_IMAP_UPLOAD: 10 * 1024 * 1024 * 1024,

    // maximum number of filters per account
    MAX_FILTERS: 400,

    MAX_LABELS: 5000,
    MAX_LABEL_LENGTH: 256,

    // Default for the `sender.maxQueueTime` config value. How long a message is allowed to stay in the
    // outbound queue before the MTA drops it. Must not be larger than the `maxQueueTime` value of the MTA
    // (ZoneMTA defaults to 30 days), as the MTA expires queue entries by insertion time and does so
    // without generating a bounce
    MAX_QUEUE_TIME: 30 * 24 * 3600 * 1000,

    // maximum amount of mailboxes per user
    MAX_MAILBOXES: 1500,

    // Max length of a mailbox subpath element
    MAX_MAILBOX_NAME_LENGTH: 512,

    // Number of mailbox subpaths in a single mailbox path
    MAX_SUB_MAILBOXES: 128,

    // S/MIME encryption defaults - AES-CBC + PKCS#1 v1.5 for maximum client compatibility.
    // Both are legacy and potentially vulnerable.
    // Prefer AES-GCM + OAEP for modern deployments with capable clients.
    SMIME_DEFAULT_CIPHER: 'AES-CBC',
    SMIME_DEFAULT_RSA_KEY_TRANSPORT: 'PKCS#1 v1.5',

    // System IMAP flags and internal pseudo-flags that are not custom labels
    SYSTEM_FLAGS: new Set(['\\Answered', '\\Flagged', '\\Draft', '\\Deleted', '\\Seen', '$Forwarded'])
};
