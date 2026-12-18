"""Bridge tests. Run:  python3 -m unittest discover -s bridge/tests -v
The oracle test also needs pyirsdk (pip install pyirsdk) and is skipped without it."""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import luminary_bridge as B  # noqa: E402

REPO = os.path.dirname(os.path.dirname(HERE))


def run_mock_until(race, laps, dt=1.0):
    while race.lap < laps:
        race.step(dt)


class ReaderAgainstPyirsdk(unittest.TestCase):
    """The memory image the mock writes is read by pyirsdk, iRacing's de facto
    Python SDK, and by our reader. If both agree on every value, our layout and
    our parser match the format real tools read from the real sim."""

    def test_oracle(self):
        try:
            import irsdk
        except ImportError:
            self.skipTest('pyirsdk not installed')
        race = B.MockRace()
        run_mock_until(race, 9, 0.7)
        race.step(10)
        with tempfile.NamedTemporaryFile(suffix='.bin', delete=False) as f:
            f.write(bytes(race.mem))
            path = f.name
        try:
            ir = irsdk.IRSDK()
            self.assertTrue(ir.startup(test_file=path))
            # pyirsdk reads the 2nd newest buffer unless frozen; freeze = newest,
            # which is what our reader returns when no write is in flight.
            ir.freeze_var_buffer_latest()
            ours = B.IrsdkReader(bytes(race.mem)).telemetry([n for n, _, _ in B.MOCK_VARS])
            for name, _, count in B.MOCK_VARS:
                theirs = ir[name]
                if isinstance(theirs, float):
                    self.assertAlmostEqual(ours[name], theirs, places=5, msg=name)
                else:
                    self.assertEqual(ours[name], theirs, msg=name)
            self.assertEqual(ours['CarIdxLapCompleted'][27], 9)
            di = ir['DriverInfo']
            info = B.parse_session_info(B.IrsdkReader(bytes(race.mem)).session_info_if_changed())
            self.assertEqual(info['car_idx'], di['DriverCarIdx'])
            self.assertEqual(info['user_id'], di['DriverUserID'])
            for d in di['Drivers']:
                self.assertEqual(info['drivers'][d['CarIdx']]['name'], str(d['UserName']))
                self.assertEqual(info['drivers'][d['CarIdx']]['id'], d['UserID'])
            sessions = {s['SessionNum']: s['SessionType'] for s in ir['SessionInfo']['Sessions']}
            self.assertEqual(info['sessions'], sessions)
            ir.shutdown()
        finally:
            os.remove(path)


class SessionInfo(unittest.TestCase):
    def test_real_shaped_yaml(self):
        text = ('---\nWeekendInfo:\n Encoding: UTF8\n TeamRacing: 1\n\n'
                'SessionInfo:\n Sessions:\n - SessionNum: 0\n   SessionType: Practice\n'
                '   ResultsPositions:\n   - Position: 1\n     CarIdx: 4\n'
                ' - SessionNum: 2\n   SessionType: Race\n\n'
                'DriverInfo:\n DriverCarIdx: 4\n DriverUserID: 123456\n Drivers:\n'
                ' - CarIdx: 4\n   UserName: José "Pepe" O\'Neil\n   AbbrevName: O\'Neil, J\n   UserID: 999\n'
                '   TeamName: "Wildthings: Racing"\n   CarClassShortName: GT3\n'
                ' - CarIdx: 11\n   UserName: Ana\n   UserID: 123456\n   TeamName: Other\n\n')
        info = B.parse_session_info(text)
        self.assertEqual(info['car_idx'], 4)
        self.assertEqual(info['user_id'], 123456)
        self.assertEqual(info['drivers'][4]['name'], 'José "Pepe" O\'Neil')
        self.assertEqual(info['drivers'][4]['id'], 999)
        self.assertEqual(info['drivers'][4]['team'], 'Wildthings: Racing')
        self.assertEqual(info['drivers'][11]['id'], 123456)
        self.assertEqual(info['sessions'], {0: 'Practice', 2: 'Race'})
        # ResultsPositions also has "CarIdx:" entries; they must not become drivers.
        self.assertEqual(sorted(info['drivers']), [4, 11])

    def test_empty(self):
        self.assertEqual(B.parse_session_info('')['drivers'], {})


def drive(race, tracker, laps, dt=1.0):
    reader = B.IrsdkReader(race.mem)
    info, out = {}, []
    ms = [0]
    while race.lap < laps:
        race.step(dt)
        ms[0] += int(dt * 1000)
        t = reader.session_info_if_changed()
        if t is not None:
            info = B.parse_session_info(t)
        out += tracker.update(reader.telemetry(), info, ms[0])
    return out


