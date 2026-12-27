#!/usr/bin/env python3
"""A pane or a control client that ends during a flood must not end the server.

Usage: control-flood-lifecycle.py <tmux> [tries] [case ...]
Each try starts its own server on a private socket. A second session keeps the
server alive when the flooding session closes, so a dead server is a crash.
"""
import os, pathlib, select, shutil, subprocess, sys, tempfile, threading, time
from native_test_cleanup import retire_pipe_child, run_owned_cleanup
binary = str(pathlib.Path(sys.argv[1]).resolve())
tries = int(sys.argv[2]) if len(sys.argv) > 2 else 1
FLOOD = "yes 'a line of output that is long enough to fill some of the row 0123456789'"
# The flood ends by itself after about half a second.
BRIEF = "sh -c '%s & p=$!; sleep .5; kill $p'" % FLOOD.replace("'", '"')
MARK = 'the-new-program-speaks'
SPEAK = f"sh -c 'echo {MARK}; exec sleep 60'"


class Server:
    def __init__(self, command=FLOOD, remain=False):
        self.root = tempfile.mkdtemp(prefix='tmux-ide-flood-', dir='/tmp')
        self.socket = self.root + '/sock'
        self.clients = []
        self.env = {k: v for k, v in os.environ.items() if k not in ('TMUX', 'TMUX_PANE')}
        self.env['ASAN_OPTIONS'] = 'detect_leaks=0:halt_on_error=1:log_path=' + self.root + '/asan'
        self.env['UBSAN_OPTIONS'] = 'halt_on_error=1:log_path=' + self.root + '/ubsan'
        self.call('new-session', '-d', '-s', 'keep', 'sleep 600')
        self.call('set-option', '-g', 'remain-on-exit', 'on' if remain else 'off')
        self.pane = self.call('new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'flood',
                              '-x', '80', '-y', '24', command).strip()
        self.pid = self.call('display-message', '-p', '#{pid}').strip()

    def call(self, *args, check=True):
        p = subprocess.run([binary, '-S', self.socket, '-f', '/dev/null', *args], env=self.env,
                           text=True, capture_output=True, timeout=20)
        if check and p.returncode != 0:
            raise AssertionError((args, p.stderr.strip(), self.evidence()))
        return p.stdout

    def evidence(self):
        return [path.read_text(errors='replace')[:4000]
                for path in sorted(pathlib.Path(self.root).glob('*san.*'))]

    def client(self, reads=True, flags=None):
        client = Client(self, reads, flags)
        self.clients.append(client)
        return client

    def alive(self):
        assert self.call('display-message', '-p', '#{pid}').strip() == self.pid, 'another server answered'

    def close(self):
        run_owned_cleanup(
            [('client', client.close) for client in self.clients]
            + [('server', lambda: self.call('kill-server', check=False)),
               ('root', lambda: shutil.rmtree(self.root))],
            sys.exc_info()[1])


