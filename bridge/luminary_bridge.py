#!/usr/bin/env python3
"""LUMINARY iRacing BRIDGE

Reads live telemetry from iRacing on this PC and sends it to the team's
Luminary sync server, so the Pit Wall shows real fuel per lap, laps, position
and driver swaps without anyone typing them in.

WHO RUNS IT
Every driver, on their own rig, for the whole event. Only the PC of whoever is
DRIVING can see fuel; teammates connected to the session see laps, position
and pit road. So the rig in the car reports fuel, and every rig reports laps,
which also covers the moment one driver hands over to the next.

WHAT IT NEEDS
Python 3.8 or newer, nothing else. No pip installs: the iRacing shared memory
reader and the HTTP client are both written here with the standard library, so
a teammate installs Python once and double-clicks run-bridge.bat.

WHAT IT CAN WRITE
Only live telemetry under e/<entry>/live/. The server refuses anything else
from the bridge, so it can never change the schedule, the drivers or config.
Fuel per lap is shown on the Pit Wall beside the planned figure; the
strategist decides whether to use it. Changing the plan mid-race is a human
call, not something a script should do on its own.

USAGE
  python luminary_bridge.py            first run asks for team name + password
  python luminary_bridge.py --setup    change team, car or rig name
  python luminary_bridge.py --mock     fake race, no iRacing needed (for testing)
  python luminary_bridge.py --mock --dry-run   fake race, prints instead of sending
"""

import argparse
import ctypes
import hashlib
import json
import mmap
import os
import random
import re
import struct
import sys
import time
import urllib.error
import urllib.request

VERSION = '1.0.0'
DEFAULT_SERVER = 'https://luminary-sync.mjk3888.workers.dev'
HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, 'luminary-bridge.json')
QUEUE_PATH = os.path.join(HERE, 'luminary-bridge-queue.json')

# ---------------------------------------------------------------------------
# iRacing shared memory (irsdk). Layout from iRacing's irsdk_defines.h:
#   header (112 bytes): ver, status, tickRate, sessionInfoUpdate,
#     sessionInfoLen, sessionInfoOffset, numVars, varHeaderOffset, numBuf,
#     bufLen, pad[2], then varBuf[4] of {tickCount, bufOffset, pad[2]}
#   var header (144 bytes): type, offset, count, countAsTime(+3 pad),
#     name[32], desc[64], unit[32]
# ---------------------------------------------------------------------------
MEMMAP_NAME = 'Local\\IRSDKMemMapFileName'
DATA_VALID_EVENT = 'Local\\IRSDKDataValidEvent'
MEMMAP_SIZE = 1164 * 1024
HEADER_LEN = 112
VAR_HEADER_LEN = 144
VAR_TYPES = {0: ('c', 1), 1: ('?', 1), 2: ('i', 4), 3: ('I', 4), 4: ('f', 4), 5: ('d', 8)}
STATUS_CONNECTED = 1
CAUTION_MASK = 0x4000 | 0x8000   # caution and caution_waving

WANTED_VARS = (
    'SessionTime', 'SessionTimeRemain', 'SessionNum', 'SessionFlags',
    'PlayerCarIdx', 'IsOnTrack', 'OnPitRoad', 'FuelLevel',
    'CarIdxLapCompleted', 'CarIdxPosition', 'CarIdxClassPosition',
    'CarIdxOnPitRoad', 'CarIdxLastLapTime',
)