class TrackerLogic(unittest.TestCase):
    def test_fuel_average_uses_green_laps_only(self):
        race = B.MockRace(pit_every=100, burn=3.8)
        tr = B.Tracker('t')
        out = drive(race, tr, 11)
        fuel = [v for f, v in out if f == 'fuel']
        self.assertTrue(fuel)
        # Laps 7 and 8 finished under caution at ~2.1 L; none may reach the average.
        green = [b for b, g in tr.burns if g]
        yellow = [b for b, g in tr.burns if not g]
        # The two caution laps are recorded but kept out. (The lap that ends
        # as the caution comes out is also kept out: erring that way only
        # costs one sample, never a wrong average.)
        self.assertEqual(len([b for b in yellow if b < 2.5]), 2)
        self.assertTrue(all(3.6 < b < 4.0 for b in green))
        self.assertTrue(3.7 < fuel[-1]['fpl'] < 3.9)
        self.assertEqual(fuel[-1]['n'], 5)
        self.assertAlmostEqual(fuel[-1]['lapsLeft'], fuel[-1]['fuel'] / fuel[-1]['fpl'], places=0)

    def test_watching_rig_never_sends_fuel_but_sees_the_swap(self):
        race = B.MockRace(pit_every=5)
        tr = B.Tracker('t')
        out = drive(race, tr, 14)
        swaps = [(f, v) for f, v in out if f.startswith('swap/')]
        self.assertEqual([f for f, _ in swaps], ['swap/5', 'swap/10'])
        self.assertEqual(swaps[0][1]['from'], 'Michael Test')
        self.assertEqual(swaps[0][1]['to'], 'Ana Teammate')
        self.assertEqual(swaps[0][1]['stintLaps'], 5)
        self.assertEqual(swaps[1][1]['stintLaps'], 5)
        # During the teammate's stint (laps 5 to 10) this rig sent no fuel.
        fuel_drivers = {v['drv'] for f, v in out if f == 'fuel'}
        self.assertEqual(fuel_drivers, {'Michael Test'})
        tracks = [v for f, v in out if f == 'track']
        self.assertTrue(any(v['drv'] == 'Ana Teammate' and not v['driving'] for v in tracks))

    def test_pit_laps_are_not_fuel_laps(self):
        race = B.MockRace(pit_every=4)
        tr = B.Tracker('t')
        drive(race, tr, 11)
        # Michael drives laps 1-4 and 9-12; the pit-out lap 9 must be skipped,
        # and no recorded burn may be negative or a refuel.
        self.assertTrue(all(0 < b < 5 for b, _ in tr.burns))

    def test_no_swap_outside_a_race(self):
        tr = B.Tracker('t')
        info = {'car_idx': 3, 'user_id': 1, 'drivers': {3: {'id': 1, 'name': 'A'}}, 'sessions': {0: 'Practice'}}
        tel = {'SessionNum': 0, 'CarIdxLapCompleted': [0, 0, 0, 5], 'IsOnTrack': True, 'FuelLevel': 50.0}
        tr.update(tel, info, 0)
        info['drivers'][3] = {'id': 2, 'name': 'B'}
        out = tr.update(tel, info, 1000)
        self.assertFalse([f for f, _ in out if f.startswith('swap/')])

    def test_heartbeat_and_throttle(self):
        tr = B.Tracker('t')
        info = {'car_idx': 0, 'user_id': 9, 'drivers': {0: {'id': 1, 'name': 'A'}}, 'sessions': {1: 'Race'}}
        tel = {'SessionNum': 1, 'CarIdxLapCompleted': [3], 'CarIdxPosition': [5]}
        self.assertEqual(len(tr.update(tel, info, 0)), 1)
        tel['CarIdxPosition'] = [6]
        self.assertEqual(tr.update(tel, info, 1000), [], 'position flicker inside 5 s is held')
        self.assertEqual(len(tr.update(tel, info, 6000)), 1)
        self.assertEqual(tr.update(tel, info, 30000), [])
        self.assertEqual(len(tr.update(tel, info, 66001)), 1, 'heartbeat after a quiet minute')


