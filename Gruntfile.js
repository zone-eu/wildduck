'use strict';

process.env.NODE_ENV = 'test';

const http = require('http');

module.exports = function (grunt) {
    const mocha = 'npx mocha --reporter spec --color --exit';
    const mochaOutput = {
        stdout: true,
        stderr: true
    };
    // a second server with ACL disabled, the default configuration of existing deployments. It answers
    // on ports of its own, so waiting for it can never reach the main test server
    const aclOffApiPort = 18080;
    const aclOffEnv = {
        ...process.env,
        APPCONF_imap_acl_enabled: 'false',
        APPCONF_api_port: String(aclOffApiPort),
        APPCONF_imap_port: '19993'
    };
    // imap-core tests that need no MongoDB, Redis or running server
    const imapUnitTests = [
        'imap-core/test/attachment-codec-test.js',
        'imap-core/test/compress-race-condition-test.js',
        'imap-core/test/body-structure-test.js',
        'imap-core/test/create-envelope-test.js',
        'imap-core/test/get-contents-test.js',
        'imap-core/test/get-query-response-test.js',
        'imap-core/test/imap-command-test.js',
        'imap-core/test/imap-compile-stream-test.js',
        'imap-core/test/imap-connection-test.js',
        'imap-core/test/imap-compiler-test.js',
        'imap-core/test/imap-id-command-test.js',
        'imap-core/test/imap-indexer-test.js',
        'imap-core/test/indexer-attachments-test.js',
        'imap-core/test/indexer-corpus-test.js',
        'imap-core/test/indexer-fidelity-test.js',
        'imap-core/test/indexer-fuzz-test.js',
        'imap-core/test/indexer-legacy-test.js',
        'imap-core/test/indexer-legacy-differential-test.js',
        'imap-core/test/indexer-maildata-test.js',
        'imap-core/test/indexer-ranges-test.js',
        'imap-core/test/imap-literal-limit-test.js',
        'imap-core/test/imap-line-limit-test.js',
        'imap-core/test/imap-parser-test.js',
        'imap-core/test/imap-stream-test.js',
        'imap-core/test/list-pattern-test.js',
        'imap-core/test/onconnect-test.js',
        'imap-core/test/parse-date-test.js',
        'imap-core/test/parse-mime-tree-test.js',
        'imap-core/test/parse-mime-tree-v2-test.js',
        'imap-core/test/proxy-socket-error-test.js',
        'imap-core/test/search-test.js',
        'imap-core/test/tools-test.js',
        'imap-core/test/unfold-header-test.js',
        'imap-core/test/xapplepushservice-command-test.js',
        'imap-core/test/socket-timeout-test.js'
    ];
    const unitTests = [
        'test/apn-client-test.js',
        'test/api-download-test.js',
        'test/autoreply-interval-test.js',
        'test/imap-notifier-apn-test.js',
        'test/xapplepushservice-validation-test.js',
        'test/acl-rights-test.js',
        'test/certs-test.js',
        'test/checkrangequery-test.js',
        'test/create-decipher-test.js',
        'test/filtering-tools-test.js',
        'test/hibp-tools-test.js',
        'test/label-delete-task-test.js',
        'test/list-headers-test.js',
        'test/maildropper-test.js',
        'test/message-handler-text-test.js',
        'test/message-handler-update-test.js',
        'test/message-search-label-test.js',
        'test/message-search-timeout-test.js',
        'test/mcp-api-client-test.js',
        'test/mcp-cli-test.js',
        'test/mcp-html-test.js',
        'test/mcp-test.js',
        'test/mcp-token-handler-test.js',
        'test/mcp-tools-test.js',
        'test/metrics-config-test.js',
        'test/on-append-test.js',
        'test/prometheus-test.js',
        'test/role-delegation-test.js',
        'test/roles-test.js',
        'test/tools-test.js',
        'test/submit-user-limits-test.js',
        'test/user-handler-auth-test.js',
        'test/user-handler-load-test.js'
    ];

    // Project configuration.
    grunt.initConfig({
        eslint: {
            all: ['*.js', 'lib/**/*.js', 'imap-core/**/*.js', 'test/**/*.js', 'examples/**/*.js', 'bin/*']
        },

        shell: {
            server: {
                command: 'node server.js',
                options: {
                    async: true
                }
            },
            'server-acl-off': {
                command: 'node server.js',
                options: {
                    async: true,
                    execOptions: { env: aclOffEnv }
                }
            },
            'mocha-imap': {
                command: `${mocha} "imap-core/test/**/*-test.js"`,
                options: mochaOutput
            },
            'mocha-imap-unit': {
                command: `${mocha} ${imapUnitTests.join(' ')}`,
                options: mochaOutput
            },
            'mocha-pop3': {
                command: `${mocha} "test/pop3-*-test.js"`,
                options: mochaOutput
            },
            'mocha-unit': {
                command: `${mocha} ${unitTests.join(' ')}`,
                options: mochaOutput
            },
            'mocha-api': {
                // the POP3, unit and ACL-off files match the glob too, they run in their own targets
                command: `${mocha} ${['test/pop3-*-test.js', 'test/acl-disabled-test.js', ...unitTests].map(file => `--ignore "${file}"`).join(' ')} "test/**/*-test.js"`,
                options: mochaOutput
            },
            'mocha-acl-off': {
                command: `${mocha} test/acl-disabled-test.js`,
                options: { ...mochaOutput, execOptions: { env: aclOffEnv } }
            },
            options: {
                stdout: data => console.log(data.toString().trim()),
                stderr: data => console.log(data.toString().trim()),
                failOnError: true
            }
        }
    });

    // Load the plugin(s)
    grunt.loadNpmTasks('grunt-eslint');
    grunt.loadNpmTasks('grunt-shell-spawn');

    // waits until the test server answers /health, instead of a fixed delay
    grunt.registerTask('wait:server', 'Wait for the API server', function (port) {
        const done = this.async(); // eslint-disable-line no-invalid-this
        const config = require('@zone-eu/wild-config'); // eslint-disable-line global-require
        const deadline = Date.now() + 60 * 1000;

        let check;

        const retry = ready => {
            if (ready) {
                grunt.log.ok('API server is up');
                return done();
            }
            if (Date.now() > deadline) {
                grunt.log.error('API server did not come up in 60 seconds');
                return done(false);
            }
            setTimeout(check, 250);
        };

        check = () => {
            const req = http.get({ host: '127.0.0.1', port: Number(port) || config.api.port, path: '/health', timeout: 2000 }, res => {
                let body = '';
                res.on('data', chunk => (body += chunk));
                res.on('end', () => {
                    let ready = false;
                    try {
                        // another service may hold the port, only WildDuck answers this way
                        ready = res.statusCode === 200 && JSON.parse(body).success === true;
                    } catch {
                        // not ready
                    }
                    retry(ready);
                });
            });
            req.on('timeout', () => req.destroy());
            req.on('error', () => retry(false));
        };

        check();
    });

    // Tasks
    // mocha-imap globs every imap-core test, so the in-process ones must not be listed again here
    const mochaTests = ['shell:mocha-imap', 'shell:mocha-pop3', 'shell:mocha-unit', 'shell:mocha-api'];
    const aclOffTests = ['shell:server-acl-off', `wait:server:${aclOffApiPort}`, 'shell:mocha-acl-off', 'shell:server-acl-off:kill'];
    grunt.registerTask('default', ['eslint', 'shell:server', 'wait:server', ...mochaTests, 'shell:server:kill', ...aclOffTests]);
    grunt.registerTask('testonly', ['shell:server', 'wait:server', ...mochaTests, 'shell:server:kill', ...aclOffTests]);
    // proto: run all protocol-level tests (IMAP unit + POP3 + unit) without requiring MongoDB/Redis
    grunt.registerTask('proto', ['shell:mocha-imap-unit', 'shell:mocha-pop3', 'shell:mocha-unit']);
};