class IrsdkReader:
    """Reads the irsdk memory layout from any buffer: the real Windows shared
    memory, a dump file, or the mock race below. Same code path for all three,
    which is what makes the mock a real test of the parser."""

    def __init__(self, mem):
        self.mem = mem
        self._vars = None
        self._vars_key = None
        self._session_update = None

    def header(self):
        return struct.unpack_from('<10i', self.mem, 0)

    def connected(self):
        ver, status = struct.unpack_from('<2i', self.mem, 0)
        return ver >= 1 and (status & STATUS_CONNECTED) == STATUS_CONNECTED

    def _var_headers(self, num_vars, offset):
        key = (num_vars, offset)
        if self._vars is not None and self._vars_key == key:
            return self._vars
        out = {}
        for i in range(num_vars):
            base = offset + i * VAR_HEADER_LEN
            vtype, voff, count = struct.unpack_from('<3i', self.mem, base)
            raw = bytes(self.mem[base + 16: base + 48])
            name = raw.split(b'\x00', 1)[0].decode('ascii', 'replace')
            if vtype in VAR_TYPES:
                out[name] = (vtype, voff, count)
        self._vars, self._vars_key = out, key
        return out

    def telemetry(self, names=WANTED_VARS):
        """Latest complete sample. iRacing writes buffers in rotation; copying
        the newest and checking its tick did not move during the copy avoids a
        half written read. If it did move, the second newest is complete."""
        (ver, status, tick_rate, siu, silen, sioff,
         num_vars, vh_off, num_buf, buf_len) = self.header()
        if num_buf < 1 or buf_len <= 0:
            return None
        bufs = []
        for i in range(min(num_buf, 4)):
            tick, off = struct.unpack_from('<2i', self.mem, 48 + i * 16)
            bufs.append((tick, off, i))
        bufs.sort(reverse=True)
        data = None
        for tick, off, i in bufs[:2]:
            chunk = bytes(self.mem[off: off + buf_len])
            tick_after = struct.unpack_from('<i', self.mem, 48 + i * 16)[0]
            if tick_after == tick:
                data = chunk
                break
        if data is None:
            return None
        vars_ = self._var_headers(num_vars, vh_off)
        out = {}
        for n in names:
            if n not in vars_:
                continue
            vtype, voff, count = vars_[n]
            fmt, _ = VAR_TYPES[vtype]
            vals = struct.unpack_from('<' + fmt * count, data, voff)
            out[n] = vals[0] if count == 1 else list(vals)
        return out

    def session_info_if_changed(self):
        """Returns the session YAML text when iRacing has updated it, else None.
        It changes on driver swaps, which is how swaps are detected."""
        hdr = self.header()
        siu, silen, sioff = hdr[3], hdr[4], hdr[5]
        if siu == self._session_update:
            return None
        self._session_update = siu
        raw = bytes(self.mem[sioff: sioff + silen]).rstrip(b'\x00')
        try:
            return raw.decode('utf-8')
        except UnicodeDecodeError:
            return raw.decode('cp1252', 'replace')


class WindowsSim:
    """The live iRacing shared memory. Only exists on Windows with the sim
    running; opening it any other time would CREATE an empty map, so the data
    valid event is checked first, the same test iRacing's own SDK uses."""

    SYNCHRONIZE = 0x00100000

    def __init__(self):
        self.event = None
        self.mem = None

    def open(self):
        if os.name != 'nt':
            return False
        k32 = ctypes.windll.kernel32
        k32.OpenEventW.restype = ctypes.c_void_p
        ev = k32.OpenEventW(self.SYNCHRONIZE, False, DATA_VALID_EVENT)
        if not ev:
            return False
        self.event = ev
        try:
            self.mem = mmap.mmap(-1, MEMMAP_SIZE, MEMMAP_NAME, access=mmap.ACCESS_READ)
        except (OSError, ValueError):
            self.close()
            return False
        return True

    def wait(self, ms):
        if self.event:
            ctypes.windll.kernel32.WaitForSingleObject(ctypes.c_void_p(self.event), int(ms))
        else:
            time.sleep(ms / 1000.0)

    def close(self):
        try:
            if self.mem is not None:
                self.mem.close()
        except Exception:
            pass
        if self.event:
            try:
                ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(self.event))
            except Exception:
                pass
        self.mem = None
        self.event = None


# ---------------------------------------------------------------------------
# Session info. iRacing publishes it as YAML. Only three things are needed
# (which car is ours, who we are, who is driving it now, and the session type),
# so this reads just those rather than requiring a YAML library.
# ---------------------------------------------------------------------------
def _block(text, key):
    m = re.search(r'(?m)^' + re.escape(key) + r':\s*$', text)
    if not m:
        return ''
    rest = text[m.end():]
    end = re.search(r'(?m)^\S', rest)
    return rest[:end.start()] if end else rest


def _field(chunk, key):
    m = re.search(r'(?m)^\s*' + re.escape(key) + r':[ \t]*(.*?)\s*$', chunk)
    if not m:
        return None
    v = m.group(1)
    if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
        v = v[1:-1]
    return v


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def parse_session_info(text):
    info = {'car_idx': None, 'user_id': None, 'drivers': {}, 'sessions': {}}
    if not text:
        return info
    di = _block(text, 'DriverInfo')
    info['car_idx'] = _int(_field(di, 'DriverCarIdx'))
    info['user_id'] = _int(_field(di, 'DriverUserID'))
    for chunk in re.split(r'(?m)^\s*-\s+(?=CarIdx:)', di)[1:]:
        idx = _int(_field(chunk, 'CarIdx'))
        if idx is None:
            continue
        info['drivers'][idx] = {
            'name': _field(chunk, 'UserName') or '',
            'id': _int(_field(chunk, 'UserID')),
            'team': _field(chunk, 'TeamName') or '',
        }
    si = _block(text, 'SessionInfo')
    for chunk in re.split(r'(?m)^\s*-\s+(?=SessionNum:)', si)[1:]:
        n = _int(_field(chunk, 'SessionNum'))
        if n is not None:
            info['sessions'][n] = _field(chunk, 'SessionType') or ''
    return info


