/* eslint no-unused-expressions: 0, prefer-arrow-callback: 0, no-console: 0 */
/* global after */

'use strict';

let config = require('@zone-eu/wild-config');
//let testServer = require('./test-server.js');
let testClient = require('./test-client.js');
let supertest = require('supertest');
let exec = require('child_process').exec;
const { execFile } = require('child_process');

let chai = require('chai');
let chunks = require('./fixtures/chunks');
let expect = chai.expect;
chai.config.includeStack = true;

const { MAX_SUB_MAILBOXES, MAX_MAILBOX_NAME_LENGTH } = require('../../lib/consts.js');

describe('IMAP Protocol integration tests', function () {
    this.timeout(100000); // eslint-disable-line no-invalid-this
    let port = config.imap.port;

    beforeEach(function (done) {
        exec(__dirname + '/prepare.sh ' + config.dbs.dbname + ' ' + config.api.port, { cwd: __dirname }, (err, stdout, stderr) => {
            if (process.env.DEBUG_CONSOLE) {
                console.log(stdout.toString());
                console.log(stderr.toString());
            }
            if (err) {
                return done(err);
            }
            done();
        });
    });

    afterEach(function (done) {
        done();
    });

    after(function (done) {
        // Later suites reuse the running API, so preserve its startup-seeded roles.
        const resetQuery = `
            db.getCollectionNames().forEach(function(name) {
                if (name !== 'roles') {
                    db.getCollection(name).deleteMany({});
                }
            });
        `;
        execFile('mongosh', [config.dbs.dbname, '--eval', resetQuery], err => {
            if (err) {
                return done(err);
            }
            done();
        });
    });

    describe('CAPABILITY', function () {
        it('should list capabilities', function (done) {
            let cmds = ['T1 CAPABILITY', 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    // CAPABILITY should contain IMAP4rev1 (may be preceded by XAPPLEPUSHSERVICE)
                    expect(/^\* CAPABILITY .*(XAPPLEPUSHSERVICE )?IMAP4rev1 /m.test(resp.toString())).to.be.true;
                    expect(/^T1 OK /m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
    });

    describe('LOGIN', function () {
        it('should not trim the password', function (done) {
            // RFC 3501 6.2.3 puts no transformation on the password, and trimming would let a
            // padded wrong password through
            let cmds = ['T1 LOGIN testuser "pass "', 'T2 LOGIN testuser pass', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 NO \[AUTHENTICATIONFAILED\]/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not put the username into the success text', function (done) {
            // RFC 3501 9: text is 1*TEXT-CHAR (%x01-7F) and a leading "[" would be read as a code
            let cmds = ['T1 LOGIN testuser pass', 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 OK Logged in$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        /*
        let stlsServer;
        let stlsPort;
        let txtServer;
        let txtPort;
        */

        beforeEach(function (done) {
            /*
            stlsServer = testServer({
                secure: false,
                logger: false // remove to print IMAP traffic to console
            });

            txtServer = testServer({
                secure: false,
                ignoreSTARTTLS: true,
                logger: false // remove to print IMAP traffic to console
            });

            stlsServer.listen(function() {
                stlsPort = stlsServer.server.address().port;
                txtServer.listen(function() {
                    txtPort = txtServer.server.address().port;
                    done();
                });
            });
            */
            done();
        });

        afterEach(function (done) {
            /*
            stlsServer.close(function() {
                txtServer.close(done);
            });
            */
            done();
        });

        it('should authenticate', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
        /*
        it('should authenticate using STARTTLS', function(done) {
            let cmds = ['T1 STARTTLS', 'T2 LOGIN testuser pass', 'T3 LOGOUT'];

            testClient(
                {
                    port: stlsPort,
                    commands: cmds,
                    secure: false
                },
                function(resp) {
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should fail auth without STARTTLS', function(done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LOGOUT'];

            testClient(
                {
                    port: stlsPort,
                    commands: cmds,
                    secure: false
                },
                function(resp) {
                    expect(/^T1 BAD/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should authenticate without using STARTTLS', function(done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LOGOUT'];

            testClient(
                {
                    port: txtPort,
                    commands: cmds,
                    secure: false
                },
                function(resp) {
                    expect(/^T1 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
*/
        it('should fail authentication', function (done) {
            let cmds = ['T1 LOGIN testuser wrongpass', 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 NO/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should fail authentication for a shared account', function (done) {
            let apiServer = supertest.agent(`http://127.0.0.1:${config.api.port}`);
            apiServer
                .post('/users')
                .send({
                    username: 'sharedaccount',
                    password: false,
                    address: 'sharedaccount@example.com',
                    name: 'Shared Account',
                    shared: true
                })
                .expect(200)
                .then(response => {
                    expect(response.body.success).to.be.true;
                    // even an administratively set password must not allow shared accounts to log in
                    return apiServer.put(`/users/${response.body.id}`).send({ password: 'sharedpass' }).expect(200);
                })
                .then(() => {
                    let cmds = ['T1 LOGIN sharedaccount sharedpass', 'T2 LOGOUT'];
                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T1 NO/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                })
                .catch(done);
        });
    });

    describe('AUTHENTICATE PLAIN', function () {
        it('should authenticate', function (done) {
            let cmds = ['T1 AUTHENTICATE PLAIN', Buffer.from('\x00testuser\x00pass', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should refuse an unsupported mechanism with NO', function (done) {
            // RFC 3501 6.2.2: "If the requested authentication mechanism is not supported, the
            // server SHOULD reject the AUTHENTICATE command by sending a tagged NO response."
            let cmds = ['T1 AUTHENTICATE LOGIN', 'T2 FOOBAR', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 NO \[CANNOT\] Unsupported authentication mechanism$/m.test(resp)).to.be.true;
                    // an unknown command is still a syntax error
                    expect(/^T2 BAD Unknown command: FOOBAR$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not trim the password', function (done) {
            // RFC 4616 2: "The authcid and passwd productions are form-free", SAFE includes SP
            let cmds = ['T1 AUTHENTICATE PLAIN ' + Buffer.from('\x00testuser\x00pass ', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 NO \[AUTHENTICATIONFAILED\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not put the username into the success text', function (done) {
            // RFC 3501 9: text is 1*TEXT-CHAR (%x01-7F) and a leading "[" would be read as a code
            let cmds = ['T1 AUTHENTICATE PLAIN ' + Buffer.from('\x00testuser\x00pass', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 OK Logged in$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should send the continuation request with the mandatory space', function (done) {
            // RFC 3501 9: continue-req = "+" SP (resp-text / base64) CRLF
            let cmds = ['T1 AUTHENTICATE PLAIN', Buffer.from('\x00testuser\x00pass', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.indexOf('\r\n+ \r\n') >= 0).to.be.true;
                    expect(/^T1 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should authenticate using SASL-IR', function (done) {
            let cmds = ['T1 AUTHENTICATE PLAIN ' + Buffer.from('\x00testuser\x00pass', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should fail authentication', function (done) {
            let cmds = ['T1 AUTHENTICATE PLAIN', Buffer.from('\x00testuser\x00wrongpass', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 NO/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should reject client token', function (done) {
            let cmds = ['T1 AUTHENTICATE PLAIN', Buffer.from('\x00testuser\x00pass\x00token', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 BAD/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should authenticate with client token', function (done) {
            let cmds = ['T1 AUTHENTICATE PLAIN-CLIENTTOKEN', Buffer.from('\x00testuser\x00pass\x00token', 'utf-8').toString('base64'), 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T1 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
    });

    describe('NAMESPACE', function () {
        it('should list namespaces', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 NAMESPACE', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    // the second and third entries are the grant based namespaces when ACL support is enabled
                    expect(/^\* NAMESPACE \(\("" "\/"\)\) (\(\("[^"]+\/" "\/"\)\)|NIL) (\(\("[^"]+\/" "\/"\)\)|NIL)$/m.test(resp.toString())).to.be.true;
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
    });

    describe('LIST', function () {
        it('should list delimiter', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" ""', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LIST /gm).length).to.equal(1);
                    expect(resp.indexOf('\r\n* LIST (\\Noselect) "/" "/"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list all mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" "*"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LIST /gm).length).to.equal(6);
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse an invalid UTF-8 sequence in a quoted mailbox name', function (done) {
            // RFC 6855 3: a UTF8=ACCEPT server "MUST reject, with a BAD response, any octet
            // sequences with the high bit set that fail to comply with the formal syntax
            // requirements of UTF-8"
            let utf8Name = Buffer.from('Pröbe', 'utf8').toString('binary');
            let latin1Name = Buffer.from('Pröbe', 'latin1').toString('binary');
            let cmds = ['T1 LOGIN testuser pass', 'T2 ENABLE UTF8=ACCEPT', 'T3 CREATE "' + utf8Name + '"', 'T4 CREATE "' + latin1Name + '"', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString('binary');
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 BAD Invalid UTF-8 sequence/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should accept an unquoted pattern with a wildcard', function (done) {
            // RFC 3501 9: list-mailbox = 1*list-char / string, and list-char includes "%" and "*".
            // Python imaplib does not quote its arguments
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE INBOX/Sub', 'T3 LIST "" INBOX/*', 'T4 LSUB "" INBOX/%', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "INBOX/Sub"\r\n') >= 0).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "INBOX/Sub"\r\n') >= 0).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should keep the mailbox attributes with RETURN (SPECIAL-USE)', function (done) {
            // RFC 5258 3: a return option controls what extra information is returned, it does not
            // suppress the mailbox attributes. RFC 3501 7.2.2 relies on \Noselect being present
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Parent/Child', 'T3 LIST "" "*" RETURN (SPECIAL-USE)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "Parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Parent/Child"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list all mailboxes using XLIST', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 XLIST "" "*"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* XLIST /gm).length).to.equal(6);
                    expect(resp.indexOf('\r\n* XLIST (\\HasNoChildren \\Inbox) "/" "Inbox"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* XLIST (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* XLIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list first level mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" "%"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LIST /gm).length).to.equal(5);
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.false;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list second level mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" "[Gmail]/%"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LIST /gm).length).to.equal(1);
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not crash on LIST patterns containing braces', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" "%{2}"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* LIST /m.test(resp)).to.be.false;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('LSUB', function () {
        it('should list delimiter', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LSUB "" ""', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(1);
                    expect(resp.indexOf('\r\n* LSUB (\\Noselect) "/" "/"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    // the connection must still be alive for the next command
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list all mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LSUB "" "*"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(6);
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list first level mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LSUB "" "%"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    // RFC 3501 6.3.9: the parent of a subscribed child is returned with \Noselect
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(5);
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.false;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list second level mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LSUB "" "[Gmail]/%"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(1);
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should return the unsubscribed parent of a subscribed child for %', function (done) {
            // RFC 3501 6.3.9: "A "%" wildcard to LSUB must return foo, not foo/bar, in the LSUB
            // response, and it MUST be flagged with the \Noselect attribute."
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Parent/Child', 'T3 LSUB "" "%"', 'T4 LSUB "" "*"', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.indexOf('\r\n* LSUB (\\Noselect \\HasChildren) "/" "Parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "Parent/Child"\r\n') >= 0).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not crash on LSUB patterns containing braces', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LSUB "" "%{2}"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* LSUB /m.test(resp)).to.be.false;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('CREATE', function () {
        it('should create a mailbox declared with a trailing hierarchy delimiter', function (done) {
            // RFC 3501 6.3.3: servers that do not require the declaration MUST ignore it,
            // "In any case, the name created is without the trailing hierarchy delimiter."
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE "Foo/"', 'T3 SELECT Foo', 'T4 LIST "" "Foo*"', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK CREATE completed$/m.test(resp)).to.be.true;
                    expect(/^T3 OK \[READ-WRITE\]/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Foo"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should refuse a mailbox name that is only a hierarchy delimiter', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE "/"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should create new mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE testfolder', 'T3 CREATE parent/child', 'T4 CREATE testfolder', 'T5 LIST "" "*"', 'T6 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 NO \[ALREADYEXISTS\] Mailbox already exists\r$/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "parent/child"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should default HIGHESTMODSEQ to 1 for a new mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE modseqtest', 'T3 SELECT modseqtest', 'T4 STATUS modseqtest (HIGHESTMODSEQ)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(/^\* OK \[HIGHESTMODSEQ 1\]/m.test(resp)).to.be.true;
                    expect(/^T3 OK \[READ-WRITE\]/m.test(resp)).to.be.true;
                    expect(/^\* STATUS modseqtest \(HIGHESTMODSEQ 1\)$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it(`cannot create a mailbox with subpath length bigger than ${MAX_MAILBOX_NAME_LENGTH} chars`, function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                `T2 CREATE parent/child/${'a'.repeat(MAX_MAILBOX_NAME_LENGTH + 1)}`,
                'T3 CREATE parent/child',
                'T4 CREATE testfolder',
                'T5 LIST "" "*"',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "parent/child"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it(`cannot create a mailbox with more than ${MAX_SUB_MAILBOXES} subpaths`, function (done) {
            let cmds = ['T1 LOGIN testuser pass', `T2 CREATE tobechanged`, 'T3 CREATE parent/child', 'T4 CREATE testfolder', 'T5 LIST "" "*"', 'T6 LOGOUT'];

            let path = '';

            for (let i = 0; i < MAX_SUB_MAILBOXES + 1; i++) {
                path += `subpath${i}/`;
            }
            path = path.substring(0, path.length - 1);

            cmds[1] = `T2 CREATE ${path}`;

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "parent/child"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });
    });

    describe('RENAME', function () {
        it('should rename existing mailbox', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE testfolder',
                'T3 RENAME testfolder parent/child',
                'T4 RENAME testfolder other',
                'T5 LIST "" "*"',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    expect(resp.indexOf('\r\n* LIST (\\Noselect \\HasChildren) "/" "parent"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "parent/child"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should rename inferior mailboxes along with the mailbox', function (done) {
            // RFC 3501 6.3.5: "If the name has inferior hierarchical names, then the inferior
            // hierarchical names MUST also be renamed."
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE Foo',
                'T3 CREATE Foo/Bar',
                'T4 CREATE Foo/Bar/Baz',
                'T5 RENAME Foo Zap',
                'T6 LIST "" "*"',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T5 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasChildren) "/" "Zap"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasChildren) "/" "Zap/Bar"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Zap/Bar/Baz"\r\n') >= 0).to.be.true;
                    // the old subtree must be gone, not orphaned under a \Noselect parent
                    expect(/"\/" "Foo/m.test(resp)).to.be.false;
                    done();
                }
            );
        });

        it('should rename inferior mailboxes into a subpath of the renamed mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Foo', 'T3 CREATE Foo/Bar', 'T4 RENAME Foo Foo/Sub', 'T5 LIST "" "*"', 'T6 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasChildren) "/" "Foo/Sub"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Foo/Sub/Bar"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Foo/Bar"\r\n') >= 0).to.be.false;
                    done();
                }
            );
        });

        it('should refuse a rename that would overwrite an existing inferior mailbox', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE Foo',
                'T3 CREATE Foo/Bar',
                'T4 CREATE Zap/Bar',
                'T5 RENAME Foo Zap',
                'T6 LIST "" "*"',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T5 NO \[ALREADYEXISTS\]/m.test(resp)).to.be.true;
                    // nothing may be renamed when the subtree can not be moved as a whole
                    expect(resp.indexOf('\r\n* LIST (\\HasChildren) "/" "Foo"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Foo/Bar"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "Zap/Bar"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('cannot rename a mailbox to a mailbox path where subpath length is bigger than max allowed', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE testfolder',
                `T3 RENAME testfolder parent/child/${'a'.repeat(MAX_MAILBOX_NAME_LENGTH + 1)}`,
                'T5 LIST "" "*"',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('cannot rename a mailbox to a mailbox path where there are more than max subpath count', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE testfolder', `T3 RENAME testfolder parent/child`, 'T5 LIST "" "*"', 'T6 LOGOUT'];

            let path = '';

            for (let i = 0; i < MAX_SUB_MAILBOXES + 1; i++) {
                path += `subpath${i}/`;
            }
            path = path.substring(0, path.length - 1);

            cmds[2] = `T3 RENAME testfolder ${path}`;

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    done();
                }
            );
        });
    });

    describe('DELETE', function () {
        it('should delete existing mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE testfolder', 'T3 DELETE testfolder', 'T4 DELETE testfolder', 'T5 LIST "" "*"', 'T6 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    done();
                }
            );
        });

        it('should refuse to delete a special use mailbox with CANNOT', function (done) {
            // RFC 5530: CANNOT is "can never succeed", TEMPFAIL would tell the client to retry
            let cmds = ['T1 LOGIN testuser pass', 'T2 DELETE Trash', 'T3 DELETE INBOX', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    expect(/^T3 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should disconnect deleted mailbox clients', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE testfolder', 'T3 SELECT testfolder', 'T4 DELETE testfolder'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* BYE') >= 0).to.be.true;
                    done();
                }
            );
        });
    });

    describe('APPEND', function () {
        this.timeout(60000); // eslint-disable-line no-invalid-this

        it('should fail appending to nonexistent mailbox', function (done) {
            let message = Buffer.from('From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: HELLO!\r\n\r\nWORLD!');
            let cmds = ['T1 LOGIN testuser pass', 'T2 APPEND zzz {' + message.length + '}\r\n' + message.toString('binary'), 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    done();
                }
            );
        });

        it('should append to mailbox', function (done) {
            let message = Buffer.from('From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: HELLO!\r\n\r\nWORLD!');
            let cmds = ['T1 LOGIN testuser pass', 'T2 APPEND INBOX {' + message.length + '}\r\n' + message.toString('binary'), 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    done();
                }
            );
        });

        it('should append a UTF8 wrapped message', function (done) {
            // RFC 6855 4: utf8-literal = "UTF8" SP "(" literal8 ")", RFC 4466: literal8 = "~{" number "}" CRLF *OCTET
            let message = Buffer.from(
                'From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: Tere \xc3\xb5\xc3\xa4\r\n\r\nWORLD!',
                'binary'
            );
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 ENABLE UTF8=ACCEPT',
                'T3 APPEND INBOX UTF8 (~{' + message.length + '}\r\n' + message.toString('binary') + ')',
                'T4 APPEND INBOX UTF8 ({' + message.length + '}\r\n' + message.toString('binary') + ')',
                'T5 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK \[APPENDUID /m.test(resp)).to.be.true;
                    // the plain literal form of the same wrapper is accepted too
                    expect(/^T4 OK \[APPENDUID /m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should append to a mailbox with a non-ASCII name after ENABLE UTF8=ACCEPT', function (done) {
            // RFC 6855 3: a UTF8=ACCEPT server accepts UTF8-quoted mailbox names
            let message = Buffer.from('From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: HELLO!\r\n\r\nWORLD!');
            let mailbox = Buffer.from('Pröbe', 'utf8').toString('binary');
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 ENABLE UTF8=ACCEPT',
                'T3 CREATE "' + mailbox + '"',
                'T4 APPEND "' + mailbox + '" {' + message.length + '}\r\n' + message.toString('binary'),
                'T5 STATUS "' + mailbox + '" (MESSAGES)',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString('binary');
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK \[APPENDUID /m.test(resp)).to.be.true;
                    expect(resp.indexOf('* STATUS "' + mailbox + '" (MESSAGES 1)') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should reject appending an empty literal message', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 STATUS INBOX (MESSAGES)', 'T3 APPEND INBOX {0}', [''], 'T4 STATUS INBOX (MESSAGES)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();

                    let statusResponses = resp.match(/^\* STATUS INBOX \(MESSAGES \d+\)$/gm) || [];
                    expect(statusResponses).to.have.length(2);
                    expect(/^\+ Go ahead$/m.test(resp)).to.be.true;
                    expect(/^T3 NO Can't save a zero byte message\.$/m.test(resp)).to.be.true;
                    expect(statusResponses[0]).to.equal('* STATUS INBOX (MESSAGES 6)');
                    expect(statusResponses[1]).to.equal('* STATUS INBOX (MESSAGES 6)');
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should reject appending with a negative literal size', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 STATUS INBOX (MESSAGES)', 'T3 APPEND INBOX {-1}', 'T4 STATUS INBOX (MESSAGES)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();

                    let statusResponses = resp.match(/^\* STATUS INBOX \(MESSAGES \d+\)$/gm) || [];
                    expect(statusResponses).to.have.length(2);
                    expect(/^\+ Go ahead$/m.test(resp)).to.be.false;
                    expect(/^T3 BAD Invalid literal size$/m.test(resp)).to.be.true;
                    expect(statusResponses[0]).to.equal('* STATUS INBOX (MESSAGES 6)');
                    expect(statusResponses[1]).to.equal('* STATUS INBOX (MESSAGES 6)');
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should append to mailbox with optional arguments', function (done) {
            let message = Buffer.from('From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: HELLO!\r\n\r\nWORLD!');
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 APPEND INBOX (MyFlag) "14-Sep-2013 21:22:28 -0300" {' + message.length + '}\r\n' + message.toString('binary'),
                'T3 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    expect(/^[^\s]+ BAD/m.test(resp)).to.be.false;
                    done();
                }
            );
        });

        it('should append large file in chunks', function (done) {
            let lchunks = [].concat(chunks);
            let message = lchunks.join('');

            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 APPEND INBOX (Seen $NotJunk NotJunk) "20-Oct-2015 09:57:08 +0300" {' + message.length + '}',
                lchunks,
                'T3 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    //debug: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('\r\n* LIST (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    expect(/^[^\s]+ BAD/m.test(resp)).to.be.false;
                    done();
                }
            );
        });
    });

    describe('SELECT', function () {
        it('should not select nonexistent mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT zzz', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not select existing mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* FLAGS /m.test(resp)).to.be.true;
                    expect(/^\* OK \[PERMANENTFLAGS /m.test(resp)).to.be.true;
                    expect(/^\* OK \[UIDVALIDITY \d+\]/m.test(resp)).to.be.true;
                    expect(/^\* \d+ EXISTS$/m.test(resp)).to.be.true;
                    expect(/^\* \d+ RECENT$/m.test(resp)).to.be.true;
                    expect(/^\* OK \[UIDNEXT \d+\]/m.test(resp)).to.be.true;
                    expect(/^T2 OK \[READ-WRITE\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('EXAMINE', function () {
        it('should open a mailbox read-only', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 EXAMINE INBOX', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* 6 EXISTS$/m.test(resp)).to.be.true;
                    expect(/^T2 OK \[READ-ONLY\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse STORE, EXPUNGE and UID EXPUNGE on a read-only mailbox', function (done) {
            // RFC 3501 6.3.2: "No changes to the permanent state of the mailbox ... are permitted",
            // and 6.4.6 / 6.4.3 list NO as the failure result. An OK would claim the change was made
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 EXAMINE INBOX',
                'T3 STORE 1 +FLAGS (\\Deleted)',
                'T4 EXPUNGE',
                'T5 UID EXPUNGE 101',
                'T6 FETCH 1 (FLAGS)',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[CANNOT\] Mailbox is read-only$/m.test(resp)).to.be.true;
                    expect(/^T4 NO \[CANNOT\] Mailbox is read-only$/m.test(resp)).to.be.true;
                    expect(/^T5 NO \[CANNOT\] Mailbox is read-only$/m.test(resp)).to.be.true;
                    // and nothing was changed
                    expect(/^\* 1 FETCH \(FLAGS \(\)\)$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('COPY', function () {
        it('should not copy to nonexistent mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 COPY 1:* zzz', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should copy to selected mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 COPY 1:* "[Gmail]/Sent Mail"', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should report EXISTS for a copy into the selected mailbox', function (done) {
            // RFC 3501 5.2: "A server MUST send mailbox size updates automatically if a mailbox size
            // change is observed during the processing of a command."
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 COPY 1 INBOX', 'T4 FETCH 7 (UID)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    // the EXISTS must arrive with the COPY, not on a later command
                    expect(resp.indexOf('\r\n* 7 EXISTS\r\nT3 OK [COPYUID') >= 0).to.be.true;
                    // and the new message is addressable by its sequence number right away
                    expect(/^\* 7 FETCH \(UID \d+\)$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should report COPYUID for a UID COPY', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID COPY 101 Trash', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK \[COPYUID \d+ 101 1\] UID COPY completed$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not report an empty COPYUID when nothing matched', function (done) {
            // RFC 4315 4: resp-code-copy takes two non-empty uid-sets
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID COPY 99999 Trash', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK UID COPY completed$/m.test(resp)).to.be.true;
                    expect(/COPYUID/.test(resp)).to.be.false;
                    done();
                }
            );
        });
    });

    describe('MOVE', function () {
        it('should move messages and report COPYUID', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID MOVE 101 Trash', 'T4 STATUS Trash (MESSAGES)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK \[COPYUID \d+ 101 1\] UID MOVE completed$/m.test(resp)).to.be.true;
                    expect(/^\* 1 EXPUNGE$/m.test(resp)).to.be.true;
                    expect(/^\* STATUS Trash \(MESSAGES 1\)$/m.test(resp)).to.be.true;
                    // RFC 6851 4.4: the updated per-mailbox modification sequence of the source
                    expect(/^\* OK \[HIGHESTMODSEQ 5001\] Highest$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should report EXISTS for a move into the selected mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID MOVE 101 INBOX', 'T4 FETCH 6 (UID)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* 1 EXPUNGE$/m.test(resp)).to.be.true;
                    // exactly one EXISTS for the moved copy, before the tagged OK
                    expect(resp.indexOf('\r\n* 1 EXPUNGE\r\n* 6 EXISTS\r\n') >= 0).to.be.true;
                    let moveResponse = resp.slice(resp.indexOf('* 1 EXPUNGE'), resp.indexOf('T3 OK'));
                    expect(moveResponse.match(/^\* 6 EXISTS$/gm).length).to.equal(1);
                    expect(/^\* 6 FETCH \(UID \d+\)$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should not report an empty COPYUID when nothing matched', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID MOVE 99999 Trash', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK UID MOVE completed$/m.test(resp)).to.be.true;
                    expect(/COPYUID/.test(resp)).to.be.false;
                    // nothing moved, so only the SELECT reports a modification sequence
                    expect(resp.match(/^\* OK \[HIGHESTMODSEQ \d+\]/gm).length).to.equal(1);
                    done();
                }
            );
        });

        it('should refuse a move to a nonexistent mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID MOVE 101 zzz', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[TRYCREATE\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('STATUS', function () {
        it('should error on nonexistent mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 STATUS zzz (UIDNEXT MESSAGES)', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should return status response', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 STATUS INBOX (UIDNEXT MESSAGES HIGHESTMODSEQ)', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* STATUS INBOX \(UIDNEXT \d+ MESSAGES \d+ HIGHESTMODSEQ \d+\)$/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('ACL', function () {
        let apiServer = supertest.agent(`http://127.0.0.1:${config.api.port}`);

        beforeEach(async function () {
            // create a second user in the same tenant scope to use as an ACL grantee
            let response = await apiServer
                .post('/users')
                .send({
                    username: 'seconduser',
                    password: 'secondpass',
                    address: 'seconduser@example.com',
                    name: 'Second User'
                })
                .expect(200);
            expect(response.body.success).to.be.true;
        });

        it('should list own rights with MYRIGHTS', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 MYRIGHTS INBOX', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^\* MYRIGHTS "?INBOX"? "?lrswipkxteacd"?/m.test(resp.toString())).to.be.true;
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should update and list ACL entries', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SETACL INBOX seconduser lr',
                'T3 SETACL INBOX seconduser +sw',
                'T4 SETACL INBOX seconduser -r',
                'T5 GETACL INBOX',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    expect(/^T3 OK/m.test(resp.toString())).to.be.true;
                    expect(/^T4 OK/m.test(resp.toString())).to.be.true;
                    expect(/^\* ACL "?INBOX"?/m.test(resp.toString())).to.be.true;
                    expect(resp.toString().indexOf('"testuser" "lrswipkxteacd"') >= 0).to.be.true;
                    expect(resp.toString().indexOf('"seconduser" "lsw"') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should remove ACL entries with DELETEACL', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lr', 'T3 DELETEACL INBOX seconduser', 'T4 GETACL INBOX', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T3 OK/m.test(resp.toString())).to.be.true;
                    expect(/^T4 OK/m.test(resp.toString())).to.be.true;
                    expect(resp.toString().indexOf('"seconduser"') < 0).to.be.true;
                    done();
                }
            );
        });

        it('should list grantable rights with LISTRIGHTS', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LISTRIGHTS INBOX seconduser', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^\* LISTRIGHTS "?INBOX"? "?seconduser"? ""/m.test(resp.toString())).to.be.true;
                    expect(resp.toString().indexOf('"" l r s w i p k x t e a c d') >= 0).to.be.true;
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should select shared mailboxes read-only without write rights', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lr', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 SELECT "Other Users/testuser/INBOX"',
                        'T3 STORE 1 +FLAGS (\\Seen)',
                        'T4 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            // none of "i", "e" or the shared flag rights is granted
                            expect(/^T2 OK \[READ-ONLY\]/m.test(resp.toString())).to.be.true;
                            expect(resp.toString().indexOf('[PERMANENTFLAGS ()]') >= 0).to.be.true;
                            // STORE is refused in a read-only mailbox
                            expect(/^T3 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should reject uppercase rights and reserved identifiers', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SETACL INBOX seconduser lrS',
                'T3 SETACL INBOX anyone lr',
                'T4 SETACL INBOX -seconduser lr',
                'T5 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 BAD/m.test(resp.toString())).to.be.true;
                    expect(/^T3 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                    expect(/^T4 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should inherit grants when the owner creates a mailbox in a shared hierarchy', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 CREATE INBOX/ownersub', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T3 OK/m.test(resp.toString())).to.be.true;

                    let cmds = ['T1 LOGIN seconduser secondpass', 'T2 LIST "" "*"', 'T3 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX/ownersub"') >= 0).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should not modify the rights of the mailbox owner', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX testuser lr', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should fail SETACL for an unknown identifier', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX nosuchuserhere lr', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should fail SETACL for invalid rights', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrq', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 BAD/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should hide missing mailboxes from MYRIGHTS', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 MYRIGHTS nosuchbox', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 NO \[NONEXISTENT\]/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should announce the shared namespace', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 NAMESPACE', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(resp.toString().indexOf('* NAMESPACE (("" "/")) (("Other Users/" "/")) (("Shared/" "/"))') >= 0).to.be.true;
                    done();
                }
            );
        });

        it('should advertise the ACL capability', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CAPABILITY', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function (resp) {
                let capabilities = resp
                    .toString()
                    .split('\r\n')
                    .find(line => line.indexOf('* CAPABILITY ') === 0);
                expect(capabilities.split(' ')).to.include.members(['ACL', 'RIGHTS=kxte']);
                done();
            });
        });

        it('should list shared mailboxes under the shared namespace', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = ['T1 LOGIN seconduser secondpass', 'T2 LIST "" "*"', 'T3 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                            expect(/^\* LIST \([^)]*\\Noselect[^)]*\) "\/" "Other Users"/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should not list shared mailboxes without rights', function (done) {
            let cmds = ['T1 LOGIN seconduser secondpass', 'T2 LIST "" "*"', 'T3 SELECT "Other Users/testuser/INBOX"', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(resp.toString().indexOf('Other Users/testuser') < 0).to.be.true;
                    expect(/^T3 NO \[NONEXISTENT\]/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should open shared mailboxes with the granted rights', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 MYRIGHTS "Other Users/testuser/INBOX"',
                        'T3 SELECT "Other Users/testuser/INBOX"',
                        'T4 FETCH 1 (FLAGS)',
                        'T5 STORE 1 +FLAGS (\\Seen)',
                        'T6 STORE 1 +FLAGS (\\Flagged)',
                        'T7 EXPUNGE',
                        'T8 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^\* MYRIGHTS "?Other Users\/testuser\/INBOX"? "?lrs"?/m.test(resp.toString())).to.be.true;
                            // "s" is a shared flag right, so the mailbox is selected read-write
                            expect(/^T3 OK \[READ-WRITE\]/m.test(resp.toString())).to.be.true;
                            // PERMANENTFLAGS reflects the rights: only \Seen, no keywords
                            expect(resp.toString().indexOf('[PERMANENTFLAGS (\\Seen)]') >= 0).to.be.true;
                            expect(/^T4 OK/m.test(resp.toString())).to.be.true;
                            expect(/^T5 OK/m.test(resp.toString())).to.be.true;
                            expect(/^T6 NO \[NOPERM\]/m.test(resp.toString())).to.be.true;
                            expect(/^T7 NO \[NOPERM\]/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should filter STORE flags by rights and keep the classes a grantee may not change', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1 +FLAGS (\\Flagged)', 'T4 SETACL INBOX seconduser lrs', 'T5 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 SELECT "Other Users/testuser/INBOX"',
                    'T3 STORE 1 FLAGS (\\Seen)',
                    'T4 STORE 4 +FLAGS (\\Seen \\Flagged)',
                    'T5 FETCH 1,4 (FLAGS)',
                    'T6 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    let fetched = resp.slice(resp.indexOf('T4 OK'));
                    let flags = seq => fetched.match(new RegExp(`^\\* ${seq} FETCH \\(FLAGS \\(([^)]*)\\)\\)`, 'm'))[1].split(' ');

                    // only \Seen may change: replacing the list keeps \Flagged, adding both sets \Seen alone
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(flags(1)).to.have.members(['\\Flagged', '\\Seen']);
                    expect(flags(4)).to.have.members(['\\Seen']);
                    done();
                });
            });
        });

        it('should not set \\Seen when fetching message text without the seen right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrw', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 SELECT "Other Users/testuser/INBOX"', 'T3 FETCH 1 BODY[]', 'T4 FETCH 1 (FLAGS)', 'T5 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    // "w" selects the mailbox read-write, but without "s" reading must not mark the message seen
                    expect(/^T2 OK \[READ-WRITE\]/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^\* 1 FETCH \(FLAGS \(\)\)/m.test(resp.slice(resp.indexOf('T3 OK')))).to.be.true;
                    done();
                });
            });
        });

        it('should not expunge from a shared mailbox without the expunge right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrst', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 SELECT "Other Users/testuser/INBOX"',
                    'T3 STORE 1 +FLAGS (\\Deleted)',
                    'T4 UID EXPUNGE 101',
                    'T5 CLOSE',
                    'T6 STATUS "Other Users/testuser/INBOX" (MESSAGES)',
                    'T7 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    let exists = resp.match(/^\* (\d+) EXISTS/m)[1];

                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 NO \[NOPERM\]/m.test(resp)).to.be.true;
                    // CLOSE only unselects, so the deleted message stays
                    expect(/^T5 OK/m.test(resp)).to.be.true;
                    expect(/^\* \d+ EXPUNGE/m.test(resp)).to.be.false;
                    expect(resp.indexOf(`* STATUS "Other Users/testuser/INBOX" (MESSAGES ${exists})`) >= 0).to.be.true;
                    done();
                });
            });
        });

        it('should append to shared mailboxes with the insert right and drop denied flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrsi', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let message = Buffer.from('Subject: HELLO!\r\n\r\nWORLD!');
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 APPEND "Other Users/testuser/INBOX" (\\Seen \\Flagged) {' + message.length + '}\r\n' + message.toString('binary'),
                        'T3 SELECT "Other Users/testuser/INBOX"',
                        'T4 FETCH * (FLAGS)',
                        'T5 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 OK \[APPENDUID /m.test(resp.toString())).to.be.true;
                            // the "w" right is missing, so \Flagged was dropped and \Seen was kept
                            let flagsLine = resp.toString().match(/^\* \d+ FETCH \(FLAGS \(([^)]*)\)\)/m);
                            expect(flagsLine).to.exist;
                            expect(flagsLine[1].indexOf('\\Seen') >= 0).to.be.true;
                            expect(flagsLine[1].indexOf('\\Flagged') < 0).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should not append to shared mailboxes without the insert right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let message = Buffer.from('Subject: HELLO!\r\n\r\nWORLD!');
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 APPEND "Other Users/testuser/INBOX" {' + message.length + '}\r\n' + message.toString('binary'),
                        'T3 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 NO \[NOPERM\]/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should copy messages out of a shared mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 SELECT "Other Users/testuser/INBOX"',
                        'T3 COPY 1 INBOX',
                        'T4 STATUS INBOX (MESSAGES)',
                        'T5 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T3 OK \[COPYUID /m.test(resp.toString())).to.be.true;
                            expect(/^\* STATUS "?INBOX"? \(MESSAGES 1\)/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should copy messages into a shared mailbox and drop flags the grantee may not set', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrsi', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let message = Buffer.from('Subject: copied\r\n\r\nCopied body');
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 APPEND INBOX (\\Seen \\Flagged) {' + message.length + '}\r\n' + message.toString('binary'),
                    'T3 SELECT INBOX',
                    'T4 COPY 1 "Other Users/testuser/INBOX"',
                    'T5 SELECT "Other Users/testuser/INBOX"',
                    'T6 FETCH * (FLAGS)',
                    'T7 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    expect(/^T4 OK \[COPYUID /m.test(resp)).to.be.true;
                    // "s" covers \Seen, \Flagged would need "w"
                    expect(/^\* \d+ FETCH \(FLAGS \(\\Seen\)\)/m.test(resp.slice(resp.indexOf('T5 OK')))).to.be.true;
                    done();
                });
            });
        });

        it('should keep archiving owner messages a grantee copied to another account', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lr', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 SELECT "Other Users/testuser/INBOX"', 'T3 COPY 1 INBOX', 'T4 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^T3 OK \[COPYUID /m.test(resp.toString())).to.be.true;

                    let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1 +FLAGS (\\Deleted)', 'T4 EXPUNGE', 'T5 LOGOUT'];
                    testClient({ commands: cmds, secure: true, port }, function () {
                        apiServer
                            .get('/users/resolve/testuser')
                            .expect(200)
                            .then(response => apiServer.get(`/users/${response.body.id}/archived/messages`).expect(200))
                            .then(response => {
                                // the copy in the grantee's account does not replace the owner's archive
                                expect(response.body.results.length).to.equal(1);
                                done();
                            })
                            .catch(done);
                    });
                });
            });
        });

        it('should move messages between accounts as copy and expunge', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrswite', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 SELECT "Other Users/testuser/INBOX"',
                        'T3 MOVE 1 INBOX',
                        'T4 STATUS INBOX (MESSAGES)',
                        'T5 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T3 OK \[COPYUID /m.test(resp.toString())).to.be.true;
                            expect(/^\* 1 EXPUNGE/m.test(resp.toString())).to.be.true;
                            expect(/^\* STATUS "?INBOX"? \(MESSAGES 1\)/m.test(resp.toString())).to.be.true;

                            // a moved message lives on in the target account, so the source is not archived
                            apiServer
                                .get('/users/resolve/testuser')
                                .expect(200)
                                .then(response => apiServer.get(`/users/${response.body.id}/archived/messages`).expect(200))
                                .then(response => {
                                    expect(response.body.results.length).to.equal(0);
                                    done();
                                })
                                .catch(done);
                        }
                    );
                }
            );
        });

        it('should not move messages out of a shared mailbox without the delete and expunge rights', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 SELECT "Other Users/testuser/INBOX"', 'T3 MOVE 1 INBOX', 'T4 STATUS INBOX (MESSAGES)', 'T5 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[NOPERM\]/m.test(resp)).to.be.true;
                    expect(/^\* STATUS "?INBOX"? \(MESSAGES 0\)/m.test(resp)).to.be.true;
                    done();
                });
            });
        });

        it('should move the storage of messages moved between accounts', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrswite', 'T3 LOGOUT'];

            let readUsage = () =>
                Promise.all(
                    ['testuser', 'seconduser'].map(username =>
                        apiServer
                            .get(`/users/resolve/${username}`)
                            .expect(200)
                            .then(response => apiServer.get(`/users/${response.body.id}`).expect(200))
                            .then(response => response.body.limits.quota.used)
                    )
                );

            testClient({ commands: cmds, secure: true, port }, function () {
                readUsage()
                    .then(before => {
                        let cmds = ['T1 LOGIN seconduser secondpass', 'T2 SELECT "Other Users/testuser/INBOX"', 'T3 FETCH 1 (RFC822.SIZE)', 'T4 MOVE 1 INBOX', 'T5 LOGOUT'];
                        testClient({ commands: cmds, secure: true, port }, function (resp) {
                            resp = resp.toString();
                            let size = Number(resp.match(/RFC822\.SIZE (\d+)/)[1]);
                            expect(/^T4 OK/m.test(resp)).to.be.true;

                            readUsage()
                                .then(after => {
                                    // the owner is relieved of the message and the grantee is charged for it
                                    expect(after[0]).to.equal(before[0] - size);
                                    expect(after[1]).to.equal(before[1] + size);
                                    done();
                                })
                                .catch(done);
                        });
                    })
                    .catch(done);
            });
        });

        it('should attribute cross-account moves to the target owner and find them with TEXT search', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrswite', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let message = Buffer.from('Subject: marker\r\n\r\nXBODYMARKERX');
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 APPEND "Other Users/testuser/INBOX" {' + message.length + '}\r\n' + message.toString('binary'),
                        'T3 SELECT "Other Users/testuser/INBOX"',
                        'T4 SEARCH TEXT XBODYMARKERX',
                        'T5 MOVE * INBOX',
                        'T6 SELECT INBOX',
                        'T7 SEARCH TEXT XBODYMARKERX',
                        'T8 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            resp = resp.toString();
                            let sharedSearch = resp.slice(resp.indexOf('T3 OK'), resp.indexOf('T4 OK'));
                            let ownSearch = resp.slice(resp.indexOf('T6 OK'), resp.indexOf('T7 OK'));
                            // text search in the shared mailbox is scoped to the mailbox owner
                            expect(/^\* SEARCH \d+$/m.test(sharedSearch)).to.be.true;
                            expect(/^T4 OK/m.test(resp)).to.be.true;
                            expect(/^T5 OK/m.test(resp)).to.be.true;
                            // the moved message belongs to the new owner now, so their scoped search finds it
                            expect(/^\* SEARCH 1$/m.test(ownSearch)).to.be.true;
                            expect(/^T7 OK/m.test(resp)).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should create inherited mailboxes in a shared hierarchy', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrsk', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 CREATE "Other Users/testuser/INBOX/reports"',
                        'T3 LIST "" "*"',
                        'T4 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX/reports"') >= 0).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should delete and rename shared mailboxes with the required rights', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE INBOX/old',
                'T3 CREATE INBOX/temp',
                'T4 SETACL INBOX seconduser lrk',
                'T5 SETACL INBOX/old seconduser lrx',
                'T6 SETACL INBOX/temp seconduser lrx',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 RENAME "Other Users/testuser/INBOX/old" "Other Users/testuser/INBOX/new"',
                        'T3 DELETE "Other Users/testuser/INBOX/temp"',
                        'T4 LIST "" "*"',
                        'T5 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                            expect(/^T3 OK/m.test(resp.toString())).to.be.true;
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX/new"') >= 0).to.be.true;
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX/temp"') < 0).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should not grant rights across tenant boundaries', function (done) {
            apiServer
                .post('/users')
                .send({
                    username: 'outsider',
                    password: 'outsiderpass',
                    address: 'outsider@other-tenant.com',
                    name: 'Outsider'
                })
                .expect(200)
                .then(() => {
                    let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX outsider lrs', 'T3 SETACL INBOX nosuchuserhere lrs', 'T4 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            // an out of scope user is answered exactly like an unknown one
                            expect(/^T2 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                            expect(/^T3 NO \[CANNOT\]/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                })
                .catch(done);
        });

        it('should grant rights within a domain group', function (done) {
            apiServer
                .post('/users')
                .send({
                    username: 'outsider',
                    password: 'outsiderpass',
                    address: 'outsider@other-tenant.com',
                    name: 'Outsider'
                })
                .expect(200)
                .then(() => apiServer.post('/domaingroups').send({ group: 'tenant1', domain: 'example.com' }).expect(200))
                .then(() => apiServer.post('/domaingroups').send({ group: 'tenant1', domain: 'other-tenant.com' }).expect(200))
                .then(() => {
                    let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX outsider lrs', 'T3 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 OK/m.test(resp.toString())).to.be.true;

                            let cmds = ['T1 LOGIN outsider outsiderpass', 'T2 LIST "" "*"', 'T3 LOGOUT'];

                            testClient(
                                {
                                    commands: cmds,
                                    secure: true,
                                    port
                                },
                                function (resp) {
                                    expect(resp.toString().indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                                    done();
                                }
                            );
                        }
                    );
                })
                .catch(done);
        });

        it('should hide grants when the domain group is removed', function (done) {
            apiServer
                .post('/users')
                .send({
                    username: 'outsider',
                    password: 'outsiderpass',
                    address: 'outsider@other-tenant.com',
                    name: 'Outsider'
                })
                .expect(200)
                .then(() => apiServer.post('/domaingroups').send({ group: 'tenant1', domain: 'example.com' }).expect(200))
                .then(() => apiServer.post('/domaingroups').send({ group: 'tenant1', domain: 'other-tenant.com' }).expect(200))
                .then(() => {
                    let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX outsider lrs', 'T3 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(/^T2 OK/m.test(resp.toString())).to.be.true;

                            apiServer
                                .delete('/domaingroups/other-tenant.com')
                                .expect(200)
                                .then(() => {
                                    let cmds = ['T1 LOGIN outsider outsiderpass', 'T2 LIST "" "*"', 'T3 SELECT "Other Users/testuser/INBOX"', 'T4 LOGOUT'];

                                    testClient(
                                        {
                                            commands: cmds,
                                            secure: true,
                                            port
                                        },
                                        function (resp) {
                                            // the stale grant behaves as if it does not exist
                                            expect(resp.toString().indexOf('Other Users/testuser') < 0).to.be.true;
                                            expect(/^T3 NO \[NONEXISTENT\]/m.test(resp.toString())).to.be.true;
                                            done();
                                        }
                                    );
                                })
                                .catch(done);
                        }
                    );
                })
                .catch(done);
        });

        it('should report the quota root of the mailbox owner', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 GETQUOTAROOT "Other Users/testuser/INBOX"',
                        'T3 GETQUOTA "Other Users/testuser"',
                        'T4 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(resp.toString().indexOf('* QUOTAROOT "Other Users/testuser/INBOX" "Other Users/testuser"') >= 0).to.be.true;
                            expect(/^\* QUOTA "Other Users\/testuser" \(STORAGE \d+ \d+\)/m.test(resp.toString())).to.be.true;
                            expect(/^T3 OK/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should report the quota root of an owner when any grant holds the lookup or read right', function (done) {
            // the insert-only grant is stored first, so a single row lookup would find it before the other one
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Projects', 'T3 SETACL INBOX seconduser i', 'T4 SETACL Projects seconduser lr', 'T5 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 GETQUOTA "Other Users/testuser"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^\* QUOTA "Other Users\/testuser" \(STORAGE \d+ \d+\)/m.test(resp.toString())).to.be.true;
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    done();
                });
            });
        });

        it('should manage subscriptions of shared mailboxes', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = [
                        'T1 LOGIN seconduser secondpass',
                        'T2 LSUB "" "*"',
                        'T3 UNSUBSCRIBE "Other Users/testuser/INBOX"',
                        'T4 LSUB "" "*"',
                        'T5 LOGOUT'
                    ];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            resp = resp.toString();
                            expect(/^T3 OK/m.test(resp)).to.be.true;
                            // listed by the first LSUB, gone from the second one
                            expect(resp.slice(0, resp.indexOf('T3 OK')).indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                            expect(resp.slice(resp.indexOf('T3 OK')).indexOf('"Other Users/testuser/INBOX"') < 0).to.be.true;
                            done();
                        }
                    );
                }
            );
        });

        it('should not expose mailboxes of regular users under the shared namespace prefix', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lrs', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function () {
                    let cmds = ['T1 LOGIN seconduser secondpass', 'T2 LIST "" "*"', 'T3 SELECT "Shared/testuser/INBOX"', 'T4 LOGOUT'];

                    testClient(
                        {
                            commands: cmds,
                            secure: true,
                            port
                        },
                        function (resp) {
                            expect(resp.toString().indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                            expect(resp.toString().indexOf('Shared/testuser') < 0).to.be.true;
                            expect(/^T3 NO/m.test(resp.toString())).to.be.true;
                            done();
                        }
                    );
                }
            );
        });
    });

    describe('Shared namespace', function () {
        let apiServer = supertest.agent(`http://127.0.0.1:${config.api.port}`);

        beforeEach(async function () {
            // create a shared account (team mailbox) in the same tenant scope and grant
            // testuser full rights on its INBOX over the REST API, as shared accounts
            // can not log in to manage grants themselves
            let response = await apiServer
                .post('/users')
                .send({
                    username: 'supportteam',
                    password: false,
                    address: 'supportteam@example.com',
                    name: 'Support Team',
                    shared: true
                })
                .expect(200);
            expect(response.body.success).to.be.true;
            let team = response.body.id;

            response = await apiServer.get(`/users/${team}/mailboxes`).expect(200);
            expect(response.body.success).to.be.true;
            let inbox = response.body.results.find(mailboxData => mailboxData.path === 'INBOX').id;

            response = await apiServer
                .put(`/users/${team}/mailboxes/${inbox}/acl`)
                .send({
                    identifier: 'testuser',
                    rights: 'lrswipkxtea'
                })
                .expect(200);
            expect(response.body.success).to.be.true;
        });

        it('should list team mailboxes under the shared namespace', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 LIST "" "*"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(resp.toString().indexOf('"Shared/supportteam/INBOX"') >= 0).to.be.true;
                    expect(resp.toString().indexOf('Other Users/supportteam') < 0).to.be.true;
                    done();
                }
            );
        });

        it('should select team mailboxes with the granted rights', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT "Shared/supportteam/INBOX"', 'T3 MYRIGHTS "Shared/supportteam/INBOX"', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 OK/m.test(resp.toString())).to.be.true;
                    expect(/^\* MYRIGHTS "?Shared\/supportteam\/INBOX"? "?lrswipkxteacd"?/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should not resolve team mailboxes under the other users namespace', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT "Other Users/supportteam/INBOX"', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 NO/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should report the quota root of a team mailbox in the shared namespace', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 GETQUOTAROOT "Shared/supportteam/INBOX"',
                'T3 GETQUOTA "Shared/supportteam"',
                'T4 GETQUOTA "Other Users/supportteam"',
                'T5 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(resp.toString().indexOf('* QUOTAROOT "Shared/supportteam/INBOX" "Shared/supportteam"') >= 0).to.be.true;
                    expect(/^\* QUOTA "Shared\/supportteam" \(STORAGE \d+ \d+\)/m.test(resp.toString())).to.be.true;
                    expect(/^T3 OK/m.test(resp.toString())).to.be.true;
                    // the quota root of a team mailbox does not exist in the other users namespace
                    expect(/^T4 NO/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });

        it('should reject shared accounts as ACL grantees', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX supportteam lr', 'T3 LISTRIGHTS INBOX supportteam', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    expect(/^T2 NO/m.test(resp.toString())).to.be.true;
                    expect(/^T3 NO/m.test(resp.toString())).to.be.true;
                    done();
                }
            );
        });
    });

    describe('Account wide ACL', function () {
        let apiServer = supertest.agent(`http://127.0.0.1:${config.api.port}`);

        beforeEach(async function () {
            // a second user in the same tenant scope, used as the account grantee. The
            // account owner bootstraps grants through its own "Other Users/<self>" node
            let response = await apiServer
                .post('/users')
                .send({
                    username: 'seconduser',
                    password: 'secondpass',
                    address: 'seconduser@example.com',
                    name: 'Second User'
                })
                .expect(200);
            expect(response.body.success).to.be.true;
        });

        it('should manage account wide grants on the account node', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SETACL "Other Users/testuser" seconduser lrswipkxtea',
                'T3 GETACL "Other Users/testuser"',
                'T4 LOGOUT'
            ];

            testClient({ commands: cmds, secure: true, port }, function (resp) {
                resp = resp.toString();
                expect(/^T2 OK/m.test(resp)).to.be.true;
                expect(resp.indexOf('"Other Users/testuser" "testuser" "lrswipkxteacd"') >= 0).to.be.true;
                expect(resp.indexOf('"seconduser" "lrswipkxteacd"') >= 0).to.be.true;
                done();
            });
        });

        it('should report account wide rights with MYRIGHTS on the account node', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL "Other Users/testuser" seconduser lrs', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 MYRIGHTS "Other Users/testuser"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(resp.toString().indexOf('* MYRIGHTS "Other Users/testuser" "lrs"') >= 0).to.be.true;
                    done();
                });
            });
        });

        it('should make every owner mailbox visible through an account grant', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Projects', 'T3 SETACL "Other Users/testuser" seconduser lrs', 'T4 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 LIST "" "*"', 'T3 SELECT "Other Users/testuser/Projects"', 'T4 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    // both the INBOX and the created folder are visible without a folder grant
                    expect(resp.indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                    expect(resp.indexOf('"Other Users/testuser/Projects"') >= 0).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                });
            });
        });

        it('should let a folder grant override the account grant', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE Projects',
                'T3 SETACL "Other Users/testuser" seconduser lrswipkxtea',
                'T4 SETACL "Other Users/testuser/Projects" seconduser lr',
                'T5 LOGOUT'
            ];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 MYRIGHTS "Other Users/testuser/Projects"',
                    'T3 MYRIGHTS "Other Users/testuser/INBOX"',
                    'T4 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    // the folder grant narrows Projects while INBOX keeps the account rights
                    expect(resp.indexOf('* MYRIGHTS "Other Users/testuser/Projects" "lr"') >= 0).to.be.true;
                    expect(resp.indexOf('* MYRIGHTS "Other Users/testuser/INBOX" "lrswipkxteacd"') >= 0).to.be.true;
                    done();
                });
            });
        });

        it('should apply SETACL modifiers to the account rights of a folder without a folder grant', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE Projects',
                'T3 SETACL "Other Users/testuser" seconduser lrs',
                'T4 SETACL "Other Users/testuser/Projects" seconduser +i',
                'T5 SETACL "Other Users/testuser/INBOX" seconduser -s',
                'T6 LOGOUT'
            ];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 MYRIGHTS "Other Users/testuser/Projects"',
                    'T3 MYRIGHTS "Other Users/testuser/INBOX"',
                    'T4 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    // the modifiers extend and narrow the account rights instead of replacing them
                    expect(resp.indexOf('* MYRIGHTS "Other Users/testuser/Projects" "lrsi"') >= 0).to.be.true;
                    expect(resp.indexOf('* MYRIGHTS "Other Users/testuser/INBOX" "lr"') >= 0).to.be.true;
                    done();
                });
            });
        });

        it('should track subscriptions of account grant folders per folder', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Projects', 'T3 SETACL "Other Users/testuser" seconduser lrs', 'T4 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 UNSUBSCRIBE "Other Users/testuser/Projects"',
                    'T3 LSUB "" "*"',
                    'T4 SUBSCRIBE "Other Users/testuser/Projects"',
                    'T5 LSUB "" "*"',
                    'T6 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    let unsubscribed = resp.slice(resp.indexOf('T2 OK'), resp.indexOf('T3 OK'));
                    let subscribed = resp.slice(resp.indexOf('T4 OK'), resp.indexOf('T5 OK'));
                    // only the unsubscribed folder leaves LSUB, and SUBSCRIBE brings it back
                    expect(unsubscribed.indexOf('"Other Users/testuser/INBOX"') >= 0).to.be.true;
                    expect(unsubscribed.indexOf('"Other Users/testuser/Projects"') >= 0).to.be.false;
                    expect(subscribed.indexOf('"Other Users/testuser/Projects"') >= 0).to.be.true;
                    done();
                });
            });
        });

        it('should create a top level folder with the account create right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL "Other Users/testuser" seconduser lrswipkxtea', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 CREATE "Other Users/testuser/newtop"', 'T3 SELECT "Other Users/testuser/newtop"', 'T4 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                });
            });
        });

        it('should refuse a top level folder without the account create right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL "Other Users/testuser" seconduser lrs', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 CREATE "Other Users/testuser/nope"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^T2 NO \[NOPERM\] Permission denied\r$/m.test(resp.toString())).to.be.true;
                    done();
                });
            });
        });

        it('should rename a folder to the top level with the account create right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Projects', 'T3 CREATE Projects/Sub', 'T4 SETACL "Other Users/testuser" seconduser lrswipkxtea', 'T5 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = [
                    'T1 LOGIN seconduser secondpass',
                    'T2 RENAME "Other Users/testuser/Projects/Sub" "Other Users/testuser/Sub"',
                    'T3 LIST "" "Other Users/testuser/*"',
                    'T4 LOGOUT'
                ];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    expect(resp.indexOf('"Other Users/testuser/Sub"') >= 0).to.be.true;
                    expect(resp.indexOf('"Other Users/testuser/Projects/Sub"') < 0).to.be.true;
                    done();
                });
            });
        });

        it('should refuse renaming a folder to the top level with NOPERM when only a folder is shared', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CREATE Projects', 'T3 CREATE Projects/Sub', 'T4 SETACL Projects/Sub seconduser lrx', 'T5 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 RENAME "Other Users/testuser/Projects/Sub" "Other Users/testuser/Sub"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^T2 NO \[NOPERM\]/m.test(resp.toString())).to.be.true;
                    done();
                });
            });
        });

        it('should refuse a top level folder with NOPERM when only a folder is shared', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL INBOX seconduser lr', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 CREATE "Other Users/testuser/nope"', 'T3 CREATE "Other Users/nobody/nope"', 'T4 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[NOPERM\]/m.test(resp)).to.be.true;
                    expect(/^T3 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                    done();
                });
            });
        });

        it('should remove an account grant with DELETEACL', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SETACL "Other Users/testuser" seconduser lrs',
                'T3 DELETEACL "Other Users/testuser" seconduser',
                'T4 LOGOUT'
            ];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 SELECT "Other Users/testuser/INBOX"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^T2 NO \[NONEXISTENT\]/m.test(resp.toString())).to.be.true;
                    done();
                });
            });
        });

        it('should not disclose the account node without a grant', function (done) {
            let cmds = ['T1 LOGIN seconduser secondpass', 'T2 GETACL "Other Users/testuser"', 'T3 SELECT "Other Users/testuser"', 'T4 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function (resp) {
                resp = resp.toString();
                expect(/^T2 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                expect(/^T3 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                done();
            });
        });

        it('should refuse GETACL on the account node without the administer right', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETACL "Other Users/testuser" seconduser lr', 'T3 LOGOUT'];

            testClient({ commands: cmds, secure: true, port }, function () {
                let cmds = ['T1 LOGIN seconduser secondpass', 'T2 GETACL "Other Users/testuser"', 'T3 LOGOUT'];
                testClient({ commands: cmds, secure: true, port }, function (resp) {
                    expect(/^T2 NO \[NOPERM\]/m.test(resp.toString())).to.be.true;
                    done();
                });
            });
        });
    });

    describe('ENABLE', function () {
        it('should not enable anything', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 ENABLE X-TEST', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* ENABLED$/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should enable CONDSTORE', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 ENABLE CONDSTORE', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* ENABLED CONDSTORE$/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('CLOSE', function () {
        it('should error if not in selected state', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 CLOSE', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 BAD/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should close mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 CLOSE', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('UNSELECT', function () {
        it('should close mailbox', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UNSELECT', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('ID', function () {
        it('should return ID info', function (done) {
            let cmds = ['T1 ID NIL', 'T2 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* ID \("name"/m.test(resp)).to.be.true;
                    expect(/^T1 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should accept a literal after a zero length literal', function (done) {
            // RFC 3501 4.3: {0} is a legal literal and must not break the next command that uses one
            let cmds = ['T1 ID ("name" {0}\r\n)', 'T2 ID ("name" {4}\r\ntest)', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T1 OK/m.test(resp)).to.be.true;
                    // without the fix the stale literal state answers T2 with BAD E24
                    expect(/BAD/.test(resp)).to.be.false;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('STORE', function () {
        it('should set flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(MyFlag1 MyFlag2\)\)$/gm).length).to.equal(6);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should add flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* +FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(MyFlag1 MyFlag2\)\)$/gm).length).to.equal(4);
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(\\Seen MyFlag1 MyFlag2\)\)$/gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should remove flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* -FLAGS (\\Seen MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(\)\)$/gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse a keyword that is not a valid atom', function (done) {
            // RFC 3501 9: flag-keyword = atom, such a value would go out quoted in FLAGS
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1 +FLAGS (MyFlag)', 'T4 STORE 1 +FLAGS (a]b)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 BAD Invalid flag argument for STORE$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should set some flags with modifier', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* (UNCHANGEDSINCE 99) FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(MyFlag1 MyFlag2\) MODSEQ \(\d+\)\)$/gm).length).to.equal(4);
                    expect(/\[MODIFIED [\d,:]+\]/.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should set flags with modifier', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* (UNCHANGEDSINCE 100000) FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(FLAGS \(MyFlag1 MyFlag2\) MODSEQ \(\d+\)\)$/gm).length).to.equal(6);
                    expect(/MODIFIED/.test(resp)).to.be.false;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should fail a conditional store with UNCHANGEDSINCE 0', function (done) {
            // RFC 7162 3.1.3: "Use of UNCHANGEDSINCE with a modification sequence of 0 always fails
            // if the metadata item exists. A system flag MUST always be considered existent"
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1 (UNCHANGEDSINCE 0) +FLAGS (\\Flagged)', 'T4 FETCH 1 (FLAGS)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK \[MODIFIED 1\] Conditional STORE failed$/m.test(resp)).to.be.true;
                    // the flag must not have been applied
                    expect(/^\* 1 FETCH \(FLAGS \(\)\)$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should return MODIFIED when conditional STORE also targets expunged messages', function (done) {
            let mailbox = 'condstore-race';
            let message = Buffer.from('From: sender <sender@example.com>\r\nTo: receiver@example.com\r\nSubject: HELLO!\r\n\r\nWORLD!');

            let setupCmds = ['S1 LOGIN testuser pass', 'S2 CREATE ' + mailbox];
            for (let i = 0; i < 7; i++) {
                setupCmds.push('S' + (i + 3) + ' APPEND ' + mailbox + ' {' + message.length + '}\r\n' + message.toString('binary'));
            }
            setupCmds.push('S10 SELECT ' + mailbox);
            setupCmds.push('S11 STORE 2 +FLAGS (MyFlag1)');
            setupCmds.push('S12 LOGOUT');

            let primaryCmds = ['A1 LOGIN testuser pass', 'A2 SELECT ' + mailbox, 'SLEEP', 'B001 STORE 1:7 (UNCHANGEDSINCE 7) +FLAGS (\\Seen)', 'A4 LOGOUT'];
            let expungeCmds = ['C1 LOGIN testuser pass', 'C2 SELECT ' + mailbox, 'C3 STORE 4:7 +FLAGS.SILENT (\\Deleted)', 'C4 EXPUNGE', 'C5 LOGOUT'];

            let runClient = commands =>
                new Promise(resolve => {
                    testClient(
                        {
                            commands,
                            secure: true,
                            port
                        },
                        resp => resolve(resp.toString())
                    );
                });

            runClient(setupCmds)
                .then(setupResp => {
                    expect(/^S11 OK/m.test(setupResp)).to.be.true;

                    let primaryRun = runClient(primaryCmds);
                    let expungeRun = new Promise(resolve => setTimeout(resolve, 1000)).then(() => runClient(expungeCmds));

                    return Promise.all([primaryRun, expungeRun]);
                })
                .then(([primaryResp, expungeResp]) => {
                    expect(/^C4 OK/m.test(expungeResp)).to.be.true;
                    expect(primaryResp.match(/^\* \d+ FETCH \(FLAGS \(\\Seen\) MODSEQ \(\d+\)\)$/gm)).to.have.length(2);
                    expect(/^\* 1 FETCH \(FLAGS \(\\Seen\) MODSEQ \(\d+\)\)$/m.test(primaryResp)).to.be.true;
                    expect(/^\* 3 FETCH \(FLAGS \(\\Seen\) MODSEQ \(\d+\)\)$/m.test(primaryResp)).to.be.true;
                    expect(/^\* \d+ EXPUNGE$/m.test(primaryResp)).to.be.false;
                    expect(/^B001 NO \[MODIFIED 2\] Some of the messages no longer exist$/m.test(primaryResp)).to.be.true;
                    done();
                })
                .catch(done);
        });
    });

    describe('UID STORE', function () {
        it('should set flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID STORE 1:* FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(MyFlag1 MyFlag2\)\)$/gm).length).to.equal(6);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should add flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID STORE 1:* +FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(MyFlag1 MyFlag2\)\)$/gm).length).to.equal(4);
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(\\Seen MyFlag1 MyFlag2\)\)$/gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should remove flags', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID STORE 1:* -FLAGS (\\Seen MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(\)\)$/gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should set some flags with modifier', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID STORE 1:* (UNCHANGEDSINCE 99) FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(MyFlag1 MyFlag2\) MODSEQ \(\d+\)\)$/gm).length).to.equal(4);
                    expect(/\[MODIFIED [\d,:]+\]/.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should fail a conditional uid store with UNCHANGEDSINCE 0', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 UID STORE 101 (UNCHANGEDSINCE 0) +FLAGS (\\Flagged)',
                'T4 UID FETCH 101 (FLAGS)',
                'T5 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK \[MODIFIED 101\] Conditional UID STORE failed$/m.test(resp)).to.be.true;
                    expect(/^\* 1 FETCH \(FLAGS \(\) UID 101\)$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should set all flags with modifier', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID STORE 1:* (UNCHANGEDSINCE 10000) FLAGS (MyFlag1 MyFlag2)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ FETCH \(UID \d+ FLAGS \(MyFlag1 MyFlag2\) MODSEQ \(\d+\)\)$/gm).length).to.equal(6);
                    expect(/MODIFIED/.test(resp)).to.be.false;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('SUBSCRIBE', function () {
        it('should subscribe to mailbox', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE testfolder',
                'T3 UNSUBSCRIBE testfolder',
                'T4 SUBSCRIBE testfolder',
                'T5 LSUB "" "*"',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(7);
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('UNSUBSCRIBE', function () {
        it('should unsubscribe from mailbox', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 CREATE testfolder',
                'T3 SUBSCRIBE testfolder',
                'T4 UNSUBSCRIBE testfolder',
                'T5 LSUB "" "*"',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* LSUB /gm).length).to.equal(6);
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "INBOX"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "[Gmail]/Sent Mail"\r\n') >= 0).to.be.true;
                    expect(resp.indexOf('\r\n* LSUB (\\HasNoChildren) "/" "testfolder"\r\n') >= 0).to.be.false;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('EXPUNGE', function () {
        // EXPUNGE is a NO OP with autoexpunge
        it('should expunge all deleted messages', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 2:* +FLAGS (\\Deleted)', 'T4 EXPUNGE', 'T6 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ EXPUNGE/gm).length).to.equal(5);
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('UID EXPUNGE', function () {
        // UID EXPUNGE is a NO OP with autoexpunge
        it('should expunge specific messages', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 STORE 1:* +FLAGS (\\Deleted)', 'T4 UID EXPUNGE 103,105', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* \d+ EXPUNGE/gm).length).to.equal(2);
                    expect(resp.match(/^\* 3 EXPUNGE/gm).length).to.equal(1);
                    expect(resp.match(/^\* 4 EXPUNGE/gm).length).to.equal(1);
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('FETCH command', function () {
        it('should list by UID', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID FETCH 103 (FLAGS)', 'T4 FETCH 3 (FLAGS)', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.slice(/\n/).indexOf('* 3 FETCH (FLAGS (\\Seen) UID 103)') >= 0).to.be.true; // UID FETCH FLAGS
                    expect(resp.slice(/\n/).indexOf('* 3 FETCH (FLAGS (\\Seen))') >= 0).to.be.true; // FETCH FLAGS
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should list with MODSEQ', function (done) {
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 UID FETCH 103 (FLAGS) (CHANGEDSINCE 1)',
                'T4 FETCH 3 (FLAGS) (CHANGEDSINCE 1)',
                'T5 UID FETCH 103 (FLAGS) (CHANGEDSINCE 10000)',
                'T6 FETCH 3 (FLAGS) (CHANGEDSINCE 10000)',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* 3 FETCH \(FLAGS \(\\Seen\) UID 103 MODSEQ \(4\)\)$/m.test(resp)).to.be.true; // UID FETCH FLAGS
                    expect(/^\* 3 FETCH \(FLAGS \(\\Seen\) MODSEQ \(4\)\)$/m.test(resp)).to.be.true; // FETCH FLAGS
                    expect(resp.match(/^\* \d+ FETCH/gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(/^T5 OK/m.test(resp)).to.be.true;
                    expect(/^T6 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should enable CONDSTORE after FETCH MODSEQ', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1 (MODSEQ)', 'T4 STORE 1 +FLAGS (MyFlag1)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* 1 FETCH \(MODSEQ \(\d+\)\)$/m.test(resp)).to.be.true;
                    expect(/^\* 1 FETCH \(FLAGS \(MyFlag1\) MODSEQ \(\d+\)\)$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        describe('Multiple values', function () {
            it('should list mixed data', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1:* (UID BODYSTRUCTURE ENVELOPE)', 'T4 LOGOUT'];
                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp
                                .slice(/\n/)
                                .indexOf(
                                    '* 1 FETCH (UID 101 BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 6 1 NIL NIL NIL NIL) ENVELOPE (NIL "test" ((NIL NIL "sender" "example.com")) ((NIL NIL "sender" "example.com")) ((NIL NIL "sender" "example.com")) ((NIL NIL "to" "example.com")) ((NIL NIL "cc" "example.com")) NIL NIL NIL))'
                                ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('BODY[] marks message as seen', function () {
            it('should list raw message', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 BODY[2.HEADER]', 'TX FETCH 1:* BODY[2.HEADER]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        console.log('RESP 1 ', resp);
                        expect(
                            resp.indexOf(
                                '\n* 3 FETCH (BODY[2.HEADER] {71}\r\n' +
                                    'MIME-Version: 1.0\r\n' +
                                    'From: andris@kreata.ee\r\n' +
                                    'To: andris@pangalink.net\r\n' +
                                    '\r\n' +
                                    ' FLAGS (\\Seen))\r\n'
                            ) >= 0
                        ).to.be.true;

                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should mark a message as seen for RFC822.TEXT but not for RFC822.HEADER', function (done) {
                // RFC 3501 6.4.5: RFC822.TEXT is "functionally equivalent to BODY[TEXT]", which sets
                // \Seen, while RFC822.HEADER is equivalent to BODY.PEEK[HEADER]
                let cmds = [
                    'T1 LOGIN testuser pass',
                    'T2 SELECT INBOX',
                    'T3 FETCH 1 RFC822.TEXT',
                    'T4 FETCH 1 (FLAGS)',
                    'T5 FETCH 4 RFC822.HEADER',
                    'T6 FETCH 4 (FLAGS)',
                    'T7 LOGOUT'
                ];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(/^\* 1 FETCH \(FLAGS \(\\Seen\)\)$/m.test(resp)).to.be.true;
                        expect(/^\* 4 FETCH \(FLAGS \(\)\)$/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('UID', function () {
            it('should return correct UID', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 UID', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();

                        expect(resp.indexOf('\n* 3 FETCH (UID 103)\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;

                        done();
                    }
                );
            });
        });

        describe('FLAGS', function () {
            it('should return corretc FLAGS', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 FLAGS', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();

                        expect(resp.indexOf('\n* 3 FETCH (FLAGS (\\Seen))\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;

                        done();
                    }
                );
            });
        });

        describe('BODYSTRUCTURE', function () {
            it('should list bodystructure object', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 BODYSTRUCTURE', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\n* 3 FETCH (BODYSTRUCTURE (("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 107 (NIL "" ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "pangalink.net")) NIL NIL "<test1>" NIL) ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 14 0 NIL NIL NIL NIL) 5 NIL NIL NIL NIL)("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 85 (NIL "" ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "pangalink.net")) NIL NIL NIL NIL) ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 14 0 NIL NIL NIL NIL) 4 NIL NIL NIL NIL)("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 21 0 NIL NIL NIL NIL) "MIXED" ("BOUNDARY" "----mailcomposer-?=_1-1328088797399") NIL NIL NIL))\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('ENVELOPE', function () {
            it('should list envelope object', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1:* ENVELOPE', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\n* 3 FETCH (ENVELOPE (NIL "" ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "kreata.ee")) ((NIL NIL "andris" "tr.ee")) NIL NIL NIL "<testmessage-for-bug>;"))\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('BODY', function () {
            it('should return BODY', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1 BODY', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\n* 1 FETCH (BODY ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 6 1))\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\r\n* 4 FETCH (BODY[] {97}\r\nfrom: sender@example.com\r\nto: to@example.com\r\ncc: cc@example.com\r\nsubject: test\r\n\r\nHello World!\r\n)\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return partial BODY[]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[]<4.5>', 'T4 FETCH 4 BODY.PEEK[]<4.10000>', 'T5 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\n* 4 FETCH (BODY[]<4> {5}\r\n: sen)\r\n') >= 0).to.be.true;
                        expect(
                            resp.indexOf(
                                '\n* 4 FETCH (BODY[]<4> {93}\r\n: sender@example.com\r\nto: to@example.com\r\ncc: cc@example.com\r\nsubject: test\r\n\r\nHello World!\r\n)\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        expect(/^T4 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return partial BODY[1]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 BODY.PEEK[1]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\r\n* 3 FETCH (BODY[1] {107}\r\nMIME-Version: 1.0\r\nFrom: andris@kreata.ee\r\nTo: andris@pangalink.net\r\nIn-Reply-To: <test1>\r\n\r\nHello world 1!)\r\n'
                            ) >= 0
                        ).to.be.true;

                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[HEADER]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[HEADER]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\r\n* 4 FETCH (BODY[HEADER] {83}\r\nfrom: sender@example.com\r\nto: to@example.com\r\ncc: cc@example.com\r\nsubject: test\r\n\r\n)\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[HEADER.FIELDS]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[HEADER.FIELDS (From Cc)]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf('\r\n* 4 FETCH (BODY[HEADER.FIELDS (From Cc)] {48}\r\nfrom: sender@example.com\r\ncc: cc@example.com\r\n\r\n)\r\n') >=
                                0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[HEADER.FIELDS.NOT]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[HEADER.FIELDS.NOT (From Cc)]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\r\n* 4 FETCH (BODY[HEADER.FIELDS.NOT (From Cc)] {37}\r\nto: to@example.com\r\nsubject: test\r\n\r\n)\r\n') >= 0)
                            .to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[TEXT]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 BODY.PEEK[TEXT]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\r\n* 4 FETCH (BODY[TEXT] {14}\r\nHello World!\r\n)\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[x.HEADER]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 BODY.PEEK[1.HEADER]', 'T4 FETCH 3 BODY.PEEK[2.HEADER]', 'T5 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();

                        expect(
                            resp.indexOf(
                                '\n* 3 FETCH (BODY[1.HEADER] {93}\r\n' +
                                    'MIME-Version: 1.0\r\n' +
                                    'From: andris@kreata.ee\r\n' +
                                    'To: andris@pangalink.net\r\n' +
                                    'In-Reply-To: <test1>\r\n' +
                                    '\r\n' +
                                    ')\r\n'
                            ) >= 0
                        ).to.be.true;

                        expect(
                            resp.indexOf(
                                '\n* 3 FETCH (BODY[2.HEADER] {71}\r\n' +
                                    'MIME-Version: 1.0\r\n' +
                                    'From: andris@kreata.ee\r\n' +
                                    'To: andris@pangalink.net\r\n' +
                                    '\r\n' +
                                    ')\r\n'
                            ) >= 0
                        ).to.be.true;

                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        expect(/^T4 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return BODY[1.MIME]', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 3 BODY.PEEK[1.MIME]', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf('\r\n* 3 FETCH (BODY[1.MIME] {65}\r\nContent-Type: message/rfc822\r\nContent-Transfer-Encoding: 7bit\r\n\r\n)\r\n') >=
                                0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('RFC822', function () {
            it('should return RFC822', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 RFC822', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\r\n* 4 FETCH (RFC822 {97}\r\nfrom: sender@example.com\r\nto: to@example.com\r\ncc: cc@example.com\r\nsubject: test\r\n\r\nHello World!\r\n FLAGS (\\Seen))\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return RFC822.SIZE', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 RFC822.SIZE', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\r\n* 4 FETCH (RFC822.SIZE 97)\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return RFC822.HEADER', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 RFC822.HEADER', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(
                            resp.indexOf(
                                '\r\n* 4 FETCH (RFC822.HEADER {83}\r\nfrom: sender@example.com\r\nto: to@example.com\r\ncc: cc@example.com\r\nsubject: test\r\n\r\n)\r\n'
                            ) >= 0
                        ).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });

            it('should return RFC822.TEXT', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 4 RFC822.TEXT', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();

                        // RFC 3501 6.4.5: RFC822.TEXT is equivalent to BODY[TEXT], so \Seen is set
                        // implicitly and the new flags are reported back
                        expect(resp.indexOf('\r\n* 4 FETCH (RFC822.TEXT {14}\r\nHello World!\r\n FLAGS (\\Seen))\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });

        describe('INTERNALDATE', function () {
            it('should return message internaldate', function (done) {
                let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1 INTERNALDATE', 'T4 LOGOUT'];

                testClient(
                    {
                        commands: cmds,
                        secure: true,
                        port
                    },
                    function (resp) {
                        resp = resp.toString();
                        expect(resp.indexOf('\r\n* 1 FETCH (INTERNALDATE "15-Sep-2013 00:22:28 +0000")\r\n') >= 0).to.be.true;
                        expect(/^T3 OK/m.test(resp)).to.be.true;
                        done();
                    }
                );
            });
        });
    });

    describe('IDLE', function () {
        it('should answer the continuation request and end on DONE', function (done) {
            // RFC 2177: the server sends a continuation request, and the client ends the command
            // with "DONE". The tagged response only arrives once idling stops
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 IDLE', 'DONE', 'T4 NOOP', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\+ idling$/m.test(resp)).to.be.true;
                    expect(/^T3 OK IDLE terminated$/m.test(resp)).to.be.true;
                    // the connection is usable again afterwards
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse a continuation that is not DONE', function (done) {
            // RFC 2177: "DONE" is the only thing that terminates the command
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 IDLE', 'FOO', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\+ idling$/m.test(resp)).to.be.true;
                    expect(/^T3 BAD /m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should idle without a selected mailbox', function (done) {
            // RFC 2177 2: IDLE is valid in the authenticated state as well
            let cmds = ['T1 LOGIN testuser pass', 'T2 IDLE', 'DONE', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\+ idling$/m.test(resp)).to.be.true;
                    expect(/^T2 OK IDLE terminated$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('QUOTA', function () {
        it('should report the quota root and the storage quota', function (done) {
            // RFC 2087 4.3: GETQUOTAROOT answers an untagged QUOTAROOT for the mailbox and an
            // untagged QUOTA for each root it names
            let cmds = ['T1 LOGIN testuser pass', 'T2 GETQUOTAROOT INBOX', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* QUOTAROOT "INBOX" ""$/m.test(resp)).to.be.true;
                    expect(/^\* QUOTA "" \(STORAGE \d+ \d+\)$/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should report the quota of the root itself', function (done) {
            // RFC 2087 4.2: GETQUOTA answers the untagged QUOTA of the named root
            let cmds = ['T1 LOGIN testuser pass', 'T2 GETQUOTA ""', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* QUOTA "" \(STORAGE \d+ \d+\)$/m.test(resp)).to.be.true;
                    expect(/^T2 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse GETQUOTAROOT for a mailbox that does not exist', function (done) {
            // RFC 5530: NONEXISTENT is the code for a mailbox name that does not exist
            let cmds = ['T1 LOGIN testuser pass', 'T2 GETQUOTAROOT nosuchbox', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[NONEXISTENT\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse SETQUOTA', function (done) {
            // RFC 2087 4.1: a server that does not let the client set quota answers NO, and
            // RFC 5530 CANNOT says the request can never succeed as it stands
            let cmds = ['T1 LOGIN testuser pass', 'T2 SETQUOTA "" (STORAGE 100)', 'T3 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T2 NO \[CANNOT\]/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('Argument validation', function () {
        it('should accept a command literal up to the cap and refuse a larger one', function (done) {
            // RFC 3501 sets no literal size limit and RFC 2683 3.2.1.5 asks servers to accept at
            // least 8000 octets of command text
            let text = 'x'.repeat(1030);
            let tooBig = 'x'.repeat(17000);
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 SEARCH TEXT {' + text.length + '}\r\n' + text,
                'T4 SEARCH TEXT {' + tooBig.length + '}\r\n' + tooBig,
                'T5 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 OK SEARCH completed$/m.test(resp)).to.be.true;
                    // but there is still a cap
                    expect(/^T4 NO Literal too large$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse a partial with a zero octet count', function (done) {
            // RFC 3501 9: section ["<" number "." nz-number ">"], a zero count was treated as
            // "no limit" and returned the whole section
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 FETCH 1 (BODY[]<0.0>)', 'T4 FETCH 1 (BODY[]<0.10>)', 'T5 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 BAD Invalid partial octet count in BODY\[\]<0\.0> for FETCH$/m.test(resp)).to.be.true;
                    expect(/^\* 1 FETCH \(BODY\[\]<0> \{10\}$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse a zero sequence number', function (done) {
            // RFC 3501 9: seq-number = nz-number / "*", and mapping 0 to the first message
            // silently operated on a message the client did not ask for
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 FETCH 0 FLAGS',
                'T4 FETCH 1:0 FLAGS',
                'T5 UID FETCH 0 FLAGS',
                'T6 STORE 0 +FLAGS (\\Seen)',
                'T7 FETCH 1 FLAGS',
                'T8 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 BAD Invalid sequence set for FETCH$/m.test(resp)).to.be.true;
                    expect(/^T4 BAD Invalid sequence set for FETCH$/m.test(resp)).to.be.true;
                    expect(/^T5 BAD Invalid sequence set for UID FETCH$/m.test(resp)).to.be.true;
                    expect(/^T6 BAD Invalid sequence set for STORE$/m.test(resp)).to.be.true;
                    // a valid sequence set still works
                    expect(/^T7 OK/m.test(resp)).to.be.true;
                    expect(/^\* 1 FETCH \(FLAGS \(\)\)$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });

    describe('SEARCH command', function () {
        it('should succeed', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 SEARCH ALL', 'T4 UID SEARCH ALL', 'T7 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(2);
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should find with FLAGS', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 SEARCH (UNSEEN)', 'T4 UID SEARCH UNSEEN', 'T7 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(2);
                    expect(/^\* SEARCH 1 4 5 6$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 101 104 105 106$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should match SENT keys on the calendar date of the Date header', function (done) {
            // RFC 3501 6.4.4: "SENTON <date>: Messages whose [RFC-2822] Date: header (disregarding
            // time and timezone) is within the specified date." The two messages below are the same
            // instant seen from different zones, so the sender's own date decides
            let east = Buffer.from('From: s@example.com\r\nTo: r@example.com\r\nSubject: east\r\nDate: Sun, 15 Sep 2013 01:30:00 +0300\r\n\r\nbody');
            let west = Buffer.from('From: s@example.com\r\nTo: r@example.com\r\nSubject: west\r\nDate: Mon, 16 Sep 2013 23:30:00 -0500\r\n\r\nbody');
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 APPEND INBOX {' + east.length + '}\r\n' + east.toString('binary'),
                'T3 APPEND INBOX {' + west.length + '}\r\n' + west.toString('binary'),
                'T4 SELECT INBOX',
                'T5 SEARCH SENTON 15-Sep-2013',
                'T6 SEARCH SENTON 16-Sep-2013',
                'T7 SEARCH SENTON 17-Sep-2013',
                'T8 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    // the +0300 message was sent on the 15th, although it is the 14th in UTC
                    expect(/^\* SEARCH 1 7$/m.test(resp)).to.be.true;
                    // and the -0500 one on the 16th, although it is the 17th in UTC
                    expect(/^\* SEARCH 8$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should match a header that is not in the indexed set', function (done) {
            // RFC 3501 6.4.4: "HEADER <field-name> <string>: Messages that have a header with the
            // specified field-name ... If the string to search is zero-length, this matches all
            // messages that have a header line with the specified field-name"
            let message = Buffer.from('From: sender@example.com\r\nTo: receiver@example.com\r\nSubject: custom\r\nX-Custom: findme\r\n\r\nbody');
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 APPEND INBOX {' + message.length + '}\r\n' + message.toString('binary'),
                'T3 SELECT INBOX',
                'T4 SEARCH HEADER X-Custom findme',
                'T5 SEARCH HEADER X-Custom ""',
                'T6 SEARCH NOT HEADER X-Custom findme',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH 7$/gm.test(resp)).to.be.true;
                    expect(resp.match(/^\* SEARCH 7$/gm).length).to.equal(2);
                    expect(/^\* SEARCH 1 2 3 4 5 6$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should handle NOT and OR around a text search key', function (done) {
            // RFC 3501 6.4.4: NOT and OR apply to every search key, BODY and TEXT included.
            // MongoDB only allows $text in the root of a query, so those uids are resolved apart
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 SEARCH BODY hello',
                'T4 SEARCH NOT BODY hello',
                'T5 SEARCH OR BODY zzzz SUBJECT test6',
                'T6 SEARCH OR BODY hello BODY zzzz',
                'T7 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH 3 4 5 6$/m.test(resp)).to.be.true;
                    // the complement, which used to come back empty
                    expect(/^\* SEARCH 1 2$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 1 6$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 1 3 4 5 6$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should still match a text search after the message is flagged \\Deleted', function (done) {
            // RFC 3501 2.3.2: \Deleted only marks a message for removal, it stays in the mailbox
            // until EXPUNGE, and 6.4.4 has BODY match any message that contains the string
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 STORE 3 +FLAGS (\\Deleted)',
                'T4 SEARCH BODY hello',
                'T5 SEARCH NOT BODY hello',
                'T6 STORE 3 -FLAGS (\\Deleted)',
                'T7 SEARCH BODY hello',
                'T8 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    // message 3 used to drop out of the fulltext index as soon as it was deleted
                    expect(resp.match(/^\* SEARCH 3 4 5 6$/gm).length).to.equal(2);
                    expect(/^\* SEARCH 1 2$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should match NOT on a header key as the complement of the key', function (done) {
            // RFC 3501 6.4.4: "NOT <search-key>: Messages that do not match the specified search
            // key", and a string key matches when the string is a substring of the field. Message 3
            // has no Subject header at all and must therefore match NOT SUBJECT
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 SEARCH SUBJECT test5',
                'T4 SEARCH NOT SUBJECT test5',
                'T5 SEARCH NOT SUBJECT zzzz',
                'T6 SEARCH HEADER Subject ""',
                'T7 SEARCH NOT HEADER Subject ""',
                'T8 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH 5$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 1 2 3 4 6$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 1 2 3 4 5 6$/m.test(resp)).to.be.true;
                    // the zero length string is an existence test for the header
                    expect(/^\* SEARCH 1 2 4 5 6$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 3$/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should refuse an unsupported CHARSET', function (done) {
            // RFC 3501 6.4.4: "If the server does not support the specified [CHARSET], it MUST
            // return a tagged NO response (not a BAD). This response SHOULD contain the BADCHARSET
            // response code"
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 SEARCH CHARSET KOI8-R SUBJECT hello',
                'T4 SEARCH CHARSET UTF-8 ALL',
                'T5 SEARCH CHARSET "US-ASCII" ALL',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^T3 NO \[BADCHARSET \(US-ASCII UTF-8\)\] Unsupported charset$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(/^T5 OK/m.test(resp)).to.be.true;
                    expect(resp.match(/^\* SEARCH 1 2 3 4 5 6$/gm).length).to.equal(2);
                    done();
                }
            );
        });

        it('should find with a sequence set inside parentheses', function (done) {
            // RFC 3501 9: sequence-set is a valid last element of a parenthesised search-key
            let cmds = [
                'T1 LOGIN testuser pass',
                'T2 SELECT INBOX',
                'T3 SEARCH OR (UID 101:103) FLAGGED',
                'T4 SEARCH NOT (1:3)',
                'T5 UID SEARCH OR (UID 101:102) (UID 104:105)',
                'T6 LOGOUT'
            ];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH 1 2 3$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 4 5 6$/m.test(resp)).to.be.true;
                    expect(/^T4 OK/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH 101 102 104 105$/m.test(resp)).to.be.true;
                    expect(/^T5 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should find with MODSEQ', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 SEARCH MODSEQ 1000', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 2 \(MODSEQ 5000\)$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should search with UID SEARCH 1:N correctly if N equals to EXISTS response', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH 1:6 NOT DELETED', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 101 102 103 104 105 106$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should search with UID SEARCH 1:N correctly if N does not equal to EXISTS response', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH 1:3', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 101 102 103$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should intersect sequence set with UID search key in UID SEARCH', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH 2:5 UID 103:104', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 103 104$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should treat 1:10 as sequence and 20:30 as UID set (empty intersection)', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH 1:10 UID 20:30', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH \d/m.test(resp)).to.be.false;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should treat UID 1:10 as UID set and 20:30 as sequence (empty intersection)', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH UID 1:10 20:30', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(/^\* SEARCH$/m.test(resp)).to.be.true;
                    expect(/^\* SEARCH \d/m.test(resp)).to.be.false;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should intersect sequence set with UID set when both match', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH 1:4 UID 102:104', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 102 103 104$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });

        it('should intersect UID set first and sequence set second', function (done) {
            let cmds = ['T1 LOGIN testuser pass', 'T2 SELECT INBOX', 'T3 UID SEARCH UID 101:104 2:3', 'T4 LOGOUT'];

            testClient(
                {
                    commands: cmds,
                    secure: true,
                    port
                },
                function (resp) {
                    resp = resp.toString();
                    expect(resp.match(/^\* SEARCH /gm).length).to.equal(1);
                    expect(/^\* SEARCH 102 103$/m.test(resp)).to.be.true;
                    expect(/^T3 OK/m.test(resp)).to.be.true;
                    done();
                }
            );
        });
    });
});
