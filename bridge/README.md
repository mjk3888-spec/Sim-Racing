# Luminary iRacing bridge

A small program that runs on each driver's iRacing PC and sends the car's live
data to the team's Pit Wall: fuel, fuel per lap, laps of fuel left, lap,
position and driver swaps. Phones and laptops on the team see it within a few
seconds through the existing Luminary sync.

## What each rig needs

1. Windows with iRacing.
2. Python 3.8 or newer from python.org. During install, tick
   "Add python.exe to PATH". Nothing else to install: the bridge uses only
   Python's own library.
3. This folder (`luminary_bridge.py` and `run-bridge.bat`).

## First run

Double-click `run-bridge.bat`. It asks for:

- the team name and password (the same ones you use in Luminary), or an
  invite link from the app;
- a name for this rig, shown on the Pit Wall ("Michael rig");
- which car this rig reports for, if the team has more than one.

It saves that next to the script in `luminary-bridge.json`, so later runs
start straight away. Run `run-bridge.bat --setup` to change it.

Leave the window open while you race. It waits for iRacing if iRacing is not
running, and keeps sending once the sim is up.

## What gets sent

| Data | When | Who sends it |
|---|---|---|
| Lap, position, class position, driver, last and best lap, pit road | every lap, driver change, session change; at most every 5 s otherwise; a heartbeat every 60 s | every rig in the car's session |
| Fuel, fuel per lap, laps of fuel left | every lap | only the rig whose driver is in the car |
| Driver swap (lap, laps in stint, position, from, to) | when the driver changes in a race session | any rig that sees it; duplicates are merged |

Fuel per lap is the average of the last 5 green laps, leaving out pit and
caution laps. It resets when the driver changes.

## If the internet drops

Updates queue in `luminary-bridge-queue.json` and go out when the connection
comes back. Driver swaps go first. Only the newest value of each kind is kept,
so the queue stays small.

## Try it without iRacing

`run-bridge.bat --mock` runs a fake race at high speed against the team,
including driver swaps and a caution. Add `--dry-run` to print what it would
send without sending anything.

## Security

The bridge can only write the live car data (`e/<car>/live/...`). It cannot
change the plan, the drivers or anything else. The team key is still the only
credential, so keep the team password private.