# ---------------------------------------------------------------------------
# Tracker: turns raw samples into the few records worth sending.
# ---------------------------------------------------------------------------
class Tracker:
    """Decides what to send, and when.

    track  -> every rig: lap, position, pit road, current driver. Sent when one
              of those changes, and at least once a minute as a heartbeat so
              the Pit Wall can tell a quiet bridge from a dead one.
    fuel   -> only the rig that is driving: fuel in the tank and fuel per lap,
              once per lap and after each pit stop.
    swap/N -> a driver change during a race, keyed by the lap it happened on,
              so several rigs reporting the same swap land on the same record.

    Fuel per lap is the average of the last 5 GREEN laps. Laps that touched pit
    road or ran under caution are recorded but kept out of the average, because
    a strategy built on caution laps would run the car dry under green.
    """

    HEARTBEAT_MS = 60000
    MIN_TRACK_MS = 5000          # position can flicker in the pits; cap the chatter
    AVG_LAPS = 5

    def __init__(self, source):
        self.source = source
        self.prev_lap = None
        self.prev_pit = None
        self.line_fuel = None
        self.lap_flags = 0
        self.lap_pit = False
        self.burns = []              # (litres, was_green)
        self.driver_id = None
        self.driver_name = ''
        self.stint_start_lap = None
        self.last_track_key = None
        self.last_track_ms = 0
        self.fuel_due = False

    def fpl(self):
        green = [b for b, g in self.burns if g][-self.AVG_LAPS:]
        return round(sum(green) / len(green), 3) if green else None

    def update(self, tel, info, now_ms):
        out = []
        if not tel:
            return out
        car = info.get('car_idx')
        if car is None:
            car = tel.get('PlayerCarIdx')
        if car is None or car < 0:
            return out

        def at(name, default=None):
            v = tel.get(name)
            if isinstance(v, list):
                return v[car] if 0 <= car < len(v) else default
            return default if v is None else v

        lap = at('CarIdxLapCompleted', -1)
        pos = at('CarIdxPosition', 0)
        cpos = at('CarIdxClassPosition', 0)
        pit = bool(at('CarIdxOnPitRoad', False))
        last = at('CarIdxLastLapTime', -1)
        drv = info.get('drivers', {}).get(car) or {}
        drv_id, drv_name = drv.get('id'), drv.get('name', '')
        sess = info.get('sessions', {}).get(tel.get('SessionNum'), '')
        is_race = sess == 'Race'
        me = info.get('user_id')
        driving = me is not None and drv_id == me and bool(tel.get('IsOnTrack'))
        fuel = tel.get('FuelLevel')

        # Driver swap. The car's current driver is in session info, which
        # iRacing updates at the swap.
        if drv_id is not None and self.driver_id is not None and drv_id != self.driver_id:
            if is_race and lap is not None and lap >= 0:
                prev = self.driver_name
                out.append(('swap/%d' % lap, {
                    'at': now_ms, 'lap': lap,
                    'stintLaps': (lap - self.stint_start_lap) if self.stint_start_lap is not None else None,
                    'pos': pos or None, 'cpos': cpos or None,
                    'from': prev, 'to': drv_name, 'src': self.source,
                }))
            self.stint_start_lap = lap if lap is not None and lap >= 0 else None
            # A new driver drives differently: their fuel average starts fresh.
            self.burns = []
            self.line_fuel = None
            self.fuel_due = True
        elif self.driver_id is None and drv_id is not None:
            # First sight of the car. Before the green flag the stint starts at
            # lap 0; joining mid-stint, the stint's first lap is unknown.
            self.stint_start_lap = 0 if (lap is None or lap <= 0) else None
        if drv_id is not None:
            self.driver_id = drv_id
            self.driver_name = drv_name

        flags = tel.get('SessionFlags') or 0
        self.lap_flags |= flags
        self.lap_pit = self.lap_pit or pit

        # Lap crossing: settle the lap just finished.
        if self.prev_lap is not None and lap != self.prev_lap:
            if driving and fuel is not None:
                if (self.line_fuel is not None and lap == self.prev_lap + 1 and not self.lap_pit):
                    burn = self.line_fuel - fuel
                    if 0 < burn < 50:
                        self.burns.append((round(burn, 3), not (self.lap_flags & CAUTION_MASK)))
                        self.burns = self.burns[-20:]
                self.line_fuel = fuel
                self.fuel_due = True
            elif not driving:
                self.line_fuel = None
            self.lap_flags = flags
            self.lap_pit = pit

        # Leaving pit road after a stop: the tank changed, say so.
        if self.prev_pit and not pit and driving:
            self.fuel_due = True

        self.prev_lap = lap
        self.prev_pit = pit

        if driving and fuel is not None and self.fuel_due:
            self.fuel_due = False
            f = self.fpl()
            last_burn = self.burns[-1][0] if self.burns else None
            out.append(('fuel', {
                'fuel': round(fuel, 2), 'fpl': f, 'last': last_burn,
                'n': min(self.AVG_LAPS, len([1 for _, g in self.burns if g])),
                'lapsLeft': round(fuel / f, 1) if f else None,
                'drv': drv_name, 't': now_ms, 'src': self.source,
            }))

        remain = tel.get('SessionTimeRemain')
        if remain is None or remain < 0 or remain > 7 * 24 * 3600:
            remain = None
        key = (lap, pos, cpos, pit, drv_name, sess)
        old = self.last_track_key
        big = old is None or key[0] != old[0] or key[4] != old[4] or key[5] != old[5]
        since = now_ms - self.last_track_ms
        if big or (key != old and since >= self.MIN_TRACK_MS) or since >= self.HEARTBEAT_MS:
            self.last_track_key = key
            self.last_track_ms = now_ms
            out.append(('track', {
                'lap': lap, 'pos': pos or None, 'cpos': cpos or None, 'pit': pit,
                'last': round(last, 3) if last and last > 0 else None,
                'drv': drv_name, 'sess': sess,
                'remain': int(remain) if remain is not None else None,
                'driving': driving, 't': now_ms, 'src': self.source,
            }))
        return out


