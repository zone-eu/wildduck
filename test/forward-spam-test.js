/*eslint no-unused-expressions: 0 */
'use strict';

const { randomBytes } = require('crypto');
const { expect } = require('chai');
const { MongoClient } = require('mongodb');
const config = require('@zone-eu/wild-config');
const nodemailer = require('nodemailer');
const supertest = require('supertest');

const api = supertest(`http://127.0.0.1:${config.api.port}`);
const lmtp = nodemailer.createTransport({
    lmtp: true,
    host: '127.0.0.1',
    port: config.lmtp.port,
    tls: { rejectUnauthorized: false }
});
const rspamd = config.plugins.conf['core/rspamd'];
const spamScanEnabled = [].concat(rspamd?.enabled || []).some(context => context === true || context === 'receiver');
const interfaces = [].concat(rspamd?.interfaces || []);
const scans = iface => spamScanEnabled && (interfaces.includes(iface) || interfaces.includes('*'));
const scanForwards = scans('forwarder');
const scanSubmissions = scans('maildrop');
const spamErrorCode = rspamd?.dropSpam ? 'ERRCOMPOSE' : 'MessageRejected';
const gtube = 'XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X';

describe('Outbound spam checks for forwards', function () {
    this.timeout(20000); // eslint-disable-line no-invalid-this

    it('keeps the original in the inbox with spamLevel 100 and applies the outbound verdict to forwards', async () => {
        const token = randomBytes(8).toString('hex');
        const username = `forwardspam${token}`;
        const address = `${username}@example.com`;
        const target = `forward-${token}@example.net`;
        const resendTarget = `resend-${token}@example.net`;
        const draftTarget = `draft-${token}@example.net`;
        const client = await MongoClient.connect(config.dbs.mongo);
        let userId;

        try {
            const user = await api.post('/users').send({ username, password: 'secretpass', address }).expect(200);
            userId = user.body.id;
            await api.put(`/users/${userId}`).send({ spamLevel: 100, targets: [target] }).expect(200);

            const queue = client.db(config.dbs.sender || config.dbs.dbname);
            const send = async (subject, text) => {
                const response = await lmtp.sendMail({ from: 'forward-source@example.com', to: address, subject, text });
                expect(response.accepted).to.include(address);
            };

            await send(`Clean forward ${token}`, 'This is a normal test message.');
            const clean = await queue.collection('zone-queue').findOne({ recipient: target });
            expect(clean).to.exist;
            const queuedMessage = await queue.collection('mail.files').findOne({ filename: 'message ' + clean.id });
            expect(typeof queuedMessage?.metadata?.data?.spam?.default?.score).to.equal(scanForwards ? 'number' : 'undefined');

            const subject = `GTUBE forward ${token}`;
            await send(subject, gtube);
            expect(await queue.collection('zone-queue').countDocuments({ recipient: target })).to.equal(scanForwards ? 1 : 2);

            const mailboxes = await api.get(`/users/${userId}/mailboxes`).expect(200);
            const inbox = mailboxes.body.results.find(mailbox => mailbox.path === 'INBOX');
            const messages = await api.get(`/users/${userId}/mailboxes/${inbox.id}/messages`).expect(200);
            const stored = messages.body.results.find(message => message.subject === subject);
            expect(stored).to.exist;

            const result = await api
                .post(`/users/${userId}/mailboxes/${inbox.id}/messages/${stored.id}/forward`)
                .send({ addresses: [resendTarget] })
                .expect(scanForwards ? 500 : 200);
            if (scanForwards) {
                expect(result.body.code).to.equal(spamErrorCode);
            }
            expect(await queue.collection('zone-queue').countDocuments({ recipient: resendTarget })).to.equal(scanForwards ? 0 : 1);

            const draft = await api
                .post(`/users/${userId}/mailboxes/${inbox.id}/messages`)
                .send({
                    draft: true,
                    from: { address },
                    to: [{ address: draftTarget }],
                    subject: `GTUBE draft ${token}`,
                    text: gtube
                })
                .expect(200);
            const submitted = await api
                .post(`/users/${userId}/mailboxes/${inbox.id}/messages/${draft.body.message.id}/submit`)
                .send({})
                .expect(scanSubmissions ? 500 : 200);
            if (scanSubmissions) {
                expect(submitted.body.code).to.equal(spamErrorCode);
            }
            expect(await queue.collection('zone-queue').countDocuments({ recipient: draftTarget })).to.equal(scanSubmissions ? 0 : 1);
        } finally {
            try {
                if (userId) {
                    await api.delete(`/users/${userId}`).expect(200);
                }
            } finally {
                await client.close();
            }
        }
    });
});