class FakeServer(http.server.BaseHTTPRequestHandler):
    mode = 'ok'
    bodies = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        FakeServer.bodies.append(body)
        if FakeServer.mode == 'down':
            self.send_response(503); self.end_headers(); return
        if FakeServer.mode == 'slow':
            self.send_response(429); self.end_headers(); return
        if FakeServer.mode == 'badkey':
            self.send_response(400); self.end_headers(); return
        res = {'ok': True, 'results': [{'path': p['path'], 'status': 'ok'} for p in body['patches']], 'live': {}}
        data = json.dumps(res).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


class SenderBehaviour(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.HTTPServer(('127.0.0.1', 0), FakeServer)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = 'http://127.0.0.1:%d' % cls.srv.server_port

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        FakeServer.mode = 'ok'
        FakeServer.bodies = []
        self.tmp = tempfile.mkdtemp()
        self.qp = os.path.join(self.tmp, 'q.json')
        self.logs = []

    def sender(self):
        s = B.Sender(self.url, 'key12345', 'car1', 'rig', queue_path=self.qp, log=self.logs.append)
        s.min_interval = 0
        return s

    def test_offline_queue_survives_a_restart_and_flushes(self):
        FakeServer.mode = 'down'
        s = self.sender()
        s.add('swap/40', {'lap': 40}, 1)
        s.add('track', {'lap': 40}, 2)
        s.add('track', {'lap': 41}, 3)            # newest value per field wins
        self.assertFalse(s.flush(0))
        self.assertTrue(os.path.exists(self.qp))
        self.assertTrue(any('Cannot reach' in m for m in self.logs))
        FakeServer.mode = 'ok'
        s2 = self.sender()                        # a crash and a restart
        self.assertEqual(len(s2.queue), 2)
        self.assertTrue(s2.flush(10 ** 9))
        sent = FakeServer.bodies[-1]['patches']
        self.assertEqual(sent[0]['path'], 'e/car1/live/swap/40', 'swaps go first')
        self.assertEqual([p['value']['lap'] for p in sent if p['path'].endswith('track')], [41])
        self.assertFalse(s2.queue)
        self.assertFalse(os.path.exists(self.qp))

    def test_backoff_grows_and_is_capped(self):
        FakeServer.mode = 'down'
        s = self.sender()
        s.add('track', {}, 1)
        waits = []
        now = 1000.0
        for _ in range(9):
            s.flush(now)
            waits.append(s.next_try - now)
            now = s.next_try
        self.assertLess(waits[0], 3)
        self.assertLessEqual(max(waits), 72)
        self.assertGreater(waits[-1], 40)

    def test_rate_limited_waits(self):
        FakeServer.mode = 'slow'
        s = self.sender()
        s.add('track', {}, 1)
        s.flush(100.0)
        self.assertEqual(s.next_try, 110.0)
        self.assertEqual(len(s.queue), 1)

    def test_bad_key_is_dropped_loudly_not_retried_forever(self):
        FakeServer.mode = 'badkey'
        s = self.sender()
        s.add('track', {}, 1)
        s.flush(0)
        self.assertFalse(s.queue)
        self.assertTrue(any('--setup' in m for m in self.logs))

    def test_batches_are_spaced(self):
        s = self.sender()
        s.min_interval = 2.0
        s.add('track', {'lap': 1}, 1)
        self.assertTrue(s.flush(100.0))
        s.add('track', {'lap': 2}, 2)
        self.assertFalse(s.flush(101.0))
        s.add('swap/2', {'lap': 2}, 3)
        self.assertTrue(s.flush(101.5), 'a waiting swap goes straight away')


class TeamKey(unittest.TestCase):
    def test_matches_the_app(self):
        js = open(os.path.join(REPO, 'js', 'live.js'), encoding='utf-8').read()
        start = js.index('function normalizeTeamKey')
        norm = js[start: js.index('\n}\n', start) + 3]
        start = js.index('async function deriveTeamKey')
        der = js[start: js.index('\n}\n', start) + 3]
        cases = [('Wildthings Racing', 'pit-wall-27'), ('  WTR Daytona 2026!! ', 'ñandú'), ('x', '')]
        prog = norm + der + 'const c=%s;Promise.all(c.map(([n,p])=>deriveTeamKey(n,p))).then(r=>console.log(JSON.stringify(r)));' % json.dumps(cases)
        out = json.loads(subprocess.check_output(['node', '-e', prog]).decode())
        self.assertEqual(out, [B.derive_team_key(n, p) for n, p in cases])

    def test_invite_link(self):
        self.assertEqual(B.key_from_invite('https://x/Sim-Racing/#team=ABCD1234-ef'), 'abcd1234-ef')
        self.assertIsNone(B.key_from_invite('Wildthings'))


if __name__ == '__main__':
    unittest.main()
