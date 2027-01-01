// Starts the built dashboard with made-up sample data, so `ariadne pages` can
// measure its screens. Nothing here reads this repo's own .pHive/ or reaches
// another service. Build the UI first: npm run build --prefix src/ui
//
//   node docs/ariadne/tools/serve.mjs <full|empty|failing> <port>
//
// full     a board with epics, stories and activity
// empty    a board with nothing in it
// failing  the same app with an API that always fails
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [kind, port] = [process.argv[2], Number(process.argv[3])];
if (!['full', 'empty', 'failing'].includes(kind) || !port) {
  console.error('usage: node docs/ariadne/tools/serve.mjs <full|empty|failing> <port>');
  process.exit(2);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auriga-ariadne-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

if (kind === 'full') writeBoard(temp);
else fs.mkdirSync(path.join(temp, '.pHive', 'epics'), { recursive: true });
writeHistory(temp, kind === 'full' ? commits() : []);

// Keep only what node itself needs: no tokens, no addresses of real services.
for (const name of Object.keys(process.env)) if (name !== 'PATH') delete process.env[name];
Object.assign(process.env, { HOME: temp, TZ: 'UTC', AURIGA_PHIVE_ROOT: path.join(temp, '.pHive'), AURIGA_GIT_ROOT: temp });

const { createServer, UI_DIST_DIR } = await import('../../../src/server/index.mjs');
const page = path.join(UI_DIST_DIR, 'index.html');
if (!fs.existsSync(page)) throw new Error('src/ui/dist is missing: run npm run build --prefix src/ui first');
const app = createServer();

if (kind === 'failing') {
  http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) {
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"sample failure"}');
    } else if (path.extname(pathname)) {
      app.emit('request', req, res);
    } else {
      // The plain page, without the data the real server puts in it.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(fs.readFileSync(page));
    }
  }).listen(port, '127.0.0.1');
} else {
  app.listen(port, '127.0.0.1');
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// JSON is YAML too, so the sample files need no YAML writer.
function writeBoard(dir) {
  const epics = path.join(dir, '.pHive', 'epics');
  const epic = (name, title, stories) => {
    write(path.join(epics, name, 'epic.yaml'), JSON.stringify({ name, title, methodology: 'classic' }));
    for (const story of stories) {
      write(path.join(epics, name, 'stories', `${story.id}.yaml`), JSON.stringify({ epic: name, ...story }));
    }
  };
  epic('harbor-lights', 'Harbor lights: a signup page for the sailing club', [
    {
      id: 'harbor-form',
      title: 'Signup form with name and email',
      status: 'in-progress',
      complexity: 'medium',
      methodology: 'classic',
      depends_on: ['harbor-copy', 'harbor-tokens'],
      description: 'Visitors leave a name and an email address.\nThe form says what happens next, and keeps what they typed when something goes wrong.',
      acceptance_criteria: [
        'Given an empty email, when the form is sent, then the field says what is missing',
        'Given a valid form, when it is sent, then the page thanks the visitor by name',
      ],
      cross_cutting: [{ concern: 'accessibility', action: 'Every field has a label, and errors are announced.' }],
      risks: [{ severity: 'high', description: 'A slow mail service could block the form.', mitigation: 'Queue the mail and answer at once.' }],
      references: [{ path: 'docs/signup.md' }, { path: 'src/pages/signup.html' }],
    },
    { id: 'harbor-copy', title: 'Write the page text', status: 'shipped', complexity: 'low' },
    { id: 'harbor-tokens', title: 'Colors and type for the page', status: 'done', complexity: 'low' },
    { id: 'harbor-thanks', title: 'Thank-you page', status: 'pending', complexity: 'low', depends_on: ['harbor-form'] },
  ]);
  epic('lending-shelf', 'Lending shelf: borrow and return tools', [
    { id: 'shelf-list', title: 'List what is on the shelf', status: 'done', complexity: 'low' },
    { id: 'shelf-return', title: 'Mark a tool as returned', status: 'done', complexity: 'medium' },
  ]);
  epic('night-sky', 'Night sky: a star map for beginners', [
    { id: 'sky-data', title: 'Load the star list', status: 'pending', complexity: 'high' },
  ]);
  epic('open-garden', 'Open garden: visiting hours', []);
  write(path.join(dir, '.pHive', 'audits', 'post-run', 'harbor.yaml'), JSON.stringify({
    run_id: 'sample-run-01',
    skill: 'execute',
    timestamp: '2026-03-04T15:30:00Z',
    work_artifacts: { commits: 3, files_changed: 8, tests_passing: 24 },
  }));
}

function commits() {
  const subjects = [
    'Add the signup form', 'Write the page text', 'Pick colors and type', 'Show the shelf as a list',
    'Mark a tool as returned', 'Say what is missing in an empty field', 'Keep typed text after an error',
    'Test the thank-you page', 'Rename the shelf page', 'Fix a typo in the visiting hours', 'Sort tools by name',
    'Add a page title', 'Add a skip link', 'Start the project',
  ];
  return subjects.map((subject, i) => ({ subject, time: Date.UTC(2026, 2, 4, 14) / 1000 - i * 4 * 3600 })).reverse();
}

// fast-import gives the same commits every time and needs no git identity.
function writeHistory(dir, list) {
  const git = (args, input) => execFileSync('git', ['-C', dir, ...args], { input, stdio: ['pipe', 'ignore', 'inherit'] });
  git(['init', '--quiet', '--initial-branch=main']);
  if (list.length === 0) return;
  git(['fast-import', '--quiet'], list.map(({ subject, time }) =>
    `commit refs/heads/main\ncommitter Alex Example <alex@example.com> ${time} +0000\ndata ${Buffer.byteLength(subject)}\n${subject}\n`).join('\n'));
}
