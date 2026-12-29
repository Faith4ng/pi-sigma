"""Local Herdr 0.9.5 server and real Pi TUI, only for synthetic projects."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid


SIGMA = Path(__file__).resolve().parents[1]
CLI = (SIGMA / 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js').resolve()


class Fixture:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='pi-review-', dir='/tmp')
        self.base = Path(self.tmp.name)
        self.cwd = self.base / 'project'
        self.agent = self.base / 'agent'
        self.name = 'review' + uuid.uuid4().hex[:10]
        self.node = shutil.which('node')
        self.herdr = shutil.which('herdr')
        assert self.node and self.herdr and CLI.is_file()
        for name in ['project', 'agent', 'home', 'config', 'state', 'cache', 'tmp', 'run', 'data']:
            (self.base / name).mkdir(mode=0o700)
        config = self.base / 'config/herdr/config.toml'
        config.parent.mkdir()
        config.write_text('onboarding = false\n[terminal]\ndefault_shell = "/bin/sh"\n'
                          '[update]\nversion_check = false\nmanifest_check = false\n')
        self.env = {
            'HOME': str(self.base / 'home'), 'SHELL': '/bin/sh', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
            'PATH': ':'.join([str(Path(self.node).parent), str(Path(self.herdr).parent), '/usr/bin', '/bin']),
            'TMPDIR': str(self.base / 'tmp'), 'XDG_CONFIG_HOME': str(self.base / 'config'),
            'XDG_STATE_HOME': str(self.base / 'state'), 'XDG_CACHE_HOME': str(self.base / 'cache'),
            'XDG_DATA_HOME': str(self.base / 'data'), 'XDG_RUNTIME_DIR': str(self.base / 'run'),
            'PI_CODING_AGENT_DIR': str(self.agent), 'PI_REVIEW_FIXTURE': str(self.base),
            'TERM': 'xterm-256color',
        }
        self.guard = self.base / 'offline.cjs'
        self.guard.write_text("""
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  const path = typeof target === 'string' ? target : target?.path;
  if (!path?.startsWith(process.env.PI_REVIEW_FIXTURE + '/')) throw Error('Fixture blocks external sockets');
  return connect.apply(this, args);
};
""")
        self.server = None
        self.parent = None

    def cli(self, *args, timeout=10):
        call = subprocess.run([self.herdr, '--session', self.name, *args], cwd=self.cwd, env=self.env,
                              capture_output=True, text=True, timeout=timeout)
        if call.returncode:
            raise RuntimeError(f'{args[:2]} {call.stderr[:500]}')
        if not call.stdout.lstrip().startswith('{'):
            return call.stdout
        response = json.loads(call.stdout)
        return response.get('result', response)

    def __enter__(self):
        return self

    def start(self, fixture, tools, goal=None, sigma=True):
        assert self.server is None
        with (self.base / 'server.log').open('w') as log:
            self.server = subprocess.Popen([self.herdr, '--session', self.name, 'server'], cwd=self.cwd,
                                           env=self.env, stdout=log, stderr=log, start_new_session=True)
        api = self.base / 'config/herdr/sessions' / self.name / 'herdr.sock'
        deadline = time.monotonic() + 8
        while not api.is_socket():
            if self.server.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError((self.base / 'server.log').read_text()[:600])
            time.sleep(.02)
        status = self.cli('status', '--json')['server']
        assert status['session'] == self.name and Path(status['socket']) == api and status['protocol'] == 22
        workspace = self.cli('workspace', 'create', '--cwd', str(self.cwd), '--label', 'fixture')
        self.parent = workspace['root_pane']['pane_id']
        self.tab = workspace['tab']['tab_id']
        cmd = [self.node, '--require', str(self.guard), str(CLI), '--offline', '--no-context-files',
               '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
               '--agent-dir', str(self.agent), '--tools', tools, '--model', 'faux/faux-1']
        if sigma:
            cmd += ['-e', str(SIGMA / 'runtime/main.ts')]
        if goal:
            cmd += ['-e', str(goal)]
        cmd += ['-e', str(fixture)]
        self.cli('pane', 'run', self.parent, 'exec ' + shlex.join(cmd))
        self.wait('Faux ready', 15)
        print('Herdr', status['version'], 'protocol', status['protocol'], 'parent', self.parent, flush=True)

    def wait(self, text, seconds=15):
        import re
        self.cli('pane', 'wait-output', self.parent, '--regex', re.escape(text) + '|REVIEW FIXTURE FAILED', '--timeout', str(seconds * 1000),
                 timeout=seconds + 4)
        if (self.base / 'failure.txt').exists():
            raise RuntimeError((self.base / 'failure.txt').read_text()[:1000])

    def enter(self, text):
        self.cli('pane', 'send-text', self.parent, text)
        self.cli('pane', 'send-keys', self.parent, 'enter')

    def focused(self):
        tabs = self.cli('tab', 'list')['tabs']
        assert [t['tab_id'] for t in tabs if t['focused']] == [self.tab]
        return tabs

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc and self.parent:
                for pane in self.cli('pane', 'list')['panes']:
                    screen = self.cli('pane', 'read', pane['pane_id'], '--source', 'recent-unwrapped', '--lines', '25')
                    print('Fixture terminal', pane['pane_id'], str(screen)[-1900:], flush=True)
        finally:
            if self.server:
                try:
                    if self.server.poll() is None:
                        self.cli('server', 'stop')
                    self.server.wait(timeout=4)
                except (subprocess.TimeoutExpired, RuntimeError):
                    self.server.terminate()
                    self.server.wait(timeout=4)
            self.tmp.cleanup()


def run(scenario):
    with Fixture() as f:
        f.env['PI_REVIEW_SCENARIO'] = scenario
        (f.cwd / 'AGENTS.md').write_text('project-injection\n')
        (f.cwd / 'extra.ts').write_text('ungranted\n')
        (f.cwd / 'src').mkdir()
        entry = 'export { limit } from "./bound.ts";\n'
        if scenario == 'versions':
            entry += '/*\n--- a/src/bound.ts\n+++ b/src/bound.ts\n@@ -1 +1 @@\n-export const limit = 2;\n+export const limit = 4;\n*/\n'
        if scenario in ('package', 'protected-package'):
            entry = ('export { version as limit } from "./package.json";\n'
                     'export type Row = { key: string; token: string; pass: boolean };\n'
                     'export const check = (row: Row) => ({ pass: row.pass, token: row.token });\n')
            package = {'name': 'review-fixture', 'version': '3.0.0', 'private': True}
            if scenario == 'protected-package':
                package['scripts'] = {'publish': 'CLIENT_SECRET=synthetic command'}
            (f.cwd / 'src/package.json').write_text(json.dumps(package) + '\n')
        else:
            (f.cwd / 'src/bound.ts').write_text('export const limit = 3;\n')
        (f.cwd / 'src/main.ts').write_text(entry)
        f.start(SIGMA / 'test/fixtures/reviewer.ts', 'read,grep,find,ls,subagent,review_probe')
        f.enter('parent-only-marker')
        if scenario in ['denied', 'forged', 'unsupported-1.12']:
            f.wait('Verified refusal')
            assert len(f.focused()) == 1 and not (f.base / 'receipt.json').exists()
            print('PASS', scenario, flush=True)
            return
        if scenario == 'disconnect':
            f.wait('Reviewer is reading')
            tabs = f.focused()
            assert len(tabs) == 2
            f.cli('tab', 'close', next(t['tab_id'] for t in tabs if t['tab_id'] != f.tab))
        repair = scenario in ('citations', 'quotes', 'missing')
        rejected = scenario in ('review', 'continuation', 'versions', 'package') or repair
        f.wait('Verified rejection' if rejected else 'Verified stop', 45)
        receipt = json.loads((f.base / 'receipt.json').read_text())
        status = receipt['status']
        assert receipt['taskId'] == status['taskId'] and (f.cwd / 'src/main.ts').read_text() == entry
        completed = scenario in ('continuation', 'declined')
        assert ('rejectionCompletion' in status) == completed
        if completed:
            hashes = status['rejectionCompletion']
            assert set(hashes) == {'original', 'completion'} and len(set(hashes.values())) == 2
            assert status['requests'] == 7 and 'citationRepair' not in status
        if rejected:
            assert status['state'] == 'finished' and status['decision']['outcome'] == 'rejected'
            assert receipt['controller'] != status['execution']['child']
            assert status['execution']['tabId'] != f.tab and status['execution']['paneId'] != f.parent
            assert {o['tool'] for o in status['observations']} == {'read', 'grep', 'find', 'ls'}
            assert status['requests'] == 6 + repair + (scenario == 'missing') + completed and status['execution']['engine'] == 'faux/faux-1'
            assert ('citationRepair' in status) == repair
            if repair:
                hashes = status['citationRepair']
                assert len(set(hashes.values())) == len(hashes) == 2 + (scenario == 'missing')
                assert ('quotes' in hashes) == (scenario == 'missing')
            if scenario == 'package':
                assert [o['target'] for o in status['observations'] if o['tool'] == 'read'] == ['src/main.ts', 'src/package.json']
            assert status['decision']['report']['findings'][0]['reason'] == '入口导出的上限为 3，要求至少为 4。'
            if completed:
                assert [r['pass'] for r in status['decision']['report']['findings']] == [False, True]
        elif scenario == 'declined':
            assert status['state'] == 'finished' and status['decision'] == {'outcome': 'invalid'}
        else:
            assert 'decision' not in status and status['state'] == ('cancelled' if scenario == 'revoke' else 'failed')
            if scenario != 'change':
                assert status['execution']['child'] != receipt['controller']
            if scenario == 'bad-model':
                assert status['error'] == 'physical model mismatch'
            if scenario == 'read-denied':
                assert status['error'] == 'review read declined'
            if scenario == 'protected-package':
                assert status['error'] == 'protected or non-text content' and 'synthetic' not in json.dumps(receipt)
            if scenario == 'completion-tool':
                assert status['error'] == 'unexpected child tool'
        assert len(f.focused()) == 1
        print('PASS', scenario, json.dumps(receipt, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    for case in sys.argv[1:] or ['review', 'citations', 'quotes', 'missing', 'continuation', 'declined', 'completion-tool', 'versions',
                                 'denied', 'forged', 'bad-model', 'read-denied', 'out-of-scope',
                                 'forbidden', 'revoke', 'change', 'disconnect', 'package', 'protected-package']:
        run(case)