class Client:
    def __init__(self, server, reads, flags):
        self.p = subprocess.Popen(
            [binary, '-S', server.socket, '-C', 'attach-session', '-t', 'flood',
             *(['-f', flags] if flags else [])],
            env=server.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.tail, self.done = b'', False
        # A client that doesn't read leaves its output queued in the server.
        self.reader = threading.Thread(target=self.read, daemon=True) if reads else None
        if self.reader:
            self.reader.start()

    def read(self):
        while not self.done:
            if not select.select([self.p.stdout], [], [], .1)[0]:
                continue
            data = os.read(self.p.stdout.fileno(), 65536)
            if not data:
                return
            self.tail = (self.tail + data)[-262144:]

    def send(self, *lines):
        self.p.stdin.write(('\n'.join(lines) + '\n').encode())
        self.p.stdin.flush()

    def hears(self, text, seconds=5):
        end = time.monotonic() + seconds
        while text.encode() not in self.tail:
            assert time.monotonic() < end, ('the client never got', text, self.tail[-300:])
            time.sleep(.02)

    def close(self):
        self.done = True
        if self.reader:
            self.reader.join(3)
        retire_pipe_child(self.p)


def respawn(server, *clients):
    for _ in range(6):
        time.sleep(.35)
        server.call('respawn-pane', '-k', '-t', server.pane, FLOOD)
        server.alive()


def respawn_reading(server):
    client = server.client()
    respawn(server)
    server.call('respawn-pane', '-k', '-t', server.pane, SPEAK)
    client.hears(MARK)  # and the new program is still heard


def respawn_stalled(server):
    server.client(reads=False)
    respawn(server)


def respawn_pause_after(server):
    server.client(flags='ignore-size,pause-after=2,active-pane')
    server.client(reads=False, flags='ignore-size,pause-after=1,active-pane')
    respawn(server)


def respawn_paused(server):
    client = server.client()
    for state in ('off', 'on', 'pause', 'continue'):
        time.sleep(.2)
        client.send(f'refresh-client -A "{server.pane}:{state}"')
        time.sleep(.1)
        server.call('respawn-pane', '-k', '-t', server.pane, FLOOD)
        server.alive()
    server.call('respawn-pane', '-k', '-t', server.pane, SPEAK)
    client.hears(MARK)


def respawn_window(server):
    server.client()
    server.client(reads=False)
    server.call('split-window', '-d', '-t', server.pane, FLOOD)
    for _ in range(4):
        time.sleep(.35)
        server.call('respawn-window', '-k', '-t', 'flood:0', FLOOD)
        server.alive()


def respawn_piped(server):
    # No control client: a slow pipe-pane reader keeps its own offset.
    server.call('pipe-pane', '-t', server.pane, 'sleep 60')
    respawn(server)


def respawn_piped_heard(server):
    # The pipe's own offset starts again too, or it misses the new program.
    out = pathlib.Path(server.root) / 'piped'
    server.call('pipe-pane', '-t', server.pane, f'cat >{out}')
    time.sleep(.3)
    server.call('respawn-pane', '-k', '-t', server.pane, SPEAK)
    end = time.monotonic() + 5
    while MARK.encode() not in out.read_bytes()[-4096:]:
        server.alive()
        assert time.monotonic() < end, ('the pipe never got the new program', out.read_bytes()[-200:])
        time.sleep(.05)


def respawn_after_exit(server):
    client = server.client()
    server.client(reads=False)
    for _ in range(4):
        end = time.monotonic() + 10
        while server.call('display-message', '-p', '-t', server.pane, '#{pane_dead}').strip() != '1':
            assert time.monotonic() < end, 'the program did not end'
            time.sleep(.02)
        server.call('respawn-pane', '-t', server.pane, BRIEF)
        time.sleep(.2)
        server.alive()
    server.call('respawn-pane', '-k', '-t', server.pane, SPEAK)
    client.hears(MARK)


def ends(*command):
    def case(server):
        server.client()
        server.client(reads=False)
        for _ in range(4):
            pane = server.call('new-window', '-P', '-F', '#{pane_id}', '-t', 'flood:', FLOOD).strip()
            beside = server.call('split-window', '-P', '-F', '#{pane_id}', '-t', pane, FLOOD).strip()
            time.sleep(.3)
            server.call(*command, '-t', beside)
            server.alive()
            server.call(*command, '-t', pane, check=command[0] == 'kill-pane')
            server.alive()
        server.call('kill-session', '-t', 'flood')
        time.sleep(.2)
        server.alive()
    return case


def program_ends(server):
    server.client()
    server.client(reads=False)
    for _ in range(4):
        server.call('new-window', '-t', 'flood:', BRIEF)
        time.sleep(.8)
        server.alive()


# Commands that still owe the client an answer when it goes.
BUSY = ('capture-pane -p -S -', 'run-shell "sleep .3; echo late"', 'capture-pane -p -S -',
        'wait-for never')


def client_leaves(leave):
    def case(server):
        for turn in range(6):
            stays = server.client()
            goes = server.client(reads=bool(turn % 2))
            time.sleep(.2)
            goes.send(*BUSY)
            time.sleep(.02 * turn)
            if leave == 'detach':
                server.call('detach-client', '-s', 'flood')
            elif leave == 'close':
                goes.p.stdin.close()
            else:
                goes.p.kill()
            if turn % 3 == 0:
                server.call('respawn-pane', '-k', '-t', server.pane, FLOOD)
            time.sleep(.35)
            server.alive()
            stays.close()
            goes.close()
            server.clients.clear()
            server.alive()
    return case


CASES = {
    'respawn-reading': (respawn_reading, {}),
    'respawn-stalled': (respawn_stalled, {}),
    'respawn-pause-after': (respawn_pause_after, {}),
    'respawn-paused': (respawn_paused, {}),
    'respawn-window': (respawn_window, {}),
    'respawn-piped': (respawn_piped, {}),
    'respawn-piped-heard': (respawn_piped_heard, {}),
    'respawn-after-exit': (respawn_after_exit, {'command': BRIEF, 'remain': True}),
    'kill-pane': (ends('kill-pane'), {}),
    'kill-window': (ends('kill-window'), {}),
    'program-ends': (program_ends, {}),
    'client-detaches': (client_leaves('detach'), {}),
    'client-closes': (client_leaves('close'), {}),
    'client-killed': (client_leaves('kill'), {}),
}
failed = False
for name in sys.argv[3:] or CASES:
    case, options = CASES[name]
    failures = []
    for _ in range(tries):
        server = Server(**options)
        try:
            case(server)
        except (AssertionError, subprocess.TimeoutExpired, OSError) as error:
            failures.append(repr(error)[:4000])
        finally:
            server.close()
    print(f'{name}: passed {tries - len(failures)} of {tries}', flush=True)
    if failures:
        failed = True
        print('  ' + failures[0].replace('\\n', '\n  '), flush=True)
sys.exit(failed)