# ---------------------------------------------------------------------------
# Sending. Plain HTTPS POST; the newest value per field is kept while offline
# and written to disk, so a dropped connection or a crash loses nothing that
# matters (driver swaps especially).
# ---------------------------------------------------------------------------
class Sender:
    def __init__(self, server, team_key, entry, source, dry_run=False, queue_path=QUEUE_PATH, log=print):
        self.url = server.rstrip('/') + '/team/' + team_key + '/live'
        self.entry = entry
        self.source = source
        self.dry_run = dry_run
        self.queue_path = queue_path
        self.log = log
        self.queue = {}          # path -> {value, ts}
        self.next_try = 0.0
        self.last_post = 0.0
        self.min_interval = 0.0 if dry_run else 2.0
        self.fail_count = 0
        self.sent = 0
        self.live = {}
        self._load()

    def _load(self):
        if not self.queue_path or not os.path.exists(self.queue_path):
            return
        try:
            with open(self.queue_path, 'r', encoding='utf-8') as f:
                q = json.load(f)
            if isinstance(q, dict):
                self.queue = {k: v for k, v in q.items() if k.startswith('e/' + self.entry + '/live/')}
                if self.queue:
                    self.log('Picked up %d unsent update(s) from last time.' % len(self.queue))
        except (OSError, ValueError):
            pass

    def _save(self):
        if not self.queue_path:
            return
        try:
            if self.queue:
                tmp = self.queue_path + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(self.queue, f)
                os.replace(tmp, self.queue_path)
            elif os.path.exists(self.queue_path):
                os.remove(self.queue_path)
        except OSError:
            pass

    def add(self, field, value, ts_ms):
        self.queue['e/%s/live/%s' % (self.entry, field)] = {'value': value, 'ts': ts_ms}
        self._save()

    def flush(self, now=None):
        now = time.time() if now is None else now
        if not self.queue or now < self.next_try:
            return False
        # Batch: one post every couple of seconds at most, unless a swap waits.
        if now - self.last_post < self.min_interval and not any('/swap/' in p for p in self.queue):
            return False
        self.last_post = now
        # Swaps first: they are the records a person would otherwise type.
        paths = sorted(self.queue, key=lambda p: (0 if '/swap/' in p else 1, p))[:20]
        patches = [{'path': p, 'value': self.queue[p]['value'], 'ts': self.queue[p]['ts']} for p in paths]
        if self.dry_run:
            for p in patches:
                self.log('[dry run] %s %s' % (p['path'], json.dumps(p['value'])))
            for p in paths:
                self.queue.pop(p, None)
            self.sent += len(paths)
            self._save()
            return True
        body = json.dumps({'source': self.source, 'patches': patches}).encode('utf-8')
        req = urllib.request.Request(self.url, data=body, method='POST', headers={
            'Content-Type': 'application/json', 'User-Agent': 'luminary-bridge/' + VERSION})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                res = json.loads(r.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                self.next_try = now + 10
                self.log('Server asked the bridge to slow down; waiting 10 s.')
                return False
            if 400 <= e.code < 500:
                # The request itself is wrong (bad key or path). Retrying the
                # same thing forever would hide the problem, so drop it loudly.
                self.log('Server refused the update (HTTP %d). Check the team key with --setup.' % e.code)
                for p in paths:
                    self.queue.pop(p, None)
                self._save()
                return False
            return self._failed(now, 'server error %d' % e.code)
        except (urllib.error.URLError, OSError, ValueError) as e:
            return self._failed(now, str(getattr(e, 'reason', e)))
        for p, r in zip(paths, res.get('results', [])):
            # Only drop what we sent; a newer value may have been queued since.
            cur = self.queue.get(p)
            if cur is not None and cur['ts'] == next(x['ts'] for x in patches if x['path'] == p):
                self.queue.pop(p, None)
            if r.get('status') not in ('ok', 'stale'):
                self.log('Server did not take %s: %s' % (p, r.get('status')))
        self.live = res.get('live', {}) or {}
        if self.fail_count:
            self.log('Back online. Sent everything that was waiting.')
        self.fail_count = 0
        self.sent += len(paths)
        self._save()
        return True

    def _failed(self, now, why):
        self.fail_count += 1
        wait = min(60, 2 ** min(self.fail_count, 6)) * (0.8 + random.random() * 0.4)
        self.next_try = now + wait
        if self.fail_count in (1, 5) or self.fail_count % 20 == 0:
            self.log('Cannot reach the sync server (%s). Keeping %d update(s), retrying.' % (why, len(self.queue)))
        return False


# ---------------------------------------------------------------------------
# Team key: identical to deriveTeamKey() in js/live.js, so team name + password
# typed here lands on the same team as the app.
# ---------------------------------------------------------------------------
def normalize_team_key(raw):
    s = str(raw or '').lower().strip()
    s = re.sub(r'[^a-z0-9]+', '-', s)
    s = re.sub(r'-{2,}', '-', s).strip('-')
    return s[:64]


def derive_team_key(name, password):
    material = normalize_team_key(name) + ':' + (password or '')
    h = hashlib.sha256(('luminary-team-v1:' + material).encode('utf-8')).hexdigest()
    return h[0:12] + '-' + h[12:24] + '-' + h[24:40]


def key_from_invite(text):
    m = re.search(r'team=([a-z0-9-]+)', text or '', re.I)
    return m.group(1).lower() if m else None


def fetch_entries(server, key):
    url = server.rstrip('/') + '/team/' + key + '/state'
    req = urllib.request.Request(url, headers={'User-Agent': 'luminary-bridge/' + VERSION})
    with urllib.request.urlopen(req, timeout=10) as r:
        state = json.loads(r.read().decode('utf-8')).get('state', {})
    out = []
    for k, v in state.items():
        m = re.match(r'^entries/([^/]+)/name$', k)
        if m and not state.get('entries/%s/deleted' % m.group(1)):
            out.append((m.group(1), v or 'Entry'))
    return sorted(out, key=lambda x: x[1].lower()), len(state)


# ---------------------------------------------------------------------------
# Mock race: writes a REAL irsdk memory layout and reads it back through
# IrsdkReader, so testing without iRacing still exercises the parser.
# ---------------------------------------------------------------------------
MOCK_VARS = [
    ('SessionTime', 5, 1), ('SessionTimeRemain', 5, 1), ('SessionNum', 2, 1),
    ('SessionFlags', 3, 1), ('PlayerCarIdx', 2, 1), ('IsOnTrack', 1, 1),
    ('OnPitRoad', 1, 1), ('FuelLevel', 4, 1),
    ('CarIdxLapCompleted', 2, 64), ('CarIdxPosition', 2, 64),
    ('CarIdxClassPosition', 2, 64), ('CarIdxOnPitRoad', 1, 64),
    ('CarIdxLastLapTime', 4, 64),
]


def mock_session_yaml(user_id, car_idx, driver_name, driver_id, update):
    return (
        '---\nWeekendInfo:\n TrackName: spa 2024 up\n TeamRacing: 1\n NumCarClasses: 3\n\n'
        'SessionInfo:\n Sessions:\n'
        ' - SessionNum: 0\n   SessionLaps: unlimited\n   SessionTime: 1800.0000 sec\n   SessionType: Practice\n   SessionName: PRACTICE\n'
        ' - SessionNum: 1\n   SessionLaps: unlimited\n   SessionTime: 21600.0000 sec\n   SessionType: Race\n   SessionName: RACE\n\n'
        'DriverInfo:\n DriverCarIdx: %d\n DriverUserID: %d\n PaceCarIdx: 0\n Drivers:\n'
        ' - CarIdx: 0\n   UserName: Pace Car\n   AbbrevName: \n   UserID: -1\n   TeamName: Pace Car\n   CarIsPaceCar: 1\n'
        ' - CarIdx: %d\n   UserName: %s\n   AbbrevName: Driver\n   UserID: %d\n   TeamID: 777\n   TeamName: Wildthings Racing\n   CarClassShortName: GT3\n'
        ' - CarIdx: 9\n   UserName: Someone Else\n   AbbrevName: Else, S\n   UserID: 5555\n   TeamName: Other Team\n\n'
        'SplitTimeInfo:\n Sectors:\n - SectorNum: 0\n   SectorStartPct: 0.000000\n\n'
        '# update %d\n'
    ) % (car_idx, user_id, car_idx, driver_name, driver_id, update)


class MockMemory:
    """Builds and updates a memory image in iRacing's layout."""

    NUM_BUF = 3

    def __init__(self, var_defs=MOCK_VARS, session_space=16384):
        self.var_defs = var_defs
        self.offsets = {}
        off = 0
        for name, vtype, count in var_defs:
            size = VAR_TYPES[vtype][1] * count
            self.offsets[name] = (off, vtype, count)
            off += size
        self.buf_len = (off + 15) // 16 * 16
        self.vh_off = HEADER_LEN
        self.si_off = self.vh_off + len(var_defs) * VAR_HEADER_LEN
        self.si_space = session_space
        self.buf0 = (self.si_off + session_space + 15) // 16 * 16
        self.mem = bytearray(self.buf0 + self.NUM_BUF * self.buf_len)
        for i, (name, vtype, count) in enumerate(var_defs):
            struct.pack_into('<3i?3x32s64s32s', self.mem, self.vh_off + i * VAR_HEADER_LEN,
                             vtype, self.offsets[name][0], count, False,
                             name.encode(), b'', b'')
        self.tick = 0
        self.si_update = 0
        self._write_header(0)
        for i in range(self.NUM_BUF):
            struct.pack_into('<2i', self.mem, 48 + i * 16, 0, self.buf0 + i * self.buf_len)

    def _write_header(self, silen):
        struct.pack_into('<10i', self.mem, 0, 2, STATUS_CONNECTED, 60, self.si_update, silen,
                         self.si_off, len(self.var_defs), self.vh_off, self.NUM_BUF, self.buf_len)

    def set_session(self, text):
        raw = text.encode('utf-8')[: self.si_space - 1]
        self.mem[self.si_off: self.si_off + self.si_space] = raw + b'\x00' * (self.si_space - len(raw))
        self.si_update += 1
        self._write_header(len(raw) + 1)

    def write_sample(self, values):
        self.tick += 1
        i = self.tick % self.NUM_BUF
        base = self.buf0 + i * self.buf_len
        for name, (off, vtype, count) in self.offsets.items():
            v = values.get(name, [0] * count if count > 1 else 0)
            fmt = '<' + VAR_TYPES[vtype][0] * count
            vals = v if count > 1 else [v]
            if vtype == 0:
                vals = [bytes([x]) if isinstance(x, int) else x for x in vals]
            struct.pack_into(fmt, self.mem, base + off, *vals)
        struct.pack_into('<i', self.mem, 48 + i * 16, self.tick)


class MockRace:
    """A fake endurance race. Laps take lap_s seconds of SIMULATED time; the
    caller decides how fast simulated time runs. This rig's user drives the
    first stint, a teammate the second, and so on, so both the driving path
    (fuel) and the watching path (laps only) run. A caution waves on laps 6
    and 7 so the green-lap average is exercised."""

    def __init__(self, me_id=1001, me_name='Michael Test', mate_id=2002, mate_name='Ana Teammate',
                 lap_s=120.0, pit_every=12, burn=3.8, tank=110.0, seed=7):
        self.rng = random.Random(seed)
        self.mm = MockMemory()
        self.car = 27
        self.me = (me_id, me_name)
        self.mate = (mate_id, mate_name)
        self.lap_s = lap_s
        self.pit_every = pit_every
        self.burn = burn
        self.tank = tank
        self.t = 0.0
        self.lap = 0
        self.lap_t = 0.0
        self.fuel = tank * 0.9
        self.pos = 8
        self.stint = 0
        self.pit_left = 0.0
        self.last_lap = -1.0
        self.driver = self.me
        self.mm.set_session(mock_session_yaml(me_id, self.car, me_name, me_id, 1))

    @property
    def mem(self):
        return self.mm.mem

    def step(self, dt):
        self.t += dt
        on_pit = self.pit_left > 0
        if on_pit:
            self.pit_left -= dt
            if self.pit_left <= 0:
                self.fuel = self.tank * 0.98
                self.stint += 1
                self.driver = self.me if self.stint % 2 == 0 else self.mate
                self.mm.set_session(mock_session_yaml(self.me[0], self.car, self.driver[1],
                                                      self.driver[0], self.mm.si_update + 1))
        else:
            caution = 6 <= self.lap <= 7
            rate = (self.burn * (0.55 if caution else 1.0) + self.rng.uniform(-0.06, 0.06)) / self.lap_s
            self.fuel = max(0.0, self.fuel - rate * dt)
            self.lap_t += dt
            if self.lap_t >= self.lap_s:
                self.lap_t -= self.lap_s
                self.lap += 1
                self.last_lap = self.lap_s + self.rng.uniform(-0.8, 0.8)
                self.pos = max(1, min(30, self.pos + self.rng.choice((-1, 0, 0, 1))))
                if self.lap % self.pit_every == 0:
                    self.pit_left = 45.0
        caution = 6 <= self.lap <= 7
        def arr(v, default=0):
            a = [default] * 64
            a[self.car] = v
            return a
        driving = self.driver == self.me
        self.mm.write_sample({
            'SessionTime': self.t, 'SessionTimeRemain': max(0.0, 21600 - self.t),
            'SessionNum': 1, 'SessionFlags': (0x4000 if caution else 0x0004),
            'PlayerCarIdx': self.car, 'IsOnTrack': driving, 'OnPitRoad': bool(self.pit_left > 0) and driving,
            # A watching teammate's rig cannot see fuel; iRacing reports 0.
            'FuelLevel': self.fuel if driving else 0.0,
            'CarIdxLapCompleted': arr(self.lap, -1), 'CarIdxPosition': arr(self.pos),
            'CarIdxClassPosition': arr(max(1, self.pos - 3)),
            'CarIdxOnPitRoad': arr(self.pit_left > 0, False),
            'CarIdxLastLapTime': arr(self.last_lap, -1.0),
        })


# ---------------------------------------------------------------------------
# Setup and main loop
# ---------------------------------------------------------------------------
def load_config():
    try:
        with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_config(cfg):
    with open(CONFIG_PATH, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, indent=2)


def ask(prompt, default=''):
    v = input('%s%s: ' % (prompt, (' [%s]' % default) if default else '')).strip()
    return v or default


def setup(cfg, args):
    print('\nLuminary bridge setup. Use the same team name and password as the app,')
    print('or paste the team invite link.\n')
    raw = ask('Team name, or invite link')
    key = key_from_invite(raw)
    if not key:
        pw = ask('Team password')
        if not raw or len(pw) < 4:
            print('Need a team name and a password of at least 4 characters.')
            sys.exit(2)
        key = derive_team_key(raw, pw)
    cfg['teamKey'] = key
    cfg['server'] = args.server or cfg.get('server') or DEFAULT_SERVER
    cfg['source'] = ask('Name for this rig (shows on the Pit Wall)', cfg.get('source') or os.environ.get('USERNAME', 'Rig'))[:40]
    try:
        entries, nfields = fetch_entries(cfg['server'], key)
    except Exception as e:
        print('Could not reach the sync server (%s). Car choice saved as the default.' % e)
        entries, nfields = [], 0
    if nfields == 0:
        print('\nNothing is stored for that team yet. Check the name and password match')
        print('the app exactly, or open the app and connect to the team first.')
    if not entries:
        cfg['entry'] = 'default'
    elif len(entries) == 1:
        cfg['entry'] = entries[0][0]
        print('Car: %s' % entries[0][1])
    else:
        print('\nWhich car is this rig in?')
        for i, (eid, name) in enumerate(entries, 1):
            print('  %d. %s' % (i, name))
        n = _int(ask('Number', '1')) or 1
        cfg['entry'] = entries[max(1, min(n, len(entries))) - 1][0]
    save_config(cfg)
    print('\nSaved. Start the bridge any time with run-bridge.bat.\n')
    return cfg


def stamp():
    return time.strftime('%H:%M:%S')


def describe(field, v):
    if field == 'fuel':
        return 'fuel %.1f L, %s L/lap%s' % (v['fuel'], v['fpl'] if v['fpl'] is not None else 'measuring',
                                            (', %.1f laps left' % v['lapsLeft']) if v.get('lapsLeft') else '')
    if field == 'track':
        return 'lap %s, P%s%s, %s' % (v['lap'], v['pos'] or '-', ' (pit road)' if v['pit'] else '', v['drv'] or '?')
    return 'driver swap on lap %s: %s to %s' % (v['lap'], v['from'] or '?', v['to'])


def run(args):
    cfg = load_config()
    if args.setup or (not cfg.get('teamKey') and not args.team_key and not args.dry_run):
        cfg = setup(cfg, args)
    key = args.team_key or cfg.get('teamKey') or 'dry-run-only'
    server = args.server or cfg.get('server') or DEFAULT_SERVER
    entry = args.entry or cfg.get('entry') or 'default'
    source = (args.source or cfg.get('source') or 'Rig')[:40]

    log = lambda m: print('%s  %s' % (stamp(), m), flush=True)
    sender = Sender(server, key, entry, source, dry_run=args.dry_run,
                    queue_path=None if args.no_queue_file else QUEUE_PATH, log=log)
    tracker = Tracker(source)
    info = {}
    log('Luminary bridge %s. Rig "%s", car %s%s.' % (VERSION, source, entry, ', DRY RUN' if args.dry_run else ''))

    race = None
    sim = None
    reader = None
    waiting_said = False
    laps_target = args.mock_laps
    clock_ms = lambda: int(time.time() * 1000)

    if args.mock:
        race = MockRace(lap_s=args.mock_lap_seconds)
        reader = IrsdkReader(race.mem)
        sim_dt = 0.5 * args.mock_speed
        log('Mock race: %.0f s laps, running %gx real time.' % (race.lap_s, args.mock_speed))
        mock_ms = [clock_ms()]
        clock_ms = lambda: mock_ms[0]

    try:
        while True:
            if race is not None:
                race.step(sim_dt)
                mock_ms[0] += int(sim_dt * 1000)
                if laps_target and race.lap >= laps_target:
                    for f, v in tracker.update(reader.telemetry(), info, clock_ms()):
                        sender.add(f, v, clock_ms())
                    while sender.queue and sender.flush(time.time() + 3600):
                        pass
                    log('Mock race done: %d laps, %d update(s) sent, %d waiting.' % (race.lap, sender.sent, len(sender.queue)))
                    return 0
                if not args.no_sleep:
                    time.sleep(0.5)
            else:
                if sim is None or sim.mem is None:
                    sim = WindowsSim()
                    if not sim.open():
                        if not waiting_said:
                            log('Waiting for iRacing. Leave this window open; it connects on its own.')
                            waiting_said = True
                        sender.flush()
                        time.sleep(5)
                        continue
                    reader = IrsdkReader(sim.mem)
                    waiting_said = False
                    log('Connected to iRacing.')
                sim.wait(500)
                if not reader.connected():
                    log('iRacing closed or left the session.')
                    sim.close()
                    sim = None
                    tracker = Tracker(source)
                    info = {}
                    continue

            text = reader.session_info_if_changed()
            if text is not None:
                info = parse_session_info(text)
            for field, value in tracker.update(reader.telemetry(), info, clock_ms()):
                sender.add(field, value, clock_ms())
                if field != 'track' or args.verbose:
                    log(describe(field, value))
            sender.flush()
    except KeyboardInterrupt:
        log('Stopping. %d update(s) sent this session.' % sender.sent)
        if sender.queue:
            sender.flush(time.time() + 3600)
        return 0
    finally:
        if sim is not None:
            sim.close()


def main(argv=None):
    p = argparse.ArgumentParser(description='Send live iRacing data to the Luminary Pit Wall.')
    p.add_argument('--setup', action='store_true', help='set team, car and rig name')
    p.add_argument('--mock', action='store_true', help='run a fake race instead of reading iRacing')
    p.add_argument('--mock-speed', type=float, default=10.0, help='mock: simulated seconds per real second')
    p.add_argument('--mock-lap-seconds', type=float, default=120.0, help='mock: lap length')
    p.add_argument('--mock-laps', type=int, default=0, help='mock: stop after this many laps')
    p.add_argument('--no-sleep', action='store_true', help=argparse.SUPPRESS)
    p.add_argument('--no-queue-file', action='store_true', help=argparse.SUPPRESS)
    p.add_argument('--dry-run', action='store_true', help='print updates instead of sending them')
    p.add_argument('--verbose', action='store_true', help='also print every lap/position update')
    p.add_argument('--server', help=argparse.SUPPRESS)
    p.add_argument('--team-key', help=argparse.SUPPRESS)
    p.add_argument('--entry', help='car (entry id) to report for')
    p.add_argument('--source', help='rig name shown on the Pit Wall')
    args = p.parse_args(argv)
    return run(args)


if __name__ == '__main__':
    sys.exit(main())
