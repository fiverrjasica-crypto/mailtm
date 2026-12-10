/**
 * Minimal raw SMTP sender used to test inbound Email Routing end to end.
 *
 * Usage:
 *   node test/send-mail.mjs <mx-host> <to-address> <subject> <body-file>
 */

import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';

const [host, to, subject, bodyFile] = process.argv.slice(2);
if (!host || !to || !subject) {
  console.error('usage: send-mail.mjs <mx-host> <to> <subject> [body-file]');
  process.exit(1);
}

const body = bodyFile ? fs.readFileSync(bodyFile, 'utf8') : `Test message sent at ${new Date().toISOString()}`;
const boundary = `b${Date.now()}`;
const from = 'tester@example.com';

const message = [
  `From: "Tester" <${from}>`,
  `To: <${to}>`,
  `Subject: ${subject}`,
  `Date: ${new Date().toUTCString()}`,
  `Message-ID: <${Date.now()}@example.com>`,
  'MIME-Version: 1.0',
  `Content-Type: multipart/alternative; boundary="${boundary}"`,
  '',
  `--${boundary}`,
  'Content-Type: text/plain; charset="utf-8"',
  '',
  body,
  `--${boundary}`,
  'Content-Type: text/html; charset="utf-8"',
  '',
  `<html><body><p>${body.replace(/[<>&]/g, '')}</p><p><b>HTML part</b> works too.</p></body></html>`,
  `--${boundary}--`,
  ''
].join('\r\n');

const socket = net.connect({ host, port: 25 });
socket.setTimeout(30000);

const rl = readline.createInterface({ input: socket });
const pending = [];
let waiter = null;

rl.on('line', (line) => {
  const clean = line.replace(/\r$/, '');
  if (waiter) {
    const resolve = waiter;
    waiter = null;
    resolve(clean);
  } else {
    pending.push(clean);
  }
});

function readLine() {
  if (pending.length) return Promise.resolve(pending.shift());
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

async function readReply() {
  let line = await readLine();
  const code = line.slice(0, 3);
  while (line.length > 3 && line[3] === '-') {
    line = await readLine();
  }
  return { code, line };
}

async function command(text, expected) {
  socket.write(`${text}\r\n`);
  const reply = await readReply();
  console.log(`> ${text.split('\r\n')[0]}`);
  console.log(`< ${reply.line}`);
  if (expected && reply.code !== expected) {
    throw new Error(`expected ${expected}, got ${reply.line}`);
  }
  return reply;
}

async function main() {
  const greeting = await readReply();
  console.log(`< ${greeting.line}`);

  await command(`EHLO test.local`, '250');
  await command(`MAIL FROM:<${from}>`, '250');
  await command(`RCPT TO:<${to}>`, '250');

  socket.write('DATA\r\n');
  const dataReply = await readReply();
  console.log(`< ${dataReply.line}`);
  if (dataReply.code !== '354') throw new Error(`DATA rejected: ${dataReply.line}`);

  const stuffed = message
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
  socket.write(`${stuffed}\r\n.\r\n`);

  const accepted = await readReply();
  console.log(`< ${accepted.line}`);
  socket.write('QUIT\r\n');
  await readReply().catch(() => {});
  socket.end();

  if (accepted.code !== '250') {
    throw new Error(`message rejected: ${accepted.line}`);
  }
  console.log('accepted by MX');
}

main().catch((err) => {
  console.error(err.message);
  socket.destroy();
  process.exit(1);
});
